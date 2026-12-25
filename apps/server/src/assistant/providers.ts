// Model clients: OpenAI-compatible chat completions (OpenAI, Azure OpenAI, Ollama, vLLM, LM Studio,
// OpenRouter…), Anthropic messages, and the built-in deterministic model. All stream and call tools.
import type { AiProviderRef, AiProviderTestResult } from '../shared/assistant';
import { demoComplete, type DemoHints } from './demo-model';
import type { ResolvedProvider } from './settings';

export interface ModelToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** assistant: tools requested in this turn. */
  toolCalls?: ModelToolCall[];
  /** tool: the call answered. */
  toolCallId?: string;
  toolName?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface CompletionRequest {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** Ask for a single JSON object as the answer. */
  json?: boolean;
  maxTokens?: number;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  /** Context for the built-in model (ignored by real models). */
  hints?: DemoHints;
}

export interface CompletionResult {
  text: string;
  toolCalls: ModelToolCall[];
  tokensIn: number;
  tokensOut: number;
  finishReason: string | null;
}

export interface ModelClient {
  ref: AiProviderRef;
  external: boolean;
  complete(req: CompletionRequest): Promise<CompletionResult>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

const DEFAULT_TIMEOUT_MS = 90_000;

export const estimateTokens = (text: string) => Math.ceil(text.length / 4);

function messagesTokens(messages: ChatMessage[]): number {
  return messages.reduce((n, m) => n + estimateTokens(m.content) + (m.toolCalls ? estimateTokens(JSON.stringify(m.toolCalls)) : 0) + 4, 0);
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return { _invalid: raw.slice(0, 500) };
  }
}

function errorText(status: number, body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    const m = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message);
    if (m) return `${status}: ${m}`;
  } catch {
    // not JSON
  }
  return `${status}: ${body.slice(0, 300) || 'request failed'}`;
}

/** Reads a Server-Sent Events body, calling `onEvent(event, data)` per message. */
async function readSse(res: Response, onEvent: (event: string, data: string) => void): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let event = '';
  let data: string[] = [];
  const flush = () => {
    if (data.length) onEvent(event || 'message', data.join('\n'));
    event = '';
    data = [];
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!line) flush();
      else if (line.startsWith(':')) continue;
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  if (buf.trim().startsWith('data:')) data.push(buf.trim().slice(5).trim());
  flush();
}

function withTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function post(url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<Response> {
  try {
    return await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  } catch (err) {
    if (signal.aborted) throw new ProviderError(signal.reason instanceof Error && signal.reason.name === 'TimeoutError' ? 'The model did not answer in time' : 'Request cancelled');
    throw new ProviderError(`Could not reach the model: ${(err as Error).cause instanceof Error ? ((err as Error).cause as Error).message : (err as Error).message}`);
  }
}

// ------------------------------------------------------------------------------------------ OpenAI-compatible

type OpenAiMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };

function toOpenAi(messages: ChatMessage[]): OpenAiMessage[] {
  return messages.map((m): OpenAiMessage => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content };
    if (m.role === 'assistant') {
      return m.toolCalls?.length
        ? { role: 'assistant', content: m.content || null, tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
        : { role: 'assistant', content: m.content };
    }
    return { role: m.role, content: m.content };
  });
}

export function openAiHeaders(p: ResolvedProvider): Record<string, string> {
  if (p.options.apiVersion) return p.apiKey ? { 'api-key': p.apiKey } : {};
  return p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {};
}

export function openAiUrl(p: ResolvedProvider, path: string): string {
  return `${p.baseUrl}${path}${p.options.apiVersion ? `?api-version=${encodeURIComponent(p.options.apiVersion)}` : ''}`;
}

interface OpenAiChunk {
  choices?: Array<{
    delta?: { content?: string | null; tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }> };
    message?: { content?: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
  error?: { message?: string };
}

function openAiClient(p: ResolvedProvider): ModelClient {
  const complete = async (req: CompletionRequest, includeUsage = true): Promise<CompletionResult> => {
    const signal = withTimeout(req.signal, p.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const body: Record<string, unknown> = {
      model: p.ref.model,
      messages: toOpenAi(req.messages),
      stream: true,
      ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      ...(req.tools?.length ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })) } : {}),
      ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      ...((req.maxTokens ?? p.options.maxTokens) ? { max_tokens: req.maxTokens ?? p.options.maxTokens } : {}),
      ...(p.options.temperature !== null && p.options.temperature !== undefined ? { temperature: p.options.temperature } : {}),
    };
    const res = await post(openAiUrl(p, '/chat/completions'), openAiHeaders(p), body, signal);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      // Some compatible servers reject stream_options; retry once without it.
      if (res.status === 400 && includeUsage && /stream_options|include_usage/i.test(text)) return complete(req, false);
      throw new ProviderError(errorText(res.status, text), res.status);
    }
    let text = '';
    let finishReason: string | null = null;
    let tokensIn = 0;
    let tokensOut = 0;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const take = (chunk: OpenAiChunk) => {
      if (chunk.error?.message) throw new ProviderError(chunk.error.message);
      if (chunk.usage) {
        tokensIn = chunk.usage.prompt_tokens ?? tokensIn;
        tokensOut = chunk.usage.completion_tokens ?? tokensOut;
      }
      for (const choice of chunk.choices ?? []) {
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const d = choice.delta;
        if (d?.content) {
          text += d.content;
          req.onDelta?.(d.content);
        }
        for (const tc of d?.tool_calls ?? []) {
          const i = tc.index ?? calls.size;
          const cur = calls.get(i) ?? { id: '', name: '', args: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (tc.function?.arguments) cur.args += tc.function.arguments;
          calls.set(i, cur);
        }
        // Non-streaming servers answer with a whole message.
        const m = choice.message;
        if (m?.content) {
          text += m.content;
          req.onDelta?.(m.content);
        }
        for (const [i, tc] of (m?.tool_calls ?? []).entries()) calls.set(i, { id: tc.id, name: tc.function.name, args: tc.function.arguments });
      }
    };
    if ((res.headers.get('content-type') ?? '').includes('application/json')) {
      take((await res.json()) as OpenAiChunk);
    } else {
      await readSse(res, (_event, data) => {
        if (data === '[DONE]') return;
        let chunk: OpenAiChunk;
        try {
          chunk = JSON.parse(data) as OpenAiChunk;
        } catch {
          return;
        }
        take(chunk);
      });
    }
    const toolCalls = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, c]) => c.name)
      .map(([i, c]) => ({ id: c.id || `call_${i}`, name: c.name, args: parseArgs(c.args) }));
    return {
      text,
      toolCalls,
      tokensIn: tokensIn || messagesTokens(req.messages),
      tokensOut: tokensOut || estimateTokens(text) + (toolCalls.length ? estimateTokens(JSON.stringify(toolCalls)) : 0),
      finishReason,
    };
  };
  return { ref: p.ref, external: true, complete: (req) => complete(req) };
}

// ------------------------------------------------------------------------------------------ Anthropic

type AnthropicBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicBlock[];
}

function toAnthropic(messages: ChatMessage[]): { system: string; messages: AnthropicMessage[] } {
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const out: AnthropicMessage[] = [];
  const push = (role: 'user' | 'assistant', blocks: AnthropicBlock[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') push('user', [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content }]);
    else if (m.role === 'assistant') {
      push('assistant', [
        ...(m.content.trim() ? [{ type: 'text' as const, text: m.content }] : []),
        ...(m.toolCalls ?? []).map((c) => ({ type: 'tool_use' as const, id: c.id, name: c.name, input: c.args })),
      ]);
    } else push('user', [{ type: 'text', text: m.content || '.' }]);
  }
  return { system, messages: out };
}

export function anthropicUrl(p: ResolvedProvider, path: string): string {
  return /\/v1$/.test(p.baseUrl) ? `${p.baseUrl}${path}` : `${p.baseUrl}/v1${path}`;
}

export function anthropicHeaders(p: ResolvedProvider): Record<string, string> {
  return { 'anthropic-version': '2023-06-01', ...(p.apiKey ? { 'x-api-key': p.apiKey } : {}) };
}

interface AnthropicEvent {
  type: string;
  message?: { usage?: { input_tokens?: number; output_tokens?: number } };
  index?: number;
  content_block?: { type: string; id?: string; name?: string; text?: string; input?: Record<string, unknown> };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string | null };
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
  stop_reason?: string | null;
}

function anthropicClient(p: ResolvedProvider): ModelClient {
  return {
    ref: p.ref,
    external: true,
    async complete(req) {
      const signal = withTimeout(req.signal, p.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const { system, messages } = toAnthropic(req.messages);
      const body: Record<string, unknown> = {
        model: p.ref.model,
        max_tokens: req.maxTokens ?? p.options.maxTokens ?? 2048,
        stream: true,
        messages,
        ...(system || req.json ? { system: `${system}${req.json ? '\n\nRespond with one JSON object only, no prose and no code fences.' : ''}`.trim() } : {}),
        ...(req.tools?.length ? { tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) } : {}),
        ...(p.options.temperature !== null && p.options.temperature !== undefined ? { temperature: p.options.temperature } : {}),
      };
      const res = await post(anthropicUrl(p, '/messages'), anthropicHeaders(p), body, signal);
      if (!res.ok) throw new ProviderError(errorText(res.status, await res.text().catch(() => '')), res.status);
      let text = '';
      let tokensIn = 0;
      let tokensOut = 0;
      let finishReason: string | null = null;
      const blocks = new Map<number, { type: string; id: string; name: string; json: string }>();
      const handle = (e: AnthropicEvent) => {
        switch (e.type) {
          case 'message_start':
            tokensIn = e.message?.usage?.input_tokens ?? tokensIn;
            tokensOut = e.message?.usage?.output_tokens ?? tokensOut;
            break;
          case 'content_block_start': {
            const b = e.content_block;
            if (!b) break;
            blocks.set(e.index ?? blocks.size, { type: b.type, id: b.id ?? '', name: b.name ?? '', json: '' });
            if (b.type === 'text' && b.text) {
              text += b.text;
              req.onDelta?.(b.text);
            }
            break;
          }
          case 'content_block_delta': {
            const d = e.delta;
            if (d?.type === 'text_delta' && d.text) {
              text += d.text;
              req.onDelta?.(d.text);
            } else if (d?.type === 'input_json_delta' && d.partial_json) {
              const b = blocks.get(e.index ?? 0);
              if (b) b.json += d.partial_json;
            }
            break;
          }
          case 'message_delta':
            if (e.delta?.stop_reason) finishReason = e.delta.stop_reason;
            if (e.usage?.output_tokens !== undefined) tokensOut = e.usage.output_tokens;
            if (e.usage?.input_tokens) tokensIn = e.usage.input_tokens;
            break;
          case 'error':
            throw new ProviderError(e.error?.message ?? 'The model returned an error');
          case 'message': {
            // Non-streaming response.
            for (const [i, c] of (e.content ?? []).entries()) {
              if (c.type === 'text' && c.text) {
                text += c.text;
                req.onDelta?.(c.text);
              } else if (c.type === 'tool_use') blocks.set(i, { type: 'tool_use', id: c.id ?? '', name: c.name ?? '', json: JSON.stringify(c.input ?? {}) });
            }
            finishReason = e.stop_reason ?? null;
            tokensIn = e.usage?.input_tokens ?? tokensIn;
            tokensOut = e.usage?.output_tokens ?? tokensOut;
            break;
          }
        }
      };
      if ((res.headers.get('content-type') ?? '').includes('application/json')) handle((await res.json()) as AnthropicEvent);
      else {
        await readSse(res, (event, data) => {
          let e: AnthropicEvent;
          try {
            e = JSON.parse(data) as AnthropicEvent;
          } catch {
            return;
          }
          handle({ ...e, type: e.type ?? event });
        });
      }
      const toolCalls = [...blocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .filter(([, b]) => b.type === 'tool_use' && b.name)
        .map(([i, b]) => ({ id: b.id || `toolu_${i}`, name: b.name, args: parseArgs(b.json) }));
      return {
        text,
        toolCalls,
        tokensIn: tokensIn || messagesTokens(req.messages),
        tokensOut: tokensOut || estimateTokens(text),
        finishReason,
      };
    },
  };
}

// ------------------------------------------------------------------------------------------ built-in

function demoClient(p: ResolvedProvider): ModelClient {
  return {
    ref: p.ref,
    external: false,
    async complete(req) {
      const out = demoComplete(req.messages, req.tools ?? [], req.hints ?? {}, Boolean(req.json));
      if (out.text && req.onDelta) {
        // Stream in word chunks so the UI renders progressively.
        const parts = out.text.match(/\S+\s*/g) ?? [out.text];
        for (let i = 0; i < parts.length; i += 4) {
          if (req.signal?.aborted) throw new ProviderError('Request cancelled');
          req.onDelta(parts.slice(i, i + 4).join(''));
          await new Promise((r) => setTimeout(r, 6));
        }
      }
      return {
        text: out.text,
        toolCalls: out.toolCalls,
        tokensIn: messagesTokens(req.messages) + (req.tools?.length ? estimateTokens(JSON.stringify(req.tools)) : 0),
        tokensOut: estimateTokens(out.text) + (out.toolCalls.length ? estimateTokens(JSON.stringify(out.toolCalls)) : 0),
        finishReason: out.toolCalls.length ? 'tool_calls' : 'stop',
      };
    },
  };
}

export function modelClient(p: ResolvedProvider): ModelClient {
  if (p.kind === 'openai') return openAiClient(p);
  if (p.kind === 'anthropic') return anthropicClient(p);
  return demoClient(p);
}

/** Extracts the first JSON object from a model answer (tolerating code fences and prose). */
export function extractJson<T>(text: string): T | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const src = fenced ? fenced[1]! : text;
  const start = src.indexOf('{');
  const end = src.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(src.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

/** Lists model ids offered by a provider (GET /models). */
export async function listModels(p: ResolvedProvider, signal?: AbortSignal): Promise<string[]> {
  const s = withTimeout(signal, 15_000);
  const url = p.kind === 'anthropic' ? anthropicUrl(p, '/models') : openAiUrl(p, '/models');
  const headers = p.kind === 'anthropic' ? anthropicHeaders(p) : openAiHeaders(p);
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: s });
  } catch (err) {
    throw new ProviderError(`Could not reach the provider: ${(err as Error).message}`);
  }
  if (!res.ok) throw new ProviderError(errorText(res.status, await res.text().catch(() => '')), res.status);
  const body = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: string }>; models?: Array<{ name?: string; model?: string }> };
  const ids = [...(body.data ?? []).map((m) => m.id), ...(body.models ?? []).map((m) => m.model ?? m.name)].filter((v): v is string => Boolean(v));
  return [...new Set(ids)].sort();
}

/** Sends a tiny prompt with one tool to check the endpoint, the key, the model and tool calling. */
export async function testProvider(p: ResolvedProvider): Promise<AiProviderTestResult> {
  const started = Date.now();
  try {
    const out = await modelClient(p).complete({
      messages: [
        { role: 'system', content: 'You are a connectivity check. Call the opsvorn_ping tool once, then answer with the single word "pong".' },
        { role: 'user', content: 'Ping?' },
      ],
      tools: [{ name: 'opsvorn_ping', description: 'Connectivity check; takes no arguments.', parameters: { type: 'object', properties: {}, additionalProperties: false } }],
      maxTokens: 64,
      signal: AbortSignal.timeout(30_000),
    });
    return {
      ok: true,
      model: p.ref.model,
      latencyMs: Date.now() - started,
      reply: out.text.trim().slice(0, 200) || null,
      toolUse: out.toolCalls.some((c) => c.name === 'opsvorn_ping'),
      error: null,
    };
  } catch (err) {
    return { ok: false, model: p.ref.model, latencyMs: Date.now() - started, reply: null, toolUse: false, error: (err as Error).message.slice(0, 500) };
  }
}
