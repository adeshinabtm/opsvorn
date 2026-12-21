// Emits llm.* metrics from llm_spans so metric monitors, dashboards and budgets work on LLM data (see
// docs/telemetry/llm.md). A leader loop aggregates the model calls ingested since a watermark per
// minute and tag set; counts are deltas, so each span is counted by exactly one run.
import { sql } from 'drizzle-orm';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { num, numOrNull, rows } from './sql';

const WATERMARK_KEY = 'llm.metrics.watermark';
/** Spans ingested in the last seconds wait for the next run: ingested_at is the transaction start. */
const DEFAULT_LAG_MS = 20_000;
const DEFAULT_MAX_PAST_MS = 24 * 3600_000;
/** Ingest time covered by one aggregation query; a run keeps going until caught up or out of budget. */
const WINDOW_MS = 3600_000;
const RUN_BUDGET_MS = 10_000;
const MAX_MODELS = 200;
const MAX_OBSERVATIONS = 1000;

export const LLM_METRICS = ['llm.requests', 'llm.errors', 'llm.tokens.input', 'llm.tokens.output', 'llm.cost', 'llm.duration'] as const;

export interface EmitLlmMetricsOptions {
  /** Clock for the metric store's timestamp checks (tests, backfills). */
  now?: number;
  /** Spans ingested more recently than this are left for the next run (default 20 s). */
  lagMs?: number;
  /** Spans that started longer ago are not emitted (default 24 hours). */
  maxPastMs?: number;
}

export interface EmitLlmMetricsResult {
  spans: number;
  samples: number;
  rejected: number;
}

interface Group {
  minute: number;
  tags: Record<string, string>;
  model: string | null;
  requests: number;
  errors: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cost: number | null;
  duration: { count: number; sum: number; min: number; max: number; observations: number[] };
}

/** Aggregates newly ingested model calls into llm.* metrics and advances the watermark. */
export async function emitLlmMetrics(ctx: Pick<Ctx, 'db'>, opts: EmitLlmMetricsOptions = {}): Promise<EmitLlmMetricsResult> {
  const lagMs = Math.max(0, opts.lagMs ?? DEFAULT_LAG_MS);
  const maxPastMs = opts.maxPastMs ?? DEFAULT_MAX_PAST_MS;
  const started = Date.now();
  const result: EmitLlmMetricsResult = { spans: 0, samples: 0, rejected: 0 };

  // database clock: ingested_at comes from now() on the database
  const [clock] = await rows(
    ctx.db,
    sql`select (now() - make_interval(secs => ${lagMs / 1000}))::text as upper, (now() - make_interval(secs => ${maxPastMs / 1000}))::text as floor`,
  );
  const upper = String(clock!.upper);
  const saved = await getSetting<unknown>(ctx.db, WATERMARK_KEY, null);
  let watermark: string = typeof saved === 'string' && saved ? saved : String(clock!.floor);

  while (Date.now() - started < RUN_BUDGET_MS) {
    const [win] = await rows<{ hi: string; done: unknown }>(
      ctx.db,
      sql`
      select least(${upper}::timestamptz, ${watermark}::timestamptz + make_interval(secs => ${WINDOW_MS / 1000}))::text as hi,
             ${watermark}::timestamptz >= ${upper}::timestamptz as done`,
    );
    if (win!.done === true || win!.done === 't') break;
    const hi: string = String(win!.hi);
    const groups = await aggregate(ctx, watermark, hi);
    const samples = toSamples(groups);
    if (samples.length) {
      const res = await ingestMetrics(ctx, samples, { maxPastMs, now: opts.now });
      result.samples += res.accepted;
      result.rejected += res.rejected;
    }
    result.spans += groups.reduce((a, g) => a + g.requests, 0);
    watermark = hi;
    await setSetting(ctx.db, WATERMARK_KEY, watermark);
  }
  return result;
}

async function aggregate(ctx: Pick<Ctx, 'db'>, from: string, to: string): Promise<Group[]> {
  const res = await rows(
    ctx.db,
    sql`
    select floor(extract(epoch from start_time) / 60)::float8 * 60000 as minute,
           ml_app, service, env, provider, model, operation,
           count(*)::int as requests,
           count(*) filter (where status = 'error')::int as errors,
           sum(input_tokens)::float8 as input_tokens,
           sum(output_tokens)::float8 as output_tokens,
           sum(cost_usd)::float8 as cost,
           sum(duration_ms)::float8 as dur_sum,
           min(duration_ms)::float8 as dur_min,
           max(duration_ms)::float8 as dur_max,
           (array_agg(duration_ms))[1:${MAX_OBSERVATIONS}] as durations
    from llm_spans
    where ingested_at > ${from}::timestamptz and ingested_at <= ${to}::timestamptz
      and kind in ('llm', 'embedding')
    group by 1, 2, 3, 4, 5, 6, 7`,
  );
  return res.map((r) => {
    const tags: Record<string, string> = { ml_app: String(r.ml_app), service: String(r.service) };
    for (const k of ['env', 'provider', 'model', 'operation'] as const) if (r[k] !== null && r[k] !== undefined && r[k] !== '') tags[k] = String(r[k]);
    const requests = num(r.requests);
    const durations = Array.isArray(r.durations) ? (r.durations as unknown[]).map(Number).filter(Number.isFinite) : [];
    return {
      minute: num(r.minute),
      tags,
      model: r.model === null || r.model === undefined ? null : String(r.model),
      requests,
      errors: num(r.errors),
      inputTokens: numOrNull(r.input_tokens),
      outputTokens: numOrNull(r.output_tokens),
      cost: numOrNull(r.cost),
      duration: { count: requests, sum: num(r.dur_sum), min: num(r.dur_min), max: num(r.dur_max), observations: durations },
    };
  });
}

function toSamples(groups: Group[]): MetricSampleInput[] {
  // bound the model tag: the busiest models keep their name, the rest become "other"
  const perModel = new Map<string, number>();
  for (const g of groups) if (g.model) perModel.set(g.model, (perModel.get(g.model) ?? 0) + g.requests);
  const keep =
    perModel.size > MAX_MODELS
      ? new Set(
          [...perModel]
            .sort((a, b) => b[1] - a[1])
            .slice(0, MAX_MODELS)
            .map(([m]) => m),
        )
      : null;

  const out: MetricSampleInput[] = [];
  for (const g of groups) {
    const tags = keep && g.model && !keep.has(g.model) ? { ...g.tags, model: 'other' } : g.tags;
    const base = { timestamp: g.minute, tags };
    out.push({ ...base, name: 'llm.requests', kind: 'count', value: g.requests, unit: 'request', description: 'LLM and embedding calls' });
    out.push({ ...base, name: 'llm.errors', kind: 'count', value: g.errors, unit: 'error', description: 'LLM and embedding calls that failed' });
    if (g.inputTokens !== null)
      out.push({ ...base, name: 'llm.tokens.input', kind: 'count', value: g.inputTokens, unit: 'token', description: 'Input (prompt) tokens' });
    if (g.outputTokens !== null)
      out.push({ ...base, name: 'llm.tokens.output', kind: 'count', value: g.outputTokens, unit: 'token', description: 'Output (completion) tokens' });
    if (g.cost !== null) out.push({ ...base, name: 'llm.cost', kind: 'count', value: g.cost, unit: 'USD', description: 'Estimated cost in USD' });
    const d = g.duration;
    if (d.count > 0) {
      out.push({
        ...base,
        name: 'llm.duration',
        kind: 'distribution',
        value: d.sum / d.count,
        summary: { count: d.count, sum: d.sum, min: d.min, max: d.max },
        observations: d.observations.length ? d.observations : undefined,
        unit: 'millisecond',
        description: 'LLM and embedding call latency',
      });
    }
  }
  return out;
}
