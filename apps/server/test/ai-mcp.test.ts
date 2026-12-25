// Opsvorn's MCP server over real JSON-RPC: the handshake, tools (reads and audited writes), resources,
// prompts, batching and notifications, and the checks that reject callers before any work happens.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AiDocument, AiPrompt, AiUsageReport } from '../src/shared/assistant';
import { bootApm, type Session } from './apm-fixtures';

let s: Session;
let token: string;
let viewerToken: string;
let alertId: number;
let incidentKey: string;
let doc: AiDocument;
let nextId = 1;

interface RpcReply {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: Record<string, any>;
  error?: { code: number; message: string; data?: unknown };
}

async function post(payload: unknown, opts: { token?: string | null; headers?: Record<string, string>; raw?: string } = {}) {
  const auth = opts.token === null ? {} : { authorization: `Bearer ${opts.token ?? token}` };
  const res = await s.opsvorn.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...auth, ...opts.headers },
    payload: opts.raw ?? JSON.stringify(payload),
  });
  return { status: res.statusCode, headers: res.headers, body: res.body ? (JSON.parse(res.body) as RpcReply | RpcReply[]) : null };
}

async function rpc(method: string, params: Record<string, unknown> = {}, key?: string): Promise<RpcReply> {
  const id = nextId++;
  const res = await post({ jsonrpc: '2.0', id, method, params }, { token: key });
  expect(res.status).toBe(200);
  const body = res.body as RpcReply;
  expect(body).toMatchObject({ jsonrpc: '2.0', id });
  return body;
}

const result = async (method: string, params: Record<string, unknown> = {}, key?: string) => {
  const r = await rpc(method, params, key);
  expect(r.error).toBeUndefined();
  return r.result!;
};

const toolText = (r: Record<string, any>) => (r.content as Array<{ type: string; text: string }>).map((c) => c.text).join('\n');

beforeAll(async () => {
  s = await bootApm();
  const vera = await s.addUser('Vera', 'viewer');
  token = (await s.ok('POST', '/api-keys', { body: { name: 'Copilot', role: 'responder' } })).token;
  viewerToken = (await s.ok('POST', '/api-keys', { cookie: vera.cookie, body: { name: 'Claude', role: 'viewer' } })).token;

  const policy = await s.ok('POST', '/escalation-policies', { body: { name: 'Checkout primary', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: vera.id }] }] } });
  const service = await s.ok('POST', '/services', { body: { name: 'checkout', escalationPolicyId: policy.id } });
  alertId = (await s.ok('POST', '/alerts', { body: { serviceId: service.id, summary: 'checkout error rate above 5%', severity: 'critical' } })).id;
  incidentKey = (await s.ok('POST', '/incidents', { body: { title: 'Card payments failing for some customers', serviceIds: [service.id] } })).key;
  doc = await s.ok<AiDocument>('POST', '/assistant/documents', { body: { title: 'Checkout runbook', markdown: 'Roll back the last deploy first.' } });
});

afterAll(async () => {
  await s?.opsvorn.close();
});

describe('handshake', () => {
  it('negotiates the protocol version and describes the server', async () => {
    const init = await result('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'opsvorn', title: 'Opsvorn' },
    });
    expect(init.instructions).toContain('get_overview');
    expect((await result('initialize', { protocolVersion: '1999-01-01' })).protocolVersion).toBe('2025-06-18');
    expect(await result('ping')).toEqual({});
  });

  it('accepts notifications and client responses without answering', async () => {
    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
    expect(note.body).toBeNull();
    expect((await post({ jsonrpc: '2.0', id: 'x', result: {} })).status).toBe(202);
  });

  it('answers batches in one response', async () => {
    const res = await post([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'two', method: 'nope' },
    ]);
    expect(res.status).toBe(200);
    const out = res.body as RpcReply[];
    expect(out.map((r) => r.id)).toEqual([1, 'two']);
    expect(out[0]!.result).toEqual({});
    expect(out[1]!.error!.code).toBe(-32601);
    expect((await post([{ jsonrpc: '2.0', method: 'notifications/initialized' }])).status).toBe(202);
    const empty = await post([]);
    expect(empty.status).toBe(400);
    expect((empty.body as RpcReply).error!.code).toBe(-32600);
  });

  it('reports malformed messages as JSON-RPC errors', async () => {
    const bad = await post(null, { raw: '{"jsonrpc": "2.0", "id": 1, "method": ' });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ id: null, error: { code: -32700 } });
    expect((await post({ id: 3, method: 'ping' })).body).toMatchObject({ id: 3, error: { code: -32600 } });
    expect((await post({ jsonrpc: '2.0', id: { a: 1 }, method: 'ping' })).body).toMatchObject({ id: null, error: { code: -32600 } });
    expect((await post('ping')).body).toMatchObject({ error: { code: -32600 } });
    expect((await rpc('resources/subscribe')).error!.code).toBe(-32601);
  });
});

describe('access', () => {
  it('requires an Opsvorn API key', async () => {
    const none = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: null });
    expect(none.status).toBe(401);
    expect(none.headers['www-authenticate']).toContain('Bearer');
    expect(none.body).toMatchObject({ error: { code: -32001 } });
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: null, headers: { cookie: s.cookie } })).status).toBe(401);
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { token: 'vgl_not-a-real-key' })).status).toBe(401);
  });

  it('blocks foreign browser origins and unknown protocol versions', async () => {
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { origin: 'http://opsvorn.test' } })).status).toBe(200);
    const old = await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'mcp-protocol-version': '1999-01-01' } });
    expect(old.status).toBe(400);
    expect((old.body as RpcReply).error!.message).toContain('2025-06-18');
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { headers: { 'mcp-protocol-version': '2025-06-18' } })).status).toBe(200);
  });

  it('only speaks POST', async () => {
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await s.opsvorn.app.inject({ method, url: '/mcp', headers: { authorization: `Bearer ${token}` } });
      expect(res.statusCode).toBe(405);
      expect(res.headers.allow).toBe('POST');
    }
  });

  it('can be turned off by an admin', async () => {
    await s.ok('PUT', '/assistant/settings', { body: { mcpEnabled: false } });
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(403);
    await s.ok('PUT', '/assistant/settings', { body: { mcpEnabled: true, enabled: false } });
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(403);
    await s.ok('PUT', '/assistant/settings', { body: { enabled: true } });
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(200);
  });
});

describe('tools', () => {
  it('lists the tools the key’s role allows, with hints', async () => {
    const { tools } = await result('tools/list');
    const by = new Map((tools as Array<Record<string, any>>).map((t) => [t.name, t]));
    expect(by.get('get_overview')).toMatchObject({ annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { type: 'object' } });
    expect(by.get('ack_alert')).toMatchObject({ annotations: { readOnlyHint: false } });
    expect(by.has('create_monitor')).toBe(true);

    const viewerTools = ((await result('tools/list', {}, viewerToken)).tools as Array<{ name: string }>).map((t) => t.name);
    expect(viewerTools).toContain('search_logs');
    expect(viewerTools).toContain('create_notebook');
    expect(viewerTools).not.toContain('ack_alert');
    expect(viewerTools).not.toContain('create_monitor');
  });

  it('runs read tools and links results to the Opsvorn UI', async () => {
    const r = await result('tools/call', { name: 'get_alert', arguments: { id: alertId } });
    expect(r.isError).toBe(false);
    const text = toolText(r);
    expect(text).toContain('checkout error rate above 5%');
    expect(text).toContain(`http://opsvorn.test/alerts/${alertId}`);
    expect(text).toContain('Data:');

    const invalid = await result('tools/call', { name: 'get_alert', arguments: { id: 'twelve' } });
    expect(invalid.isError).toBe(true);
    expect((await rpc('tools/call', { name: 'drop_database' })).error).toMatchObject({ code: -32602, message: 'Unknown tool: drop_database' });
  });

  it('applies write tools right away and audits them as MCP changes', async () => {
    const denied = await rpc('tools/call', { name: 'ack_alert', arguments: { id: alertId } }, viewerToken);
    expect(denied.error).toMatchObject({ code: -32602, message: 'Tool ack_alert requires the responder role' });

    const r = await result('tools/call', { name: 'ack_alert', arguments: { id: alertId, note: 'Looking into it from Copilot' } });
    expect(r.isError).toBe(false);
    expect(toolText(r)).toContain('Done:');
    expect((await s.ok('GET', `/alerts/${alertId}`)).status).toBe('acknowledged');
    const { entries } = await s.ok('GET', '/audit?entityType=alert');
    const owner = await s.ok('GET', '/auth/me');
    expect(entries[0]).toMatchObject({ action: 'acknowledge', entityId: String(alertId), userId: owner.id, meta: { via: 'mcp', assistantAction: 'ack_alert' } });
  });

  it('hides write tools when an admin turns MCP writes off', async () => {
    await s.ok('PUT', '/assistant/settings', { body: { mcpWrites: false } });
    const names = ((await result('tools/list')).tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('get_overview');
    expect(names.some((n) => ['ack_alert', 'create_monitor', 'create_notebook', 'add_incident_note'].includes(n))).toBe(false);
    const off = await rpc('tools/call', { name: 'create_notebook', arguments: { title: 'x', markdown: 'y' } });
    expect(off.error!.code).toBe(-32602);
    expect(off.error!.message).toContain('turned off write tools');
    await s.ok('PUT', '/assistant/settings', { body: { mcpWrites: true } });
  });
});

describe('resources and prompts', () => {
  it('lists live resources, documents and templates', async () => {
    const { resources } = await result('resources/list');
    const uris = (resources as Array<{ uri: string; mimeType: string }>).map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining(['opsvorn://overview', 'opsvorn://incidents/open', 'opsvorn://alerts/open', 'opsvorn://oncall', `opsvorn://documents/${doc.id}`]));
    const { resourceTemplates } = await result('resources/templates/list');
    expect((resourceTemplates as Array<{ uriTemplate: string }>).map((t) => t.uriTemplate)).toContain('opsvorn://incidents/{key}');
  });

  it('reads resources as Markdown', async () => {
    const read = async (uri: string) => {
      const { contents } = await result('resources/read', { uri });
      expect(contents[0]).toMatchObject({ uri, mimeType: 'text/markdown' });
      return contents[0].text as string;
    };
    expect(await read(`opsvorn://alerts/${alertId}`)).toContain('checkout error rate above 5%');
    expect(await read(`opsvorn://incidents/${incidentKey}`)).toContain('Card payments failing');
    expect(await read('opsvorn://incidents/open')).toContain(incidentKey);
    expect(await read(`opsvorn://documents/${doc.id}`)).toBe('# Checkout runbook\n\nRoll back the last deploy first.');
    expect(await read('opsvorn://overview')).toContain('Sources:');

    for (const uri of ['opsvorn://alerts/999999', 'opsvorn://alerts/abc', 'opsvorn://documents/nope', 'opsvorn://elsewhere', 'https://example.com']) {
      expect((await rpc('resources/read', { uri })).error).toMatchObject({ code: -32002 });
    }
  });

  it('serves parameterized prompts and the prompt library', async () => {
    const { prompts } = await result('prompts/list');
    const by = new Map((prompts as Array<{ name: string; arguments?: unknown[] }>).map((p) => [p.name, p]));
    expect(by.get('investigate_alert')!.arguments).toEqual([{ name: 'id', description: 'Alert number, e.g. 12', required: true }]);
    expect(by.has('builtin-whats-wrong')).toBe(true);

    const got = await result('prompts/get', { name: 'investigate_alert', arguments: { id: String(alertId) } });
    expect(got.messages[0]).toMatchObject({ role: 'user', content: { type: 'text' } });
    expect(got.messages[0].content.text).toContain(`alert #${alertId}`);
    expect((await rpc('prompts/get', { name: 'summarize_incident', arguments: {} })).error).toMatchObject({ code: -32602, message: 'Missing required argument: ref' });
    expect((await rpc('prompts/get', { name: 'nope' })).error!.code).toBe(-32602);

    const lib = await result('prompts/get', { name: 'builtin-whats-wrong' });
    expect(lib.messages[0].content.text).toBe('What is going on right now? Anything broken or on fire?');
    const listed = await s.ok<AiPrompt[]>('GET', '/assistant/prompts');
    expect(listed.find((p) => p.id === 'builtin-whats-wrong')!.uses).toBe(1);
  });
});

describe('usage', () => {
  it('records MCP tool calls per user', async () => {
    const report = await s.ok<AiUsageReport>('GET', '/assistant/usage?all=1');
    expect(report.totals.mcpCalls).toBeGreaterThanOrEqual(3);
    expect(report.recentMcp.map((r) => r.tool)).toEqual(expect.arrayContaining(['get_alert', 'ack_alert']));
    expect(report.recentMcp.find((r) => r.tool === 'get_alert' && !r.ok)).toBeDefined();
    expect(report.topTools.find((t) => t.tool === 'ack_alert')!.calls).toBe(1);
  });
});
