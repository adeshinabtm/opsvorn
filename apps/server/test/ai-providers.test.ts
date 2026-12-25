// Bring-your-own-model providers against fake OpenAI-compatible and Anthropic servers: CRUD with
// sealed keys, connection tests, model discovery, streamed tool-using chat, redaction of what
// leaves Opsvorn, refinement of investigations, queries and summaries, and provider failures.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatResponse } from '../src/assistant/chat';
import type {
  AiInvestigation,
  AiProviderInfo,
  AiProviderTestResult,
  AiQueryResult,
  AiSettingsView,
  AiStatus,
  AiStreamEvent,
  AiSummary,
  AiUsageReport,
} from '../src/shared/assistant';
import { writeLogs } from '../src/telemetry/logs/store';
import { bootApm, type Session } from './apm-fixtures';

interface Seen {
  path: string;
  headers: IncomingHttpHeaders;
  body: any;
}

interface Fake {
  url: string;
  seen: Seen[];
  close(): Promise<void>;
}

async function fakeServer(handle: (req: Seen, res: ServerResponse) => void): Promise<Fake> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const r: Seen = { path: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : null };
      seen.push(r);
      handle(r, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const sse = (res: ServerResponse, events: Array<{ event?: string; data: unknown }>) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`${e.event ? `event: ${e.event}\n` : ''}data: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}\n\n`);
  res.end();
};

// ------------------------------------------------------------------------------------------ fake OpenAI

const REFINED = {
  summary: 'The checkout deploy most likely broke card payments: errors started right after it.',
  hypotheses: [{ basedOn: 0, title: 'Payment provider timeouts after the checkout deploy', explanation: 'Timeouts dominate the error logs.', confidence: 0.82, category: 'errors' }],
};

const delta = (d: Record<string, unknown>, finish: string | null = null) => ({ data: { choices: [{ index: 0, delta: d, finish_reason: finish }] } });
const usage = (prompt: number, completion: number) => ({ data: { choices: [], usage: { prompt_tokens: prompt, completion_tokens: completion } } });
const DONE = { data: '[DONE]' };

function openAiHandler(r: Seen, res: ServerResponse) {
  if (r.path.endsWith('/models')) return json(res, 200, { data: [{ id: 'gpt-test' }, { id: 'gpt-4o' }] });
  const body = r.body;
  if (body.model === 'broken-model') return json(res, 500, { error: { message: 'model overloaded' } });
  const system = String(body.messages[0]?.content ?? '');
  if (body.tools?.some((t: any) => t.function.name === 'opsvorn_ping'))
    return sse(res, [delta({ role: 'assistant', content: 'pong' }), delta({ tool_calls: [{ index: 0, id: 'call_ping', type: 'function', function: { name: 'opsvorn_ping', arguments: '{}' } }] }, 'tool_calls'), usage(40, 6), DONE]);
  if (system.includes('root-cause analysis')) return sse(res, [delta({ content: JSON.stringify(REFINED) }, 'stop'), usage(300, 80), DONE]);
  if (system.includes('You translate questions'))
    return sse(res, [delta({ content: '{"query": "service:checkout status:error", "explanation": "Error logs from checkout.", "range": "1h"}' }, 'stop'), usage(90, 20), DONE]);
  if (body.messages.at(-1).role === 'tool')
    return sse(res, [delta({ content: 'Checkout is failing because the payment ' }), delta({ content: 'provider times out [1].' }, 'stop'), usage(200, 30), DONE]);
  // First step: one tool call whose arguments arrive in pieces.
  return sse(res, [
    delta({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'search_logs', arguments: '{"query":' } }] }),
    delta({ tool_calls: [{ index: 0, function: { arguments: '"service:checkout status:error"}' } }] }, 'tool_calls'),
    usage(150, 25),
    DONE,
  ]);
}

// ------------------------------------------------------------------------------------------ fake Anthropic

const HANDOFF = '## On-call handoff\n\nCheckout card payments failed overnight because the payment provider timed out [1]. Keep an eye on the error rate.';

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; json: string };

function anthropicStream(res: ServerResponse, blocks: Block[], stop: string, input: number, output: number) {
  const events: Array<{ event: string; data: unknown }> = [
    { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_1', usage: { input_tokens: input, output_tokens: 1 } } } },
    { event: 'ping', data: { type: 'ping' } },
  ];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } });
      for (const part of b.text.match(/[\s\S]{1,16}/g) ?? []) events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: part } } });
    } else {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } } });
      const half = Math.ceil(b.json.length / 2);
      for (const part of [b.json.slice(0, half), b.json.slice(half)])
        if (part) events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: part } } });
    }
    events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } });
  });
  events.push({ event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: output } } });
  events.push({ event: 'message_stop', data: { type: 'message_stop' } });
  sse(res, events);
}

function anthropicHandler(r: Seen, res: ServerResponse) {
  if (r.path === '/v1/models') return json(res, 200, { data: [{ id: 'claude-test', type: 'model' }] });
  const body = r.body;
  if (body.tools?.some((t: any) => t.name === 'opsvorn_ping'))
    return anthropicStream(res, [{ type: 'text', text: 'pong' }, { type: 'tool_use', id: 'toolu_ping', name: 'opsvorn_ping', json: '{}' }], 'tool_use', 30, 8);
  if (String(body.system ?? '').includes('on-call handoff')) return anthropicStream(res, [{ type: 'text', text: HANDOFF }], 'end_turn', 400, 60);
  const last = body.messages.at(-1);
  if (last.content.some((b: any) => b.type === 'tool_result'))
    return anthropicStream(res, [{ type: 'text', text: 'Card payments time out at the payment provider [1].' }], 'end_turn', 220, 18);
  return anthropicStream(res, [{ type: 'tool_use', id: 'toolu_1', name: 'search_logs', json: '{"query": "service:checkout status:error"}' }], 'tool_use', 120, 15);
}

// ------------------------------------------------------------------------------------------ setup

let s: Session;
let openai: Fake;
let anthropic: Fake;
let gpt: AiProviderInfo;
let claude: AiProviderInfo;
let alertId: number;

const SECRET = 'sk-live-4f9a8b7c6d5e4f3a2b1c';
const toolMessage = (r: Seen) => r.body.messages.find((m: any) => m.role === 'tool');

function streamEvents(body: string): AiStreamEvent[] {
  return body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as AiStreamEvent);
}

beforeAll(async () => {
  [openai, anthropic] = await Promise.all([fakeServer(openAiHandler), fakeServer(anthropicHandler)]);
  s = await bootApm();
  const now = Date.now();
  await writeLogs(
    s.opsvorn.ctx,
    Array.from({ length: 12 }, (_, i) => ({
      timestamp: now - (i + 1) * 30_000,
      status: 'error' as const,
      message: `charge failed for alice@example.com: provider timeout (token=${SECRET})`,
      service: 'checkout',
      host: 'web-1',
      env: 'prod',
      attributes: {},
      tags: {},
    })),
  );
  const service = await s.ok('POST', '/services', { body: { name: 'checkout' } });
  alertId = (await s.ok('POST', '/alerts', { body: { serviceId: service.id, summary: 'checkout error rate above 5%', severity: 'critical' } })).id;
});

afterAll(async () => {
  await s?.opsvorn.close();
  await Promise.all([openai?.close(), anthropic?.close()]);
});

// ------------------------------------------------------------------------------------------ tests

describe('provider settings', () => {
  it('stores providers with sealed, masked keys', async () => {
    const res = await s.call('POST', '/assistant/providers', {
      body: { name: 'Fake OpenAI', kind: 'openai', baseUrl: `${openai.url}/v1/`, model: 'gpt-test', apiKey: 'sk-test-openai-1234567890', options: { inputPerMtok: 1, outputPerMtok: 2 } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.body).not.toContain('sk-test-openai-1234567890');
    gpt = res.json();
    expect(gpt).toMatchObject({ kind: 'openai', baseUrl: `${openai.url}/v1`, apiKey: 'sk-••••7890', hasKey: true, isDefault: true, enabled: true, lastError: null });

    claude = await s.ok('POST', '/assistant/providers', { body: { name: 'Claude', kind: 'anthropic', baseUrl: anthropic.url, model: 'claude-test', apiKey: 'sk-ant-test-abcdefghijklmnop' } });
    expect(claude.isDefault).toBe(false);
    claude = await s.ok('PATCH', `/assistant/providers/${claude.id}`, { body: { name: 'Claude (fake)' } });
    expect(claude).toMatchObject({ name: 'Claude (fake)', hasKey: true, apiKey: 'sk-••••mnop' });

    expect((await s.call('POST', '/assistant/providers', { body: { name: 'Bad', kind: 'openai', baseUrl: 'ftp://example.com', model: 'x' } })).statusCode).toBe(400);
    const vera = await s.addUser('Vera', 'viewer');
    expect((await s.call('GET', '/assistant/providers', { cookie: vera.cookie })).statusCode).toBe(403);

    const list = await s.call('GET', '/assistant/providers');
    expect(list.body).not.toContain('sk-ant-test');
    const audit = await s.call('GET', '/audit?entityType=ai_provider');
    expect(audit.body).not.toContain('sk-test-openai');
    const status = await s.ok<AiStatus>('GET', '/assistant/status');
    expect(status.demoOnly).toBe(false);
    expect(status.providers.chat).toMatchObject({ id: gpt.id, kind: 'openai', model: 'gpt-test' });
  });

  it('tests a draft provider, falling back to the stored key', async () => {
    const draft = await s.ok<AiProviderTestResult>('POST', '/assistant/providers/test', {
      body: { kind: 'openai', baseUrl: `${openai.url}/v1`, model: 'gpt-test', apiKey: 'sk-draft-key-0000000000' },
    });
    expect(draft).toMatchObject({ ok: true, toolUse: true, reply: 'pong', error: null, model: 'gpt-test' });
    const sent = openai.seen.at(-1)!;
    expect(sent.path).toBe('/v1/chat/completions');
    expect(sent.headers.authorization).toBe('Bearer sk-draft-key-0000000000');
    expect(sent.body).toMatchObject({ model: 'gpt-test', stream: true, stream_options: { include_usage: true }, max_tokens: 64 });

    await s.ok('POST', '/assistant/providers/test', { body: { id: gpt.id, kind: 'openai', baseUrl: `${openai.url}/v1`, model: 'gpt-test' } });
    expect(openai.seen.at(-1)!.headers.authorization).toBe('Bearer sk-test-openai-1234567890');

    const noModel = await s.call('POST', '/assistant/providers/test', { body: { kind: 'openai', model: '' } });
    expect(noModel.statusCode).toBe(400);
    expect(noModel.json().error).toBe('Pick a model first');
  });

  it('talks to Azure OpenAI with an api-key header and api-version', async () => {
    const az = await s.ok<AiProviderTestResult>('POST', '/assistant/providers/test', {
      body: { kind: 'openai', baseUrl: `${openai.url}/openai/deployments/gpt`, model: 'gpt-test', apiKey: 'azure-key-123', options: { apiVersion: '2024-10-21' } },
    });
    expect(az.ok).toBe(true);
    const sent = openai.seen.at(-1)!;
    expect(sent.path).toBe('/openai/deployments/gpt/chat/completions?api-version=2024-10-21');
    expect(sent.headers['api-key']).toBe('azure-key-123');
    expect(sent.headers.authorization).toBeUndefined();
  });

  it('tests saved providers, including Anthropic', async () => {
    const saved = await s.ok<AiProviderTestResult>('POST', `/assistant/providers/${claude.id}/test`);
    expect(saved).toMatchObject({ ok: true, toolUse: true, reply: 'pong' });
    const sent = anthropic.seen.at(-1)!;
    expect(sent.path).toBe('/v1/messages');
    expect(sent.headers).toMatchObject({ 'x-api-key': 'sk-ant-test-abcdefghijklmnop', 'anthropic-version': '2023-06-01' });
    expect(sent.body).toMatchObject({ model: 'claude-test', max_tokens: 64, stream: true, tools: [{ name: 'opsvorn_ping', input_schema: { type: 'object' } }] });
    expect(sent.body.system).toContain('connectivity check');
    expect(sent.body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Ping?' }] }]);
    const listed = (await s.ok<AiProviderInfo[]>('GET', '/assistant/providers')).find((p) => p.id === claude.id)!;
    expect(listed.lastUsedAt).toBeGreaterThan(0);
    expect(listed.lastError).toBeNull();
  });

  it('discovers models', async () => {
    expect(await s.ok('POST', '/assistant/providers/models', { body: { id: gpt.id, kind: 'openai', baseUrl: `${openai.url}/v1` } })).toEqual({ models: ['gpt-4o', 'gpt-test'], error: null });
    expect(openai.seen.at(-1)!.headers.authorization).toBe('Bearer sk-test-openai-1234567890');
    expect(await s.ok('POST', '/assistant/providers/models', { body: { kind: 'anthropic', baseUrl: anthropic.url, apiKey: 'sk-ant-other-key' } })).toEqual({ models: ['claude-test'], error: null });
    const down = await s.ok('POST', '/assistant/providers/models', { body: { kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1' } });
    expect(down.models).toEqual([]);
    expect(down.error).toContain('Could not reach the provider');
  });
});

describe('chat with a real model', () => {
  it('streams an OpenAI answer that used a tool, with redacted tool output', async () => {
    openai.seen.length = 0;
    const res = await s.call('POST', '/assistant/chat', { body: { message: 'Why is checkout failing?' } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const events = streamEvents(res.body);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe('start');
    expect(types).toEqual(expect.arrayContaining(['tool_start', 'tool', 'delta', 'done']));
    expect(events[0]).toMatchObject({ provider: { id: gpt.id, kind: 'openai', model: 'gpt-test' } });
    const deltas = events.flatMap((e) => (e.type === 'delta' ? [e.text] : []));
    expect(deltas).toEqual(['Checkout is failing because the payment ', 'provider times out [1].']);

    const done = events.at(-1) as Extract<AiStreamEvent, { type: 'done' }>;
    const m = done.message;
    expect(m.content).toBe('Checkout is failing because the payment provider times out [1].');
    expect(m.error).toBeNull();
    expect(m.toolCalls).toHaveLength(1);
    expect(m.toolCalls[0]).toMatchObject({ name: 'search_logs', status: 'ok', args: { query: 'service:checkout status:error' } });
    expect(m.citations[0]!.url).toContain('/logs');
    expect(m).toMatchObject({ tokensIn: 350, tokensOut: 55 });
    expect(m.costUsd).toBeCloseTo((350 * 1 + 55 * 2) / 1e6, 10);

    expect(openai.seen).toHaveLength(2);
    const [first, second] = openai.seen as [Seen, Seen];
    expect(first.body.messages[0].role).toBe('system');
    expect(first.body.messages[0].content).toContain("You are Opsvorn's AI assistant");
    expect(first.body.messages.at(-1)).toEqual({ role: 'user', content: 'Why is checkout failing?' });
    const offered = first.body.tools.map((t: any) => t.function.name);
    expect(offered).toEqual(expect.arrayContaining(['search_logs', 'get_alert', 'ack_alert']));
    expect(second.body.messages.at(-2)).toMatchObject({
      role: 'assistant',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'search_logs', arguments: '{"query":"service:checkout status:error"}' } }],
    });
    const tool = toolMessage(second);
    expect(tool.tool_call_id).toBe('call_1');
    expect(tool.content).toContain('[email]');
    expect(tool.content).not.toContain('alice@example.com');
    expect(tool.content).not.toContain(SECRET);
  });

  it('sends tool output unredacted when an admin turns redaction off', async () => {
    await s.ok('PUT', '/assistant/settings', { body: { redact: false } });
    openai.seen.length = 0;
    await s.ok<ChatResponse>('POST', '/assistant/chat?stream=0', { body: { message: 'Why is checkout failing?' } });
    expect(toolMessage(openai.seen[1]!).content).toContain('alice@example.com');
    await s.ok('PUT', '/assistant/settings', { body: { redact: true } });
  });

  it('answers through Anthropic when an admin picks it for a message', async () => {
    anthropic.seen.length = 0;
    const r = await s.ok<ChatResponse>('POST', '/assistant/chat?stream=0', { body: { message: 'Why is checkout failing?', providerId: claude.id } });
    expect(r.message.provider).toMatchObject({ name: 'Claude (fake)', kind: 'anthropic', model: 'claude-test' });
    expect(r.message.content).toBe('Card payments time out at the payment provider [1].');
    expect(r.message.toolCalls[0]).toMatchObject({ name: 'search_logs', status: 'ok' });
    expect(r.message).toMatchObject({ tokensIn: 340, tokensOut: 33 });

    expect(anthropic.seen).toHaveLength(2);
    const second = anthropic.seen[1]!;
    expect(second.body.system).toContain("You are Opsvorn's AI assistant");
    expect(second.body.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(second.body.messages[1].content).toEqual([{ type: 'tool_use', id: 'toolu_1', name: 'search_logs', input: { query: 'service:checkout status:error' } }]);
    const result = second.body.messages[2].content[0];
    expect(result).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_1' });
    expect(result.content).not.toContain('alice@example.com');
  });

  it('records provider failures on the message and the provider', async () => {
    const broken = await s.ok<AiProviderInfo>('POST', '/assistant/providers', { body: { name: 'Broken', kind: 'openai', baseUrl: `${openai.url}/v1`, model: 'broken-model' } });
    const r = await s.ok<ChatResponse>('POST', '/assistant/chat?stream=0', { body: { message: 'Hello?', providerId: broken.id } });
    expect(r.message.error).toBe('500: model overloaded');
    expect(r.message.content).toBe('');
    const find = async () => (await s.ok<AiProviderInfo[]>('GET', '/assistant/providers')).find((p) => p.id === broken.id)!;
    expect((await find()).lastError).toBe('500: model overloaded');
    const unreachable = await s.ok<ChatResponse>('POST', '/assistant/chat?stream=0', {
      body: { message: 'Hello?', providerId: (await s.ok('PATCH', `/assistant/providers/${broken.id}`, { body: { baseUrl: 'http://127.0.0.1:1/v1' } })).id },
    });
    expect(unreachable.message.error).toContain('Could not reach the model');
    await s.ok('PATCH', `/assistant/providers/${broken.id}`, { body: { model: 'gpt-test' } });
    expect((await find()).lastError).toBeNull();
    await s.ok('DELETE', `/assistant/providers/${broken.id}`);
  });
});

describe('features refined by a real model', () => {
  it('ranks investigation hypotheses with the model', async () => {
    await s.ok('PUT', '/assistant/settings', { body: { features: { investigations: gpt.id, nlquery: gpt.id, summaries: claude.id } } });
    openai.seen.length = 0;
    const inv = await s.ok<AiInvestigation>('POST', '/assistant/investigations', { body: { targetType: 'alert', ref: String(alertId), wait: true } });
    expect(inv).toMatchObject({ status: 'done', error: null, summary: REFINED.summary, provider: { kind: 'openai', model: 'gpt-test' }, tokensIn: 300, tokensOut: 80 });
    expect(inv.hypotheses[0]).toMatchObject({ title: REFINED.hypotheses[0]!.title, confidence: 'high', score: 0.82 });
    const sent = openai.seen.find((r) => r.body.response_format)!;
    expect(sent.body.response_format).toEqual({ type: 'json_object' });
    expect(sent.body.tools).toBeUndefined();
    const facts = JSON.parse(sent.body.messages[1].content);
    expect(facts.target.title).toContain('checkout error rate above 5%');
  });

  it('translates questions into queries with the model', async () => {
    const q = await s.ok<AiQueryResult>('POST', '/assistant/query', { body: { source: 'logs', text: 'checkout errors in the last hour' } });
    expect(q).toMatchObject({ query: 'service:checkout status:error', valid: true, range: '1h', explanation: 'Error logs from checkout.', provider: { kind: 'openai' } });
  });

  it('rewrites summaries with the model', async () => {
    anthropic.seen.length = 0;
    const sum = await s.ok<AiSummary>('POST', '/assistant/summaries', { body: { kind: 'handoff', hours: 12 } });
    expect(sum.provider).toMatchObject({ id: claude.id, kind: 'anthropic' });
    expect(sum.markdown).toBe(HANDOFF);
    expect(anthropic.seen[0]!.body.messages[0].content[0].text).toContain('Draft:');
  });
});

describe('cleanup and usage', () => {
  it('reports usage and cost per provider', async () => {
    const report = await s.ok<AiUsageReport>('GET', '/assistant/usage?all=1');
    const openAiBucket = report.byProvider.find((b) => b.label === 'Fake OpenAI (gpt-test)')!;
    expect(openAiBucket.requests).toBeGreaterThanOrEqual(4);
    expect(openAiBucket.costUsd).toBeGreaterThan(0);
    expect(report.byProvider.some((b) => b.label === 'Claude (fake) (claude-test)')).toBe(true);
    expect(report.totals.errors).toBeGreaterThanOrEqual(2);
  });

  it('clears feature settings that pointed at a deleted provider', async () => {
    await s.ok('PUT', '/assistant/settings', { body: { features: { chat: gpt.id } } });
    await s.ok('DELETE', `/assistant/providers/${gpt.id}`);
    const view = await s.ok<AiSettingsView>('GET', '/assistant/settings');
    expect(view.settings.features).toMatchObject({ chat: null, investigations: null, nlquery: null, summaries: claude.id });
    expect(view.providers.map((p) => p.id)).toEqual([claude.id]);
    const status = await s.ok<AiStatus>('GET', '/assistant/status');
    expect(status.providers.chat.id).toBe(claude.id);
  });
});
