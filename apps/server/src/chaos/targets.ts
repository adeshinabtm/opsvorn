// Target resolution: turns an experiment's target selectors into the concrete hosts, proxy routes,
// pods, deployments, instances or FIS templates a run acts on, applying the blast radius.
import { randomInt } from 'node:crypto';
import { hostname } from 'node:os';
import { eq, inArray } from 'drizzle-orm';
import { chaosClusters, chaosProxyRoutes, cloudAccounts, hosts, locations } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage, notFound } from '../lib/util';
import { type ChaosBlastRadius, type ChaosDefinition, type ChaosTargetDef, HOST_FAULTS_NEED_LOCATION, type ResolvedTarget, type TargetResolution } from '../shared/chaos';
import { openCloudAccount } from '../telemetry/cloud/accounts';
import type { OpenCloudAccount } from '../telemetry/cloud/registry';
import { openValue } from '../telemetry/intake/secrets';
import { localHostFaultsAllowed } from './handler';
import { chaosCloudApi, chaosCloudBound } from './cloud';
import { type KubeConfig, KubeClient, namespaceError } from './k8s';

/** A runner that hasn't polled for this long is reported as offline. */
const RUNNER_STALE_MS = 2 * 60_000;

export async function clusterConfig(ctx: Ctx, clusterId: string): Promise<KubeConfig & { namespaces: string[]; name: string }> {
  const [row] = await ctx.db.select().from(chaosClusters).where(eq(chaosClusters.id, clusterId));
  if (!row) throw notFound('Kubernetes cluster');
  return {
    name: row.name,
    apiUrl: row.apiUrl,
    token: openValue(ctx.secret, row.token),
    caCert: row.caCert,
    insecureSkipTlsVerify: row.insecureSkipTlsVerify,
    namespaces: row.namespaces,
  };
}

export async function awsAccount(ctx: Ctx, accountId: string): Promise<OpenCloudAccount> {
  const [row] = await ctx.db.select().from(cloudAccounts).where(eq(cloudAccounts.id, accountId));
  if (!row || row.provider !== 'aws') throw notFound('AWS account');
  return openCloudAccount(ctx, row);
}

/** How many of `matched` the blast radius lets a run act on (always at least one). */
export function blastLimit(matched: number, blast: ChaosBlastRadius): number {
  if (!matched) return 0;
  return Math.max(1, Math.min(blast.maxTargets, Math.floor((matched * blast.maxPercent) / 100)));
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function tagsMatch(have: Record<string, string>, want: Record<string, string> | undefined): boolean {
  return Object.entries(want ?? {}).every(([k, v]) => have[k] === v);
}

async function hostCandidates(ctx: Ctx, def: Extract<ChaosTargetDef['selector'], { kind: 'host' }>, warnings: string[]): Promise<ResolvedTarget[]> {
  const out: ResolvedTarget[] = [];
  const builtin = ctx.config.locationId;
  const ids = [...new Set(def.locationIds)];
  const rows = await ctx.db.select().from(locations).where(inArray(locations.id, ids));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const hasTags = Object.keys(def.hostTags ?? {}).length > 0;
  const hostRows = await ctx.db.select({ name: hosts.name, tags: hosts.tags, meta: hosts.meta, lastSeenAt: hosts.lastSeenAt }).from(hosts);
  for (const id of ids) {
    const loc = byId.get(id);
    if (id === builtin || loc?.kind === 'builtin') {
      if (ctx.config.organization) {
        warnings.push(HOST_FAULTS_NEED_LOCATION);
        continue;
      }
      const name = hostname();
      if (!localHostFaultsAllowed()) warnings.push('Host faults on the built-in location run inside the Opsvorn server and need OPSVORN_CHAOS_ALLOW_LOCAL=1');
      const tags = hostRows.find((h) => h.name === name)?.tags ?? {};
      if (hasTags && !tagsMatch(tags, def.hostTags)) continue;
      out.push({ id, label: `Opsvorn server (${name})`, locationId: null, meta: { host: name, builtin: true, online: true } });
      continue;
    }
    if (!loc) {
      warnings.push(`Location "${id}" no longer exists`);
      continue;
    }
    const online = Boolean(loc.lastSeenAt && Date.now() - loc.lastSeenAt.getTime() < RUNNER_STALE_MS);
    if (!online) warnings.push(`The runner for "${loc.name}" is offline; its faults would wait for it to reconnect`);
    const known = hostRows.filter((h) => h.meta?.locationId === loc.id).sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime());
    const host = known[0];
    if (hasTags) {
      if (!host) {
        warnings.push(`No host metrics from the runner for "${loc.name}", so its host tags can't be matched`);
        continue;
      }
      if (!tagsMatch(host.tags, def.hostTags)) continue;
    }
    out.push({ id: loc.id, label: host ? `${loc.name} (${host.name})` : loc.name, locationId: loc.id, meta: { host: host?.name ?? null, builtin: false, online } });
  }
  return out;
}

/** Resolves one target definition. `pick` chooses randomly (runs) instead of in order (dry runs show the first ones). */
export async function resolveTarget(ctx: Ctx, target: ChaosTargetDef, blast: ChaosBlastRadius, pick: 'random' | 'first' = 'first'): Promise<TargetResolution> {
  const res: TargetResolution = { targetId: target.id, name: target.name, kind: target.selector.kind, matched: 0, selected: [], excluded: 0, warnings: [] };
  let candidates: ResolvedTarget[] = [];
  let preferred: string[] = [];
  const sel = target.selector;
  try {
    if (sel.kind === 'host') {
      candidates = await hostCandidates(ctx, sel, res.warnings);
    } else if (sel.kind === 'proxy') {
      const rows = sel.routeIds.length ? await ctx.db.select().from(chaosProxyRoutes).where(inArray(chaosProxyRoutes.id, sel.routeIds)) : [];
      for (const id of sel.routeIds) {
        const r = rows.find((x) => x.id === id);
        if (!r) res.warnings.push(`Proxy route ${id} no longer exists`);
        else if (!r.enabled) res.warnings.push(`Proxy route "${r.name}" is disabled`);
        else {
          const builtin = r.locationId === ctx.config.locationId;
          candidates.push({
            id: r.id,
            label: `${r.name} (${r.listenHost}:${r.listenPort} → ${r.upstream})`,
            locationId: builtin ? null : r.locationId,
            meta: { routeId: r.id, protocol: r.protocol },
          });
        }
      }
    } else if (sel.kind === 'kubernetes') {
      const cluster = await clusterConfig(ctx, sel.clusterId);
      const problem = namespaceError(sel.namespace, cluster.namespaces);
      if (problem) throw new Error(problem);
      const kube = new KubeClient(cluster);
      if (sel.resource === 'pods') {
        const pods = (await kube.listPods(sel.namespace, sel.selector)).filter((p) => !p.terminating && p.phase === 'Running');
        const named = sel.names?.length ? pods.filter((p) => sel.names!.includes(p.name)) : pods;
        candidates = named.map((p) => ({ id: p.name, label: `${sel.namespace}/${p.name}`, locationId: null, meta: { ready: p.ready, node: p.node, owner: p.owner } }));
      } else {
        const deps = await kube.listDeployments(sel.namespace, sel.selector);
        const named = sel.names?.length ? deps.filter((d) => sel.names!.includes(d.name)) : deps;
        candidates = named.map((d) => ({ id: d.name, label: `${sel.namespace}/${d.name}`, locationId: null, meta: { replicas: d.replicas, ready: d.ready } }));
      }
      preferred = sel.names ?? [];
    } else if (sel.kind === 'aws') {
      if (!chaosCloudBound()) throw new Error('No cloud API is bound for chaos faults on this server (see docs/chaos.md, "Cloud faults")');
      const account = await awsAccount(ctx, sel.accountId);
      const found = await chaosCloudApi().aws.describeInstances(ctx, account, sel.region, sel.tags);
      const running = found.filter((i) => i.state === 'running' && tagsMatch(i.tags, sel.tags));
      if (running.length < found.length) res.warnings.push(`${found.length - running.length} matching instance(s) are not running and are left out`);
      candidates = running.map((i) => ({ id: i.instanceId, label: i.name ? `${i.name} (${i.instanceId})` : i.instanceId, locationId: null, meta: { state: i.state, az: i.az ?? null } }));
    } else if (sel.kind === 'aws_fis') {
      if (!chaosCloudBound()) throw new Error('No cloud API is bound for chaos faults on this server (see docs/chaos.md, "Cloud faults")');
      await awsAccount(ctx, sel.accountId);
      candidates = [{ id: sel.templateId, label: `FIS template ${sel.templateId} (${sel.region})`, locationId: null }];
    }
  } catch (err) {
    res.error = errorMessage(err);
    return res;
  }
  res.matched = candidates.length;
  const limit = sel.kind === 'aws_fis' ? candidates.length : blastLimit(candidates.length, blast);
  const ordered =
    pick === 'random' && !preferred.length ? shuffle(candidates) : [...candidates.filter((c) => preferred.includes(c.id)), ...candidates.filter((c) => !preferred.includes(c.id))];
  res.selected = ordered.slice(0, limit);
  res.excluded = candidates.length - res.selected.length;
  if (!candidates.length) res.warnings.push('Nothing matches this selector right now');
  else if (res.selected.length === candidates.length && candidates.length > 0 && (sel.kind === 'kubernetes' || sel.kind === 'aws')) {
    res.warnings.push(`Every match is selected (${candidates.length} of ${candidates.length})`);
  }
  if (pick === 'first' && res.excluded > 0 && (sel.kind === 'kubernetes' || sel.kind === 'aws') && !preferred.length) {
    res.warnings.push(`A run picks ${res.selected.length} of ${candidates.length} at random`);
  }
  return res;
}

/** Resolves every target used by a fault step (unused targets are skipped). */
export async function resolveTargets(ctx: Ctx, def: ChaosDefinition, pick: 'random' | 'first' = 'first'): Promise<TargetResolution[]> {
  const used = new Set(def.steps.flatMap((s) => (s.kind === 'fault' ? [s.targetId] : [])));
  return Promise.all(def.targets.filter((t) => used.has(t.id)).map((t) => resolveTarget(ctx, t, def.blastRadius, pick)));
}
