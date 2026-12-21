// Applies normalized provider records to the stores, honoring the integration's record kinds and
// branch filter. A dry run (the "send test event" button) only describes what would be stored.
import type { Ctx } from '../../engine/context';
import type { DevtoolsProduced } from '../../shared/devtools';
import { ingestPipeline } from './ci';
import { describeDeployment, ingestDeployment, resolveDeployment } from './deployments';
import { ingestFlag, resolveFlag } from './flags';
import type { IngestSource } from './integrations';
import type { Normalized } from './model';
import { normalizeRepo } from './repo';
import { branchAllowed, ingestPullRequest, ingestPush, ingestRelease } from './scm';

export interface IngestOptions {
  now?: number;
  dryRun?: boolean;
}

export interface IngestOutcome {
  produced: DevtoolsProduced;
  /** Human-readable descriptions of what was (or, in a dry run, would be) stored. */
  records: string[];
  /** Deployment ids created or updated. */
  deploymentIds: string[];
  /** Pipeline run ids created or updated. */
  runIds: string[];
}

const repoName = (url: string | null | undefined) => normalizeRepo(url)?.repo ?? 'an unknown repository';

export async function ingestNormalized(ctx: Ctx, source: IngestSource, n: Normalized, opts: IngestOptions = {}): Promise<IngestOutcome> {
  const now = opts.now ?? Date.now();
  const dry = opts.dryRun === true;
  const rec = source.config.record;
  const out: IngestOutcome = { produced: {}, records: [], deploymentIds: [], runIds: [] };
  const add = (k: keyof DevtoolsProduced, v: number) => {
    if (v > 0) out.produced[k] = (out.produced[k] ?? 0) + v;
  };

  // Source control first, so deployments in the same delivery can link the commits they ship.
  if (rec.commits) {
    for (const push of n.pushes) {
      if (push.deleted || !push.commits.length || !branchAllowed(source, push.branch)) continue;
      const where = `${repoName(push.repoUrl)}${push.branch ? ` ${push.branch}` : push.tag ? ` tag ${push.tag}` : ''}`;
      const count = dry ? push.commits.length : await ingestPush(ctx, source, push);
      if (count) out.records.push(`${count} commit${count === 1 ? '' : 's'} pushed to ${where}`);
      add('commits', count);
    }
  }
  if (rec.pull_requests) {
    for (const pr of n.pullRequests) {
      const count = dry ? 1 : await ingestPullRequest(ctx, source, pr);
      if (count) out.records.push(`Pull request #${pr.number} "${pr.title}" in ${repoName(pr.repoUrl)} (${pr.state})`);
      add('pullRequests', count);
    }
  }
  if (rec.releases) {
    for (const r of n.releases) {
      const count = dry ? 1 : await ingestRelease(ctx, source, r);
      if (count) out.records.push(`Release ${r.tag} of ${repoName(r.repoUrl)}`);
      add('releases', count);
    }
  }
  if (rec.pipelines) {
    for (const p of n.pipelines) {
      if (!branchAllowed(source, p.branch)) continue;
      const what = `${p.partial ? 'Job update for ' : ''}pipeline ${p.pipeline} run ${p.number ?? p.runId} on ${repoName(p.repoUrl)} (${p.partial ? p.jobs.map((j) => `${j.name}: ${j.status}`).join(', ') : p.status})`;
      if (dry) {
        out.records.push(what[0]!.toUpperCase() + what.slice(1));
        add('pipelines', p.partial ? 0 : 1);
        add('jobs', p.jobs.length);
        add('tests', p.jobs.reduce((s, j) => s + (j.tests?.length ?? 0), 0));
        continue;
      }
      const res = await ingestPipeline(ctx, source, p, now);
      if (!res.runIds.length) continue;
      out.records.push(what[0]!.toUpperCase() + what.slice(1));
      out.runIds.push(...res.runIds);
      add('pipelines', res.pipelines);
      add('jobs', res.jobs);
      add('tests', res.tests);
    }
  }
  if (rec.deployments) {
    for (const ev of n.deployments) {
      if (dry) {
        const r = await resolveDeployment(ctx, source, ev);
        if (!r.service && !r.repo) continue;
        out.records.push(describeDeployment(r, ev.status));
        add('deployments', 1);
        continue;
      }
      const res = await ingestDeployment(ctx, source, ev, now);
      if (!res) continue;
      out.deploymentIds.push(res.id);
      const r = await resolveDeployment(ctx, source, ev);
      out.records.push(describeDeployment(r, ev.status));
      add('deployments', 1);
    }
  }
  if (rec.flags) {
    for (const f of n.flags) {
      if (dry) {
        const { service, env } = await resolveFlag(ctx, source, f);
        out.records.push(`${f.kind === 'config' ? 'Config' : 'Flag'} ${f.key}: ${f.summary}${env ? ` (${env})` : ''}${service ? ` → ${service}` : ''}`);
        add('flags', 1);
        continue;
      }
      const count = await ingestFlag(ctx, source, f);
      if (count) out.records.push(`${f.kind === 'config' ? 'Config' : 'Flag'} ${f.key}: ${f.summary}`);
      add('flags', count);
    }
  }
  return out;
}
