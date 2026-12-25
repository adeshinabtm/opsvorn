/**
 * Dev server for status pages: Opsvorn in memory with Acme Status set up the way `pnpm demo` has it
 * (scripts/demo-statuspage.ts), using local fakes only:
 *
 *   - a fake Acme upstream (home page, checkout, a slow search API and a failing payments API) that
 *     the HTTP monitors check, and push monitors for the backup, DNS and certificate jobs
 *   - 90 days of monitor history, five incidents (the card payments one is live), a completed
 *     failover drill and tomorrow's Redis upgrade
 *   - subscribers with their delivery history, analytics, a Stripe mirror and a verified custom
 *     domain: status.acme.test (map it to 127.0.0.1 in /etc/hosts to open it)
 *   - a second page for partners behind a password
 *
 *   PORT  port for the UI/API (default 4032)
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { checkResults, monitorDailyStats, monitorEvents, monitors, statusPageSubscribers } from '../src/db/schema';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { errorMessage } from '../src/lib/util';
import type { DemoPillar } from './demo-kit';
import { seed as seedStatusPages } from './demo-statuspage';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const PARTNER_PASSWORD = 'partners-only';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 90;

const port = Number(process.env.PORT?.trim() || 4032);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;

// ------------------------------------------------------------------ the fake Acme upstream

interface Upstream {
  url: string;
  port: number;
  close(): Promise<void>;
}

/** Home page and APIs for the HTTP monitors: search answers slowly and payments fail, like the demo shop. */
async function startUpstream(): Promise<Upstream> {
  const server = http.createServer((req, res) => {
    const route = (req.url ?? '/').split('?')[0];
    const json = (status: number, body: unknown, delayMs = 0) =>
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      }, delayMs);
    if (route === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Acme Shop</title><h1>Acme Shop</h1><p>Trail shoes, tents and everything in between.</p>');
    } else if (route === '/api/health') json(200, { status: 'ok' });
    else if (route === '/api/search') json(200, { status: 'ok', results: 24 }, 430 + Math.random() * 160);
    else if (route === '/api/payments/health') json(503, { status: 'error', error: 'Stripe charge timed out after 10000ms' });
    else json(404, { error: 'Not found' });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port: upstreamPort } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${upstreamPort}`,
    port: upstreamPort,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: '127.0.0.1',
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

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

let cookie = '';

async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const full = url.startsWith('/api/') ? url : `/api/v1${url}`;
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${full}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${full} -> ${res.status} ${text.slice(0, 300)}`);
  if (full === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

/** Records a heartbeat for a push monitor without leaving the process. */
const push = (pushUrl: string, msg: string) => app.inject({ method: 'GET', url: `${new URL(pushUrl).pathname}?msg=${encodeURIComponent(msg)}` });

/** Timestamp columns that the incident API writes. */
const SHIFT: Record<string, string[]> = {
  incidents: ['created_at', 'updated_at', 'detected_at', 'acknowledged_at', 'stabilized_at', 'resolved_at', 'impact_started_at', 'impact_ended_at'],
  incident_updates: ['created_at'],
  incident_timeline: ['created_at', 'updated_at'],
  incident_responders: ['created_at'],
  audit_log: ['created_at'],
};

/** Runs `fn` now, then moves every timestamp it wrote back to `t`. */
async function at<T>(t: number, fn: () => Promise<T>): Promise<T> {
  const since = `'${new Date(Date.now() - 1).toISOString()}'::timestamptz`;
  const out = await fn();
  await incidentWorkIdle(ctx);
  const to = `'${new Date(Math.min(t, Date.now())).toISOString()}'::timestamptz`;
  const moves = Object.entries(SHIFT).map(
    ([table, cols], i) =>
      `s${i} as (update ${table} set ${cols.map((c) => `${c} = case when ${c} >= ${since} then ${to} else ${c} end`).join(', ')} ` +
      `where ${cols.map((c) => `${c} >= ${since}`).join(' or ')})`,
  );
  await ctx.db.execute(sql.raw(`with ${moves.join(', ')} select 1`));
  return out;
}

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
const iso = (t: number) => new Date(t).toISOString();

interface Outage {
  daysAgo: number;
  atHour: number;
  minutes: number;
  message: string;
}

/** 90 days of daily rollups and status changes, and the last 24 hours of raw results. */
async function backfill(list: Array<{ monitor: Json; latency: number; outages?: Outage[]; slowDays?: number[]; message: (ms: number) => string }>) {
  const now = Date.now();
  const startOfToday = now - (now % DAY);
  const results: Array<typeof checkResults.$inferInsert> = [];
  const daily: Array<typeof monitorDailyStats.$inferInsert> = [];
  const events: Array<typeof monitorEvents.$inferInsert> = [];
  list.forEach((p, index) => {
    const rand = prng(index + 1);
    const monitorId = String(p.monitor.id);
    const interval = Number(p.monitor.intervalSeconds) || 60;
    const perDay = Math.round(86_400 / interval);
    for (let d = HISTORY_DAYS - 1; d >= 1; d--) {
      const dayStart = startOfToday - d * DAY;
      const outages = (p.outages ?? []).filter((o) => o.daysAgo === d);
      const down = Math.min(perDay, outages.reduce((sum, o) => sum + Math.ceil((o.minutes * 60) / interval), 0));
      const avg = p.latency * (p.slowDays?.includes(d) ? 1.9 : 1) * (0.9 + rand() * 0.2);
      daily.push({ monitorId, day: dayKey(dayStart), total: perDay, up: perDay - down, down, latencySum: avg * perDay, latencyMax: Math.round(avg * (2.5 + rand() * 2)) });
      for (const o of outages) {
        const start = dayStart + o.atHour * HOUR;
        events.push({ monitorId, fromStatus: 'up', toStatus: 'down', message: o.message, createdAt: new Date(start) });
        events.push({ monitorId, fromStatus: 'down', toStatus: 'up', message: p.message(p.latency), createdAt: new Date(start + o.minutes * MINUTE) });
      }
    }
    events.push({ monitorId, fromStatus: 'pending', toStatus: 'up', message: p.message(p.latency), createdAt: new Date(now - HISTORY_DAYS * DAY) });
    if (interval >= DAY / 1000) return;
    const step = Math.max(interval, 300) * 1000;
    const today = { total: 0, up: 0, latencySum: 0, latencyMax: 0 };
    for (let t = now - DAY + step; t < now - step; t += step) {
      const latency = Math.max(1, Math.round(p.latency * (0.85 + rand() * 0.3)));
      results.push({ monitorId, locationId: 'local', status: 'up', latencyMs: latency, message: p.message(latency), createdAt: new Date(t) });
      if (t < startOfToday) continue;
      today.total++;
      today.up++;
      today.latencySum += latency;
      today.latencyMax = Math.max(today.latencyMax, latency);
    }
    if (today.total) daily.push({ monitorId, day: dayKey(now), down: 0, ...today });
  });
  for (let i = 0; i < results.length; i += 500) await ctx.db.insert(checkResults).values(results.slice(i, i + 500));
  for (let i = 0; i < daily.length; i += 500) await ctx.db.insert(monitorDailyStats).values(daily.slice(i, i + 500)).onConflictDoNothing();
  await ctx.db.insert(monitorEvents).values(events);
  const ids = list.map((p) => String(p.monitor.id));
  await ctx.db.update(monitors).set({ createdAt: new Date(now - HISTORY_DAYS * DAY) }).where(inArray(monitors.id, ids));
}

let upstream: Upstream | undefined;
let pillar: DemoPillar | undefined;
let pushTimer: NodeJS.Timeout | undefined;
let manageToken = '';

async function seed(): Promise<void> {
  const start = Date.now();
  const today = start - (start % DAY);
  const owner = (await api<Json>('POST', '/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' })).user as Json;
  upstream = await startUpstream();
  const shop = upstream.url;

  const monitor = (body: Json) => api<Json>('POST', '/monitors', body);
  const m = {
    storefront: await monitor({ type: 'http', name: 'Storefront home page', intervalSeconds: 30, config: { url: `${shop}/`, keyword: 'Acme Shop' } }),
    checkoutApi: await monitor({
      type: 'http',
      name: 'Checkout API health',
      intervalSeconds: 30,
      config: { url: `${shop}/api/health`, expectedStatus: '200-299', assertions: [{ source: 'json', property: '$.status', operator: 'eq', target: 'ok' }] },
    }),
    search: await monitor({
      type: 'http',
      name: 'Search API',
      intervalSeconds: 30,
      degradedThresholdMs: 400,
      config: { url: `${shop}/api/search?q=boots`, expectedStatus: '200' },
    }),
    payments: await monitor({
      type: 'http',
      name: 'Payments gateway',
      intervalSeconds: 20,
      timeoutMs: 5000,
      failureThreshold: 2,
      config: { url: `${shop}/api/payments/health`, expectedStatus: '200-299' },
    }),
    cache: await monitor({ type: 'tcp', name: 'Session cache (Redis)', intervalSeconds: 30, config: { host: '127.0.0.1', port: upstream.port } }),
    // Push monitors stand in for the DNS and certificate checks so that nothing leaves the machine.
    dns: await monitor({ type: 'heartbeat', name: 'example.com DNS', intervalSeconds: 300, config: { graceSeconds: 300 } }),
    tls: await monitor({ type: 'heartbeat', name: 'example.com TLS certificate', intervalSeconds: 3600, config: { graceSeconds: 1800 } }),
    backup: await monitor({ type: 'heartbeat', name: 'Nightly database backup', intervalSeconds: 86_400, config: { graceSeconds: 3600 } }),
  };
  const ok = (ms: number) => `200 OK in ${Math.round(ms)}ms`;
  await backfill([
    { monitor: m.storefront, latency: 95, outages: [{ daysAgo: 23, atHour: 9.2, minutes: 4, message: 'Keyword "Acme Shop" not found' }], message: ok },
    { monitor: m.checkoutApi, latency: 62, outages: [{ daysAgo: 61, atHour: 22.6, minutes: 38, message: 'connect ECONNREFUSED' }], message: ok },
    { monitor: m.search, latency: 310, slowDays: [5], message: ok },
    {
      monitor: m.payments,
      latency: 180,
      outages: [
        { daysAgo: 12, atHour: 14.5, minutes: 18, message: '503 Service Unavailable' },
        { daysAgo: 37, atHour: 3.2, minutes: 6, message: 'Timeout after 5000ms' },
      ],
      message: ok,
    },
    { monitor: m.cache, latency: 2, message: (ms) => `Connected in ${Math.round(ms)}ms` },
    { monitor: m.dns, latency: 1, message: () => '1 A record(s)' },
    { monitor: m.tls, latency: 1, message: () => 'Certificate valid for 74 days' },
    { monitor: m.backup, latency: 1, message: () => 'backup completed' },
  ]);
  await push(m.backup.pushUrl, 'backup completed in 84 s');
  const pushChecks = () => Promise.all([push(m.dns.pushUrl, '1 A record(s)'), push(m.tls.pushUrl, 'Certificate valid for 74 days')]);
  await pushChecks();
  pushTimer = setInterval(() => void pushChecks().catch(() => undefined), 60_000);

  const page = await api<Json>('POST', '/status-pages', {
    slug: 'acme',
    title: 'Acme Status',
    description: 'Live status of the Acme Shop website and APIs.',
    footer: 'Questions? Contact support@example.com',
    components: [
      { name: 'Storefront', description: 'Website and sign-in', monitorIds: [m.storefront.id, m.cache.id] },
      { name: 'Checkout', description: 'Cart and orders', monitorIds: [m.checkoutApi.id] },
      { name: 'Search', monitorIds: [m.search.id] },
      { name: 'Payments', description: 'Card payments', monitorIds: [m.payments.id] },
    ],
  });
  const component = (name: string) => {
    const found = (page.components as Json[]).find((c) => c.name === name);
    if (!found) throw new Error(`No component named ${name}`);
    return String(found.id);
  };
  await api('POST', '/status-pages', {
    slug: 'partners',
    title: 'Acme Partner API',
    description: 'Status of the APIs that marketplace partners integrate with.',
    footer: 'Partner support: partners@example.com',
    components: [
      { name: 'Orders API', description: 'Create and track orders', monitorIds: [m.checkoutApi.id] },
      { name: 'Catalog search API', description: 'Search products and stock', monitorIds: [m.search.id] },
      { name: 'Payments API', description: 'Charges and refunds', monitorIds: [m.payments.id] },
    ],
    access: 'password',
    accessPassword: PARTNER_PASSWORD,
    theme: { brandColor: '#0f766e', mode: 'light' },
  });
  await api('POST', '/maintenance', {
    title: 'Redis 7.2 upgrade',
    description: 'Session cache upgrade. Sign-ins may be slow for a few minutes.',
    monitorIds: [m.cache.id],
    strategy: 'once',
    startsAt: iso(today + DAY + 2 * HOUR),
    endsAt: iso(today + DAY + 3 * HOUR),
  });

  // --- incidents, oldest first -------------------------------------------------------------------
  type Step = { after: number; status: string; message: string };
  const incident = async (t0: number, body: Json, steps: Step[]) => {
    const created = await at(t0, () =>
      api<Json>('POST', '/incidents', { commanderId: owner.id, customerImpact: true, statusPageId: page.id, impactStartedAt: iso(t0 - 4 * MINUTE), detectedAt: iso(t0 - 2 * MINUTE), ...body }),
    );
    for (const s of steps) {
      if (t0 + s.after * MINUTE > Date.now()) break;
      await at(t0 + s.after * MINUTE, () => api('POST', `/incidents/${created.id}/updates`, { status: s.status, message: s.message }));
    }
  };
  await incident(
    today - 61 * DAY + 22.6 * HOUR,
    {
      title: 'Checkout unavailable',
      severity: 'SEV-1',
      status: 'investigating',
      impact: 'major',
      componentIds: [component('Checkout')],
      message: 'Customers cannot place orders. We are investigating.',
    },
    [
      { after: 14, status: 'identified', message: 'A configuration change exhausted the database connections of the checkout service. We are rolling it back.' },
      { after: 26, status: 'monitoring', message: 'The change has been rolled back and orders are going through again. We are monitoring.' },
      { after: 52, status: 'resolved', message: 'Checkout is working normally. Orders attempted during the outage were not charged.' },
    ],
  );
  await incident(
    today - 37 * DAY + 3.2 * HOUR,
    {
      title: 'Card payments timing out',
      severity: 'SEV-3',
      status: 'investigating',
      impact: 'minor',
      componentIds: [component('Payments')],
      message: 'Some card payments are slow to complete. We are investigating.',
    },
    [{ after: 21, status: 'resolved', message: 'Card payments have been completing normally for 15 minutes. A brief network issue at our payment provider caused the delays.' }],
  );
  await incident(
    today - 12 * DAY + 14.5 * HOUR,
    {
      title: 'Card payments failing',
      severity: 'SEV-2',
      status: 'investigating',
      impact: 'major',
      componentIds: [component('Payments'), component('Checkout')],
      message: 'Card payments are failing at checkout. We are investigating.',
    },
    [
      { after: 9, status: 'identified', message: 'Our card processor is returning errors after a certificate rotation on their side. We are working with them.' },
      { after: 19, status: 'monitoring', message: 'The processor has fixed the certificate and payments are going through. We are monitoring.' },
      { after: 40, status: 'resolved', message: 'Card payments are working normally again.' },
    ],
  );
  await incident(
    today - 5 * DAY + 14 * HOUR + 5 * MINUTE,
    {
      title: 'Slow search results',
      severity: 'SEV-3',
      status: 'investigating',
      impact: 'minor',
      componentIds: [component('Search')],
      message: 'Search is responding slowly. We are investigating.',
    },
    [
      { after: 40, status: 'monitoring', message: 'A fix for an inefficient query has been deployed. We are monitoring.' },
      { after: 75, status: 'resolved', message: 'Search response times are back to normal.' },
    ],
  );
  await incident(
    start - 27 * MINUTE,
    {
      title: 'Card payments failing for some customers',
      severity: 'SEV-2',
      status: 'investigating',
      impact: 'major',
      componentIds: [component('Payments')],
      impactStartedAt: iso(start - 34 * MINUTE),
      detectedAt: iso(start - 33 * MINUTE),
      message: 'Some card payments are failing at checkout. We are investigating.',
    },
    [{ after: 9, status: 'identified', message: 'Our card processor is timing out. We have identified the problem and are failing over to the backup processor.' }],
  );

  const person = { id: String(owner.id), name: String(owner.name) };
  pillar = await seedStatusPages({
    ctx,
    api,
    baseUrl,
    shopUrl: shop,
    cachePort: upstream.port,
    start,
    story: {
      people: { ada: person, grace: person, alan: person, katherine: person },
      services: { checkout: '', payments: '', search: '' },
      statusPage: { id: String(page.id), component },
      opsChannelId: '',
    },
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.log(`  ${message}`),
  });
  const [sub] = await ctx.db
    .select({ token: statusPageSubscribers.token })
    .from(statusPageSubscribers)
    .where(and(eq(statusPageSubscribers.statusPageId, String(page.id)), eq(statusPageSubscribers.target, 'daniel.cohen@wideworld.example')));
  manageToken = sub?.token ?? '';
}

async function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  if (pushTimer) clearInterval(pushTimer);
  await Promise.resolve(pillar?.stop?.()).catch(() => undefined);
  await upstream?.close().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  process.exit(code);
}

let stopping = false;
console.log(`\n  Seeding status pages on ${baseUrl} …`);
try {
  await seed();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await shutdown(1);
}
await opsvorn.start();
pillar?.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (status pages dev) is running at ${baseUrl}/status-pages

  Sign in:        ${EMAIL} / ${PASSWORD}
  Public page:    ${baseUrl}/status/acme
  Subscriber:     ${baseUrl}/status/acme?manage=${manageToken}
  Custom domain:  http://status.acme.test:${port}/  (map status.acme.test to 127.0.0.1 first)
  Partner page:   ${baseUrl}/status/partners  (password: ${PARTNER_PASSWORD})
${(pillar?.lines ?? []).map((l) => `  ${l}`).join('\n')}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
