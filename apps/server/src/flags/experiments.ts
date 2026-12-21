// Experiments on a flag's variations. Units (targeting keys) are recorded the first time they are
// served a variation while the experiment runs; metrics come from spans (per-unit, joined on a span
// attribute) or from SDK track() events, and are compared with the control variation.
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import { rows } from '../api/helpers';
import { featureFlags, flagExperiments, spans } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, notFound } from '../lib/util';
import {
  ROLLOUT_SCALE,
  getServe,
  type ExperimentMetric,
  type ExperimentMetricResult,
  type ExperimentResults,
  type ExperimentStatus,
  type ExperimentVariantResult,
  type FlagExperiment,
  type FlagServe,
} from '../shared/flags';
import { SQL_NUMBER_PATTERN } from '../shared/search';
import { fieldSql, spanWhere } from '../telemetry/traces/spans';
import { auditFlag, type FlagActor } from './changes';
import { sampleRatioTest, twoProportionTest, welchTest } from './stats';
import { configOf, envConfigRow, getEnvironment, iso, userRefs, type FlagRow } from './store';
import { experimentsChanged, flushUsage } from './usage';

export type ExperimentRow = typeof flagExperiments.$inferSelect;

const NUMBER_PATTERN = sql.raw(`'${SQL_NUMBER_PATTERN}'`);

export interface ExperimentInput {
  name: string;
  hypothesis: string;
  envKey: string;
  controlVariation: string;
  variations: string[];
  metrics: ExperimentMetric[];
  confidence: number;
}

function validate(flag: FlagRow, input: ExperimentInput): void {
  const keys = new Set(flag.variations.map((v) => v.key));
  const vars = [...new Set(input.variations)];
  if (vars.length < 2) throw badRequest('An experiment compares at least two variations');
  for (const v of vars) if (!keys.has(v)) throw badRequest(`Unknown variation "${v}"`);
  if (!vars.includes(input.controlVariation)) throw badRequest('The control must be one of the variations in the test');
  if (!input.metrics.length || input.metrics.length > 10) throw badRequest('An experiment has 1 to 10 metrics');
  const ids = new Set<string>();
  for (const m of input.metrics) {
    if (ids.has(m.id)) throw badRequest(`Duplicate metric id "${m.id}"`);
    ids.add(m.id);
    if (m.source === 'events' && !m.query.trim()) throw badRequest(`Metric "${m.name}" needs an event name`);
    if (m.source === 'spans' && !m.unitField.trim()) throw badRequest(`Metric "${m.name}" needs the span attribute holding the unit`);
  }
  if (!(input.confidence >= 0.8 && input.confidence <= 0.999)) throw badRequest('Confidence must be between 0.8 and 0.999');
}

async function toExperiments(ctx: Ctx, list: ExperimentRow[]): Promise<FlagExperiment[]> {
  const flagIds = [...new Set(list.map((e) => e.flagId))];
  const flags = flagIds.length ? await ctx.db.select({ id: featureFlags.id, key: featureFlags.key, name: featureFlags.name }).from(featureFlags).where(inArray(featureFlags.id, flagIds)) : [];
  const byId = new Map(flags.map((f) => [f.id, f]));
  const people = await userRefs(ctx.db, list.map((e) => e.createdBy));
  const ids = list.map((e) => e.id);
  const counts = ids.length
    ? new Map(
        rows<{ id: string; n: number }>(
          await ctx.db.execute(sql`select experiment_id as id, count(*)::int as n from flag_exposure_units where not mixed and experiment_id in ${ids} group by 1`),
        ).map((r) => [r.id, r.n]),
      )
    : new Map<string, number>();
  return list.map((e) => ({
    id: e.id,
    name: e.name,
    hypothesis: e.hypothesis,
    flagKey: byId.get(e.flagId)?.key ?? '',
    flagName: byId.get(e.flagId)?.name ?? '',
    envKey: e.envKey,
    status: e.status as ExperimentStatus,
    controlVariation: e.controlVariation,
    variations: e.variations,
    metrics: e.metrics,
    confidence: e.confidence,
    startedAt: iso(e.startedAt),
    stoppedAt: iso(e.stoppedAt),
    decision: e.decision,
    createdBy: (e.createdBy && people.get(e.createdBy)) || null,
    createdAt: e.createdAt.toISOString(),
    updatedAt: e.updatedAt.toISOString(),
    units: counts.get(e.id) ?? 0,
  }));
}

export async function listExperiments(ctx: Ctx, opts: { flagId?: string } = {}): Promise<FlagExperiment[]> {
  const list = await ctx.db
    .select()
    .from(flagExperiments)
    .where(opts.flagId ? eq(flagExperiments.flagId, opts.flagId) : undefined)
    .orderBy(desc(flagExperiments.createdAt))
    .limit(500);
  return toExperiments(ctx, list);
}

export async function experimentRow(ctx: Ctx, id: string): Promise<ExperimentRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Experiment');
  const [row] = await ctx.db.select().from(flagExperiments).where(eq(flagExperiments.id, id));
  if (!row) throw notFound('Experiment');
  return row;
}

export async function getExperiment(ctx: Ctx, id: string): Promise<FlagExperiment> {
  return (await toExperiments(ctx, [await experimentRow(ctx, id)]))[0]!;
}

export async function createExperiment(ctx: Ctx, flag: FlagRow, input: ExperimentInput, actor: FlagActor): Promise<FlagExperiment> {
  await getEnvironment(ctx, input.envKey);
  validate(flag, input);
  const [row] = await ctx.db
    .insert(flagExperiments)
    .values({
      name: input.name.trim(),
      hypothesis: input.hypothesis,
      flagId: flag.id,
      envKey: input.envKey,
      controlVariation: input.controlVariation,
      variations: [...new Set(input.variations)],
      metrics: input.metrics,
      confidence: input.confidence,
      createdBy: actor.userId,
    })
    .returning();
  await auditFlag(ctx, actor, 'flag.experiment_create', flag, { experimentId: row!.id, name: row!.name });
  return getExperiment(ctx, row!.id);
}

export async function updateExperiment(ctx: Ctx, row: ExperimentRow, patch: Partial<ExperimentInput> & { decision?: string | null }, actor: FlagActor): Promise<FlagExperiment> {
  const [flag] = await ctx.db.select().from(featureFlags).where(eq(featureFlags.id, row.flagId));
  if (!flag) throw notFound('Flag');
  const structural = patch.envKey !== undefined || patch.controlVariation !== undefined || patch.variations !== undefined;
  if (structural && row.status !== 'draft') throw conflict('The environment and variations of a started experiment cannot change');
  const next: ExperimentInput = {
    name: patch.name ?? row.name,
    hypothesis: patch.hypothesis ?? row.hypothesis,
    envKey: patch.envKey ?? row.envKey,
    controlVariation: patch.controlVariation ?? row.controlVariation,
    variations: patch.variations ?? row.variations,
    metrics: patch.metrics ?? row.metrics,
    confidence: patch.confidence ?? row.confidence,
  };
  if (patch.envKey !== undefined) await getEnvironment(ctx, next.envKey);
  validate(flag, next);
  await ctx.db
    .update(flagExperiments)
    .set({
      name: next.name.trim(),
      hypothesis: next.hypothesis,
      envKey: next.envKey,
      controlVariation: next.controlVariation,
      variations: [...new Set(next.variations)],
      metrics: next.metrics,
      confidence: next.confidence,
      ...(patch.decision !== undefined ? { decision: patch.decision } : {}),
      updatedAt: new Date(),
    })
    .where(eq(flagExperiments.id, row.id));
  await auditFlag(ctx, actor, 'flag.experiment_update', flag, { experimentId: row.id });
  return getExperiment(ctx, row.id);
}

export async function setExperimentStatus(ctx: Ctx, row: ExperimentRow, status: 'running' | 'stopped', actor: FlagActor, decision?: string | null): Promise<FlagExperiment> {
  const [flag] = await ctx.db.select().from(featureFlags).where(eq(featureFlags.id, row.flagId));
  if (!flag) throw notFound('Flag');
  if (status === 'running') {
    if (row.status !== 'draft') throw conflict(row.status === 'running' ? 'The experiment is already running' : 'A stopped experiment cannot restart; duplicate it instead');
    if (flag.archivedAt) throw conflict('The flag is archived');
    const [other] = await ctx.db
      .select({ name: flagExperiments.name })
      .from(flagExperiments)
      .where(and(eq(flagExperiments.flagId, row.flagId), eq(flagExperiments.envKey, row.envKey), eq(flagExperiments.status, 'running'), ne(flagExperiments.id, row.id)));
    if (other) throw conflict(`Experiment "${other.name}" already runs on this flag in ${row.envKey}`);
    await ctx.db.update(flagExperiments).set({ status: 'running', startedAt: new Date(), updatedAt: new Date() }).where(eq(flagExperiments.id, row.id));
  } else {
    if (row.status !== 'running') throw conflict('The experiment is not running');
    await flushUsage(ctx);
    await ctx.db
      .update(flagExperiments)
      .set({ status: 'stopped', stoppedAt: new Date(), updatedAt: new Date(), ...(decision !== undefined ? { decision } : {}) })
      .where(eq(flagExperiments.id, row.id));
  }
  experimentsChanged(ctx);
  await auditFlag(ctx, actor, status === 'running' ? 'flag.experiment_start' : 'flag.experiment_stop', flag, { experimentId: row.id });
  return getExperiment(ctx, row.id);
}

export async function deleteExperiment(ctx: Ctx, row: ExperimentRow, actor: FlagActor): Promise<void> {
  await ctx.db.delete(flagExperiments).where(eq(flagExperiments.id, row.id));
  experimentsChanged(ctx);
  const [flag] = await ctx.db.select().from(featureFlags).where(eq(featureFlags.id, row.flagId));
  if (flag) await auditFlag(ctx, actor, 'flag.experiment_delete', flag, { experimentId: row.id, name: row.name });
}

// ---------------------------------------------------------------------------------- analysis

interface MetricRow {
  variant: string;
  units: number;
  converted: number;
  mean: number | null;
  variance: number | null;
  n_values: number;
}

function metricSql(row: ExperimentRow, m: ExperimentMetric, start: Date, end: Date) {
  if (m.source === 'events') {
    // A unit's value is the sum of its events' values (revenue per user), 0 without events.
    return sql`
      select u.variant, count(*)::int as units, count(agg.unit_key)::int as converted,
             avg(coalesce(agg.v, 0))::float8 as mean, var_samp(coalesce(agg.v, 0))::float8 as variance, count(*)::int as n_values
      from flag_exposure_units u
      left join (
        select e.unit_key, count(*) as n, sum(e.value) as v
        from flag_track_events e
        join flag_exposure_units x on x.experiment_id = ${row.id} and x.unit_key = e.unit_key and e.ts >= x.first_seen
        where e.env_key = ${row.envKey} and e.name = ${m.query.trim()} and e.ts >= ${start} and e.ts < ${end}
        group by e.unit_key
      ) agg on agg.unit_key = u.unit_key
      where u.experiment_id = ${row.id} and not u.mixed
      group by u.variant`;
  }
  const unit = fieldSql(m.unitField.trim()).expr;
  const value = (() => {
    const f = m.valueField?.trim();
    if (!f || f === '@duration' || f === 'duration') return sql`${spans.durationMs}`;
    const { expr, numeric } = fieldSql(f);
    return numeric ? sql`(${expr})::float8` : sql`(case when ${expr} ~ ${NUMBER_PATTERN} then (${expr})::float8 end)`;
  })();
  // spanWhere and fieldSql reference "spans"."column", so the spans table is not aliased.
  return sql`
    select u.variant, count(*)::int as units, count(agg.unit_key)::int as converted,
           avg(agg.v)::float8 as mean, var_samp(agg.v)::float8 as variance, count(agg.v)::int as n_values
    from flag_exposure_units u
    left join (
      select x.unit_key, count(*) as n, avg(${value}) as v
      from spans
      join flag_exposure_units x on x.experiment_id = ${row.id} and x.unit_key = (${unit}) and ${spans.startTime} >= x.first_seen
      where ${spanWhere({ query: m.query, from: start.getTime(), to: end.getTime() })}
      group by x.unit_key
    ) agg on agg.unit_key = u.unit_key
    where u.experiment_id = ${row.id} and not u.mixed
    group by u.variant`;
}

/** Split weights of the variations under test, from the rule (or default rule) that splits them. */
function configuredWeights(serves: FlagServe[], variations: string[]): Record<string, number> {
  for (const s of serves) {
    const w = s.rollout?.weights ?? [];
    const inTest = w.filter((x) => variations.includes(x.variation) && x.weight > 0);
    if (inTest.length >= 2) return Object.fromEntries(inTest.map((x) => [x.variation, x.weight / ROLLOUT_SCALE]));
  }
  return Object.fromEntries(variations.map((v) => [v, 1]));
}

export async function experimentResults(ctx: Ctx, row: ExperimentRow): Promise<ExperimentResults> {
  await flushUsage(ctx);
  const [flag] = await ctx.db.select().from(featureFlags).where(eq(featureFlags.id, row.flagId));
  if (!flag) throw notFound('Flag');
  const unitRows = rows<{ variant: string; units: number; mixed: number }>(
    await ctx.db.execute(sql`select variant, count(*) filter (where not mixed)::int as units, count(*) filter (where mixed)::int as mixed from flag_exposure_units where experiment_id = ${row.id} group by 1`),
  );
  const observed: Record<string, number> = Object.fromEntries(row.variations.map((v) => [v, 0]));
  let mixedUnits = 0;
  for (const r of unitRows) {
    if (r.variant in observed) observed[r.variant] = r.units;
    mixedUnits += r.mixed;
  }
  const units = Object.values(observed).reduce((a, b) => a + b, 0);
  const cfg = configOf(flag, await envConfigRow(ctx.db, flag.id, row.envKey));
  const serves = [cfg.fallthrough, ...cfg.rules.map((r) => getServe(cfg, r.id)!)];
  const weights = configuredWeights(serves, row.variations);
  const srmRaw = units >= 20 ? sampleRatioTest(observed, weights) : null;
  const srm = srmRaw ? { pValue: srmRaw.pValue, expected: srmRaw.expected, observed, mismatch: srmRaw.pValue < 0.001 } : null;

  const daily = rows<{ day: string; variant: string; n: number }>(
    await ctx.db.execute(sql`select to_char(date_trunc('day', first_seen at time zone 'UTC'), 'YYYY-MM-DD') as day, variant, count(*)::int as n from flag_exposure_units where experiment_id = ${row.id} and not mixed group by 1, 2 order by 1`),
  );
  const byDay = new Map<string, Record<string, number>>();
  for (const d of daily) {
    let m = byDay.get(d.day);
    if (!m) byDay.set(d.day, (m = {}));
    m[d.variant] = d.n;
  }

  const start = row.startedAt ?? row.createdAt;
  const end = row.stoppedAt ?? new Date();
  const alpha = 1 - row.confidence;
  const metrics: ExperimentMetricResult[] = [];
  for (const m of row.metrics) {
    let list: MetricRow[] = [];
    try {
      list = rows<MetricRow>(await ctx.db.execute(metricSql(row, m, start, end)));
    } catch (err) {
      ctx.log.warn(`experiment metric ${m.name} failed: ${(err as Error).message}`);
    }
    const by = new Map(list.map((r) => [r.variant, r]));
    const stat = (v: string) => {
      const r = by.get(v);
      if (m.kind === 'conversion') {
        const n = r?.units ?? 0;
        const c = r?.converted ?? 0;
        const p = n ? c / n : 0;
        return { units: n, conversions: c, mean: p, variance: p * (1 - p) };
      }
      const n = r?.n_values ?? 0;
      const mean = r?.mean ?? 0;
      return { units: n, conversions: mean * n, mean, variance: r?.variance ?? 0 };
    };
    const control = stat(row.controlVariation);
    const variants: ExperimentVariantResult[] = row.variations.map((v) => {
      const s = stat(v);
      const base = { variant: v, units: s.units, conversions: s.conversions, mean: s.mean, stddev: Math.sqrt(Math.max(0, s.variance)) };
      if (v === row.controlVariation) return { ...base, lift: null, ci: null, pValue: null, significant: false, verdict: 'control' as const };
      const test =
        m.kind === 'conversion'
          ? twoProportionTest({ conversions: control.conversions, units: control.units }, { conversions: s.conversions, units: s.units }, row.confidence)
          : welchTest({ n: control.units, mean: control.mean, variance: control.variance }, { n: s.units, mean: s.mean, variance: s.variance }, row.confidence);
      if (!test) return { ...base, lift: null, ci: null, pValue: null, significant: false, verdict: 'inconclusive' as const };
      const significant = test.pValue < alpha;
      const good = test.diff > 0 === m.higherIsBetter;
      return {
        ...base,
        lift: control.mean !== 0 ? test.diff / Math.abs(control.mean) : null,
        ci: test.ci,
        pValue: test.pValue,
        significant,
        verdict: !significant || test.diff === 0 ? ('inconclusive' as const) : good ? ('better' as const) : ('worse' as const),
      };
    });
    metrics.push({ metricId: m.id, name: m.name, kind: m.kind, test: m.kind === 'conversion' ? 'two-proportion z-test' : "Welch's t-test", variants });
  }
  return {
    computedAt: new Date().toISOString(),
    units,
    mixedUnits,
    srm,
    metrics,
    daily: [...byDay].map(([day, u]) => ({ day, units: u })),
  };
}
