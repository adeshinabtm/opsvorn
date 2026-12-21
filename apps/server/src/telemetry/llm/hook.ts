// Ingest hook called by the APM span writer: LLM spans in a batch become llm_spans rows (with
// content, cost and checks), the APM copy of those spans gets the same content settings (dropped
// when capture is off, secrets masked) and the per-trace llm_traces rows are maintained.
import { getTableColumns, getTableName, sql, type SQL } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { llmSpanContent, llmSpans, llmTraces } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { LLM_MODEL_KINDS, type LlmSettings } from '../../shared/llm';
import { errorMessage } from '../../lib/util';
import type { NormalizedSpan } from '../traces/derive';
import type { Db } from '../traces/store';
import type { SpanInput } from '../types';
import { getBaselines } from './baselines';
import { prepareContent } from './content';
import { isContentEvent, isContentKey, isLlmSpan } from './detect';
import { runChecks } from './evals';
import { extractLlm } from './extract';
import { getPriceBook, type PriceBook } from './pricing';
import { redactAll, redactSecrets } from './scan';
import { getLlmSettings } from './settings';
import { chunks, isoMicros, rows } from './sql';

const SPAN_CHUNK = 500;
const CONTENT_CHUNK = 50;
const TRACE_CHUNK = 500;
/** Identifiers are kept as sent so sessions and users stay searchable. */
const ID_KEYS = new Set(['user.id', 'enduser.id', 'session.id', 'gen_ai.conversation.id', 'gen_ai.user.id']);

type SpanRow = Omit<typeof llmSpans.$inferInsert, 'startTime' | 'ingestedAt'> & { startTime: string };
type ContentRow = Omit<typeof llmSpanContent.$inferInsert, 'startTime'> & { startTime: string };
type TraceRow = Omit<typeof llmTraces.$inferInsert, 'startTime' | 'endTime' | 'inputAt' | 'outputAt' | 'updatedAt'> & {
  startTime: string;
  endTime: string;
  inputAt: string | null;
  outputAt: string | null;
};

interface Prepared {
  row: SpanRow;
  content: ContentRow | null;
  startUs: number;
  endUs: number;
  mlAppExplicit: boolean;
}

export interface PreparedLlmBatch {
  count: number;
  /** Writes the rows inside the span writer's transaction (in a savepoint, never throws). */
  commit(tx: Db): Promise<void>;
}

const clip = (v: string | null | undefined, max: number) => (v ? (v.length > max ? v.slice(0, max) : v) : null);

// ------------------------------------------------------------------------------------------ APM copy

function redactString(v: string, s: LlmSettings, content: boolean): string {
  if (s.redactionMode === 'flag') return v;
  return content && s.redactionMode === 'redact_all' ? redactAll(v) : redactSecrets(v);
}

function scrubValue(v: unknown, path: string, s: LlmSettings, content: boolean, depth: number): unknown {
  if (typeof v === 'string') return redactString(v, s, content);
  if (!v || typeof v !== 'object' || depth > 8) return v;
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, path, s, content, depth + 1));
  const o = { ...(v as Record<string, unknown>) };
  scrubAttributes(o, s, path, content, depth + 1);
  return o;
}

function scrubAttributes(attrs: Record<string, unknown>, s: LlmSettings, prefix = '', inContent = false, depth = 0): void {
  for (const key of Object.keys(attrs)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (ID_KEYS.has(path)) continue;
    const content = inContent || isContentKey(path);
    if (content && !s.captureContent) {
      delete attrs[key];
      continue;
    }
    attrs[key] = scrubValue(attrs[key], path, s, content, depth);
  }
}

/** Applies the content settings to the APM span (stored in the spans table and error issues). */
export function scrubApmSpan(span: NormalizedSpan, s: LlmSettings): void {
  if (s.captureContent && s.redactionMode === 'flag') return;
  scrubAttributes(span.attributes, s);
  if (!s.captureContent) span.events = span.events.filter((e) => !isContentEvent(e.name));
  for (const e of span.events) scrubAttributes(e.attributes, s, '', isContentEvent(e.name));
  if (s.redactionMode !== 'flag') {
    if (span.statusMessage) span.statusMessage = redactSecrets(span.statusMessage);
    if (span.error) {
      span.error.message = redactSecrets(span.error.message);
      if (span.error.stack) span.error.stack = redactSecrets(span.error.stack);
    }
  }
}

// ------------------------------------------------------------------------------------------ spans

function redactParams(params: Record<string, unknown>, s: LlmSettings): Record<string, unknown> {
  if (s.redactionMode === 'flag') return params;
  return scrubValue(params, '', { ...s, captureContent: true }, false, 0) as Record<string, unknown>;
}

function prepareOne(raw: SpanInput, span: NormalizedSpan, s: LlmSettings, book: PriceBook, ctx: Pick<Ctx, 'db'>): Prepared {
  const x = extractLlm(raw, span);
  if (s.redactionMode !== 'flag' && x.errorMessage) x.errorMessage = redactSecrets(x.errorMessage);
  const content = prepareContent(x, { mode: s.redactionMode, maxContentBytes: s.maxContentBytes });
  const isModel = LLM_MODEL_KINDS.includes(x.kind);
  const cost = book.price(x);
  const baseline = isModel && x.model ? getBaselines(ctx).get(x.model) : undefined;
  const { flags, checks } = runChecks({ x, content, costUsd: cost.costUsd, baseline, settings: s, durationMs: span.durationMs });

  let templateName = x.template?.name ?? null;
  if (x.template && !x.template.named) {
    // Unnamed templates are labelled with the start of the system prompt.
    templateName = s.captureContent ? redactString(x.template.name, s, false) : `Prompt ${x.template.id.slice(0, 6)}`;
  }
  const startTime = isoMicros(span.startUs);
  const row: SpanRow = {
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    service: span.service,
    mlApp: x.mlApp,
    env: span.env,
    kind: x.kind,
    operation: x.operation,
    name: x.name,
    provider: x.provider,
    requestModel: x.requestModel,
    responseModel: x.responseModel,
    model: x.model,
    inputTokens: x.inputTokens,
    outputTokens: x.outputTokens,
    cacheReadTokens: x.cacheReadTokens,
    cacheWriteTokens: x.cacheWriteTokens,
    reasoningTokens: x.reasoningTokens,
    totalTokens: x.totalTokens,
    costUsd: cost.costUsd,
    costSource: cost.costSource,
    priceId: cost.priceId,
    durationMs: span.durationMs,
    ttftMs: x.ttftMs,
    startTime,
    status: x.status,
    errorType: clip(x.errorType, 200),
    errorMessage: clip(x.errorMessage, 2000),
    finishReason: x.finishReasons[0] ?? null,
    sessionId: x.sessionId,
    userId: x.userId,
    toolName: x.toolName,
    templateId: x.template?.id ?? null,
    templateName,
    templateVersion: x.template?.version ?? null,
    inputPreview: s.captureContent ? content.inputPreview : null,
    outputPreview: s.captureContent ? content.outputPreview : null,
    flags,
    checks: checks as Record<string, unknown>,
    params: redactParams(x.params, s),
    convention: x.convention,
  };
  const contentRow: ContentRow | null = s.captureContent
    ? {
        traceId: span.traceId,
        spanId: span.spanId,
        startTime,
        input: content.content.input,
        output: content.content.output,
        extra: content.content.extra as Record<string, unknown>,
        truncated: content.content.truncated,
      }
    : null;
  return { row, content: contentRow, startUs: span.startUs, endUs: span.startUs + span.durationUs, mlAppExplicit: x.mlAppExplicit };
}

/**
 * Spans without an explicit ml_app (e.g. a GenAI client span inside an OpenLLMetry workflow) take
 * the one of the outermost span of the same trace in the batch that has it.
 */
function inheritMlApp(prepared: Prepared[]): void {
  const byTrace = new Map<string, Prepared>();
  for (const p of prepared) {
    if (!p.mlAppExplicit) continue;
    const cur = byTrace.get(p.row.traceId);
    if (!cur || p.startUs < cur.startUs || (p.startUs === cur.startUs && p.endUs > cur.endUs)) byTrace.set(p.row.traceId, p);
  }
  if (!byTrace.size) return;
  for (const p of prepared) {
    if (p.mlAppExplicit) continue;
    const src = byTrace.get(p.row.traceId);
    if (src) p.row.mlApp = src.row.mlApp;
  }
}

/**
 * Extracts the LLM spans of a batch before the APM rows are built (so the APM copy is scrubbed too).
 * Returns null when the batch has none; failures are logged and never block APM ingestion.
 */
export async function prepareLlmSpans(ctx: Ctx, spans: NormalizedSpan[], raws: SpanInput[]): Promise<PreparedLlmBatch | null> {
  let any = false;
  for (const r of raws) {
    if (r?.attributes && isLlmSpan(r.attributes)) {
      any = true;
      break;
    }
  }
  if (!any) return null;
  try {
    const [settings, book] = await Promise.all([getLlmSettings(ctx), getPriceBook(ctx)]);
    const prepared: Prepared[] = [];
    let failures = 0;
    for (let i = 0; i < spans.length; i++) {
      const raw = raws[i];
      if (!raw?.attributes || !isLlmSpan(raw.attributes)) continue;
      try {
        prepared.push(prepareOne(raw, spans[i], settings, book, ctx));
        scrubApmSpan(spans[i], settings);
      } catch (err) {
        if (failures++ < 3) ctx.log.warn(`llm: span ${spans[i].traceId}/${spans[i].spanId} skipped: ${errorMessage(err)}`);
      }
    }
    if (!prepared.length) return null;
    inheritMlApp(prepared);
    return { count: prepared.length, commit: (tx) => commit(ctx, tx, prepared) };
  } catch (err) {
    ctx.log.warn(`llm: batch skipped: ${errorMessage(err)}`);
    return null;
  }
}

async function commit(ctx: Ctx, tx: Db, prepared: Prepared[]): Promise<void> {
  try {
    await tx.transaction(async (sp) => {
      const byKey = new Map(prepared.map((p) => [`${p.row.traceId}:${p.row.spanId}`, p]));
      const inserted: Prepared[] = [];
      for (const part of chunks(prepared, SPAN_CHUNK)) {
        const ids = await rows<{ trace_id: string; span_id: string }>(sp, insertSpans(part.map((p) => p.row)));
        for (const id of ids) {
          const p = byKey.get(`${id.trace_id}:${id.span_id}`);
          if (p) inserted.push(p);
        }
      }
      if (!inserted.length) return;
      const contents = inserted.flatMap((p) => (p.content ? [p.content] : []));
      for (const part of chunks(contents, CONTENT_CHUNK)) await sp.execute(insertContent(part));
      const traces = aggregateTraces(inserted).map(traceRow);
      for (const part of chunks(traces, TRACE_CHUNK)) await sp.execute(upsertTraces(part));
    });
  } catch (err) {
    ctx.log.warn(`llm: failed to store ${prepared.length} spans: ${errorMessage(err)}`);
  }
}

// ------------------------------------------------------------------------------------------ traces

interface TraceAgg {
  traceId: string;
  root: Prepared;
  startUs: number;
  endUs: number;
  spanCount: number;
  llmCalls: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
  models: Set<string>;
  flags: Set<string>;
  sessionId: string | null;
  userId: string | null;
  input: { preview: string; spanId: string; atUs: number; durationUs: number } | null;
  output: { preview: string; spanId: string; atUs: number; durationUs: number } | null;
}

export function aggregateTraces(spans: Prepared[]): TraceAgg[] {
  const byTrace = new Map<string, TraceAgg>();
  const sorted = [...spans].sort((a, b) => a.startUs - b.startUs || b.endUs - a.endUs);
  for (const p of sorted) {
    const r = p.row;
    let t = byTrace.get(r.traceId);
    if (!t) {
      t = {
        traceId: r.traceId,
        root: p,
        startUs: p.startUs,
        endUs: p.endUs,
        spanCount: 0,
        llmCalls: 0,
        errorCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        unpricedCalls: 0,
        models: new Set(),
        flags: new Set(),
        sessionId: null,
        userId: null,
        input: null,
        output: null,
      };
      byTrace.set(r.traceId, t);
    }
    t.spanCount++;
    t.endUs = Math.max(t.endUs, p.endUs);
    if (r.status === 'error') t.errorCount++;
    if (LLM_MODEL_KINDS.includes(r.kind as (typeof LLM_MODEL_KINDS)[number])) {
      t.llmCalls++;
      t.inputTokens += r.inputTokens ?? 0;
      t.outputTokens += r.outputTokens ?? 0;
      t.totalTokens += r.totalTokens ?? 0;
      if (r.costUsd !== null && r.costUsd !== undefined) t.costUsd += r.costUsd;
      else if ((r.inputTokens ?? 0) + (r.outputTokens ?? 0) > 0) t.unpricedCalls++;
      if (r.model) t.models.add(r.model);
    }
    for (const f of r.flags ?? []) t.flags.add(f);
    t.sessionId ??= r.sessionId ?? null;
    t.userId ??= r.userId ?? null;
    const durationUs = p.endUs - p.startUs;
    if (r.inputPreview && !t.input) t.input = { preview: r.inputPreview, spanId: r.spanId, atUs: p.startUs, durationUs };
    if (r.outputPreview && (!t.output || p.endUs > t.output.atUs || (p.endUs === t.output.atUs && durationUs > t.output.durationUs))) {
      t.output = { preview: r.outputPreview, spanId: r.spanId, atUs: p.endUs, durationUs };
    }
  }
  return [...byTrace.values()].sort((a, b) => (a.traceId < b.traceId ? -1 : a.traceId > b.traceId ? 1 : 0));
}

function traceRow(t: TraceAgg): TraceRow {
  const r = t.root.row;
  return {
    traceId: t.traceId,
    rootSpanId: r.spanId,
    rootDurationMs: r.durationMs,
    mlApp: r.mlApp,
    service: r.service,
    env: r.env ?? null,
    name: r.name,
    kind: r.kind,
    status: r.status,
    startTime: isoMicros(t.startUs),
    endTime: isoMicros(t.endUs),
    durationMs: (t.endUs - t.startUs) / 1000,
    spanCount: t.spanCount,
    llmCalls: t.llmCalls,
    errorCount: t.errorCount,
    inputTokens: t.inputTokens,
    outputTokens: t.outputTokens,
    totalTokens: t.totalTokens,
    costUsd: t.costUsd,
    unpricedCalls: t.unpricedCalls,
    models: [...t.models].sort(),
    flags: [...t.flags].sort(),
    sessionId: t.sessionId,
    userId: t.userId,
    inputPreview: t.input?.preview ?? null,
    inputSpanId: t.input?.spanId ?? null,
    inputAt: t.input ? isoMicros(t.input.atUs) : null,
    outputPreview: t.output?.preview ?? null,
    outputSpanId: t.output?.spanId ?? null,
    outputAt: t.output ? isoMicros(t.output.atUs) : null,
  };
}

// ------------------------------------------------------------------------------------------ writes

/**
 * JSON for a jsonb parameter: NUL characters (rejected by Postgres) are dropped and lone surrogates
 * (e.g. an emoji cut in half by a preview) become U+FFFD. Only these escapes are rewritten; an escaped
 * backslash is consumed as a unit so `\\u0000` written as text is left alone.
 */
export function jsonParam(value: unknown): string {
  return JSON.stringify(value).replace(/\\(\\|u0000|ud[89a-f][0-9a-f]{2})/g, (m, g: string) => (g === '\\' ? m : g === 'u0000' ? '' : '\\ufffd'));
}

/**
 * Multi-row insert through a single jsonb parameter (jsonb_to_recordset): building and binding a
 * parameter per value costs more than the insert itself. The record's columns are named after the
 * row objects' keys, so rows are serialized as they are.
 */
function bulkInsert<T extends object>(table: PgTable, omit: readonly string[], suffix: string): (rows: T[]) => SQL {
  const columns = Object.entries(getTableColumns(table)).filter(([key]) => !omit.includes(key));
  const target = columns.map(([, c]) => `"${c.name}"`).join(', ');
  const select = columns.map(([key]) => `"${key}"`).join(', ');
  const record = columns.map(([key, c]) => `"${key}" ${c.getSQLType()}`).join(', ');
  const head = sql.raw(`insert into "${getTableName(table)}" as t (${target}) select ${select} from jsonb_to_recordset(`);
  const tail = sql.raw(`::jsonb) as r(${record}) ${suffix}`);
  return (part) => sql`${head}${jsonParam(part)}${tail}`;
}

const insertSpans = bulkInsert<SpanRow>(llmSpans, ['ingestedAt'], 'on conflict do nothing returning trace_id, span_id');
const insertContent = bulkInsert<ContentRow>(llmSpanContent, [], 'on conflict do nothing');

// Counters add up; the root (and its name, kind, status…) is replaced when the new batch's root
// starts earlier (or at the same time and runs longer). SET expressions see the stored row as `t`.
const NEW_ROOT = '(excluded.start_time < t.start_time or (excluded.start_time = t.start_time and excluded.root_duration_ms > t.root_duration_ms))';
const EARLIER_INPUT = '(excluded.input_at is not null and (t.input_at is null or excluded.input_at < t.input_at))';
const LATER_OUTPUT = '(excluded.output_at is not null and (t.output_at is null or excluded.output_at > t.output_at))';
const when = (cond: string) => (c: string) => `${c} = case when ${cond} then excluded.${c} else t.${c} end`;
const TRACE_UPDATE = [
  ...['root_span_id', 'root_duration_ms', 'ml_app', 'service', 'env', 'name', 'kind', 'status'].map(when(NEW_ROOT)),
  'start_time = least(t.start_time, excluded.start_time)',
  'end_time = greatest(t.end_time, excluded.end_time)',
  'duration_ms = extract(epoch from (greatest(t.end_time, excluded.end_time) - least(t.start_time, excluded.start_time))) * 1000',
  ...['span_count', 'llm_calls', 'error_count', 'input_tokens', 'output_tokens', 'total_tokens', 'cost_usd', 'unpriced_calls'].map(
    (c) => `${c} = t.${c} + excluded.${c}`,
  ),
  ...['models', 'flags'].map((c) => `${c} = array(select distinct v from unnest(t.${c} || excluded.${c}) as v order by v)`),
  'session_id = coalesce(t.session_id, excluded.session_id)',
  'user_id = coalesce(t.user_id, excluded.user_id)',
  ...['input_preview', 'input_span_id', 'input_at'].map(when(EARLIER_INPUT)),
  ...['output_preview', 'output_span_id', 'output_at'].map(when(LATER_OUTPUT)),
  'updated_at = now()',
].join(', ');
const upsertTraces = bulkInsert<TraceRow>(llmTraces, ['updatedAt'], `on conflict (trace_id) do update set ${TRACE_UPDATE}`);
