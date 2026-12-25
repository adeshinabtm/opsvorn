// Local dev server for global search and navigation (ux area): an in-memory Opsvorn with a small,
// realistic workspace to search through (people and their teams, services, monitors, on-call, a
// status page and incidents) plus favorites, recent pages, saved views, a week of search analytics
// and a getting-started checklist that is partly done.
//
//   pnpm build                 # the server serves the built web app
//   PORT=4053 pnpm --filter @opsvorn/server exec tsx scripts/dev-ux.ts
//
// Sign in as dev@example.com / opsvorn-dev-pass. Checks only call this server (127.0.0.1); nothing
// leaves the machine and everything is gone when it stops. To try it on Postgres instead, set
// OPSVORN_UX_DATABASE_URL to an empty database (DATABASE_URL is ignored so a real one is never seeded).
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { LightMyRequestResponse } from 'fastify';
import { createOpsvorn } from '../src/app';
import { updatePrefs } from '../src/search/store';
import { seedUxData } from './demo-ux';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const DAY = 86_400_000;

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

const port = Number(process.env.PORT ?? 4053);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a port number, not "${process.env.PORT}"`);
  process.exit(1);
}
const host = process.env.HOST || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
/** Checks target this server itself, so every "up" monitor is really up. */
const self = `http://127.0.0.1:${port}`;

const databaseUrl = process.env.OPSVORN_UX_DATABASE_URL || undefined;
const opsvorn = await createOpsvorn({
  // In memory whatever DATABASE_URL or OPSVORN_DATA_DIR say, unless OPSVORN_UX_DATABASE_URL asks for Postgres.
  databaseUrl,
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

function sessionCookie(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 400)}`);
  return (res.body ? res.json() : {}) as T;
}

interface Person {
  id: string;
  name: string;
  email: string;
}

async function seedWorkspace() {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = sessionCookie(setup);
  const me = await api('GET', '/auth/me');
  const owner: Person = { id: me.id, name: me.name, email: me.email };

  const person = async (name: string, role: string): Promise<Person> => {
    const email = `${name.split(' ')[0]!.toLowerCase()}@example.com`;
    const { user } = await api('POST', '/users', { name, email, role, password: `${PASSWORD}-${role}` });
    return { id: user.id, name, email };
  };
  const people = {
    grace: await person('Grace Hopper', 'admin'),
    alan: await person('Alan Turing', 'responder'),
    katherine: await person('Katherine Johnson', 'responder'),
    rita: await person('Rita Levi-Montalcini', 'viewer'),
  };
  // There is no SMTP server here: drop email contact methods so paging does not log delivery errors.
  for (const p of [owner, ...Object.values(people)]) {
    for (const cm of await api<Json[]>('GET', `/users/${p.id}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
  }
  // Without a team directory, people pick their own teams (Search → My teams).
  await api('PUT', '/search/prefs', { teams: ['platform'] });
  await updatePrefs(ctx, people.grace.id, { teams: ['platform', 'payments'] });
  await updatePrefs(ctx, people.alan.id, { teams: ['platform'] });
  await updatePrefs(ctx, people.katherine.id, { teams: ['payments'] });

  const startAt = new Date(Date.now() - 2 * DAY).toISOString();
  const schedule = async (name: string, participants: Person[]) =>
    (await api('POST', '/schedules', {
      name,
      description: 'Weekly rotation, handing over on Mondays.',
      timezone: 'UTC',
      layers: [{ name: 'Weekly rotation', rotationType: 'weekly', shiftLength: 1, startAt, participants: participants.map((p) => p.id) }],
    })) as Json;
  const platformSchedule = await schedule('Platform primary', [owner, people.alan, people.grace]);
  const paymentsSchedule = await schedule('Payments primary', [people.katherine, people.grace]);
  const platformPolicy = await api('POST', '/escalation-policies', {
    name: 'Platform default',
    repeat: 1,
    steps: [{ delayMinutes: 10, targets: [{ type: 'schedule', id: platformSchedule.id }] }],
  });
  const paymentsPolicy = await api('POST', '/escalation-policies', {
    name: 'Payments critical',
    repeat: 2,
    steps: [
      { delayMinutes: 5, targets: [{ type: 'schedule', id: paymentsSchedule.id }] },
      { delayMinutes: 10, targets: [{ type: 'user', id: people.grace.id }] },
    ],
  });

  const service = async (name: string, description: string, policy: Json) => (await api('POST', '/services', { name, description, escalationPolicyId: policy.id })).id as string;
  const services = {
    storefront: await service('Storefront', 'The Acme Shop website: product pages, search box and sign-in.', platformPolicy),
    checkout: await service('Checkout', 'Cart, order placement and confirmation emails.', platformPolicy),
    payments: await service('Payments', 'Card and wallet payments through Stripe, refunds and fraud scoring.', paymentsPolicy),
    search: await service('Search', 'Product search and autocomplete.', platformPolicy),
    identity: await service('Identity', 'Sign-in, sessions and single sign-on.', platformPolicy),
    notifications: await service('Notifications', 'Email, SMS and push messages to customers.', platformPolicy),
  };

  const http = (name: string, serviceId: string, tags: string[], severity = 'high', intervalSeconds = 300) =>
    api('POST', '/monitors', { type: 'http', name, intervalSeconds, serviceId, severity, tags, config: { url: `${self}/healthz`, expectedStatus: '200-299' } });
  const monitors = {
    storefront: await http('Storefront home page', services.storefront, ['team:platform', 'storefront', 'prod'], 'high', 60),
    checkout: await http('Checkout API health', services.checkout, ['team:platform', 'checkout', 'api', 'prod'], 'critical', 60),
    payments: await http('Payments gateway', services.payments, ['team:payments', 'payments', 'vendor:stripe', 'prod'], 'critical', 60),
    search: await http('Search API', services.search, ['team:search', 'search', 'api', 'prod'], 'high', 60),
  };
  const more: [string, keyof typeof services, string[]][] = [
    ['Checkout cart API', 'checkout', ['team:platform', 'checkout']],
    ['Checkout order confirmation email', 'checkout', ['team:platform', 'checkout', 'email']],
    ['Payments refunds API', 'payments', ['team:payments', 'payments']],
    ['Payments webhooks (Stripe)', 'payments', ['team:payments', 'payments', 'vendor:stripe']],
    ['Payments fraud scoring', 'payments', ['team:payments', 'payments']],
    ['Search autocomplete', 'search', ['team:search', 'search']],
    ['Search indexer lag', 'search', ['team:search', 'search']],
    ['Identity login API', 'identity', ['team:identity', 'identity']],
    ['Identity single sign-on (Okta)', 'identity', ['team:identity', 'identity', 'vendor:okta']],
    ['Notifications push gateway', 'notifications', ['team:platform', 'notifications']],
    ['Notifications SMS (Twilio)', 'notifications', ['team:platform', 'notifications', 'vendor:twilio']],
    ['Storefront product pages', 'storefront', ['team:platform', 'storefront']],
    ['Storefront CDN eu-west', 'storefront', ['team:platform', 'storefront', 'cdn']],
    ['Storefront CDN us-east', 'storefront', ['team:platform', 'storefront', 'cdn']],
  ];
  for (const [name, svc, tags] of more) await http(name, services[svc], [...tags, 'prod'], 'warning');
  // Nothing listens on port 1, so the cache check goes down and raises an alert for "my alerts".
  await api('POST', '/monitors', {
    type: 'tcp',
    name: 'Session cache (Redis)',
    intervalSeconds: 60,
    failureThreshold: 1,
    serviceId: services.identity,
    severity: 'high',
    tags: ['team:platform', 'infra', 'redis'],
    config: { host: '127.0.0.1', port: 1 },
  });
  for (const [name, svc, tags] of [
    ['Nightly billing export', services.payments, ['team:payments', 'cron']],
    ['Hourly search reindex', services.search, ['team:search', 'cron']],
  ] as const) {
    await api('POST', '/monitors', { type: 'heartbeat', name, intervalSeconds: name.startsWith('Nightly') ? DAY / 1000 : 3600, serviceId: svc, severity: 'warning', tags: [...tags], config: { graceSeconds: 600 } });
  }

  const page = await api('POST', '/status-pages', {
    slug: 'acme',
    title: 'Acme Status',
    description: 'Live status of the Acme Shop website and APIs.',
    components: [
      { name: 'Storefront', description: 'Website and sign-in', monitorIds: [monitors.storefront.id] },
      { name: 'Checkout', description: 'Cart and orders', monitorIds: [monitors.checkout.id] },
      { name: 'Payments', description: 'Card payments', monitorIds: [monitors.payments.id] },
      { name: 'Search', monitorIds: [monitors.search.id] },
    ],
  });

  await api('POST', '/incidents', {
    title: 'Card payments failing for some customers',
    severity: 'SEV-2',
    status: 'investigating',
    summary: 'Charges to Stripe time out after 10 seconds, so about a quarter of card checkouts fail. Saved wallets are not affected.',
    customerImpact: true,
    serviceIds: [services.payments, services.checkout],
    tags: ['team:payments', 'vendor:stripe'],
    commanderId: people.katherine.id,
    monitorIds: [monitors.payments.id],
    statusPageId: page.id,
  });
  await api('POST', '/incidents', {
    title: 'Slow search results',
    severity: 'SEV-3',
    status: 'monitoring',
    summary: 'Search took 3 to 5 seconds after the index rebuild. A fix is out and we are watching latency.',
    serviceIds: [services.search],
    tags: ['team:search'],
    commanderId: people.alan.id,
  });

  // The same seed runs inside `pnpm demo`, where it has to stay under 5 seconds.
  const started = performance.now();
  const done = await seedUxData({
    ctx,
    api,
    owner,
    teammates: [people.grace, people.alan, people.katherine],
    log: (msg) => console.warn(msg),
  });
  return { done, monitorCount: 4 + more.length + 3, seedMs: Math.round(performance.now() - started) };
}

let seeded: Awaited<ReturnType<typeof seedWorkspace>>;
try {
  seeded = await seedWorkspace();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}${databaseUrl ? '\n(OPSVORN_UX_DATABASE_URL must point at an empty database.)' : ''}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
const { done, monitorCount, seedMs } = seeded;
console.log(`
  Opsvorn (search and navigation dev) is running at ${baseUrl}

  Sign in:  ${EMAIL} / ${PASSWORD}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Press ⌘K (Ctrl K) on any page and try "@grace", "#payments", "!stripe", "> theme", "type:monitor cdn",
  "team:payments" or "?". ${monitorCount} monitors, 6 services, 5 people, 2 schedules, 2 incidents and a status page
  to find; ${done.favorites} favorites, ${done.recents} recent pages and ${done.views} saved views; ${done.searches} searches in ${baseUrl}/search?tab=analytics.
  The getting-started checklist on Overview is partly done (data, instrumentation and the palette are left).
  The search data took ${seedMs} ms to seed.

  ${databaseUrl ? 'The data is in the Postgres database from OPSVORN_UX_DATABASE_URL. Stop with Ctrl+C.' : 'Everything lives in memory and is gone when you stop it (Ctrl+C).'}
`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
