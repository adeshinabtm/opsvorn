// Background loops of Data Observability (leader only): monitor evaluation (late jobs, stale
// datasets, settled pipeline runs), freshness metrics, warehouse checks and schema snapshots, and
// retention of raw events and check results.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import type { TelemetryRuntime } from '../runtime';
import { emitFreshness, settleSyntheticRuns } from './emit';
import { evaluateMonitors } from './monitors';
import { DAY } from './util';
import { runDueChecks, runDueSnapshots } from './warehouse';

export const RETENTION = { eventsDays: 30, checkResultsDays: 30, assertionsDays: 90, versionsDays: 90 };
const DELETE_BATCH = 5000;

async function deleteBatched(ctx: Pick<Ctx, 'db'>, table: string, column: string, before: Date): Promise<number> {
  const t = sql.identifier(table);
  const c = sql.identifier(column);
  let total = 0;
  for (let i = 0; i < 200; i++) {
    const res = await ctx.db.execute(sql`DELETE FROM ${t} WHERE id IN (SELECT id FROM ${t} WHERE ${c} < ${before.toISOString()}::timestamptz LIMIT ${DELETE_BATCH}) RETURNING 1 AS x`);
    const n = ((res as { rows?: unknown[] }).rows ?? []).length;
    total += n;
    if (n < DELETE_BATCH) break;
  }
  return total;
}

export async function applyDataRetention(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<{ events: number; checkResults: number; assertions: number; versions: number }> {
  const before = (days: number) => new Date(now - days * DAY);
  return {
    events: await deleteBatched(ctx, 'dataobs_events', 'received_at', before(RETENTION.eventsDays)),
    checkResults: await deleteBatched(ctx, 'dataobs_check_results', 'at', before(RETENTION.checkResultsDays)),
    assertions: await deleteBatched(ctx, 'dataobs_assertions', 'at', before(RETENTION.assertionsDays)),
    versions: await deleteBatched(ctx, 'dataobs_dataset_versions', 'at', before(RETENTION.versionsDays)),
  };
}

export const dataObsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'dataobs.monitors',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 15_000,
      fn: async () => {
        await settleSyntheticRuns(ctx);
        const sum = await evaluateMonitors(ctx);
        if (sum.opened || sum.resolved) ctx.log.debug('dataobs monitors', sum);
      },
    },
    {
      name: 'dataobs.freshness',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 45_000,
      fn: () => emitFreshness(ctx),
    },
    {
      name: 'dataobs.checks',
      intervalMs: 30_000,
      leaderOnly: true,
      firstDelayMs: 20_000,
      fn: () => runDueChecks(ctx),
    },
    {
      name: 'dataobs.snapshots',
      intervalMs: 5 * 60_000,
      leaderOnly: true,
      firstDelayMs: 60_000,
      fn: () => runDueSnapshots(ctx),
    },
    {
      name: 'dataobs.retention',
      intervalMs: 60 * 60_000,
      leaderOnly: true,
      firstDelayMs: 120_000,
      fn: async () => {
        const run = await applyDataRetention(ctx);
        if (run.events || run.checkResults || run.assertions || run.versions) ctx.log.debug('dataobs retention', run);
      },
    },
  ],
  services: () => [],
};
