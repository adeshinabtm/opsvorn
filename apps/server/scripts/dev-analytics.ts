/**
 * Dev server for Opsvorn's product analytics: Segment-compatible intake, identity merging, funnels with
 * "Why did they drop?", retention, paths, experiments, user profiles, segments and product monitors
 * that page the on-call. It runs Opsvorn in memory with the Acme shop's analytics demo (5,000 shoppers
 * over 30 days, see scripts/demo-analytics.ts) and a small on-call team, then keeps live shoppers coming.
 *
 *   pnpm build   (once, so the server can serve the web UI)
 *   PORT=4035 pnpm --filter @opsvorn/server exec tsx scripts/dev-analytics.ts
 *
 * Sign in as demo@example.com / opsvorn-demo. Nothing is written to disk; stop it with Ctrl+C.
 * Pages and channel notifications go to a local webhook sink and are printed here.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { AnalyticsMonitor } from '../src/telemetry/analytics/types';
import { seed } from './demo-analytics';
import type { DemoKit } from './demo-kit';
import { DAY, ENV, HOUR, storyFor } from './demo-shop';

type Json = Record<string, any>;

const EMAIL = 'demo@example.com';
const PASSWORD = 'opsvorn-demo';
const port = Number(process.env.PORT ?? 4035);
const host = '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

const t0 = performance.now();
const elapsed = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;
const log = (msg: string) => console.log(`[dev-analytics ${elapsed()}] ${msg}`);

// ------------------------------------------------------------------ webhook sink for pages and notifications

const hookServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    let title = '';
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { title?: unknown; summary?: unknown; text?: unknown };
      title = String(body.title ?? body.summary ?? body.text ?? '').split('\n')[0]!;
    } catch {
      // Not JSON: log the path only.
    }
    const to = (req.url ?? '/').slice(1);
    log(`${to === 'ops' ? 'ops channel notified' : `page delivered to ${to}`}${title ? `: ${title}` : ''}`);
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
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const path = url.startsWith('/api/') ? url : `/api/v1${url}`;
  const res = await app.inject({ method: method as 'GET', url: path, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

// ------------------------------------------------------------------ team and on-call

async function seedTeam() {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: EMAIL, password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  const ada = await api('GET', '/auth/me');

  const person = async (name: string, email: string, role: string, timezone: string) =>
    (await api('POST', '/users', { name, email, role, timezone, password: PASSWORD })).user as Json;
  const grace = await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York');
  const alan = await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London');
  const katherine = await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago');
  for (const [user, slug] of [
    [ada, 'ada'],
    [grace, 'grace'],
    [alan, 'alan'],
    [katherine, 'katherine'],
  ] as const) {
    // No SMTP server here: page people through the local webhook sink instead of email.
    for (const cm of await api<Json[]>('GET', `/users/${user.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${user.id}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${hookUrl}/${slug}` } });
    await api('POST', `/users/${user.id}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }

  const now = Date.now();
  const today = now - (now % DAY);
  let monday = today - ((new Date(today).getUTCDay() + 6) % 7) * DAY + 9 * HOUR;
  if (monday > now) monday -= 7 * DAY;
  const platformSchedule = await api('POST', '/schedules', {
    name: 'Platform primary',
    description: 'Weekly rotation, hands off Mondays at 09:00 UTC.',
    timezone: 'Europe/London',
    layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt: new Date(monday).toISOString(), participants: [ada.id, alan.id, grace.id] }],
  });
  const paymentsSchedule = await api('POST', '/schedules', {
    name: 'Payments primary',
    description: 'Daily rotation for the payments and checkout team.',
    timezone: 'America/Chicago',
    layers: [{ name: 'Daily rotation', rotationType: 'daily', shiftLength: 1, startAt: new Date(today - 3 * DAY).toISOString(), participants: [katherine.id, grace.id] }],
  });
  const opsChannel = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${hookUrl}/ops` } });

  const platformPolicy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 2,
    steps: [
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: grace.id }] },
    ],
  });
  const paymentsPolicy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 3,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }] },
      { delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] },
      { delayMinutes: 15, targets: [{ type: 'user', id: ada.id }] },
    ],
  });
  const service = (name: string, description: string, policy: Json) => api('POST', '/services', { name, description, escalationPolicyId: policy.id });
  await service('Storefront', 'Public website and sign-in.', platformPolicy);
  const checkout = await service('Checkout', 'Cart and order APIs.', paymentsPolicy);
  const payments = await service('Payments', 'Card processing and refunds.', paymentsPolicy);
  const search = await service('Search', 'Product search API.', platformPolicy);
  const who = (u: Json) => ({ id: String(u.id), name: String(u.name), email: String(u.email) });
  return {
    people: { ada: who(ada), grace: who(grace), alan: who(alan), katherine: who(katherine) },
    services: { checkout: String(checkout.id), payments: String(payments.id), search: String(search.id) },
    opsChannelId: String(opsChannel.id),
  };
}

/** The shop's deploys during the story, which the full demo gets from its telemetry seed. */
async function announceDeploys(start: number): Promise<void> {
  const story = storyFor(start);
  const deploy = (service: string, version: string, at: number, text: string, repo = service) => ({
    title: `Deployed ${service} ${version} to ${ENV}`,
    text,
    date_happened: Math.floor(at / 1000),
    kind: 'deployment',
    service,
    env: ENV,
    version,
    tags: [`env:${ENV}`, `service:${service}`, `version:${version}`],
    alert_type: 'success',
    aggregation_key: `deploy:${service}`,
    source: 'argocd',
    source_type_name: 'argocd',
    url: `https://github.com/acme/${repo}/releases/tag/v${version}`,
  });
  await api(
    'POST',
    '/events',
    deploy('web-frontend', '1.43.0', story.frontendDeploy, 'Argo CD synced `web-frontend` to `ghcr.io/acme/web-frontend:1.43.0` (3/3 pods healthy).'),
  );
  await api(
    'POST',
    '/events',
    deploy('checkout', '2.15.0', story.checkoutDeploy, 'Argo CD synced `checkout` to `ghcr.io/acme/checkout:2.15.0` (3/3 pods healthy).\n\n- Coupon engine v2 (#1187)', 'shop-backend'),
  );
}

// ------------------------------------------------------------------ seed, listen and stay live

const start = Date.now();
const team = await seedTeam();
await announceDeploys(start);
const kit: DemoKit = {
  ctx,
  api,
  baseUrl,
  // The analytics seed does not use the shop, the cache or the status page.
  shopUrl: hookUrl,
  cachePort: 0,
  start,
  story: { ...team, statusPage: { id: '', component: () => '' } },
  async ingestKey(name: string) {
    return String((await api('POST', '/ingest-keys', { name })).token);
  },
  log,
};
const pillar = await seed(kit);
if (!pillar) throw new Error('The analytics demo was not seeded (see the log above)');
log('seeded');

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();
pillar.start?.();

console.log(`
  Opsvorn product analytics dev server is ready at ${baseUrl}  (seeded in ${elapsed()})

  Sign in:    ${EMAIL} / ${PASSWORD}
  Analytics:  ${baseUrl}/product-analytics
${(pillar.lines ?? []).map((line) => `  ${line}`).join('\n')}
  Live:       new shoppers every 20 s; product monitors run every minute (pages and notifications print here).
`);

// Report the monitors once their first evaluation (20 s after start) has run.
const report = setTimeout(() => {
  api<{ monitors: AnalyticsMonitor[] }>('GET', '/analytics/monitors')
    .then(({ monitors }) => {
      for (const m of monitors) log(`monitor "${m.name}": ${m.state}${m.lastValue === null ? '' : ` (value ${Math.round(m.lastValue * 10) / 10})`}`);
    })
    .catch((err: unknown) => log(`could not list monitors: ${errorMessage(err)}`));
}, 40_000);
report.unref();

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(report);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await pillar?.stop?.();
  await opsvorn.close().catch(() => undefined);
  hookServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
