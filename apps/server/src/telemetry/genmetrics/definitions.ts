// Generated metric definitions: persistence, validation and the API representation.
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { genmetricDefinitions, metricMetadata } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import {
  type GenMetricBackfill,
  type GenMetricBackfillState,
  type GenMetricDefinition,
  type GenMetricInput,
  type GenMetricMeasure,
  type GenMetricSource,
  GENMETRIC_LIMITS,
  GENMETRIC_NAME_RE,
  GENMETRIC_SOURCES,
  genMetricKind,
} from '../../shared/genmetrics';
import { METRIC_LIMITS, ROLLUP_BUCKET_MS } from '../../shared/metrics';
import { forgetMetricMetadata } from '../metrics/store';
import { getTelemetryRetention } from '../retention';
import { type CompiledShape, compileShape, GenMetricConfigError } from './fields';

export type DefinitionRow = typeof genmetricDefinitions.$inferSelect;

/** Thrown for input the API rejects; `conflict` maps to HTTP 409. */
export class GenMetricInputError extends Error {
  constructor(
    message: string,
    readonly conflict = false,
  ) {
    super(message);
  }
}

/** A definition ready for counting: its row plus the compiled matcher and readers. */
export interface ResolvedDefinition {
  id: string;
  name: string;
  version: number;
  source: GenMetricSource;
  enabled: boolean;
  liveFrom: number;
  limit: number;
  unit: string | null;
  description: string | null;
  groupBy: string[];
  shape: CompiledShape;
}

const UNIT_LENGTH = 50;

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

export function normalizeMeasure(source: GenMetricSource, m: GenMetricMeasure): GenMetricMeasure {
  const out: GenMetricMeasure = { type: m.type };
  if (m.type === 'distribution') {
    out.field = (m.field ?? '').trim();
    out.percentiles = m.percentiles !== false;
  }
  if (source === 'spans') out.entryOnly = !!m.entryOnly;
  if (source === 'rum') {
    out.rumEvent = m.rumEvent ?? 'view';
    out.includeSynthetic = !!m.includeSynthetic;
  }
  return out;
}

export function backfillOf(row: DefinitionRow): GenMetricBackfill {
  const state = row.backfillState as GenMetricBackfillState;
  const from = row.backfillFrom ? new Date(row.backfillFrom).getTime() : null;
  const to = row.backfillTo ? new Date(row.backfillTo).getTime() : null;
  const cursorTs = typeof row.backfillCursor?.ts === 'number' ? (row.backfillCursor.ts as number) : null;
  let progress = state === 'done' ? 1 : 0;
  if ((state === 'running' || state === 'pending' || state === 'failed' || state === 'cancelled') && from !== null && to !== null && to > from && cursorTs !== null) {
    progress = Math.max(0, Math.min(1, (cursorTs - from) / (to - from)));
  }
  return {
    state,
    from: iso(row.backfillFrom),
    to: iso(row.backfillTo),
    progress,
    rows: row.backfillRows,
    error: row.backfillError,
    finishedAt: iso(row.backfillFinishedAt),
  };
}

export function toApi(row: DefinitionRow): GenMetricDefinition {
  const source = row.source as GenMetricSource;
  return {
    id: row.id,
    name: row.name,
    source,
    query: row.query,
    measure: normalizeMeasure(source, row.measure as unknown as GenMetricMeasure) as GenMetricDefinition['measure'],
    groupBy: row.groupBy,
    unit: row.unit,
    description: row.description,
    owner: row.owner,
    enabled: row.enabled,
    cardinalityLimit: row.cardinalityLimit,
    liveFrom: new Date(row.liveFrom).toISOString(),
    version: row.version,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    createdBy: row.createdBy,
    overLimitAt: iso(row.overLimitAt),
    backfill: backfillOf(row),
  };
}

/** Compiles a stored definition; null when it no longer compiles (it is then skipped, not counted). */
export function resolve(row: DefinitionRow): ResolvedDefinition | null {
  const source = row.source as GenMetricSource;
  try {
    const shape = compileShape({ source, query: row.query, measure: row.measure as unknown as GenMetricMeasure, groupBy: row.groupBy });
    return {
      id: row.id,
      name: row.name,
      version: row.version,
      source,
      enabled: row.enabled,
      liveFrom: new Date(row.liveFrom).getTime(),
      limit: row.cardinalityLimit,
      unit: row.unit,
      description: row.description,
      groupBy: shape.groupBy,
      shape,
    };
  } catch {
    return null;
  }
}

/** Validates the parts of a definition that shape counting; throws GenMetricInputError. */
export function checkShape(input: Pick<GenMetricInput, 'source' | 'query' | 'measure' | 'groupBy'>): CompiledShape {
  if (!(GENMETRIC_SOURCES as readonly string[]).includes(input.source)) throw new GenMetricInputError(`Unknown source "${String(input.source)}"`);
  try {
    return compileShape({ source: input.source, query: input.query ?? '', measure: input.measure, groupBy: input.groupBy ?? [] });
  } catch (err) {
    if (err instanceof GenMetricConfigError) throw new GenMetricInputError(err.message);
    throw err;
  }
}

export function checkName(name: string): string {
  const n = (name ?? '').trim();
  if (!n) throw new GenMetricInputError('Name the metric, for example shop.checkout.errors');
  if (n.length > METRIC_LIMITS.nameLength) throw new GenMetricInputError(`The name is longer than ${METRIC_LIMITS.nameLength} characters`);
  if (!GENMETRIC_NAME_RE.test(n)) throw new GenMetricInputError('Use letters, digits and underscores in dot-separated parts, starting with a letter (for example shop.checkout.errors)');
  if (/^opsvorn\./i.test(n)) throw new GenMetricInputError('Names starting with "opsvorn." are reserved for built-in metrics');
  return n;
}

const cleanText = (v: string | null | undefined, max: number) => {
  const t = (v ?? '').trim();
  return t ? t.slice(0, max) : null;
};

export async function listRows(ctx: Pick<Ctx, 'db'>): Promise<DefinitionRow[]> {
  return ctx.db.select().from(genmetricDefinitions).where(isNull(genmetricDefinitions.deletedAt)).orderBy(genmetricDefinitions.name);
}

export async function getRow(ctx: Pick<Ctx, 'db'>, id: string): Promise<DefinitionRow | null> {
  const [row] = await ctx.db
    .select()
    .from(genmetricDefinitions)
    .where(and(eq(genmetricDefinitions.id, id), isNull(genmetricDefinitions.deletedAt)));
  return row ?? null;
}

/**
 * A new definition may not take the name of a metric it did not write: the name must be unused,
 * or belong to an earlier (deleted) generated metric of the same type.
 */
async function checkNameFree(ctx: Pick<Ctx, 'db'>, name: string, kind: 'count' | 'distribution') {
  const [active] = await ctx.db
    .select({ id: genmetricDefinitions.id })
    .from(genmetricDefinitions)
    .where(and(eq(genmetricDefinitions.name, name), isNull(genmetricDefinitions.deletedAt)));
  if (active) throw new GenMetricInputError(`A generated metric named ${name} already exists`, true);
  const [meta] = await ctx.db.select({ type: metricMetadata.type }).from(metricMetadata).where(eq(metricMetadata.name, name));
  if (!meta) return;
  const [ours] = await ctx.db
    .select({ id: genmetricDefinitions.id })
    .from(genmetricDefinitions)
    .where(eq(genmetricDefinitions.name, name))
    .orderBy(desc(genmetricDefinitions.createdAt))
    .limit(1);
  if (!ours) throw new GenMetricInputError(`${name} is already the name of an ingested metric; choose another name`, true);
  if (meta.type !== kind) throw new GenMetricInputError(`${name} already holds ${meta.type} data from a deleted generated metric; choose another name`, true);
}

/** Writes the metric's type, unit and description so the catalog knows it before the first point. */
export async function syncMetadata(ctx: Pick<Ctx, 'db'>, name: string, kind: 'count' | 'distribution', unit: string | null, description: string | null) {
  await ctx.db
    .insert(metricMetadata)
    .values({ name, type: kind, unit, description })
    .onConflictDoUpdate({ target: metricMetadata.name, set: { unit, description, updatedAt: sql`now()` } });
  forgetMetricMetadata(ctx, name);
}

export interface BackfillRequest {
  /** How far back from now to recompute (ms). */
  ms: number;
}

export async function createDefinition(ctx: Ctx, input: GenMetricInput, userId: string | null, backfill: BackfillRequest | null, now = Date.now()): Promise<DefinitionRow> {
  const name = checkName(input.name);
  const shape = checkShape(input);
  const kind = shape.kind;
  await checkNameFree(ctx, name, kind);
  const measure = normalizeMeasure(input.source, input.measure);
  const unit = cleanText(input.unit, UNIT_LENGTH);
  const description = cleanText(input.description, GENMETRIC_LIMITS.maxDescription);
  const limit = Math.max(1, Math.min(GENMETRIC_LIMITS.maxCardinality, Math.trunc(input.cardinalityLimit ?? GENMETRIC_LIMITS.defaultCardinality)));
  const liveFrom = new Date(now);
  let bf: Partial<DefinitionRow> = {};
  if (backfill && backfill.ms > 0 && input.enabled !== false) {
    const from = await backfillFloor(ctx, input.source, now - Math.min(backfill.ms, GENMETRIC_LIMITS.backfillMaxMs), now);
    if (from < now) bf = { backfillState: 'pending', backfillFrom: new Date(from), backfillTo: liveFrom, backfillCursor: null, backfillRows: 0 };
  }
  let row: DefinitionRow | undefined;
  try {
    [row] = await ctx.db
      .insert(genmetricDefinitions)
      .values({
        name,
        source: input.source,
        query: (input.query ?? '').trim(),
        measure: measure as DefinitionRow['measure'],
        groupBy: shape.groupBy,
        unit,
        description,
        owner: cleanText(input.owner, 200),
        enabled: input.enabled !== false,
        cardinalityLimit: limit,
        liveFrom,
        createdBy: userId,
        createdAt: liveFrom,
        updatedAt: liveFrom,
        ...bf,
      })
      .returning();
  } catch (err) {
    if (/genmetric_definitions_name_uniq|duplicate key/i.test(String((err as Error)?.message ?? err))) {
      throw new GenMetricInputError(`A generated metric named ${name} already exists`, true);
    }
    throw err;
  }
  await syncMetadata(ctx, name, kind, unit, description);
  return row!;
}

export type DefinitionPatch = Partial<Omit<GenMetricInput, 'name' | 'source'>>;

export async function updateDefinition(ctx: Ctx, id: string, patch: DefinitionPatch, now = Date.now()): Promise<{ row: DefinitionRow; shapeChanged: boolean }> {
  const cur = await getRow(ctx, id);
  if (!cur) throw new GenMetricInputError('not found');
  const source = cur.source as GenMetricSource;
  const merged = {
    source,
    query: patch.query ?? cur.query,
    measure: patch.measure ?? (cur.measure as unknown as GenMetricMeasure),
    groupBy: patch.groupBy ?? cur.groupBy,
  };
  const shape = checkShape(merged);
  const before = genMetricKind(cur.measure as unknown as GenMetricMeasure);
  if (shape.kind !== before) throw new GenMetricInputError(`${cur.name} is a ${before} metric; create a new metric to measure a ${shape.kind}`);
  const measure = normalizeMeasure(source, merged.measure);
  const shapeChanged =
    merged.query.trim() !== cur.query ||
    JSON.stringify(measure) !== JSON.stringify(normalizeMeasure(source, cur.measure as unknown as GenMetricMeasure)) ||
    JSON.stringify(shape.groupBy) !== JSON.stringify(cur.groupBy);
  const enabled = patch.enabled ?? cur.enabled;
  const unit = patch.unit !== undefined ? cleanText(patch.unit, UNIT_LENGTH) : cur.unit;
  const description = patch.description !== undefined ? cleanText(patch.description, GENMETRIC_LIMITS.maxDescription) : cur.description;
  const limit =
    patch.cardinalityLimit !== undefined
      ? Math.max(1, Math.min(GENMETRIC_LIMITS.maxCardinality, Math.trunc(patch.cardinalityLimit)))
      : cur.cardinalityLimit;
  const [row] = await ctx.db
    .update(genmetricDefinitions)
    .set({
      query: merged.query.trim(),
      measure: measure as DefinitionRow['measure'],
      groupBy: shape.groupBy,
      unit,
      description,
      owner: patch.owner !== undefined ? cleanText(patch.owner, 200) : cur.owner,
      enabled,
      cardinalityLimit: limit,
      // Re-enabling counts from now on: the disabled gap stays empty rather than half counted.
      ...(enabled && !cur.enabled ? { liveFrom: new Date(now) } : {}),
      // A running backfill stops when the metric is disabled or counts something else; resuming it
      // continues from its cursor with the new definition.
      ...((!enabled || shapeChanged) && (cur.backfillState === 'pending' || cur.backfillState === 'running')
        ? { backfillState: 'cancelled', backfillError: enabled ? 'Cancelled because the definition changed' : 'Cancelled because the metric was disabled' }
        : {}),
      version: sql`${genmetricDefinitions.version} + 1`,
      updatedAt: new Date(now),
    })
    .where(eq(genmetricDefinitions.id, id))
    .returning();
  if (unit !== cur.unit || description !== cur.description) await syncMetadata(ctx, cur.name, shape.kind, unit, description);
  return { row: row!, shapeChanged };
}

export async function deleteDefinition(ctx: Ctx, id: string): Promise<DefinitionRow | null> {
  const [row] = await ctx.db
    .update(genmetricDefinitions)
    .set({
      deletedAt: new Date(),
      enabled: false,
      version: sql`${genmetricDefinitions.version} + 1`,
      updatedAt: new Date(),
      backfillState: sql`case when ${genmetricDefinitions.backfillState} in ('pending', 'running') then 'cancelled' else ${genmetricDefinitions.backfillState} end`,
    })
    .where(and(eq(genmetricDefinitions.id, id), isNull(genmetricDefinitions.deletedAt)))
    .returning();
  return row ?? null;
}

/**
 * The oldest event time a backfill may read: the source's retention (and the metric store's),
 * rounded down to a rollup window so two backfills never share one.
 */
export async function backfillFloor(ctx: Ctx, source: GenMetricSource, wanted: number, now = Date.now()): Promise<number> {
  const r = await getTelemetryRetention(ctx);
  const days = Math.min(source === 'logs' ? r.logsDays : source === 'spans' ? r.spansDays : ctx.config.rumRetentionDays, r.metricsRollupDays);
  const floor = Math.max(wanted, now - days * 86_400_000);
  return floor - (((floor % ROLLUP_BUCKET_MS) + ROLLUP_BUCKET_MS) % ROLLUP_BUCKET_MS);
}
