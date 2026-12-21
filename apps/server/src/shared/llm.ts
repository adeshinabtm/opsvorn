// LLM Observability types shared by the server (api/llm.ts) and the web UI (@shared/llm).
//
// Conventions: times are epoch milliseconds, durations milliseconds, costs US dollars. An
// "interaction" is a trace that contains LLM spans; a "call" is a model call (kind llm or embedding).

export type Point = [number, number | null];

export const LLM_KINDS = ['llm', 'embedding', 'retrieval', 'reranker', 'tool', 'agent', 'workflow', 'task', 'chain', 'guardrail', 'evaluator'] as const;
export type LlmSpanKind = (typeof LLM_KINDS)[number];
/** Kinds that carry token usage and cost. */
export const LLM_MODEL_KINDS: readonly LlmSpanKind[] = ['llm', 'embedding'];

export const LLM_KIND_LABELS: Record<LlmSpanKind, string> = {
  llm: 'LLM call',
  embedding: 'Embedding',
  retrieval: 'Retrieval',
  reranker: 'Rerank',
  tool: 'Tool',
  agent: 'Agent',
  workflow: 'Workflow',
  task: 'Task',
  chain: 'Chain',
  guardrail: 'Guardrail',
  evaluator: 'Evaluator',
};

/** Attributes that mark a span as LLM-related (GenAI semantic conventions, OpenInference, OpenLLMetry, Vercel AI SDK). */
export const LLM_SPAN_MARKERS = [
  'gen_ai.operation.name',
  'gen_ai.provider.name',
  'gen_ai.system',
  'gen_ai.request.model',
  'gen_ai.response.model',
  'gen_ai.agent.name',
  'gen_ai.tool.name',
  'openinference.span.kind',
  'llm.model_name',
  'llm.request.type',
  'traceloop.span.kind',
  'ai.toolCall.name',
] as const;

const isObject = (v: unknown) => typeof v === 'object' && v !== null;

/** True when span attributes mark an LLM span: flat dotted keys, or nested objects sent by JSON clients. */
export function isLlmAttributes(attrs: Record<string, unknown>): boolean {
  for (const key of LLM_SPAN_MARKERS) if (key in attrs) return true;
  return isObject(attrs.gen_ai) || isObject(attrs.openinference) || isObject(attrs.traceloop);
}

export type LlmConvention = 'otel' | 'openllmetry' | 'openinference';
export const LLM_CONVENTION_LABELS: Record<LlmConvention, string> = {
  otel: 'OpenTelemetry GenAI',
  openllmetry: 'OpenLLMetry',
  openinference: 'OpenInference',
};

export const LLM_FLAGS = [
  'error',
  'empty_response',
  'refusal',
  'truncated',
  'tool_error',
  'invalid_json',
  'slow',
  'expensive',
  'prompt_injection',
  'pii',
  'secret',
] as const;
export type LlmFlag = (typeof LLM_FLAGS)[number];

export interface LlmFlagInfo {
  label: string;
  description: string;
  /** Quality problems are about the answer; security ones about what went in or out. */
  category: 'reliability' | 'quality' | 'performance' | 'security';
}

export const LLM_FLAG_INFO: Record<LlmFlag, LlmFlagInfo> = {
  error: { label: 'Error', description: 'The span ended with an error (rate limit, timeout, provider error…).', category: 'reliability' },
  empty_response: { label: 'Empty response', description: 'The model returned no text and no tool call.', category: 'quality' },
  refusal: { label: 'Refusal', description: 'The model declined to answer or the provider filtered the response.', category: 'quality' },
  truncated: { label: 'Truncated', description: 'The answer stopped at the token limit (finish reason length / max_tokens).', category: 'quality' },
  tool_error: { label: 'Tool failure', description: 'A tool call failed or returned an error to the model.', category: 'reliability' },
  invalid_json: { label: 'Invalid JSON', description: 'JSON output was requested but the answer does not parse.', category: 'quality' },
  slow: { label: 'Slow', description: 'Took more than 1.5× the model’s p95 latency over the last 24 hours.', category: 'performance' },
  expensive: {
    label: 'Expensive',
    description: 'Cost (or tokens, when unpriced) above 2× the model’s p95, or above the configured threshold.',
    category: 'performance',
  },
  prompt_injection: {
    label: 'Prompt injection',
    description: 'User, tool or retrieved input contains instructions aimed at overriding the system prompt.',
    category: 'security',
  },
  pii: {
    label: 'PII',
    description: 'Email addresses, phone numbers, card numbers (Luhn-checked), SSNs or IBANs in the input or output.',
    category: 'security',
  },
  secret: { label: 'Secret', description: 'API keys, tokens or private keys in the content (redacted by default).', category: 'security' },
};

export type LlmRedactionMode = 'flag' | 'redact_secrets' | 'redact_all';

export interface LlmSettings {
  /** Store prompt and completion content (bounded and redacted). Off: content is dropped, checks still run at ingest. */
  captureContent: boolean;
  /** Maximum stored content per span (bytes, approximately). */
  maxContentBytes: number;
  /** flag: store as received; redact_secrets: mask keys and tokens; redact_all: also mask PII. */
  redactionMode: LlmRedactionMode;
  /** Built-in checks that are skipped. */
  disabledChecks: LlmFlag[];
  /** Flag calls above this cost (USD) as expensive, in addition to the per-model baseline. */
  expensiveUsd: number | null;
}

export const DEFAULT_LLM_SETTINGS: LlmSettings = {
  captureContent: true,
  maxContentBytes: 32_768,
  redactionMode: 'redact_secrets',
  disabledChecks: [],
  expensiveUsd: null,
};

export const LLM_CONTENT_BYTES_LIMITS: [number, number] = [1024, 262_144];

/** An interaction view lists at most this many spans. */
export const LLM_TRACE_MAX_SPANS = 2000;
/** The interaction view inlines the content of its first spans (depth-first); the rest is fetched per span. */
export const LLM_TRACE_INLINE_CONTENT = 40;

// ---------------------------------------------------------------- content

export type LlmPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id?: string; name: string; arguments?: string }
  | { type: 'tool_result'; id?: string; name?: string; text: string; isError?: boolean }
  | { type: 'media'; mime?: string; uri?: string; text?: string };

export interface LlmMessage {
  /** system | user | assistant | tool (or whatever the instrumentation reported). */
  role: string;
  name?: string;
  parts: LlmPart[];
  finishReason?: string;
}

export interface LlmDocument {
  id?: string;
  content?: string;
  score?: number;
  metadata?: unknown;
}

export interface LlmToolDefinition {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface LlmContentExtra {
  tools?: LlmToolDefinition[];
  documents?: LlmDocument[];
  /** Retrieval / rerank query. */
  query?: string;
  /** Prompt template text and the variables it was rendered with. */
  template?: string;
  variables?: Record<string, unknown>;
  /** Embedding inputs. */
  inputs?: string[];
}

export interface LlmSpanContent {
  input: LlmMessage[] | null;
  output: LlmMessage[] | null;
  extra: LlmContentExtra;
  /** Content was cut to the configured size limit. */
  truncated: boolean;
}

// ---------------------------------------------------------------- spans and interactions

export interface LlmCheckDetail {
  /** One-line explanation shown in the UI. */
  message: string;
  [key: string]: unknown;
}
export type LlmChecks = Partial<Record<LlmFlag, LlmCheckDetail>>;

export interface LlmSpanRow {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  mlApp: string;
  env: string | null;
  kind: LlmSpanKind;
  operation: string | null;
  name: string;
  provider: string | null;
  requestModel: string | null;
  responseModel: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  costSource: 'price' | 'reported' | null;
  durationMs: number;
  ttftMs: number | null;
  start: number;
  status: 'ok' | 'error';
  errorType: string | null;
  errorMessage: string | null;
  finishReason: string | null;
  sessionId: string | null;
  userId: string | null;
  toolName: string | null;
  templateId: string | null;
  templateName: string | null;
  templateVersion: string | null;
  inputPreview: string | null;
  outputPreview: string | null;
  flags: LlmFlag[];
  convention: LlmConvention;
}

export interface LlmSpanDetail extends LlmSpanRow {
  checks: LlmChecks;
  params: Record<string, unknown>;
  priceId: string | null;
}

export interface LlmTraceRow {
  traceId: string;
  rootSpanId: string;
  mlApp: string;
  service: string;
  env: string | null;
  name: string;
  kind: LlmSpanKind;
  status: 'ok' | 'error';
  start: number;
  end: number;
  durationMs: number;
  spanCount: number;
  llmCalls: number;
  errorCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  /** Model calls that reported token usage but whose model has no price. */
  unpricedCalls: number;
  models: string[];
  flags: LlmFlag[];
  sessionId: string | null;
  userId: string | null;
  inputPreview: string | null;
  outputPreview: string | null;
}

export interface LlmTreeSpan extends LlmSpanDetail {
  /** Depth in the LLM step tree (non-LLM APM spans in between are skipped). */
  depth: number;
  /** Nearest LLM ancestor. */
  llmParentId: string | null;
}

export interface LlmTraceDetail {
  trace: LlmTraceRow;
  /** Depth-first order. */
  spans: LlmTreeSpan[];
  /** By span id; spans without stored content are absent. */
  content: Record<string, LlmSpanContent>;
  evaluations: LlmEvaluation[];
  /** APM spans still stored for this trace (0 once expired). */
  apmSpans: number;
}

export interface LlmSpanLookup {
  span: LlmSpanDetail;
  content: LlmSpanContent | null;
  evaluations: LlmEvaluation[];
}

// ---------------------------------------------------------------- evaluations

export type LlmMetricType = 'score' | 'categorical' | 'boolean';

export interface LlmEvaluation {
  traceId: string;
  spanId: string;
  label: string;
  metricType: LlmMetricType;
  value: number | string | boolean;
  tags: Record<string, string>;
  source: string;
  timestamp: number;
}

export interface LlmEvaluationInput {
  traceId: string;
  spanId: string;
  label: string;
  metricType: LlmMetricType;
  value: number | string | boolean;
  tags?: Record<string, string>;
  /** Epoch ms; defaults to now. */
  timestamp?: number;
}

export interface LlmEvaluationSummary {
  label: string;
  metricType: LlmMetricType;
  count: number;
  /** score: average; boolean: share of true (0–1). */
  avg: number | null;
  /** categorical: most frequent values. */
  top: Array<{ value: string; count: number }>;
}

// ---------------------------------------------------------------- search

export type LlmSearchScope = 'interactions' | 'calls' | 'spans';

export interface LlmFilters {
  mlApp?: string[];
  env?: string[];
  service?: string[];
  provider?: string[];
  model?: string[];
}

export interface LlmRangeRequest {
  from: number;
  to: number;
  /** Search syntax (see SEARCH_FIELDS in docs/telemetry/llm.md). */
  query?: string;
  filters?: LlmFilters;
}

export interface LlmSearchRequest extends LlmRangeRequest {
  scope?: LlmSearchScope;
  sort?: { field: string; dir: 'asc' | 'desc' };
  limit?: number;
  offset?: number;
}

export interface LlmSearchResponse {
  scope: LlmSearchScope;
  rows: Array<LlmTraceRow | LlmSpanRow>;
  total: number;
  /** Aggregates over every match. */
  summary: { costUsd: number; totalTokens: number; errors: number; p95DurationMs: number | null };
}

export interface LlmFacetValue {
  value: string;
  count: number;
}

export interface LlmFacetsResponse {
  facets: Record<string, LlmFacetValue[]>;
}

// ---------------------------------------------------------------- overview

export interface LlmTotals {
  interactions: number;
  /** Model calls (LLM and embedding spans). */
  calls: number;
  errors: number;
  /** Percentage of calls (0–100). */
  errorRate: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  totalTokens: number;
  costUsd: number;
  unpricedCalls: number;
  p50Ms: number | null;
  p95Ms: number | null;
  ttftP50Ms: number | null;
  sessions: number;
  users: number;
  /** Interactions with at least one flag. */
  flaggedInteractions: number;
}

export interface LlmSeries {
  step: number;
  calls: Point[];
  errors: Point[];
  inputTokens: Point[];
  outputTokens: Point[];
  costUsd: Point[];
  p50Ms: Point[];
  p95Ms: Point[];
  /** Cost and calls per model, cost per app (top series, then "other"). */
  costByModel: Array<{ model: string; points: Point[] }>;
  callsByModel: Array<{ model: string; points: Point[] }>;
  costByApp: Array<{ mlApp: string; points: Point[] }>;
}

export interface LlmModelStat {
  provider: string | null;
  model: string;
  calls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  costUsd: number;
  unpricedCalls: number;
  p50Ms: number | null;
  p95Ms: number | null;
  ttftP50Ms: number | null;
}

export interface LlmAppStat {
  mlApp: string;
  interactions: number;
  calls: number;
  /** Interactions whose root span failed. */
  errors: number;
  costUsd: number;
  totalTokens: number;
  p95Ms: number | null;
}

export interface LlmTemplateStat {
  templateId: string;
  name: string;
  version: string | null;
  mlApp: string;
  calls: number;
  errors: number;
  avgInputTokens: number | null;
  avgOutputTokens: number | null;
  costUsd: number;
  avgCostUsd: number | null;
  p95Ms: number | null;
  models: string[];
  first: number;
  last: number;
  /** Cost per bucket over the requested range. */
  costSeries: Point[];
}

export interface LlmOverview {
  totals: LlmTotals;
  /** Same window immediately before, for deltas. */
  previous: LlmTotals;
  series: LlmSeries;
  topModels: LlmModelStat[];
  topApps: LlmAppStat[];
  topTemplates: LlmTemplateStat[];
  flags: Array<{ flag: LlmFlag; count: number }>;
  /** Latest flagged spans. */
  flagged: LlmSpanRow[];
  evaluations: LlmEvaluationSummary[];
}

// ---------------------------------------------------------------- sessions

export interface LlmSessionRow {
  sessionId: string;
  mlApp: string;
  userId: string | null;
  interactions: number;
  calls: number;
  errors: number;
  totalTokens: number;
  costUsd: number;
  start: number;
  end: number;
  flags: LlmFlag[];
  models: string[];
  firstInput: string | null;
}

export interface LlmSessionTurn {
  traceId: string;
  start: number;
  durationMs: number;
  status: 'ok' | 'error';
  name: string;
  user: string | null;
  assistant: string | null;
  flags: LlmFlag[];
  costUsd: number;
  totalTokens: number;
  llmCalls: number;
  models: string[];
}

export interface LlmSessionDetail {
  session: LlmSessionRow;
  turns: LlmSessionTurn[];
  evaluations: LlmEvaluation[];
}

// ---------------------------------------------------------------- models and prices

export interface LlmModelPrice {
  id: string;
  /** null = any provider */
  provider: string | null;
  pattern: string;
  priority: number;
  inputPerMtok: number;
  outputPerMtok: number;
  cachedInputPerMtok: number | null;
  cacheWritePerMtok: number | null;
  isDefault: boolean;
  notes: string;
  updatedAt: number;
}

export type LlmModelPriceInput = Omit<LlmModelPrice, 'id' | 'isDefault' | 'updatedAt'>;

export interface LlmModelRow extends LlmModelStat {
  avgCostUsd: number | null;
  price: LlmModelPrice | null;
  /** Calls per bucket over the range. */
  callsSeries: Point[];
  costSeries: Point[];
}

export interface LlmModelsResponse {
  step: number;
  models: LlmModelRow[];
}

export interface LlmPriceMatch {
  model: string;
  normalized: string;
  price: LlmModelPrice | null;
}

export interface LlmSetupInfo {
  hasData: boolean;
  /** LLM spans in the last 24 hours. */
  spans24h: number;
  /** Absolute OTLP/HTTP traces endpoint. */
  otlpTracesUrl: string;
  baseUrl: string;
}

/** Text used for search, previews and checks: the text parts of messages, joined. */
export function messagesText(messages: LlmMessage[] | null | undefined, roles?: readonly string[]): string {
  if (!messages) return '';
  const out: string[] = [];
  for (const m of messages) {
    if (roles && !roles.includes(m.role)) continue;
    for (const p of m.parts) {
      if (p.type === 'text' || p.type === 'tool_result') out.push(p.text);
    }
  }
  return out.join('\n');
}

/** Short cost label: $0.0042, $1.27, $1.2k. */
export function formatUsd(v: number | null | undefined, opts: { precise?: boolean } = {}): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs === 0) return '$0';
  if (abs >= 10_000) return `$${(v / 1000).toFixed(abs >= 100_000 ? 0 : 1)}k`;
  if (abs >= 100) return `$${v.toFixed(0)}`;
  if (abs >= 1) return `$${v.toFixed(2)}`;
  if (abs >= 0.01) return `$${v.toFixed(opts.precise ? 4 : 3)}`;
  if (abs >= 0.0001) return `$${v.toFixed(opts.precise ? 6 : 4)}`;
  if (opts.precise && abs >= 0.000001) return `$${Number(v.toPrecision(2)).toFixed(8).replace(/0+$/, '')}`;
  return opts.precise ? '<$0.000001' : '<$0.0001';
}
