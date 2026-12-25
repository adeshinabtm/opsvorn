/**
 * End-to-end smoke test: boots an in-memory Opsvorn, a fake target service and a webhook
 * receiver, then walks the main flows (monitor -> alert -> page -> ack -> recovery,
 * integrations, heartbeats, status pages, runners, API keys).
 *
 *   pnpm smoke            (add DATABASE_URL=postgres://... to run against Postgres)
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpsvorn } from '../src/app';
import { runCheck } from '../src/checks/index';
import type { MonitorType } from '../src/shared/types';

type Json = Record<string, any>;

const BASE_URL = 'http://opsvorn.test';
let healthy = true;
const hooks: Array<{ path: string; body: Json }> = [];

function listen(handler: http.RequestListener): Promise<{ server: http.Server; url: string; port: number }> {
  const server = http.createServer(handler);
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}`, port });
    }),
  );
}

const target = await listen((req, res) => {
  if (req.url === '/health') {
    res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: healthy ? 'ok' : 'failing' }));
    return;
  }
  res.writeHead(404).end();
});

const receiver = await listen((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    try {
      hooks.push({ path: req.url ?? '', body: JSON.parse(data) });
    } catch {
      hooks.push({ path: req.url ?? '', body: { raw: data } });
    }
    res.writeHead(204).end();
  });
});

const opsvorn = await createOpsvorn({
  dataDir: ':memory:',
  port: 0,
  baseUrl: BASE_URL,
  tickScale: 0.02,
  minIntervalSeconds: 1,
  logLevel: process.env.OPSVORN_LOG_LEVEL === 'debug' ? 'debug' : 'warn',
});
await opsvorn.start();
const { app } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/v2/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: { ...(cookie ? { cookie } : {}), ...headers },
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (String(res.headers['content-type'] ?? '').includes('json') ? res.json() : res.body) as T;
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (${(last as Error).message})` : ''}`);
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

let passed = 0;
async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  const started = Date.now();
  try {
    const note = await fn();
    passed++;
    console.log(`  \u2713 ${name}${note ? ` \u2014 ${note}` : ''} (${Date.now() - started}ms)`);
  } catch (err) {
    console.log(`  \u2717 ${name}\n    ${(err as Error).stack ?? err}`);
    await shutdown(1);
  }
}

async function shutdown(code: number): Promise<never> {
  await opsvorn.close().catch(() => undefined);
  target.server.close();
  receiver.server.close();
  if (code === 0) console.log(`\nAll ${passed} smoke steps passed (${opsvorn.ctx.dbKind}).`);
  process.exit(code);
}

console.log(`Opsvorn smoke test (${opsvorn.ctx.dbKind})`);

let me: Json = {};
let schedule: Json = {};
let channel: Json = {};
let service: Json = {};
let monitor: Json = {};
let alert: Json = {};

await step('first-run setup creates the owner and a session', async () => {
  const status = await api('GET', '/auth/status');
  assert(status.setupRequired === true, 'expected setupRequired');
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Admin', email: 'ada@example.com', password: 'correct-horse-battery', orgName: 'Acme' },
  });
  assert(res.statusCode === 200, `setup failed: ${res.body}`);
  const setCookie = String(res.headers['set-cookie'] ?? '');
  cookie = setCookie.split(';')[0]!;
  me = await api('GET', '/auth/me');
  assert(me.role === 'owner', 'expected owner role');
  return me.email;
});

await step('rejects cross-origin writes made with the session cookie', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/v1/services', payload: { name: 'x' }, headers: { cookie, origin: 'https://evil.example' } });
  assert(res.statusCode === 403, `expected 403, got ${res.statusCode}`);
});

await step('on-call: contact method, schedule, channel, escalation policy, service', async () => {
  const personal = await api('POST', `/users/${me.id}/contact-methods`, { name: 'Personal webhook', type: 'webhook', config: { url: `${receiver.url}/ada` } });
  await api('POST', `/users/${me.id}/notification-rules`, { contactMethodId: personal.id, delayMinutes: 0 });
  schedule = await api('POST', '/schedules', {
    name: 'Primary',
    timezone: 'America/New_York',
    layers: [{ name: 'Weekly', rotationType: 'weekly', shiftLength: 1, startAt: new Date(Date.now() - 86_400_000).toISOString(), participants: [me.id] }],
  });
  const oncall = await api<Json[]>('GET', '/oncall');
  const entry = oncall.find((o) => o.scheduleId === schedule.id || o.id === schedule.id);
  assert(entry && JSON.stringify(entry).includes(me.id), `Ada should be on call: ${JSON.stringify(oncall)}`);
  channel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${receiver.url}/ops` } });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Checkout escalation',
    repeat: 1,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: schedule.id }, { type: 'channel', id: channel.id }] },
      { delayMinutes: 10, targets: [{ type: 'user', id: me.id }] },
    ],
  });
  service = await api('POST', '/services', { name: 'Checkout API', escalationPolicyId: policy.id });
  return `service ${service.id.slice(0, 8)}`;
});

await step('HTTP monitor with JSON + latency assertions comes up', async () => {
  monitor = await api('POST', '/monitors', {
    type: 'http',
    name: 'Checkout health',
    intervalSeconds: 1,
    timeoutMs: 3000,
    failureThreshold: 2,
    serviceId: service.id,
    severity: 'critical',
    tags: ['checkout', 'prod'],
    config: {
      url: `${target.url}/health`,
      expectedStatus: '200-299',
      assertions: [
        { source: 'json', property: '$.status', operator: 'eq', target: 'ok' },
        { source: 'latency', operator: 'lt', target: 2000 },
      ],
    },
  });
  const m = await waitFor('monitor up', async () => {
    const m = await api('GET', `/monitors/${monitor.id}`);
    return m.status === 'up' && m;
  });
  return `latency ${m.lastLatencyMs ?? m.latency24h?.avg ?? '?'}ms`;
});

await step('outage opens an alert and pages on-call + channel with ack links', async () => {
  healthy = false;
  await waitFor('monitor down', async () => (await api('GET', `/monitors/${monitor.id}`)).status === 'down');
  alert = await waitFor('alert', async () => {
    const list = await api('GET', `/alerts?status=open&monitorId=${monitor.id}`);
    return list.items[0];
  });
  assert(alert.status === 'triggered', `alert status ${alert.status}`);
  const page = await waitFor('page to Ada', async () => hooks.find((h) => h.path === '/ada' && h.body.alertId === alert.id));
  await waitFor('channel notification', async () => hooks.find((h) => h.path === '/ops'));
  assert(page.body.ackUrl, 'page should carry an ack URL');
  return `alert #${alert.id}: ${alert.summary}`;
});

await step('ack link shows a confirmation page, POST acknowledges', async () => {
  const page = hooks.find((h) => h.path === '/ada' && h.body.alertId === alert.id)!;
  const path = String(page.body.ackUrl).slice(BASE_URL.length);
  const confirm = await app.inject({ method: 'GET', url: path });
  assert(confirm.statusCode === 200 && confirm.body.includes('<form'), `expected confirmation form, got ${confirm.statusCode}: ${confirm.body.replace(/<style>[\s\S]*<\/style>/, '').slice(0, 400)} (url ${page.body.ackUrl})`);
  const after = await api('GET', `/alerts/${alert.id}`);
  assert(after.status === 'triggered', 'GET must not acknowledge');
  const res = await app.inject({ method: 'POST', url: path });
  assert(res.statusCode === 200, `ack POST ${res.statusCode}`);
  const acked = await api('GET', `/alerts/${alert.id}`);
  assert(acked.status === 'acknowledged', `expected acknowledged, got ${acked.status}`);
});

await step('recovery auto-resolves the alert and sends a recovery notice', async () => {
  healthy = true;
  await waitFor('monitor up', async () => (await api('GET', `/monitors/${monitor.id}`)).status === 'up');
  const resolved = await waitFor('alert resolved', async () => {
    const a = await api('GET', `/alerts/${alert.id}`);
    return a.status === 'resolved' && a;
  });
  const kinds = (resolved.logs as Json[]).map((l) => l.event ?? l.type ?? l.kind);
  for (const k of ['created', 'acknowledged', 'resolved']) assert(kinds.some((x) => String(x).includes(k.slice(0, 5))), `timeline lacks ${k}: ${kinds.join(',')}`);
  const sent = (resolved.notifications as Json[]).filter((n) => n.status === 'sent');
  assert(sent.length >= 2, `expected deliveries to Ada and the channel, got ${JSON.stringify(resolved.notifications)}`);
  await waitFor('recovery notice', async () => hooks.find((h) => h.path === '/ops' && /up|resolv|recover/i.test(`${h.body.state} ${h.body.event}`)));
  return `timeline: ${kinds.join(' \u2192 ')}; ${sent.length} deliveries`;
});

await step('PagerDuty Events v2 compatible /v2/enqueue triggers and resolves', async () => {
  const key = await api('POST', `/services/${service.id}/integration-keys`, { name: 'Prometheus', type: 'pagerduty' });
  const trigger = await app.inject({
    method: 'POST',
    url: '/v2/enqueue',
    payload: { routing_key: key.token, event_action: 'trigger', dedup_key: 'disk-db1', payload: { summary: 'Disk 95% on db-1', severity: 'critical', source: 'db-1' } },
  });
  assert(trigger.statusCode === 202, `enqueue ${trigger.statusCode} ${trigger.body}`);
  const found = await api('GET', `/alerts?status=open&q=${encodeURIComponent('Disk 95%')}`);
  assert(found.items.length === 1, 'expected one alert from /v2/enqueue');
  const dup = await app.inject({
    method: 'POST',
    url: '/v2/enqueue',
    payload: { routing_key: key.token, event_action: 'trigger', dedup_key: 'disk-db1', payload: { summary: 'Disk 95% on db-1', severity: 'critical', source: 'db-1' } },
  });
  assert(dup.statusCode === 202, 'duplicate trigger should be accepted');
  const again = await api('GET', `/alerts?status=open&q=${encodeURIComponent('Disk 95%')}`);
  assert(again.items.length === 1, 'duplicate trigger must be deduplicated');
  await app.inject({ method: 'POST', url: '/v2/enqueue', payload: { routing_key: key.token, event_action: 'resolve', dedup_key: 'disk-db1' } });
  const a = await api('GET', `/alerts/${found.items[0].id}`);
  assert(a.status === 'resolved', `expected resolved, got ${a.status}`);
});

await step('Alertmanager webhook groups firing and resolved alerts', async () => {
  const key = await api('POST', `/services/${service.id}/integration-keys`, { name: 'Alertmanager', type: 'alertmanager' });
  const payload = (status: string) => ({
    version: '4',
    status,
    alerts: [{ status, labels: { alertname: 'HighErrorRate', severity: 'critical', job: 'checkout' }, annotations: { summary: '5xx above 5%' }, startsAt: new Date().toISOString(), fingerprint: 'abc123' }],
  });
  const fire = await api('POST', key.url.slice(BASE_URL.length), payload('firing'));
  assert(fire.processed === 1, 'one alert processed');
  const open = await api('GET', `/alerts?status=open&q=${encodeURIComponent('5xx')}`);
  assert(open.items.length === 1, `expected 1 open alertmanager alert, got ${open.items.length}`);
  await api('POST', key.url.slice(BASE_URL.length), payload('resolved'));
  const after = await api('GET', `/alerts/${open.items[0].id}`);
  assert(after.status === 'resolved', 'alertmanager resolve');
});

await step('heartbeat monitor: push URL turns it up, Kuma-style push can report down', async () => {
  const hb = await api('POST', '/monitors', { type: 'heartbeat', name: 'Nightly backup', intervalSeconds: 3600, config: { graceSeconds: 60 } });
  assert(hb.pushUrl, 'heartbeat should expose a push URL');
  const path = String(hb.pushUrl).slice(BASE_URL.length);
  const ping = await app.inject({ method: 'GET', url: `${path}?msg=backup+ok&ms=1200` });
  assert(ping.statusCode === 200, `ping ${ping.statusCode}`);
  assert((await api('GET', `/monitors/${hb.id}`)).status === 'up', 'heartbeat up');
  const token = path.split('/').pop();
  const down = await app.inject({ method: 'GET', url: `/api/push/${token}?status=down&msg=backup+failed` });
  assert(down.statusCode === 200, `push ${down.statusCode}`);
  const m = await waitFor('heartbeat down', async () => {
    const m = await api('GET', `/monitors/${hb.id}`);
    return m.status === 'down' && m;
  });
  return m.lastMessage ?? 'down';
});

let page: Json = {};
await step('public status page reflects component state and incidents', async () => {
  page = await api('POST', '/status-pages', {
    slug: 'acme',
    title: 'Acme Status',
    components: [{ name: 'Checkout', monitorIds: [monitor.id] }],
  });
  await api('POST', '/incidents', { statusPageId: page.id, title: 'Elevated checkout latency', impact: 'minor', message: 'We are investigating.' });
  const saved = cookie;
  cookie = '';
  const pub = await api('GET', '/public/status-pages/acme');
  cookie = saved;
  const json = JSON.stringify(pub);
  assert(json.includes('Checkout') && json.includes('Elevated checkout latency'), 'public page should list components and incidents');
  const badge = await app.inject({ method: 'GET', url: `/api/v1/badge/${monitor.id}/status.svg` });
  assert(badge.statusCode === 200 && badge.body.includes('<svg'), 'status badge');
  return `overall: ${pub.status ?? pub.overall ?? 'n/a'}`;
});

await step('remote location: runner polls jobs and posts results', async () => {
  const loc = await api('POST', '/locations', { id: 'eu-west', name: 'EU West (Frankfurt)', region: 'eu-central-1' });
  assert(String(loc.token).startsWith('vgr_'), 'runner token');
  const tcp = await api('POST', '/monitors', {
    type: 'tcp',
    name: 'Checkout TCP',
    intervalSeconds: 1,
    locations: ['eu-west'],
    config: { host: '127.0.0.1', port: target.port },
  });
  const auth = { authorization: `Bearer ${loc.token}` };
  const poll = await api<{ jobs: Array<{ id: string; type: MonitorType; config: Record<string, unknown>; timeoutMs: number; monitorId: string }> }>(
    'POST',
    '/runner/poll',
    { max: 5, waitMs: 5000, version: 'smoke' },
    auth,
  );
  const job = poll.jobs.find((j) => j.monitorId === tcp.id);
  assert(job, `expected a job for the TCP monitor, got ${JSON.stringify(poll.jobs)}`);
  const outcome = await runCheck(job.type, job.config, { timeoutMs: job.timeoutMs });
  const res = await api('POST', '/runner/results', { results: [{ jobId: job.id, outcome }] }, auth);
  assert(res.accepted === 1, `accepted ${JSON.stringify(res)}`);
  const m = await api('GET', `/monitors/${tcp.id}`);
  assert(m.status === 'up', `tcp monitor ${m.status}`);
  assert(m.locationStates.some((s: Json) => s.locationId === 'eu-west'), 'per-location state');
  const locs = await api<Json[]>('GET', '/locations');
  assert(locs.find((l) => l.id === 'eu-west')?.online, 'runner should be online');
  return `${outcome.status} in ${outcome.latencyMs}ms from eu-west`;
});

await step('maintenance window suppresses a monitor, ending it restores checks', async () => {
  const mw = await api('POST', '/maintenance', { title: 'DB upgrade', monitorIds: [monitor.id], strategy: 'manual' });
  await waitFor('monitor in maintenance', async () => (await api('GET', `/monitors/${monitor.id}`)).status === 'maintenance');
  await api('POST', `/maintenance/${mw.id}/end`);
  await waitFor('monitor up after maintenance', async () => (await api('GET', `/monitors/${monitor.id}`)).status === 'up');
});

await step('SLO reports SLI and error budget', async () => {
  const slo = await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [monitor.id], target: 99, windowDays: 7 });
  const s = await api('GET', `/slos/${slo.id}`);
  assert(s.status.total > 0 && s.status.sli !== null, `SLO should have data: ${JSON.stringify(s.status)}`);
  return `SLI ${s.status.sli.toFixed(2)}% over ${s.status.total} checks, budget left ${(s.status.budgetRemaining * 100).toFixed(0)}%`;
});

await step('overview, Prometheus metrics and system info', async () => {
  const overview = await api('GET', '/overview');
  assert(overview.monitors && overview.alerts, 'overview shape');
  const metrics = await api<string>('GET', '/metrics');
  assert(String(metrics).includes('opsvorn_monitor_up{'), 'metrics should include opsvorn_monitor_up');
  const sys = await api('GET', '/system');
  assert(sys.leader === true || sys.leader === 'true' || sys.engineRunning, 'engine should be running');
  return `${overview.monitors.total} monitors, ${overview.alerts.open} open alerts`;
});

await step('API keys are capped to their role', async () => {
  const { token } = await api('POST', '/api-keys', { name: 'Grafana read-only', role: 'viewer' });
  const saved = cookie;
  cookie = '';
  const list = await api<Json>('GET', '/monitors', undefined, { authorization: `Bearer ${token}` });
  assert(Array.isArray(list.items ?? list), 'viewer key can list monitors');
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/monitors',
    payload: { type: 'http', name: 'nope', config: { url: 'https://example.com' } },
    headers: { authorization: `Bearer ${token}` },
  });
  cookie = saved;
  assert(res.statusCode === 403, `viewer key should not create monitors (${res.statusCode})`);
});

await shutdown(0);
