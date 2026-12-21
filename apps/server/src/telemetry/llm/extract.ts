// Extraction of LLM data from a raw span. Supports the OpenTelemetry GenAI semantic conventions
// (attributes and span events), OpenLLMetry/Traceloop, OpenInference and the Vercel AI SDK's ai.*
// attributes, alone or mixed. Pure functions: content comes back unbounded and is bounded and
// redacted by content.ts.
import { createHash } from 'node:crypto';
import type { LlmContentExtra, LlmConvention, LlmDocument, LlmMessage, LlmPart, LlmSpanKind, LlmToolDefinition } from '../../shared/llm';
import type { NormalizedSpan } from '../traces/derive';
import type { SpanInput } from '../types';
import { type Attrs, MAX_TOKENS, count, get, indexed, isObj, json, num, str, strArray, text, unsafeKey, withPrefix } from './attrs';
import { normalizeModel, normalizeProvider } from './names';

export interface LlmTemplateInfo {
  id: string;
  name: string;
  version: string | null;
  /** false: the name is the start of the prompt text (no template name was reported). */
  named: boolean;
}

export interface LlmExtract {
  convention: LlmConvention;
  kind: LlmSpanKind;
  operation: string;
  name: string;
  provider: string | null;
  requestModel: string | null;
  responseModel: string | null;
  /** Normalized model used for grouping and pricing (response model, else request model). */
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  /** Cost reported by the instrumentation, used when no price matches. */
  reportedCostUsd: number | null;
  ttftMs: number | null;
  finishReasons: string[];
  sessionId: string | null;
  userId: string | null;
  toolName: string | null;
  mlApp: string;
  /** False when mlApp fell back to the service name. */
  mlAppExplicit: boolean;
  template: LlmTemplateInfo | null;
  params: Record<string, unknown>;
  input: LlmMessage[] | null;
  output: LlmMessage[] | null;
  extra: LlmContentExtra;
  /** JSON output was requested (response_format, output type, generateObject…). */
  jsonExpected: boolean;
  status: 'ok' | 'error';
  errorType: string | null;
  errorMessage: string | null;
}

// ------------------------------------------------------------------------------------------ kinds

const OI_KINDS: Record<string, LlmSpanKind> = {
  llm: 'llm',
  embedding: 'embedding',
  retriever: 'retrieval',
  reranker: 'reranker',
  tool: 'tool',
  agent: 'agent',
  chain: 'chain',
  guardrail: 'guardrail',
  evaluator: 'evaluator',
  prompt: 'task',
};

const OPERATION_KINDS: Record<string, LlmSpanKind> = {
  chat: 'llm',
  text_completion: 'llm',
  completion: 'llm',
  generate_content: 'llm',
  responses: 'llm',
  embeddings: 'embedding',
  embedding: 'embedding',
  execute_tool: 'tool',
  invoke_agent: 'agent',
  create_agent: 'agent',
  invoke_workflow: 'workflow',
  retrieval: 'retrieval',
  retrieve: 'retrieval',
  rerank: 'reranker',
};

const TRACELOOP_KINDS: Record<string, LlmSpanKind> = { workflow: 'workflow', task: 'task', agent: 'agent', tool: 'tool', llm: 'llm' };

const DEFAULT_OPERATION: Record<LlmSpanKind, string> = {
  llm: 'chat',
  embedding: 'embeddings',
  retrieval: 'retrieval',
  reranker: 'rerank',
  tool: 'execute_tool',
  agent: 'invoke_agent',
  workflow: 'workflow',
  task: 'task',
  chain: 'chain',
  guardrail: 'guardrail',
  evaluator: 'evaluator',
};

function lookup<T>(map: Record<string, T>, v: string | null): T | undefined {
  return v ? map[v.toLowerCase()] : undefined;
}

function detectKind(a: Attrs, hasModelOrTokens: boolean): LlmSpanKind {
  return (
    lookup(OI_KINDS, str(a, 'openinference.span.kind')) ??
    lookup(OPERATION_KINDS, str(a, 'gen_ai.operation.name')) ??
    lookup(OPERATION_KINDS, str(a, 'llm.request.type')) ??
    lookup(TRACELOOP_KINDS, str(a, 'traceloop.span.kind')) ??
    (str(a, 'ai.toolCall.name')
      ? 'tool'
      : hasModelOrTokens
        ? 'llm'
        : str(a, 'gen_ai.agent.name')
          ? 'agent'
          : str(a, 'gen_ai.tool.name', 'tool.name')
            ? 'tool'
            : 'task')
  );
}

function detectConvention(a: Attrs, keys: string[]): LlmConvention {
  if (get(a, 'openinference.span.kind') !== undefined) return 'openinference';
  if (str(a, 'otel.scope.name')?.startsWith('openinference.')) return 'openinference';
  if (get(a, 'traceloop.span.kind', 'traceloop.entity.name', 'traceloop.workflow.name', 'llm.request.type') !== undefined) return 'openllmetry';
  for (const k of keys) if (/^gen_ai\.(?:prompt|completion)\.\d/.test(k)) return 'openllmetry';
  return 'otel';
}

// ------------------------------------------------------------------------------------------ messages

const ROLE_ALIASES: Record<string, string> = {
  model: 'assistant',
  ai: 'assistant',
  bot: 'assistant',
  chatbot: 'assistant',
  human: 'user',
  developer: 'system',
  function: 'tool',
  ipython: 'tool',
};

const EVENT_ROLES: Record<string, string> = {
  'gen_ai.system.message': 'system',
  'gen_ai.user.message': 'user',
  'gen_ai.assistant.message': 'assistant',
  'gen_ai.tool.message': 'tool',
};

const MAX_DEPTH = 8;

function strOf(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const s = v.trim();
    return s ? s : undefined;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return undefined;
}

function roleOf(v: unknown, fallback: string): string {
  const r = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return ROLE_ALIASES[r] ?? (r ? r.slice(0, 40) : fallback);
}

function listOf(v: unknown): unknown[] {
  const p = json(v);
  return Array.isArray(p) ? p : [];
}

/** Text of a tool result, reasoning block or other payload (block lists are joined). */
function payloadText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length && v.every((x) => isObj(x) && typeof x.text === 'string')) return v.map((x) => (x as Attrs).text as string).join('\n');
  return text(v) ?? '';
}

function sizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function toolCallPart(id: unknown, name: unknown, args: unknown): LlmPart {
  const part: Extract<LlmPart, { type: 'tool_call' }> = { type: 'tool_call', name: (strOf(name) ?? 'tool').slice(0, 200) };
  const i = strOf(id);
  if (i) part.id = i.slice(0, 200);
  if (args !== undefined && args !== null && args !== '') part.arguments = typeof args === 'string' ? args : (text(args) ?? undefined);
  return part;
}

/** Images, audio and files: never stores inline data, only its URI or size. */
function mediaPart(p: Attrs): LlmPart {
  const inline = [p.inlineData, p.inline_data, p.input_audio].find(isObj) as Attrs | undefined;
  const file = [p.fileData, p.file_data].find(isObj) as Attrs | undefined;
  const source = isObj(p.source) ? p.source : undefined;
  const imageUrl = isObj(p.image_url) ? p.image_url.url : p.image_url;
  const oiImage = isObj(p.image) && isObj(p.image.image) ? p.image.image.url : undefined;
  const mime = strOf(
    p.mime_type ??
      p.mimeType ??
      p.media_type ??
      p.mediaType ??
      inline?.mimeType ??
      inline?.mime_type ??
      file?.mimeType ??
      file?.mime_type ??
      source?.media_type,
  );
  const uri = strOf(
    p.uri ?? p.url ?? imageUrl ?? oiImage ?? file?.fileUri ?? file?.file_uri ?? source?.url ?? p.file_id ?? (typeof p.image === 'string' ? p.image : undefined),
  );
  const data = inline?.data ?? source?.data ?? p.data ?? (p.type === 'blob' ? p.content : undefined);
  const type = typeof p.type === 'string' ? p.type.replace(/^input_/, '').replace(/_url$/, '') : '';
  const modality = strOf(p.modality) ?? (mime ? mime.split('/')[0] : type || 'file');
  const part: Extract<LlmPart, { type: 'media' }> = { type: 'media' };
  if (mime) part.mime = mime.slice(0, 100);
  if (uri && !uri.startsWith('data:')) part.uri = uri.slice(0, 2000);
  else if (uri) part.text = `inline ${modality} (${sizeLabel(uri.length * 0.75)})`;
  else if (typeof data === 'string' && data) part.text = `inline ${modality} (${sizeLabel(data.length * 0.75)})`;
  else part.text = modality;
  return part;
}

function looksLikeBlocks(v: unknown): v is unknown[] {
  return (
    Array.isArray(v) &&
    v.length > 0 &&
    v.every((x) => isObj(x) && (typeof x.type === 'string' || 'functionCall' in x || 'functionResponse' in x || 'inlineData' in x || 'message_content' in x))
  );
}

function addContent(msg: LlmMessage, v: unknown, depth: number): void {
  if (v === undefined || v === null || v === '') return;
  if (typeof v === 'string') {
    const t = v.trimStart();
    if (t.startsWith('[')) {
      const parsed = json(v);
      if (looksLikeBlocks(parsed)) {
        for (const p of parsed) addPart(msg, p, depth + 1);
        return;
      }
    }
    msg.parts.push({ type: 'text', text: v });
    return;
  }
  if (Array.isArray(v)) {
    for (const p of v) addPart(msg, p, depth + 1);
    return;
  }
  addPart(msg, v, depth + 1);
}

function addPart(msg: LlmMessage, raw: unknown, depth: number): void {
  if (raw === undefined || raw === null || raw === '') return;
  if (typeof raw !== 'object') {
    msg.parts.push({ type: 'text', text: String(raw) });
    return;
  }
  if (depth > MAX_DEPTH) {
    msg.parts.push({ type: 'text', text: text(raw) ?? '' });
    return;
  }
  if (Array.isArray(raw)) {
    for (const x of raw) addPart(msg, x, depth + 1);
    return;
  }
  let p = raw as Attrs;
  if (isObj(p.message_content)) p = p.message_content;
  const fc = [p.functionCall, p.function_call].find(isObj) as Attrs | undefined;
  if (fc) {
    msg.parts.push(toolCallPart(fc.id ?? p.id, fc.name, fc.args ?? fc.arguments));
    return;
  }
  const fr = [p.functionResponse, p.function_response].find(isObj) as Attrs | undefined;
  if (fr) {
    msg.parts.push({ type: 'tool_result', id: strOf(fr.id), name: strOf(fr.name), text: payloadText(fr.response) });
    return;
  }
  if (isObj(p.inlineData) || isObj(p.inline_data) || isObj(p.fileData) || isObj(p.file_data)) {
    msg.parts.push(mediaPart(p));
    return;
  }
  const type = typeof p.type === 'string' ? p.type.toLowerCase().replace(/-/g, '_') : '';
  const fn = isObj(p.function) ? p.function : undefined;
  switch (type) {
    case 'tool_call':
    case 'tool_use':
    case 'function_call':
    case 'server_tool_use':
      msg.parts.push(toolCallPart(p.id ?? p.toolCallId ?? p.call_id, p.name ?? p.toolName ?? fn?.name, p.arguments ?? p.input ?? p.args ?? fn?.arguments));
      return;
    case 'tool_call_response':
    case 'tool_result':
    case 'function_call_output':
    case 'function_response': {
      const part: Extract<LlmPart, { type: 'tool_result' }> = {
        type: 'tool_result',
        text: payloadText(p.response ?? p.content ?? p.result ?? p.output),
      };
      const id = strOf(p.id ?? p.tool_use_id ?? p.toolCallId ?? p.call_id);
      const name = strOf(p.name ?? p.toolName);
      if (id) part.id = id;
      if (name) part.name = name;
      if (p.is_error === true || p.isError === true) part.isError = true;
      msg.parts.push(part);
      return;
    }
    case 'reasoning':
    case 'thinking': {
      const t = payloadText(p.content ?? p.text ?? p.thinking ?? p.summary);
      if (t) msg.parts.push({ type: 'reasoning', text: t });
      return;
    }
    case 'redacted_thinking':
      msg.parts.push({ type: 'reasoning', text: '[redacted reasoning]' });
      return;
    case 'refusal':
      msg.parts.push({ type: 'text', text: strOf(p.refusal ?? p.text ?? p.content) ?? '' });
      msg.finishReason ??= 'refusal';
      return;
    case 'image':
    case 'image_url':
    case 'input_image':
    case 'blob':
    case 'file':
    case 'uri':
    case 'input_audio':
    case 'audio':
    case 'video':
    case 'document':
    case 'input_file':
      msg.parts.push(mediaPart(p));
      return;
  }
  const t = p.text ?? p.content;
  if (typeof t === 'string') msg.parts.push({ type: 'text', text: t });
  else if (isObj(t) && typeof t.value === 'string') msg.parts.push({ type: 'text', text: t.value });
  else if (t !== undefined && t !== null) addContent(msg, t, depth + 1);
  else msg.parts.push({ type: 'text', text: text(p) ?? '' });
}

/** One message in any of the supported shapes (GenAI parts, OpenAI, Anthropic, Gemini, Vercel, OpenInference). */
export function normalizeMessage(raw: unknown, fallbackRole: string): LlmMessage | null {
  const m = json(raw);
  if (m === undefined || m === null || m === '') return null;
  if (typeof m !== 'object' || Array.isArray(m)) {
    const msg: LlmMessage = { role: fallbackRole, parts: [] };
    addContent(msg, m, 0);
    return msg.parts.length ? msg : null;
  }
  let o = m as Attrs;
  const outerFinish = o.finish_reason ?? o.finishReason;
  const inner = o.role === undefined ? json(o.message) : undefined;
  if (isObj(inner)) o = inner;
  else if (o.role === undefined && isObj(o.content) && ('parts' in o.content || 'role' in o.content)) o = o.content;
  else if (o.role === undefined && typeof o.type === 'string' && o.type !== 'message' && o.type !== 'text') {
    const msg: LlmMessage = { role: /output|result|response/.test(o.type) ? 'tool' : 'assistant', parts: [] };
    addPart(msg, o, 0);
    return msg.parts.length ? msg : null;
  }
  const msg: LlmMessage = { role: roleOf(o.role ?? o.author, fallbackRole), parts: [] };
  const name = strOf(o.name);
  if (name) msg.name = name.slice(0, 200);
  const finish = outerFinish ?? o.finish_reason ?? o.finishReason ?? o.stop_reason;
  if (typeof finish === 'string' && finish) msg.finishReason = finish.toLowerCase();
  addContent(msg, o.parts ?? o.content ?? o.contents ?? o.text, 0);
  if (typeof o.refusal === 'string' && o.refusal) {
    msg.parts.push({ type: 'text', text: o.refusal });
    msg.finishReason ??= 'refusal';
  }
  for (let tc of listOf(o.tool_calls ?? o.toolCalls)) {
    if (isObj(tc) && isObj(tc.tool_call)) tc = tc.tool_call;
    if (!isObj(tc)) continue;
    const fn = isObj(tc.function) ? tc.function : tc;
    msg.parts.push(toolCallPart(tc.id ?? tc.toolCallId, fn.name ?? tc.toolName, fn.arguments ?? tc.args ?? tc.input));
  }
  if (isObj(o.function_call)) msg.parts.push(toolCallPart(undefined, o.function_call.name, o.function_call.arguments));
  if (msg.role === 'tool' && msg.parts.every((p) => p.type === 'text')) {
    const part: Extract<LlmPart, { type: 'tool_result' }> = { type: 'tool_result', text: msg.parts.map((p) => (p as { text: string }).text).join('\n') };
    const id = strOf(o.tool_call_id ?? o.toolCallId ?? o.id);
    if (id) part.id = id;
    if (msg.name) part.name = msg.name;
    msg.parts = [part];
  }
  return msg.parts.length ? msg : null;
}

function messageList(v: unknown, fallbackRole: string): LlmMessage[] | null {
  const p = json(v);
  const list = Array.isArray(p) ? p : isObj(p) && Array.isArray(p.messages) ? p.messages : null;
  if (!list) return null;
  const out: LlmMessage[] = [];
  for (const item of list) {
    const m = normalizeMessage(item, fallbackRole);
    if (m) out.push(m);
  }
  return out.length ? out : null;
}

/** Flat dotted keys of an indexed slot → nested objects (numeric segments become arrays). */
function unflatten(slot: Attrs): Attrs {
  const root: Attrs = {};
  for (const [key, value] of Object.entries(slot)) {
    if (unsafeKey(key)) continue;
    const segs = key.split('.');
    let cur: Attrs = root;
    for (let i = 0; i < segs.length - 1; i++) {
      const next = cur[segs[i]];
      if (next === null || typeof next !== 'object') cur[segs[i]] = /^\d+$/.test(segs[i + 1]) ? [] : {};
      cur = cur[segs[i]] as Attrs;
    }
    cur[segs[segs.length - 1]] = value;
  }
  return root;
}

function slotValue(slot: Attrs): unknown {
  const keys = Object.keys(slot);
  return keys.length === 1 && keys[0] === 'value' ? slot.value : unflatten(slot);
}

function indexedMessages(a: Attrs, prefix: string, fallbackRole: string, keys: string[]): LlmMessage[] | null {
  const out: LlmMessage[] = [];
  for (const slot of indexed(a, prefix, keys)) {
    const m = normalizeMessage(slotValue(slot), fallbackRole);
    if (m) out.push(m);
  }
  return out.length ? out : null;
}

function systemMessage(v: unknown): LlmMessage | null {
  const p = json(v);
  if (p === undefined || p === null || p === '') return null;
  const msg: LlmMessage = { role: 'system', parts: [] };
  addContent(msg, isObj(p) && 'parts' in p ? p.parts : p, 0);
  return msg.parts.length ? msg : null;
}

type RawEvent = SpanInput['events'][number];

function eventBody(e: RawEvent): unknown {
  const c = json(e.attributes['gen_ai.event.content']);
  if (c !== undefined && c !== null && c !== '') return c;
  const rest: Attrs = {};
  for (const [k, v] of Object.entries(e.attributes)) if (k !== 'gen_ai.system' && k !== 'gen_ai.provider.name' && k !== '__proto__') rest[k] = v;
  return rest;
}

function eventMessages(events: RawEvent[], which: 'input' | 'output'): LlmMessage[] | null {
  const out: LlmMessage[] = [];
  for (const e of events) {
    if (e.name === (which === 'input' ? 'gen_ai.content.prompt' : 'gen_ai.content.completion')) {
      const v = e.attributes[which === 'input' ? 'gen_ai.prompt' : 'gen_ai.completion'];
      const list = messageList(v, which === 'input' ? 'user' : 'assistant');
      if (list) return list;
      const m = normalizeMessage(v, which === 'input' ? 'user' : 'assistant');
      if (m) out.push(m);
      continue;
    }
    const role = which === 'input' ? EVENT_ROLES[e.name] : e.name === 'gen_ai.choice' ? 'assistant' : undefined;
    if (!role) continue;
    const m = normalizeMessage(eventBody(e), role);
    if (m) out.push(m);
  }
  return out.length ? out : null;
}

/** Request payloads (input.value / traceloop.entity.input) of OpenAI, Anthropic, Gemini and Responses calls. */
function requestMessages(v: unknown, fallbackRole: string): LlmMessage[] | null {
  const p = json(v);
  if (Array.isArray(p)) return messageList(p, fallbackRole);
  if (!isObj(p)) return null;
  const out: LlmMessage[] = [];
  const sys = systemMessage(p.system ?? p.instructions ?? p.system_instruction ?? p.systemInstruction);
  if (sys) out.push(sys);
  const list = p.messages ?? p.contents ?? (Array.isArray(p.input) ? p.input : undefined);
  if (Array.isArray(list)) {
    for (const item of list) {
      const m = normalizeMessage(item, fallbackRole);
      if (m) out.push(m);
    }
  }
  const prompt = p.prompt ?? (typeof p.input === 'string' ? p.input : undefined);
  if (typeof prompt === 'string' && prompt) out.push({ role: fallbackRole, parts: [{ type: 'text', text: prompt }] });
  return out.length ? out : null;
}

/** Response payloads: OpenAI choices, Gemini candidates, Responses output items, Anthropic messages. */
function responseMessages(v: unknown): LlmMessage[] | null {
  const p = json(v);
  if (Array.isArray(p)) return messageList(p, 'assistant');
  if (!isObj(p)) return null;
  const list = Array.isArray(p.choices) ? p.choices : Array.isArray(p.candidates) ? p.candidates : null;
  if (list) {
    const out = list.map((c) => normalizeMessage(c, 'assistant')).filter((m): m is LlmMessage => m !== null);
    return out.length ? out : null;
  }
  if (Array.isArray(p.output)) {
    const msg: LlmMessage = { role: 'assistant', parts: [] };
    for (const item of p.output) {
      if (isObj(item) && item.type === 'message') addContent(msg, item.content, 0);
      else addPart(msg, item, 0);
    }
    return msg.parts.length ? [msg] : null;
  }
  if (p.role !== undefined && p.content !== undefined) {
    const m = normalizeMessage(p, 'assistant');
    return m ? [m] : null;
  }
  if (Array.isArray(p.messages)) return messageList(p.messages, 'assistant');
  return null;
}

function vercelPrompt(a: Attrs): LlmMessage[] | null {
  const msgs = messageList(get(a, 'ai.prompt.messages'), 'user');
  if (msgs) return msgs;
  const p = json(get(a, 'ai.prompt'));
  if (isObj(p)) return requestMessages(p, 'user');
  if (typeof p === 'string' && p) return [{ role: 'user', parts: [{ type: 'text', text: p }] }];
  return null;
}

function vercelResponse(a: Attrs): LlmMessage[] | null {
  const msg: LlmMessage = { role: 'assistant', parts: [] };
  const t = get(a, 'ai.response.text');
  if (typeof t === 'string' && t) msg.parts.push({ type: 'text', text: t });
  const obj = get(a, 'ai.response.object');
  if (obj !== undefined) msg.parts.push({ type: 'text', text: typeof obj === 'string' ? obj : (text(obj) ?? '') });
  for (const tc of listOf(get(a, 'ai.response.toolCalls'))) {
    if (isObj(tc)) msg.parts.push(toolCallPart(tc.toolCallId, tc.toolName, tc.args ?? tc.input));
  }
  const fr = str(a, 'ai.response.finishReason');
  if (fr) msg.finishReason = fr.toLowerCase();
  return msg.parts.length ? [msg] : null;
}

function conversationInput(a: Attrs, events: RawEvent[], keys: string[]): LlmMessage[] | null {
  let msgs =
    messageList(get(a, 'gen_ai.input.messages'), 'user') ??
    indexedMessages(a, 'gen_ai.prompt.', 'user', keys) ??
    indexedMessages(a, 'llm.input_messages.', 'user', keys) ??
    eventMessages(events, 'input') ??
    vercelPrompt(a);
  const sys = systemMessage(get(a, 'gen_ai.system_instructions'));
  if (sys && !msgs?.some((m) => m.role === 'system')) msgs = [sys, ...(msgs ?? [])];
  return msgs;
}

function conversationOutput(a: Attrs, events: RawEvent[], keys: string[]): LlmMessage[] | null {
  return (
    messageList(get(a, 'gen_ai.output.messages'), 'assistant') ??
    indexedMessages(a, 'gen_ai.completion.', 'assistant', keys) ??
    indexedMessages(a, 'llm.output_messages.', 'assistant', keys) ??
    eventMessages(events, 'output') ??
    vercelResponse(a)
  );
}

/**
 * Instrumentations record output messages only when content capture is on, and skip empty text: a completion slot
 * holding just a role or finish reason means the model answered with nothing, not that content was not captured.
 */
function outputRecorded(a: Attrs, keys: string[]): boolean {
  const p = json(get(a, 'gen_ai.output.messages'));
  return Array.isArray(p) || (isObj(p) && Array.isArray(p.messages)) || keys.some((k) => /^(?:gen_ai\.completion|llm\.output_messages)\.\d/.test(k));
}

/**
 * OpenLLMetry serializes entity inputs and outputs as JSON: a returned string arrives as `"…"`, function arguments as
 * `{"args": [...], "kwargs": {...}}`. Unwraps both, so a lone argument or a string result reads as itself.
 */
function entityIo(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (t.length > 1 && t.startsWith('"') && t.endsWith('"')) {
    try {
      const s: unknown = JSON.parse(t);
      return typeof s === 'string' ? s : v;
    } catch {
      return v;
    }
  }
  const p = json(t);
  if (!isObj(p) || !Array.isArray(p.args) || (p.kwargs !== undefined && !isObj(p.kwargs))) return v;
  const kwargs = isObj(p.kwargs) ? p.kwargs : {};
  const named = Object.keys(kwargs).length;
  if (p.args.length === 1 && !named) return p.args[0];
  if (!p.args.length && named) return kwargs;
  return v;
}

/** Inputs and outputs of agents, chains and tasks: chat messages when they look like them, else text. */
function genericIo(v: unknown, role: 'input' | 'output'): LlmMessage[] | null {
  if (v === undefined || v === null || v === '') return null;
  const p = json(v);
  if (isObj(p) && Array.isArray(p.messages)) {
    const msgs = messageList(p.messages, role === 'input' ? 'user' : 'assistant');
    if (msgs) return msgs;
  }
  return [{ role, parts: [{ type: 'text', text: typeof v === 'string' ? v : (text(v) ?? '') }] }];
}

// ------------------------------------------------------------------------------------------ documents, tools, params

function doc(v: unknown): LlmDocument | null {
  const parsed = json(v);
  if (typeof parsed === 'string') return parsed ? { content: parsed } : null;
  if (!isObj(parsed)) return null;
  const o: Attrs = isObj(parsed.document) ? parsed.document : parsed;
  const d: LlmDocument = {};
  const id = strOf(o.id ?? o.document_id ?? o.doc_id);
  if (id) d.id = id.slice(0, 200);
  const content = o.content ?? o.text ?? o.page_content ?? o.pageContent;
  if (content !== undefined && content !== null) d.content = typeof content === 'string' ? content : (text(content) ?? '');
  const score = num(o.score ?? o.relevance_score ?? o.similarity);
  if (score !== null) d.score = score;
  const md = json(o.metadata);
  if (md !== undefined && md !== null && md !== '') d.metadata = md;
  return Object.keys(d).length ? d : null;
}

function documents(a: Attrs, prefix: string, keys: string[]): LlmDocument[] | null {
  const out: LlmDocument[] = [];
  for (const slot of indexed(a, prefix, keys)) {
    const d = doc(slotValue(slot));
    if (d) out.push(d);
  }
  return out.length ? out : null;
}

function docList(v: unknown): LlmDocument[] | null {
  const p = json(v);
  const list = Array.isArray(p) ? p : isObj(p) && Array.isArray(p.documents) ? p.documents : null;
  if (!list) return null;
  const out = list.map(doc).filter((d): d is LlmDocument => d !== null);
  return out.length ? out : null;
}

function toolDefinitions(a: Attrs, keys: string[]): LlmToolDefinition[] | undefined {
  const out: LlmToolDefinition[] = [];
  const add = (d: unknown) => {
    let o = json(d);
    if (isObj(o) && isObj(o.tool)) o = json(o.tool.json_schema) ?? o.tool;
    if (isObj(o) && isObj(o.function)) o = o.function;
    if (!isObj(o)) return;
    const name = strOf(o.name);
    if (!name) return;
    const def: LlmToolDefinition = { name: name.slice(0, 200) };
    const description = strOf(o.description);
    if (description) def.description = description.slice(0, 2000);
    const parameters = json(o.parameters ?? o.input_schema ?? o.inputSchema);
    if (parameters !== undefined && parameters !== null && parameters !== '') def.parameters = parameters;
    out.push(def);
  };
  const defs = json(get(a, 'gen_ai.tool.definitions', 'ai.prompt.tools', 'llm.tools'));
  if (Array.isArray(defs)) defs.forEach(add);
  else {
    for (const slot of indexed(a, 'llm.request.functions.', keys)) add(slotValue(slot));
    for (const slot of indexed(a, 'llm.tools.', keys)) add(slotValue(slot));
  }
  return out.length ? out.slice(0, 64) : undefined;
}

const PARAM_SKIP = new Set(['model', 'messages', 'tools', 'functions', 'input', 'prompt', 'contents', 'system', 'instructions', 'stream_options']);
const MAX_PARAMS = 40;

function paramValue(v: unknown): unknown {
  if (typeof v === 'string') return v.slice(0, 500);
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  if (Array.isArray(v) && v.length <= 20 && v.every((x) => ['string', 'number', 'boolean'].includes(typeof x))) {
    return v.map((x) => (typeof x === 'string' ? x.slice(0, 200) : x));
  }
  return (text(v) ?? '').slice(0, 500);
}

function extractParams(a: Attrs, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let n = 0;
  const put = (k: string, v: unknown) => {
    if (v === undefined || v === null || v === '' || n >= MAX_PARAMS || unsafeKey(k) || k in out) return;
    out[k] = paramValue(v);
    n++;
  };
  for (const [k, v] of Object.entries(withPrefix(a, 'gen_ai.request.', keys))) {
    if (!PARAM_SKIP.has(k) && !k.startsWith('functions.')) put(k, v);
  }
  const inv = json(get(a, 'llm.invocation_parameters'));
  if (isObj(inv)) for (const [k, v] of Object.entries(inv)) if (!PARAM_SKIP.has(k)) put(k, v);
  for (const [k, v] of Object.entries(withPrefix(a, 'ai.settings.', keys))) put(k, v);
  put('response_format', get(a, 'gen_ai.openai.request.response_format'));
  put('output_type', get(a, 'gen_ai.output.type'));
  put('service_tier', get(a, 'gen_ai.openai.response.service_tier', 'gen_ai.openai.request.service_tier'));
  put('stream', get(a, 'llm.is_streaming'));
  put('top_k', get(a, 'llm.top_k', 'reranker.top_k'));
  put('frequency_penalty', get(a, 'llm.frequency_penalty'));
  put('presence_penalty', get(a, 'llm.presence_penalty'));
  put('response_id', get(a, 'gen_ai.response.id', 'ai.response.id'));
  put('agent', get(a, 'gen_ai.agent.name'));
  put('agent_id', get(a, 'gen_ai.agent.id'));
  put('tool_call_id', get(a, 'gen_ai.tool.call.id', 'ai.toolCall.id'));
  put('tool_description', get(a, 'gen_ai.tool.description', 'tool.description'));
  put('data_source', get(a, 'gen_ai.data_source.id'));
  const metadata = extractMetadata(a, keys);
  if (metadata) out.metadata = metadata;
  return out;
}

const MAX_METADATA = 30;
/** Association keys that already become the session and user of the span. */
const METADATA_SKIP = new Set(['session_id', 'conversation_id', 'user_id', 'sessionId', 'userId']);

/** User metadata: OpenLLMetry association properties, OpenInference `metadata`, Vercel AI SDK telemetry metadata. */
function extractMetadata(a: Attrs, keys: string[]): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  let n = 0;
  const add = (k: string, v: unknown) => {
    if (v === undefined || v === null || v === '' || n >= MAX_METADATA || METADATA_SKIP.has(k) || unsafeKey(k) || k in out) return;
    out[k] = paramValue(v);
    n++;
  };
  for (const [k, v] of Object.entries(withPrefix(a, 'traceloop.association.properties.', keys))) add(k, v);
  for (const [k, v] of Object.entries(withPrefix(a, 'ai.telemetry.metadata.', keys))) add(k, v);
  const md = json(get(a, 'metadata'));
  if (isObj(md)) for (const [k, v] of Object.entries(md)) add(k, v);
  return n ? out : null;
}

const JSON_MODE = /json_object|json_schema|application\/json|^json$/i;

function jsonExpected(a: Attrs, params: Record<string, unknown>): boolean {
  const values = [
    get(a, 'gen_ai.output.type'),
    get(a, 'gen_ai.openai.request.response_format', 'gen_ai.request.response_format'),
    params.response_format,
    params.response_mime_type,
    params.responseMimeType,
    params.generation_config,
  ];
  for (const v of values) {
    const s = typeof v === 'string' ? v : isObj(v) ? (text(v) ?? '') : '';
    if (s && JSON_MODE.test(s)) return true;
  }
  const output = str(a, 'ai.settings.output');
  if (output === 'object' || output === 'array') return true;
  return /\.(?:generate|stream)Object(?:\.|$)/.test(str(a, 'ai.operationId') ?? '');
}

function ttft(a: Attrs, raw: SpanInput): number | null {
  const ms = num(get(a, 'ai.response.msToFirstChunk', 'ai.stream.msToFirstChunk', 'llm.time_to_first_token_ms'));
  if (ms !== null && ms >= 0) return ms;
  const s = num(get(a, 'gen_ai.response.time_to_first_chunk', 'gen_ai.server.time_to_first_token', 'llm.response.time_to_first_token'));
  if (s !== null && s >= 0) return s * 1000;
  for (const e of raw.events) {
    if (/first.?(?:token|chunk)/i.test(e.name) || e.name === 'llm.content.completion.chunk') {
      const d = (e.timeUs - raw.startUs) / 1000;
      if (d >= 0) return d;
    }
  }
  return null;
}

function fingerprint(textValue: string): string {
  return textValue.slice(0, 500).replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
}

function templateInfo(a: Attrs, input: LlmMessage[] | null): LlmTemplateInfo | null {
  const name = str(a, 'traceloop.prompt.key', 'gen_ai.prompt.name', 'llm.prompt_template.name', 'prompt.name');
  const version = str(a, 'traceloop.prompt.version', 'llm.prompt_template.version', 'gen_ai.prompt.version', 'prompt.version');
  const template = get(a, 'traceloop.prompt.template', 'llm.prompt_template.template');
  let basis = typeof template === 'string' ? template : '';
  if (!name && !basis) {
    const system = input?.find((m) => m.role === 'system');
    basis = system ? system.parts.map((p) => ('text' in p && p.type === 'text' ? p.text : '')).join('\n') : '';
  }
  if (!name && !basis.trim()) return null;
  const fp = fingerprint(basis);
  const id = createHash('sha1')
    .update(`${name ?? ''}\u0000${version ?? ''}\u0000${fp}`)
    .digest('hex')
    .slice(0, 12);
  const label = name ?? basis.replace(/\s+/g, ' ').trim();
  return { id, name: (label.length > 80 ? `${label.slice(0, 79)}…` : label).slice(0, 200), version: version?.slice(0, 100) ?? null, named: Boolean(name) };
}

// ------------------------------------------------------------------------------------------ entry point

function clip(v: string | null | undefined, max: number): string | null {
  if (!v) return null;
  return v.length > max ? v.slice(0, max) : v;
}

export function extractLlm(raw: SpanInput, span: NormalizedSpan): LlmExtract {
  const details = raw.events.find((e) => e.name === 'gen_ai.client.inference.operation.details');
  const a: Attrs = details ? { ...details.attributes, ...raw.attributes } : raw.attributes;
  const res: Attrs = raw.resourceAttributes ?? {};
  const keys = Object.keys(a);

  const requestModel = str(a, 'gen_ai.request.model', 'llm.model_name', 'ai.model.id', 'embedding.model_name', 'reranker.model_name');
  const responseModel = str(a, 'gen_ai.response.model', 'ai.response.model');
  let inputTokens = count(
    a,
    'gen_ai.usage.input_tokens',
    'gen_ai.usage.prompt_tokens',
    'llm.token_count.prompt',
    'llm.usage.prompt_tokens',
    'ai.usage.promptTokens',
    'ai.usage.inputTokens',
  );
  const outputTokens = count(
    a,
    'gen_ai.usage.output_tokens',
    'gen_ai.usage.completion_tokens',
    'llm.token_count.completion',
    'llm.usage.completion_tokens',
    'ai.usage.completionTokens',
    'ai.usage.outputTokens',
  );
  const cacheReadTokens = count(
    a,
    'gen_ai.usage.cache_read.input_tokens',
    'gen_ai.usage.cache_read_input_tokens',
    'gen_ai.usage.cached_tokens',
    'gen_ai.usage.input_tokens_details.cached_tokens',
    'llm.token_count.prompt_details.cache_read',
    'llm.usage.cache_read_input_tokens',
    'ai.usage.cachedInputTokens',
  );
  const cacheWriteTokens = count(
    a,
    'gen_ai.usage.cache_creation.input_tokens',
    'gen_ai.usage.cache_creation_input_tokens',
    'llm.token_count.prompt_details.cache_write',
    'llm.usage.cache_creation_input_tokens',
  );
  const reasoningTokens = count(
    a,
    'gen_ai.usage.reasoning_tokens',
    'gen_ai.usage.output_tokens_details.reasoning_tokens',
    'llm.token_count.completion_details.reasoning',
    'llm.usage.reasoning_tokens',
    'ai.usage.reasoningTokens',
  );
  // Input tokens normally include cached tokens (OpenAI, GenAI conventions); Anthropic-style
  // reports exclude them, which shows when the cache counts exceed the input count.
  const cached = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  if (inputTokens !== null && cached > inputTokens) inputTokens = Math.min(MAX_TOKENS, inputTokens + cached);
  let totalTokens = count(a, 'llm.usage.total_tokens', 'llm.token_count.total', 'gen_ai.usage.total_tokens', 'ai.usage.totalTokens');
  // A reported total below input + output left out the cached tokens added above.
  const summed = inputTokens !== null || outputTokens !== null ? Math.min(MAX_TOKENS, (inputTokens ?? 0) + (outputTokens ?? 0)) : null;
  if (summed !== null && (totalTokens === null || totalTokens < summed)) totalTokens = summed;

  const kind = detectKind(a, Boolean(requestModel || responseModel) || inputTokens !== null || outputTokens !== null);
  // Embedding usage is often reported as a total only; it is all input.
  if (kind === 'embedding' && inputTokens === null && outputTokens === null && totalTokens !== null) inputTokens = totalTokens;
  const convention = detectConvention(a, keys);
  const toolName = clip(str(a, 'gen_ai.tool.name', 'tool.name', 'ai.toolCall.name') ?? (kind === 'tool' ? str(a, 'traceloop.entity.name') : null), 200);
  const name = clip(
    str(a, 'traceloop.entity.name') ?? (kind === 'agent' ? str(a, 'gen_ai.agent.name') : null) ?? (kind === 'tool' ? toolName : null) ?? span.name,
    300,
  ) as string;

  const params = extractParams(a, keys);
  const extra: LlmContentExtra = {};
  let input: LlmMessage[] | null = null;
  let output: LlmMessage[] | null = null;
  const ioIn = entityIo(get(a, 'input.value', 'traceloop.entity.input'));
  const ioOut = entityIo(get(a, 'output.value', 'traceloop.entity.output'));

  switch (kind) {
    case 'llm': {
      input = conversationInput(a, raw.events, keys) ?? requestMessages(ioIn, 'user') ?? genericIo(ioIn, 'input');
      if (input?.length === 1 && input[0].role === 'input') input[0].role = 'user';
      output = conversationOutput(a, raw.events, keys) ?? responseMessages(ioOut) ?? genericIo(ioOut, 'output') ?? (outputRecorded(a, keys) ? [] : null);
      if (output?.length === 1 && output[0].role === 'output') output[0].role = 'assistant';
      const tools = toolDefinitions(a, keys);
      if (tools) extra.tools = tools;
      break;
    }
    case 'tool': {
      const args = get(a, 'gen_ai.tool.call.arguments', 'ai.toolCall.args') ?? ioIn;
      const result = get(a, 'gen_ai.tool.call.result', 'ai.toolCall.result') ?? ioOut;
      const callId = get(a, 'gen_ai.tool.call.id', 'ai.toolCall.id');
      if (args !== undefined) input = [{ role: 'input', parts: [toolCallPart(callId, toolName ?? name, args)] }];
      if (result !== undefined) {
        const part: Extract<LlmPart, { type: 'tool_result' }> = { type: 'tool_result', text: payloadText(json(result)) };
        if (toolName) part.name = toolName;
        output = [{ role: 'output', parts: [part] }];
      }
      break;
    }
    case 'retrieval':
    case 'reranker': {
      const query = get(a, 'reranker.query', 'gen_ai.retrieval.query.text') ?? ioIn;
      if (query !== undefined) extra.query = typeof query === 'string' ? query : (text(query) ?? '');
      const docs =
        documents(a, 'reranker.output_documents.', keys) ??
        documents(a, 'retrieval.documents.', keys) ??
        documents(a, 'reranker.input_documents.', keys) ??
        docList(get(a, 'gen_ai.retrieval.documents')) ??
        docList(ioOut);
      if (docs) extra.documents = docs;
      else output = genericIo(ioOut, 'output');
      const inputDocs = indexed(a, 'reranker.input_documents.', keys).length;
      if (inputDocs) params.input_documents ??= inputDocs;
      break;
    }
    case 'embedding': {
      const inputs: string[] = [];
      for (const slot of indexed(a, 'embedding.embeddings.', keys)) {
        const t = slot['embedding.text'];
        if (typeof t === 'string') inputs.push(t);
      }
      if (!inputs.length) {
        for (const m of conversationInput(a, raw.events, keys) ?? []) {
          const t = m.parts.map((p) => ('text' in p && p.text) || '').join('\n');
          if (t) inputs.push(t);
        }
      }
      if (!inputs.length) {
        const v = json(ioIn);
        const list = isObj(v) ? json(v.input) : v;
        for (const x of Array.isArray(list) ? list : list !== undefined && list !== null ? [list] : []) {
          const t = typeof x === 'string' ? x : text(x);
          if (t) inputs.push(t);
        }
      }
      if (inputs.length) extra.inputs = inputs;
      break;
    }
    default: {
      input = conversationInput(a, raw.events, keys) ?? genericIo(ioIn, 'input');
      output = conversationOutput(a, raw.events, keys) ?? genericIo(ioOut, 'output');
    }
  }

  const tplText = get(a, 'traceloop.prompt.template', 'llm.prompt_template.template');
  if (typeof tplText === 'string' && tplText) extra.template = tplText;
  let variables = json(get(a, 'llm.prompt_template.variables', 'traceloop.prompt.template_variables'));
  if (!isObj(variables)) {
    const flat = withPrefix(a, 'traceloop.prompt.template_variables.', keys);
    variables = Object.keys(flat).length ? flat : undefined;
  }
  if (isObj(variables)) extra.variables = variables;

  const finishReasons = new Set<string>();
  for (const r of strArray(
    get(a, 'gen_ai.response.finish_reasons', 'gen_ai.response.finish_reason', 'ai.response.finishReason', 'llm.response.finish_reason'),
  )) {
    finishReasons.add(r.toLowerCase().slice(0, 60));
  }
  for (const m of output ?? []) if (m.finishReason) finishReasons.add(m.finishReason.slice(0, 60));

  const status = span.status === 'error' ? 'error' : 'ok';
  const explicitApp = str(a, 'ml_app', 'ml.app') ?? str(res, 'ml_app', 'ml.app') ?? str(a, 'traceloop.workflow.name') ?? str(res, 'openinference.project.name');
  const mlApp = explicitApp ?? span.service;

  return {
    convention,
    kind,
    operation: (str(a, 'gen_ai.operation.name', 'llm.request.type') ?? DEFAULT_OPERATION[kind]).toLowerCase().slice(0, 60),
    name,
    provider: clip(normalizeProvider(str(a, 'gen_ai.provider.name', 'gen_ai.system', 'llm.provider', 'llm.system', 'ai.model.provider')), 100),
    requestModel: clip(requestModel, 200),
    responseModel: clip(responseModel, 200),
    model: normalizeModel(responseModel ?? requestModel),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
    reportedCostUsd: (() => {
      const c = num(get(a, 'gen_ai.usage.cost', 'llm.cost.total', 'gen_ai.usage.cost_usd'));
      return c !== null && c >= 0 && c < 1e6 ? c : null;
    })(),
    ttftMs: ttft(a, raw),
    finishReasons: [...finishReasons].slice(0, 10),
    sessionId: clip(
      str(
        a,
        'gen_ai.conversation.id',
        'session.id',
        'gen_ai.session.id',
        'traceloop.association.properties.session_id',
        'traceloop.association.properties.conversation_id',
        'ai.telemetry.metadata.sessionId',
        'langfuse.session.id',
      ) ?? str(res, 'session.id'),
      200,
    ),
    userId: clip(
      str(
        a,
        'user.id',
        'enduser.id',
        'gen_ai.user.id',
        'traceloop.association.properties.user_id',
        'ai.telemetry.metadata.userId',
        'langfuse.user.id',
        'llm.user',
      ),
      200,
    ),
    toolName,
    mlApp: mlApp.slice(0, 100),
    mlAppExplicit: explicitApp !== null,
    template: kind === 'llm' ? templateInfo(a, input) : null,
    params,
    input,
    output,
    extra,
    jsonExpected: kind === 'llm' && jsonExpected(a, params),
    status,
    errorType: status === 'error' ? clip(span.error?.type ?? str(a, 'error.type') ?? 'error', 200) : null,
    errorMessage: status === 'error' ? clip(span.error?.message || span.statusMessage || null, 2000) : null,
  };
}
