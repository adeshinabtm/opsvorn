// Experiments: compare the conversion of people exposed to each variant of a feature flag or A/B
// test. A person's variant is the value on their first exposure event in the range; they convert if
// they do the goal event within the conversion window after that exposure. Each variant is tested
// against control with a two-sided two-proportion z-test and a 95% confidence interval.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import { commonWhere, matcherSql, propExpr, rangeOf } from './filters';
import { andAll, byText, num, query, tsParam } from './sqlutil';
import type { ExperimentQuery, ExperimentResult, ExperimentVariant } from './types';
import { normalCdf, twoProportionZ } from './why';

const DEFAULT_WINDOW_MINUTES = 7 * 1440;
const MAX_VARIANTS = 20;

/** Per-variant statistics against control (pure; exported for tests). */
export function compareVariants(counts: Array<{ variant: string; exposed: number; converted: number }>, control?: string | null): ExperimentResult {
  const sorted = [...counts].sort((a, b) => b.exposed - a.exposed || byText(a.variant, b.variant));
  const ctrl = sorted.find((c) => c.variant === control) ?? sorted[0] ?? null;
  const cRate = ctrl && ctrl.exposed ? ctrl.converted / ctrl.exposed : 0;
  const variants: ExperimentVariant[] = sorted.map((v) => {
    const rate = v.exposed ? v.converted / v.exposed : 0;
    if (!ctrl || v === ctrl) return { ...v, rate, lift: null, ci: null, pValue: null, significant: false };
    const z = twoProportionZ(v.converted, v.exposed, ctrl.converted, ctrl.exposed);
    const pValue = v.exposed && ctrl.exposed ? Math.min(1, 2 * (1 - normalCdf(Math.abs(z)))) : null;
    const se = v.exposed && ctrl.exposed ? Math.sqrt((rate * (1 - rate)) / v.exposed + (cRate * (1 - cRate)) / ctrl.exposed) : 0;
    const diff = (rate - cRate) * 100;
    return {
      ...v,
      rate,
      lift: cRate > 0 ? (rate - cRate) / cRate : null,
      ci: v.exposed && ctrl.exposed ? [diff - 196 * se, diff + 196 * se] : null,
      pValue,
      significant: pValue !== null && pValue < 0.05,
    };
  });
  const better = variants.filter((v) => v.significant && v.rate > cRate).sort((a, b) => b.rate - a.rate);
  const others = variants.filter((v) => v.variant !== ctrl?.variant);
  const controlWins = others.length > 0 && others.every((v) => v.significant && v.rate < cRate);
  return {
    control: ctrl?.variant ?? null,
    variants,
    winner: better[0]?.variant ?? (controlWins ? (ctrl?.variant ?? null) : null),
    tookMs: 0,
  };
}

export async function runExperiment(ctx: Pick<Ctx, 'db'>, q: ExperimentQuery, now = Date.now()): Promise<ExperimentResult> {
  const started = Date.now();
  if (!q.exposure?.event || !q.goal?.event) throw badRequest('Pick an exposure event and a goal event');
  if (!q.variantProperty?.trim()) throw badRequest('Pick the property that holds the variant');
  const { from, to } = rangeOf(q, now);
  const windowMinutes = Math.min(Math.max(Math.trunc(q.windowMinutes ?? DEFAULT_WINDOW_MINUTES), 1), 90 * 1440);
  const variant = propExpr('e', q.variantProperty.trim());
  const where = andAll([...(await commonWhere(ctx, 'e', q, from, to)), matcherSql('e', q.exposure), sql`${variant} is not null`]);
  const res = await query<{ variant: string; exposed: unknown; converted: unknown }>(
    ctx,
    sql`with x as (
          select e.person_id, (array_agg(${variant} order by e.ts, e.id))[1] as variant, min(e.ts) as t0
          from analytics_events e where ${where} group by e.person_id
        )
        select x.variant, count(*) as exposed,
          count(*) filter (where exists (
            select 1 from analytics_events g where g.person_id = x.person_id and ${matcherSql('g', q.goal)}
              and g.ts >= x.t0 and g.ts < x.t0 + (${windowMinutes})::int * interval '1 minute' and g.ts < ${tsParam(now + 60_000)}
          )) as converted
        from x group by 1 order by 2 desc, 1 limit ${MAX_VARIANTS}`,
  );
  const result = compareVariants(
    res.map((r) => ({ variant: String(r.variant), exposed: num(r.exposed), converted: num(r.converted) })),
    q.control,
  );
  return { ...result, tookMs: Date.now() - started };
}
