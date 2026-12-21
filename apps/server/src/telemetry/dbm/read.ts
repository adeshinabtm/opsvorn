// Reads for the Database Monitoring API and UI: instances with health summaries, normalized queries,
// activity (wait groups, blocking trees), samples, plans and plan changes, recommendations, monitors.
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL } from 'drizzle-orm';
import { dbmInstances, dbmMonitorResults, dbmMonitors, dbmPlans, dbmRecommendations, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  DBM_INSTANCE_SERIES,
  hottestNode,
  nodeLabel,
  parsePlan,
  planNodes,
  WAIT_GROUPS,
  type DbmActivity,
  type DbmBlockingNode,
  type DbmInstance,
  type DbmInstanceMetrics,
  type DbmInstanceSummary,
  type DbmMonitor,
  type DbmMonitorResult,
  type DbmMonitorState,
  type DbmOverview,
  type DbmPlanChange,
  type DbmPlanDetail,
  type DbmPlanSummary,
  type DbmQueryDetail,
  type DbmQueryList,
  type DbmQueryRow,
  type DbmQuerySort,
  type DbmQueryTotals,
  type DbmRecommendation,
  type DbmRecommendationKind,
  type DbmRecommendationSeverity,
  type DbmRecommendationStatus,
  type DbmSample,
  type DbmSampleList,
  type DbmTableInfo,
  type Point,
} from '../../shared/dbm';
import { callersOf } from './apm';
import { getLive } from './collect';
import { normalizeOptions, toInstance, withTimeout, type InstanceRow } from './instances';
import { toMonitor } from './monitors';
import { at, ms, num, numOrNull, obj, rows, stepFor, strArray, textArray } from './sql';

const MIN = 60_000;
const SUMMARY_WINDOW_MS = 15 * MIN;
const SPARK_WINDOW_MS = 60 * MIN;
/** Executions listed on a query's page. */
const SLOWEST_EXECUTIONS = 20;

/** Bucket start (epoch ms) of a timestamp column. `step` is ours, never user input. */
const bucket = (column: string, step: number) => sql.raw(`(floor(extract(epoch from ${column}) * 1000 / ${Math.trunc(step)}) * ${Math.trunc(step)})::float8`);

/** Buckets covering [from, to). */
function bucketsOf(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let b = Math.floor(from / step) * step; b < to && out.length < 2000; b += step) out.push(b);
  return out;
}

function series(from: number, to: number, step: number, values: Map<number, number | null>, empty: (b: number) => number | null = () => null): Point[] {
  return bucketsOf(from, to, step).map((b) => [b, values.has(b) ? values.get(b)! : empty(b)]);
}

// ------------------------------------------------------------------------------ instances

const instanceFilter = (column: string, instanceId?: string | null): SQL => (instanceId ? sql`AND ${sql.raw(column)} = ${instanceId}::uuid` : sql``);

/** Health of each instance over the last 15 minutes, with an hour of queries/s. */
export async function instanceSummaries(ctx: Ctx, list: InstanceRow[], now = Date.now()): Promise<Map<string, DbmInstanceSummary>> {
  const out = new Map<string, DbmInstanceSummary>();
  if (!list.length) return out;
  const ids = textArray(list.map((r) => r.id));
  const since = at(now - SUMMARY_WINDOW_MS);
  const stats = await rows<Record<string, unknown>>(
    ctx.db,
    sql`SELECT instance_id::text AS id,
          avg(("values"->>'qps')::float8) AS qps,
          sum(("values"->>'meanMs')::float8 * ("values"->>'qps')::float8 * interval_sec)
            / nullif(sum(("values"->>'qps')::float8 * interval_sec) FILTER (WHERE "values"->>'meanMs' IS NOT NULL), 0) AS mean_ms,
          avg(("values"->>'activeSessions')::float8) AS active,
          avg(("values"->>'tps')::float8) AS tps,
          avg(("values"->>'cacheHitPct')::float8) AS hit_pct,
          sum(("values"->>'blocksHit')::float8) AS hit,
          sum(("values"->>'blocksRead')::float8) AS read,
          (array_agg(("values"->>'replicationLagMs')::float8 ORDER BY ts DESC) FILTER (WHERE "values"->>'replicationLagMs' IS NOT NULL))[1] AS lag,
          (array_agg(("values"->>'connections')::float8 ORDER BY ts DESC) FILTER (WHERE "values"->>'connections' IS NOT NULL))[1] AS connections
        FROM dbm_instance_stats
        WHERE instance_id::text = ANY(${ids}::text[]) AND ts > ${since}
        GROUP BY instance_id`,
  );
  const step = 2 * MIN;
  const spark = await rows<{ id: string; b: number; qps: unknown }>(
    ctx.db,
    sql`SELECT instance_id::text AS id, ${bucket('ts', step)} AS b, avg(("values"->>'qps')::float8) AS qps
        FROM dbm_instance_stats
        WHERE instance_id::text = ANY(${ids}::text[]) AND ts > ${at(now - SPARK_WINDOW_MS)} AND "values"->>'qps' IS NOT NULL
        GROUP BY 1, 2`,
  );
  const snaps = await rows<{ id: string; connections: unknown }>(
    ctx.db,
    sql`SELECT DISTINCT ON (instance_id) instance_id::text AS id, connections
        FROM dbm_snapshots WHERE instance_id::text = ANY(${ids}::text[]) AND ts > ${since}
        ORDER BY instance_id, ts DESC`,
  );
  const recs = await rows<{ id: string; n: unknown }>(
    ctx.db,
    sql`SELECT instance_id::text AS id, count(*) AS n FROM dbm_recommendations WHERE status = 'open' AND instance_id::text = ANY(${ids}::text[]) GROUP BY 1`,
  );
  const mons = await rows<{ id: string; n: unknown }>(
    ctx.db,
    sql`SELECT instance_id::text AS id, count(*) AS n FROM dbm_monitors WHERE enabled AND state = 'alert' AND instance_id::text = ANY(${ids}::text[]) GROUP BY 1`,
  );
  const sparkBy = new Map<string, Map<number, number | null>>();
  for (const r of spark) {
    const m = sparkBy.get(r.id) ?? new Map<number, number | null>();
    m.set(num(r.b), numOrNull(r.qps));
    sparkBy.set(r.id, m);
  }
  for (const row of list) {
    const s = stats.find((x) => x.id === row.id);
    const hit = num(s?.hit);
    const read = num(s?.read);
    const info = row.info as { maxConnections?: number } | null;
    const snap = snaps.find((x) => x.id === row.id);
    out.set(row.id, {
      qps: numOrNull(s?.qps),
      meanMs: numOrNull(s?.mean_ms),
      activeSessions: numOrNull(s?.active),
      connections: numOrNull(snap?.connections) ?? numOrNull(s?.connections),
      maxConnections: typeof info?.maxConnections === 'number' ? info.maxConnections : null,
      cacheHitPct: hit + read > 0 ? (100 * hit) / (hit + read) : numOrNull(s?.hit_pct),
      replicationLagMs: numOrNull(s?.lag),
      tps: numOrNull(s?.tps),
      openRecommendations: num(recs.find((x) => x.id === row.id)?.n),
      alertingMonitors: num(mons.find((x) => x.id === row.id)?.n),
      qpsSpark: series(now - SPARK_WINDOW_MS, now, step, sparkBy.get(row.id) ?? new Map()),
    });
  }
  return out;
}

async function instanceRows(ctx: Ctx, id?: string): Promise<Array<{ row: InstanceRow; service: string | null }>> {
  const list = await ctx.db
    .select({ row: dbmInstances, service: services.name })
    .from(dbmInstances)
    .leftJoin(services, eq(services.id, dbmInstances.serviceId))
    .where(id ? eq(dbmInstances.id, id) : undefined)
    .orderBy(asc(dbmInstances.name));
  return list.map((r) => ({ row: r.row, service: r.service ?? null }));
}

export async function listInstances(ctx: Ctx, opts: { summary?: boolean; now?: number } = {}): Promise<DbmInstance[]> {
  const list = await instanceRows(ctx);
  const sums = opts.summary === false ? new Map<string, DbmInstanceSummary>() : await instanceSummaries(ctx, list.map((l) => l.row), opts.now);
  return list.map(({ row, service }) => {
    const summary = sums.get(row.id);
    return { ...toInstance(row, service), ...(summary ? { summary } : {}) };
  });
}

export async function getInstance(ctx: Ctx, id: string, now = Date.now()): Promise<DbmInstance | null> {
  const [found] = await instanceRows(ctx, id);
  if (!found) return null;
  const summary = (await instanceSummaries(ctx, [found.row], now)).get(id);
  return { ...toInstance(found.row, found.service), ...(summary ? { summary } : {}) };
}

/** Instance-level series (qps, latency, cache hit ratio …) averaged per bucket. */
export async function instanceMetrics(ctx: Ctx, instanceId: string, range: { from: number; to: number }): Promise<DbmInstanceMetrics> {
  const { from, to } = range;
  const step = stepFor(from, to);
  const list = await rows<{ b: unknown; key: string; avg: unknown; sum: unknown }>(
    ctx.db,
    sql`SELECT ${bucket('s.ts', step)} AS b, e.key, avg(e.value::float8) AS avg, sum(e.value::float8) AS sum
        FROM dbm_instance_stats s CROSS JOIN LATERAL jsonb_each_text(s."values") e
        WHERE s.instance_id = ${instanceId}::uuid AND s.ts >= ${at(from)} AND s.ts < ${at(to)}
        GROUP BY 1, 2`,
  );
  const by = new Map<string, Map<number, { avg: number | null; sum: number }>>();
  for (const r of list) {
    const m = by.get(r.key) ?? new Map();
    m.set(num(r.b), { avg: numOrNull(r.avg), sum: num(r.sum) });
    by.set(r.key, m);
  }
  const out: Record<string, Point[]> = {};
  const hit = by.get('blocksHit');
  const read = by.get('blocksRead');
  for (const key of Object.keys(DBM_INSTANCE_SERIES)) {
    const m = by.get(key);
    const values = new Map<number, number | null>();
    if (key === 'cacheHitPct' && hit && read) {
      for (const [b, h] of hit) {
        const r = read.get(b)?.sum ?? 0;
        values.set(b, h.sum + r > 0 ? (100 * h.sum) / (h.sum + r) : (m?.get(b)?.avg ?? null));
      }
    } else if (m) {
      for (const [b, v] of m) values.set(b, key === 'deadlocks' ? v.sum : v.avg);
    }
    out[key] = series(from, to, step, values);
  }
  return { from, to, step, series: out };
}

/** Tables of a database (for the monitor form), read live from the instance. */
export async function tablesOf(ctx: Ctx, row: InstanceRow, database?: string | null): Promise<DbmTableInfo[]> {
  const live = getLive(ctx, row);
  return withTimeout(live.source.listTables(database || row.database), 20_000, 'Listing tables');
}

// ------------------------------------------------------------------------------ queries

export interface QueryListRequest {
  from: number;
  to: number;
  instanceId?: string | null;
  database?: string | null;
  search?: string | null;
  sort?: DbmQuerySort;
  limit?: number;
  offset?: number;
}

const SORTS: Record<DbmQuerySort, string> = {
  total: 's.total_ms',
  mean: 's.total_ms / nullif(s.calls, 0)',
  calls: 's.calls',
  rows: 's.rows',
  io: 's.read',
  temp: 's.temp',
};

function totalsOf(r: Record<string, unknown>): DbmQueryTotals {
  const calls = num(r.calls);
  const totalMs = num(r.total_ms);
  const hit = num(r.hit);
  const read = num(r.read);
  return {
    calls,
    totalMs,
    meanMs: calls > 0 ? totalMs / calls : null,
    rows: num(r.rows),
    sharedHit: hit,
    sharedRead: read,
    tempBlks: num(r.temp),
    hitPct: hit + read > 0 ? (100 * hit) / (hit + read) : null,
  };
}

/** Buckets in which an instance stored statement counters (a query missing from one ran zero times). */
async function collectedBuckets(ctx: Ctx, instanceIds: string[], from: number, to: number, step: number): Promise<Set<number>> {
  if (!instanceIds.length) return new Set();
  const list = await rows<{ b: unknown }>(
    ctx.db,
    sql`SELECT DISTINCT ${bucket('ts', step)} AS b FROM dbm_instance_stats
        WHERE instance_id::text = ANY(${textArray(instanceIds)}::text[]) AND ts > ${at(from)} AND ts <= ${at(to)} AND "values"->>'qps' IS NOT NULL`,
  );
  return new Set(list.map((r) => num(r.b)));
}

export async function listQueries(ctx: Ctx, req: QueryListRequest): Promise<DbmQueryList> {
  const { from, to } = req;
  const sort = req.sort ?? 'total';
  const limit = Math.min(Math.max(req.limit ?? 50, 1), 500);
  const offset = Math.max(req.offset ?? 0, 0);
  const search = req.search?.trim();
  const like = search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const list = await rows<Record<string, unknown>>(
    ctx.db,
    sql`WITH s AS (
          SELECT instance_id, signature, sum(calls) AS calls, sum(total_ms) AS total_ms, sum(rows) AS rows,
                 sum(shared_hit) AS hit, sum(shared_read) AS read, sum(temp_blks) AS temp,
                 sum(sum(total_ms)) OVER (PARTITION BY instance_id) AS instance_ms
          FROM dbm_query_stats
          WHERE ts > ${at(from)} AND ts <= ${at(to)} ${instanceFilter('instance_id', req.instanceId)}
          GROUP BY instance_id, signature
        )
        SELECT s.instance_id::text AS instance_id, s.signature, s.calls, s.total_ms, s.rows, s.hit, s.read, s.temp, s.instance_ms,
               q.query, q.op, q.table_name, q.databases, q.users, i.name AS instance_name,
               count(*) OVER () AS total_count
        FROM s
        JOIN dbm_queries q ON q.instance_id = s.instance_id AND q.signature = s.signature
        JOIN dbm_instances i ON i.id = s.instance_id
        WHERE s.calls > 0
          ${like ? sql`AND (q.query ILIKE ${like} OR s.signature = ${search})` : sql``}
          ${req.database ? sql`AND ${req.database} = ANY(q.databases)` : sql``}
        ORDER BY ${sql.raw(SORTS[sort] ?? SORTS.total)} DESC NULLS LAST, s.signature
        LIMIT ${limit} OFFSET ${offset}`,
  );
  const sparkStep = stepFor(from, to, 30, 60_000);
  const sigs = [...new Set(list.map((r) => String(r.signature)))];
  const sparks = new Map<string, Map<number, number>>();
  let collected = new Set<number>();
  if (sigs.length) {
    const sec = sparkStep / 1000;
    const pts = await rows<{ instance_id: string; signature: string; b: unknown; calls: unknown }>(
      ctx.db,
      sql`SELECT instance_id::text AS instance_id, signature, ${bucket('ts', sparkStep)} AS b, sum(calls) AS calls
          FROM dbm_query_stats
          WHERE signature = ANY(${textArray(sigs)}::text[]) AND ts > ${at(from)} AND ts <= ${at(to)} ${instanceFilter('instance_id', req.instanceId)}
          GROUP BY 1, 2, 3`,
    );
    for (const p of pts) {
      const key = `${p.instance_id}:${p.signature}`;
      const m = sparks.get(key) ?? new Map<number, number>();
      m.set(num(p.b), num(p.calls) / sec);
      sparks.set(key, m);
    }
    collected = await collectedBuckets(ctx, [...new Set(list.map((r) => String(r.instance_id)))], from, to, sparkStep);
  }
  const out: DbmQueryRow[] = list.map((r) => {
    const totals = totalsOf(r);
    const instanceMs = num(r.instance_ms);
    const key = `${r.instance_id}:${r.signature}`;
    return {
      ...totals,
      signature: String(r.signature),
      instanceId: String(r.instance_id),
      instanceName: String(r.instance_name),
      query: String(r.query),
      op: (r.op as string | null) ?? null,
      table: (r.table_name as string | null) ?? null,
      databases: strArray(r.databases),
      users: strArray(r.users),
      rowsPerCall: totals.calls > 0 ? totals.rows / totals.calls : null,
      pctTime: instanceMs > 0 ? (100 * totals.totalMs) / instanceMs : 0,
      spark: series(from, to, sparkStep, sparks.get(key) ?? new Map(), (b) => (collected.has(b) ? 0 : null)),
    };
  });
  return { from, to, step: sparkStep, rows: out, total: list.length ? num(list[0]!.total_count) : 0 };
}

const sampleSelect = sql`SELECT s.id::text AS id, s.instance_id::text AS instance_id, i.name AS instance_name, s.ts, s.pid, s.state, s.wait_event_type, s.wait_event,
  s.wait_group, s.duration_ms, s.xact_ms, s.query, s.signature, s.truncated, s.application, s.client, s.username, s.database, s.blocked_by, s.backend_type
  FROM dbm_samples s JOIN dbm_instances i ON i.id = s.instance_id`;

function toSample(r: Record<string, unknown>): DbmSample {
  return {
    id: String(r.id),
    instanceId: String(r.instance_id),
    ...(r.instance_name ? { instanceName: String(r.instance_name) } : {}),
    ts: ms(r.ts),
    pid: num(r.pid),
    state: String(r.state),
    waitEventType: (r.wait_event_type as string | null) ?? null,
    waitEvent: (r.wait_event as string | null) ?? null,
    waitGroup: String(r.wait_group),
    durationMs: numOrNull(r.duration_ms),
    xactMs: numOrNull(r.xact_ms),
    query: String(r.query ?? ''),
    signature: (r.signature as string | null) ?? null,
    truncated: r.truncated === true || r.truncated === 't',
    application: (r.application as string | null) || null,
    client: (r.client as string | null) || null,
    user: (r.username as string | null) || null,
    database: (r.database as string | null) || null,
    blockedBy: obj<unknown[]>(r.blocked_by, []).map(num).filter((n) => n > 0),
    backendType: (r.backend_type as string | null) || null,
  };
}

function planSummaryOf(r: typeof dbmPlans.$inferSelect, instanceName?: string): DbmPlanSummary & { root: ReturnType<typeof parsePlan> } {
  const root = parsePlan(r.plan);
  const hot = root ? hottestNode(root) : null;
  return {
    id: r.id,
    instanceId: r.instanceId,
    ...(instanceName ? { instanceName } : {}),
    signature: r.signature,
    database: r.database,
    planHash: r.planHash,
    totalCost: r.totalCost,
    rows: r.planRows,
    nodeCount: root ? planNodes(root).length : 0,
    hottest: hot && root ? { type: hot.type, relation: hot.relation, selfCost: hot.selfCost, pct: root.totalCost > 0 ? Math.min(100, (100 * hot.selfCost) / root.totalCost) : 0 } : null,
    firstSeenAt: r.firstSeenAt.getTime(),
    lastSeenAt: r.lastSeenAt.getTime(),
    timesSeen: r.timesSeen,
    root,
  };
}

const stripRoot = <T extends { root: unknown }>({ root: _root, ...rest }: T): Omit<T, 'root'> => rest;

export interface PlanChangeRequest {
  instanceId?: string | null;
  signature?: string | null;
  from?: number;
  to?: number;
  limit?: number;
}

/** A plan whose shape was first seen after another plan of the same statement is a plan change. */
export async function listPlanChanges(ctx: Ctx, req: PlanChangeRequest): Promise<DbmPlanChange[]> {
  const where: SQL[] = [];
  if (req.instanceId) where.push(sql`instance_id = ${req.instanceId}::uuid`);
  if (req.signature) where.push(sql`signature = ${req.signature}`);
  const filter = where.length ? sql`AND ${sql.join(where, sql` AND `)}` : sql``;
  const list = await rows<Record<string, unknown>>(
    ctx.db,
    sql`SELECT id::text AS id, instance_id::text AS instance_id, signature, plan, total_cost, first_seen_at, query
        FROM dbm_plans p
        WHERE (instance_id, signature) IN (SELECT instance_id, signature FROM dbm_plans WHERE true ${filter} GROUP BY 1, 2 HAVING count(*) > 1)
        ORDER BY instance_id, signature, first_seen_at, id`,
  );
  const changes: DbmPlanChange[] = [];
  const hotLabel = (plan: unknown) => {
    const root = parsePlan(plan);
    return root ? nodeLabel(hottestNode(root)) : null;
  };
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1]!;
    const cur = list[i]!;
    if (prev.instance_id !== cur.instance_id || prev.signature !== cur.signature) continue;
    const when = ms(cur.first_seen_at);
    if ((req.from !== undefined && when < req.from) || (req.to !== undefined && when > req.to)) continue;
    changes.push({
      at: when,
      instanceId: String(cur.instance_id),
      signature: String(cur.signature),
      fromPlanId: String(prev.id),
      toPlanId: String(cur.id),
      fromCost: num(prev.total_cost),
      toCost: num(cur.total_cost),
      fromHottest: hotLabel(prev.plan),
      toHottest: hotLabel(cur.plan),
      query: String(cur.query ?? ''),
    });
  }
  return changes.sort((a, b) => b.at - a.at).slice(0, req.limit ?? 50);
}

export async function queryDetail(ctx: Ctx, signature: string, req: { from: number; to: number; instanceId?: string | null; callers?: boolean }): Promise<DbmQueryDetail | null> {
  const { from, to } = req;
  // Every instance that runs the statement, so the UI can switch between them; stats use `queries`.
  const all = await rows<Record<string, unknown>>(
    ctx.db,
    sql`SELECT q.instance_id::text AS instance_id, i.name, q.query, q.op, q.table_name, q.databases, q.users, q.first_seen_at, q.last_seen_at
        FROM dbm_queries q JOIN dbm_instances i ON i.id = q.instance_id
        WHERE q.signature = ${signature}
        ORDER BY q.last_seen_at DESC`,
  );
  const queries = req.instanceId ? all.filter((q) => String(q.instance_id) === req.instanceId) : all;
  if (!queries.length) return null;
  const first = queries[0]!;
  const ids = queries.map((q) => String(q.instance_id));
  const step = stepFor(from, to);
  const sec = step / 1000;
  const scope = sql`signature = ${signature} AND instance_id::text = ANY(${textArray(ids)}::text[])`;
  const [totalsRow] = await rows<Record<string, unknown>>(
    ctx.db,
    sql`SELECT sum(calls) AS calls, sum(total_ms) AS total_ms, sum(rows) AS rows, sum(shared_hit) AS hit, sum(shared_read) AS read, sum(temp_blks) AS temp
        FROM dbm_query_stats WHERE ${scope} AND ts > ${at(from)} AND ts <= ${at(to)}`,
  );
  const points = await rows<Record<string, unknown>>(
    ctx.db,
    sql`SELECT ${bucket('ts', step)} AS b, sum(calls) AS calls, sum(total_ms) AS total_ms, sum(rows) AS rows,
               sum(shared_hit) AS hit, sum(shared_read) AS read, sum(temp_blks) AS temp
        FROM dbm_query_stats WHERE ${scope} AND ts > ${at(from)} AND ts <= ${at(to)}
        GROUP BY 1`,
  );
  const collected = await collectedBuckets(ctx, ids, from, to, step);
  const pick = (f: (r: Record<string, unknown>) => number | null, zero: boolean): Point[] => {
    const m = new Map<number, number | null>();
    for (const p of points) m.set(num(p.b), f(p));
    return series(from, to, step, m, (b) => (zero && collected.has(b) ? 0 : null));
  };
  const waits = await rows<{ wait_group: string; n: unknown }>(
    ctx.db,
    sql`SELECT wait_group, count(*) AS n FROM dbm_samples WHERE ${scope} AND ts >= ${at(from)} AND ts <= ${at(to)} GROUP BY 1 ORDER BY 2 DESC`,
  );
  const sampled = await rows<Record<string, unknown>>(
    ctx.db,
    sql`${sampleSelect} WHERE s.signature = ${signature} AND s.instance_id::text = ANY(${textArray(ids)}::text[]) AND s.ts >= ${at(from)} AND s.ts <= ${at(to)}
        ORDER BY s.duration_ms DESC NULLS LAST, s.ts DESC LIMIT 300`,
  );
  // A long execution is sampled every few seconds: keep its longest (latest) sample only.
  const executions = new Set<string>();
  const samples = sampled
    .filter((r) => {
      const started = r.duration_ms === null ? ms(r.ts) : Math.round((ms(r.ts) - num(r.duration_ms)) / 1000);
      const key = `${String(r.instance_id)}:${String(r.pid)}:${started}`;
      if (executions.has(key)) return false;
      executions.add(key);
      return true;
    })
    .slice(0, SLOWEST_EXECUTIONS);
  const plans = await ctx.db
    .select()
    .from(dbmPlans)
    .where(and(eq(dbmPlans.signature, signature), inArray(dbmPlans.instanceId, ids)))
    .orderBy(desc(dbmPlans.lastSeenAt))
    .limit(20);
  const names = new Map(queries.map((q) => [String(q.instance_id), String(q.name)]));
  let callers: DbmQueryDetail['callers'] = null;
  if (req.callers !== false) {
    callers = await callersOf(ctx, signature, { from, to, table: (first.table_name as string | null) ?? null }).catch((err) => {
      ctx.log.warn('dbm: APM callers failed', { error: errorMessage(err) });
      return null;
    });
  }
  return {
    signature,
    query: String(first.query),
    op: (first.op as string | null) ?? null,
    table: (first.table_name as string | null) ?? null,
    firstSeenAt: Math.min(...queries.map((q) => ms(q.first_seen_at))),
    lastSeenAt: Math.max(...queries.map((q) => ms(q.last_seen_at))),
    instances: all.map((q) => ({ id: String(q.instance_id), name: String(q.name), databases: strArray(q.databases), users: strArray(q.users) })),
    totals: totalsOf(totalsRow ?? {}),
    from,
    to,
    step,
    series: {
      calls: pick((r) => num(r.calls) / sec, true),
      meanMs: pick((r) => (num(r.calls) > 0 ? num(r.total_ms) / num(r.calls) : null), false),
      load: pick((r) => num(r.total_ms) / sec, true),
      rowsPerCall: pick((r) => (num(r.calls) > 0 ? num(r.rows) / num(r.calls) : null), false),
      sharedHit: pick((r) => num(r.hit) / sec, true),
      sharedRead: pick((r) => num(r.read) / sec, true),
      tempBlks: pick((r) => num(r.temp) / sec, true),
    },
    waits: waits.map((w) => ({ group: w.wait_group, samples: num(w.n) })),
    samples: samples.map(toSample),
    plans: plans.map((p) => stripRoot(planSummaryOf(p, names.get(p.instanceId)))),
    planChanges: (await listPlanChanges(ctx, { signature, limit: 20 })).filter((c) => ids.includes(c.instanceId)),
    callers,
  };
}

export async function planDetail(ctx: Ctx, id: string): Promise<DbmPlanDetail | null> {
  const [found] = await ctx.db.select({ p: dbmPlans, name: dbmInstances.name }).from(dbmPlans).innerJoin(dbmInstances, eq(dbmInstances.id, dbmPlans.instanceId)).where(eq(dbmPlans.id, id));
  if (!found) return null;
  const summary = planSummaryOf(found.p, found.name);
  if (!summary.root) return null;
  return { ...stripRoot(summary), query: found.p.query, root: summary.root, raw: found.p.plan };
}

// ------------------------------------------------------------------------------ activity

export interface ActivityRequest {
  instanceId: string;
  from: number;
  to: number;
  /** Show the sessions of the snapshot at (or just before) this time; defaults to `to`. */
  at?: number;
}

/** Blocking trees from the blocked_by pids of one snapshot. */
export function blockingTrees(sessions: DbmSample[]): DbmBlockingNode[] {
  const byPid = new Map(sessions.map((s) => [s.pid, s]));
  const children = new Map<number, number[]>();
  const blocked = new Set<number>();
  for (const s of sessions) {
    for (const b of s.blockedBy) {
      if (b === s.pid) continue;
      blocked.add(s.pid);
      const list = children.get(b) ?? [];
      if (!list.includes(s.pid)) list.push(s.pid);
      children.set(b, list);
    }
  }
  const placeholder = (pid: number): DbmSample => {
    const any = sessions[0]!;
    return {
      id: `pid-${pid}`,
      instanceId: any.instanceId,
      ts: any.ts,
      pid,
      state: 'unknown',
      waitEventType: null,
      waitEvent: null,
      waitGroup: 'CPU',
      durationMs: null,
      xactMs: null,
      query: '',
      signature: null,
      truncated: false,
      application: null,
      client: null,
      user: null,
      database: null,
      blockedBy: [],
      backendType: null,
    };
  };
  const build = (pid: number, path: Set<number>): DbmBlockingNode => {
    const next = new Set(path).add(pid);
    const kids = (children.get(pid) ?? []).filter((c) => !next.has(c)).map((c) => build(c, next));
    return { session: byPid.get(pid) ?? placeholder(pid), blocked: kids, totalBlocked: kids.reduce((n, k) => n + 1 + k.totalBlocked, 0) };
  };
  const roots = [...children.keys()].filter((pid) => !blocked.has(pid));
  // Pure cycles (a deadlock caught mid-detection) have no root: start from their lowest pid.
  const covered = new Set<number>();
  const mark = (n: DbmBlockingNode) => {
    covered.add(n.session.pid);
    n.blocked.forEach(mark);
  };
  const trees = roots.map((pid) => build(pid, new Set()));
  trees.forEach(mark);
  for (const pid of [...children.keys()].sort((a, b) => a - b)) {
    if (covered.has(pid)) continue;
    const t = build(pid, new Set());
    mark(t);
    trees.push(t);
  }
  return trees.sort((a, b) => b.totalBlocked - a.totalBlocked || (b.session.xactMs ?? 0) - (a.session.xactMs ?? 0));
}

export async function activity(ctx: Ctx, req: ActivityRequest): Promise<DbmActivity> {
  const { from, to } = req;
  const step = stepFor(from, to, 120, 10_000);
  const [inst] = await ctx.db.select().from(dbmInstances).where(eq(dbmInstances.id, req.instanceId));
  const options = normalizeOptions(inst?.options);
  const counts = await rows<{ b: unknown; n: unknown; conns: unknown }>(
    ctx.db,
    sql`SELECT ${bucket('ts', step)} AS b, count(*) AS n, avg(connections) AS conns
        FROM dbm_snapshots WHERE instance_id = ${req.instanceId}::uuid AND ts >= ${at(from)} AND ts < ${at(to)} GROUP BY 1`,
  );
  const groups = await rows<{ b: unknown; key: string; total: unknown }>(
    ctx.db,
    sql`SELECT ${bucket('s.ts', step)} AS b, e.key, sum(e.value::float8) AS total
        FROM dbm_snapshots s CROSS JOIN LATERAL jsonb_each_text(s.wait_groups) e
        WHERE s.instance_id = ${req.instanceId}::uuid AND s.ts >= ${at(from)} AND s.ts < ${at(to)} GROUP BY 1, 2`,
  );
  const n = new Map(counts.map((c) => [num(c.b), num(c.n)]));
  const byGroup = new Map<string, Map<number, number | null>>();
  for (const g of groups) {
    const m = byGroup.get(g.key) ?? new Map<number, number | null>();
    const b = num(g.b);
    m.set(b, num(g.total) / Math.max(1, n.get(b) ?? 1));
    byGroup.set(g.key, m);
  }
  const order = (k: string) => {
    const i = (WAIT_GROUPS as readonly string[]).indexOf(k);
    return i < 0 ? 99 : i;
  };
  const seriesOut = [...byGroup.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]))
    .map(([key, m]) => ({ key, points: series(from, to, step, m, (b) => (n.has(b) ? 0 : null)) }));

  const when = req.at ?? to;
  const [snap] = await rows<{ ts: unknown }>(
    ctx.db,
    sql`SELECT ts FROM dbm_snapshots WHERE instance_id = ${req.instanceId}::uuid AND ts <= ${at(when)} AND ts > ${at(when - 10 * MIN)} ORDER BY ts DESC LIMIT 1`,
  );
  const snapAt = snap ? ms(snap.ts) : null;
  const sessions =
    snapAt === null
      ? []
      : (await rows<Record<string, unknown>>(ctx.db, sql`${sampleSelect} WHERE s.instance_id = ${req.instanceId}::uuid AND s.ts = ${at(snapAt)} ORDER BY s.duration_ms DESC NULLS LAST`)).map(
          toSample,
        );
  const waits = await rows<{ wait_group: string; wait_event: string; n: unknown }>(
    ctx.db,
    sql`SELECT wait_group, coalesce(wait_event, '') AS wait_event, count(*) AS n FROM dbm_samples
        WHERE instance_id = ${req.instanceId}::uuid AND ts >= ${at(from)} AND ts < ${at(to)}
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`,
  );
  const info = inst?.info as { maxConnections?: number } | null | undefined;
  return {
    from,
    to,
    step,
    series: seriesOut,
    connections: series(from, to, step, new Map(counts.map((c) => [num(c.b), numOrNull(c.conns)]))),
    maxConnections: typeof info?.maxConnections === 'number' ? info.maxConnections : null,
    current: { at: snapAt, sessions },
    blocking: sessions.length ? blockingTrees(sessions) : [],
    longRunning: sessions.filter((s) => s.state === 'active' && (s.durationMs ?? 0) >= options.longRunningSec * 1000).sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0)),
    idleInTransaction: sessions
      .filter((s) => s.state.startsWith('idle in transaction') && (s.durationMs ?? 0) >= options.idleInTransactionSec * 1000)
      .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0)),
    waits: waits.map((w) => ({ group: w.wait_group, event: w.wait_event, samples: num(w.n) })),
  };
}

export interface SampleRequest {
  from: number;
  to: number;
  instanceId?: string | null;
  signature?: string | null;
  waitGroup?: string | null;
  state?: string | null;
  search?: string | null;
  minDurationMs?: number | null;
  sort?: 'time' | 'duration';
  limit?: number;
  offset?: number;
}

export async function listSamples(ctx: Ctx, req: SampleRequest): Promise<DbmSampleList> {
  const where: SQL[] = [sql`s.ts >= ${at(req.from)}`, sql`s.ts <= ${at(req.to)}`];
  if (req.instanceId) where.push(sql`s.instance_id = ${req.instanceId}::uuid`);
  if (req.signature) where.push(sql`s.signature = ${req.signature}`);
  if (req.waitGroup) where.push(sql`s.wait_group = ${req.waitGroup}`);
  if (req.state) where.push(sql`s.state = ${req.state}`);
  if (req.minDurationMs) where.push(sql`s.duration_ms >= ${req.minDurationMs}`);
  const search = req.search?.trim();
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(sql`(s.query ILIKE ${like} OR s.application ILIKE ${like} OR s.username ILIKE ${like} OR s.client ILIKE ${like} OR s.wait_event ILIKE ${like})`);
  }
  const limit = Math.min(Math.max(req.limit ?? 100, 1), 500);
  const list = await rows<Record<string, unknown>>(
    ctx.db,
    sql`SELECT * FROM (${sampleSelect} WHERE ${sql.join(where, sql` AND `)}) x
        ORDER BY ${req.sort === 'duration' ? sql`x.duration_ms DESC NULLS LAST, x.ts DESC` : sql`x.ts DESC, x.duration_ms DESC NULLS LAST`}
        LIMIT ${limit} OFFSET ${Math.max(req.offset ?? 0, 0)}`,
  );
  const [count] = await rows<{ n: unknown }>(ctx.db, sql`SELECT count(*) AS n FROM dbm_samples s WHERE ${sql.join(where, sql` AND `)}`);
  return { rows: list.map(toSample), total: num(count?.n) };
}

// ------------------------------------------------------------------------------ recommendations

type RecommendationRow = typeof dbmRecommendations.$inferSelect;

export function toRecommendation(r: RecommendationRow, instanceName?: string): DbmRecommendation {
  return {
    id: r.id,
    instanceId: r.instanceId,
    ...(instanceName ? { instanceName } : {}),
    kind: r.kind as DbmRecommendationKind,
    severity: r.severity as DbmRecommendationSeverity,
    title: r.title,
    target: r.target,
    why: r.why,
    fix: r.fix,
    details: r.details ?? {},
    signature: r.signature,
    status: r.status as DbmRecommendationStatus,
    firstSeenAt: r.firstSeenAt.getTime(),
    lastSeenAt: r.lastSeenAt.getTime(),
    resolvedAt: r.resolvedAt?.getTime() ?? null,
  };
}

const SEVERITY_ORDER = sql`CASE ${dbmRecommendations.severity} WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END`;
const STATUS_ORDER = sql`CASE ${dbmRecommendations.status} WHEN 'open' THEN 0 WHEN 'dismissed' THEN 1 ELSE 2 END`;

export async function listRecommendations(
  ctx: Ctx,
  req: { instanceId?: string | null; status?: DbmRecommendationStatus | 'all' | null; kind?: string | null; limit?: number } = {},
): Promise<DbmRecommendation[]> {
  const where: SQL[] = [];
  if (req.instanceId) where.push(eq(dbmRecommendations.instanceId, req.instanceId));
  if (req.status && req.status !== 'all') where.push(eq(dbmRecommendations.status, req.status));
  if (req.kind) where.push(eq(dbmRecommendations.kind, req.kind));
  const list = await ctx.db
    .select({ r: dbmRecommendations, name: dbmInstances.name })
    .from(dbmRecommendations)
    .innerJoin(dbmInstances, eq(dbmInstances.id, dbmRecommendations.instanceId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(STATUS_ORDER, SEVERITY_ORDER, desc(dbmRecommendations.lastSeenAt))
    .limit(Math.min(req.limit ?? 200, 500));
  return list.map((x) => toRecommendation(x.r, x.name));
}

export async function getRecommendation(ctx: Ctx, id: string): Promise<DbmRecommendation | null> {
  const [found] = await ctx.db
    .select({ r: dbmRecommendations, name: dbmInstances.name })
    .from(dbmRecommendations)
    .innerJoin(dbmInstances, eq(dbmInstances.id, dbmRecommendations.instanceId))
    .where(eq(dbmRecommendations.id, id));
  return found ? toRecommendation(found.r, found.name) : null;
}

// ------------------------------------------------------------------------------ monitors

const STATE_ORDER = sql`CASE ${dbmMonitors.state} WHEN 'alert' THEN 0 WHEN 'error' THEN 1 WHEN 'changed' THEN 2 WHEN 'no_data' THEN 3 WHEN 'learning' THEN 4 ELSE 5 END`;

export async function listMonitors(ctx: Ctx, req: { instanceId?: string | null; state?: DbmMonitorState | null } = {}): Promise<DbmMonitor[]> {
  const where: SQL[] = [];
  if (req.instanceId) where.push(eq(dbmMonitors.instanceId, req.instanceId));
  if (req.state) where.push(eq(dbmMonitors.state, req.state));
  const list = await ctx.db
    .select({ m: dbmMonitors, instance: dbmInstances.name, service: services.name })
    .from(dbmMonitors)
    .innerJoin(dbmInstances, eq(dbmInstances.id, dbmMonitors.instanceId))
    .leftJoin(services, eq(services.id, dbmMonitors.serviceId))
    .where(where.length ? and(...where) : undefined)
    .orderBy(STATE_ORDER, asc(dbmMonitors.name));
  return list.map((x) => toMonitor(x.m, { instanceName: x.instance, serviceName: x.service ?? null }));
}

export async function getMonitor(ctx: Ctx, id: string): Promise<DbmMonitor | null> {
  const [found] = await ctx.db
    .select({ m: dbmMonitors, instance: dbmInstances.name, service: services.name })
    .from(dbmMonitors)
    .innerJoin(dbmInstances, eq(dbmInstances.id, dbmMonitors.instanceId))
    .leftJoin(services, eq(services.id, dbmMonitors.serviceId))
    .where(eq(dbmMonitors.id, id));
  return found ? toMonitor(found.m, { instanceName: found.instance, serviceName: found.service ?? null }) : null;
}

export async function monitorResults(ctx: Ctx, id: string, range: { from: number; to: number }): Promise<DbmMonitorResult[]> {
  const list = await ctx.db
    .select()
    .from(dbmMonitorResults)
    .where(and(eq(dbmMonitorResults.monitorId, id), gte(dbmMonitorResults.ts, new Date(range.from)), lte(dbmMonitorResults.ts, new Date(range.to))))
    .orderBy(asc(dbmMonitorResults.ts))
    .limit(5000);
  return list.map((r) => ({ ts: r.ts.getTime(), value: r.value, low: r.low, high: r.high, state: r.state as DbmMonitorState, message: r.message }));
}

// ------------------------------------------------------------------------------ overview

export async function overview(ctx: Ctx, range: { from: number; to: number }): Promise<DbmOverview> {
  const { from, to } = range;
  const instances = await listInstances(ctx, { now: Math.min(to, Date.now()) });
  const recommendations = await listRecommendations(ctx, { status: 'open', limit: 200 });
  const monitors = await listMonitors(ctx);
  const top = await listQueries(ctx, { from, to, sort: 'total', limit: 8 });
  const changes = await listPlanChanges(ctx, { from, to, limit: 6 });
  const sum = (f: (s: DbmInstanceSummary) => number | null) => {
    const vals = instances.map((i) => (i.summary ? f(i.summary) : null)).filter((v): v is number => v !== null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
  };
  const qps = sum((s) => s.qps);
  const weighted = instances.filter((i) => i.summary?.qps && i.summary.meanMs !== null);
  const meanMs = weighted.length ? weighted.reduce((a, i) => a + i.summary!.qps! * i.summary!.meanMs!, 0) / weighted.reduce((a, i) => a + i.summary!.qps!, 0) : null;
  return {
    from,
    to,
    instances,
    totals: {
      instances: instances.length,
      healthy: instances.filter((i) => i.status === 'ok').length,
      qps,
      meanMs,
      activeSessions: sum((s) => s.activeSessions),
      openRecommendations: recommendations.length,
      criticalRecommendations: recommendations.filter((r) => r.severity === 'critical').length,
      alertingMonitors: monitors.filter((m) => m.enabled && m.state === 'alert').length,
      monitors: monitors.length,
    },
    topQueries: top.rows,
    recommendations: recommendations.slice(0, 6),
    planChanges: changes,
    monitors: monitors.slice(0, 8),
  };
}

