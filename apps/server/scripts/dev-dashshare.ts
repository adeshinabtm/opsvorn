/**
 * Dev server for dashboard sharing: Opsvorn in memory with the demo's shop, its telemetry and
 * dashboards, and the sharing demo (scripts/demo-dashshare.ts), for working on and reviewing the
 * sharing pages, the share dialog, version history and the public pages:
 *
 * - Ada, Grace and Alan, an ops webhook channel, the shop's services, HTTP monitors against a small
 *   fake shop (its payments API is failing on purpose, so alerts are open) and the SLOs,
 * - the shop's telemetry feed (OTLP traces, logs and metrics and Datadog Agent host metrics; the
 *   last 24 hours fill in after startup) with the demo's telemetry monitors and dashboards,
 * - the sharing demo: a month of version history on "Acme Shop overview", a public office TV link,
 *   a wiki embed, a password-protected board pack, an invite-only link for anyone at example.com, a
 *   revoked link, a weekly report with three past deliveries, a graph snapshot sent to the ops
 *   channel and a deleted dashboard waiting to be restored, and
 * - a local SMTP server that prints the email Opsvorn sends (sign-in codes of invite-only links,
 *   report emails) here, so email sign-in works end to end.
 *
 *   PORT=4062 pnpm --filter @opsvorn/server exec tsx scripts/dev-dashshare.ts
 *
 *   PORT                   port for the Opsvorn UI/API (default 4062)
 *   HOST                   interface to bind (default 127.0.0.1, so the dev logins and public links are not exposed to your network)
 *   OPSVORN_DEV_TELEMETRY=0  skip the telemetry feed (faster start; shared graphs stay empty)
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), or as grace@ or alan@example.com. Every
 * password is opsvorn-dev-pass. Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { setTelemetryRetention } from '../src/telemetry/retention';
import { seedSharing, sharingLines, SUPPORT_DOMAIN, type SharingSeedResult } from './demo-dashshare';
import { seedObservability } from './demo-observability';
import { createDemoTelemetry, type DemoTelemetry } from './demo-telemetry';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4062);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const TELEMETRY = process.env.OPSVORN_DEV_TELEMETRY?.trim() !== '0';

// ------------------------------------------------------------------ the fake shop

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);

async function readBody(req: http.IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

async function handleShop(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://shop.local');
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  // Pages, channel notifications and graph snapshots are delivered here.
  if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
    await readBody(req);
    res.writeHead(204).end();
    return;
  }
  switch (`${req.method} ${url.pathname}`) {
    case 'GET /':
      await sleep(between(60, 140));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Acme Shop</title></head><body><h1>Acme Shop</h1></body></html>');
      return;
    case 'GET /api/health':
      await sleep(between(35, 90));
      return json(200, { status: 'ok', version: '2.14.0', database: 'ok' });
    case 'GET /api/search':
      await sleep(between(460, 640));
      return json(200, { query: url.searchParams.get('q'), results: 24 });
    case 'GET /api/payments/health':
      // The card processor is having a bad day.
      await sleep(between(900, 1300));
      return json(503, { status: 'unavailable', error: 'card processor timed out' });
    default:
      return json(404, { error: 'not found' });
  }
}

/** The shop's telemetry feed (null until set up, or with OPSVORN_DEV_TELEMETRY=0). */
let telemetry: DemoTelemetry | null = null;

const shopServer = http.createServer((req, res) => {
  const startMs = Date.now();
  const traceparent = req.headers.traceparent;
  res.on('finish', () =>
    telemetry?.shopRequest({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      status: res.statusCode,
      startMs,
      endMs: Date.now(),
      traceparent: typeof traceparent === 'string' ? traceparent : undefined,
    }),
  );
  handleShop(req, res).catch((err: unknown) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: errorMessage(err) }));
  });
});
await new Promise<void>((resolve) => shopServer.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shopServer.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ email

/** Decodes RFC 2047 encoded words (`=?UTF-8?Q?…?=`) in a header. */
const decodeHeader = (s: string) =>
  s.replace(/=\?utf-8\?([bq])\?([^?]*)\?=\s*/gi, (_, enc: string, text: string) =>
    enc.toLowerCase() === 'b'
      ? Buffer.from(text, 'base64').toString('utf8')
      : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8'),
  );

/** Prints an email: sign-in codes with their one-click link, anything else by subject. */
function printMail(raw: string): void {
  const head = (raw.split('\n\n')[0] ?? '').replace(/\n[ \t]+/g, ' ');
  const header = (name: string) => decodeHeader(new RegExp(`^${name}: (.*)$`, 'im').exec(head)?.[1]?.trim() ?? '');
  const to = header('To');
  const subject = header('Subject');
  const code = /^Your code for (.*): (\d{6})$/.exec(subject);
  if (!code) {
    console.log(`  [email] to ${to}: ${subject}`);
    return;
  }
  // The one-click link, from the quoted-printable text part.
  const body = raw.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const magic = /https?:\/\/\S+?\?magic=[\w-]+/.exec(body)?.[0];
  console.log(`  [email] sign-in code for ${to} on "${code[1]}": ${code[2]}${magic ? `\n          or open ${magic}` : ''}`);
}

/** A tiny SMTP server for Opsvorn's own email: nothing leaves this machine. */
const mailServer = net.createServer((socket) => {
  let data = false;
  let buf = '';
  let message = '';
  socket.write('220 dev-dashshare ESMTP\r\n');
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      if (data) {
        if (line === '.') {
          data = false;
          printMail(message);
          message = '';
          socket.write('250 queued\r\n');
        } else message += `${line.startsWith('..') ? line.slice(1) : line}\n`;
        continue;
      }
      const cmd = line.slice(0, 4).toUpperCase();
      if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250 dev-dashshare\r\n');
      else if (cmd === 'DATA') {
        data = true;
        socket.write('354 go ahead\r\n');
      } else if (cmd === 'QUIT') socket.end('221 bye\r\n');
      else socket.write('250 ok\r\n');
    }
  });
  socket.on('error', () => undefined);
});
await new Promise<void>((resolve) => mailServer.listen(0, '127.0.0.1', resolve));
const mailPort = (mailServer.address() as AddressInfo).port;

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
  process.exit(1);
});
const { app, ctx } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: cookie ? { cookie } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

/** The team, paging, the shop's services and monitors, and the SLOs the shop overview shows. */
async function seedWorkspace() {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api('GET', '/auth/me');

  // Sign-in codes and report emails go to the local SMTP server, which prints them.
  await api('PUT', '/settings', { smtp: { host: '127.0.0.1', port: mailPort, secure: false, from: 'opsvorn@example.com' } });

  const person = async (name: string, email: string, role: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London');
  for (const [user, slug] of [
    [ada, 'ada'],
    [grace, 'grace'],
    [alan, 'alan'],
  ] as const) {
    // Page everyone by webhook, so pages don't fill the console with email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const opsChannel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${shopUrl}/hooks/ops` } });
  const policy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'user', id: ada.id }, { type: 'channel', id: opsChannel.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: grace.id }] },
    ],
  });
  const service = (name: string, description: string) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  const storefront = await service('Storefront', 'Public website and sign-in.');
  const checkout = await service('Checkout', 'Cart and order APIs.');
  const payments = await service('Payments', 'Card processing and refunds.');
  const search = await service('Search', 'Product search API.');
  // The telemetry monitors (demo-observability.ts) are created for these six services.
  await service('Infrastructure', 'Databases, caches and scheduled jobs.');
  await service('AI assistants', 'Support assistant, ticket triage, sales copilot and docs indexer (LLM apps).');

  const monitor = (body: Json) => api('POST', '/monitors', body);
  const storefrontMonitor = await monitor({
    type: 'http',
    name: 'Storefront home page',
    intervalSeconds: 30,
    serviceId: storefront.id,
    severity: 'high',
    tags: ['storefront', 'prod'],
    config: { url: `${shopUrl}/`, keyword: 'Acme Shop' },
  });
  const checkoutMonitor = await monitor({
    type: 'http',
    name: 'Checkout API health',
    intervalSeconds: 30,
    serviceId: checkout.id,
    severity: 'critical',
    tags: ['checkout', 'api', 'prod'],
    config: { url: `${shopUrl}/api/health`, expectedStatus: '200-299', assertions: [{ source: 'json', property: '$.status', operator: 'eq', target: 'ok' }] },
  });
  await monitor({
    type: 'http',
    name: 'Search API',
    intervalSeconds: 30,
    degradedThresholdMs: 400,
    serviceId: search.id,
    severity: 'warning',
    tags: ['search', 'api', 'prod'],
    config: { url: `${shopUrl}/api/search?q=boots`, expectedStatus: '200' },
  });
  const paymentsMonitor = await monitor({
    type: 'http',
    name: 'Payments gateway',
    intervalSeconds: 20,
    timeoutMs: 5000,
    failureThreshold: 2,
    serviceId: payments.id,
    severity: 'critical',
    tags: ['payments', 'prod'],
    config: { url: `${shopUrl}/api/payments/health`, expectedStatus: '200-299', assertions: [{ source: 'json', property: '$.status', operator: 'eq', target: 'ok' }] },
  });

  await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [checkoutMonitor.id], target: 99.9, windowDays: 30, serviceId: checkout.id });
  await api('POST', '/slos', { name: 'Storefront availability', monitorIds: [storefrontMonitor.id], target: 99.5, windowDays: 30, serviceId: storefront.id });
  await api('POST', '/slos', { name: 'Payments availability', monitorIds: [paymentsMonitor.id], target: 99.95, windowDays: 30, serviceId: payments.id, burnAlert: true });
  // Open at once, so shared dashboards and report renders show a live alert before the monitor's own fires.
  await api('POST', '/alerts', {
    serviceId: payments.id,
    summary: 'Stripe charges are timing out: checkout p95 above 8 s',
    details: 'Card authorisations to Stripe time out after 8 s; retries are piling up in the payments queue.',
    severity: 'critical',
    dedupKey: 'stripe-timeouts',
  });

  const who = (u: Json) => ({ id: String(u.id), name: String(u.name) });
  return { people: { ada: who(ada), grace: who(grace), alan: who(alan) }, opsChannelId: String(opsChannel.id) };
}

// ------------------------------------------------------------------ run

function closeHelpers(): void {
  shopServer.close();
  mailServer.close();
}

async function fail(what: string, err: unknown): Promise<never> {
  console.error(`${what}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  closeHelpers();
  process.exit(1);
}

console.log('\n  Seeding the dashboard sharing dev workspace …');
const story = await seedWorkspace().catch((err: unknown) => fail('Could not seed the workspace', err));

let observability: { monitors: number; dashboards: number } | null = null;
if (TELEMETRY) {
  try {
    const otlpToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Acme Shop OTel Collector' })).token;
    const datadogToken = (await api<{ token: string }>('POST', '/ingest-keys', { name: 'Datadog Agent (shop-prod)' })).token;
    // Raw points for a day; older data is served from rollups. Keeps the in-memory database small.
    await setTelemetryRetention(ctx, { metricsRawDays: 1 });
    const feed = createDemoTelemetry({ ctx, app, otlpToken, datadogToken, start: Date.now(), log: (m) => console.warn(m) });
    await feed.registerHosts();
    await feed.announceDeploys();
    telemetry = feed;
  } catch (err) {
    console.warn(`Telemetry disabled: ${errorMessage(err)}`);
  }
  if (telemetry) {
    observability = await seedObservability(api).catch((err: unknown) => {
      console.warn(`Could not create the telemetry monitors and dashboards: ${errorMessage(err)}`);
      return null;
    });
  }
}

const seeding = Date.now();
const sharing: SharingSeedResult = await seedSharing({ ctx, api, people: story.people, channelId: story.opsChannelId, log: (m) => console.warn(m) });
const seededIn = Date.now() - seeding;

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  await fail(`Could not listen on ${host}:${port}`, busy ? new Error(`port ${port} is already in use; try another PORT`) : err);
}
await opsvorn.start();
let stopping = false;
if (telemetry) {
  telemetry.startLive();
  void telemetry
    .backfill()
    .then((summary) => console.log(`  ${summary}`))
    .catch((err: unknown) => {
      if (!stopping) console.warn(`Telemetry backfill failed: ${errorMessage(err)}`);
    });
}

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
const pad = ' '.repeat(16);
console.log(`
  Opsvorn (dashboard sharing dev) is running at ${baseUrl}/dashboard-sharing

  Sign in:      ${EMAIL} / ${PASSWORD}  (Ada Lovelace; grace@ and alan@example.com too)
${sharingLines(sharing, baseUrl)
  .map((l) => `  ${l}`)
  .join('\n')}${
  sharing.supportUrl
    ? `\n${pad}Support team (invite-only, anyone @${SUPPORT_DOMAIN}): ${sharing.supportUrl}\n${pad}Its sign-in codes are printed here: no email leaves this machine.`
    : ''
}
${pad}The sharing demo took ${(seededIn / 1000).toFixed(1)} s to seed.
  Telemetry:    ${
    telemetry
      ? `the shop's services stream traces, logs and metrics; the last 24 hours are filling in now.${
          observability ? `\n${pad}${observability.monitors} telemetry monitors and ${observability.dashboards} dashboards.` : ''
        }`
      : 'off (OPSVORN_DEV_TELEMETRY=0): shared graphs stay empty.'
  }
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await telemetry?.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  closeHelpers();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
