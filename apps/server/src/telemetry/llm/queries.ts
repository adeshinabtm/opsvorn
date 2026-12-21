// Read side of LLM Observability: overview, search, facets, interaction trees, sessions,
// prompt templates and models.
import { sql, type SQL } from 'drizzle-orm';
import { llmSpanContent, llmSpans, llmTraces, spans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import {
  LLM_TRACE_INLINE_CONTENT,
  LLM_TRACE_MAX_SPANS,
  type LlmAppStat,
  type LlmFacetsResponse,
  type LlmFacetValue,
  type LlmFlag,
  type LlmModelRow,
  type LlmModelsResponse,
  type LlmModelStat,
  type LlmOverview,
  type LlmRangeRequest,
  type LlmSearchRequest,
  type LlmSearchResponse,
  type LlmSeries,
  type LlmSessionDetail,
  type LlmSessionRow,
  type LlmSessionTurn,
  type LlmSetupInfo,
  type LlmSpanContent,
  type LlmSpanDetail,
  type LlmSpanLookup,
  type LlmSpanRow,
  type LlmTemplateStat,
  type LlmTotals,
  type LlmTraceDetail,
  type LlmTraceRow,
  type LlmTreeSpan,
  type Point,
} from '../../shared/llm';
import { pickStep } from '../../shared/query';
import { turnText } from './content';
import { evaluationsFor, evaluationSummaries } from './evaluations';
import { getPriceBook } from './pricing';
import { scopeOf, spanFilterSql, spanWhere, traceWhere, type LlmWhere } from './search';
import { num, numOrNull, rows, textArray } from './sql';

const S = llmSpans;
const T = llmTraces;
const MINUTE = 60_000;

type Row = Record<string, unknown>;

/** Bucket size for a range: whole minutes (the metrics loop works per minute), ~120 buckets. */
export function llmStep(from: number, to: number): number {
  return Math.max(MINUTE, pickStep(Math.max(MINUTE, to - from), 120));
}

const epochMs = (col: SQL) => sql`(extract(epoch from ${col}) * 1000)::float8`;
const bucket = (col: SQL, step: number) => sql`(floor(extract(epoch from ${col})::float8 * 1000 / ${step}::float8) * ${step}::float8)`;

function bucketsOf(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let b = Math.floor(from / step) * step; b < to && out.length < 2000; b += step) out.push(b);
  return out;
}

function fill(buckets: number[], values: Map<number, number | null>, zero: boolean): Point[] {
  return buckets.map((b) => [b, values.has(b) ? values.get(b)! : zero ? 0 : null]);
}

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const splitList = (v: unknown): string[] => (typeof v === 'string' && v ? [...new Set(v.split('\u001f').filter(Boolean))].sort() : []);

// ------------------------------------------------------------------------------------------ rows

const SPAN_COLUMN_LIST = `trace_id, span_id, parent_span_id, service, ml_app, env, kind, operation, name, provider, request_model,
  response_model, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens, cost_usd,
  cost_source, duration_ms, ttft_ms, (extract(epoch from start_time) * 1000)::float8 as start_ms, status, error_type, error_message,
  finish_reason, session_id, user_id, tool_name, template_id, template_name, template_version, input_preview, output_preview, flags, convention`;
const SPAN_COLUMNS = sql.raw(SPAN_COLUMN_LIST);
const DETAIL_COLUMNS = sql.raw(`${SPAN_COLUMN_LIST}, checks, params, price_id`);

export function toSpanRow(r: Row): LlmSpanRow {
  return {
    traceId: String(r.trace_id),
    spanId: String(r.span_id),
    parentSpanId: str(r.parent_span_id),
    service: String(r.service),
    mlApp: String(r.ml_app),
    env: str(r.env),
    kind: r.kind as LlmSpanRow['kind'],
    operation: str(r.operation),
    name: String(r.name),
    provider: str(r.provider),
    requestModel: str(r.request_model),
    responseModel: str(r.response_model),
    model: str(r.model),
    inputTokens: numOrNull(r.input_tokens),
    outputTokens: numOrNull(r.output_tokens),
    cacheReadTokens: numOrNull(r.cache_read_tokens),
    cacheWriteTokens: numOrNull(r.cache_write_tokens),
    reasoningTokens: numOrNull(r.reasoning_tokens),
    totalTokens: numOrNull(r.total_tokens),
    costUsd: numOrNull(r.cost_usd),
    costSource: (r.cost_source as LlmSpanRow['costSource']) ?? null,
    durationMs: num(r.duration_ms),
    ttftMs: numOrNull(r.ttft_ms),
    start: num(r.start_ms),
    status: r.status === 'error' ? 'error' : 'ok',
    errorType: str(r.error_type),
    errorMessage: str(r.error_message),
    finishReason: str(r.finish_reason),
    sessionId: str(r.session_id),
    userId: str(r.user_id),
    toolName: str(r.tool_name),
    templateId: str(r.template_id),
    templateName: str(r.template_name),
    templateVersion: str(r.template_version),
    inputPreview: str(r.input_preview),
    outputPreview: str(r.output_preview),
    flags: list(r.flags) as LlmFlag[],
    convention: r.convention as LlmSpanRow['convention'],
  };
}

function toSpanDetail(r: Row): LlmSpanDetail {
  return {
    ...toSpanRow(r),
    checks: (r.checks as LlmSpanDetail['checks']) ?? {},
    params: (r.params as Record<string, unknown>) ?? {},
    priceId: str(r.price_id),
  };
}

const TRACE_COLUMNS = sql.raw(`trace_id, root_span_id, ml_app, service, env, name, kind, status,
  (extract(epoch from start_time) * 1000)::float8 as start_ms, (extract(epoch from end_time) * 1000)::float8 as end_ms, duration_ms,
  span_count, llm_calls, error_count, input_tokens, output_tokens, total_tokens, cost_usd, unpriced_calls, models, flags, session_id,
  user_id, input_preview, output_preview`);

export function toTraceRow(r: Row): LlmTraceRow {
  return {
    traceId: String(r.trace_id),
    rootSpanId: String(r.root_span_id),
    mlApp: String(r.ml_app),
    service: String(r.service),
    env: str(r.env),
    name: String(r.name),
    kind: r.kind as LlmTraceRow['kind'],
    status: r.status === 'error' ? 'error' : 'ok',
    start: num(r.start_ms),
    end: num(r.end_ms),
    durationMs: num(r.duration_ms),
    spanCount: num(r.span_count),
    llmCalls: num(r.llm_calls),
    errorCount: num(r.error_count),
    inputTokens: num(r.input_tokens),
    outputTokens: num(r.output_tokens),
    totalTokens: num(r.total_tokens),
    costUsd: num(r.cost_usd),
    unpricedCalls: num(r.unpriced_calls),
    models: list(r.models),
    flags: list(r.flags) as LlmFlag[],
    sessionId: str(r.session_id),
    userId: str(r.user_id),
    inputPreview: str(r.input_preview),
    outputPreview: str(r.output_preview),
  };
}

function toContent(r: Row): LlmSpanContent {
  return {
    input: (r.input as LlmSpanContent['input']) ?? null,
    output: (r.output as LlmSpanContent['output']) ?? null,
    extra: (r.extra as LlmSpanContent['extra']) ?? {},
    truncated: Boolean(r.truncated),
  };
}

// ------------------------------------------------------------------------------------------ overview

const CALL_STATS = sql.raw(`count(*) as calls, count(*) filter (where status = 'error') as errors,
  coalesce(sum(input_tokens), 0) as input_tokens, coalesce(sum(output_tokens), 0) as output_tokens,
  coalesce(sum(cache_read_tokens), 0) as cache_read_tokens, coalesce(sum(total_tokens), 0) as total_tokens,
  coalesce(sum(cost_usd), 0) as cost_usd,
  count(*) filter (where cost_usd is null and coalesce(input_tokens, 0) + coalesce(output_tokens, 0) > 0) as unpriced,
  percentile_cont(0.5) within group (order by duration_ms) as p50, percentile_cont(0.95) within group (order by duration_ms) as p95,
  percentile_cont(0.5) within group (order by ttft_ms) as ttft_p50`);

async function totals(ctx: Ctx, w: LlmWhere): Promise<LlmTotals> {
  const [[c], [t]] = await Promise.all([
    rows(ctx.db, sql`select ${CALL_STATS} from ${S} where ${spanWhere(w, { calls: true })}`),
    rows(
      ctx.db,
      sql`select count(*) as interactions, count(*) filter (where cardinality(flags) > 0) as flagged,
        count(distinct session_id) as sessions, count(distinct user_id) as users from ${T} where ${traceWhere(w)}`,
    ),
  ]);
  const calls = num(c?.calls);
  const errors = num(c?.errors);
  return {
    interactions: num(t?.interactions),
    calls,
    errors,
    errorRate: calls ? (errors / calls) * 100 : 0,
    inputTokens: num(c?.input_tokens),
    outputTokens: num(c?.output_tokens),
    cacheReadTokens: num(c?.cache_read_tokens),
    totalTokens: num(c?.total_tokens),
    costUsd: num(c?.cost_usd),
    unpricedCalls: num(c?.unpriced),
    p50Ms: numOrNull(c?.p50),
    p95Ms: numOrNull(c?.p95),
    ttftP50Ms: numOrNull(c?.ttft_p50),
    sessions: num(t?.sessions),
    users: num(t?.users),
    flaggedInteractions: num(t?.flagged),
  };
}

const TOP_SERIES = 6;

/** Top keys by a total, then "other" for the rest. */
function breakdown(found: Row[], key: string, value: string, buckets: number[], top: number): Array<{ key: string; points: Point[] }> {
  const totalsByKey = new Map<string, number>();
  for (const r of found) totalsByKey.set(String(r[key]), (totalsByKey.get(String(r[key])) ?? 0) + num(r[value]));
  const ranked = [...totalsByKey.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const keep = new Set(ranked.slice(0, top).map(([k]) => k));
  const series = new Map<string, Map<number, number>>();
  for (const r of found) {
    const k = keep.has(String(r[key])) ? String(r[key]) : 'other';
    if (!keep.has(String(r[key])) && num(r[value]) === 0) continue;
    const m = series.get(k) ?? new Map<number, number>();
    const b = num(r.b);
    m.set(b, (m.get(b) ?? 0) + num(r[value]));
    series.set(k, m);
  }
  const order = [...ranked.slice(0, top).map(([k]) => k), ...(series.has('other') ? ['other'] : [])];
  return order.map((k) => ({ key: k, points: fill(buckets, series.get(k) ?? new Map(), true) }));
}

async function series(ctx: Ctx, w: LlmWhere, step: number): Promise<LlmSeries> {
  const where = spanWhere(w, { calls: true });
  const [main, byModel, byApp] = await Promise.all([
    rows(
      ctx.db,
      sql`select ${bucket(sql`${S.startTime}`, step)} as b, count(*) as calls, count(*) filter (where status = 'error') as errors,
        coalesce(sum(input_tokens), 0) as input_tokens, coalesce(sum(output_tokens), 0) as output_tokens, coalesce(sum(cost_usd), 0) as cost_usd,
        percentile_cont(0.5) within group (order by duration_ms) as p50, percentile_cont(0.95) within group (order by duration_ms) as p95
        from ${S} where ${where} group by 1 order by 1`,
    ),
    rows(
      ctx.db,
      sql`select ${bucket(sql`${S.startTime}`, step)} as b, coalesce(model, 'unknown') as model, count(*) as calls, coalesce(sum(cost_usd), 0) as cost_usd
        from ${S} where ${where} group by 1, 2`,
    ),
    rows(ctx.db, sql`select ${bucket(sql`${S.startTime}`, step)} as b, ml_app, coalesce(sum(cost_usd), 0) as cost_usd from ${S} where ${where} group by 1, 2`),
  ]);
  const buckets = bucketsOf(w.from, w.to, step);
  const col = (name: string) => new Map(main.map((r) => [num(r.b), r[name] === null ? null : num(r[name])]));
  return {
    step,
    calls: fill(buckets, col('calls'), true),
    errors: fill(buckets, col('errors'), true),
    inputTokens: fill(buckets, col('input_tokens'), true),
    outputTokens: fill(buckets, col('output_tokens'), true),
    costUsd: fill(buckets, col('cost_usd'), true),
    p50Ms: fill(buckets, col('p50'), false),
    p95Ms: fill(buckets, col('p95'), false),
    costByModel: breakdown(byModel, 'model', 'cost_usd', buckets, TOP_SERIES).map((s) => ({ model: s.key, points: s.points })),
    callsByModel: breakdown(byModel, 'model', 'calls', buckets, TOP_SERIES).map((s) => ({ model: s.key, points: s.points })),
    costByApp: breakdown(byApp, 'ml_app', 'cost_usd', buckets, TOP_SERIES).map((s) => ({ mlApp: s.key, points: s.points })),
  };
}

function toModelStat(r: Row): LlmModelStat {
  return {
    provider: str(r.provider),
    model: String(r.model),
    calls: num(r.calls),
    errors: num(r.errors),
    inputTokens: num(r.input_tokens),
    outputTokens: num(r.output_tokens),
    cacheReadTokens: num(r.cache_read_tokens),
    costUsd: num(r.cost_usd),
    unpricedCalls: num(r.unpriced),
    p50Ms: numOrNull(r.p50),
    p95Ms: numOrNull(r.p95),
    ttftP50Ms: numOrNull(r.ttft_p50),
  };
}

async function modelStats(ctx: Ctx, w: LlmWhere, limit: number): Promise<LlmModelStat[]> {
  const found = await rows(
    ctx.db,
    sql`select provider, coalesce(model, 'unknown') as model, ${CALL_STATS} from ${S} where ${spanWhere(w, { calls: true })}
      group by 1, 2 order by cost_usd desc, calls desc, 2 limit ${limit}`,
  );
  return found.map(toModelStat);
}

async function appStats(ctx: Ctx, w: LlmWhere, limit: number): Promise<LlmAppStat[]> {
  const found = await rows(
    ctx.db,
    sql`select ml_app, count(*) as interactions, coalesce(sum(llm_calls), 0) as calls, count(*) filter (where status = 'error') as errors,
      coalesce(sum(cost_usd), 0) as cost_usd, coalesce(sum(total_tokens), 0) as total_tokens,
      percentile_cont(0.95) within group (order by duration_ms) as p95
      from ${T} where ${traceWhere(w)} group by 1 order by cost_usd desc, interactions desc, 1 limit ${limit}`,
  );
  return found.map((r) => ({
    mlApp: String(r.ml_app),
    interactions: num(r.interactions),
    calls: num(r.calls),
    errors: num(r.errors),
    costUsd: num(r.cost_usd),
    totalTokens: num(r.total_tokens),
    p95Ms: numOrNull(r.p95),
  }));
}

/** Prompt templates (by fingerprint) with cost per bucket. */
export async function templateStats(ctx: Ctx, w: LlmWhere, step: number, limit: number): Promise<LlmTemplateStat[]> {
  const where = sql`${spanWhere(w, { calls: true })} and ${S.templateId} is not null`;
  const found = await rows(
    ctx.db,
    sql`select template_id, max(template_name) as name, max(template_version) as version, mode() within group (order by ml_app) as ml_app,
      count(*) as calls, count(*) filter (where status = 'error') as errors, avg(input_tokens)::float8 as avg_in, avg(output_tokens)::float8 as avg_out,
      coalesce(sum(cost_usd), 0) as cost_usd, avg(cost_usd) as avg_cost, percentile_cont(0.95) within group (order by duration_ms) as p95,
      string_agg(distinct model, chr(31)) as models, min(${epochMs(sql`${S.startTime}`)}) as first_ms, max(${epochMs(sql`${S.startTime}`)}) as last_ms
      from ${S} where ${where} group by 1 order by cost_usd desc, calls desc, 1 limit ${limit}`,
  );
  if (!found.length) return [];
  const ids = found.map((r) => String(r.template_id));
  const costRows = await rows(
    ctx.db,
    sql`select template_id, ${bucket(sql`${S.startTime}`, step)} as b, coalesce(sum(cost_usd), 0) as cost_usd from ${S}
      where ${where} and ${S.templateId} = any(${textArray(ids)}::text[]) group by 1, 2`,
  );
  const buckets = bucketsOf(w.from, w.to, step);
  const byId = new Map<string, Map<number, number>>();
  for (const r of costRows) {
    const m = byId.get(String(r.template_id)) ?? new Map<number, number>();
    m.set(num(r.b), num(r.cost_usd));
    byId.set(String(r.template_id), m);
  }
  return found.map((r) => ({
    templateId: String(r.template_id),
    name: String(r.name ?? r.template_id),
    version: str(r.version),
    mlApp: String(r.ml_app ?? ''),
    calls: num(r.calls),
    errors: num(r.errors),
    avgInputTokens: numOrNull(r.avg_in),
    avgOutputTokens: numOrNull(r.avg_out),
    costUsd: num(r.cost_usd),
    avgCostUsd: numOrNull(r.avg_cost),
    p95Ms: numOrNull(r.p95),
    models: splitList(r.models),
    first: num(r.first_ms),
    last: num(r.last_ms),
    costSeries: fill(buckets, byId.get(String(r.template_id)) ?? new Map(), true),
  }));
}

export async function llmOverview(ctx: Ctx, req: LlmRangeRequest): Promise<LlmOverview> {
  const w: LlmWhere = { from: req.from, to: req.to, query: req.query, filters: req.filters };
  const range = req.to - req.from;
  const step = llmStep(req.from, req.to);
  const spanCond = req.query?.trim() || Object.values(req.filters ?? {}).some((v) => v?.length) ? spanFilterSql(w) : undefined;
  const [current, previous, s, topModels, topApps, topTemplates, flagRows, flagged, evaluations] = await Promise.all([
    totals(ctx, w),
    totals(ctx, { ...w, from: req.from - range, to: req.from }),
    series(ctx, w, step),
    modelStats(ctx, w, 10),
    appStats(ctx, w, 10),
    templateStats(ctx, w, step, 8),
    rows(ctx.db, sql`select f as flag, count(*) as n from ${S}, unnest(${S.flags}) as f where ${spanWhere(w)} group by 1 order by 2 desc, 1`),
    rows(ctx.db, sql`select ${SPAN_COLUMNS} from ${S} where ${spanWhere(w)} and cardinality(${S.flags}) > 0 order by ${S.startTime} desc limit 20`),
    evaluationSummaries(ctx, req.from, req.to, spanCond),
  ]);
  return {
    totals: current,
    previous,
    series: s,
    topModels,
    topApps,
    topTemplates,
    flags: flagRows.map((r) => ({ flag: String(r.flag) as LlmFlag, count: num(r.n) })),
    flagged: flagged.map(toSpanRow),
    evaluations,
  };
}

// ------------------------------------------------------------------------------------------ search

const SPAN_SORTS: Record<string, string> = {
  start: 'start_time',
  duration: 'duration_ms',
  cost: 'cost_usd',
  tokens: 'total_tokens',
  input_tokens: 'input_tokens',
  output_tokens: 'output_tokens',
  ttft: 'ttft_ms',
};
const TRACE_SORTS: Record<string, string> = {
  start: 'start_time',
  duration: 'duration_ms',
  cost: 'cost_usd',
  tokens: 'total_tokens',
  calls: 'llm_calls',
  errors: 'error_count',
  spans: 'span_count',
};

function orderBy(sorts: Record<string, string>, sort: LlmSearchRequest['sort'], tie: string): SQL {
  const col = sorts[sort?.field ?? 'start'] ?? 'start_time';
  const dir = sort?.dir === 'asc' ? 'asc' : 'desc';
  return sql.raw(`${col} ${dir} nulls last, ${tie}`);
}

export async function searchLlm(ctx: Ctx, req: LlmSearchRequest): Promise<LlmSearchResponse> {
  const scope = scopeOf(req.scope);
  const w: LlmWhere = { from: req.from, to: req.to, query: req.query, filters: req.filters };
  const limit = Math.min(200, Math.max(1, Math.floor(req.limit ?? 50)));
  const offset = Math.min(10_000, Math.max(0, Math.floor(req.offset ?? 0)));
  if (scope === 'interactions') {
    const where = traceWhere(w);
    const [found, [agg]] = await Promise.all([
      rows(
        ctx.db,
        sql`select ${TRACE_COLUMNS} from ${T} where ${where} order by ${orderBy(TRACE_SORTS, req.sort, 'trace_id desc')} limit ${limit} offset ${offset}`,
      ),
      rows(
        ctx.db,
        sql`select count(*) as n, coalesce(sum(cost_usd), 0) as cost_usd, coalesce(sum(total_tokens), 0) as total_tokens,
          count(*) filter (where error_count > 0) as errors, percentile_cont(0.95) within group (order by duration_ms) as p95
          from ${T} where ${where}`,
      ),
    ]);
    return {
      scope,
      rows: found.map(toTraceRow),
      total: num(agg?.n),
      summary: { costUsd: num(agg?.cost_usd), totalTokens: num(agg?.total_tokens), errors: num(agg?.errors), p95DurationMs: numOrNull(agg?.p95) },
    };
  }
  const where = spanWhere(w, { calls: scope === 'calls' });
  const [found, [agg]] = await Promise.all([
    rows(
      ctx.db,
      sql`select ${SPAN_COLUMNS} from ${S} where ${where} order by ${orderBy(SPAN_SORTS, req.sort, 'trace_id desc, span_id desc')} limit ${limit} offset ${offset}`,
    ),
    rows(
      ctx.db,
      sql`select count(*) as n, coalesce(sum(cost_usd), 0) as cost_usd, coalesce(sum(total_tokens), 0) as total_tokens,
        count(*) filter (where status = 'error') as errors, percentile_cont(0.95) within group (order by duration_ms) as p95
        from ${S} where ${where}`,
    ),
  ]);
  return {
    scope,
    rows: found.map(toSpanRow),
    total: num(agg?.n),
    summary: { costUsd: num(agg?.cost_usd), totalTokens: num(agg?.total_tokens), errors: num(agg?.errors), p95DurationMs: numOrNull(agg?.p95) },
  };
}

/** Facets are computed over at most this many of the latest matches. */
export const FACET_SAMPLE = 50_000;
const FACET_VALUES = 25;

const SPAN_FACETS: Record<string, string> = {
  ml_app: 'ml_app',
  service: 'service',
  env: 'env',
  kind: 'kind',
  provider: 'provider',
  model: 'model',
  status: 'status',
  template: 'template_name',
  tool: 'tool_name',
  finish_reason: 'finish_reason',
  error_type: 'error_type',
  convention: 'convention',
};
const TRACE_FACETS: Record<string, string> = { ml_app: 'ml_app', service: 'service', env: 'env', status: 'status', kind: 'kind' };

export async function llmFacets(ctx: Ctx, req: LlmSearchRequest): Promise<LlmFacetsResponse> {
  const scope = scopeOf(req.scope);
  const w: LlmWhere = { from: req.from, to: req.to, query: req.query, filters: req.filters };
  const traces = scope === 'interactions';
  const facets = traces ? TRACE_FACETS : SPAN_FACETS;
  const arrays = traces ? { flags: 'flags', model: 'models' } : { flags: 'flags' };
  const cols = [...new Set([...Object.values(facets), ...Object.values(arrays)])].join(', ');
  const source = traces
    ? sql`select ${sql.raw(cols)} from ${T} where ${traceWhere(w)} order by start_time desc limit ${FACET_SAMPLE}`
    : sql`select ${sql.raw(cols)} from ${S} where ${spanWhere(w, { calls: scope === 'calls' })} order by start_time desc limit ${FACET_SAMPLE}`;
  const parts = [
    ...Object.entries(facets).map(([key, col]) => `select '${key}' as f, ${col}::text as v, count(*) as n from m where ${col} is not null group by 2`),
    ...Object.entries(arrays).map(([key, col]) => `select '${key}' as f, x as v, count(*) as n from m, unnest(m.${col}) as x group by 2`),
  ];
  const found = await rows(ctx.db, sql`with m as (${source}) ${sql.raw(parts.join(' union all '))}`);
  const out: Record<string, LlmFacetValue[]> = {};
  for (const key of [...Object.keys(facets), ...Object.keys(arrays)]) out[key] = [];
  for (const r of found) out[String(r.f)]!.push({ value: String(r.v), count: num(r.n) });
  for (const key of Object.keys(out)) out[key] = out[key]!.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).slice(0, FACET_VALUES);
  return { facets: out };
}

// ------------------------------------------------------------------------------------------ traces and spans

export async function getLlmSpan(ctx: Ctx, traceId: string, spanId: string): Promise<LlmSpanLookup | null> {
  const [r] = await rows(ctx.db, sql`select ${DETAIL_COLUMNS} from ${S} where ${S.traceId} = ${traceId} and ${S.spanId} = ${spanId}`);
  if (!r) return null;
  const [c] = await rows(
    ctx.db,
    sql`select input, output, extra, truncated from ${llmSpanContent} where ${llmSpanContent.traceId} = ${traceId} and ${llmSpanContent.spanId} = ${spanId}`,
  );
  return { span: toSpanDetail(r), content: c ? toContent(c) : null, evaluations: await evaluationsFor(ctx, [traceId], spanId) };
}

/** LLM spans of a trace as a tree; parents are resolved through APM spans that are not LLM spans. */
export async function getLlmTrace(ctx: Ctx, traceId: string): Promise<LlmTraceDetail | null> {
  const [t] = await rows(ctx.db, sql`select ${TRACE_COLUMNS} from ${T} where ${T.traceId} = ${traceId}`);
  if (!t) return null;
  const [found, [apm]] = await Promise.all([
    rows(ctx.db, sql`select ${DETAIL_COLUMNS} from ${S} where ${S.traceId} = ${traceId} order by ${S.startTime}, ${S.spanId} limit ${LLM_TRACE_MAX_SPANS}`),
    rows(ctx.db, sql`select count(*) as n from ${spans} where ${spans.traceId} = ${traceId}`),
  ]);
  const details = found.map(toSpanDetail);
  const ids = new Set(details.map((d) => d.spanId));
  const apmParents = new Map<string, string | null>();
  if (details.some((d) => d.parentSpanId && !ids.has(d.parentSpanId)) && num(apm?.n) > 0) {
    const links = await rows<{ span_id: string; parent_span_id: string | null }>(
      ctx.db,
      sql`select ${spans.spanId} as span_id, ${spans.parentSpanId} as parent_span_id from ${spans} where ${spans.traceId} = ${traceId} limit 20000`,
    );
    for (const l of links) apmParents.set(l.span_id, l.parent_span_id);
  }
  const llmParent = (d: LlmSpanDetail): string | null => {
    let p = d.parentSpanId;
    const seen = new Set<string>();
    while (p && !ids.has(p) && !seen.has(p)) {
      seen.add(p);
      p = apmParents.get(p) ?? null;
    }
    return p && ids.has(p) && p !== d.spanId ? p : null;
  };
  const children = new Map<string | null, LlmSpanDetail[]>();
  const parentOf = new Map<string, string | null>();
  for (const d of details) {
    const p = llmParent(d);
    parentOf.set(d.spanId, p);
    const list = children.get(p) ?? [];
    list.push(d);
    children.set(p, list);
  }
  const ordered: LlmTreeSpan[] = [];
  const visited = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const d of children.get(parent) ?? []) {
      if (visited.has(d.spanId)) continue;
      visited.add(d.spanId);
      ordered.push({ ...d, depth, llmParentId: parent });
      walk(d.spanId, depth + 1);
    }
  };
  walk(null, 0);
  // Spans in a parent cycle (malformed input) are listed at the root.
  for (const d of details) if (!visited.has(d.spanId)) ordered.push({ ...d, depth: 0, llmParentId: null });

  const inline = ordered.slice(0, LLM_TRACE_INLINE_CONTENT).map((d) => d.spanId);
  const [contentRows, evaluations] = await Promise.all([
    inline.length
      ? rows(
          ctx.db,
          sql`select span_id, input, output, extra, truncated from ${llmSpanContent}
            where ${llmSpanContent.traceId} = ${traceId} and ${llmSpanContent.spanId} = any(${textArray(inline)}::text[])`,
        )
      : Promise.resolve([] as Row[]),
    evaluationsFor(ctx, [traceId]),
  ]);
  const content: Record<string, LlmSpanContent> = {};
  for (const c of contentRows) content[String(c.span_id)] = toContent(c);
  return { trace: toTraceRow(t), spans: ordered, content, evaluations, apmSpans: num(apm?.n) };
}

// ------------------------------------------------------------------------------------------ sessions

const SESSION_SORTS: Record<string, string> = {
  end: 'end_ms',
  start: 'start_ms',
  cost: 'cost_usd',
  interactions: 'interactions',
  tokens: 'total_tokens',
  errors: 'errors',
};

function sessionQuery(where: SQL): SQL {
  return sql`select session_id, mode() within group (order by ml_app) as ml_app, max(user_id) as user_id, count(*) as interactions,
    coalesce(sum(llm_calls), 0) as calls, coalesce(sum(error_count), 0) as errors, coalesce(sum(total_tokens), 0) as total_tokens,
    coalesce(sum(cost_usd), 0) as cost_usd, min(${epochMs(sql`${T.startTime}`)}) as start_ms, max(${epochMs(sql`${T.endTime}`)}) as end_ms,
    string_agg(array_to_string(flags, chr(31)), chr(31)) as flags, string_agg(array_to_string(models, chr(31)), chr(31)) as models,
    (array_agg(input_preview order by start_time) filter (where input_preview is not null))[1] as first_input
    from ${T} where ${where} and ${T.sessionId} is not null group by session_id`;
}

function toSessionRow(r: Row): LlmSessionRow {
  return {
    sessionId: String(r.session_id),
    mlApp: String(r.ml_app ?? ''),
    userId: str(r.user_id),
    interactions: num(r.interactions),
    calls: num(r.calls),
    errors: num(r.errors),
    totalTokens: num(r.total_tokens),
    costUsd: num(r.cost_usd),
    start: num(r.start_ms),
    end: num(r.end_ms),
    flags: splitList(r.flags) as LlmFlag[],
    models: splitList(r.models),
    firstInput: str(r.first_input),
  };
}

export async function listSessions(ctx: Ctx, req: LlmSearchRequest): Promise<{ rows: LlmSessionRow[]; total: number }> {
  const w: LlmWhere = { from: req.from, to: req.to, query: req.query, filters: req.filters };
  const where = traceWhere(w);
  const limit = Math.min(200, Math.max(1, Math.floor(req.limit ?? 50)));
  const offset = Math.min(10_000, Math.max(0, Math.floor(req.offset ?? 0)));
  const col = SESSION_SORTS[req.sort?.field ?? 'end'] ?? 'end_ms';
  const dir = req.sort?.dir === 'asc' ? 'asc' : 'desc';
  const [found, [count]] = await Promise.all([
    rows(ctx.db, sql`select * from (${sessionQuery(where)}) s order by ${sql.raw(`${col} ${dir}, session_id`)} limit ${limit} offset ${offset}`),
    rows(ctx.db, sql`select count(distinct session_id) as n from ${T} where ${where} and ${T.sessionId} is not null`),
  ]);
  return { rows: found.map(toSessionRow), total: num(count?.n) };
}

const MAX_TURNS = 500;
/** Turns that get their full text from stored content (the rest show previews). */
const FULL_TEXT_TURNS = 100;

export async function getSession(ctx: Ctx, sessionId: string): Promise<LlmSessionDetail | null> {
  const [summary] = await rows(ctx.db, sessionQuery(sql`${T.sessionId} = ${sessionId}`));
  if (!summary) return null;
  const turnRows = (
    await rows(
      ctx.db,
      sql`select ${TRACE_COLUMNS}, input_span_id, output_span_id from ${T} where ${T.sessionId} = ${sessionId}
        order by ${T.startTime} desc limit ${MAX_TURNS}`,
    )
  ).reverse();
  const recent = turnRows.slice(-FULL_TEXT_TURNS);
  const wanted: Array<[string, string]> = [];
  for (const r of recent) {
    if (r.input_span_id) wanted.push([String(r.trace_id), String(r.input_span_id)]);
    if (r.output_span_id) wanted.push([String(r.trace_id), String(r.output_span_id)]);
  }
  const texts = new Map<string, { kind: string; input: unknown; output: unknown }>();
  if (wanted.length) {
    const found = await rows(
      ctx.db,
      sql`select c.trace_id, c.span_id, s.kind, c.input, c.output from llm_span_content c join llm_spans s on s.trace_id = c.trace_id and s.span_id = c.span_id
        where (c.trace_id, c.span_id) in (select * from unnest(${textArray(wanted.map((x) => x[0]))}::text[], ${textArray(wanted.map((x) => x[1]))}::text[]))`,
    );
    for (const f of found) texts.set(`${f.trace_id}:${f.span_id}`, { kind: String(f.kind), input: f.input, output: f.output });
  }
  const turns: LlmSessionTurn[] = turnRows.map((r) => {
    const row = toTraceRow(r);
    const inSpan = texts.get(`${row.traceId}:${String(r.input_span_id)}`);
    const outSpan = texts.get(`${row.traceId}:${String(r.output_span_id)}`);
    const full = (x: typeof inSpan, side: 'input' | 'output') =>
      x ? turnText(x.kind, { input: (x.input as LlmSpanContent['input']) ?? null, output: (x.output as LlmSpanContent['output']) ?? null }, side) : null;
    return {
      traceId: row.traceId,
      start: row.start,
      durationMs: row.durationMs,
      status: row.status,
      name: row.name,
      user: full(inSpan, 'input') ?? row.inputPreview,
      assistant: full(outSpan, 'output') ?? row.outputPreview,
      flags: row.flags,
      costUsd: row.costUsd,
      totalTokens: row.totalTokens,
      llmCalls: row.llmCalls,
      models: row.models,
    };
  });
  return {
    session: toSessionRow(summary),
    turns,
    evaluations: await evaluationsFor(
      ctx,
      turns.map((t) => t.traceId),
    ),
  };
}

// ------------------------------------------------------------------------------------------ templates and models

export async function listTemplates(ctx: Ctx, req: LlmRangeRequest): Promise<{ step: number; templates: LlmTemplateStat[] }> {
  const step = llmStep(req.from, req.to);
  return { step, templates: await templateStats(ctx, { from: req.from, to: req.to, query: req.query, filters: req.filters }, step, 200) };
}

export async function listModels(ctx: Ctx, req: LlmRangeRequest): Promise<LlmModelsResponse> {
  const w: LlmWhere = { from: req.from, to: req.to, query: req.query, filters: req.filters };
  const step = llmStep(req.from, req.to);
  const [stats, book] = await Promise.all([modelStats(ctx, w, 100), getPriceBook(ctx)]);
  if (!stats.length) return { step, models: [] };
  const per = await rows(
    ctx.db,
    sql`select provider, coalesce(model, 'unknown') as model, ${bucket(sql`${S.startTime}`, step)} as b, count(*) as calls, coalesce(sum(cost_usd), 0) as cost_usd
      from ${S} where ${spanWhere(w, { calls: true })} group by 1, 2, 3`,
  );
  const buckets = bucketsOf(w.from, w.to, step);
  const key = (provider: unknown, model: unknown) => `${String(provider ?? '')}\u0000${String(model)}`;
  const calls = new Map<string, Map<number, number>>();
  const cost = new Map<string, Map<number, number>>();
  for (const r of per) {
    const k = key(r.provider, r.model);
    if (!calls.has(k)) calls.set(k, new Map());
    if (!cost.has(k)) cost.set(k, new Map());
    calls.get(k)!.set(num(r.b), num(r.calls));
    cost.get(k)!.set(num(r.b), num(r.cost_usd));
  }
  const models: LlmModelRow[] = stats.map((m) => {
    const k = key(m.provider, m.model);
    const priced = m.calls - m.unpricedCalls;
    return {
      ...m,
      avgCostUsd: priced > 0 ? m.costUsd / priced : null,
      price: m.model === 'unknown' ? null : book.match(m.model, m.provider),
      callsSeries: fill(buckets, calls.get(k) ?? new Map(), true),
      costSeries: fill(buckets, cost.get(k) ?? new Map(), true),
    };
  });
  return { step, models };
}

export async function llmSetup(ctx: Ctx): Promise<LlmSetupInfo> {
  const [r] = await rows(
    ctx.db,
    sql`select exists (select 1 from ${S}) as any_data, (select count(*) from ${S} where ${S.startTime} >= now() - interval '24 hours') as recent`,
  );
  const base = ctx.config.baseUrl.replace(/\/+$/, '');
  return { hasData: Boolean(r?.any_data), spans24h: num(r?.recent), otlpTracesUrl: `${base}/v1/traces`, baseUrl: base };
}
