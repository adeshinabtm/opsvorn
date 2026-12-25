/**
 * Dev server for Opsvorn's software catalog and scorecards (/catalog). It runs Opsvorn in memory with
 * the demo's people and on-call services, two hours of the demo shop's traces and logs (so APM
 * discovers services and their dependencies and the scorecard facts have data), a few monitors,
 * SLOs, dashboards and deployments, then imports the demo catalog (Backstage and Datadog YAML) the
 * way `pnpm demo` does, evaluates the scorecards and keeps the shop sending traces.
 *
 *   pnpm build   (once, so the server can serve the web UI)
 *   PORT=4025 pnpm --filter @opsvorn/server exec tsx scripts/dev-catalog.ts
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 */
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeSpans } from '../src/telemetry/traces/store';
import type { LogInput, SpanInput } from '../src/telemetry/types';
import type { CatalogGaps, CatalogListResponse } from '../src/shared/catalog';
import { seed as seedCatalog } from './demo-catalog';
import type { DemoKit } from './demo-kit';
import { createShop, DAY, ENV, HOUR, MINUTE, type SimSpan, type SimTrace } from './demo-shop';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const port = Number(process.env.PORT ?? 4025);
const host = '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
/** The shop is sampled 1 in STRIDE requests; the stored spans count STRIDE times. */
const STRIDE = 3;

const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;
const log = (msg: string) => console.log(`[dev-catalog ${elapsed()}] ${msg}`);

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
/** Like the demo kit's api: paths without /api/ get the /api/v1 prefix. */
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: url.startsWith('/api/') ? url : `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

// ------------------------------------------------------------------ the shop

const now0 = Date.now();
const shop = createShop(now0, 7);
const cursor = { next: now0 - 2 * HOUR };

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

/** Error logs for exceptions and an access log line for the request, all with the trace id. */
function traceLogs(tr: SimTrace): LogInput[] {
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
  if (root) {
    const method = String(root.attrs['http.request.method'] ?? 'GET');
    const path = String(root.attrs['url.path'] ?? root.attrs['http.route'] ?? '/');
    const code = Number(root.attrs['http.response.status_code'] ?? (root.error ? 500 : 200));
    out.push({
      timestamp: Math.round(root.startMs + root.durationMs),
      status: code >= 500 ? 'error' : code >= 400 ? 'warn' : 'info',
      message: `${method} ${path} ${code} ${Math.round(root.durationMs)}ms`,
      service: root.service.name,
      host: root.pod.host.name,
      source: 'nginx',
      env: ENV,
      attributes: { http: { method, status_code: code, url_details: { path } }, duration_ms: Math.round(root.durationMs) },
      tags: { pod_name: root.pod.name, version: root.version, kube_namespace: 'shop' },
      traceId: root.traceId,
      spanId: root.spanId,
    });
  }
  return out;
}

/** Sends the shop's sampled requests from the cursor up to `to`; returns the number of spans. */
async function feed(to: number): Promise<number> {
  const spans: SpanInput[] = [];
  const records: LogInput[] = [];
  while (cursor.next < to) {
    const tr = shop.trace(cursor.next);
    for (const s of tr.spans) spans.push(toSpan(s));
    records.push(...traceLogs(tr));
    cursor.next += ((STRIDE * 1000) / shop.traffic(cursor.next)) * (0.5 + shop.rand.next());
  }
  // Batches hold whole traces, so every span finds its parent.
  for (let start = 0; start < spans.length; ) {
    let end = Math.min(spans.length, start + 3000);
    while (end < spans.length && spans[end]!.traceId === spans[end - 1]!.traceId) end++;
    await writeSpans(ctx, spans.slice(start, end), { weight: STRIDE });
    start = end;
  }
  for (let i = 0; i < records.length; i += 5000) await writeLogs(ctx, records.slice(i, i + 5000));
  return spans.length;
}

// ------------------------------------------------------------------ people, on-call and signals

async function seedTeam() {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: 'dev@example.com', password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api('GET', '/auth/me');
  const person = async (name: string, email: string, role: string) => (await api('POST', '/users', { name, email, role, password: PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder');
  // No SMTP server here: nobody gets emailed when a monitor pages.
  for (const user of [ada, grace, alan, katherine]) {
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }

  const today = now0 - (now0 % DAY);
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
  const policy = (name: string, scheduleId: string) => api('POST', '/escalation-policies', { name, repeat: 1, steps: [{ delayMinutes: 10, targets: [{ type: 'schedule', id: scheduleId }] }] });
  const platformPolicy = await policy('Platform default', platformSchedule.id);
  const paymentsPolicy = await policy('Payments critical', paymentsSchedule.id);
  const service = async (name: string, description: string, p: Json) => (await api('POST', '/services', { name, description, escalationPolicyId: p.id })).id as string;
  const services = {
    storefront: await service('Storefront', 'Public website and sign-in.', platformPolicy),
    checkout: await service('Checkout', 'Cart and order APIs.', paymentsPolicy),
    payments: await service('Payments', 'Card processing and refunds.', paymentsPolicy),
    search: await service('Search', 'Product search API.', platformPolicy),
    infrastructure: await service('Infrastructure', 'Databases, caches and scheduled jobs.', platformPolicy),
    assistants: await service('AI assistants', 'Support assistant and ticket triage (LLM apps).', platformPolicy),
  };
  return { people: { ada, grace, alan, katherine }, services };
}

type Team = Awaited<ReturnType<typeof seedTeam>>;

/** Monitors, SLOs, dashboards and deployments: what the scorecard rules look for. */
async function seedSignals({ services }: Team) {
  const apmMonitor = async (service: string, oncall: string | null, kind: 'p95' | 'errors', critical: number, warning: number) =>
    (await api('POST', '/monitors', {
      type: 'apm',
      name: `${service} ${kind === 'p95' ? 'p95 latency' : 'error rate'}`,
      serviceId: oncall,
      severity: 'high',
      intervalSeconds: 60,
      autoResolve: true,
      tags: [`service:${service}`, 'prod'],
      config: {
        queries: [{ name: 'a', source: 'spans', query: `service:${service} env:prod`, measure: kind === 'p95' ? { agg: 'p95', field: '@duration' } : { agg: 'error_rate' }, entryOnly: true }],
        window: 300,
        aggregation: 'avg',
        thresholds: { critical, warning },
      },
    })) as Json;
  await apmMonitor('web-frontend', services.storefront, 'p95', 3000, 1500);
  const frontendErrors = await apmMonitor('web-frontend', services.storefront, 'errors', 10, 5);
  await apmMonitor('api-gateway', services.infrastructure, 'p95', 3000, 1500);
  await apmMonitor('api-gateway', services.infrastructure, 'errors', 10, 5);
  await apmMonitor('checkout', services.checkout, 'p95', 4000, 2000);
  const checkoutErrors = await apmMonitor('checkout', services.checkout, 'errors', 25, 10);
  await apmMonitor('payments', services.payments, 'p95', 5000, 3000);
  const paymentErrors = await apmMonitor('payments', services.payments, 'errors', 40, 25);
  await apmMonitor('search', null, 'p95', 3000, 1500);

  await api('POST', '/slos', { name: 'Storefront availability', monitorIds: [frontendErrors.id], target: 99.5, windowDays: 30, serviceId: services.storefront });
  await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [checkoutErrors.id], target: 99.9, windowDays: 30, serviceId: services.checkout });
  await api('POST', '/slos', { name: 'Payments availability', monitorIds: [paymentErrors.id], target: 99.95, windowDays: 30, serviceId: services.payments });

  await api('POST', '/dashboards', { title: 'Storefront performance', tags: ['service:web-frontend', 'team:storefront'] });
  await api('POST', '/dashboards', { title: 'Checkout overview', tags: ['service:checkout', 'team:payments'] });

  const story = shop.story;
  for (const [service, version, ts] of [
    ['web-frontend', '1.43.0', story.frontendDeploy],
    ['checkout', '2.15.0', story.checkoutDeploy],
    ['order-worker', '2.15.0', story.checkoutDeploy + 2 * MINUTE],
    ['payments', '1.31.0', now0 - 3 * DAY],
    ['api-gateway', '3.8.2', now0 - 6 * DAY],
  ] as const) {
    await writeChangeEvent(ctx, { ts, kind: 'deployment', title: `Deployed ${service} ${version}`, service, env: ENV, version, source: 'Argo CD' });
  }
}

// ------------------------------------------------------------------ run

try {
  const team = await seedTeam();
  log('people, schedules, escalation policies and on-call services created');
  let tm = performance.now();
  const spans = await feed(now0 - 5_000);
  log(`two hours of the shop: ${spans} spans with their logs in ${((performance.now() - tm) / 1000).toFixed(1)}s`);
  await seedSignals(team);
  log('monitors, SLOs, dashboards and deployments created');

  tm = performance.now();
  const person = (u: Json) => ({ id: String(u.id), name: String(u.name), email: String(u.email) });
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: baseUrl,
    cachePort: 0,
    start: now0,
    story: {
      people: { ada: person(team.people.ada), grace: person(team.people.grace), alan: person(team.people.alan), katherine: person(team.people.katherine) },
      services: { checkout: team.services.checkout, payments: team.services.payments, search: team.services.search },
      statusPage: { id: '', component: () => '' },
      opsChannelId: '',
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log,
  };
  const pillar = await seedCatalog(kit);
  log(`catalog imported, rules evaluated and history made up in ${((performance.now() - tm) / 1000).toFixed(1)}s`);
  for (const line of pillar?.lines ?? []) log(line.trim());
} catch (err) {
  console.error(`Could not seed the catalog dev data: ${errorMessage(err)}`);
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
}, 10_000);

const list = await api<CatalogListResponse>('GET', '/catalog/entities?limit=1');
const gaps = await api<CatalogGaps>('GET', '/catalog/gaps');
const levels = new Map(list.facets.level.map((f) => [f.value, f.count]));
console.log(`
  Opsvorn catalog dev server is ready at ${baseUrl}  (seeded in ${elapsed()})

  Sign in:     dev@example.com / ${PASSWORD}
  Catalog:     ${baseUrl}/catalog   (${list.total} entities; ${[...levels].map(([level, n]) => `${level} ${n}`).join(', ')})
  Scorecards:  ${baseUrl}/catalog/scorecards
  Gaps:        ${baseUrl}/catalog/gaps   (${gaps.unowned.length} unowned, ${gaps.noOncall.length} without on-call, ${gaps.silent.length} silent, ${gaps.drift.length} drifted dependencies)
  Live:        the shop keeps sending traces and logs every 10 s; scorecards are re-evaluated every 5 minutes.
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(ticker);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
