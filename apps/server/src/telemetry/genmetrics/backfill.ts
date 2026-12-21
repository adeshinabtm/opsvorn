// Backfills: recomputes a generated metric from retained logs, spans and RUM events for the time
// before it started counting live. The leader reads oldest first in chunks; each chunk's points,
// usage and cursor commit in one transaction, so a restart resumes without counting twice.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { DB } from '../../db/client';
import { genmetricDefinitions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { GENMETRIC_LIMITS, type GenMetricSource } from '../../shared/genmetrics';
import { ROLLUP_BUCKET_MS } from '../../shared/metrics';
import { chunk, num, query } from '../metrics/db';
import { computeMetricRollups } from '../metrics/rollups';
import { ingestMetrics } from '../metrics/store';
import { getTelemetryRetention } from '../retention';
import { Aggregator, HOUR_MS, hourOf, OTHER_KEY, toSamples, usageByHour } from './aggregator';
import { backfillFloor, type DefinitionRow, GenMetricInputError, resolve, type ResolvedDefinition } from './definitions';
import { GUARD_KEEP_MS, groupHash, markOverLimit, registerGroups, upsertUsage, type UsageRow } from './live';
import { scanChunk, type ScanPosition } from './scan';

/** Rows read per chunk (one transaction each). */
export const BACKFILL_CHUNK = 10_000;
const TICK_BUDGET_MS = 1500;
const MAX_CHUNKS_PER_TICK = 20;
/** Consecutive failed chunks before a backfill is marked failed. */
const MAX_FAILURES = 3;
const DAY_MS = 86_400_000;
const CLAIM_KEEP_MS = 2 * DAY_MS;
const USAGE_KEEP_MS = 35 * DAY_MS;
const DELETE_BATCH = 5000;

interface Cursor {
  /** Keyset position after the last row read. */
  pos: string[];
  /** Event time of that row (progress). */
  ts: number;
}

interface BackfillState {
  failures: Map<string, number>;
  /** Round robin: the definition processed last. */
  lastId: string | null;
}

const STATES = new WeakMap<object, BackfillState>();

function stateOf(ctx: Pick<Ctx, 'db'>): BackfillState {
  let st = STATES.get(ctx.db);
  if (!st) STATES.set(ctx.db, (st = { failures: new Map(), lastId: null }));
  return st;
}

const ACTIVE = ['pending', 'running'];

/**
 * Starts (or resumes) a backfill. A first backfill covers [now − ms, creation); after a finished one
 * it extends further back; a cancelled or failed one resumes where it stopped.
 */
export async function startBackfill(ctx: Ctx, row: DefinitionRow, ms: number, now = Date.now()): Promise<DefinitionRow> {
  if (!row.enabled) throw new GenMetricInputError('Enable the metric before backfilling it');
  const state = row.backfillState;
  if (ACTIVE.includes(state)) throw new GenMetricInputError('A backfill is already running for this metric', true);
  const span = Math.min(Math.max(ms, 60_000), GENMETRIC_LIMITS.backfillMaxMs);
  const floor = await backfillFloor(ctx, row.source as GenMetricSource, now - span, now);
  const createdAt = new Date(row.createdAt).getTime();
  const oldFrom = row.backfillFrom ? new Date(row.backfillFrom).getTime() : null;
  const oldTo = row.backfillTo ? new Date(row.backfillTo).getTime() : null;
  const cursor = row.backfillCursor as Cursor | null;

  let from: number;
  let to: number;
  let keep = false;
  if ((state === 'cancelled' || state === 'failed') && oldFrom !== null && oldTo !== null && cursor?.pos?.length) {
    from = oldFrom;
    to = oldTo;
    keep = true;
  } else if ((state === 'cancelled' || state === 'failed') && oldFrom !== null && oldTo !== null) {
    from = Math.min(floor, oldFrom);
    to = oldTo;
  } else if (state === 'done' && oldFrom !== null) {
    from = floor;
    to = oldFrom;
    if (from >= to) throw new GenMetricInputError(`Already backfilled from ${new Date(oldFrom).toISOString()}; choose a longer range`);
  } else {
    from = floor;
    to = createdAt;
    // Once the raw points around the creation time are gone, the 5-minute window holding it only
    // survives as a rollup that recomputing the window would replace: stop short of that window.
    const { metricsRawDays } = await getTelemetryRetention(ctx);
    if (to < now - metricsRawDays * DAY_MS + HOUR_MS) to -= ((to % ROLLUP_BUCKET_MS) + ROLLUP_BUCKET_MS) % ROLLUP_BUCKET_MS;
    if (from >= to) throw new GenMetricInputError('Nothing to backfill: no retained data is older than the metric');
  }

  const [updated] = await ctx.db
    .update(genmetricDefinitions)
    .set({
      backfillState: 'pending',
      backfillFrom: new Date(from),
      backfillTo: new Date(to),
      backfillError: null,
      backfillFinishedAt: null,
      ...(keep ? {} : { backfillCursor: null, backfillRows: 0 }),
    })
    .where(and(eq(genmetricDefinitions.id, row.id), isNull(genmetricDefinitions.deletedAt), sql`${genmetricDefinitions.backfillState} not in ('pending', 'running')`))
    .returning();
  if (!updated) throw new GenMetricInputError('A backfill is already running for this metric', true);
  stateOf(ctx).failures.delete(row.id);
  return updated;
}

export async function cancelBackfill(ctx: Ctx, row: DefinitionRow): Promise<DefinitionRow> {
  const [updated] = await ctx.db
    .update(genmetricDefinitions)
    .set({ backfillState: 'cancelled', backfillError: null })
    .where(and(eq(genmetricDefinitions.id, row.id), inArray(genmetricDefinitions.backfillState, ACTIVE)))
    .returning();
  if (!updated) throw new GenMetricInputError('No backfill is running for this metric', true);
  return updated;
}

export interface BackfillTickResult {
  chunks: number;
  rows: number;
  samples: number;
  finished: number;
  failed: number;
}

export interface BackfillTickOptions {
  now?: number;
  chunkRows?: number;
  budgetMs?: number;
  maxChunks?: number;
}

/** Runs pending and running backfills for about `budgetMs` (leader loop). */
export async function runBackfillTick(ctx: Ctx, opts: BackfillTickOptions = {}): Promise<BackfillTickResult> {
  const out: BackfillTickResult = { chunks: 0, rows: 0, samples: 0, finished: 0, failed: 0 };
  let rows = await ctx.db
    .select()
    .from(genmetricDefinitions)
    .where(and(isNull(genmetricDefinitions.deletedAt), eq(genmetricDefinitions.enabled, true), inArray(genmetricDefinitions.backfillState, ACTIVE)))
    .orderBy(genmetricDefinitions.id);
  if (!rows.length) return out;
  const st = stateOf(ctx);
  const at = st.lastId ? rows.findIndex((r) => r.id > st.lastId!) : 0;
  if (at > 0) rows = [...rows.slice(at), ...rows.slice(0, at)];

  const deadline = Date.now() + (opts.budgetMs ?? TICK_BUDGET_MS);
  const maxChunks = opts.maxChunks ?? MAX_CHUNKS_PER_TICK;
  const limit = Math.max(1, opts.chunkRows ?? BACKFILL_CHUNK);
  for (let row of rows) {
    if (out.chunks >= maxChunks || Date.now() > deadline) break;
    st.lastId = row.id;
    const def = resolve(row);
    if (!def || !row.backfillFrom || !row.backfillTo) {
      await fail(ctx, row, def ? 'The backfill range is missing' : 'The definition no longer compiles');
      out.failed++;
      continue;
    }
    if (row.backfillState === 'pending') {
      const [running] = await ctx.db
        .update(genmetricDefinitions)
        .set({ backfillState: 'running' })
        .where(and(eq(genmetricDefinitions.id, row.id), eq(genmetricDefinitions.version, row.version), eq(genmetricDefinitions.backfillState, 'pending')))
        .returning();
      if (!running) continue;
      row = running;
    }
    while (out.chunks < maxChunks && Date.now() <= deadline) {
      let res: ChunkResult | null;
      try {
        res = await backfillChunk(ctx, row, def, limit, opts.now ?? Date.now());
        st.failures.delete(row.id);
      } catch (err) {
        const n = (st.failures.get(row.id) ?? 0) + 1;
        st.failures.set(row.id, n);
        ctx.log.warn(`generated metrics: backfill chunk of "${row.name}" failed (attempt ${n})`, { error: errorMessage(err) });
        if (n >= MAX_FAILURES) {
          st.failures.delete(row.id);
          await fail(ctx, row, errorMessage(err).slice(0, 500));
          out.failed++;
        }
        break;
      }
      if (!res) break; // changed or cancelled meanwhile; the next tick re-reads the definition
      out.chunks++;
      out.rows += res.rows;
      out.samples += res.samples;
      // Points older than the raw retention only survive as rollups: fold them in right away,
      // before the metric retention loop can delete them.
      if (res.samples) await drainRollups(ctx);
      row = res.row;
      if (res.done) {
        out.finished++;
        break;
      }
    }
  }
  return out;
}

async function drainRollups(ctx: Ctx) {
  for (let i = 0; i < 50; i++) {
    const run = await computeMetricRollups(ctx, { maxWindows: 500 });
    if (run.windows < 500) break;
  }
}

async function fail(ctx: Ctx, row: DefinitionRow, error: string) {
  await ctx.db
    .update(genmetricDefinitions)
    .set({ backfillState: 'failed', backfillError: error })
    .where(and(eq(genmetricDefinitions.id, row.id), inArray(genmetricDefinitions.backfillState, ACTIVE)));
}

interface ChunkResult {
  row: DefinitionRow;
  rows: number;
  samples: number;
  done: boolean;
}

async function backfillChunk(ctx: Ctx, row: DefinitionRow, def: ResolvedDefinition, limit: number, now: number): Promise<ChunkResult | null> {
  const from = new Date(row.backfillFrom!).getTime();
  const to = new Date(row.backfillTo!).getTime();
  const cur = row.backfillCursor as Cursor | null;
  const after: ScanPosition | null = cur?.pos?.length ? { pos: cur.pos, t: cur.ts } : null;
  const shape = def.shape;
  const agg = new Aggregator(shape.kind === 'distribution', shape.percentiles, null);
  const res = await scanChunk(ctx, shape, { from, to }, after, { limit, alignMs: ROLLUP_BUCKET_MS }, agg);
  const cursor: Cursor = res.last ? { pos: res.last.pos, ts: res.last.t } : (cur ?? { pos: [], ts: from });

  return ctx.db.transaction(async (tx) => {
    const db = tx as unknown as DB;
    // Claims the chunk: nothing is written when the definition changed or the backfill was
    // cancelled since it was read.
    const [claimed] = await db
      .update(genmetricDefinitions)
      .set({
        backfillCursor: cursor as unknown as Record<string, unknown>,
        backfillRows: sql`${genmetricDefinitions.backfillRows} + ${res.rows}`,
        ...(res.done ? { backfillState: 'done', backfillFinishedAt: new Date(now), backfillError: null } : {}),
      })
      .where(
        and(
          eq(genmetricDefinitions.id, row.id),
          eq(genmetricDefinitions.version, row.version),
          eq(genmetricDefinitions.backfillState, 'running'),
          isNull(genmetricDefinitions.deletedAt),
        ),
      )
      .returning();
    if (!claimed) return null;
    const { samples } = await writeAggregate(db, def, agg, { now, from });
    return { row: claimed, rows: res.rows, samples, done: res.done };
  });
}

/**
 * Writes counted history for a definition: registers its groups (folding the ones beyond the
 * cardinality limit), stores the points and adds the usage. `from` is the oldest event time.
 */
export async function writeAggregate(db: DB, def: ResolvedDefinition, agg: Aggregator, opts: { now: number; from: number }): Promise<{ samples: number; folded: number }> {
  let samples = 0;
  let folded = 0;
  if (agg.empty) return { samples, folded };
  const known = await admitGroups(db, def, agg);
  const target = { name: def.name, tagKeys: def.shape.tagKeys, unit: def.unit, description: def.description };
  for (const part of chunk(toSamples(target, agg), 5000)) {
    const r = await ingestMetrics({ db }, part, { now: opts.now, maxPastMs: opts.now - opts.from + HOUR_MS });
    samples += r.accepted;
  }
  const usage: UsageRow[] = [];
  for (const [hour, u] of usageByHour(agg)) {
    const k = known.get(hour);
    const series = Math.max(u.groups, k !== undefined ? k + (u.folded > 0 ? 1 : 0) : 0);
    usage.push({ definitionId: def.id, hour: new Date(hour), events: Math.round(u.events), samples: u.samples, series, folded: Math.round(u.folded) });
    folded += u.folded;
  }
  await upsertUsage(db, usage);
  if (folded > 0) await markOverLimit(db, [def.id], opts.now);
  return { samples, folded };
}

/**
 * Registers the chunk's groups in the shared per-hour registry (live counting uses the same one)
 * and folds the groups beyond the cardinality limit into `other`. Returns the registered group
 * count per hour.
 */
async function admitGroups(db: DB, def: ResolvedDefinition, agg: Aggregator): Promise<Map<number, number>> {
  const known = new Map<number, number>();
  if (!def.groupBy.length) return known;
  const byHour = new Map<number, string[]>();
  for (const g of agg.groups.values()) {
    if (g.key === OTHER_KEY) continue;
    const hours = new Set<number>();
    for (const c of g.cells.values()) hours.add(hourOf(c.bucket));
    for (const h of hours) {
      let keys = byHour.get(h);
      if (!keys) byHour.set(h, (keys = []));
      keys.push(g.key);
    }
  }
  for (const [hour, keys] of byHour) {
    const r = await registerGroups(db, def, hour, keys.map(groupHash), def.limit);
    known.set(hour, r.known);
    const thisHour = new Set([hour]);
    keys.forEach((key, i) => {
      if (!r.admitted[i]) agg.fold(key, thisHour);
    });
  }
  return known;
}

export interface MaintenanceResult {
  series: number;
  claims: number;
  usage: number;
}

/**
 * Prunes the cardinality registry (hours live counting no longer accepts, except for definitions
 * with a backfill in progress), RUM claims older than two days and usage older than 35 days.
 */
export async function genMetricsMaintenance(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<MaintenanceResult> {
  const seriesCut = new Date(hourOf(now) - GUARD_KEEP_MS - HOUR_MS);
  const drain = async (statement: () => ReturnType<typeof sql>) => {
    let total = 0;
    for (let i = 0; i < 40; i++) {
      const [r] = await query<{ n: unknown }>(ctx, statement());
      const n = num(r?.n);
      total += n;
      if (n < DELETE_BATCH) break;
    }
    return total;
  };
  const series = await drain(
    () => sql`with d as (
      delete from genmetric_series where ctid in (
        select ctid from genmetric_series
        where hour < ${seriesCut}
          and definition_id not in (select id from genmetric_definitions where backfill_state in ('pending', 'running'))
        limit ${DELETE_BATCH})
      returning 1) select count(*) as n from d`,
  );
  const claims = await drain(
    () => sql`with d as (
      delete from genmetric_rum_claims where ctid in (
        select ctid from genmetric_rum_claims where created_at < ${new Date(now - CLAIM_KEEP_MS)} limit ${DELETE_BATCH})
      returning 1) select count(*) as n from d`,
  );
  const usage = await drain(
    () => sql`with d as (
      delete from genmetric_usage where ctid in (
        select ctid from genmetric_usage where hour < ${new Date(now - USAGE_KEEP_MS)} limit ${DELETE_BATCH})
      returning 1) select count(*) as n from d`,
  );
  return { series, claims, usage };
}
