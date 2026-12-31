// Read models of the Synthetics pages: the tests overview (uptime, flakiness, last result per location),
// a test's stats by location, and its results, merging scheduled check results with on-demand and CI
// runs.
import { and, asc, desc, eq, inArray, lt, sql } from 'drizzle-orm';
import { checkResults, monitorLocationState, monitors, syntheticRuns, syntheticTestKeys } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { Monitor } from '../../engine/ingest';
import type { DeviceId, MobileDevice, MobilePlatform, SyntheticDetails, SyntheticRunDetail, SyntheticRunSummary, SyntheticTestSummary, SyntheticTestType } from '../../shared/types';
import { isSyntheticTestType, RESULT_ARTIFACT, SYNTHETIC_TEST_TYPES } from '../../shared/types';
import { presentRun, type RunRow } from './runs';

type Db = Pick<Ctx, 'db'>;
type ResultRow = typeof checkResults.$inferSelect;

const rowsOf = <T>(res: unknown): T[] => ((res as { rows?: T[] }).rows ?? []) as T[];

export const WINDOWS: Record<string, { ms: number; bucket: string; bucketMs: number }> = {
  '1h': { ms: 3_600_000, bucket: '1 minute', bucketMs: 60_000 },
  '24h': { ms: 86_400_000, bucket: '30 minutes', bucketMs: 1_800_000 },
  '7d': { ms: 7 * 86_400_000, bucket: '3 hours', bucketMs: 3 * 3_600_000 },
  '30d': { ms: 30 * 86_400_000, bucket: '12 hours', bucketMs: 12 * 3_600_000 },
};

function stepCount(m: Pick<Monitor, 'type' | 'config'>): number {
  const c = m.config as { steps?: unknown[]; script?: string };
  if (Array.isArray(c.steps) && c.steps.length) return c.steps.length;
  return m.type === 'api' ? 1 : c.script ? 1 : 0;
}

/** URL-safe key from a test name ("Checkout API flow" → "checkout-api-flow"). */
export function slugKey(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 90) || 'test'
  );
}

/**
 * Each test's key for CI and tests as code: the key it was synced with, else the slug of its name
 * (numbered when taken), so `--test checkout-api-flow` works before a test was ever synced.
 */
export async function testKeys(ctx: Db, ids?: string[]): Promise<Map<string, string>> {
  const [rows, tests] = await Promise.all([
    ctx.db.select().from(syntheticTestKeys),
    ctx.db
      .select({ id: monitors.id, name: monitors.name })
      .from(monitors)
      .where(inArray(monitors.type, [...SYNTHETIC_TEST_TYPES]))
      .orderBy(asc(monitors.name), asc(monitors.createdAt)),
  ]);
  const keys = new Map(rows.map((r) => [r.monitorId, r.key]));
  const used = new Set(keys.values());
  for (const t of tests) {
    if (keys.has(t.id)) continue;
    const base = slugKey(t.name);
    let key = base;
    for (let i = 2; used.has(key); i++) key = `${base}-${i}`;
    used.add(key);
    keys.set(t.id, key);
  }
  if (!ids) return keys;
  return new Map(ids.flatMap((id) => (keys.has(id) ? [[id, keys.get(id)!] as const] : [])));
}

/** Every API and browser test with its 24-hour uptime, average duration and flakiness. */
export async function testsOverview(ctx: Db): Promise<SyntheticTestSummary[]> {
  const tests = await ctx.db.select().from(monitors).where(inArray(monitors.type, [...SYNTHETIC_TEST_TYPES]));
  if (!tests.length) return [];
  const ids = tests.map((t) => t.id);
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const idList = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const [stats, flips, states, keys, recentRuns] = await Promise.all([
    ctx.db.execute(sql`
      select monitor_id::text as id, count(*)::int as n, count(*) filter (where status = 'up')::int as up, avg(latency_ms)::float8 as avg
      from check_results where created_at >= ${since}::timestamptz and monitor_id in (${idList})
      group by monitor_id`),
    ctx.db.execute(sql`
      select id, count(*) filter (where prev is not null)::int as pairs, count(*) filter (where prev is not null and prev <> status)::int as flips
      from (
        select monitor_id::text as id, status, lag(status) over (partition by monitor_id, location_id order by created_at) as prev
        from check_results where created_at >= ${since}::timestamptz and monitor_id in (${idList})
      ) s group by id`),
    ctx.db.select().from(monitorLocationState).where(inArray(monitorLocationState.monitorId, ids)),
    testKeys(ctx, ids),
    ctx.db
      .select({ testId: syntheticRuns.testId, at: syntheticRuns.createdAt })
      .from(syntheticRuns)
      .where(and(inArray(syntheticRuns.testId, ids), sql`${syntheticRuns.createdAt} >= ${since}::timestamptz`)),
  ]);
  const statBy = new Map(rowsOf<{ id: string; n: number; up: number; avg: number | null }>(stats).map((r) => [r.id, r]));
  const flipBy = new Map(rowsOf<{ id: string; pairs: number; flips: number }>(flips).map((r) => [r.id, r]));
  const lastRunBy = new Map<string, number>();
  for (const r of recentRuns) if (r.testId) lastRunBy.set(r.testId, Math.max(lastRunBy.get(r.testId) ?? 0, r.at.getTime()));
  return tests
    .map((m): SyntheticTestSummary => {
      const s = statBy.get(m.id);
      const f = flipBy.get(m.id);
      const loc = states.filter((x) => x.monitorId === m.id && x.lastResultAt);
      const lastScheduled = Math.max(0, ...loc.map((x) => x.lastResultAt!.getTime()));
      const lastRun = Math.max(lastScheduled, lastRunBy.get(m.id) ?? 0);
      const config = m.config as { devices?: DeviceId[] | MobileDevice[]; platform?: MobilePlatform };
      return {
        id: m.id,
        name: m.name,
        type: m.type as SyntheticTestType,
        enabled: m.enabled,
        status: m.status,
        tags: m.tags,
        locations: m.locations,
        intervalSeconds: m.intervalSeconds,
        key: keys.get(m.id) ?? null,
        steps: stepCount(m),
        devices: m.type === 'browser' ? (config.devices as DeviceId[] | undefined) ?? [] : [],
        ...(m.type === 'mobile' ? { platform: config.platform, ...(config.devices?.length ? { mobileDevices: config.devices as MobileDevice[] } : {}) } : {}),
        uptime: s && s.n ? s.up / s.n : null,
        avgDurationMs: s?.avg != null ? Math.round(s.avg) : null,
        flakiness: f && f.pairs ? f.flips / f.pairs : 0,
        lastResults: loc
          .map((x) => ({ locationId: x.locationId, status: (x.status === 'down' ? 'down' : 'up') as 'up' | 'down', latencyMs: x.lastLatencyMs ?? 0, at: x.lastResultAt!.toISOString() }))
          .sort((a, b) => a.locationId.localeCompare(b.locationId)),
        lastRunAt: lastRun ? new Date(lastRun).toISOString() : null,
        serviceId: m.serviceId,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface LocationStats {
  locationId: string;
  runs: number;
  uptime: number | null;
  avgMs: number | null;
  p95Ms: number | null;
}

export interface DurationPoint {
  t: string;
  locationId: string;
  avgMs: number;
  up: number;
  n: number;
}

/** Uptime and duration of a test's scheduled runs by location, plus a duration series. */
export async function testStats(ctx: Db, testId: string, window: keyof typeof WINDOWS): Promise<{ locations: LocationStats[]; series: DurationPoint[] }> {
  const w = WINDOWS[window] ?? WINDOWS['24h']!;
  const since = new Date(Date.now() - w.ms).toISOString();
  const [byLoc, series] = await Promise.all([
    ctx.db.execute(sql`
      select location_id as "locationId", count(*)::int as runs,
        (count(*) filter (where status = 'up'))::float8 / greatest(count(*), 1) as uptime,
        avg(latency_ms)::float8 as "avgMs",
        percentile_cont(0.95) within group (order by latency_ms)::float8 as "p95Ms"
      from check_results where monitor_id = ${testId}::uuid and created_at >= ${since}::timestamptz
      group by location_id order by location_id`),
    ctx.db.execute(sql`
      select date_bin(${w.bucket}::interval, created_at, timestamptz '2000-01-01') as t, location_id as "locationId",
        avg(latency_ms)::float8 as "avgMs", count(*) filter (where status = 'up')::int as up, count(*)::int as n
      from check_results where monitor_id = ${testId}::uuid and created_at >= ${since}::timestamptz
      group by 1, 2 order by 1`),
  ]);
  return {
    locations: rowsOf<LocationStats>(byLoc).map((r) => ({
      locationId: r.locationId,
      runs: Number(r.runs),
      uptime: r.uptime == null ? null : Number(r.uptime),
      avgMs: r.avgMs == null ? null : Math.round(Number(r.avgMs)),
      p95Ms: r.p95Ms == null ? null : Math.round(Number(r.p95Ms)),
    })),
    series: rowsOf<{ t: Date | string; locationId: string; avgMs: number; up: number; n: number }>(series).map((r) => ({
      t: new Date(r.t).toISOString(),
      locationId: r.locationId,
      avgMs: Math.round(Number(r.avgMs)),
      up: Number(r.up),
      n: Number(r.n),
    })),
  };
}

/** Scheduled check results presented like runs (ids are the numeric result ids). */
export function presentResult(m: Pick<Monitor, 'id' | 'name' | 'type'>, r: ResultRow, names?: Map<string, string>): SyntheticRunSummary {
  return {
    id: String(r.id),
    testId: m.id,
    testName: m.name,
    testType: m.type as SyntheticTestType,
    batchId: null,
    locationId: r.locationId,
    ...(names?.get(r.locationId) ? { locationName: names.get(r.locationId) } : {}),
    device: null,
    trigger: 'schedule',
    status: r.status === 'down' ? 'failed' : 'passed',
    blocking: true,
    attempt: 1,
    flaky: false,
    durationMs: r.latencyMs,
    message: r.message,
    traceId: r.traceId,
    artifact: r.artifact,
    createdBy: null,
    createdAt: r.createdAt.toISOString(),
    startedAt: r.createdAt.toISOString(),
    finishedAt: r.createdAt.toISOString(),
  };
}

/** Step screenshots of scheduled runs point at the result's own artifact with '@result'. */
export function resolveResultArtifacts(details: SyntheticDetails | null, artifact: string | null): SyntheticDetails | null {
  if (!details) return details;
  const fix = <T extends { screenshot?: string }>(s: T): T => (s.screenshot === RESULT_ARTIFACT ? { ...s, screenshot: artifact ?? undefined } : s);
  return {
    ...details,
    ...(details.steps ? { steps: details.steps.map(fix) } : {}),
    ...(details.devices ? { devices: details.devices.map((d) => ({ ...d, steps: d.steps.map(fix) })) } : {}),
  };
}

export async function resultDetail(ctx: Db, id: number, names: Map<string, string>): Promise<SyntheticRunDetail | null> {
  const [r] = await ctx.db.select().from(checkResults).where(eq(checkResults.id, id));
  if (!r) return null;
  const [m] = await ctx.db.select({ id: monitors.id, name: monitors.name, type: monitors.type }).from(monitors).where(eq(monitors.id, r.monitorId));
  if (!m || !isSyntheticTestType(m.type)) return null;
  let lastSuccess: SyntheticRunDetail['lastSuccess'] = null;
  if (r.status === 'down') {
    const [prev] = await ctx.db
      .select()
      .from(checkResults)
      .where(and(eq(checkResults.monitorId, r.monitorId), eq(checkResults.locationId, r.locationId), eq(checkResults.status, 'up'), lt(checkResults.id, r.id), sql`${checkResults.details} is not null`))
      .orderBy(desc(checkResults.id))
      .limit(1);
    if (prev) lastSuccess = { id: String(prev.id), details: resolveResultArtifacts(prev.details as SyntheticDetails | null, prev.artifact), createdAt: prev.createdAt.toISOString() };
  }
  return {
    ...presentResult(m, r, names),
    details: resolveResultArtifacts(r.details as SyntheticDetails | null, r.artifact),
    taskId: null,
    logs: [],
    lastSuccess,
  };
}

export interface ResultsPage {
  items: SyntheticRunSummary[];
  /** Pass as `before` for the next page. */
  next: string | null;
}

/** A test's scheduled results and runs (manual, CI, preview), newest first. */
export async function testResults(
  ctx: Db,
  m: Pick<Monitor, 'id' | 'name' | 'type'>,
  opts: { limit: number; before?: Date; trigger?: string; status?: string; locationId?: string },
  names: Map<string, string>,
): Promise<ResultsPage> {
  const before = opts.before ?? new Date(Date.now() + 60_000);
  const wantScheduled = !opts.trigger || opts.trigger === 'schedule';
  const wantRuns = !opts.trigger || opts.trigger !== 'schedule';
  const failedOnly = opts.status === 'failed';
  const [scheduled, runs] = await Promise.all([
    wantScheduled
      ? ctx.db
          .select()
          .from(checkResults)
          .where(
            and(
              eq(checkResults.monitorId, m.id),
              lt(checkResults.createdAt, before),
              failedOnly ? eq(checkResults.status, 'down') : undefined,
              opts.locationId ? eq(checkResults.locationId, opts.locationId) : undefined,
            ),
          )
          .orderBy(desc(checkResults.createdAt))
          .limit(opts.limit)
      : Promise.resolve([] as ResultRow[]),
    wantRuns
      ? ctx.db
          .select()
          .from(syntheticRuns)
          .where(
            and(
              eq(syntheticRuns.testId, m.id),
              lt(syntheticRuns.createdAt, before),
              opts.trigger ? eq(syntheticRuns.trigger, opts.trigger) : undefined,
              failedOnly ? inArray(syntheticRuns.status, ['failed', 'error']) : undefined,
              opts.locationId ? eq(syntheticRuns.locationId, opts.locationId) : undefined,
            ),
          )
          .orderBy(desc(syntheticRuns.createdAt))
          .limit(opts.limit)
      : Promise.resolve([] as RunRow[]),
  ]);
  const items = [...scheduled.map((r) => presentResult(m, r, names)), ...runs.map((r) => presentRun(r, names))]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, opts.limit);
  const full = scheduled.length === opts.limit || runs.length === opts.limit;
  return { items, next: full && items.length ? items[items.length - 1]!.createdAt : null };
}
