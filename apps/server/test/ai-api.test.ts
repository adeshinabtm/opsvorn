// The assistant's REST API with the built-in model: chat (JSON and SSE), confirmed writes,
// investigations, query translation, summaries, documents, prompts, evals, usage and settings.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatResponse } from '../src/assistant/chat';
import { EVAL_CASES } from '../src/assistant/evals';
import { autoInvestigate } from '../src/assistant/investigate';
import type {
  AiConversation,
  AiConversationDetail,
  AiDocument,
  AiEvalRun,
  AiInvestigation,
  AiPrompt,
  AiProposedAction,
  AiQueryResult,
  AiSettings,
  AiSettingsView,
  AiStatus,
  AiStreamEvent,
  AiSummary,
  AiToolInfo,
  AiUsageReport,
} from '../src/shared/assistant';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeMetrics } from '../src/telemetry/metrics/store';
import { bootApm, type Session } from './apm-fixtures';
import { MIN, writeTraffic } from './insights-fixtures';

let s: Session;
let viewer: { id: string; cookie: string };
let responder: { id: string; cookie: string };
let serviceId: string;
let alertId: number;
let incidentKey: string;

const sseEvents = (body: string): AiStreamEvent[] =>
  body
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)) as AiStreamEvent);

const chat = (cookie: string, message: string, extra: Record<string, unknown> = {}) =>
  s.ok<ChatResponse>('POST', '/assistant/chat?stream=0', { cookie, body: { message, ...extra } });

async function waitFor<T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (ok(v) || Date.now() > until) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  s = await bootApm();
  const ctx = s.opsvorn.ctx;
  viewer = await s.addUser('Vera', 'viewer');
  responder = await s.addUser('Rita', 'responder');

  // checkout started failing 25 minutes ago, right after v2.4.0 went out; its charges to payments time out.
  const now = Date.now();
  const broke = now - 25 * MIN;
  await writeTraffic(ctx, {
    service: 'checkout',
    from: now - 60 * MIN,
    to: now - MIN,
    perMinute: 12,
    errorRate: (t) => (t > broke ? 0.3 : 0.01),
    version: (t) => (t > broke ? 'v2.4.0' : 'v2.3.9'),
    downstream: { service: 'payments', name: 'POST /charge', failsWith: true },
  });
  await writeChangeEvent(ctx, { ts: broke - MIN, kind: 'deployment', title: 'Deployed checkout v2.4.0', service: 'checkout', env: 'prod', version: 'v2.4.0' });
  await writeLogs(
    ctx,
    Array.from({ length: 30 }, (_, i) => ({
      timestamp: now - (i + 1) * 40_000,
      status: 'error' as const,
      message: `charge failed: upstream provider timeout after 3000ms (order ${1000 + i})`,
      service: 'checkout',
      host: 'web-1',
      env: 'prod',
      attributes: { order: 1000 + i, customer: 'ada@example.com' },
      tags: {},
    })),
  );
  await writeMetrics(
    ctx,
    ['web-1', 'web-2'].flatMap((host, h) =>
      Array.from({ length: 20 }, (_, i) => ({ name: 'system.cpu.user', kind: 'gauge' as const, timestamp: now - (i + 1) * MIN, value: 40 + h * 20 + (i % 5), tags: { host }, host })),
    ),
  );
  await writeMetrics(ctx, [
    ...['us-east-1a', 'us-east-1b'].map((zone, z) => ({
      name: 'http.server.request.duration',
      kind: 'distribution' as const,
      timestamp: now - MIN,
      value: 0.2 + z,
      tags: { service: 'checkout', 'cloud.availability_zone': zone },
      unit: 's',
    })),
    { name: 'redis.info.latency_ms', kind: 'gauge' as const, timestamp: now - MIN, value: 3, tags: { region: 'us-east-1' } },
  ]);

  const policy = await s.ok('POST', '/escalation-policies', {
    body: { name: 'Checkout primary', repeat: 0, steps: [{ delayMinutes: 5, targets: [{ type: 'user', id: responder.id }] }] },
  });
  serviceId = (await s.ok('POST', '/services', { body: { name: 'checkout', escalationPolicyId: policy.id } })).id;
  alertId = (await s.ok('POST', '/alerts', { cookie: responder.cookie, body: { serviceId, summary: 'checkout error rate above 5%', dedupKey: 'checkout-errors', severity: 'critical' } })).id;
  incidentKey = (
    await s.ok('POST', '/incidents', {
      cookie: responder.cookie,
      body: { title: 'Card payments failing for some customers', summary: 'Checkout charges to api.stripe.com time out.', serviceIds: [serviceId] },
    })
  ).key;
});

afterAll(async () => {
  await s?.opsvorn.close();
});

describe('status and settings', () => {
  it('reports the built-in model and the tools each role may use', async () => {
    const st = await s.ok<AiStatus>('GET', '/assistant/status', { cookie: viewer.cookie });
    expect(st).toMatchObject({ enabled: true, demoOnly: true, mcpEnabled: true, mcpUrl: 'http://opsvorn.test/mcp', autoInvestigate: 'off' });
    expect(st.providers.chat.kind).toBe('demo');

    const { tools } = await s.ok<{ tools: AiToolInfo[] }>('GET', '/assistant/tools', { cookie: viewer.cookie });
    const by = new Map(tools.map((t) => [t.name, t]));
    expect(by.get('get_overview')).toMatchObject({ kind: 'read', available: true });
    expect(by.get('create_monitor')).toMatchObject({ kind: 'write', role: 'responder', available: false });
    expect(by.get('create_notebook')).toMatchObject({ kind: 'write', available: true });
    expect(st.tools).toBe(tools.filter((t) => t.available).length);
  });

  it('lets only admins change settings and rejects unknown providers', async () => {
    expect((await s.call('GET', '/assistant/settings', { cookie: viewer.cookie })).statusCode).toBe(403);
    expect((await s.call('PUT', '/assistant/settings', { cookie: responder.cookie, body: { redact: false } })).statusCode).toBe(403);
    const view = await s.ok<AiSettingsView>('GET', '/assistant/settings');
    expect(view.builtin.kind).toBe('demo');
    expect(view.providers).toEqual([]);
    expect((await s.call('PUT', '/assistant/settings', { body: { features: { chat: randomUUID() } } })).statusCode).toBe(400);
    expect((await s.call('PUT', '/assistant/settings', { body: { maxSteps: 50 } })).statusCode).toBe(400);
    const saved = await s.ok<AiSettings>('PUT', '/assistant/settings', { body: { instructions: 'Mention the runbook when there is one.', maxSteps: 5, features: { chat: 'demo' } } });
    expect(saved).toMatchObject({ enabled: true, redact: true, maxSteps: 5, instructions: 'Mention the runbook when there is one.', features: { chat: 'demo', investigations: null } });
  });
});

describe('chat', () => {
  let conversationId: string;

  it('answers with tool calls and citations to the exact views', async () => {
    const r = await chat(viewer.cookie, 'Why is checkout failing?');
    conversationId = r.conversationId;
    expect(r.title).toBe('Why is checkout failing?');
    const m = r.message;
    expect(m).toMatchObject({ role: 'assistant', error: null, provider: { kind: 'demo' }, actions: [] });
    expect(m.toolCalls.map((c) => c.name)).toEqual(expect.arrayContaining(['get_service', 'get_change_events', 'search_logs']));
    expect(m.toolCalls.every((c) => c.status === 'ok')).toBe(true);
    expect(m.content).toMatch(/v2\.4\.0|deploy/i);
    expect(m.citations.length).toBeGreaterThan(0);
    expect(m.citations.every((c) => c.url.startsWith('/'))).toBe(true);
    const refs = [...m.content.matchAll(/\[(\d+)\]/g)].map((x) => Number(x[1]));
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(m.citations.map((c) => c.ref)).toContain(ref);
    expect(m.suggestions.length).toBeGreaterThan(0);
    expect(m.tokensIn).toBeGreaterThan(0);
  });

  it('continues a conversation', async () => {
    const r = await chat(viewer.cookie, 'Who is on call for checkout?', { conversationId });
    expect(r.conversationId).toBe(conversationId);
    expect(r.message.toolCalls[0]?.name).toBe('get_oncall');
    expect(r.message.content).toContain('Rita');
  });

  it('streams answers as server-sent events', async () => {
    const res = await s.call('POST', '/assistant/chat', { cookie: viewer.cookie, body: { message: 'Show checkout error logs', context: { path: '/logs' } } });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const ev = sseEvents(res.body);
    const types = ev.map((e) => e.type);
    expect(types[0]).toBe('start');
    expect(types.at(-1)).toBe('done');
    expect(types).toEqual(expect.arrayContaining(['tool_start', 'tool', 'delta']));
    const done = ev.at(-1) as Extract<AiStreamEvent, { type: 'done' }>;
    expect(done.message.toolCalls.map((c) => c.name)).toContain('search_logs');
    expect(ev.filter((e) => e.type === 'delta').length).toBeGreaterThan(0);
  });

  it('rejects bad requests before streaming', async () => {
    expect((await s.call('POST', '/assistant/chat', { cookie: viewer.cookie, body: { message: '' } })).statusCode).toBe(400);
    expect((await s.call('POST', '/assistant/chat', { cookie: viewer.cookie, body: { message: 'hi', providerId: 'demo' } })).statusCode).toBe(403);
    expect((await s.call('POST', '/assistant/chat', { cookie: viewer.cookie, body: { message: 'hi', conversationId: randomUUID() } })).statusCode).toBe(404);
    expect((await s.call('POST', '/assistant/chat', { cookie: null, body: { message: 'hi' } })).statusCode).toBe(401);
  });

  it('keeps conversations private to their owner', async () => {
    const list = await s.ok<AiConversation[]>('GET', '/assistant/conversations', { cookie: viewer.cookie });
    expect(list.find((c) => c.id === conversationId)).toMatchObject({ title: 'Why is checkout failing?', messageCount: 4 });
    expect(await s.ok<AiConversation[]>('GET', '/assistant/conversations', { cookie: responder.cookie })).toEqual([]);
    expect((await s.call('GET', `/assistant/conversations/${conversationId}`, { cookie: responder.cookie })).statusCode).toBe(404);
    expect((await s.call('GET', `/assistant/conversations/${conversationId}`)).statusCode).toBe(404);

    const detail = await s.ok<AiConversationDetail>('GET', `/assistant/conversations/${conversationId}`, { cookie: viewer.cookie });
    expect(detail.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    const renamed = await s.ok<AiConversation>('PATCH', `/assistant/conversations/${conversationId}`, { cookie: viewer.cookie, body: { title: 'Checkout errors', pinned: true } });
    expect(renamed).toMatchObject({ title: 'Checkout errors', pinned: true });
    expect((await s.ok<AiConversation[]>('GET', '/assistant/conversations?q=checkout%20errors', { cookie: viewer.cookie })).map((c) => c.id)).toEqual([conversationId]);
    expect((await s.call('DELETE', `/assistant/conversations/${conversationId}`, { cookie: responder.cookie })).statusCode).toBe(404);
    await s.ok('DELETE', `/assistant/conversations/${conversationId}`, { cookie: viewer.cookie });
    expect((await s.call('GET', `/assistant/conversations/${conversationId}`, { cookie: viewer.cookie })).statusCode).toBe(404);
  });

  it('ranks services by errors and names who is on call for each', async () => {
    const { message: m } = await chat(viewer.cookie, 'Which services have the most errors in the last hour?');
    expect(m.toolCalls.map((c) => [c.name, c.status])).toEqual([['list_services', 'ok']]);
    expect(m.content).toMatch(/has the most errors: [\d.,k]+ of [\d.,k]+ requests failed/);
    expect(m.content).toMatch(/checkout: [\d.,k]+ errors in [\d.,k]+ requests \([\d.]+%\), p95 [^;]+; on call: Rita/);
    expect(m.citations.some((c) => c.url.startsWith('/apm/services/checkout?'))).toBe(true);
  });
});

describe('confirmed writes', () => {
  const act = (cookie: string, messageId: string, action: AiProposedAction, decision: 'apply' | 'dismiss') =>
    s.call('POST', `/assistant/actions/${messageId}/${action.id}/${decision}`, { cookie });

  it('proposes a monitor and creates it only when the owner applies it', async () => {
    const r = await chat(responder.cookie, 'Create a monitor for checkout error rate above 5%');
    const [action] = r.message.actions;
    expect(action).toMatchObject({ kind: 'create_monitor', status: 'pending', role: 'responder' });
    expect(action!.diff.length).toBeGreaterThan(0);
    expect(r.message.toolCalls[0]).toMatchObject({ name: 'create_monitor', status: 'proposed' });

    expect((await act(viewer.cookie, r.message.id, action!, 'apply')).statusCode).toBe(404);
    expect((await act(s.cookie, r.message.id, action!, 'apply')).statusCode).toBe(404);
    const res = await act(responder.cookie, r.message.id, action!, 'apply');
    expect(res.statusCode).toBe(200);
    const applied = res.json() as { action: AiProposedAction };
    expect(applied.action).toMatchObject({ status: 'applied', resolvedBy: 'Rita' });
    const url = applied.action.result!.url!;
    expect(url).toMatch(/^\/monitors\//);
    expect((await s.call('GET', url)).statusCode).toBe(200);
    expect((await act(responder.cookie, r.message.id, action!, 'apply')).statusCode).toBe(409);

    const { entries } = await s.ok('GET', '/audit?entityType=monitor');
    expect(entries[0]).toMatchObject({ action: 'create', userId: responder.id, meta: { via: 'ai', assistantAction: 'create_monitor' } });
    const stored = await s.ok<AiConversationDetail>('GET', `/assistant/conversations/${r.conversationId}`, { cookie: responder.cookie });
    expect(stored.messages[1]!.actions[0]!.status).toBe('applied');
  });

  it('dismisses an acknowledgement without changing the alert', async () => {
    const r = await chat(responder.cookie, `Acknowledge alert #${alertId}`);
    const [action] = r.message.actions;
    expect(action).toMatchObject({ kind: 'ack_alert', status: 'pending' });
    const res = await act(responder.cookie, r.message.id, action!, 'dismiss');
    expect((res.json() as { action: AiProposedAction }).action.status).toBe('dismissed');
    expect((await s.ok('GET', `/alerts/${alertId}`)).status).toBe('triggered');
  });

  it('checks the role again when the change is applied', async () => {
    const r = await chat(responder.cookie, `ack alert #${alertId}`);
    const [action] = r.message.actions;
    await s.ok('PATCH', `/users/${responder.id}`, { body: { role: 'viewer' } });
    // Lowering a role signs the user out everywhere, so sign in again with the lesser role.
    expect((await act(responder.cookie, r.message.id, action!, 'apply')).statusCode).toBe(401);
    responder.cookie = await s.login('rita@example.com', 'rita-password');
    expect((await act(responder.cookie, r.message.id, action!, 'apply')).statusCode).toBe(403);
    await s.ok('PATCH', `/users/${responder.id}`, { body: { role: 'responder' } });
    expect((await act(responder.cookie, r.message.id, action!, 'apply')).statusCode).toBe(200);
    expect((await s.ok('GET', `/alerts/${alertId}`)).status).toBe('acknowledged');
    const { entries } = await s.ok('GET', '/audit?entityType=alert');
    expect(entries[0]).toMatchObject({ action: 'acknowledge', meta: { via: 'ai', assistantAction: 'ack_alert' } });
  });

  it('tells viewers which role a change needs instead of proposing it', async () => {
    const r = await chat(viewer.cookie, `Acknowledge alert #${alertId}`);
    expect(r.message.actions).toEqual([]);
    expect(r.message.content).toContain('needs the responder role');
  });

  it('lets viewers save the previous answer as a notebook', async () => {
    const empty = await chat(viewer.cookie, 'Save this as a notebook');
    expect(empty.message.actions).toEqual([]);
    expect(empty.message.toolCalls[0]).toMatchObject({ name: 'create_notebook', status: 'error' });

    const first = await chat(viewer.cookie, 'What is going on right now?');
    const r = await chat(viewer.cookie, 'Save this as a notebook called "Checkout triage"', { conversationId: first.conversationId });
    const [action] = r.message.actions;
    expect(action).toMatchObject({ kind: 'create_notebook', role: 'viewer', payload: { title: 'Checkout triage', markdown: first.message.content.trim() } });
    const applied = (await act(viewer.cookie, r.message.id, action!, 'apply')).json() as { action: AiProposedAction };
    expect(applied.action.status).toBe('applied');
    const docs = await s.ok<AiDocument[]>('GET', '/assistant/documents?kind=notebook', { cookie: viewer.cookie });
    expect(docs.find((d) => d.title === 'Checkout triage')).toMatchObject({ conversationId: first.conversationId, createdBy: { id: viewer.id }, markdown: first.message.content.trim() });
  });
});

describe('investigations', () => {
  let investigation: AiInvestigation;

  it('investigates an alert from the telemetry of its service', async () => {
    investigation = await s.ok<AiInvestigation>('POST', '/assistant/investigations', { cookie: viewer.cookie, body: { targetType: 'alert', ref: String(alertId), wait: true } });
    expect(investigation).toMatchObject({ status: 'done', targetType: 'alert', targetRef: String(alertId), trigger: 'manual', error: null, provider: { kind: 'demo' }, postedAt: null });
    expect(investigation.targetTitle).toContain('checkout error rate');
    expect(investigation.summary.length).toBeGreaterThan(20);
    expect(investigation.findings!.services).toContain('checkout');
    expect(investigation.findings!.changes.map((c) => c.title)).toContain('Deployed checkout v2.4.0');
    expect(investigation.findings!.errors.length).toBeGreaterThan(0);
    expect(investigation.hypotheses.length).toBeGreaterThan(0);
    for (const h of investigation.hypotheses) {
      expect(h.score).toBeGreaterThanOrEqual(0);
      expect(h.score).toBeLessThanOrEqual(1);
      expect(h.evidence.length).toBeGreaterThan(0);
    }
    expect(investigation.hypotheses.some((h) => h.category === 'deploy')).toBe(true);
    expect(investigation.steps.length).toBeGreaterThan(2);

    const list = await s.ok<AiInvestigation[]>('GET', `/assistant/investigations?targetType=alert&ref=${alertId}`, { cookie: viewer.cookie });
    expect(list.map((i) => i.id)).toEqual([investigation.id]);
    expect(await s.ok<AiInvestigation>('GET', `/assistant/investigations/${investigation.id}`, { cookie: responder.cookie })).toMatchObject({ id: investigation.id, status: 'done' });
  });

  it('posts the findings to the alert for responders', async () => {
    expect((await s.call('POST', `/assistant/investigations/${investigation.id}/post`, { cookie: viewer.cookie })).statusCode).toBe(403);
    const posted = await s.ok<AiInvestigation>('POST', `/assistant/investigations/${investigation.id}/post`, { cookie: responder.cookie });
    expect(posted.postedAt).not.toBeNull();
    const alert = await s.ok('GET', `/alerts/${alertId}`);
    expect(alert.logs.find((l: { meta?: { investigationId?: string } }) => l.meta?.investigationId === investigation.id)).toMatchObject({ event: 'note', userId: responder.id });
  });

  it('investigates incidents in the background', async () => {
    const res = await s.call('POST', '/assistant/investigations', { cookie: responder.cookie, body: { targetType: 'incident', ref: incidentKey } });
    expect(res.statusCode).toBe(202);
    const started = res.json() as AiInvestigation;
    expect(started.status).toBe('running');
    const done = await waitFor(
      () => s.ok<AiInvestigation>('GET', `/assistant/investigations/${started.id}`, { cookie: responder.cookie }),
      (i) => i.status !== 'running',
    );
    expect(done).toMatchObject({ status: 'done', targetRef: incidentKey, targetTitle: `${incidentKey}: Card payments failing for some customers` });
    expect(done.findings!.services).toContain('checkout');
    await s.ok('POST', `/assistant/investigations/${started.id}/post`, { cookie: responder.cookie });
    expect(JSON.stringify(await s.ok('GET', `/incidents/${incidentKey}/timeline`))).toContain('AI investigation');
  });

  it('rejects unknown targets and model choices by non-admins', async () => {
    expect((await s.call('POST', '/assistant/investigations', { cookie: viewer.cookie, body: { targetType: 'alert', ref: '999999', wait: true } })).statusCode).toBe(404);
    expect((await s.call('POST', '/assistant/investigations', { cookie: viewer.cookie, body: { targetType: 'incident', ref: 'INC-999', wait: true } })).statusCode).toBe(404);
    expect((await s.call('POST', '/assistant/investigations', { cookie: viewer.cookie, body: { targetType: 'alert', ref: String(alertId), providerId: 'demo' } })).statusCode).toBe(403);
  });

  it('investigates new critical alerts automatically when an admin turns it on', async () => {
    const second = await s.ok('POST', '/alerts', { cookie: responder.cookie, body: { serviceId, summary: 'checkout p95 latency above 2s', dedupKey: 'checkout-latency', severity: 'critical' } });
    expect(await autoInvestigate(s.opsvorn.ctx)).toBe(0);
    await s.ok('PUT', '/assistant/settings', { body: { autoInvestigate: 'critical' } });
    expect(await autoInvestigate(s.opsvorn.ctx)).toBe(1);
    expect(await autoInvestigate(s.opsvorn.ctx)).toBe(0);
    const [auto] = await s.ok<AiInvestigation[]>('GET', `/assistant/investigations?targetType=alert&ref=${second.id}`, { cookie: viewer.cookie });
    expect(auto).toMatchObject({ trigger: 'auto', status: 'done', createdBy: null });
    expect(auto!.postedAt).not.toBeNull();
    const alert = await s.ok('GET', `/alerts/${second.id}`);
    expect(alert.logs.some((l: { event: string; meta?: { via?: string } }) => l.event === 'note' && l.meta?.via === 'ai')).toBe(true);
    await s.ok('PUT', '/assistant/settings', { body: { autoInvestigate: 'off' } });
  });
});

describe('query translation and summaries', () => {
  const translate = (body: Record<string, unknown>) => s.ok<AiQueryResult>('POST', '/assistant/query', { cookie: viewer.cookie, body });

  it('turns questions into valid explorer queries', async () => {
    const logs = await translate({ source: 'logs', text: 'error logs from checkout in the last 2 hours' });
    expect(logs).toMatchObject({ valid: true, error: null, range: '2h', provider: { kind: 'demo' } });
    expect(logs.query).toContain('service:checkout');
    expect(logs.query).toContain('status:error');

    const spans = await translate({ source: 'spans', text: 'payments requests slower than 500ms' });
    expect(spans.valid).toBe(true);
    expect(spans.query).toContain('service:payments');
    expect(spans.query).toContain('@duration:>500ms');

    const refined = await translate({ source: 'logs', text: 'only errors', current: 'service:checkout' });
    expect(refined.query).toBe('service:checkout status:error');

    const metrics = await translate({ source: 'metrics', text: 'average cpu by host' });
    expect(metrics.valid).toBe(true);
    expect(metrics.query).toContain('system.cpu.user');
    expect(metrics.query).toContain('by {host}');

    // A percentile about a service wants a distribution that carries a service tag, even though
    // "latency" literally names the redis metric; a missing region tag falls back to the zone.
    const p95 = await translate({ source: 'metrics', text: 'p95 checkout latency by region' });
    expect(p95).toMatchObject({ valid: true, query: 'p95:http.server.request.duration{service:checkout} by {cloud.availability_zone}' });
    expect(p95.explanation).toContain('It has no region tag, so availability zones stand in for regions.');
    expect((await translate({ source: 'metrics', text: 'redis latency by region' })).query).toBe('avg:redis.info.latency_ms{*} by {region}');
    expect((await translate({ source: 'metrics', text: 'cpu by customer' })).explanation).toContain('It has no customer tag.');
  });

  it('summarizes incidents, handoffs and alert storms', async () => {
    const inc = await s.ok<AiSummary>('POST', '/assistant/summaries', { cookie: viewer.cookie, body: { kind: 'incident', ref: incidentKey } });
    expect(inc).toMatchObject({ kind: 'incident', documentId: null, provider: { kind: 'demo' } });
    expect(inc.markdown).toContain('Card payments failing');

    const pm = await s.ok<AiSummary>('POST', '/assistant/summaries', { cookie: viewer.cookie, body: { kind: 'postmortem', ref: incidentKey, save: true } });
    expect(pm.documentId).not.toBeNull();
    const doc = await s.ok<AiDocument>('GET', `/assistant/documents/${pm.documentId}`, { cookie: viewer.cookie });
    expect(doc).toMatchObject({ kind: 'postmortem', title: pm.title, markdown: pm.markdown });

    const handoff = await s.ok<AiSummary>('POST', '/assistant/summaries', { cookie: viewer.cookie, body: { kind: 'handoff', hours: 12 } });
    expect(handoff.markdown).toContain('checkout');
    const storm = await s.ok<AiSummary>('POST', '/assistant/summaries', { cookie: viewer.cookie, body: { kind: 'alert_storm', hours: 1 } });
    expect(storm.markdown.length).toBeGreaterThan(20);

    expect((await s.call('POST', '/assistant/summaries', { cookie: viewer.cookie, body: { kind: 'incident' } })).statusCode).toBe(400);
    expect((await s.call('POST', '/assistant/summaries', { cookie: viewer.cookie, body: { kind: 'incident', ref: 'INC-999' } })).statusCode).toBe(404);
  });
});

describe('documents and prompts', () => {
  it('lets authors and admins edit documents and everyone read them', async () => {
    const created = await s.call('POST', '/assistant/documents', { cookie: viewer.cookie, body: { title: 'Checkout notes', markdown: 'Deploy **v2.4.0** broke charges.' } });
    expect(created.statusCode).toBe(201);
    const doc = created.json() as AiDocument;
    expect(doc).toMatchObject({ kind: 'notebook', createdBy: { id: viewer.id, name: 'Vera' } });

    expect((await s.ok<AiDocument>('GET', `/assistant/documents/${doc.id}`, { cookie: responder.cookie })).title).toBe('Checkout notes');
    expect((await s.call('PATCH', `/assistant/documents/${doc.id}`, { cookie: responder.cookie, body: { title: 'Mine now' } })).statusCode).toBe(403);
    await s.ok('PATCH', `/assistant/documents/${doc.id}`, { body: { title: 'Checkout incident notes' } });
    const edited = await s.ok<AiDocument>('PATCH', `/assistant/documents/${doc.id}`, { cookie: viewer.cookie, body: { markdown: 'Rolled back to v2.3.9.' } });
    expect(edited).toMatchObject({ title: 'Checkout incident notes', markdown: 'Rolled back to v2.3.9.' });
    expect((await s.ok<AiDocument[]>('GET', '/assistant/documents?q=incident%20notes', { cookie: responder.cookie })).map((d) => d.id)).toEqual([doc.id]);

    expect((await s.call('DELETE', `/assistant/documents/${doc.id}`, { cookie: responder.cookie })).statusCode).toBe(403);
    await s.ok('DELETE', `/assistant/documents/${doc.id}`, { cookie: viewer.cookie });
    expect((await s.call('GET', `/assistant/documents/${doc.id}`, { cookie: viewer.cookie })).statusCode).toBe(404);

    // “New notebook” starts without text.
    const empty = await s.call('POST', '/assistant/documents', { cookie: viewer.cookie, body: { title: 'Untitled notebook', markdown: '' } });
    expect(empty.statusCode).toBe(201);
    await s.ok('DELETE', `/assistant/documents/${(empty.json() as AiDocument).id}`, { cookie: viewer.cookie });
  });

  it('keeps a prompt library with read-only built-ins', async () => {
    const before = await s.ok<AiPrompt[]>('GET', '/assistant/prompts', { cookie: viewer.cookie });
    const builtin = before.find((p) => p.builtin)!;
    expect(builtin.id).toMatch(/^builtin-/);

    expect((await s.call('POST', '/assistant/prompts', { cookie: viewer.cookie, body: { title: 'x', prompt: 'y' } })).statusCode).toBe(403);
    const res = await s.call('POST', '/assistant/prompts', { cookie: responder.cookie, body: { title: 'Payments triage', prompt: 'Why are payments failing in the last hour?' } });
    expect(res.statusCode).toBe(201);
    const p = res.json() as AiPrompt;
    expect(p).toMatchObject({ category: 'general', description: '', builtin: false, uses: 0 });

    const patched = await s.ok<AiPrompt>('PATCH', `/assistant/prompts/${p.id}`, { cookie: responder.cookie, body: { title: 'Payments triage v2' } });
    expect(patched).toMatchObject({ title: 'Payments triage v2', prompt: 'Why are payments failing in the last hour?', category: 'general' });
    expect((await s.call('PATCH', `/assistant/prompts/${builtin.id}`, { body: { title: 'Mine' } })).statusCode).toBe(403);
    expect((await s.call('DELETE', `/assistant/prompts/${builtin.id}`)).statusCode).toBe(403);

    expect(await s.ok('POST', `/assistant/prompts/${p.id}/use`, { cookie: viewer.cookie })).toEqual({ uses: 1 });
    expect(await s.ok('POST', `/assistant/prompts/${builtin.id}/use`, { cookie: viewer.cookie })).toEqual({ uses: builtin.uses + 1 });
    expect((await s.call('POST', '/assistant/prompts/builtin-nope/use', { cookie: viewer.cookie })).statusCode).toBe(404);
    await s.ok('DELETE', `/assistant/prompts/${p.id}`, { cookie: responder.cookie });
    expect((await s.ok<AiPrompt[]>('GET', '/assistant/prompts', { cookie: viewer.cookie })).some((x) => x.id === p.id)).toBe(false);
  });
});

describe('evals and usage', () => {
  it('scores the built-in model with the eval suite', async () => {
    expect((await s.call('POST', '/assistant/evals', { cookie: responder.cookie, body: { wait: true } })).statusCode).toBe(403);
    const run = await s.ok<AiEvalRun>('POST', '/assistant/evals', { body: { wait: true } });
    expect(run).toMatchObject({ status: 'done', total: EVAL_CASES.length, provider: { kind: 'demo' } });
    const failed = run.results.filter((r) => !r.passed).map((r) => `${r.caseId}: missing ${[...r.missing, ...r.missingText].join(', ')} ${r.error ?? ''}`);
    expect(failed).toEqual([]);
    expect(run.passed).toBe(run.total);
    expect(run.score).toBe(1);

    const listed = await s.ok<{ cases: unknown[]; runs: AiEvalRun[] }>('GET', '/assistant/evals');
    expect(listed.cases).toHaveLength(EVAL_CASES.length);
    expect(listed.runs[0]!.id).toBe(run.id);
    const two = await s.ok<AiEvalRun>('POST', '/assistant/evals', { body: { cases: ['overview', 'oncall'], wait: true } });
    expect(two.results.map((r) => r.caseId)).toEqual(['overview', 'oncall']);
  });

  it('reports usage to each user and everyone’s to admins', async () => {
    const mine = await s.ok<AiUsageReport>('GET', '/assistant/usage', { cookie: viewer.cookie });
    expect(mine.scope).toBe('self');
    expect(mine.totals.requests).toBeGreaterThan(3);
    expect(mine.byFeature.map((b) => b.key)).toEqual(expect.arrayContaining(['chat', 'nlquery', 'summary', 'investigation']));
    expect(mine.today.tokens).toBeGreaterThan(0);
    expect(mine.byUser.map((b) => b.label)).toEqual(['Vera']);
    expect((await s.call('GET', '/assistant/usage?all=1', { cookie: viewer.cookie })).statusCode).toBe(403);

    const all = await s.ok<AiUsageReport>('GET', '/assistant/usage?all=1&days=7');
    expect(all).toMatchObject({ scope: 'all', days: 7 });
    expect(all.byUser.map((b) => b.label)).toEqual(expect.arrayContaining(['Vera', 'Rita', 'Olive Owner']));
    expect(all.topTools.length).toBeGreaterThan(0);
  });

  it('enforces the daily token limit and the off switch', async () => {
    await s.ok('PUT', '/assistant/settings', { body: { dailyTokenLimit: 1000 } });
    const limited = await s.call('POST', '/assistant/chat?stream=0', { cookie: viewer.cookie, body: { message: 'hello' } });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error ?? limited.json().message).toMatch(/Daily AI token limit/);
    await s.ok('PUT', '/assistant/settings', { body: { dailyTokenLimit: null, enabled: false } });
    expect((await s.call('POST', '/assistant/chat?stream=0', { cookie: viewer.cookie, body: { message: 'hello' } })).statusCode).toBe(403);
    expect((await s.call('POST', '/assistant/query', { cookie: viewer.cookie, body: { source: 'logs', text: 'errors' } })).statusCode).toBe(403);
    expect((await s.ok<AiStatus>('GET', '/assistant/status', { cookie: viewer.cookie })).enabled).toBe(false);
    await s.ok('PUT', '/assistant/settings', { body: { enabled: true } });
    expect((await chat(viewer.cookie, 'hello')).message.content).toContain("I'm Opsvorn's assistant");
  });
});
