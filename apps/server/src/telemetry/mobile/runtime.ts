// Background loops for mobile RUM (see ../runtime.ts): release-health monitors, retention and the
// `mobile.crash_free_sessions` / `mobile.crash_free_users` gauges.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { crashFreeRate } from '../../shared/mobile';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { num, rows } from '../rum/sqlutil';
import type { TelemetryRuntime } from '../runtime';
import { runMobileMonitors } from './monitors';
// Registers mobile crashes and sessions with unified error tracking.
import './errorsource';

const DAY_MS = 86_400_000;
const GAUGE_WINDOW_MS = 60 * 60_000;

export interface MobilePruneResult {
  crashes: number;
  sessions: number;
  views: number;
  appStarts: number;
  issues: number;
  releases: number;
}

/** Deletes mobile data older than OPSVORN_RUM_RETENTION_DAYS in bounded batches. Symbol files are kept. */
export async function pruneMobile(ctx: Pick<Ctx, 'db' | 'config'>, now = Date.now(), batchSize = 5000, budgetMs = 20_000): Promise<MobilePruneResult> {
  const cutoff = new Date(now - ctx.config.rumRetentionDays * DAY_MS).toISOString();
  const started = Date.now();
  const size = Math.max(1, Math.floor(batchSize));
  // Table and column names are constants below; the cutoff is a formatted ISO date.
  const batched = async (table: string, col: string, key: string): Promise<number> => {
    let total = 0;
    for (;;) {
      const res = await ctx.db.execute(
        sql.raw(`with doomed as (
          delete from ${table} where (${key}) in (select ${key} from ${table} where ${col} < '${cutoff}'::timestamptz order by ${col} limit ${size})
          returning 1) select count(*)::int as n from doomed`),
      );
      const n = num(rows<{ n: unknown }>(res)[0]?.n);
      total += n;
      if (n < size || Date.now() - started > budgetMs) return total;
    }
  };
  const crashes = await batched('mobile_crashes', 'ts', 'id');
  const views = await batched('mobile_views', 'ts', 'app_id, view_id');
  const appStarts = await batched('mobile_app_starts', 'ts', 'id');
  const sessions = await batched('mobile_sessions', 'last_seen_at', 'app_id, id');
  const count = async (statement: ReturnType<typeof sql>) => num(rows<{ n: unknown }>(await ctx.db.execute(statement))[0]?.n);
  const issues = await count(sql`
    with doomed as (delete from mobile_issues where last_seen_at < ${cutoff}::timestamptz returning 1)
    select count(*)::int as n from doomed`);
  const releases = await count(sql`
    with doomed as (delete from mobile_releases where last_seen_at < ${cutoff}::timestamptz returning 1)
    select count(*)::int as n from doomed`);
  return { crashes, sessions, views, appStarts, issues, releases };
}

interface GaugeRaw {
  name: string;
  service: string;
  env: string | null;
  platform: string;
  sessions: unknown;
  crashed: unknown;
  users: unknown;
  crashed_users: unknown;
}

/** Crash-free rates over the last hour per app and environment, as gauges for dashboards and SLOs. */
export async function emitCrashFreeGauges(ctx: Ctx, now = Date.now()): Promise<number> {
  const res = await ctx.db.execute(sql`
    select a.name, a.service, coalesce(s.env, a.env) as env, m.platform,
           count(*)::int as sessions, count(*) filter (where s.crashed)::int as crashed,
           count(distinct coalesce(s.user_id, 'session:' || s.id))::int as users,
           count(distinct coalesce(s.user_id, 'session:' || s.id)) filter (where s.crashed)::int as crashed_users
    from mobile_sessions s
    join rum_apps a on a.id = s.app_id
    join mobile_apps m on m.app_id = s.app_id
    where s.started_at >= ${new Date(now - GAUGE_WINDOW_MS).toISOString()}::timestamptz
      and s.started_at < ${new Date(now).toISOString()}::timestamptz and not s.synthetic
    group by a.name, a.service, coalesce(s.env, a.env), m.platform
    limit 5000`);
  const samples: MetricSampleInput[] = [];
  for (const r of rows<GaugeRaw>(res)) {
    const tags: Record<string, string> = { app: r.name, service: r.service, platform: r.platform };
    if (r.env) tags.env = r.env;
    const bySessions = crashFreeRate(num(r.sessions), num(r.crashed));
    const byUsers = crashFreeRate(num(r.users), num(r.crashed_users));
    if (bySessions !== null) samples.push({ name: 'mobile.crash_free_sessions', kind: 'gauge', timestamp: now, value: bySessions, tags, unit: 'percent' });
    if (byUsers !== null) samples.push({ name: 'mobile.crash_free_users', kind: 'gauge', timestamp: now, value: byUsers, tags, unit: 'percent' });
  }
  if (samples.length) await ingestMetrics(ctx, samples, { now });
  return samples.length;
}

export const mobileRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'mobile-monitors', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => runMobileMonitors(ctx) },
    { name: 'mobile-crash-free-gauges', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 25_000, fn: () => emitCrashFreeGauges(ctx) },
    // Space is reclaimed by autovacuum (Postgres) or the engine's vacuum (PGlite).
    { name: 'mobile-retention', intervalMs: 5 * 60_000, leaderOnly: true, firstDelayMs: 40_000, fn: () => pruneMobile(ctx) },
  ],
  services: () => [],
};
