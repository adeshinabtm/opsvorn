// Search language (shared/search.ts) over LLM spans and interactions. Array columns (flags, models)
// and interaction searches on span-level fields are handled here; other leaves go to the shared
// SQL compiler.
import { sql, type SQL } from 'drizzle-orm';
import { llmSpans, llmTraces } from '../../db/schema';
import { badRequest } from '../../lib/util';
import type { LlmFilters, LlmSearchScope } from '../../shared/llm';
import { globToLike, tryParseSearch, type SearchNode } from '../../shared/search';
import { compileSearchSql, type SqlSearchField, type SqlSearchSchema } from '../search/sql';
import { textArray } from './sql';

const S = llmSpans;
const T = llmTraces;

const txt = (col: SQL, lowercase = false): SqlSearchField => ({ sql: col, type: 'text', lowercase });
const n = (col: SQL): SqlSearchField => ({ sql: col, type: 'number' });
const dur = (col: SQL): SqlSearchField => ({ sql: col, type: 'duration_ms' });

const spanApp = txt(sql`${S.mlApp}`);
const spanSession = txt(sql`${S.sessionId}`);
const spanUser = txt(sql`${S.userId}`);
const spanTemplate = txt(sql`${S.templateName}`);
const spanTool = txt(sql`${S.toolName}`);
const spanDuration = dur(sql`${S.durationMs}`);
const spanTokens = n(sql`${S.totalTokens}`);
const spanCost = n(sql`${S.costUsd}`);

/** Fields of llm_spans (also with an "@" prefix); other names, with or without "@", are looked up in the parameters: temperature:>0.5, metadata.tier:gold. */
export const LLM_SPAN_SEARCH: SqlSearchSchema = {
  fields: {
    ml_app: spanApp,
    app: spanApp,
    service: txt(sql`${S.service}`),
    env: txt(sql`${S.env}`),
    kind: txt(sql`${S.kind}`, true),
    operation: txt(sql`${S.operation}`),
    name: txt(sql`${S.name}`),
    provider: txt(sql`${S.provider}`, true),
    model: txt(sql`${S.model}`, true),
    request_model: txt(sql`${S.requestModel}`),
    response_model: txt(sql`${S.responseModel}`),
    status: txt(sql`${S.status}`, true),
    session: spanSession,
    session_id: spanSession,
    user: spanUser,
    user_id: spanUser,
    template: spanTemplate,
    template_name: spanTemplate,
    template_id: txt(sql`${S.templateId}`, true),
    template_version: txt(sql`${S.templateVersion}`),
    finish_reason: txt(sql`${S.finishReason}`),
    error_type: txt(sql`${S.errorType}`),
    trace_id: txt(sql`${S.traceId}`, true),
    span_id: txt(sql`${S.spanId}`, true),
    parent_id: txt(sql`${S.parentSpanId}`, true),
    convention: txt(sql`${S.convention}`, true),
    cost_source: txt(sql`${S.costSource}`, true),
    tool: spanTool,
    tool_name: spanTool,
    duration: spanDuration,
    ttft: dur(sql`${S.ttftMs}`),
    tokens: spanTokens,
    total_tokens: spanTokens,
    input_tokens: n(sql`${S.inputTokens}`),
    output_tokens: n(sql`${S.outputTokens}`),
    cache_read_tokens: n(sql`${S.cacheReadTokens}`),
    reasoning_tokens: n(sql`${S.reasoningTokens}`),
    cost: spanCost,
    cost_usd: spanCost,
    timestamp: { sql: sql`${S.startTime}`, type: 'timestamp' },
  },
  attributes: [sql`${S.params}`],
  text: { columns: [sql`${S.name}`, sql`${S.inputPreview}`, sql`${S.outputPreview}`, sql`${S.errorMessage}`] },
};

const traceApp = txt(sql`${T.mlApp}`);
const traceSession = txt(sql`${T.sessionId}`);
const traceUser = txt(sql`${T.userId}`);
const traceDuration = dur(sql`${T.durationMs}`);
const traceTokens = n(sql`${T.totalTokens}`);
const traceCost = n(sql`${T.costUsd}`);
const traceCalls = n(sql`${T.llmCalls}`);
const traceErrors = n(sql`${T.errorCount}`);
const traceSpans = n(sql`${T.spanCount}`);

/** Fields of llm_traces; any other field matches interactions containing a span that matches it. */
export const LLM_TRACE_SEARCH: SqlSearchSchema = {
  fields: {
    ml_app: traceApp,
    app: traceApp,
    service: txt(sql`${T.service}`),
    env: txt(sql`${T.env}`),
    name: txt(sql`${T.name}`),
    kind: txt(sql`${T.kind}`, true),
    status: txt(sql`${T.status}`, true),
    session: traceSession,
    session_id: traceSession,
    user: traceUser,
    user_id: traceUser,
    trace_id: txt(sql`${T.traceId}`, true),
    duration: traceDuration,
    tokens: traceTokens,
    total_tokens: traceTokens,
    input_tokens: n(sql`${T.inputTokens}`),
    output_tokens: n(sql`${T.outputTokens}`),
    cost: traceCost,
    cost_usd: traceCost,
    calls: traceCalls,
    llm_calls: traceCalls,
    errors: traceErrors,
    error_count: traceErrors,
    spans: traceSpans,
    span_count: traceSpans,
    unpriced: n(sql`${T.unpricedCalls}`),
    timestamp: { sql: sql`${T.startTime}`, type: 'timestamp' },
  },
  attributes: [],
  text: { columns: [sql`${T.name}`, sql`${T.inputPreview}`, sql`${T.outputPreview}`] },
};

const SPAN_ARRAYS: Record<string, SQL> = { flag: sql`${S.flags}`, flags: sql`${S.flags}` };
const TRACE_ARRAYS: Record<string, SQL> = { flag: sql`${T.flags}`, flags: sql`${T.flags}`, model: sql`${T.models}`, models: sql`${T.models}` };

/** Array columns hold lowercase values (flags, normalized models). */
function arrayLeaf(node: Exclude<SearchNode, { type: 'all' | 'and' | 'or' | 'not' | 'text' }>, col: SQL): SQL {
  switch (node.type) {
    case 'term':
      if (node.wildcard) return sql`exists (select 1 from unnest(${col}) as llm_v(v) where llm_v.v ilike ${globToLike(node.value.toLowerCase())})`;
      return sql`(${node.value.toLowerCase()} = any(${col}))`;
    case 'exists':
      return sql`(cardinality(${col}) > 0)`;
    default:
      return sql`false`;
  }
}

const spanExists = (cond: SQL) => sql`exists (select 1 from ${S} where ${S.traceId} = ${T.traceId} and ${cond})`;

type FieldNode = Extract<SearchNode, { field: string }>;

/** `@cost` and `@ml_app` name the fields (as `@duration` does in the APM search); other `@` names stay parameter lookups. */
function canonical(node: FieldNode, scope: 'spans' | 'traces'): FieldNode {
  if (!node.field.startsWith('@')) return node;
  const name = node.field.slice(1);
  const key = name.toLowerCase();
  const { fields } = scope === 'spans' ? LLM_SPAN_SEARCH : LLM_TRACE_SEARCH;
  const arrays = scope === 'spans' ? SPAN_ARRAYS : TRACE_ARRAYS;
  return fields[name] || fields[key] || arrays[key] ? { ...node, field: name } : node;
}

function compile(node: SearchNode, scope: 'spans' | 'traces'): SQL {
  switch (node.type) {
    case 'all':
      return sql`true`;
    case 'and':
    case 'or':
      return sql`(${sql.join(
        node.children.map((c) => compile(c, scope)),
        node.type === 'and' ? sql` and ` : sql` or `,
      )})`;
    case 'not':
      return sql`((${compile(node.child, scope)}) is not true)`;
    case 'text':
      if (scope === 'spans') return compileSearchSql(node, LLM_SPAN_SEARCH);
      return sql`(${compileSearchSql(node, LLM_TRACE_SEARCH)} or ${spanExists(compileSearchSql(node, LLM_SPAN_SEARCH))})`;
    default: {
      const leaf = canonical(node, scope);
      const key = leaf.field.toLowerCase();
      const arrays = scope === 'spans' ? SPAN_ARRAYS : TRACE_ARRAYS;
      if (arrays[key]) return arrayLeaf(leaf, arrays[key]);
      if (scope === 'spans') return compileSearchSql(leaf, LLM_SPAN_SEARCH);
      if (LLM_TRACE_SEARCH.fields[leaf.field] || LLM_TRACE_SEARCH.fields[key]) return compileSearchSql(leaf, LLM_TRACE_SEARCH);
      return spanExists(compile(node, 'spans'));
    }
  }
}

function parse(query: string | null | undefined): SearchNode | null {
  const q = (query ?? '').trim();
  if (!q) return null;
  const parsed = tryParseSearch(q);
  if (parsed.error) throw badRequest(`Invalid query: ${parsed.error.message}`);
  return parsed.node;
}

/** Search condition over llm_spans; throws a 400 error on syntax errors. */
export function spanSearchSql(query: string | null | undefined): SQL {
  const node = parse(query);
  return node ? compile(node, 'spans') : sql`true`;
}

/** Search condition over llm_traces (interactions); throws a 400 error on syntax errors. */
export function traceSearchSql(query: string | null | undefined): SQL {
  const node = parse(query);
  return node ? compile(node, 'traces') : sql`true`;
}

const at = (ms: number) => sql`${new Date(ms).toISOString()}::timestamptz`;
const anyOf = (col: SQL, values: string[]) => sql`${col} = any(${textArray(values)}::text[])`;
const has = (v: string[] | undefined): v is string[] => Array.isArray(v) && v.length > 0;

export const MODEL_KINDS_SQL = sql`${S.kind} in ('llm', 'embedding')`;

export interface LlmWhere {
  from: number;
  to: number;
  query?: string | null;
  filters?: LlmFilters;
}

/** Filters and query (no time range) over llm_spans. */
export function spanFilterSql(w: Pick<LlmWhere, 'filters' | 'query'>): SQL {
  const parts: SQL[] = [];
  const f = w.filters ?? {};
  if (has(f.mlApp)) parts.push(anyOf(sql`${S.mlApp}`, f.mlApp));
  if (has(f.env)) parts.push(anyOf(sql`${S.env}`, f.env));
  if (has(f.service)) parts.push(anyOf(sql`${S.service}`, f.service));
  if (has(f.provider)) parts.push(anyOf(sql`${S.provider}`, f.provider));
  if (has(f.model)) parts.push(anyOf(sql`${S.model}`, f.model));
  parts.push(spanSearchSql(w.query));
  return sql.join(parts, sql` and `);
}

/** Time range, filters and query over llm_spans; `calls` keeps model calls only. */
export function spanWhere(w: LlmWhere, opts: { calls?: boolean } = {}): SQL {
  const parts: SQL[] = [sql`${S.startTime} >= ${at(w.from)}`, sql`${S.startTime} < ${at(w.to)}`];
  if (opts.calls) parts.push(MODEL_KINDS_SQL);
  parts.push(spanFilterSql(w));
  return sql.join(parts, sql` and `);
}

/** Time range, filters and query over llm_traces. */
export function traceWhere(w: LlmWhere): SQL {
  const parts: SQL[] = [sql`${T.startTime} >= ${at(w.from)}`, sql`${T.startTime} < ${at(w.to)}`];
  const f = w.filters ?? {};
  if (has(f.mlApp)) parts.push(anyOf(sql`${T.mlApp}`, f.mlApp));
  if (has(f.env)) parts.push(anyOf(sql`${T.env}`, f.env));
  if (has(f.service)) parts.push(anyOf(sql`${T.service}`, f.service));
  if (has(f.model)) parts.push(sql`${T.models} && ${textArray(f.model)}::text[]`);
  if (has(f.provider)) parts.push(spanExists(anyOf(sql`${S.provider}`, f.provider)));
  parts.push(traceSearchSql(w.query));
  return sql.join(parts, sql` and `);
}

export function scopeOf(scope: LlmSearchScope | undefined): LlmSearchScope {
  return scope === 'calls' || scope === 'spans' ? scope : 'interactions';
}
