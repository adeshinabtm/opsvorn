// Background work for Kubernetes (leader only): the inventory built from Kubernetes metrics every
// minute, and retention (objects that stopped being refreshed are marked deleted, then purged).
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { K8S_LIMITS, type K8sClusterMeta } from '../../shared/kubernetes';
import { recordChangeEvents } from '../intake/changes';
import { query } from '../metrics/db';
import type { TelemetryRuntime } from '../runtime';
import { removalEvents } from './changes';
import { markStaleManifests, purgeManifests } from './manifests';
import { runK8sInventory } from './metrics-inventory';
import { markStale, purgeKubernetes } from './store';

/** Metrics within this window mean the cluster is still reporting (node removals are real). */
const METRICS_LIVE_MS = 5 * 60_000;
/** Purge deleted objects and silent clusters every this many retention runs. */
const PURGE_EVERY = 10;

/** Marks stale objects deleted, records node removals and, every few runs, purges old rows. */
export async function runK8sRetention(ctx: Ctx, now = Date.now(), purge = true): Promise<{ removed: number; purged: number }> {
  const removed = await markStale(ctx, now);
  try {
    await markStaleManifests(ctx, now);
  } catch (err) {
    ctx.log.warn(`kubernetes retention: marking stale object specs failed: ${errorMessage(err)}`);
  }
  if (removed.length) {
    const rows = await query<{ name: string; meta: K8sClusterMeta | null }>(ctx, sql`select name, meta from k8s_clusters`);
    const lastMetrics = new Map(rows.map((r) => [r.name, r.meta?.lastMetricsAt ?? null]));
    const live = (cluster: string) => {
      const at = lastMetrics.get(cluster);
      return typeof at === 'number' && now - at <= METRICS_LIVE_MS;
    };
    const changes = removalEvents(removed, now, live);
    if (changes.length) {
      try {
        await recordChangeEvents(ctx, changes);
      } catch (err) {
        ctx.log.warn(`kubernetes retention: recording node removals failed: ${errorMessage(err)}`);
      }
    }
  }
  let purged = 0;
  if (purge) {
    const res = await purgeKubernetes(ctx, now);
    purged = res.objects;
    await purgeManifests(ctx, now).catch((err) => ctx.log.warn(`kubernetes retention: purging object specs failed: ${errorMessage(err)}`));
    if (res.clusters) ctx.log.info(`kubernetes: removed ${res.clusters} cluster${res.clusters === 1 ? '' : 's'} silent for ${Math.round(K8S_LIMITS.clusterRetentionMs / 86_400_000)} days`);
  }
  return { removed: removed.length, purged };
}

export const kubernetesRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    let runs = 0;
    return [
      {
        name: 'kubernetes.inventory',
        intervalMs: 60_000,
        leaderOnly: true,
        firstDelayMs: 10_000,
        fn: async () => {
          const res = await runK8sInventory(ctx);
          if (res.clusters) ctx.log.debug(`kubernetes inventory: ${res.clusters} clusters, ${res.objects} objects (${res.written} written, ${res.gone} gone) from ${res.rows} series`);
        },
      },
      {
        name: 'kubernetes.retention',
        intervalMs: 60_000,
        leaderOnly: true,
        firstDelayMs: 30_000,
        fn: () => runK8sRetention(ctx, Date.now(), runs++ % PURGE_EVERY === 0),
      },
    ];
  },
  services: () => [],
};
