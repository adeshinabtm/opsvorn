// Server-side replay of the rollback journal: undoes what a fault left behind when its handler could
// not (lost runner task, crash, shutdown). Used by a run's rollback phase and by stale-run recovery.
import { rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { chaosProxyRoutes } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { JournalEntry } from '../shared/chaos';
import { chaosCloudApi, FIS_DONE_STATES } from './cloud';
import { diskDir, resumeProcesses } from './faults/host';
import { KubeClient, namespaceError } from './k8s';
import { serverProxyRule } from './proxies';
import { awsAccount, clusterConfig } from './targets';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function insideDiskDir(file: string): boolean {
  const rel = relative(resolve(diskDir()), resolve(file));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Tries to undo one journal entry from the server. Returns the updated entry: reverted, revert_failed
 * (with the reason) or unchanged when nothing on the server can touch it.
 */
export async function revertJournalEntry(ctx: Ctx, runId: string, entry: JournalEntry): Promise<JournalEntry> {
  if (entry.status !== 'applied') return entry;
  const undo = entry.undo ?? {};
  const done = (): JournalEntry => ({ ...entry, status: 'reverted', revertedAt: new Date().toISOString(), error: undefined });
  const failed = (error: string): JournalEntry => ({ ...entry, status: 'revert_failed', error });
  // A runner's changes can only be undone by that runner; the server never acts on undo data it sent.
  if (entry.location) {
    if (!entry.undo && (entry.kind === 'host' || entry.kind === 'process')) return done();
    return failed(`The runner at location ${entry.location} did not confirm this revert; its fault lease ends the fault if the runner is still alive`);
  }
  try {
    switch (entry.kind) {
      case 'k8s_scale': {
        const cfg = await clusterConfig(ctx, str(undo.clusterId));
        const ns = str(undo.namespace);
        const problem = namespaceError(ns, cfg.namespaces);
        if (problem) return failed(problem);
        const replicas = Number(undo.replicas);
        if (!Number.isInteger(replicas) || replicas < 0) return failed('The journal has no replica count to restore');
        await new KubeClient(cfg).scale(ns, str(undo.name), replicas);
        return done();
      }
      case 'aws_stopped': {
        const ids = Array.isArray(undo.instanceIds) ? undo.instanceIds.map(String) : [];
        if (!ids.length) return done();
        const account = await awsAccount(ctx, str(undo.accountId));
        await chaosCloudApi().aws.startInstances(ctx, account, str(undo.region), ids);
        return done();
      }
      case 'aws_fis': {
        const account = await awsAccount(ctx, str(undo.accountId));
        const api = chaosCloudApi().aws;
        const exp = await api.getFisExperiment(ctx, account, str(undo.region), str(undo.experimentId));
        if (!FIS_DONE_STATES.includes(exp.state)) await api.stopFisExperiment(ctx, account, str(undo.region), str(undo.experimentId));
        return done();
      }
      case 'proxy': {
        // Rules on the server's own listeners can be removed here; a runner's rules end with its lease.
        if (serverProxyRule(ctx, str(undo.routeId), `${runId}:${entry.stepId}`)) return done();
        const [route] = await ctx.db.select({ locationId: chaosProxyRoutes.locationId }).from(chaosProxyRoutes).where(eq(chaosProxyRoutes.id, str(undo.routeId)));
        // A built-in route whose listener isn't open here took the rule down with it.
        if (!route || route.locationId === ctx.config.locationId) return done();
        return failed('The runner holding this proxy rule never confirmed removing it (rules end when the runner loses its lease)');
      }
      case 'host':
      case 'process': {
        const host = str(undo.host);
        if (!entry.undo) return done(); // CPU and memory stress live inside the handler's process and end with it.
        if (host && host !== hostname()) return failed(`Revert on ${host} was not confirmed; check that host`);
        if (entry.kind === 'host' && undo.file) {
          const file = str(undo.file);
          if (!insideDiskDir(file)) return failed(`Refusing to remove ${file}: it is outside the chaos disk directory`);
          await rm(file, { force: true });
          return done();
        }
        if (entry.kind === 'process' && Array.isArray(undo.pids)) {
          resumeProcesses(undo.pids.map(Number).filter((p) => Number.isInteger(p) && p > 1 && p !== process.pid));
          return done();
        }
        return done();
      }
      default:
        return entry;
    }
  } catch (err) {
    return failed(errorMessage(err));
  }
}
