// The QA crawls' workspace (test/qa-api.test.ts): a compact copy of the `pnpm demo` core story
// (people, paging, services, monitors against a local fake shop, a status page, SLOs, alerts,
// incidents and a little telemetry) plus every pillar's demo seed from scripts/demo-pillars.ts.
// Everything targets 127.0.0.1; the engine stays off, so nothing runs in the background.
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { LightMyRequestResponse } from 'fastify';
import type { createOpsvorn } from '../src/app';
import type { DemoKit } from './demo-kit';
import { seedIncidents } from './demo-incidents';
import { type DemoApi, seedObservability } from './demo-observability';
import { seedPillars } from './demo-pillars';

type Json = Record<string, any>;
type Opsvorn = Awaited<ReturnType<typeof createOpsvorn>>;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const QA_PASSWORD = 'qa-password';

export interface QaSeedOptions {
  opsvorn: Opsvorn;
  /** Session cookie of the owner (the demo's Ada). */
  cookie: string;
  /** Run every pillar's demo seed too (default true). */
  pillars?: boolean;
}

export interface QaSeed {
  shopUrl: string;
  cachePort: number;
  ingestKey: string;
  people: Record<'grace' | 'alan' | 'katherine', { id: string; email: string; cookie: string }>;
  services: Record<'storefront' | 'checkout' | 'payments' | 'search' | 'infra' | 'ai', string>;
  monitors: Record<string, string>;
  statusPageId: string;
  /** "Demo data for X failed: ..." lines from the pillar seeds, and anything else the seed logged. */
  log: string[];
  /** Webhook deliveries per receiver (pages and channel notifications). */
  deliveries: Record<string, number>;
  close(): Promise<void>;
}

export function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie in response (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

/** A JSON client for /api/v1 (and root paths starting with /api/ or /v2/) that throws on HTTP errors. */
export function apiAs(opsvorn: Opsvorn, cookie: string): DemoApi {
  return async <T = Json>(method: string, url: string, body?: unknown): Promise<T> => {
    const res = await opsvorn.app.inject({
      method: method as 'GET',
      url: url.startsWith('/api/') || url.startsWith('/v2/') ? url : `/api/v1${url}`,
      payload: body as Json,
      headers: { cookie },
    });
    if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    return (res.body ? res.json() : {}) as T;
  };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

/** The demo's fake Acme shop, minus the delays: its payments API fails on purpose. */
async function startShop(deliveries: Record<string, number>): Promise<{ server: http.Server; url: string }> {
  const page = (title: string, body: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
    `<body><header><strong>Acme Shop</strong><a id="login" href="/login">Sign in</a></header><main>${body}</main></body></html>`;
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://shop.local');
      const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      const html = (title: string, body: string) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(title, body));
      const signedIn = /^Bearer demo-/.test(req.headers.authorization ?? '');
      if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
        await readBody(req);
        const name = url.pathname.slice('/hooks/'.length);
        deliveries[name] = (deliveries[name] ?? 0) + 1;
        res.writeHead(204).end();
        return;
      }
      switch (`${req.method} ${url.pathname}`) {
        case 'GET /':
          return html('Acme Shop', '<h1>Acme Shop</h1><div class="card">Trail runners</div>');
        case 'GET /login':
          return html('Sign in', '<h1>Sign in</h1><form method="post" action="/login"><input id="email" name="email"><input id="password" name="password" type="password"><button type="submit">Sign in</button></form>');
        case 'POST /login':
          await readBody(req);
          return html('Account', '<h1>Welcome back</h1>');
        case 'GET /api/health':
          return json(200, { status: 'ok', version: '2.14.0', database: 'ok' });
        case 'GET /api/search':
          return json(200, { query: url.searchParams.get('q'), results: 24 });
        case 'GET /api/payments/health':
          return json(503, { status: 'unavailable', error: 'card processor timed out' });
        case 'POST /api/login':
          await readBody(req);
          return json(200, { token: `demo-${Date.now().toString(36)}` });
        case 'POST /api/cart':
          await readBody(req);
          return signedIn ? json(201, { cartId: 'cart_7f3a', items: 1 }) : json(401, { error: 'unauthorized' });
        case 'POST /api/checkout':
          await readBody(req);
          return signedIn ? json(200, { status: 'confirmed', orderId: 'ord_1' }) : json(401, { error: 'unauthorized' });
        default:
          return json(404, { error: 'not found' });
      }
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const hex = (n: number, len: number) => n.toString(16).padStart(len, '0');
const attrs = (o: Record<string, string | number | boolean>) =>
  Object.entries(o).map(([key, v]) => ({
    key,
    value: typeof v === 'number' ? (Number.isInteger(v) ? { intValue: v } : { doubleValue: v }) : typeof v === 'boolean' ? { boolValue: v } : { stringValue: v },
  }));

/** A few minutes of OTLP traces, logs and metrics from two services, so trace, log and metric routes have data. */
async function sendTelemetry(opsvorn: Opsvorn, key: string): Promise<void> {
  const post = async (url: string, body: unknown) => {
    const res = await opsvorn.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    if (res.statusCode >= 300) throw new Error(`POST ${url} -> ${res.statusCode} ${res.body.slice(0, 200)}`);
  };
  const now = Date.now();
  const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);
  const resource = (service: string) => ({ attributes: attrs({ 'service.name': service, 'deployment.environment': 'prod', 'service.version': '2.14.0', 'host.name': `${service}-1` }) });
  const spans: Json[] = [];
  const children: Json[] = [];
  for (let i = 0; i < 20; i++) {
    const start = now - (20 - i) * 15_000;
    const traceId = hex(0xabc000 + i, 32);
    const root = hex(0x1000 + i, 16);
    const failed = i % 5 === 0;
    spans.push({
      traceId,
      spanId: root,
      name: 'POST /api/checkout',
      kind: 2,
      startTimeUnixNano: ns(start),
      endTimeUnixNano: ns(start + 120 + i * 7),
      attributes: attrs({ 'http.request.method': 'POST', 'http.route': '/api/checkout', 'http.response.status_code': failed ? 502 : 200 }),
      status: failed ? { code: 2, message: 'card processor timed out' } : { code: 1 },
    });
    children.push({
      traceId,
      spanId: hex(0x2000 + i, 16),
      parentSpanId: root,
      name: 'POST /charges',
      kind: 3,
      startTimeUnixNano: ns(start + 10),
      endTimeUnixNano: ns(start + 100 + i * 5),
      attributes: attrs({ 'http.request.method': 'POST', 'server.address': 'api.stripe.test', 'http.response.status_code': failed ? 504 : 200 }),
      status: failed ? { code: 2, message: 'timeout' } : { code: 1 },
    });
  }
  await post('/v1/traces', {
    resourceSpans: [
      { resource: resource('checkout'), scopeSpans: [{ scope: { name: 'qa' }, spans }] },
      { resource: resource('payments'), scopeSpans: [{ scope: { name: 'qa' }, spans: children }] },
    ],
  });
  await post('/v1/logs', {
    resourceLogs: [
      {
        resource: resource('checkout'),
        scopeLogs: [
          {
            scope: { name: 'qa' },
            logRecords: Array.from({ length: 30 }, (_, i) => ({
              timeUnixNano: ns(now - (30 - i) * 10_000),
              severityText: i % 6 === 0 ? 'ERROR' : 'INFO',
              severityNumber: i % 6 === 0 ? 17 : 9,
              body: { stringValue: i % 6 === 0 ? `charge failed: card processor timed out (order ord_${i})` : `order ord_${i} placed` },
              attributes: attrs({ 'order.id': `ord_${i}` }),
              traceId: hex(0xabc000 + (i % 20), 32),
              spanId: hex(0x1000 + (i % 20), 16),
            })),
          },
        ],
      },
    ],
  });
  await post('/v1/metrics', {
    resourceMetrics: [
      {
        resource: resource('checkout'),
        scopeMetrics: [
          {
            scope: { name: 'qa' },
            metrics: [
              {
                name: 'checkout.orders',
                sum: {
                  aggregationTemporality: 1,
                  isMonotonic: true,
                  dataPoints: Array.from({ length: 10 }, (_, i) => ({ startTimeUnixNano: ns(now - (11 - i) * MINUTE), timeUnixNano: ns(now - (10 - i) * MINUTE), asDouble: 20 + i, attributes: attrs({ status: 'ok' }) })),
                },
              },
              {
                name: 'system.cpu.utilization',
                gauge: { dataPoints: Array.from({ length: 10 }, (_, i) => ({ timeUnixNano: ns(now - (10 - i) * MINUTE), asDouble: 0.4 + i / 50, attributes: attrs({ cpu: 'cpu0' }) })) },
              },
            ],
          },
        ],
      },
    ],
  });
}

export async function seedQa(opts: QaSeedOptions): Promise<QaSeed> {
  const { opsvorn } = opts;
  const { app, ctx } = opsvorn;
  const api = apiAs(opsvorn, opts.cookie);
  const log: string[] = [];
  const deliveries: Record<string, number> = {};
  const shop = await startShop(deliveries);
  const cache = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.end('+PONG\r\n');
  });
  await new Promise<void>((resolve) => cache.listen(0, '127.0.0.1', resolve));
  const cachePort = (cache.address() as AddressInfo).port;
  let stopPillars: () => Promise<void> = async () => {};
  const close = async () => {
    await stopPillars().catch(() => undefined);
    shop.server.closeAllConnections();
    await new Promise((resolve) => shop.server.close(resolve));
    await new Promise((resolve) => cache.close(resolve));
  };

  try {
    const ada = await api('GET', '/auth/me');
    const person = async (name: string, slug: string, role: string) => {
      const email = `${slug}@example.com`;
      const { user } = await api('POST', '/users', { name, email, role, password: QA_PASSWORD });
      const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: QA_PASSWORD } });
      return { ...(user as Json), email, cookie: cookieOf(res) } as Json;
    };
    const grace = await person('Grace Hopper', 'grace', 'admin');
    const alan = await person('Alan Turing', 'alan', 'responder');
    const katherine = await person('Katherine Johnson', 'katherine', 'responder');
    for (const [user, slug] of [
      [ada, 'ada'],
      [grace, 'grace'],
      [alan, 'alan'],
      [katherine, 'katherine'],
    ] as const) {
      for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
        if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
      }
      const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shop.url}/hooks/${slug}` } });
      await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
    }

    const now = Date.now();
    const today = now - (now % DAY);
    const platformSchedule = await api('POST', '/schedules', {
      name: 'Platform primary',
      timezone: 'Europe/London',
      layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(today - 2 * DAY).toISOString(), participants: [ada.id, alan.id, grace.id] }],
    });
    const paymentsSchedule = await api('POST', '/schedules', {
      name: 'Payments primary',
      timezone: 'America/Chicago',
      layers: [{ name: 'Daily rotation', rotationType: 'daily', shiftLength: 1, startAt: new Date(today - 3 * DAY).toISOString(), participants: [katherine.id, grace.id] }],
    });
    const opsChannel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${shop.url}/hooks/ops` } });
    const paymentsChannel = await api('POST', '/channels', { name: 'Payments webhook', type: 'webhook', config: { url: `${shop.url}/hooks/payments` } });
    const platformPolicy = await api('POST', '/escalation-policies', {
      name: 'Platform default',
      repeat: 2,
      steps: [
        { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }, { type: 'channel', id: opsChannel.id }] },
        { delayMinutes: 15, targets: [{ type: 'user', id: grace.id }] },
      ],
    });
    const paymentsPolicy = await api('POST', '/escalation-policies', {
      name: 'Payments critical',
      repeat: 3,
      steps: [
        { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }, { type: 'channel', id: paymentsChannel.id }] },
        { delayMinutes: 15, targets: [{ type: 'user', id: ada.id }] },
      ],
    });
    const service = async (name: string, policy: Json) => (await api('POST', '/services', { name, description: `${name} (QA)`, escalationPolicyId: policy.id })).id as string;
    const services = {
      storefront: await service('Storefront', platformPolicy),
      checkout: await service('Checkout', paymentsPolicy),
      payments: await service('Payments', paymentsPolicy),
      search: await service('Search', platformPolicy),
      infra: await service('Infrastructure', platformPolicy),
      ai: await service('AI assistants', platformPolicy),
    };

    const monitor = async (body: Json) => (await api('POST', '/monitors', body)) as Json;
    const m = {
      storefront: await monitor({ type: 'http', name: 'Storefront home page', intervalSeconds: 30, serviceId: services.storefront, severity: 'high', tags: ['storefront', 'prod'], config: { url: `${shop.url}/`, keyword: 'Acme Shop' } }),
      checkoutApi: await monitor({
        type: 'http',
        name: 'Checkout API health',
        intervalSeconds: 30,
        serviceId: services.checkout,
        severity: 'critical',
        tags: ['checkout', 'prod'],
        config: { url: `${shop.url}/api/health`, expectedStatus: '200-299', assertions: [{ source: 'json', property: '$.status', operator: 'eq', target: 'ok' }] },
      }),
      search: await monitor({ type: 'http', name: 'Search API', intervalSeconds: 30, serviceId: services.search, severity: 'warning', tags: ['search', 'prod'], config: { url: `${shop.url}/api/search?q=boots`, expectedStatus: '200' } }),
      payments: await monitor({
        type: 'http',
        name: 'Payments gateway',
        intervalSeconds: 20,
        failureThreshold: 2,
        serviceId: services.payments,
        severity: 'critical',
        tags: ['payments', 'prod'],
        config: { url: `${shop.url}/api/payments/health`, expectedStatus: '200-299' },
      }),
      checkoutFlow: await monitor({
        type: 'api',
        name: 'Checkout flow (multi-step API)',
        intervalSeconds: 60,
        serviceId: services.checkout,
        severity: 'critical',
        tags: ['checkout', 'synthetic'],
        config: {
          variables: { base: shop.url },
          steps: [
            { name: 'Log in', method: 'POST', url: '{{base}}/api/login', body: '{}', assertions: [{ source: 'status', operator: 'eq', target: 200 }], extract: [{ name: 'token', source: 'json', path: '$.token' }] },
            { name: 'Add to cart', method: 'POST', url: '{{base}}/api/cart', headers: { authorization: 'Bearer {{token}}' }, body: '{}', assertions: [{ source: 'status', operator: 'eq', target: 201 }] },
          ],
        },
      }),
      cache: await monitor({ type: 'tcp', name: 'Session cache (Redis)', intervalSeconds: 30, serviceId: services.infra, severity: 'high', tags: ['infra'], config: { host: '127.0.0.1', port: cachePort } }),
      backup: await monitor({ type: 'heartbeat', name: 'Nightly database backup', intervalSeconds: 86_400, serviceId: services.infra, severity: 'high', tags: ['infra', 'cron'], config: { graceSeconds: 3600 } }),
    };
    const journey = await monitor({
      type: 'browser',
      name: 'Storefront sign-in journey',
      intervalSeconds: 300,
      timeoutMs: 60_000,
      serviceId: services.storefront,
      severity: 'high',
      tags: ['storefront', 'synthetic', 'browser'],
      config: {
        steps: [
          { action: 'goto', value: `${shop.url}/`, name: 'Open the home page' },
          { action: 'assert_text', selector: 'h1', value: 'Acme Shop', name: 'Home page renders' },
        ],
      },
    });
    await app.inject({ method: 'GET', url: `${new URL(m.backup.pushUrl as string).pathname}?msg=backup+completed&ms=84000` });

    const page = await api('POST', '/status-pages', {
      slug: 'acme',
      title: 'Acme Status',
      description: 'Live status of the Acme Shop website and APIs.',
      components: [
        { name: 'Storefront', monitorIds: [m.storefront.id, journey.id, m.cache.id] },
        { name: 'Checkout', monitorIds: [m.checkoutApi.id, m.checkoutFlow.id] },
        { name: 'Search', monitorIds: [m.search.id] },
        { name: 'Payments', monitorIds: [m.payments.id] },
      ],
    });
    const componentId = (name: string) => (page.components as Json[]).find((c) => c.name === name)!.id as string;
    await api('POST', '/maintenance', {
      title: 'Redis 7.2 upgrade',
      monitorIds: [m.cache.id],
      strategy: 'once',
      startsAt: new Date(today + DAY + 2 * HOUR).toISOString(),
      endsAt: new Date(today + DAY + 3 * HOUR).toISOString(),
    });
    await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [m.checkoutApi.id, m.checkoutFlow.id], target: 99.9, windowDays: 30, serviceId: services.checkout });
    await api('POST', '/slos', { name: 'Payments availability', monitorIds: [m.payments.id], target: 99.95, windowDays: 30, serviceId: services.payments, burnAlert: true });

    const eventsKey = await api('POST', `/services/${services.infra}/integration-keys`, { name: 'Events API', type: 'pagerduty' });
    await api('POST', '/v2/enqueue', { routing_key: eventsKey.token, event_action: 'trigger', dedup_key: 'disk-db-2', payload: { summary: 'Disk usage 91% on db-2', severity: 'warning', source: 'db-2' } });
    const disk = (await api('GET', '/alerts?status=all&q=db-2')).items[0] as Json;
    await api('POST', `/alerts/${disk.id}/ack`);
    await api('POST', `/alerts/${disk.id}/note`, { message: 'Expanding the volume.' });
    await api('POST', '/api-keys', { name: 'Grafana (read-only)', role: 'viewer' });

    const ingestKey = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'QA OpenTelemetry Collector' })).token;
    await sendTelemetry(opsvorn, ingestKey).catch((err: unknown) => log.push(`Telemetry failed: ${String(err)}`));
    await seedObservability(api).catch((err: unknown) => log.push(`Observability monitors failed: ${String(err)}`));

    const storyStart = Date.now();
    const signedIn = (p: Json) => ({ id: String(p.id), api: apiAs(opsvorn, p.cookie as string) });
    await seedIncidents({
      ctx,
      people: { ada: { id: String(ada.id), api }, grace: signedIn(grace), alan: signedIn(alan), katherine: signedIn(katherine) },
      statusPage: { id: page.id as string, component: componentId },
      services: { checkout: services.checkout, payments: services.payments, search: services.search },
      monitors: { payments: m.payments.id as string, checkoutApi: m.checkoutApi.id as string, search: m.search.id as string },
      opsChannelId: opsChannel.id as string,
      start: storyStart,
    });

    if (opts.pillars !== false) {
      const who = (p: Json) => ({ id: String(p.id), name: p.name as string, email: p.email as string });
      const kit: DemoKit = {
        ctx,
        api,
        app,
        baseUrl: ctx.config.baseUrl,
        shopUrl: shop.url,
        cachePort,
        start: storyStart,
        story: {
          people: { ada: who(ada), grace: who(grace), alan: who(alan), katherine: who(katherine) },
          services: { checkout: services.checkout, payments: services.payments, search: services.search },
          statusPage: { id: page.id as string, component: componentId },
          opsChannelId: opsChannel.id as string,
        },
        ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
        log: (message) => log.push(message),
      };
      const pillars = await seedPillars(kit);
      stopPillars = () => pillars.stop();
    }

    const pick = (p: Json) => ({ id: String(p.id), email: p.email as string, cookie: p.cookie as string });
    return {
      shopUrl: shop.url,
      cachePort,
      ingestKey,
      people: { grace: pick(grace), alan: pick(alan), katherine: pick(katherine) },
      services,
      monitors: Object.fromEntries(Object.entries({ ...m, journey }).map(([k, v]) => [k, String(v.id)])),
      statusPageId: page.id as string,
      log,
      deliveries,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}
