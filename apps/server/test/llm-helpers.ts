// OTLP/JSON builders for the LLM Observability tests and the dev script.
import { randomBytes } from 'node:crypto';

export interface SpanSpec {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  name: string;
  /** OTLP span kind: 1 internal, 2 server, 3 client. */
  kind?: number;
  /** Epoch ms (fractions allowed). */
  start: number;
  durationMs: number;
  attributes?: Record<string, unknown>;
  events?: Array<{ name: string; at?: number; attributes?: Record<string, unknown> }>;
  error?: string | boolean;
}

export const traceId = () => randomBytes(16).toString('hex');
export const spanId = () => randomBytes(8).toString('hex');

type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: AnyValue[] } }
  | { kvlistValue: { values: Array<{ key: string; value: AnyValue }> } };

export function anyValue(v: unknown): AnyValue {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(anyValue) } };
  if (v && typeof v === 'object') return { kvlistValue: { values: Object.entries(v).map(([key, x]) => ({ key, value: anyValue(x) })) } };
  return { stringValue: String(v) };
}

export const otlpAttrs = (o: Record<string, unknown> = {}) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([key, v]) => ({ key, value: anyValue(v) }));

const nanos = (ms: number) => (BigInt(Math.round(ms * 1000)) * 1000n).toString();

export function otlpSpan(s: SpanSpec) {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId ?? '',
    name: s.name,
    kind: s.kind ?? 1,
    startTimeUnixNano: nanos(s.start),
    endTimeUnixNano: nanos(s.start + s.durationMs),
    attributes: otlpAttrs(s.attributes),
    events: (s.events ?? []).map((e) => ({ name: e.name, timeUnixNano: nanos(e.at ?? s.start), attributes: otlpAttrs(e.attributes) })),
    status: s.error ? { code: 2, message: typeof s.error === 'string' ? s.error : '' } : { code: 0 },
  };
}

export function otlpTraces(service: string, spans: SpanSpec[], resource: Record<string, unknown> = {}, scope = 'llm-test') {
  return {
    resourceSpans: [
      {
        resource: { attributes: otlpAttrs({ 'service.name': service, ...resource }) },
        scopeSpans: [{ scope: { name: scope }, spans: spans.map(otlpSpan) }],
      },
    ],
  };
}

// ------------------------------------------------------------------------------------------ conventions

export interface ChatSpec {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  start: number;
  durationMs: number;
  provider?: string;
  model: string;
  responseModel?: string;
  system?: string;
  messages: Array<{ role: string; content: string }>;
  answer?: string | null;
  finishReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  error?: string;
  extra?: Record<string, unknown>;
}

/** OpenTelemetry GenAI (current conventions: messages as JSON attributes). */
export function genAiChat(c: ChatSpec): SpanSpec {
  const input = c.messages.map((m) => ({ role: m.role, parts: [{ type: 'text', content: m.content }] }));
  const output =
    c.answer === undefined || c.answer === null
      ? undefined
      : [{ role: 'assistant', parts: [{ type: 'text', content: c.answer }], finish_reason: c.finishReason ?? 'stop' }];
  return {
    traceId: c.traceId,
    spanId: c.spanId,
    parentSpanId: c.parentSpanId,
    name: `chat ${c.model}`,
    kind: 3,
    start: c.start,
    durationMs: c.durationMs,
    error: c.error,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': c.provider ?? 'openai',
      'gen_ai.request.model': c.model,
      'gen_ai.response.model': c.responseModel ?? c.model,
      'gen_ai.usage.input_tokens': c.inputTokens,
      'gen_ai.usage.output_tokens': c.outputTokens,
      'gen_ai.usage.cache_read.input_tokens': c.cacheReadTokens,
      'gen_ai.response.finish_reasons': c.answer === undefined ? undefined : [c.finishReason ?? 'stop'],
      'gen_ai.system_instructions': c.system ? JSON.stringify([{ type: 'text', content: c.system }]) : undefined,
      'gen_ai.input.messages': JSON.stringify(input),
      'gen_ai.output.messages': output ? JSON.stringify(output) : undefined,
      ...(c.error ? { 'error.type': c.error } : {}),
      ...c.extra,
    },
  };
}

/** OpenLLMetry (Traceloop): indexed gen_ai.prompt / gen_ai.completion attributes. */
export function openLlmetryChat(c: ChatSpec): SpanSpec {
  const attributes: Record<string, unknown> = {
    'llm.request.type': 'chat',
    'gen_ai.system': c.provider ?? 'openai',
    'gen_ai.request.model': c.model,
    'gen_ai.response.model': c.responseModel ?? c.model,
    'gen_ai.usage.prompt_tokens': c.inputTokens,
    'gen_ai.usage.completion_tokens': c.outputTokens,
    'llm.usage.total_tokens': c.inputTokens !== undefined && c.outputTokens !== undefined ? c.inputTokens + c.outputTokens : undefined,
    'traceloop.span.kind': 'task',
    ...c.extra,
  };
  const all = c.system ? [{ role: 'system', content: c.system }, ...c.messages] : c.messages;
  all.forEach((m, i) => {
    attributes[`gen_ai.prompt.${i}.role`] = m.role;
    attributes[`gen_ai.prompt.${i}.content`] = m.content;
  });
  if (c.answer !== undefined && c.answer !== null) {
    attributes['gen_ai.completion.0.role'] = 'assistant';
    // like OpenLLMetry, which skips empty text
    if (c.answer) attributes['gen_ai.completion.0.content'] = c.answer;
    attributes['gen_ai.completion.0.finish_reason'] = c.finishReason ?? 'stop';
  }
  return {
    traceId: c.traceId,
    spanId: c.spanId,
    parentSpanId: c.parentSpanId,
    name: `${c.provider ?? 'openai'}.chat`,
    kind: 3,
    start: c.start,
    durationMs: c.durationMs,
    error: c.error,
    attributes,
  };
}

/** OpenInference (Arize Phoenix): llm.input_messages / llm.output_messages. */
export function openInferenceChat(c: ChatSpec): SpanSpec {
  const attributes: Record<string, unknown> = {
    'openinference.span.kind': 'LLM',
    'llm.provider': c.provider ?? 'openai',
    'llm.system': c.provider ?? 'openai',
    'llm.model_name': c.responseModel ?? c.model,
    'llm.token_count.prompt': c.inputTokens,
    'llm.token_count.completion': c.outputTokens,
    'llm.token_count.total': c.inputTokens !== undefined && c.outputTokens !== undefined ? c.inputTokens + c.outputTokens : undefined,
    'llm.token_count.prompt_details.cache_read': c.cacheReadTokens,
    'llm.invocation_parameters': JSON.stringify({ temperature: 0.2 }),
    'input.value': JSON.stringify({ messages: c.messages }),
    'input.mime_type': 'application/json',
    ...c.extra,
  };
  const all = c.system ? [{ role: 'system', content: c.system }, ...c.messages] : c.messages;
  all.forEach((m, i) => {
    attributes[`llm.input_messages.${i}.message.role`] = m.role;
    attributes[`llm.input_messages.${i}.message.content`] = m.content;
  });
  if (c.answer !== undefined && c.answer !== null) {
    attributes['llm.output_messages.0.message.role'] = 'assistant';
    attributes['llm.output_messages.0.message.content'] = c.answer;
    attributes['output.value'] = c.answer;
  }
  return {
    traceId: c.traceId,
    spanId: c.spanId,
    parentSpanId: c.parentSpanId,
    name: 'ChatCompletion',
    kind: 1,
    start: c.start,
    durationMs: c.durationMs,
    error: c.error,
    attributes,
  };
}

// ------------------------------------------------------------------------------------------ steps

interface StepSpec {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  start: number;
  durationMs: number;
  error?: string;
  extra?: Record<string, unknown>;
}

/** OpenLLMetry workflow root (traceloop.span.kind workflow). */
export function workflowSpan(s: StepSpec & { name: string; input?: string; output?: string }): SpanSpec {
  return {
    ...s,
    name: `${s.name}.workflow`,
    kind: 2,
    attributes: {
      'traceloop.span.kind': 'workflow',
      'traceloop.entity.name': s.name,
      'traceloop.workflow.name': s.name,
      'traceloop.entity.input': s.input === undefined ? undefined : JSON.stringify({ args: [s.input], kwargs: {} }),
      'traceloop.entity.output': s.output === undefined ? undefined : JSON.stringify(s.output),
      ...s.extra,
    },
  };
}

/** OpenTelemetry GenAI agent invocation. */
export function agentSpan(s: StepSpec & { agent: string; model?: string }): SpanSpec {
  return {
    ...s,
    name: `invoke_agent ${s.agent}`,
    kind: 1,
    attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': s.agent, 'gen_ai.request.model': s.model, ...s.extra },
  };
}

/** OpenInference retriever with scored documents. */
export function retrievalSpan(s: StepSpec & { query: string; documents: Array<{ id: string; content: string; score: number }> }): SpanSpec {
  const attributes: Record<string, unknown> = { 'openinference.span.kind': 'RETRIEVER', 'input.value': s.query, ...s.extra };
  s.documents.forEach((d, i) => {
    attributes[`retrieval.documents.${i}.document.id`] = d.id;
    attributes[`retrieval.documents.${i}.document.content`] = d.content;
    attributes[`retrieval.documents.${i}.document.score`] = d.score;
  });
  return { ...s, name: 'retrieve_docs', kind: 1, attributes };
}

/** OpenTelemetry GenAI tool execution. */
export function toolSpan(s: StepSpec & { tool: string; callId?: string; args: unknown; result: unknown }): SpanSpec {
  return {
    ...s,
    name: `execute_tool ${s.tool}`,
    kind: 1,
    attributes: {
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': s.tool,
      'gen_ai.tool.call.id': s.callId,
      'gen_ai.tool.call.arguments': JSON.stringify(s.args),
      'gen_ai.tool.call.result': typeof s.result === 'string' ? s.result : JSON.stringify(s.result),
      ...(s.error ? { 'error.type': s.error } : {}),
      ...s.extra,
    },
  };
}

/** OpenTelemetry GenAI embeddings call. */
export function embeddingSpan(s: StepSpec & { model: string; provider?: string; inputTokens: number }): SpanSpec {
  return {
    ...s,
    name: `embeddings ${s.model}`,
    kind: 3,
    attributes: {
      'gen_ai.operation.name': 'embeddings',
      'gen_ai.provider.name': s.provider ?? 'openai',
      'gen_ai.request.model': s.model,
      'gen_ai.usage.input_tokens': s.inputTokens,
      ...(s.error ? { 'error.type': s.error } : {}),
      ...s.extra,
    },
  };
}
