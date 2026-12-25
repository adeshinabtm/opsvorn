#!/usr/bin/env node
// Uses a new Opsvorn installation the way a person would, and reports what works:
//
//   node deploy/check-install.mjs http://localhost:3000
//   node deploy/check-install.mjs http://localhost:3000 --again    after a restart or an upgrade
//
// It creates the first account and test data, so only run it on an installation you will throw away.
import { randomBytes } from 'node:crypto';

const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/+$/, '');
const again = process.argv.includes('--again');
const account = { email: 'check@example.com', password: process.env.OPSVORN_CHECK_PASSWORD || 'check-install-password' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let cookie = '';
let failed = 0;

async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie, origin: base } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(130_000),
  });
  const set = res.headers.getSetCookie?.() ?? [];
  if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 300)}`);
  return (res.headers.get('content-type') ?? '').includes('json') ? JSON.parse(text) : text;
}
const api = (method, path, body) => call(method, `/api/v1${path}`, body);

async function until(what, test, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`waited ${seconds} s for ${what}`);
    await sleep(1000);
  }
}

async function step(name, run) {
  const start = Date.now();
  try {
    const note = await run();
    console.log(`ok    ${name}${note ? `: ${note}` : ''} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
  } catch (err) {
    failed++;
    console.log(`FAIL  ${name}: ${err.message}`);
  }
}

const now = Date.now();
const nanos = (ms) => `${ms}000000`;
const resource = { attributes: [{ key: 'service.name', value: { stringValue: 'install-check' } }] };
const range = () => ({ from: now - 3_600_000, to: Date.now() + 60_000 });
const traceId = randomBytes(16).toString('hex');

await step('The server answers', async () => {
  await until('the server', () => fetch(`${base}/healthz`).then((r) => r.ok, () => false), 180);
  const page = await call('GET', '/');
  const script = /src="([^"]+\.js)"/.exec(page)?.[1];
  if (!script) throw new Error('the start page has no script');
  await call('GET', script);
});

await step(again ? 'Sign in to the existing account' : 'Create the first account', async () => {
  if (again) await api('POST', '/auth/login', account);
  else await api('POST', '/auth/setup', { ...account, name: 'Install Check', organization: 'Install Check' });
  await api('GET', '/auth/me');
});

if (again) {
  await step('Data from before is still there', async () => {
    const names = (await api('GET', '/monitors')).map((m) => m.name);
    if (!names.includes('Install check: this server')) throw new Error(`monitors: ${names.join(', ') || 'none'}`);
    const { logs, items } = await api('POST', '/logs/search', { query: 'service:install-check', from: now - 7 * 86_400_000, to: Date.now() });
    if (!(logs ?? items)?.length) throw new Error('the test log line is gone');
  });
}

let key = '';
await step('Receive logs, metrics and traces', async () => {
  key = (await api('POST', '/ingest-keys', { name: `Install check ${now}` })).token;
  const auth = { authorization: `Bearer ${key}` };
  const line = { timeUnixNano: nanos(now), severityText: 'ERROR', body: { stringValue: 'install check wrote this line' }, traceId };
  await call('POST', '/v1/logs', { resourceLogs: [{ resource, scopeLogs: [{ logRecords: [line] }] }] }, auth);
  const point = { asDouble: 42, timeUnixNano: nanos(now) };
  await call('POST', '/v1/metrics', { resourceMetrics: [{ resource, scopeMetrics: [{ metrics: [{ name: 'install.check.value', gauge: { dataPoints: [point] } }] }] }] }, auth);
  const span = { traceId, spanId: randomBytes(8).toString('hex'), name: 'GET /install-check', kind: 2, startTimeUnixNano: nanos(now), endTimeUnixNano: nanos(now + 120) };
  await call('POST', '/v1/traces', { resourceSpans: [{ resource, scopeSpans: [{ spans: [span] }] }] }, auth);
  await until('the log line', async () => {
    const found = await api('POST', '/logs/search', { query: 'service:install-check', ...range() });
    return (found.logs ?? found.items)?.length;
  });
  await until('the metric', async () => JSON.stringify(await api('GET', '/metrics/names?q=install.check')).includes('install.check.value'));
  await until('the trace', () => api('GET', `/apm/traces/${traceId}`).then((t) => JSON.stringify(t).includes('GET /install-check'), () => false));
});

const checks = [
  ['HTTP check', 'http', { url: 'http://127.0.0.1:3000/healthz' }],
  ['Ping check', 'ping', { host: '127.0.0.1' }],
  ['Browser check', 'browser', { steps: [{ action: 'goto', value: 'http://127.0.0.1:3000/login' }, { action: 'wait_for', selector: 'input[type=password]' }] }],
];
for (const [name, type, config] of checks) {
  await step(name, async () => {
    const result = await api('POST', '/monitors/test', { type, config, timeoutMs: 60_000 });
    if (result.status !== 'up') throw new Error(result.error || result.message || JSON.stringify({ ...result, screenshot: undefined }).slice(0, 300));
  });
}

if (!again) {
  await step('Watch this server with a monitor', async () => {
    const { id } = await api('POST', '/monitors', { type: 'http', name: 'Install check: this server', intervalSeconds: 10, config: { url: 'http://127.0.0.1:3000/healthz' } });
    await until('the first result', async () => (await api('GET', `/monitors/${id}`)).status === 'up');
  });
}

await step('Alert, page, acknowledge and recover', async () => {
  const me = await api('GET', '/auth/me');
  const steps = [{ delayMinutes: 5, targets: [{ type: 'user', id: (me.user ?? me).id }] }];
  const policy = await api('POST', '/escalation-policies', { name: `Install check ${now}`, steps });
  const service = await api('POST', '/services', { name: `Install check ${now}`, escalationPolicyId: policy.id });
  const monitor = { type: 'http', name: `Install check: drill ${now}`, intervalSeconds: 10, failureThreshold: 1, serviceId: service.id, config: { url: 'http://127.0.0.1:1/' } };
  const { id } = await api('POST', '/monitors', monitor);
  const open = async (status) => {
    const { items } = await api('GET', `/alerts?monitorId=${id}&status=${status}&limit=5`);
    return items[0];
  };
  const alert = await until('the alert', () => open('triggered'));
  await api('POST', `/alerts/${alert.id}/ack`, {});
  await until('the acknowledgment', () => open('acknowledged'));
  await api('PATCH', `/monitors/${id}`, { config: { url: 'http://127.0.0.1:3000/healthz' } });
  await until('the recovery', () => open('resolved'), 90);
  await api('DELETE', `/monitors/${id}`);
  await api('DELETE', `/services/${service.id}`);
  await api('DELETE', `/escalation-policies/${policy.id}`);
});

await step('Downloads for agents, runners and SDKs', async () => {
  const files = [
    'agent.sh', 'opsvorn-agent.mjs', 'opsvorn-runner.tgz', 'opsvorn-gpu.mjs', 'kubernetes.yaml', 'kubernetes-chart.tgz', 'gcp-terraform.tgz',
    'azure.json', 'argocd-notifications.yaml', 'flux-notifications.yaml', 'github-action.tgz', 'gitops-action.tgz', 'plugin-tools.tgz',
  ].map((name) => `/install/${name}`);
  for (const path of [...files, '/sdk/node/latest.tgz', '/sdk/python/simple/opsvorn-sdk/']) {
    const res = await fetch(base + path);
    const size = (await res.arrayBuffer()).byteLength;
    if (!res.ok || size < 200) throw new Error(`${path} answered ${res.status} with ${size} bytes`);
  }
});

console.log(failed ? `\n${failed} problem${failed === 1 ? '' : 's'} found.` : '\nEverything works.');
process.exit(failed ? 1 : 0);
