/**
 * Runs Opsvorn in memory with the SLO demo data, for working on SLOs:
 *
 *   PORT=4044 pnpm --filter @opsvorn/server exec tsx scripts/dev-slo.ts
 *
 * - the SLOs of `pnpm demo` (scripts/demo-slo.ts) with their history, corrections and timelines: a
 *   request-ratio checkout SLO paging on a fast burn, a latency time-slice SLO with a ticket open, a
 *   calendar-month search SLO out of budget with its releases frozen, and a monitor SLO whose
 *   monitor checks a local HTTP target; plus a monthly report;
 * - checkout and search spans answered by a synthetic query override that follows the demo story
 *   (the checkout deploy 3 hours ago, the Stripe outage 34 minutes ago, the Elasticsearch drift), so
 *   the live refresh, the editor preview and grouped SLIs (by `resource`) have data;
 * - an on-call schedule, an escalation policy, services and a local webhook, so burn-rate alerts page
 *   someone and notifications are delivered.
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk; stop it with Ctrl+C.
 *
 *   PORT  port for the UI/API (default 4044)
 *   HOST  interface to bind (default 127.0.0.1)
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { badRequest, errorMessage } from '../src/lib/util';
import { groupKey, groupLabel, type Point, type SeriesResult, type TelemetryQuery } from '../src/shared/query';
import { compileSearchMatcher, tryParseSearch } from '../src/shared/search';
import { queryStores, setTelemetryQueryOverride, type QueryRange, type QueryRunner, type SourceResult } from '../src/telemetry/query';
import type { DemoKit } from './demo-kit';
import { storyFor } from './demo-shop';
import { diurnal, searchFactor, seed, stripeShare } from './demo-slo';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const port = Number(process.env.PORT?.trim() || 4044);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

/** The story is anchored here: the Stripe outage began 34 minutes before the start. */
const T0 = Date.now();
const story = storyFor(T0);

// ------------------------------------------------------------------ synthetic spans

/** Entry spans of one service, resource and outcome; rates are per minute. */
interface SpanClass {
  attrs: Record<string, string>;
  text: string;
  rate: (t: number) => number;
  /** p95 latency in ms. */
  p95: (t: number) => number;
}

const checkoutErrorShare = (t: number) => (t >= story.checkoutDeploy ? 0.0107 : 0.0004);
const searchErrorShare = (t: number) => 0.0028 * searchFactor(t, story) ** 2;
/** Checkout gets slower after the deploy and slower again while Stripe calls time out. */
const checkoutP95 = (t: number) => (t >= story.checkoutDeploy ? 235 : 205) + 25 * Math.min(1, Math.max(0, (t - story.stripeOutage) / (12 * MINUTE)));

function spanClasses(): SpanClass[] {
  const classes: SpanClass[] = [];
  const add = (service: string, resource: string, status: 'ok' | 'error', rate: SpanClass['rate'], p95: SpanClass['p95']) =>
    classes.push({ attrs: { service, env: 'prod', resource, status }, text: `${resource} ${status}`, rate, p95 });
  const checkout = (t: number) => 18.5 * diurnal(t);
  for (const [resource, share, stripe] of [
    ['POST /api/orders', 0.4, true],
    ['GET /api/cart', 0.35, false],
    ['POST /api/cart/items', 0.25, false],
  ] as const) {
    // Stripe timeouts fail order placement only
    const errors = (t: number) => checkoutErrorShare(t) + (stripe ? stripeShare(t, story) / share : 0);
    add('checkout', resource, 'ok', (t) => checkout(t) * share * (1 - errors(t)), checkoutP95);
    add('checkout', resource, 'error', (t) => checkout(t) * share * errors(t), (t) => (stripe && t >= story.stripeOutage ? 10_000 : 900));
  }
  const search = (t: number) => 13.2 * diurnal(t);
  for (const [resource, share] of [
    ['GET /api/search', 0.8],
    ['GET /api/suggest', 0.2],
  ] as const) {
    add('search', resource, 'ok', (t) => search(t) * share * (1 - searchErrorShare(t)), (t) => 140 * searchFactor(t, story));
    add('search', resource, 'error', (t) => search(t) * share * searchErrorShare(t), () => 5000);
  }
  return classes;
}
const SPAN_CLASSES = spanClasses();

/** A uniform number in [0, 1) that only depends on its inputs. */
function hash01(...parts: number[]): number {
  let h = 0x811c9dc5;
  for (const p of parts) {
    h = Math.imul(h ^ (p >>> 0), 0x01000193);
    h = Math.imul(h ^ Math.floor(p / 4_294_967_296), 0x01000193);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4_294_967_296;
}

/** A Poisson draw for `mean` from the uniform `u` (and `v` for large means). */
function poisson(mean: number, u: number, v: number): number {
  if (mean <= 0) return 0;
  if (mean > 50) return Math.max(0, Math.round(mean + Math.sqrt(mean) * Math.sqrt(-2 * Math.log(1 - u)) * Math.cos(2 * Math.PI * v)));
  let k = 0;
  let p = Math.exp(-mean);
  let cdf = p;
  while (u > cdf && k < 1000) {
    k++;
    p *= mean / k;
    cdf += p;
  }
  return k;
}

/** Spans of the class in [t, t + step), cut at `end`; the same bucket always gets the same count. */
function bucketCount(index: number, c: SpanClass, t: number, step: number, end: number): number {
  const len = Math.min(t + step, end) - t;
  if (len <= 0) return 0;
  return poisson(c.rate(t + len / 2) * (len / MINUTE), hash01(index, t, step, 1), hash01(index, t, step, 2));
}

function measureValue(agg: string, classes: { c: SpanClass; n: number }[], t: number, step: number): number | null {
  const total = classes.reduce((a, x) => a + x.n, 0);
  if (agg === 'count') return total;
  if (!total) return null;
  if (agg === 'error_rate') return (100 * classes.reduce((a, x) => a + (x.c.attrs.status === 'error' ? x.n : 0), 0)) / total;
  // the p95 of the busiest outcome moves when errors are a big share; otherwise the ok spans set it
  const errors = classes.filter((x) => x.c.attrs.status === 'error').reduce((a, x) => a + x.n, 0);
  const ref = (errors / total > 0.05 ? classes.find((x) => x.c.attrs.status === 'error' && x.n) : classes.find((x) => x.c.attrs.status === 'ok' && x.n)) ?? classes.find((x) => x.n)!;
  const p95 = ref.c.p95(t + step / 2) * (1 + 0.36 * (hash01(t, step, 7) - 0.5));
  const scale: Record<string, number> = { avg: 0.55, min: 0.08, p50: 0.5, p75: 0.72, p90: 0.88, p95: 1, p99: 1.45, max: 2.1, sum: 0.55 * total };
  return Math.round(p95 * (scale[agg] ?? 1) * 10) / 10;
}

function runSpans(q: TelemetryQuery, range: QueryRange): SourceResult {
  const parsed = tryParseSearch(q.query.trim());
  if (parsed.error) throw badRequest(`Invalid spans search: ${parsed.error.message}`);
  const match = compileSearchMatcher<SpanClass>(parsed.node, { get: (c, f) => c.attrs[f], text: (c) => c.text, durationFields: new Set(['@duration']) });
  const agg = q.measure?.agg ?? 'count';
  const groups = new Map<string, { group: Record<string, string>; members: [number, SpanClass][] }>();
  SPAN_CLASSES.forEach((c, i) => {
    if (!match(c)) return;
    const group = Object.fromEntries((q.groupBy ?? []).map((f) => [f, c.attrs[f] ?? 'N/A']));
    const key = groupKey(group);
    const g = groups.get(key) ?? { group, members: [] };
    g.members.push([i, c]);
    groups.set(key, g);
  });
  const end = Math.min(range.to, Date.now());
  const series: SeriesResult[] = [];
  for (const g of groups.values()) {
    const points: Point[] = [];
    for (let t = range.from; t < end; t += range.step) {
      const counts = g.members.map(([i, c]) => ({ c, n: bucketCount(i, c, t, range.step, end) }));
      points.push([t, measureValue(agg, counts, t, range.step)]);
    }
    const unit = agg === 'error_rate' ? 'percent' : agg === 'count' ? undefined : 'millisecond';
    series.push({ group: g.group, label: groupLabel(g.group) || q.query.trim() || '*', points, ...(unit ? { unit } : {}) });
  }
  return { series: series.slice(0, q.limit ?? 100), warnings: [] };
}

const syntheticQueries: QueryRunner = async (ctx, q, range) => (q.source === 'spans' ? runSpans(q, range) : queryStores(ctx, q, range));

// ------------------------------------------------------------------ a local target and webhook sink

/** The storefront answers 200, except for 2 minutes every half hour; webhooks are accepted and dropped. */
const target = createServer((req, res) => {
  if (req.method === 'POST') {
    req.resume();
    req.on('end', () => res.writeHead(204).end());
    return;
  }
  const down = Date.now() % (30 * MINUTE) < 2 * MINUTE;
  res.writeHead(down ? 503 : 200, { 'content-type': 'text/html' }).end(down ? 'Service Unavailable' : '<h1>Acme Shop</h1>');
});
await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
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
  target.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;
setTelemetryQueryOverride(syntheticQueries);

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: url.startsWith('/api/') ? url : `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedWorkspace(): Promise<DemoKit> {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const me = await api('GET', '/auth/me');
  // There is no SMTP server here: drop the email contact method so paging does not log delivery errors.
  for (const cm of await api<Json[]>('GET', `/users/${me.id}/contact-methods`)) {
    if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
  }
  const person = async (name: string, email: string) => {
    const u = await api('POST', '/users', { name, email, role: 'responder', password: PASSWORD });
    return { id: u.id as string, name, email };
  };
  const grace = await person('Grace Hopper', 'grace@example.com');
  const alan = await person('Alan Turing', 'alan@example.com');
  const katherine = await person('Katherine Johnson', 'katherine@example.com');

  const schedule = await api('POST', '/schedules', {
    name: 'Checkout on-call',
    description: 'Weekly rotation.',
    timezone: 'UTC',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(T0 - 2 * DAY).toISOString(), participants: [me.id] }],
  });
  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${targetUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Checkout paging',
    repeat: 1,
    steps: [{ delayMinutes: 15, targets: [{ type: 'schedule', id: schedule.id }] }],
  });
  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  const checkout = await service('Checkout', 'Cart and order APIs.');
  const payments = await service('Payments', 'Card processing and refunds.');
  const search = await service('Search', 'Product search and suggestions.');
  const storefront = await service('Storefront', 'The web shop.');

  // a monitor SLO for the seed to give policies and a correction, fed by a local HTTP check
  const monitor = await api('POST', '/monitors', {
    type: 'http',
    name: 'Storefront home page',
    intervalSeconds: 30,
    serviceId: storefront,
    severity: 'high',
    autoResolve: true,
    config: { url: `${targetUrl}/` },
  });
  const tomorrow = Math.floor(T0 / DAY) * DAY + DAY;
  await api('POST', '/maintenance', {
    title: 'Redis 7.2 upgrade',
    description: 'Session cache upgrade. Sign-ins may be slow for a few minutes.',
    monitorIds: [monitor.id],
    strategy: 'once',
    startsAt: new Date(tomorrow + 2 * HOUR).toISOString(),
    endsAt: new Date(tomorrow + 3 * HOUR).toISOString(),
  });
  await api('POST', '/slos', { name: 'Storefront availability', monitorIds: [monitor.id], target: 99.5, windowDays: 30, serviceId: storefront });

  return {
    ctx,
    api,
    baseUrl,
    shopUrl: targetUrl,
    cachePort: 0,
    start: T0,
    story: {
      people: { ada: { id: me.id, name: 'Ada Lovelace', email: EMAIL }, grace, alan, katherine },
      services: { checkout, payments, search },
      statusPage: { id: '', component: () => '' },
      opsChannelId: ops.id,
    },
    ingestKey: async () => {
      throw new Error('dev-slo has no ingest keys');
    },
    log: (message) => console.warn(message),
  };
}

let lines: string[] = [];
let seededIn = 0;
try {
  const kit = await seedWorkspace();
  const t = performance.now();
  lines = (await seed(kit))?.lines ?? [];
  seededIn = performance.now() - t;
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  target.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  target.close();
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (SLO dev) is running at ${baseUrl}/slos

  Sign in:      ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
${lines.map((l) => `  ${l}`).join('\n')}
  Seeded in ${Math.round(seededIn)} ms. Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  target.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
