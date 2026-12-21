// DORA metrics over recorded deployments: deployment frequency, lead time for changes, change
// failure rate and failed deployment recovery time, with performance bands and trends.
import { sql, type SQL } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import {
  doraBand,
  overallBand,
  type DoraMetric,
  type DoraSettings,
  type DoraSummary,
  type FailureReason,
  type LeadTimeBreakdown,
} from '../../shared/devtools';
import { query } from '../metrics/db';
import { doraSettings } from './settings';
import { DAY } from './util';

export interface DoraQuery {
  from: number;
  to: number;
  services?: string[];
  /** Defaults to the production environments in the DORA settings. */
  envs?: string[];
  repos?: string[];
}

const list = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

export function doraScope(q: { envs: string[]; services?: string[]; repos?: string[] }): SQL {
  if (!q.envs.length) return sql`false`;
  const parts: SQL[] = [sql`d.env in (${list(q.envs)})`];
  if (q.services?.length) parts.push(sql`d.service in (${list(q.services)})`);
  if (q.repos?.length) parts.push(sql`d.repo in (${list(q.repos)})`);
  return sql.join(parts, sql` and `);
}

export const bucketFor = (rangeMs: number) => (rangeMs > 31 * DAY ? 7 * DAY : DAY);

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const n0 = (v: unknown) => numOrNull(v) ?? 0;
const iso = (ms: number) => new Date(ms).toISOString();

function seriesOf(from: number, to: number, bucketMs: number, values: Map<number, number | null>, empty: number | null): Array<[number, number | null]> {
  const out: Array<[number, number | null]> = [];
  for (let b = 0, t = from; t < to; b++, t += bucketMs) out.push([t, values.has(b) ? values.get(b)! : empty]);
  return out;
}

function metric(value: number | null, previous: number | null, band: DoraMetric['band'], series: DoraMetric['series']): DoraMetric {
  return { value, previous, band, series };
}

export async function doraSummary(ctx: Ctx, q: DoraQuery, settings?: DoraSettings): Promise<DoraSummary> {
  const s = settings ?? (await doraSettings(ctx));
  const envs = q.envs?.length ? q.envs : s.prodEnvs;
  const from = q.from;
  const to = Math.max(q.to, from + 60_000);
  const range = to - from;
  const prevFrom = from - range;
  const bucketMs = bucketFor(range);
  const scope = doraScope({ envs, services: q.services, repos: q.repos });
  const inRange = sql`d.started_at >= ${iso(prevFrom)}::timestamptz and d.started_at < ${iso(to)}::timestamptz`;
  const isCur = sql`d.started_at >= ${iso(from)}::timestamptz`;
  const bucket = sql`floor((extract(epoch from d.started_at) * 1000 - ${from}) / ${bucketMs})::int`;
  const days = range / DAY;
  const t = s.thresholds;

  // Deployment frequency: successful deploys per service and environment per day.
  const [freq] = await query<{ cur: string; prev: string; scur: string; sprev: string; has_any: boolean }>(
    ctx,
    sql`select count(*) filter (where ${isCur}) as cur, count(*) filter (where not ${isCur}) as prev,
          count(distinct coalesce(d.service, d.repo) || '|' || d.env) filter (where ${isCur}) as scur,
          count(distinct coalesce(d.service, d.repo) || '|' || d.env) filter (where not ${isCur}) as sprev,
          exists (select 1 from devtools_deployments d where ${scope}) as has_any
        from devtools_deployments d where ${scope} and d.status = 'success' and ${inRange}`,
  );
  const total = n0(freq?.cur);
  const services = n0(freq?.scur);
  const hasAny = freq?.has_any === true;
  const freqValue = total ? total / Math.max(1, services) / days : hasAny ? 0 : null;
  const prevTotal = n0(freq?.prev);
  const freqPrev = prevTotal ? prevTotal / Math.max(1, n0(freq?.sprev)) / days : hasAny ? 0 : null;
  const freqRows = await query<{ b: number; n: string }>(
    ctx,
    sql`select ${bucket} as b, count(*) as n from devtools_deployments d
        where ${scope} and d.status = 'success' and ${isCur} and d.started_at < ${iso(to)}::timestamptz group by 1`,
  );
  const perBucket = new Map(freqRows.map((r) => [Number(r.b), n0(r.n) / Math.max(1, services) / (bucketMs / DAY)]));

  // Lead time for changes: per change (pull request or direct commit), first commit → deployed.
  const lead = await query<{ cur: boolean; p50: number | null; p90: number | null; coding: number | null; review: number | null; waiting: number | null; deploying: number | null; n: string }>(
    ctx,
    sql`select ${isCur} as cur,
          percentile_cont(0.5) within group (order by c.lead_time_ms) as p50,
          percentile_cont(0.9) within group (order by c.lead_time_ms) as p90,
          percentile_cont(0.5) within group (order by c.coding_ms) as coding,
          percentile_cont(0.5) within group (order by c.review_ms) as review,
          percentile_cont(0.5) within group (order by c.waiting_ms) as waiting,
          percentile_cont(0.5) within group (order by c.deploying_ms) as deploying,
          count(*) as n
        from devtools_deployment_changes c join devtools_deployments d on d.id = c.deployment_id
        where ${scope} and d.status = 'success' and ${inRange} group by 1`,
  );
  const leadCur = lead.find((r) => r.cur === true);
  const leadPrev = lead.find((r) => r.cur === false);
  const breakdown: LeadTimeBreakdown | null = leadCur
    ? {
        codingMs: Math.round(n0(leadCur.coding)),
        reviewMs: Math.round(n0(leadCur.review)),
        waitingMs: Math.round(n0(leadCur.waiting)),
        deployingMs: Math.round(n0(leadCur.deploying)),
        totalMs: Math.round(n0(leadCur.p50)),
        changes: n0(leadCur.n),
      }
    : null;
  const leadRows = await query<{ b: number; v: number | null }>(
    ctx,
    sql`select ${bucket} as b, percentile_cont(0.5) within group (order by c.lead_time_ms) as v
        from devtools_deployment_changes c join devtools_deployments d on d.id = c.deployment_id
        where ${scope} and d.status = 'success' and ${isCur} and d.started_at < ${iso(to)}::timestamptz group by 1`,
  );
  const leadValue = numOrNull(leadCur?.p50);

  // Change failure rate: failed share of finished deployments (canceled ones are not counted).
  const cfr = await query<{ cur: boolean; total: string; failed: string }>(
    ctx,
    sql`select ${isCur} as cur, count(*) as total, count(*) filter (where d.failed) as failed
        from devtools_deployments d where ${scope} and d.status in ('success', 'failed') and ${inRange} group by 1`,
  );
  const cfrCur = cfr.find((r) => r.cur === true);
  const cfrPrev = cfr.find((r) => r.cur === false);
  const pct = (r?: { total: string; failed: string }) => (r && n0(r.total) ? (n0(r.failed) / n0(r.total)) * 100 : null);
  const reasonRows = await query<{ reason: string | null; n: string }>(
    ctx,
    sql`select d.failure_reason as reason, count(*) as n from devtools_deployments d
        where ${scope} and d.status in ('success', 'failed') and d.failed and ${isCur} and d.started_at < ${iso(to)}::timestamptz group by 1`,
  );
  const reasons: Partial<Record<FailureReason, number>> = {};
  for (const r of reasonRows) reasons[(r.reason ?? 'status') as FailureReason] = n0(r.n);
  const cfrRows = await query<{ b: number; total: string; failed: string }>(
    ctx,
    sql`select ${bucket} as b, count(*) as total, count(*) filter (where d.failed) as failed from devtools_deployments d
        where ${scope} and d.status in ('success', 'failed') and ${isCur} and d.started_at < ${iso(to)}::timestamptz group by 1`,
  );

  // Failed deployment recovery time: failed deploy → next good deploy or resolved alert.
  const rec = await query<{ cur: boolean; med: number | null; recovered: string; open: string }>(
    ctx,
    sql`select ${isCur} as cur, percentile_cont(0.5) within group (order by d.recovery_ms) as med,
          count(*) filter (where d.recovered_at is not null) as recovered, count(*) filter (where d.recovered_at is null) as open
        from devtools_deployments d where ${scope} and d.failed and ${inRange} group by 1`,
  );
  const recCur = rec.find((r) => r.cur === true);
  const recPrev = rec.find((r) => r.cur === false);
  const recRows = await query<{ b: number; v: number | null }>(
    ctx,
    sql`select ${bucket} as b, percentile_cont(0.5) within group (order by d.recovery_ms) as v from devtools_deployments d
        where ${scope} and d.failed and ${isCur} and d.started_at < ${iso(to)}::timestamptz group by 1`,
  );

  const freqBand = doraBand('deploymentFrequency', freqValue, t);
  const leadBand = doraBand('leadTime', leadValue, t);
  const cfrValue = pct(cfrCur);
  const cfrBand = doraBand('changeFailureRate', cfrValue, t);
  const recValue = numOrNull(recCur?.med);
  const recBand = doraBand('recoveryTime', recValue, t);
  return {
    from,
    to,
    bucketMs,
    envs,
    deploymentFrequency: { ...metric(freqValue, freqPrev, freqBand, seriesOf(from, to, bucketMs, perBucket, hasAny ? 0 : null)), total, services },
    leadTime: {
      ...metric(leadValue, numOrNull(leadPrev?.p50), leadBand, seriesOf(from, to, bucketMs, new Map(leadRows.map((r) => [Number(r.b), numOrNull(r.v)])), null)),
      p90: numOrNull(leadCur?.p90),
      breakdown,
    },
    changeFailureRate: {
      ...metric(
        cfrValue,
        pct(cfrPrev),
        cfrBand,
        seriesOf(from, to, bucketMs, new Map(cfrRows.map((r) => [Number(r.b), n0(r.total) ? (n0(r.failed) / n0(r.total)) * 100 : null])), null),
      ),
      failed: n0(cfrCur?.failed),
      total: n0(cfrCur?.total),
      reasons,
    },
    recoveryTime: {
      ...metric(recValue, numOrNull(recPrev?.med), recBand, seriesOf(from, to, bucketMs, new Map(recRows.map((r) => [Number(r.b), numOrNull(r.v)])), null)),
      recovered: n0(recCur?.recovered),
      open: n0(recCur?.open),
    },
    band: overallBand([freqBand, leadBand, cfrBand, recBand]),
  };
}
