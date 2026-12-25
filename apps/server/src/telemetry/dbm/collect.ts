// Collection: reads a DbmSource and stores what it sees (query stats, activity snapshots and session
// samples, instance stats, explain plans) plus metrics. The live loops (runtime.ts) run one tick per
// instance; the demo backfill runs the same ticks with a walking clock (scripts/demo-dbm.ts).
import { and, desc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { dbmInstanceStats, dbmInstances, dbmPlans, dbmQueries, dbmQueryStats, dbmSamples, dbmSnapshots, services } from '../../db/schema';
import { createAlert, resolveServiceAlerts } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { errorMessage, KeyedMutex } from '../../lib/util';
import {
  type DbmInstanceOptions,
  type DbmServerInfo,
  explainable,
  hottestNode,
  nodeLabel,
  parsePlan,
  planShapeHash,
  querySignature,
  waitGroupOf,
} from '../../shared/dbm';
import { recordChangeEvents } from '../intake/changes';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { obfuscateSql, sqlSummary } from '../traces/derive';
import { LocationUnavailable } from '../../runner/calls';
import { buildChecks, databasesOf, normalizeOptions, openSource, targetOf, withTimeout, type InstanceRow } from './instances';
import { type DbmSource, type RawDatabaseStats, type RawReplication, type RawSession, type RawStatement, type RawTableStats } from './source';
import { at, chunks } from './sql';

const SEC = 1000;
const MIN = 60 * SEC;
const INFO_TTL_MS = 10 * MIN;
/** PgSource.statements() returns at most this many rows (the most expensive first). */
const STATEMENT_LIMIT = 5000;
/** Deltas over a longer gap (collector down, instance unreachable) are dropped, not smeared. */
const MAX_GAP_MS = 15 * MIN;
const SAMPLE_LIMIT = 100;
const EXPLAINS_PER_TICK = 2;
const EXPLAIN_EVERY_MS = 10 * MIN;
const GENERIC_EXPLAINS_PER_TICK = 3;
const GENERIC_EXPLAIN_EVERY_MS = 30 * MIN;
const EXPLAIN_TIMEOUT_MS = 15 * SEC;
const QUERY_TEXT_MAX = 4096;
const QUERY_META_REFRESH_MS = 10 * MIN;
const QUERY_METRICS_TOP = 50;
export const HEALTH_ALERT_AFTER = 3;
const HIDDEN_QUERY = '<insufficient privilege>';

type Counters = { calls: number; totalMs: number; rows: number; sharedHit: number; sharedRead: number; tempBlks: number; blkReadMs: number };

const zero = (): Counters => ({ calls: 0, totalMs: 0, rows: 0, sharedHit: 0, sharedRead: 0, tempBlks: 0, blkReadMs: 0 });

function addTo(a: Counters, b: Counters): void {
  a.calls += b.calls;
  a.totalMs += b.totalMs;
  a.rows += b.rows;
  a.sharedHit += b.sharedHit;
  a.sharedRead += b.sharedRead;
  a.tempBlks += b.tempBlks;
  a.blkReadMs += b.blkReadMs;
}

function minus(cur: Counters, prev: Counters): Counters {
  const d = (k: keyof Counters) => Math.max(0, cur[k] - prev[k]);
  return { calls: d('calls'), totalMs: d('totalMs'), rows: d('rows'), sharedHit: d('sharedHit'), sharedRead: d('sharedRead'), tempBlks: d('tempBlks'), blkReadMs: d('blkReadMs') };
}

// ---------------------------------------------------------------------------- live state

/** What a collector remembers about an instance between ticks (counters, ids, explain times). */
export interface Live {
  id: string;
  /** The sealed connection string the source was opened with: an edit reopens the source. */
  key: string;
  source: DbmSource;
  info: DbmServerInfo | null;
  infoAt: number;
  statements: { at: number; byKey: Map<string, Counters>; truncated: boolean } | null;
  dbStats: { at: number; byDb: Map<string, RawDatabaseStats> } | null;
  /** pg_stat_statements queryid → signature (sessions report the same queryid). */
  queryIds: Map<string, string>;
  /** signature → when it was last explained (attempted). */
  explained: Map<string, number>;
  /** signature → what dbm_queries already holds, so unchanged statements are not rewritten every minute. */
  known: Map<string, { at: number; dbs: Set<string>; users: Set<string>; fromStatements: boolean }>;
  /** Non-idle sessions summed over the activity ticks since the last statements tick. */
  activeAcc: { sum: number; n: number };
  connections: number | null;
  waitGroupsSeen: Set<string>;
  /** Table counters per database: the baseline of the scan-rate rules in recommend.ts. */
  tableBaseline: Map<string, { at: number; tables: Map<string, RawTableStats> }>;
}

export function newLive(id: string, key: string, source: DbmSource): Live {
  return {
    id,
    key,
    source,
    info: null,
    infoAt: 0,
    statements: null,
    dbStats: null,
    queryIds: new Map(),
    explained: new Map(),
    known: new Map(),
    activeAcc: { sum: 0, n: 0 },
    connections: null,
    waitGroupsSeen: new Set(),
    tableBaseline: new Map(),
  };
}

const registry = new WeakMap<Ctx, Map<string, Live>>();

function livesOf(ctx: Ctx): Map<string, Live> {
  let lives = registry.get(ctx);
  if (!lives) {
    lives = new Map();
    registry.set(ctx, lives);
  }
  return lives;
}

/** The instance's live state, (re)opening its source when the connection string changed. */
export function getLive(ctx: Ctx, row: InstanceRow): Live {
  const lives = livesOf(ctx);
  const existing = lives.get(row.id);
  const key = `${row.locationId ?? ''}|${row.connection}`;
  if (existing && existing.key === key) return existing;
  if (existing) void existing.source.close().catch(() => undefined);
  const live = newLive(row.id, key, openSource(ctx, targetOf(ctx, row), row.locationId));
  lives.set(row.id, live);
  return live;
}

export function peekLive(ctx: Ctx, id: string): Live | undefined {
  return livesOf(ctx).get(id);
}

export async function dropLive(ctx: Ctx, id: string): Promise<void> {
  const lives = livesOf(ctx);
  const live = lives.get(id);
  if (!live) return;
  lives.delete(id);
  await live.source.close().catch(() => undefined);
}

export async function closeAllLive(ctx: Ctx): Promise<void> {
  const lives = livesOf(ctx);
  const all = [...lives.values()];
  lives.clear();
  await Promise.all(all.map((l) => l.source.close().catch(() => undefined)));
}

/** Server info, re-read every 10 minutes and after a reconnect. */
export async function refreshInfo(live: Live, now: number): Promise<{ info: DbmServerInfo; refreshed: boolean }> {
  if (live.info && now >= live.infoAt && now - live.infoAt < INFO_TTL_MS) return { info: live.info, refreshed: false };
  live.info = await live.source.info();
  live.infoAt = now;
  return { info: live.info, refreshed: true };
}

// ---------------------------------------------------------------------------- batches

interface QueryMeta {
  instanceId: string;
  signature: string;
  query: string;
  op: string | null;
  table: string | null;
  dbs: Set<string>;
  users: Set<string>;
  first: number;
  last: number;
  fromStatements: boolean;
}

/** Rows and metrics of one or more ticks, written together by flushBatch. */
export interface Batch {
  queryStats: (typeof dbmQueryStats.$inferInsert)[];
  queries: Map<string, QueryMeta>;
  snapshots: (typeof dbmSnapshots.$inferInsert)[];
  samples: (typeof dbmSamples.$inferInsert)[];
  instanceStats: (typeof dbmInstanceStats.$inferInsert)[];
  metrics: MetricSampleInput[];
}

export function newBatch(): Batch {
  return { queryStats: [], queries: new Map(), snapshots: [], samples: [], instanceStats: [], metrics: [] };
}

export function batchSize(b: Batch): number {
  return b.queryStats.length + b.queries.size + b.snapshots.length + b.samples.length + b.instanceStats.length + b.metrics.length;
}

export async function flushBatch(ctx: Ctx, b: Batch, opts: { maxPastMs?: number; now?: number } = {}): Promise<void> {
  const take = <T>(list: T[]): T[] => list.splice(0, list.length);
  for (const part of chunks(take(b.queryStats), 500)) await ctx.db.insert(dbmQueryStats).values(part).onConflictDoNothing();
  for (const part of chunks(take(b.snapshots), 500)) await ctx.db.insert(dbmSnapshots).values(part).onConflictDoNothing();
  for (const part of chunks(take(b.samples), 500)) await ctx.db.insert(dbmSamples).values(part);
  for (const part of chunks(take(b.instanceStats), 500)) await ctx.db.insert(dbmInstanceStats).values(part).onConflictDoNothing();
  const queries = [...b.queries.values()];
  b.queries.clear();
  for (const fromStatements of [true, false]) {
    for (const part of chunks(
      queries.filter((q) => q.fromStatements === fromStatements),
      200,
    )) {
      await ctx.db
        .insert(dbmQueries)
        .values(
          part.map((q) => ({
            instanceId: q.instanceId,
            signature: q.signature,
            query: q.query,
            op: q.op,
            tableName: q.table,
            databases: [...q.dbs].slice(0, 20),
            users: [...q.users].slice(0, 20),
            firstSeenAt: new Date(q.first),
            lastSeenAt: new Date(q.last),
          })),
        )
        .onConflictDoUpdate({
          target: [dbmQueries.instanceId, dbmQueries.signature],
          set: {
            // pg_stat_statements text ($1 placeholders) wins over the text of a sampled session.
            ...(fromStatements
              ? { query: sql`excluded.query`, op: sql`coalesce(excluded.op, ${dbmQueries.op})`, tableName: sql`coalesce(excluded.table_name, ${dbmQueries.tableName})` }
              : {}),
            databases: sql`(ARRAY(SELECT DISTINCT d FROM unnest(${dbmQueries.databases} || excluded.databases) AS d ORDER BY d))[1:20]`,
            users: sql`(ARRAY(SELECT DISTINCT u FROM unnest(${dbmQueries.users} || excluded.users) AS u ORDER BY u))[1:20]`,
            firstSeenAt: sql`least(${dbmQueries.firstSeenAt}, excluded.first_seen_at)`,
            lastSeenAt: sql`greatest(${dbmQueries.lastSeenAt}, excluded.last_seen_at)`,
          },
        });
    }
  }
  const metrics = take(b.metrics);
  if (metrics.length) await ingestMetrics(ctx, metrics, opts);
}

// ---------------------------------------------------------------------------- ticks

/** One collection pass over one instance. */
export interface Tick {
  ctx: Ctx;
  row: InstanceRow;
  live: Live;
  info: DbmServerInfo;
  options: DbmInstanceOptions;
  now: number;
  batch: Batch;
  /** The instance's service: named on plan-change events. */
  service: string | null;
}

function tagsOf(row: InstanceRow): Record<string, string> {
  return { instance: row.name, ...(row.env ? { env: row.env } : {}) };
}

function metric(t: Tick, name: string, kind: MetricSampleInput['kind'], value: number | undefined | null, extra: { tags?: Record<string, string>; unit?: string } = {}): void {
  if (value === undefined || value === null || !Number.isFinite(value)) return;
  t.batch.metrics.push({
    name,
    kind,
    timestamp: t.now,
    value,
    tags: { ...tagsOf(t.row), ...extra.tags },
    ...(t.row.host ? { host: t.row.host } : {}),
    ...(extra.unit ? { unit: extra.unit } : {}),
  });
}

/** Registers a statement's text, databases and users in dbm_queries (skipped when nothing changed). */
function noteQuery(t: Tick, signature: string, raw: string, dbs: Iterable<string>, users: Iterable<string>, fromStatements: boolean): void {
  const { live, now, row, batch } = t;
  const dbList = [...dbs];
  const userList = [...users];
  const known = live.known.get(signature);
  const fresh = known && now >= known.at && now - known.at < QUERY_META_REFRESH_MS;
  if (fresh && dbList.every((d) => known.dbs.has(d)) && userList.every((u) => known.users.has(u)) && (known.fromStatements || !fromStatements)) return;
  if (live.known.size > 20_000) live.known.clear();
  live.known.set(signature, {
    at: now,
    dbs: new Set([...(known?.dbs ?? []), ...dbList]),
    users: new Set([...(known?.users ?? []), ...userList]),
    fromStatements: (known?.fromStatements ?? false) || fromStatements,
  });
  const key = `${row.id}|${signature}`;
  const entry = batch.queries.get(key);
  const text = () => obfuscateSql(raw).slice(0, QUERY_TEXT_MAX);
  if (!entry) {
    const query = text();
    const { op, table } = sqlSummary(query);
    batch.queries.set(key, { instanceId: row.id, signature, query, op, table, dbs: new Set(dbList), users: new Set(userList), first: now, last: now, fromStatements });
    return;
  }
  dbList.forEach((d) => entry.dbs.add(d));
  userList.forEach((u) => entry.users.add(u));
  entry.first = Math.min(entry.first, now);
  entry.last = Math.max(entry.last, now);
  if (fromStatements && !entry.fromStatements) {
    entry.query = text();
    Object.assign(entry, sqlSummary(entry.query));
    entry.fromStatements = true;
  }
}

/** True when `database` can take a generic plan (PostgreSQL 16+ through the explain helper). */
function genericExplain(info: DbmServerInfo, database: string): boolean {
  return info.explainFunction && info.versionNum >= 160_000 && database === info.database;
}

// ------------------------------------------------------------------ statements (every minute)

interface StatementsResult {
  qps: number | null;
  meanMs: number | null;
  /** The most expensive statements of the interval (candidates for generic explains). */
  top: Array<{ signature: string; query: string; database: string | null; totalMs: number }>;
}

/** Turns cumulative pg_stat_statements counters into per-interval rows per signature. */
export function statementDeltas(t: Tick, list: RawStatement[]): StatementsResult {
  const { live, now, row } = t;
  const prev = live.statements;
  const gap = prev ? now - prev.at : 0;
  const usable = prev !== null && gap > 0 && gap <= MAX_GAP_MS;
  const byKey = new Map<string, Counters>();
  if (live.queryIds.size > 50_000) live.queryIds.clear();
  const perSig = new Map<string, Counters & { query: string; dbs: Set<string>; users: Set<string> }>();
  const perSeries = new Map<string, Counters & { signature: string; db: string; user: string }>();
  const all = zero();
  for (const s of list) {
    const key = `${s.dbid}:${s.userid}:${s.queryid}`;
    const cur: Counters = { calls: s.calls, totalMs: s.totalMs, rows: s.rows, sharedHit: s.sharedHit, sharedRead: s.sharedRead, tempBlks: s.tempBlks, blkReadMs: s.blkReadMs };
    byKey.set(key, cur);
    if (!usable) continue;
    const p = prev.byKey.get(key);
    let d: Counters;
    if (!p) {
      // A statement missing from a truncated previous list may be old: its counters are not a delta.
      if (prev.truncated) continue;
      d = cur;
    } else if (cur.calls < p.calls) d = cur;
    else d = minus(cur, p);
    if (d.calls <= 0) continue;
    addTo(all, d);
    if (!s.query || s.query.startsWith(HIDDEN_QUERY)) continue;
    let signature = live.queryIds.get(s.queryid);
    if (!signature) {
      signature = querySignature(s.query);
      live.queryIds.set(s.queryid, signature);
    }
    let agg = perSig.get(signature);
    if (!agg) {
      agg = { ...zero(), query: s.query, dbs: new Set(), users: new Set() };
      perSig.set(signature, agg);
    }
    addTo(agg, d);
    if (s.database) agg.dbs.add(s.database);
    if (s.user) agg.users.add(s.user);
    const seriesKey = `${signature}|${s.database ?? ''}|${s.user ?? ''}`;
    let series = perSeries.get(seriesKey);
    if (!series) {
      series = { ...zero(), signature, db: s.database ?? '', user: s.user ?? '' };
      perSeries.set(seriesKey, series);
    }
    addTo(series, d);
  }
  live.statements = { at: now, byKey, truncated: list.length >= STATEMENT_LIMIT };
  if (!usable) return { qps: null, meanMs: null, top: [] };

  const intervalSec = Math.max(1, Math.round(gap / 1000));
  const ts = new Date(now);
  for (const [signature, a] of perSig) {
    t.batch.queryStats.push({
      instanceId: row.id,
      signature,
      ts,
      intervalSec,
      calls: Math.round(a.calls),
      totalMs: a.totalMs,
      rows: Math.round(a.rows),
      sharedHit: Math.round(a.sharedHit),
      sharedRead: Math.round(a.sharedRead),
      tempBlks: Math.round(a.tempBlks),
      blkReadMs: a.blkReadMs,
    });
    noteQuery(t, signature, a.query, a.dbs, a.users, true);
  }
  const top = [...perSeries.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, QUERY_METRICS_TOP);
  for (const s of top) {
    const tags = { db: s.db, user: s.user, query_signature: s.signature };
    metric(t, 'postgresql.queries.count', 'count', s.calls, { tags });
    metric(t, 'postgresql.queries.time', 'count', s.totalMs, { tags, unit: 'millisecond' });
    metric(t, 'postgresql.queries.rows', 'count', s.rows, { tags });
  }
  return {
    qps: all.calls / (gap / 1000),
    meanMs: all.calls > 0 ? all.totalMs / all.calls : null,
    top: [...perSig.entries()]
      .sort((a, b) => b[1].totalMs - a[1].totalMs)
      .slice(0, 10)
      .map(([signature, a]) => ({ signature, query: a.query, database: [...a.dbs][0] ?? null, totalMs: a.totalMs })),
  };
}

/** Instance-wide rates from pg_stat_database deltas, plus gauges, as one dbm_instance_stats row. */
function instanceStats(t: Tick, dbStats: RawDatabaseStats[], repl: RawReplication | null, statements: StatementsResult | null): void {
  const { live, now, row, batch, info } = t;
  const prev = live.dbStats;
  live.dbStats = { at: now, byDb: new Map(dbStats.map((d) => [d.database, d])) };
  const values: Record<string, number> = {};
  const gap = prev ? now - prev.at : 0;
  const sec = gap / 1000;
  if (prev && gap > 0 && gap <= MAX_GAP_MS) {
    const sum = { commit: 0, rollback: 0, hit: 0, read: 0, fetched: 0, written: 0, deadlocks: 0, temp: 0 };
    for (const d of dbStats) {
      const p = prev.byDb.get(d.database);
      if (!p) continue;
      const delta = (a: number, b: number) => (a >= b ? a - b : a);
      sum.commit += delta(d.xactCommit, p.xactCommit);
      sum.rollback += delta(d.xactRollback, p.xactRollback);
      sum.hit += delta(d.blksHit, p.blksHit);
      sum.read += delta(d.blksRead, p.blksRead);
      sum.fetched += delta(d.tupFetched, p.tupFetched);
      sum.written += delta(d.tupInserted, p.tupInserted) + delta(d.tupUpdated, p.tupUpdated) + delta(d.tupDeleted, p.tupDeleted);
      sum.deadlocks += delta(d.deadlocks, p.deadlocks);
      sum.temp += delta(d.tempBytes, p.tempBytes);
    }
    values.tps = (sum.commit + sum.rollback) / sec;
    values.rollbacks = sum.rollback / sec;
    if (sum.hit + sum.read > 0) values.cacheHitPct = (100 * sum.hit) / (sum.hit + sum.read);
    values.blocksHit = sum.hit;
    values.blocksRead = sum.read;
    values.rowsFetched = sum.fetched / sec;
    values.rowsWritten = sum.written / sec;
    values.deadlocks = sum.deadlocks;
    values.tempBytes = sum.temp / sec;
  }
  const size = dbStats.reduce((s, d) => s + (d.sizeBytes ?? 0), 0);
  if (size > 0) values.dbSizeBytes = size;
  values.connections = live.connections ?? dbStats.reduce((s, d) => s + d.backends, 0);
  if (live.activeAcc.n) {
    values.activeSessions = live.activeAcc.sum / live.activeAcc.n;
    live.activeAcc = { sum: 0, n: 0 };
  }
  const lag = repl ? (repl.isReplica ? repl.lagMs : repl.replicas.reduce<number | null>((m, r) => (r.lagMs === null ? m : Math.max(m ?? 0, r.lagMs)), null)) : null;
  if (lag !== null) values.replicationLagMs = lag;
  if (statements?.qps !== null && statements?.qps !== undefined) values.qps = statements.qps;
  if (statements?.meanMs !== null && statements?.meanMs !== undefined) values.meanMs = statements.meanMs;
  batch.instanceStats.push({ instanceId: row.id, ts: new Date(now), intervalSec: Math.max(1, Math.round(sec || 60)), values });

  metric(t, 'postgresql.queries_per_second', 'rate', values.qps);
  metric(t, 'postgresql.query_latency', 'gauge', values.meanMs, { unit: 'millisecond' });
  metric(t, 'postgresql.transactions_per_second', 'rate', values.tps);
  metric(t, 'postgresql.rollbacks_per_second', 'rate', values.rollbacks);
  metric(t, 'postgresql.buffer_hit_percent', 'gauge', values.cacheHitPct, { unit: 'percent' });
  metric(t, 'postgresql.rows_fetched_per_second', 'rate', values.rowsFetched);
  metric(t, 'postgresql.rows_written_per_second', 'rate', values.rowsWritten);
  metric(t, 'postgresql.deadlocks', 'count', values.deadlocks);
  metric(t, 'postgresql.temp_bytes_per_second', 'rate', values.tempBytes, { unit: 'byte' });
  metric(t, 'postgresql.replication_lag', 'gauge', values.replicationLagMs, { unit: 'millisecond' });
  metric(t, 'postgresql.database_size', 'gauge', values.dbSizeBytes, { unit: 'byte' });
  metric(t, 'postgresql.max_connections', 'gauge', info.maxConnections);
}

/** pg_stat_statements deltas, pg_stat_database rates and replication lag. Returns a statements problem, if any. */
export async function collectStatements(t: Tick): Promise<{ error: string | null }> {
  let error: string | null = null;
  let result: StatementsResult | null = null;
  if (t.options.collectStatements) {
    if (!t.info.statementsEnabled) error = t.info.statementsError ?? 'pg_stat_statements is not available';
    else {
      try {
        result = statementDeltas(t, await t.live.source.statements(t.info));
      } catch (err) {
        error = `pg_stat_statements: ${errorMessage(err)}`;
      }
    }
  }
  const [dbStats, repl] = await Promise.all([t.live.source.databaseStats(), t.live.source.replication().catch(() => null)]);
  instanceStats(t, dbStats, repl, result);
  if (result && t.options.explainPlans) await explainTopStatements(t, result.top);
  return { error };
}

/** On PostgreSQL 16+ with the helper function, plans the most expensive statements generically. */
async function explainTopStatements(t: Tick, top: StatementsResult['top']): Promise<void> {
  const { info, live, now } = t;
  const allowed = new Set(databasesOf(info, t.options));
  let done = 0;
  for (const s of top) {
    if (done >= GENERIC_EXPLAINS_PER_TICK) break;
    const db = s.database ?? info.database;
    if (!allowed.has(db) || !genericExplain(info, db)) continue;
    const last = live.explained.get(s.signature);
    if (last !== undefined && now >= last && now - last < GENERIC_EXPLAIN_EVERY_MS) continue;
    if (!explainable(s.query, { generic: true })) continue;
    done++;
    await explainAndStore(t, s.signature, s.query, db);
  }
}

// --------------------------------------------------------------- activity (every 10 seconds)

/** Sessions sorted for sampling: blocked sessions and blockers first, then the oldest statements. */
function rankSessions(sessions: RawSession[], serverNow: number) {
  const blockers = new Set(sessions.flatMap((s) => s.blockedBy));
  return sessions
    .map((s) => {
      const since = s.state.startsWith('idle in transaction') ? (s.stateChange ?? s.queryStart) : s.queryStart;
      return { s, age: since === null ? null : Math.max(0, serverNow - since), important: s.blockedBy.length > 0 || blockers.has(s.pid) };
    })
    .sort((a, b) => Number(b.important) - Number(a.important) || (b.age ?? 0) - (a.age ?? 0));
}

/** A pg_stat_activity snapshot: counts per wait group, up to 100 sampled sessions and a couple of explains. */
export async function collectActivity(t: Tick): Promise<void> {
  const { live, info, now, row, batch } = t;
  const act = await live.source.activity(info);
  live.connections = act.connections;
  const sessions = act.sessions;
  const groups: Record<string, number> = {};
  let active = 0;
  let idleTx = 0;
  let waiting = 0;
  let blocked = 0;
  for (const s of sessions) {
    const g = waitGroupOf(s.state, s.waitEventType);
    groups[g] = (groups[g] ?? 0) + 1;
    if (s.state === 'active') {
      active++;
      if (s.waitEventType) waiting++;
    }
    if (s.state.startsWith('idle in transaction')) idleTx++;
    if (s.blockedBy.length) blocked++;
  }
  live.activeAcc.sum += sessions.length;
  live.activeAcc.n++;
  const ts = new Date(now);
  batch.snapshots.push({ instanceId: row.id, ts, connections: act.connections, active, idleInTransaction: idleTx, waiting, blocked, waitGroups: groups });

  const sizeLimit = Number(info.settings.track_activity_query_size) || 1024;
  const allowed = new Set(databasesOf(info, t.options));
  const candidates: Array<{ signature: string; query: string; database: string; age: number }> = [];
  for (const { s, age } of rankSessions(sessions, act.now).slice(0, SAMPLE_LIMIT)) {
    const hidden = !s.query || s.query.startsWith(HIDDEN_QUERY);
    const truncated = !hidden && Buffer.byteLength(s.query) >= sizeLimit - 1;
    const signature = hidden ? null : ((s.queryId ? live.queryIds.get(s.queryId) : undefined) ?? (truncated ? null : querySignature(s.query)));
    batch.samples.push({
      instanceId: row.id,
      ts,
      pid: s.pid,
      state: s.state,
      waitEventType: s.waitEventType,
      waitEvent: s.waitEvent,
      waitGroup: waitGroupOf(s.state, s.waitEventType),
      durationMs: age,
      xactMs: s.xactStart === null ? null : Math.max(0, act.now - s.xactStart),
      query: hidden ? (s.query ?? '') : obfuscateSql(s.query).slice(0, QUERY_TEXT_MAX),
      signature,
      truncated,
      application: s.application,
      client: s.client,
      username: s.user,
      database: s.database,
      blockedBy: s.blockedBy,
      backendType: s.backendType,
    });
    if (!signature) continue;
    noteQuery(t, signature, s.query, s.database ? [s.database] : [], s.user ? [s.user] : [], false);
    if (s.state === 'active' && !truncated && s.database && allowed.has(s.database)) candidates.push({ signature, query: s.query, database: s.database, age: age ?? 0 });
  }

  metric(t, 'postgresql.connections', 'gauge', act.connections);
  if (info.maxConnections > 0) metric(t, 'postgresql.percent_usage_connections', 'gauge', (100 * act.connections) / info.maxConnections, { unit: 'percent' });
  metric(t, 'postgresql.active_sessions', 'gauge', sessions.length);
  Object.keys(groups).forEach((g) => live.waitGroupsSeen.add(g));
  for (const g of live.waitGroupsSeen) {
    metric(t, 'postgresql.sessions_by_wait', 'gauge', groups[g] ?? 0, { tags: { wait_group: g.toLowerCase().replace(/\s+/g, '_') } });
  }

  if (t.options.explainPlans) await explainSampled(t, candidates);
}

async function explainSampled(t: Tick, candidates: Array<{ signature: string; query: string; database: string; age: number }>): Promise<void> {
  const { live, now, info } = t;
  const seen = new Set<string>();
  let done = 0;
  for (const c of candidates.sort((a, b) => b.age - a.age)) {
    if (done >= EXPLAINS_PER_TICK) break;
    if (seen.has(c.signature)) continue;
    seen.add(c.signature);
    const last = live.explained.get(c.signature);
    if (last !== undefined && now >= last && now - last < EXPLAIN_EVERY_MS) continue;
    if (!explainable(c.query, { generic: genericExplain(info, c.database) })) continue;
    done++;
    await explainAndStore(t, c.signature, c.query, c.database);
  }
}

// ------------------------------------------------------------------------------- plans

const PLAN_TEXT_KEYS = new Set([
  'Index Cond',
  'Recheck Cond',
  'Filter',
  'Join Filter',
  'Hash Cond',
  'Merge Cond',
  'One-Time Filter',
  'TID Cond',
  'Run Condition',
  'Cache Key',
  'Output',
  'Sort Key',
  'Group Key',
  'Presorted Key',
  'Function Call',
  'Table Function Call',
]);

/** Replaces literal values in the conditions and keys of an EXPLAIN (FORMAT JSON) document. */
export function obfuscatePlan(value: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return obfuscatePlan(JSON.parse(value));
    } catch {
      return value;
    }
  }
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (PLAN_TEXT_KEYS.has(k)) out[k] = typeof x === 'string' ? obfuscateSql(x) : Array.isArray(x) ? x.map((e) => (typeof e === 'string' ? obfuscateSql(e) : e)) : x;
      else out[k] = walk(x);
    }
    return out;
  };
  return walk(value);
}

async function explainAndStore(t: Tick, signature: string, statement: string, database: string): Promise<void> {
  const { live, info, now, ctx, row } = t;
  live.explained.set(signature, now);
  if (live.explained.size > 20_000) live.explained.clear();
  try {
    const raw = await withTimeout(live.source.explain(statement, database, info), EXPLAIN_TIMEOUT_MS, 'EXPLAIN');
    await storePlan(ctx, { instanceId: row.id, instanceName: row.name, service: t.service, env: row.env, signature, database, raw, statement, at: now });
  } catch (err) {
    ctx.log.debug('dbm: explain failed', { instance: row.name, signature, error: errorMessage(err) });
  }
}

export interface StorePlanInput {
  instanceId: string;
  instanceName: string;
  service: string | null;
  env: string | null;
  signature: string;
  database: string | null;
  /** EXPLAIN (FORMAT JSON) output, literal values included (obfuscated here). */
  raw: unknown;
  statement: string;
  at: number;
}

const fmtCost = (n: number) => (n >= 1000 ? `${Math.round(n).toLocaleString('en-US')}` : n.toFixed(n >= 10 ? 0 : 2));

/**
 * Stores a plan under its shape hash. A shape never seen before for the statement, replacing the
 * plan seen last, is a plan change: it is recorded as a change event (warning when the estimated
 * cost more than doubled).
 */
export async function storePlan(ctx: Ctx, input: StorePlanInput): Promise<{ planId: string; changed: boolean } | null> {
  const plan = obfuscatePlan(input.raw);
  const root = parsePlan(plan);
  if (!root) return null;
  const hash = planShapeHash(root);
  const query = obfuscateSql(input.statement).slice(0, QUERY_TEXT_MAX);
  const previous = await ctx.db
    .select({ planHash: dbmPlans.planHash, totalCost: dbmPlans.totalCost, plan: dbmPlans.plan })
    .from(dbmPlans)
    .where(and(eq(dbmPlans.instanceId, input.instanceId), eq(dbmPlans.signature, input.signature)))
    .orderBy(desc(dbmPlans.lastSeenAt))
    .limit(50);
  const when = new Date(input.at);
  const [saved] = await ctx.db
    .insert(dbmPlans)
    .values({
      instanceId: input.instanceId,
      signature: input.signature,
      database: input.database,
      planHash: hash,
      plan,
      query,
      totalCost: root.totalCost,
      planRows: root.rows,
      firstSeenAt: when,
      lastSeenAt: when,
    })
    .onConflictDoUpdate({
      target: [dbmPlans.instanceId, dbmPlans.signature, dbmPlans.planHash],
      set: {
        lastSeenAt: sql`greatest(${dbmPlans.lastSeenAt}, excluded.last_seen_at)`,
        timesSeen: sql`${dbmPlans.timesSeen} + 1`,
        totalCost: sql`excluded.total_cost`,
        planRows: sql`excluded.plan_rows`,
      },
    })
    .returning({ id: dbmPlans.id });
  const latest = previous[0];
  const changed = !!latest && latest.planHash !== hash && !previous.some((p) => p.planHash === hash);
  if (changed && latest) {
    const before = parsePlan(latest.plan);
    const fromHot = before ? nodeLabel(hottestNode(before)) : null;
    const toHot = nodeLabel(hottestNode(root));
    const ratio = latest.totalCost > 0 ? root.totalCost / latest.totalCost : 1;
    const { op, table } = sqlSummary(query);
    const what = [op, table].filter(Boolean).join(' ') || 'a query';
    await recordChangeEvents(ctx, [
      {
        timestamp: input.at,
        kind: 'custom',
        title: `Query plan changed for ${what} on ${input.instanceName}`,
        text: `${fromHot ?? 'previous plan'} → **${toHot}**; estimated cost ${fmtCost(latest.totalCost)} → ${fmtCost(root.totalCost)}${ratio >= 2 ? ` (${ratio.toFixed(1)}×)` : ''}\n\n\`${query.slice(0, 300)}\``,
        service: input.service,
        env: input.env,
        tags: { dbm_instance: input.instanceName, query_signature: input.signature, ...(input.database ? { db: input.database } : {}) },
        source: 'dbm',
        url: `/databases/queries/${input.signature}?instance=${input.instanceId}`,
        alertType: ratio > 2 ? 'warning' : 'info',
        dedupKey: `dbm:plan:${input.instanceId}:${input.signature}:${hash}`,
      },
    ]).catch((err) => ctx.log.warn('dbm: plan change event failed', { error: errorMessage(err) }));
  }
  return saved ? { planId: saved.id, changed } : null;
}

// ---------------------------------------------------------------------------- health

const healthKey = (id: string) => `dbm:${id}:health`;

/** Records a successful collection; touches the row only when something changed (or once a minute). */
export async function markSuccess(ctx: Ctx, row: InstanceRow, info: DbmServerInfo, now: number, opts: { refreshed: boolean; statementsError?: string | null }): Promise<void> {
  const options = normalizeOptions(row.options);
  const infoProblem = options.collectStatements && !info.statementsEnabled ? (info.statementsError ?? 'pg_stat_statements is not available') : null;
  let status = row.status;
  let lastError = row.lastError;
  if (opts.statementsError !== undefined) {
    const problem = opts.statementsError ?? infoProblem;
    status = problem ? 'degraded' : 'ok';
    lastError = problem;
  } else if (status !== 'ok' && status !== 'degraded') {
    status = infoProblem ? 'degraded' : 'ok';
    lastError = infoProblem;
  }
  const stale = !row.lastCollectedAt || now - row.lastCollectedAt.getTime() >= 50_000 || now < row.lastCollectedAt.getTime();
  if (status === row.status && lastError === row.lastError && row.failures === 0 && !row.backoffUntil && !stale && !opts.refreshed) return;
  const failuresBefore = row.failures;
  const set: Partial<typeof dbmInstances.$inferInsert> = { status, lastError, failures: 0, backoffUntil: null, lastCollectedAt: new Date(now), lastCheckedAt: new Date(now) };
  if (opts.refreshed) {
    set.info = info as unknown as Record<string, unknown>;
    set.version = info.version;
    set.checks = buildChecks(info) as unknown as Record<string, unknown>[];
  }
  await ctx.db.update(dbmInstances).set(set).where(eq(dbmInstances.id, row.id));
  Object.assign(row, set);
  if (failuresBefore >= HEALTH_ALERT_AFTER && row.serviceId) {
    await resolveServiceAlerts(ctx, row.serviceId, healthKey(row.id), 'Database Monitoring reconnected').catch(() => 0);
  }
}

/** Records a failed collection: backs off exponentially (15 s … 10 min) and pages after 3 failures. */
export async function markFailure(ctx: Ctx, row: InstanceRow, err: unknown, now: number): Promise<void> {
  const message = errorMessage(err).slice(0, 500);
  await dropLive(ctx, row.id);
  const [updated] = await ctx.db
    .update(dbmInstances)
    .set({
      failures: sql`${dbmInstances.failures} + 1`,
      status: 'error',
      lastError: message,
      lastCheckedAt: new Date(now),
      backoffUntil: sql`${at(now)} + make_interval(secs => least(600, 15 * power(2, ${dbmInstances.failures})))`,
    })
    .where(eq(dbmInstances.id, row.id))
    .returning({ failures: dbmInstances.failures });
  if (updated?.failures === HEALTH_ALERT_AFTER && row.serviceId) {
    await createAlert(ctx, {
      serviceId: row.serviceId,
      summary: err instanceof LocationUnavailable ? `Database ${row.name} is not being monitored` : `Database ${row.name} is unreachable`,
      details: `Database Monitoring failed to collect from ${row.host}:${row.port}/${row.database} ${HEALTH_ALERT_AFTER} times in a row.\n\nLast error: ${message}`,
      severity: 'high',
      source: 'dbm',
      dedupKey: healthKey(row.id),
      meta: { dbmInstanceId: row.id },
    }).catch((e) => ctx.log.warn('dbm: health alert failed', { error: errorMessage(e) }));
  }
}

// ---------------------------------------------------------------------------- loops

export type CollectKind = 'samples' | 'statements';

export interface InstanceWithService {
  row: InstanceRow;
  service: string | null;
}

export async function loadInstances(ctx: Ctx, opts: { id?: string; due?: boolean } = {}): Promise<InstanceWithService[]> {
  const where = [eq(dbmInstances.enabled, true)];
  if (opts.id) where.push(eq(dbmInstances.id, opts.id));
  if (opts.due) where.push(or(isNull(dbmInstances.backoffUntil), lte(dbmInstances.backoffUntil, new Date()))!);
  const list = await ctx.db
    .select({ row: dbmInstances, service: services.name })
    .from(dbmInstances)
    .leftJoin(services, eq(services.id, dbmInstances.serviceId))
    .where(and(...where));
  return list.map((r) => ({ row: r.row, service: r.service ?? null }));
}

/** Serializes the ticks of one instance: the sample and statement loops (and "collect now") share its counters. */
const instanceLocks = new KeyedMutex();

/** One collection of one instance; source failures mark the instance unhealthy instead of throwing. */
export function collectInstance(ctx: Ctx, item: InstanceWithService, kinds: CollectKind[], now?: number): Promise<{ ok: boolean; error: string | null }> {
  return instanceLocks.run(item.row.id, () => collectLocked(ctx, item, kinds, now ?? Date.now()));
}

async function collectLocked(ctx: Ctx, item: InstanceWithService, kinds: CollectKind[], now: number): Promise<{ ok: boolean; error: string | null }> {
  const { row, service } = item;
  const batch = newBatch();
  let info: DbmServerInfo;
  let refreshed: boolean;
  let statementsError: string | null | undefined;
  try {
    const live = getLive(ctx, row);
    ({ info, refreshed } = await refreshInfo(live, now));
    const options = normalizeOptions(row.options);
    const tick: Tick = { ctx, row, live, info, options, now, batch, service };
    if (kinds.includes('samples') && options.collectSamples) await collectActivity(tick);
    if (kinds.includes('statements')) statementsError = (await collectStatements(tick)).error;
  } catch (err) {
    await markFailure(ctx, row, err, now);
    return { ok: false, error: errorMessage(err) };
  }
  await flushBatch(ctx, batch);
  await markSuccess(ctx, row, info, now, { refreshed, statementsError });
  return { ok: true, error: statementsError ?? null };
}

export async function eachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** A loop pass: collects every enabled instance that is not backing off (4 at a time). */
export async function collectDue(ctx: Ctx, kind: CollectKind): Promise<number> {
  const enabled = await loadInstances(ctx);
  const ids = new Set(enabled.map((e) => e.row.id));
  for (const id of [...livesOf(ctx).keys()]) if (!ids.has(id)) await dropLive(ctx, id);
  const nowMs = Date.now();
  const due = enabled.filter((e) => !e.row.backoffUntil || e.row.backoffUntil.getTime() <= nowMs);
  await eachLimit(due, 4, (item) => collectInstance(ctx, item, [kind]).catch((err) => ctx.log.warn('dbm: collection failed', { instance: item.row.name, error: errorMessage(err) })));
  return due.length;
}
