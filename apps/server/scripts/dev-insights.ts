/**
 * Dev server for Opsvorn's insights: Watchdog-style anomaly detection with root causes, faulty
 * deployments, change events and service ownership. It runs Opsvorn in memory with the demo shop's
 * telemetry (26 hours of traces, 7 hours of logs, metrics), on-call teams, service definitions and
 * change events, replays the detection job over the last 5 hours, then keeps the shop live.
 *
 *   pnpm build   (once, so the server can serve the web UI)
 *   PORT=4001 pnpm --filter @opsvorn/server exec tsx scripts/dev-insights.ts
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 * Seeding takes a few minutes (most of it is writing spans into the in-memory database).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { runDetection } from '../src/telemetry/insights/engine';
import { scanDeployEvents, writeChangeEvent } from '../src/telemetry/insights/events';
import { writeLogs } from '../src/telemetry/logs/store';
import { computeMetricRollups } from '../src/telemetry/metrics/rollups';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput, SpanInput } from '../src/telemetry/types';
import { createShop, ENV, HOSTS, HOUR, MINUTE, Random, seeded, type Shop, type SimSpan, type SimTrace } from './demo-shop';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const port = Number(process.env.PORT ?? 4001);
const host = '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;
const log = (msg: string) => console.log(`[dev-insights ${elapsed()}] ${msg}`);

// ------------------------------------------------------------------ webhook sink for pages

const hookServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    let title = '';
    try {
      title = String((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { title?: unknown }).title ?? '');
    } catch {
      // Not JSON: log the path only.
    }
    log(`page delivered to ${(req.url ?? '/').slice(1)}'s webhook${title ? `: ${title}` : ''}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});
await new Promise<void>((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
const hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host,
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app, ctx } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown, as = cookie): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: as ? { cookie: as } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

async function login(email: string): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } });
  if (res.statusCode >= 400) throw new Error(`login ${email} -> ${res.statusCode} ${res.body.slice(0, 200)}`);
  return String(res.headers['set-cookie'] ?? '').split(';')[0]!;
}

// ------------------------------------------------------------------ the shop

const now0 = Date.now();
const shop = createShop(now0, 7);
const live = createShop(now0, 11);
const { story } = shop;
const probeRand = new Random(seeded(0x9e7));
const metricRand = new Random(seeded(0x3e7));
const accessRand = new Random(seeded(0xacc));

const toSpan = (s: SimSpan): SpanInput => ({
  traceId: s.traceId,
  spanId: s.spanId,
  parentSpanId: s.parentSpanId,
  service: s.service.name,
  name: s.name,
  kind: s.kind,
  startUs: Math.round(s.startMs * 1000),
  durationUs: Math.max(1, Math.round(s.durationMs * 1000)),
  status: s.error ? 'error' : 'unset',
  statusMessage: s.statusMessage,
  env: ENV,
  host: s.pod.host.name,
  version: s.version,
  attributes: s.attrs,
  resourceAttributes: { 'k8s.pod.name': s.pod.name, 'k8s.namespace.name': 'shop', 'telemetry.sdk.language': s.service.lang },
  events: s.exception
    ? [
        {
          timeUs: Math.round((s.startMs + s.durationMs) * 1000),
          name: 'exception',
          attributes: { 'exception.type': s.exception.type, 'exception.message': s.exception.message, 'exception.stacktrace': s.exception.stack },
        },
      ]
    : [],
  links: [],
});

/** Arrivals in [cursor.next, to), every `stride`-th request (a 1-in-N sample of the traffic). */
function takeTraces(sim: Shop, cursor: { next: number }, to: number, stride = 1): SimTrace[] {
  const out: SimTrace[] = [];
  while (cursor.next < to) {
    out.push(sim.trace(cursor.next));
    cursor.next += ((stride * 1000) / sim.traffic(cursor.next)) * (0.5 + sim.rand.next());
  }
  return out;
}

/** Error logs for exceptions, plus an access log line for the request when `access` is set. */
function traceLogs(tr: SimTrace, access: boolean): LogInput[] {
  const out: LogInput[] = [];
  for (const s of tr.spans) {
    if (!s.exception) continue;
    out.push({
      timestamp: Math.round(s.startMs + s.durationMs),
      status: 'error',
      message: `${s.exception.type}: ${s.exception.message}`,
      service: s.service.name,
      host: s.pod.host.name,
      source: s.service.lang,
      env: ENV,
      attributes: { error: { kind: s.exception.type, message: s.exception.message, stack: s.exception.stack }, operation: s.name },
      tags: { pod_name: s.pod.name, version: s.version, kube_namespace: 'shop' },
      traceId: s.traceId,
      spanId: s.spanId,
    });
  }
  const root = tr.spans[0];
  if (access && root) {
    const method = String(root.attrs['http.request.method'] ?? 'GET');
    const path = String(root.attrs['url.path'] ?? root.attrs['http.route'] ?? '/');
    const code = Number(root.attrs['http.response.status_code'] ?? (root.error ? 500 : 200));
    const ms = Math.round(root.durationMs);
    out.push({
      timestamp: Math.round(root.startMs + root.durationMs),
      status: code >= 500 ? 'error' : code >= 400 ? 'warn' : 'info',
      message: `${method} ${path} ${code} ${ms}ms`,
      service: root.service.name,
      host: root.pod.host.name,
      source: 'nginx',
      env: ENV,
      attributes: { http: { method, status_code: code, url_details: { path }, route: root.attrs['http.route'] ?? path }, duration_ms: ms, flow: tr.flow },
      tags: { pod_name: root.pod.name, version: root.version, kube_namespace: 'shop' },
      traceId: root.traceId,
      spanId: root.spanId,
    });
  }
  return out;
}

/**
 * The payments processor health check (logs only): every 2 s per pod it calls Stripe's balance API
 * with a 1 s deadline. Healthy runs log once a minute; during the Stripe outage most of them fail.
 */
function probeLogs(sim: Shop, from: number, to: number): LogInput[] {
  const out: LogInput[] = [];
  const svc = sim.services.payments;
  for (let t = Math.ceil(from / 2000) * 2000; t < to; t += 2000) {
    svc.pods.forEach((pod, i) => {
      const ts = t + i * 137;
      const p = Math.min(0.9, 2.5 * sim.stripeTimeouts(t));
      const base = { service: svc.name, host: pod.host.name, source: 'go', env: ENV, tags: { pod_name: pod.name, version: sim.versionAt(svc, t), kube_namespace: 'shop' } };
      if (p > 0 && probeRand.chance(p)) {
        out.push({
          ...base,
          timestamp: ts,
          status: 'error',
          message: 'processor health check failed: GET https://api.stripe.com/v1/balance: context deadline exceeded (timeout 1s)',
          attributes: { logger: { name: 'payments/processor' }, processor: 'stripe', check: 'balance', timeout_ms: 1000 },
        });
      } else if (t % MINUTE === 0) {
        const slow = t >= story.stripeOutage ? 2.4 : 1;
        out.push({
          ...base,
          timestamp: ts,
          status: 'info',
          message: `processor health check ok: stripe ${Math.round(probeRand.lat(180 * slow, 0.25))}ms, paypal ${Math.round(probeRand.lat(150, 0.25))}ms`,
          attributes: { logger: { name: 'payments/processor' }, check: 'balance' },
        });
      }
    });
  }
  return out;
}

/** The leaking order-worker pod on k8s-node-c1 is OOM-killed every 2h10m. */
const leakyPod = shop.services.worker.pods[0]!;
function oomLogs(sim: Shop, from: number, to: number): LogInput[] {
  return sim.ooms(from, to).map((t) => ({
    timestamp: t,
    status: 'error',
    message: 'java.lang.OutOfMemoryError: Java heap space',
    service: sim.services.worker.name,
    host: leakyPod.host.name,
    source: 'java',
    env: ENV,
    attributes: {
      logger: { name: 'com.acme.orders.OrderConsumer' },
      error: {
        kind: 'java.lang.OutOfMemoryError',
        message: 'Java heap space',
        stack: 'java.lang.OutOfMemoryError: Java heap space\n\tat java.base/java.util.Arrays.copyOf(Arrays.java:3537)\n\tat com.acme.orders.ReceiptCache.put(ReceiptCache.java:88)\n\tat com.acme.orders.OrderConsumer.handle(OrderConsumer.java:142)',
      },
    },
    tags: { pod_name: leakyPod.name, version: sim.versionAt(sim.services.worker, t), kube_namespace: 'shop' },
  }));
}

/** One minute of infrastructure metrics: worker heap, node CPU and payment processor latency. */
function metricsAt(sim: Shop, t: number): MetricSampleInput[] {
  const out: MetricSampleInput[] = [];
  const worker = sim.services.worker;
  worker.pods.forEach((pod, i) => {
    const wobble = 1 + 0.04 * Math.sin(t / (11 * MINUTE) + i);
    const value = i === 0 ? (430 * MIB + sim.leak(t) * 1.55 * GIB) * wobble : 470 * MIB * wobble;
    out.push({
      name: 'kubernetes.memory.usage',
      kind: 'gauge',
      timestamp: t,
      value: Math.round(value),
      unit: 'byte',
      tags: { env: ENV, service: worker.name, kube_deployment: worker.name, pod_name: pod.name, kube_node: pod.host.name },
      host: pod.host.name,
    });
  });
  const load = sim.traffic(t) / 2.2;
  for (const h of HOSTS.filter((x) => x.role === 'k8s-node')) {
    const extra = h.name === leakyPod.host.name ? 9 * sim.leak(t) : 0;
    out.push({
      name: 'system.cpu.user',
      kind: 'gauge',
      timestamp: t,
      value: Math.max(1, 14 + 22 * load + extra + metricRand.gauss() * 2.5),
      unit: 'percent',
      tags: { env: ENV, host: h.name, availability_zone: h.zone, kube_cluster_name: 'shop-prod' },
      host: h.name,
    });
  }
  const timeouts = sim.stripeTimeouts(t);
  const slow = t >= story.stripeOutage ? 2.6 : 1;
  for (const [processor, ms] of [
    ['stripe', (1 - timeouts) * 270 * slow + timeouts * 2990],
    ['paypal', 245],
  ] as const) {
    out.push({
      name: 'payments.processor.latency',
      kind: 'gauge',
      timestamp: t,
      value: Math.round(ms * (1 + metricRand.gauss() * 0.06)),
      unit: 'millisecond',
      tags: { env: ENV, service: 'payments', processor },
    });
  }
  return out;
}

async function writeSpanBatches(spans: SpanInput[], opts: { keep?: boolean; weight?: number } = {}): Promise<void> {
  // Batches hold whole traces (callers pass traces in order), so unkept spans find their parents.
  let start = 0;
  while (start < spans.length) {
    let end = Math.min(spans.length, start + 3000);
    while (end < spans.length && spans[end]!.traceId === spans[end - 1]!.traceId) end++;
    await writeSpans(ctx, spans.slice(start, end), opts);
    start = end;
  }
}

async function writeLogBatches(records: LogInput[]): Promise<void> {
  for (let i = 0; i < records.length; i += 5000) await writeLogs(ctx, records.slice(i, i + 5000));
}

// ------------------------------------------------------------------ team, on-call and ownership

async function seedTeam() {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Dana Whitfield', email: 'dev@example.com', password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const dana = await api('GET', '/auth/me');

  const person = async (name: string, email: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role: 'responder', timezone, password: PASSWORD })).user as Json;
  const priya = await person('Priya Raman', 'priya@example.com', 'America/Chicago');
  const marcus = await person('Marcus Lee', 'marcus@example.com', 'America/Los_Angeles');
  const elena = await person('Elena Park', 'elena@example.com', 'Europe/Berlin');
  const tom = await person('Tom Becker', 'tom@example.com', 'Europe/London');
  const jonas = await person('Jonas Weber', 'jonas@example.com', 'Europe/Berlin');
  for (const [user, slug] of [
    [dana, 'dana'],
    [priya, 'priya'],
    [marcus, 'marcus'],
    [elena, 'elena'],
    [tom, 'tom'],
    [jonas, 'jonas'],
  ] as const) {
    // No SMTP server here: page people through the local webhook sink instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${hookUrl}/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const today = now0 - (now0 % (24 * HOUR));
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * 24 * HOUR + 9 * HOUR;
  if (monday > now0) monday -= 7 * 24 * HOUR;
  const schedule = (name: string, description: string, timezone: string, rotationType: 'daily' | 'weekly', startAt: number, participants: Json[]) =>
    api('POST', '/schedules', {
      name,
      description,
      timezone,
      layers: [{ name: rotationType === 'daily' ? 'Daily rotation' : 'Weekly rotation', rotationType, shiftLength: 1, startAt: new Date(startAt).toISOString(), participants: participants.map((p) => p.id) }],
    });
  const paymentsSchedule = await schedule('Payments primary', 'Daily rotation for the payments and checkout team.', 'America/Chicago', 'daily', today - 3 * 24 * HOUR, [priya, marcus]);
  const storefrontSchedule = await schedule('Storefront primary', 'Weekly rotation, hands off Mondays at 09:00 UTC.', 'Europe/Berlin', 'weekly', monday, [elena, tom]);
  const searchSchedule = await schedule('Search primary', 'Weekly rotation for search and discovery.', 'Europe/Berlin', 'weekly', monday, [jonas, elena]);
  const platformSchedule = await schedule('Platform primary', 'Weekly rotation for the gateway and shared infrastructure.', 'America/New_York', 'weekly', monday, [dana, tom, jonas]);

  const policy = (name: string, repeat: number, steps: Array<{ delayMinutes: number; targets: Array<{ type: 'schedule' | 'user'; id: string }> }>) =>
    api('POST', '/escalation-policies', { name, repeat, steps });
  const paymentsPolicy = await policy('Payments critical', 2, [
    { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }] },
    { delayMinutes: 10, targets: [{ type: 'user', id: dana.id }] },
  ]);
  const storefrontPolicy = await policy('Storefront', 1, [
    { delayMinutes: 10, targets: [{ type: 'schedule', id: storefrontSchedule.id }] },
    { delayMinutes: 15, targets: [{ type: 'user', id: dana.id }] },
  ]);
  const searchPolicy = await policy('Search', 1, [{ delayMinutes: 15, targets: [{ type: 'schedule', id: searchSchedule.id }] }]);
  const platformPolicy = await policy('Platform default', 2, [
    { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
    { delayMinutes: 15, targets: [{ type: 'user', id: dana.id }] },
  ]);
  const service = (name: string, description: string, p: Json) => api('POST', '/services', { name, description, escalationPolicyId: p.id });
  await service('Payments', 'Card processing and payment provider integrations.', paymentsPolicy);
  await service('Checkout', 'Cart, checkout and order fulfilment.', paymentsPolicy);
  await service('Storefront', 'Web frontend, product catalog and recommendations.', storefrontPolicy);
  await service('Search', 'Product search and indexing.', searchPolicy);
  await service('Platform', 'API gateway and shared infrastructure.', platformPolicy);

  // Datadog service definitions (v2.2), as exported from a Datadog Software Catalog. The
  // recommendations service is deliberately left without one (no owner).
  const definition = (d: { service: string; name: string; team: string; tier: string; lang: string; oncall: string; slack: string; description: string; repo: string }) => `
schema-version: v2.2
dd-service: ${d.service}
display-name: ${d.name}
team: ${d.team}
tier: ${d.tier}
lifecycle: production
description: ${JSON.stringify(d.description)}
contacts:
  - type: slack
    name: "#${d.slack}"
    contact: https://acme.slack.com/archives/${d.slack}
  - type: email
    contact: ${d.team}@acme.example
links:
  - name: Runbook
    type: runbook
    url: https://wiki.acme.example/runbooks/${d.service}
  - name: Source
    type: repo
    provider: github
    url: https://github.com/acme/${d.repo}
  - name: Architecture notes
    type: doc
    url: https://wiki.acme.example/architecture/${d.service}
tags:
  - lang:${d.lang}
  - domain:${d.team}
extensions:
  opsvorn/oncall-service: ${d.oncall}
`;
  const yaml = [
    definition({ service: 'payments', name: 'Payments API', team: 'payments', tier: 'critical', lang: 'go', oncall: 'Payments', slack: 'payments-oncall', description: 'Charges cards and wallets through Stripe and PayPal.', repo: 'payments' }),
    definition({ service: 'checkout', name: 'Checkout', team: 'checkout', tier: 'critical', lang: 'java', oncall: 'Checkout', slack: 'checkout', description: 'Carts, coupons, inventory reservations and orders.', repo: 'checkout' }),
    definition({ service: 'order-worker', name: 'Order worker', team: 'checkout', tier: 'high', lang: 'java', oncall: 'Checkout', slack: 'checkout', description: 'Consumes placed orders: receipts, emails and fulfilment.', repo: 'checkout' }),
    definition({ service: 'web-frontend', name: 'Web frontend', team: 'storefront', tier: 'high', lang: 'nodejs', oncall: 'Storefront', slack: 'storefront', description: 'Server-rendered storefront (Next.js).', repo: 'web-frontend' }),
    definition({ service: 'catalog', name: 'Catalog', team: 'storefront', tier: 'high', lang: 'go', oncall: 'Storefront', slack: 'storefront', description: 'Products, prices and stock levels.', repo: 'catalog' }),
    definition({ service: 'search', name: 'Search', team: 'search', tier: 'medium', lang: 'python', oncall: 'Search', slack: 'search-team', description: 'Product search on Elasticsearch.', repo: 'search' }),
    definition({ service: 'api-gateway', name: 'API gateway', team: 'platform', tier: 'critical', lang: 'go', oncall: 'Platform', slack: 'platform', description: 'Public API edge: auth, rate limits and routing.', repo: 'gateway' }),
  ].join('---\n');
  const imported = await api('POST', '/service-definitions/import', { yaml });
  if (imported.errors.length) throw new Error(`service definitions: ${JSON.stringify(imported.errors)}`);

  const ingest = await api('POST', '/ingest-keys', { name: 'Datadog Agent (shop-prod)' });
  return { users: { dana, priya, marcus, elena, tom, jonas }, ingestToken: String(ingest.token) };
}

// ------------------------------------------------------------------ telemetry history

async function seedHistory(): Promise<void> {
  const cursor = { next: now0 - 26 * HOUR };
  let spans = 0;
  let logCount = 0;

  // 26 h → 7 h ago: a 1-in-20 sample written as trace metrics only (weight 20, spans not stored).
  let tm = performance.now();
  for (let from = cursor.next; from < now0 - 7 * HOUR; from += HOUR) {
    const to = Math.min(from + HOUR, now0 - 7 * HOUR);
    const batch = takeTraces(shop, cursor, to, 20).flatMap((tr) => tr.spans.map(toSpan));
    await writeSpanBatches(batch, { keep: false, weight: 20 });
    spans += batch.length;
  }
  log(`traces 26h-7h ago: ${spans} sampled spans (weight 20) in ${((performance.now() - tm) / 1000).toFixed(1)}s`);

  // 7 h → 1 h ago: every request counts; one in ten traces is stored. Logs for every request.
  tm = performance.now();
  spans = 0;
  let stored = 0;
  let index = 0;
  for (let from = now0 - 7 * HOUR; from < now0 - HOUR; from += 20 * MINUTE) {
    const traces = takeTraces(shop, cursor, from + 20 * MINUTE);
    const kept: SpanInput[] = [];
    const dropped: SpanInput[] = [];
    const logs: LogInput[] = [];
    for (const tr of traces) {
      (index++ % 10 === 0 ? kept : dropped).push(...tr.spans.map(toSpan));
      logs.push(...traceLogs(tr, accessRand.chance(1 / 3)));
    }
    logs.push(...probeLogs(shop, from, from + 20 * MINUTE), ...oomLogs(shop, from, from + 20 * MINUTE));
    await writeSpanBatches(kept);
    await writeSpanBatches(dropped, { keep: false });
    await writeLogBatches(logs);
    spans += kept.length + dropped.length;
    stored += kept.length;
    logCount += logs.length;
  }
  log(`traces 7h-1h ago: ${spans} spans (${stored} stored) in ${((performance.now() - tm) / 1000).toFixed(1)}s`);

  // The last hour: everything stored.
  tm = performance.now();
  spans = 0;
  for (let from = now0 - HOUR; from < now0; from += 10 * MINUTE) {
    const to = Math.min(from + 10 * MINUTE, now0);
    const traces = takeTraces(shop, cursor, to);
    const batch = traces.flatMap((tr) => tr.spans.map(toSpan));
    const logs = [...traces.flatMap((tr) => traceLogs(tr, accessRand.chance(1 / 3))), ...probeLogs(shop, from, to), ...oomLogs(shop, from, to)];
    await writeSpanBatches(batch);
    await writeLogBatches(logs);
    spans += batch.length;
    logCount += logs.length;
  }
  log(`traces last hour: ${spans} spans stored in ${((performance.now() - tm) / 1000).toFixed(1)}s; ${logCount} logs over 7h`);

  tm = performance.now();
  const samples: MetricSampleInput[] = [];
  for (let t = Math.ceil((now0 - 26 * HOUR) / MINUTE) * MINUTE; t < now0; t += MINUTE) samples.push(...metricsAt(shop, t));
  for (let i = 0; i < samples.length; i += 5000) {
    const r = await ingestMetrics(ctx, samples.slice(i, i + 5000), { maxPastMs: 27 * HOUR, now: now0 });
    if (r.rejected) log(`metrics rejected: ${r.rejected} ${JSON.stringify(r.errors ?? [])}`);
  }
  await computeMetricRollups(ctx, { maxWindows: 100_000 });
  log(`metrics: ${samples.length} samples in ${((performance.now() - tm) / 1000).toFixed(1)}s`);
}

// ------------------------------------------------------------------ change events

async function seedEvents(team: Awaited<ReturnType<typeof seedTeam>>): Promise<void> {
  const as = {
    priya: await login('priya@example.com'),
    marcus: await login('marcus@example.com'),
    elena: await login('elena@example.com'),
    jonas: await login('jonas@example.com'),
  };
  const sec = (ms: number) => Math.floor(ms / 1000);
  const post = (body: Json, who: string) => api('POST', '/events', body, who);
  const postAgent = async (body: Json) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/events', headers: { 'dd-api-key': team.ingestToken, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    if (res.statusCode >= 400) throw new Error(`POST /events (agent) -> ${res.statusCode} ${res.body.slice(0, 200)}`);
  };

  await post(
    {
      title: 'Deployed web-frontend 1.43.0 to prod',
      text: '**web-frontend** `1.42.1` → `1.43.0`\n\n- Product page redesign: new image gallery and size picker (#2291)\n- Upgrade to React 19.1 (#2287)\n\nPipeline: [deploy-prod #8121](https://github.com/acme/web-frontend/actions/runs/8121)',
      date_happened: sec(story.frontendDeploy - 40_000),
      tags: ['service:web-frontend', 'env:prod', 'version:1.43.0', 'team:storefront'],
      source_type_name: 'GitHub',
      alert_type: 'success',
      kind: 'deployment',
      url: 'https://github.com/acme/web-frontend/releases/tag/v1.43.0',
    },
    as.elena,
  );
  await post(
    {
      title: 'Deployed checkout 2.15.0 to prod',
      text: '**checkout** `2.14.3` → `2.15.0` (with order-worker)\n\n- Reserve inventory per line item instead of per order (#1873)\n- Coupons: support stacked promotions (#1868)\n- Spring Boot 3.3.4\n\nPipeline: [release #4512](https://github.com/acme/checkout/actions/runs/4512), approved by Priya Raman',
      date_happened: sec(story.checkoutDeploy - 40_000),
      tags: ['service:checkout', 'env:prod', 'version:2.15.0', 'team:checkout'],
      source_type_name: 'GitHub',
      alert_type: 'success',
      kind: 'deployment',
      url: 'https://github.com/acme/checkout/releases/tag/v2.15.0',
    },
    as.marcus,
  );
  await post(
    {
      title: 'Feature flag one-click-checkout rolled out to 25% of users',
      text: 'Rollout **0% → 25%** in production.\n\nTargeting: `country in (US, CA)`; everyone else keeps the classic checkout.',
      date_happened: sec(story.checkoutDeploy + 57 * MINUTE),
      tags: ['service:checkout', 'env:prod', 'flag:one-click-checkout'],
      source_type_name: 'LaunchDarkly',
      kind: 'feature_flag',
      url: 'https://app.launchdarkly.com/acme/production/features/one-click-checkout',
    },
    as.priya,
  );
  await post(
    {
      title: 'search: enabled fuzzy matching and raised max_result_window to 50000',
      text: 'Terraform apply of `search/prod` (3 changes).\n\n```\n~ index.max_result_window: 10000 → 50000\n~ query.fuzziness: 0 → AUTO\n```',
      date_happened: sec(story.searchDrift - 2 * MINUTE),
      tags: ['service:search', 'env:prod'],
      source_type_name: 'Terraform',
      kind: 'config',
    },
    as.jonas,
  );
  await post(
    {
      title: 'Catalog price cache TTL raised to 10 minutes',
      text: 'Config map `catalog-cache` updated: `PRICE_CACHE_TTL` 120s → 600s.',
      date_happened: sec(now0 - 14 * HOUR - 12 * MINUTE),
      tags: ['service:catalog', 'env:prod'],
      source_type_name: 'Argo CD',
      kind: 'config',
    },
    as.elena,
  );
  await postAgent({
    title: 'Stripe: Elevated error rates and latency on API requests',
    text: 'Stripe is investigating elevated error rates and latency for API requests. Some charge requests may time out.\n\n[status.stripe.com](https://status.stripe.com)',
    date_happened: sec(story.stripeOutage + MINUTE),
    tags: ['provider:stripe', 'status:investigating'],
    source_type_name: 'Statuspage',
    alert_type: 'error',
    kind: 'alert',
    url: 'https://status.stripe.com',
  });
  for (const [at, from, to] of [
    [now0 - 9 * HOUR - 40 * MINUTE, 4, 6],
    [now0 - 5 * HOUR - 5 * MINUTE, 6, 4],
  ] as const) {
    await postAgent({
      title: `HorizontalPodAutoscaler scaled api-gateway from ${from} to ${to} replicas`,
      text: `New size: ${to}; reason: cpu resource utilization (percentage of request) ${to > from ? 'above' : 'below'} target.`,
      date_happened: sec(at),
      tags: ['service:api-gateway', 'env:prod', 'kube_namespace:shop'],
      source_type_name: 'Kubernetes',
      kind: 'infrastructure',
    });
  }
  let restarts = 0;
  for (const t of shop.ooms(now0 - 26 * HOUR, now0)) await postAgent(oomEvent(t, ++restarts));
  oomRestarts = restarts;
  const auto = await scanDeployEvents(ctx, now0);
  log(`change events seeded (${auto} detected from APM versions)`);
}

let oomRestarts = 0;
function oomEvent(t: number, restarts: number): Json {
  return {
    title: `OOMKilled: order-worker pod ${leakyPod.name}`,
    text: `Container \`order-worker\` exceeded its memory limit (2 GiB) and was killed (exit code 137). Restart count: ${restarts}.`,
    date_happened: Math.floor(t / 1000),
    host: leakyPod.host.name,
    tags: ['service:order-worker', 'env:prod', 'kube_namespace:shop', `pod_name:${leakyPod.name}`, `kube_node:${leakyPod.host.name}`],
    source_type_name: 'Kubernetes',
    alert_type: 'warning',
    kind: 'infrastructure',
  };
}

// ------------------------------------------------------------------ live feed

const liveCursor = { next: now0 };
let liveFrom = now0;
let liveMetricsAt = Math.ceil(now0 / MINUTE) * MINUTE;

/** Writes the live shop's telemetry up to `to` (spans, logs, metrics and OOM events). */
async function feed(to: number): Promise<number> {
  const traces = takeTraces(live, liveCursor, to);
  const spans = traces.flatMap((tr) => tr.spans.map(toSpan));
  const logs = [...traces.flatMap((tr) => traceLogs(tr, accessRand.chance(1 / 3))), ...probeLogs(live, liveFrom, to), ...oomLogs(live, liveFrom, to)];
  await writeSpanBatches(spans);
  await writeLogBatches(logs);
  const samples: MetricSampleInput[] = [];
  for (; liveMetricsAt < to; liveMetricsAt += MINUTE) samples.push(...metricsAt(live, liveMetricsAt));
  if (samples.length) await ingestMetrics(ctx, samples, { maxPastMs: HOUR });
  for (const t of live.ooms(liveFrom, to)) {
    await writeChangeEvent(ctx, {
      ts: t,
      kind: 'infrastructure',
      title: `OOMKilled: order-worker pod ${leakyPod.name}`,
      text: `Container \`order-worker\` exceeded its memory limit (2 GiB) and was killed (exit code 137). Restart count: ${++oomRestarts}.`,
      service: 'order-worker',
      env: ENV,
      host: leakyPod.host.name,
      tags: { kube_namespace: 'shop', pod_name: leakyPod.name, kube_node: leakyPod.host.name },
      source: 'kubernetes',
      alertType: 'warning',
    });
  }
  liveFrom = to;
  return spans.length;
}

// ------------------------------------------------------------------ run

try {
  const team = await seedTeam();
  log('team, schedules, escalation policies, on-call services and service definitions created');
  await seedHistory();
  await seedEvents(team);

  // Replay the detection job over the last five hours (5-minute steps) so insights open, evolve
  // and resolve as they would have; nothing pages yet because no rule exists.
  let tm = performance.now();
  let runs = 0;
  for (let t = now0 - 5 * HOUR; t <= now0; t += 5 * MINUTE) {
    const stats = await runDetection(ctx, { now: t, page: false });
    if (stats.errors.length) log(`detection at -${Math.round((now0 - t) / MINUTE)}m: ${stats.errors.join('; ')}`);
    runs++;
  }
  log(`replayed ${runs} detection runs in ${((performance.now() - tm) / 1000).toFixed(1)}s`);

  // Catch up with the clock (seeding took a while), then page through the rules.
  tm = performance.now();
  let caught = 0;
  while (Date.now() - 5_000 - liveFrom > 1_000) caught += await feed(Date.now() - 5_000);
  log(`caught up with the clock: ${caught} spans in ${((performance.now() - tm) / 1000).toFixed(1)}s`);
  await api('POST', '/insights/rules/default');
  await api('POST', '/insights/rules', { name: 'Payments: page on high insights', service: 'payments', minSeverity: 'high', target: 'owner', kinds: [], enabled: true });
  await api('POST', '/insights/rules', { name: 'Page the owner on faulty deployments', service: '*', minSeverity: 'warning', target: 'owner', kinds: ['deployment'], enabled: true });
  await api(
    'POST',
    '/insights/mutes',
    { service: 'search', kinds: ['latency'], reason: 'Known: fuzzy matching makes queries slower until the reindex on Thursday.', until: now0 + 7 * 24 * HOUR },
    await login('jonas@example.com'),
  );
  const final = await runDetection(ctx);
  log(`detection now: ${final.findings} findings, ${final.opened} opened, ${final.paged} paged${final.errors.length ? `, errors: ${final.errors.join('; ')}` : ''}`);
} catch (err) {
  console.error(`Could not seed the insights dev data: ${errorMessage(err)}`);
  if (err instanceof Error && err.stack) console.error(err.stack);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

let feeding = false;
const ticker = setInterval(() => {
  if (feeding) return;
  feeding = true;
  feed(Date.now() - 5_000)
    .catch((err: unknown) => log(`live feed failed: ${errorMessage(err)}`))
    .finally(() => {
      feeding = false;
    });
}, 5_000);

const feedNow = await api<{ stories: Array<{ lead: Json; members: Json[] }>; total: number; counts: { status: Record<string, number> } }>('GET', '/insights?status=open');
console.log(`
  Opsvorn insights dev server is ready at ${baseUrl}  (seeded in ${elapsed()})

  Sign in:   dev@example.com / ${PASSWORD}
  Insights:  ${baseUrl}/insights   (${feedNow.total} open in ${feedNow.stories.length} stories; ${feedNow.counts.status.resolved ?? 0} resolved today)
  Events:    ${baseUrl}/events
  Live:      the shop keeps sending traces, logs and metrics every 5 s; detection runs every minute.
`);
for (const s of feedNow.stories.slice(0, 15)) {
  console.log(`  - [${s.lead.severity}] ${s.lead.title}${s.members.length ? ` (+${s.members.length} related)` : ''}`);
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(ticker);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
