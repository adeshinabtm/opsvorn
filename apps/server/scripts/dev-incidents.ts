/**
 * Runs Opsvorn with an in-memory database and a realistic incident-management history, for working
 * on and reviewing the incident pages:
 *
 * - a team of nine (an owner, an admin, responders and a viewer) paged through webhooks,
 * - three on-call rotations, escalation policies and seven services with integration keys,
 * - six HTTP monitors against a small fake shop (its card payments API is failing right now),
 * - a public status page, custom incident roles and incident rules,
 * - 26 resolved incidents over the last 90 days, with alerts, pages, acknowledgements, timelines,
 *   tasks, follow-ups, status page updates and postmortems, and
 * - three open incidents: a stable SEV-3, a private SEV-4 and a live SEV-1 (INC-29), and
 * - eight hours of metrics and logs behind the open incidents' pinned links, kept up to date while
 *   it runs, plus synthetic APM numbers answered through the telemetry query seam (no spans are
 *   stored).
 *
 * History is written through the real API and engine on a virtual clock: every step runs now,
 * then the rows it wrote are moved back to the moment the step happened.
 *
 *   PORT=3999 pnpm --filter @opsvorn/server exec tsx scripts/dev-incidents.ts
 *
 * Sign in as dev@example.com, the owner Maya Okafor (commander of the live SEV-1), or as
 * <first name>@example.com (liam is an admin, noah a viewer and everyone else a responder). Every
 * password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 3999)
 *   HOST  interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { desc, eq, inArray, sql } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { alerts, checkResults, monitorDailyStats, monitorEvents, monitors } from '../src/db/schema';
import { escalationTick, onCallUsers } from '../src/engine/escalation';
import { incidentWorkIdle } from '../src/engine/incident-core';
import { ingestResult } from '../src/engine/ingest';
import { errorMessage } from '../src/lib/util';
import type { IncidentSeverity, LinkKind } from '../src/shared/incidents';
import { groupLabel, type MeasureAgg, type TelemetryQuery } from '../src/shared/query';
import type { CheckDetails } from '../src/shared/types';
import { writeLogs } from '../src/telemetry/logs/store';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { queryStores, setTelemetryQueryOverride, type QueryRange, type SourceResult } from '../src/telemetry/query';
import type { LogInput } from '../src/telemetry/types';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const HISTORY_DAYS = 90;
const NOW = Date.now();
/** Seeded history never ends later than this, so nothing appears to happen in the future. */
const LATEST = NOW - 1000;
const TODAY = NOW - (NOW % DAY);
// When the open incidents' problems began, shared by their specs and the telemetry that shows them.
const SEARCH_LAG_T0 = NOW - (5 * 60 + 10) * MINUTE;
const STUFFING_T0 = NOW - 50 * MINUTE;
const PAYMENTS_T0 = NOW - 45 * MINUTE;

const port = Number(process.env.PORT?.trim() || 3999);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

/** A moment `days` before today, at `hhmm` UTC. */
function ago(days: number, hhmm: string): number {
  const [h = 0, m = 0] = hhmm.split(':').map(Number);
  return TODAY - days * DAY + h * HOUR + m * MINUTE;
}

/** Small deterministic random number generator (a hashed counter), so every run looks the same. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x9e3779b9) >>> 0;
    let z = state;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return ((z ^ (z >>> 16)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ the fake shop and webhook sink

/** Serves the monitored endpoints (card payments are failing) and accepts every webhook and page. */
const sink = http.createServer((req, res) => {
  const json = (status: number, body: string) => res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.resume();
    req.on('end', () => json(200, '{"ok":true}'));
    return;
  }
  const url = req.url ?? '/';
  if (url.startsWith('/api/payments/health')) json(503, '{"status":"degraded","error":"card processor timeout"}');
  else if (url.startsWith('/shop')) res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Acme Shop</title><h1>Acme Shop</h1>');
  else json(200, '{"status":"ok"}');
});
await new Promise<void>((resolve) => sink.listen(0, '127.0.0.1', resolve));
const sinkUrl = `http://127.0.0.1:${(sink.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say: dev data must never touch real data.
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
  sink.close();
  process.exit(1);
});
const { app, ctx } = opsvorn;

type Person = 'maya' | 'liam' | 'diego' | 'priya' | 'omar' | 'hannah' | 'kenji' | 'sofia' | 'noah';

/** Session cookies, one per person: every API call is made as somebody. */
const cookies = new Map<Person, string>();

async function api<T = Json>(method: string, url: string, body?: unknown, who: Person = 'maya'): Promise<T> {
  const cookie = cookies.get(who);
  const res = await app.inject({
    method: method as 'GET',
    url: url.startsWith('/api/') || url.startsWith('/v2/') ? url : `/api/v1${url}`,
    payload: body as Json,
    headers: cookie ? { cookie } : {},
  });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} as ${who} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

// ------------------------------------------------------------------ the virtual clock

/** Timestamp columns, by table, of the rows an API call or engine pass can create or touch. */
const SHIFT: Record<string, string[]> = {
  incidents: ['created_at', 'updated_at', 'detected_at', 'acknowledged_at', 'stabilized_at', 'resolved_at', 'impact_started_at', 'impact_ended_at'],
  incident_updates: ['created_at'],
  incident_timeline: ['created_at', 'updated_at'],
  incident_tasks: ['created_at', 'updated_at', 'done_at'],
  incident_alerts: ['linked_at'],
  incident_monitors: ['linked_at'],
  incident_responders: ['created_at'],
  incident_postmortems: ['created_at', 'updated_at', 'generated_at'],
  audit_log: ['created_at'],
  alerts: ['created_at', 'updated_at', 'last_event_at', 'acknowledged_at', 'resolved_at'],
  alert_logs: ['created_at'],
};

/**
 * Runs `fn` now, lets the engine finish what it started (incident side effects and the first
 * escalation step of new alerts), then moves every timestamp written since the call began back
 * to the virtual time `t`. Notifications still waiting to be sent are marked as delivered.
 */
async function at<T>(t: number, fn: () => Promise<T>): Promise<T> {
  const since = new Date(Date.now() - 1).toISOString();
  const out = await fn();
  await incidentWorkIdle(ctx);
  await escalationTick(ctx);
  await incidentWorkIdle(ctx);
  const S = `'${since}'::timestamptz`;
  const V = `'${new Date(Math.min(t, LATEST)).toISOString()}'::timestamptz`;
  const moves = Object.entries(SHIFT).map(
    ([table, cols], i) =>
      `s${i} as (update ${table} set ${cols.map((c) => `${c} = case when ${c} >= ${S} then ${V} else ${c} end`).join(', ')} ` +
      `where ${cols.map((c) => `${c} >= ${S}`).join(' or ')})`,
  );
  moves.push(
    `n as (update notifications set status = case when status = 'pending' then 'sent' else status end, ` +
      `attempts = case when status = 'pending' then greatest(attempts, 1) else attempts end, ` +
      `sent_at = case when status = 'pending' or sent_at >= ${S} then ${V} else sent_at end, ` +
      `scheduled_at = case when scheduled_at >= ${S} then ${V} else scheduled_at end, ` +
      `created_at = ${V} where created_at >= ${S})`,
  );
  await ctx.db.execute(sql.raw(`with ${moves.join(', ')} select 1`));
  return out;
}

// ------------------------------------------------------------------ people

const PEOPLE: Record<Person, { name: string; role: 'owner' | 'admin' | 'responder' | 'viewer'; timezone: string }> = {
  maya: { name: 'Maya Okafor', role: 'owner', timezone: 'Europe/London' },
  liam: { name: 'Liam Novak', role: 'admin', timezone: 'Europe/Dublin' },
  diego: { name: 'Diego Alvarez', role: 'responder', timezone: 'Europe/Madrid' },
  priya: { name: 'Priya Raman', role: 'responder', timezone: 'America/New_York' },
  omar: { name: 'Omar Haddad', role: 'responder', timezone: 'America/Chicago' },
  hannah: { name: 'Hannah Becker', role: 'responder', timezone: 'Europe/Berlin' },
  kenji: { name: 'Kenji Watanabe', role: 'responder', timezone: 'Asia/Tokyo' },
  sofia: { name: 'Sofia Rossi', role: 'responder', timezone: 'Europe/Rome' },
  noah: { name: 'Noah Williams', role: 'viewer', timezone: 'America/Los_Angeles' },
};
const everyone = Object.keys(PEOPLE) as Person[];
/** The owner signs in with the shared dev login; everyone else with their first name. */
const emailOf = (p: Person) => (p === 'maya' ? 'dev@example.com' : `${p}@example.com`);

/** User ids by person, and the reverse. */
const ids = {} as Record<Person, string>;
const byId = new Map<string, Person>();

const sessionCookie = (headers: Json) => String(headers['set-cookie'] ?? '').split(';')[0]!;

async function createPeople() {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: PEOPLE.maya.name, email: emailOf('maya'), password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode >= 400) throw new Error(`setup -> ${setup.statusCode} ${setup.body.slice(0, 300)}`);
  cookies.set('maya', sessionCookie(setup.headers));
  await api('PATCH', '/auth/me', { timezone: PEOPLE.maya.timezone });
  const me = await api('GET', '/auth/me');
  ids.maya = me.user?.id ?? me.id;

  for (const p of everyone) {
    if (p === 'maya') continue;
    const { name, role, timezone } = PEOPLE[p];
    const created = await api('POST', '/users', { name, email: emailOf(p), role, timezone, password: PASSWORD });
    ids[p] = created.user?.id ?? created.id;
    // Log in once per person: sign-in attempts are rate limited.
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: emailOf(p), password: PASSWORD } });
    if (res.statusCode >= 400) throw new Error(`sign in as ${p} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
    cookies.set(p, sessionCookie(res.headers));
  }

  for (const p of everyone) {
    byId.set(ids[p], p);
    if (PEOPLE[p].role === 'viewer') continue;
    // New users get an email contact method, but there is no mail server here: page them by webhook.
    for (const cm of await api<Json[]>('GET', `/users/${ids[p]}/contact-methods`)) {
      if (cm.type === 'email') await api('DELETE', `/contact-methods/${cm.id}`);
    }
    const pager = await api('POST', `/users/${ids[p]}/contact-methods`, { name: 'Pager webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/users/${p}` } });
    await api('POST', `/users/${ids[p]}/notification-rules`, { contactMethodId: pager.id, delayMinutes: 0 });
  }
}

// ------------------------------------------------------------------ workspace

type PolicyKey = 'platform' | 'payments' | 'database';
type ServiceKey = 'storefront' | 'search' | 'identity' | 'notifications' | 'checkout' | 'payments' | 'database';
type MonitorKey = 'storefront' | 'checkout' | 'payments' | 'search' | 'signin' | 'database';
type ComponentKey = 'website' | 'signin' | 'search' | 'checkout' | 'payments' | 'email';
type ChannelKey = 'incidents' | 'payments' | 'security' | 'bridge';

const SERVICE_POLICY: Record<ServiceKey, PolicyKey> = {
  storefront: 'platform',
  search: 'platform',
  identity: 'platform',
  notifications: 'platform',
  checkout: 'payments',
  payments: 'payments',
  database: 'database',
};

interface MonitorProfile {
  name: string;
  path: string;
  service: ServiceKey;
  severity: 'critical' | 'high' | 'warning';
  /** Typical latency in ms. */
  latency: number;
  keyword?: string;
}

const MONITORS: Record<MonitorKey, MonitorProfile> = {
  storefront: { name: 'Storefront home page', path: '/shop', service: 'storefront', severity: 'high', latency: 95, keyword: 'Acme Shop' },
  checkout: { name: 'Checkout API health', path: '/api/checkout/health', service: 'checkout', severity: 'critical', latency: 62 },
  payments: { name: 'Payments gateway', path: '/api/payments/health', service: 'payments', severity: 'critical', latency: 180 },
  search: { name: 'Search API', path: '/api/search?q=boots', service: 'search', severity: 'warning', latency: 310 },
  signin: { name: 'Sign-in page', path: '/login', service: 'identity', severity: 'high', latency: 120 },
  database: { name: 'Primary database health', path: '/db/health', service: 'database', severity: 'critical', latency: 8 },
};

/** Everything the workspace setup created, by key. */
const W = {
  schedules: {} as Record<PolicyKey, string>,
  policies: {} as Record<PolicyKey, string>,
  services: {} as Record<ServiceKey, string>,
  keys: {} as Record<ServiceKey, string>,
  monitors: {} as Record<MonitorKey, string>,
  channels: {} as Record<ChannelKey, string>,
  statusPage: '',
  /** Who is on call for each policy's first rotation right now (acknowledges that policy's pages). */
  oncall: {} as Record<PolicyKey, Person>,
};
const policyKeyOf = (policyId: string) => (Object.keys(W.policies) as PolicyKey[]).find((k) => W.policies[k] === policyId);

async function setupWorkspace() {
  const monday = TODAY - ((new Date(TODAY).getUTCDay() + 6) % 7) * DAY - 7 * DAY + 9 * HOUR;
  const schedule = async (name: string, description: string, timezone: string, rotationType: 'weekly' | 'daily', startAt: number, people: Person[]) =>
    (
      await api('POST', '/schedules', {
        name,
        description,
        timezone,
        layers: [{ name: rotationType === 'weekly' ? 'Weekly rotation' : 'Daily rotation', rotationType, shiftLength: 1, startAt: new Date(startAt).toISOString(), participants: people.map((p) => ids[p]) }],
      })
    ).id as string;
  W.schedules.platform = await schedule('Platform primary', 'Storefront, search, identity and notifications. Hands off on Mondays at 09:00 UTC.', 'Europe/London', 'weekly', monday, ['diego', 'maya', 'liam']);
  W.schedules.payments = await schedule('Payments primary', 'Checkout and card payments, one day each.', 'America/New_York', 'daily', TODAY - 2 * DAY, ['priya', 'omar']);
  W.schedules.database = await schedule('Database on-call', 'Primary database, replicas and migrations.', 'Europe/Berlin', 'weekly', monday, ['hannah', 'liam']);

  const slack = async (name: string, slug: string) => (await api('POST', '/channels', { name, type: 'slack', config: { webhookUrl: `${sinkUrl}/hooks/slack/${slug}` } })).id as string;
  W.channels.incidents = await slack('#incidents', 'incidents');
  W.channels.payments = await slack('#payments-oncall', 'payments-oncall');
  W.channels.security = await slack('#security', 'security');
  W.channels.bridge = (await api('POST', '/channels', { name: 'Ops bridge', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops-bridge` } })).id;

  const step = (delayMinutes: number, ...targets: Array<[type: 'schedule' | 'user' | 'channel', id: string]>) => ({ delayMinutes, targets: targets.map(([type, id]) => ({ type, id })) });
  const policy = async (name: string, repeat: number, steps: Json[]) => (await api('POST', '/escalation-policies', { name, repeat, steps })).id as string;
  W.policies.platform = await policy('Platform default', 2, [step(10, ['schedule', W.schedules.platform], ['channel', W.channels.bridge]), step(15, ['user', ids.liam])]);
  W.policies.payments = await policy('Payments critical', 3, [step(5, ['schedule', W.schedules.payments]), step(10, ['schedule', W.schedules.platform]), step(15, ['user', ids.maya])]);
  W.policies.database = await policy('Database', 2, [step(10, ['schedule', W.schedules.database]), step(15, ['user', ids.liam])]);

  const services: Record<ServiceKey, [name: string, description: string]> = {
    storefront: ['Storefront', 'Public website, product pages and images.'],
    search: ['Search', 'Product search, suggestions and the indexer.'],
    identity: ['Identity', 'Sign-in, sessions and password resets.'],
    notifications: ['Notifications', 'Order emails and partner webhooks.'],
    checkout: ['Checkout', 'Cart, promotions and order APIs.'],
    payments: ['Payments', 'Card authorization, captures, refunds and invoicing.'],
    database: ['Database', 'The primary Postgres cluster and its replicas.'],
  };
  for (const key of Object.keys(services) as ServiceKey[]) {
    const [name, description] = services[key];
    W.services[key] = (await api('POST', '/services', { name, description, escalationPolicyId: W.policies[SERVICE_POLICY[key]] })).id;
    W.keys[key] = (await api('POST', `/services/${W.services[key]}/integration-keys`, { name: 'Prometheus', type: 'pagerduty' })).token;
  }

  for (const key of Object.keys(MONITORS) as MonitorKey[]) {
    const m = MONITORS[key];
    const created = await api('POST', '/monitors', {
      type: 'http',
      name: m.name,
      intervalSeconds: 60,
      failureThreshold: 2,
      serviceId: W.services[m.service],
      severity: m.severity,
      tags: [m.service, 'prod'],
      config: { url: `${sinkUrl}${m.path}`, expectedStatus: '200-299', ...(m.keyword ? { keyword: m.keyword } : {}) },
    });
    W.monitors[key] = created.id;
  }
  // The monitors have been up since the start of the history.
  const since = new Date(NOW - HISTORY_DAYS * DAY);
  const monitorIds = Object.values(W.monitors);
  await ctx.db.update(monitors).set({ status: 'up', statusChangedAt: since, createdAt: since }).where(inArray(monitors.id, monitorIds));
  await ctx.db.insert(monitorEvents).values(monitorIds.map((monitorId) => ({ monitorId, fromStatus: 'pending', toStatus: 'up', message: '200 OK', createdAt: since })));

  const component = (id: ComponentKey, name: string, description: string, keys: MonitorKey[]) => ({ id, name, description, monitorIds: keys.map((k) => W.monitors[k]) });
  W.statusPage = (
    await api('POST', '/status-pages', {
      slug: 'acme',
      title: 'Acme Status',
      description: 'Live status of the Acme Shop website, checkout and payments.',
      footer: 'Questions? Contact support@acme.example',
      components: [
        component('website', 'Website', 'Storefront and product pages', ['storefront']),
        component('signin', 'Sign-in', 'Accounts and password resets', ['signin']),
        component('search', 'Search', 'Product search', ['search']),
        component('checkout', 'Checkout', 'Cart and orders', ['checkout']),
        component('payments', 'Card payments', 'Card authorization and refunds', ['payments']),
        component('email', 'Order emails', 'Confirmations and shipping updates', []),
      ],
    })
  ).id;

  const firstSchedule: Record<PolicyKey, string> = { platform: W.schedules.platform, payments: W.schedules.payments, database: W.schedules.database };
  for (const key of Object.keys(firstSchedule) as PolicyKey[]) {
    const onCall = await onCallUsers(ctx.db, firstSchedule[key], new Date());
    W.oncall[key] = byId.get(onCall?.users[0] ?? '') ?? 'maya';
  }
}

// ------------------------------------------------------------------ monitor history

interface Outage {
  key: MonitorKey;
  start: number;
  end: number;
}

function okDetails(total: number, rand: () => number): CheckDetails {
  const dns = 1 + Math.floor(rand() * 3);
  const connect = 1 + Math.floor(rand() * 4);
  const download = Math.max(1, Math.round(total * (0.04 + rand() * 0.04)));
  return { statusCode: 200, timings: { dns, connect, ttfb: Math.max(1, total - dns - connect - download), download, total } };
}

/**
 * Daily uptime rollups for the 90-day bars (with the outages the incidents describe, plus the odd
 * one-minute blip) and a check every five minutes over the last day for the charts.
 */
async function backfill(outages: Outage[]) {
  const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
  const daily: Array<typeof monitorDailyStats.$inferInsert> = [];
  const results: Array<typeof checkResults.$inferInsert> = [];
  (Object.keys(MONITORS) as MonitorKey[]).forEach((key, index) => {
    const rand = rng(1000 + index);
    const base = MONITORS[key].latency;
    const monitorId = W.monitors[key];
    const mine = outages.filter((o) => o.key === key);
    for (let d = HISTORY_DAYS - 1; d >= 1; d--) {
      const dayStart = TODAY - d * DAY;
      let down = mine.reduce((sum, o) => sum + Math.max(0, Math.round((Math.min(o.end, dayStart + DAY) - Math.max(o.start, dayStart)) / MINUTE)), 0);
      if (!down && rand() < 0.03) down = 1 + Math.floor(rand() * 2);
      const avg = base * (0.88 + rand() * 0.24) * (down > 5 ? 1.35 : 1);
      daily.push({ monitorId, day: dayKey(dayStart), total: 1440, up: 1440 - down, down, latencySum: avg * 1440, latencyMax: Math.round(avg * (2.2 + rand() * 1.8)) });
    }
    const today = { total: 0, up: 0, down: 0, latencySum: 0, latencyMax: 0 };
    for (let t = NOW - DAY + 5 * MINUTE; t < NOW - 2 * MINUTE; t += 5 * MINUTE) {
      // The outage checks themselves are written by the engine when the incidents are replayed.
      if (mine.some((o) => t >= o.start - 3 * MINUTE && t <= o.end + MINUTE)) continue;
      const hour = (t % DAY) / HOUR;
      const busy = 1 + 0.16 * Math.sin(((hour - 9) / 24) * 2 * Math.PI);
      const latency = Math.max(1, Math.round(base * busy * (0.85 + rand() * 0.3)));
      results.push({ monitorId, locationId: ctx.config.locationId, status: 'up', latencyMs: latency, message: `200 OK in ${latency}ms`, details: okDetails(latency, rand), createdAt: new Date(t) });
      if (t >= TODAY) {
        today.total++;
        today.up++;
        today.latencySum += latency;
        today.latencyMax = Math.max(today.latencyMax, latency);
      }
    }
    if (today.total) daily.push({ monitorId, day: dayKey(NOW), ...today });
  });

  for (let i = 0; i < results.length; i += 500) await ctx.db.insert(checkResults).values(results.slice(i, i + 500));
  for (let i = 0; i < daily.length; i += 500) {
    await ctx.db
      .insert(monitorDailyStats)
      .values(daily.slice(i, i + 500))
      .onConflictDoUpdate({
        target: [monitorDailyStats.monitorId, monitorDailyStats.day],
        set: {
          total: sql`${monitorDailyStats.total} + excluded.total`,
          up: sql`${monitorDailyStats.up} + excluded.up`,
          down: sql`${monitorDailyStats.down} + excluded.down`,
          latencySum: sql`${monitorDailyStats.latencySum} + excluded.latency_sum`,
          latencyMax: sql`greatest(${monitorDailyStats.latencyMax}, excluded.latency_max)`,
        },
      });
  }
}

// ------------------------------------------------------------------ incident settings

async function setupIncidentSettings() {
  await api('PUT', '/incidents/settings/roles', {
    roles: [
      { key: 'scribe', name: 'Scribe', description: 'Keeps the timeline complete: what was tried, what was decided and who is doing what.' },
      { key: 'customer_liaison', name: 'Customer liaison', description: 'Keeps support and key accounts informed and passes on what customers report.' },
    ],
  });
  const rule = (name: string, match: Json, actions: Json, enabled = true) => api('POST', '/incidents/settings/rules', { name, enabled, match, actions });
  await rule('SEV-1/SEV-2 major incidents', { severities: ['SEV-1', 'SEV-2'] }, { channelIds: [W.channels.incidents], pagePolicyIds: [W.policies.platform] });
  await rule('Payments and checkout', { serviceIds: [W.services.payments, W.services.checkout] }, { channelIds: [W.channels.payments] });
  await rule('Security incidents', { tags: ['security'], includePrivate: true }, { channelIds: [W.channels.security] });
  await rule('Every SEV-3', { severities: ['SEV-3'] }, { channelIds: [W.channels.incidents] }, false);
}

// ------------------------------------------------------------------ incident scripts

type Who = Person | 'oncall';
type AlertSeverity = 'critical' | 'error' | 'warning';

interface AlertSignal {
  service: ServiceKey;
  summary: string;
  severity: AlertSeverity;
}

/** Something that happened `at` minutes after the problem started, done `by` the commander unless said otherwise. */
type Step = { at: number; by?: Person } & (
  | { note: string; starred?: boolean }
  | { link: string; title: string; kind: LinkKind; starred?: boolean }
  | { severity: IncidentSeverity }
  | { commander: Person }
  | { role: string; user: Person }
  | { patch: Json }
  | { task: string; assignee?: Person; done?: number; followUp?: boolean; dueDays?: number; description?: string }
  | { update: 'investigating' | 'identified' | 'monitoring'; message: string }
  | { page: { policies?: PolicyKey[]; users?: Person[] }; message?: string; ack?: number }
  /** Another alert fires; it is linked when the incident is declared (or right away, or at `linkAt`). */
  | { alert: AlertSignal; linkAt?: number; ack?: number }
  /** Whoever was paged acknowledges. */
  | { ackPages: PolicyKey | 'all' }
);

/** One incident, from the first signal to the postmortem. Times are minutes after `t0` unless named in days. */
interface Spec {
  /** When the problem started: the alert fired or the monitor went down. */
  t0: number;
  title: string;
  severity: IncidentSeverity;
  services: ServiceKey[];
  tags?: string[];
  private?: boolean;
  /** Raised through the service's Events API key. Incidents without an alert or monitor were reported by people. */
  alert?: AlertSignal;
  monitor?: { key: MonitorKey; message: string; recoverAfter?: number };
  /** Minutes until the on-call person acknowledged the alert (default 3). */
  ackAfter?: number;
  /** Minutes until the incident was declared (default 8). */
  declareAfter?: number;
  declaredBy?: Who;
  commander?: Person;
  roles?: Record<string, Person>;
  summary: string;
  impact?: { scope: string; startBefore?: number };
  rootCause?: string;
  statusPage?: { impact: 'none' | 'minor' | 'major' | 'critical'; components: ComponentKey[]; publicTitle?: string; message: string };
  steps: Step[];
  stableAfter?: number;
  stableMessage?: string;
  /** When the remaining alerts were resolved (default: when the incident became stable, or shortly before it was resolved). */
  clearAfter?: number;
  resolveAfter?: number;
  resolveMessage?: string;
  followUps?: Array<{ title: string; assignee?: Person; dueDays: number; doneDays?: number; description?: string }>;
  postmortem?: { afterDays: number; status: 'draft' | 'in_review' | 'published'; well: string[]; wrong: string[]; lucky: string[] };
  /** Acknowledge the pages sent when the incident was declared, three minutes later (default true). */
  autoAckPages?: boolean;
}

interface RunState {
  spec: Spec;
  index: number;
  id: string;
  key: string;
  commander: Person;
  signalAlert?: number;
  stepAlerts: Map<number, number>;
  tasks: Map<number, string>;
}

interface PlannedEvent {
  t: number;
  spec: number;
  prio: number;
  seq: number;
  label: string;
  /** Optional events that would happen in the future are skipped; required ones are a mistake in the script. */
  optional: boolean;
  run: () => Promise<unknown>;
}

type Add = (t: number, prio: number, label: string, run: () => Promise<unknown>, optional?: boolean) => void;

/** Order of events that happen in the same minute of the same incident. */
const PRIO = { signal: 0, stepAlert: 1, signalAck: 2, declare: 3, step: 5, autoAck: 6, clear: 7, recovery: 8, stable: 9, rootCause: 10, resolve: 11, followUps: 12, postmortem: 13 };

const iso = (t: number) => new Date(t).toISOString();
const signalService = (s: Spec): ServiceKey | undefined => s.alert?.service ?? (s.monitor ? MONITORS[s.monitor.key].service : undefined);
const oncallFor = (service: ServiceKey): Person => W.oncall[SERVICE_POLICY[service]];
const whoIs = (who: Who, s: Spec): Person => (who === 'oncall' ? oncallFor(s.services[0] ?? signalService(s) ?? 'storefront') : who);
const enqueue = (service: ServiceKey, body: Json) => api('POST', '/v2/enqueue', { routing_key: W.keys[service], ...body });

async function newestAlert(dedupKey: string): Promise<number> {
  const [row] = await ctx.db.select({ id: alerts.id }).from(alerts).where(eq(alerts.dedupKey, dedupKey)).orderBy(desc(alerts.id)).limit(1);
  if (!row) throw new Error(`No alert with dedup key ${dedupKey}`);
  return row.id;
}

async function alertStatus(alertId: number | undefined): Promise<string | undefined> {
  if (alertId === undefined) return undefined;
  const [row] = await ctx.db.select({ status: alerts.status }).from(alerts).where(eq(alerts.id, alertId));
  return row?.status;
}

async function raise(dedupKey: string, a: AlertSignal): Promise<number> {
  await enqueue(a.service, { event_action: 'trigger', dedup_key: dedupKey, payload: { summary: a.summary, severity: a.severity, source: `${a.service}.prod` } });
  return newestAlert(dedupKey);
}

async function ack(alertId: number | undefined, who: Person) {
  if ((await alertStatus(alertId)) === 'triggered') await api('POST', `/alerts/${alertId}/ack`, {}, who);
}

/** Records a check result for a monitor, as if the engine had just run it at `t`. */
async function check(key: MonitorKey, t: number, status: 'up' | 'down', message?: string) {
  const base = MONITORS[key].latency;
  const latencyMs = status === 'up' ? Math.round(base * 1.08) : message?.startsWith('Timeout') ? 10_000 : Math.round(base * 2.4);
  await ingestResult(ctx, {
    monitorId: W.monitors[key],
    locationId: ctx.config.locationId,
    outcome: { status, latencyMs, message: status === 'up' ? `200 OK in ${latencyMs}ms` : (message ?? 'Request failed') },
    at: new Date(t),
  });
}

/** Acknowledges the incident's pages that are still ringing, as the person who was paged. */
async function ackPages(st: RunState, only: PolicyKey | 'all' | { policies?: PolicyKey[]; users?: Person[] }) {
  for (const r of await api<Json[]>('GET', `/incidents/${st.id}/responders`, undefined, st.commander)) {
    if (r.alert?.status !== 'triggered') continue;
    const policy = r.policy ? policyKeyOf(r.policy.id) : undefined;
    const user = r.user ? byId.get(r.user.id) : undefined;
    const wanted =
      only === 'all' ||
      (typeof only === 'string' ? policy === only : Boolean((policy && only.policies?.includes(policy)) || (user && only.users?.includes(user))));
    if (wanted) await ack(r.alert.id, user ?? (policy ? W.oncall[policy] : st.commander));
  }
}

function planSignal(st: RunState, add: Add) {
  const { spec, index } = st;
  const T = (m: number) => spec.t0 + m * MINUTE;
  if (spec.alert) {
    const signal = spec.alert;
    add(spec.t0, PRIO.signal, 'alert fires', async () => {
      st.signalAlert = await raise(`sig-${index}`, signal);
    });
  } else if (spec.monitor) {
    const { key, message, recoverAfter } = spec.monitor;
    add(spec.t0, PRIO.signal, 'monitor goes down', async () => {
      await check(key, T(-2), 'up');
      await check(key, T(-1), 'down', message);
      await check(key, T(0), 'down', message);
      st.signalAlert = await newestAlert(`monitor:${W.monitors[key]}`);
    });
    if (recoverAfter !== undefined) {
      add(T(recoverAfter), PRIO.recovery, 'monitor recovers', async () => {
        await check(key, T(recoverAfter) - 30_000, 'up');
        await check(key, T(recoverAfter), 'up');
      });
    }
  }
  const service = signalService(spec);
  if (service) add(T(spec.ackAfter ?? 3), PRIO.signalAck, 'alert acknowledged', () => ack(st.signalAlert, oncallFor(service)));
}

function planDeclare(st: RunState, add: Add) {
  const { spec } = st;
  const declareAfter = spec.declareAfter ?? 8;
  const by = whoIs(spec.declaredBy ?? spec.commander ?? 'oncall', spec);
  st.commander = spec.commander ?? by;
  add(spec.t0 + declareAfter * MINUTE, PRIO.declare, 'declared', async () => {
    const early = spec.steps.flatMap((s, n) => ('alert' in s && s.at < declareAfter && s.linkAt === undefined ? [st.stepAlerts.get(n)!] : []));
    const page = spec.statusPage;
    const created = await api(
      'POST',
      '/incidents',
      {
        title: spec.title,
        severity: spec.severity,
        summary: spec.summary,
        serviceIds: spec.services.map((s) => W.services[s]),
        tags: spec.tags ?? [],
        private: spec.private ?? false,
        alertIds: [...(st.signalAlert !== undefined ? [st.signalAlert] : []), ...early],
        monitorIds: spec.monitor ? [W.monitors[spec.monitor.key]] : [],
        ...(spec.commander ? { commanderId: ids[spec.commander] } : {}),
        ...(spec.roles ? { roles: Object.fromEntries(Object.entries(spec.roles).map(([role, p]) => [role, ids[p]])) } : {}),
        // Incidents reported by people were noticed when the problem started, not when they were declared.
        ...(signalService(spec) ? {} : { detectedAt: iso(spec.t0) }),
        ...(spec.impact ? { customerImpact: true, impactScope: spec.impact.scope, impactStartedAt: iso(spec.t0 - (spec.impact.startBefore ?? 0) * MINUTE) } : {}),
        ...(page
          ? { statusPageId: W.statusPage, impact: page.impact, componentIds: page.components, publicTitle: page.publicTitle, message: page.message, status: 'investigating' }
          : {}),
      },
      by,
    );
    st.id = created.id;
    st.key = created.key;
  });
  if (spec.autoAckPages ?? true) add(spec.t0 + (declareAfter + 3) * MINUTE, PRIO.autoAck, 'pages acknowledged', () => ackPages(st, 'all'));
}

function planSteps(st: RunState, add: Add) {
  const { spec } = st;
  const T = (m: number) => spec.t0 + m * MINUTE;
  const declareAfter = spec.declareAfter ?? 8;
  const inc = () => `/incidents/${st.id}`;
  spec.steps.forEach((s, n) => {
    const t = T(s.at);
    const by = () => s.by ?? st.commander;
    const label = `step ${n + 1}`;
    if ('alert' in s) {
      const signal = s.alert;
      add(t, PRIO.stepAlert, `${label}: alert fires`, async () => {
        const id = await raise(`step-${st.index}-${n}`, signal);
        st.stepAlerts.set(n, id);
        if (s.linkAt === undefined && s.at >= declareAfter) await api('POST', `${inc()}/alerts`, { alertId: id }, by());
      });
      if (s.linkAt !== undefined) add(T(s.linkAt), PRIO.step, `${label}: alert linked`, () => api('POST', `${inc()}/alerts`, { alertId: st.stepAlerts.get(n) }, by()));
      if (s.ack !== undefined) add(T(s.at + s.ack), PRIO.step, `${label}: alert acknowledged`, () => ack(st.stepAlerts.get(n), oncallFor(signal.service)));
      return;
    }
    if (s.at < declareAfter) throw new Error(`${spec.title}: ${label} happens before the incident is declared`);

    if ('note' in s) {
      const { note, starred = false } = s;
      add(t, PRIO.step, label, () => api('POST', `${inc()}/timeline`, { body: note, starred }, by()));
    } else if ('link' in s) {
      const { link, title, kind, starred = false } = s;
      add(t, PRIO.step, label, () => api('POST', `${inc()}/timeline`, { type: 'link', url: link, title, kind, starred }, by()));
    } else if ('severity' in s) {
      const { severity } = s;
      add(t, PRIO.step, label, () => api('PATCH', inc(), { severity }, by()));
    } else if ('commander' in s) {
      const { commander } = s;
      add(t, PRIO.step, label, async () => {
        await api('PATCH', inc(), { commanderId: ids[commander] }, by());
        st.commander = commander;
      });
    } else if ('role' in s) {
      const { role, user } = s;
      add(t, PRIO.step, label, () => api('PATCH', inc(), { roles: { [role]: ids[user] } }, by()));
    } else if ('patch' in s) {
      const { patch } = s;
      add(t, PRIO.step, label, () => api('PATCH', inc(), patch, by()));
    } else if ('task' in s) {
      const { task, assignee, done, followUp = false, dueDays, description } = s;
      add(t, PRIO.step, label, async () => {
        const created = await api(
          'POST',
          `${inc()}/tasks`,
          { title: task, description, followUp, assigneeId: assignee ? ids[assignee] : undefined, dueAt: dueDays !== undefined ? iso(t + dueDays * DAY) : undefined },
          by(),
        );
        st.tasks.set(n, created.id);
      });
      if (done !== undefined) add(T(done), PRIO.step, `${label}: task done`, () => api('PATCH', `${inc()}/tasks/${st.tasks.get(n)}`, { done: true }, assignee ?? st.commander));
    } else if ('update' in s) {
      const { update, message } = s;
      add(t, PRIO.step, label, () => api('POST', `${inc()}/updates`, { status: update, message }, by()));
    } else if ('page' in s) {
      const { page, message } = s;
      add(t, PRIO.step, label, () =>
        api('POST', `${inc()}/responders`, { policyIds: (page.policies ?? []).map((p) => W.policies[p]), userIds: (page.users ?? []).map((p) => ids[p]), message }, by()),
      );
      if (s.ack !== undefined) add(T(s.at + s.ack), PRIO.step, `${label}: page acknowledged`, () => ackPages(st, page));
    } else {
      const { ackPages: which } = s;
      add(t, PRIO.step, label, () => ackPages(st, which));
    }
  });
}

function planLifecycle(st: RunState, add: Add) {
  const { spec } = st;
  const T = (m: number) => spec.t0 + m * MINUTE;
  const inc = () => `/incidents/${st.id}`;
  const by = () => st.commander;

  const clearAfter = spec.clearAfter ?? spec.stableAfter ?? (spec.resolveAfter !== undefined ? spec.resolveAfter - 3 : undefined);
  if (clearAfter !== undefined) {
    add(T(clearAfter), PRIO.clear, 'alerts resolved', async () => {
      const raised: Array<[dedupKey: string, alertId: number | undefined, signal: AlertSignal]> = [];
      if (spec.alert) raised.push([`sig-${st.index}`, st.signalAlert, spec.alert]);
      spec.steps.forEach((s, n) => {
        if ('alert' in s) raised.push([`step-${st.index}-${n}`, st.stepAlerts.get(n), s.alert]);
      });
      for (const [dedupKey, alertId, signal] of raised) {
        const status = await alertStatus(alertId);
        if (status && status !== 'resolved') {
          await enqueue(signal.service, { event_action: 'resolve', dedup_key: dedupKey, payload: { summary: signal.summary, severity: signal.severity, source: `${signal.service}.prod` } });
        }
      }
    });
  }

  if (spec.stableAfter !== undefined) {
    const t = T(spec.stableAfter);
    add(t, PRIO.stable, 'stable', async () => {
      if (spec.statusPage) {
        await api('POST', `${inc()}/updates`, { status: 'monitoring', message: spec.stableMessage ?? 'A fix has been implemented and we are monitoring the results.' }, by());
      } else {
        await api('PATCH', inc(), { state: 'stable' }, by());
      }
      if (spec.impact) await api('PATCH', inc(), { impactEndedAt: iso(t) }, by());
    });
  }

  if (spec.resolveAfter !== undefined) {
    const t = T(spec.resolveAfter);
    const { rootCause } = spec;
    if (rootCause) add(T(spec.resolveAfter - 1), PRIO.rootCause, 'root cause', () => api('PATCH', inc(), { rootCause }, by()));
    add(t, PRIO.resolve, 'resolved', async () => {
      if (spec.impact && spec.stableAfter === undefined) await api('PATCH', inc(), { impactEndedAt: iso(t) }, by());
      if (spec.statusPage) {
        await api('POST', `${inc()}/updates`, { status: 'resolved', message: spec.resolveMessage ?? 'This incident has been resolved.' }, by());
      } else {
        await api('PATCH', inc(), { state: 'resolved' }, by());
      }
    });
  }
}

const bullets = (items: string[]) => items.map((x) => `- ${x}`).join('\n');

function planAftermath(st: RunState, add: Add) {
  const { spec } = st;
  if (spec.resolveAfter === undefined) return;
  const resolved = spec.t0 + spec.resolveAfter * MINUTE;
  const inc = () => `/incidents/${st.id}`;

  (spec.followUps ?? []).forEach((f, n) => {
    let taskId = '';
    add(resolved + 20 * MINUTE, PRIO.followUps, `follow-up ${n + 1}`, async () => {
      const assignee = f.assignee ?? st.commander;
      const body = { title: f.title, description: f.description, followUp: true, assigneeId: ids[assignee], dueAt: iso(resolved + f.dueDays * DAY) };
      taskId = (await api('POST', `${inc()}/tasks`, body, st.commander)).id;
    });
    if (f.doneDays !== undefined) {
      add(resolved + f.doneDays * DAY, PRIO.followUps, `follow-up ${n + 1} done`, () => api('PATCH', `${inc()}/tasks/${taskId}`, { done: true }, f.assignee ?? st.commander));
    }
  });

  const pm = spec.postmortem;
  if (!pm) return;
  add(resolved + pm.afterDays * DAY, PRIO.postmortem, 'postmortem', async () => {
    // Star the milestones so the postmortem timeline tells the story without the noise.
    const timeline = await api<Json[]>('GET', `${inc()}/timeline`, undefined, st.commander);
    const firstSignal = timeline.find((e) => e.type === 'alert' || e.type === 'monitor');
    for (const e of timeline) {
      if (!e.starred && (e.type === 'declared' || e.type === 'state' || e.type === 'severity' || e === firstSignal)) {
        await api('POST', `${inc()}/timeline/${e.id}/star`, { starred: true }, st.commander);
      }
    }
    const draft = String((await api('POST', `${inc()}/postmortem/generate`, {}, st.commander)).content ?? '');
    const cut = draft.indexOf('## Lessons learned');
    const lessons = [
      '## Lessons learned',
      `### What went well\n\n${bullets(pm.well)}`,
      `### What went wrong\n\n${bullets(pm.wrong)}`,
      `### Where we got lucky\n\n${bullets(pm.lucky)}`,
    ].join('\n\n');
    const content = `${cut >= 0 ? draft.slice(0, cut) : `${draft.trimEnd()}\n\n`}${lessons}\n`;
    await api('PUT', `${inc()}/postmortem`, { content, status: pm.status === 'published' ? 'in_review' : pm.status }, st.commander);
  });
  if (pm.status === 'published') {
    add(resolved + (pm.afterDays + 1) * DAY, PRIO.postmortem, 'postmortem published', () => api('PUT', `${inc()}/postmortem`, { status: 'published' }, st.commander), true);
  }
}

/** Turns the incident scripts into one timeline of events, in the order they happened. */
function plan(specs: Spec[]): PlannedEvent[] {
  const events: PlannedEvent[] = [];
  specs.forEach((spec, index) => {
    let seq = 0;
    const st: RunState = { spec, index, id: '', key: '', commander: 'maya', stepAlerts: new Map(), tasks: new Map() };
    const add: Add = (t, prio, label, run, optional = false) =>
      events.push({ t, spec: index, prio, seq: seq++, label: `"${spec.title}" ${label}`, optional, run });
    planSignal(st, add);
    planDeclare(st, add);
    planSteps(st, add);
    planLifecycle(st, add);
    planAftermath(st, add);
  });
  const latest = NOW - MINUTE;
  for (const e of events) {
    if (e.t > latest && !e.optional) throw new Error(`${e.label} would happen in the future (${Math.ceil((e.t - NOW) / MINUTE)} minutes from now)`);
  }
  return events.filter((e) => e.t <= latest).sort((a, b) => a.t - b.t || a.spec - b.spec || a.prio - b.prio || a.seq - b.seq);
}

// ------------------------------------------------------------------ the last 90 days

function historicA(): Spec[] {
  return [
    {
      t0: ago(88, '14:05'),
      title: 'Checkout returning 502s after the 4.18 deploy',
      severity: 'SEV-2',
      services: ['checkout'],
      tags: ['cause:deploy'],
      monitor: { key: 'checkout', message: 'Unexpected status 502 (expected 200-299)', recoverAfter: 34 },
      declareAfter: 5,
      ackAfter: 7,
      declaredBy: 'liam',
      roles: { communications_lead: 'sofia', operations_lead: 'omar' },
      summary: 'Checkout started returning 502s minutes after release 4.18 reached production, and customers could not place orders.',
      impact: { scope: 'About 30% of checkout requests failed with a 502 for 34 minutes; those customers saw an error when placing their order.' },
      statusPage: { impact: 'major', components: ['checkout'], message: 'Some customers are seeing errors when placing orders. We are investigating.' },
      steps: [
        { at: 9, note: 'Rolling back first and debugging second: 4.18 is the only change to checkout today.', starred: true },
        { at: 10, task: 'Roll back checkout to 4.17', assignee: 'omar', done: 31 },
        { at: 12, link: 'https://deploys.acme.example/checkout/4.18', title: 'Checkout 4.18 deploy', kind: 'other' },
        { at: 16, update: 'identified', message: 'We have found the cause, a faulty release, and are rolling it back.' },
        { at: 22, by: 'omar', note: 'Each checkout pod opened 8 database connections instead of 64. 4.18 reads DATABASE_POOL_SIZE, but production still sets DB_POOL_SIZE, so it fell back to the default.' },
        { at: 31, by: 'omar', note: 'Rollback to 4.17 is complete on every pod and the 502s have stopped.' },
      ],
      rootCause:
        'Release 4.18 renamed the DB_POOL_SIZE setting to DATABASE_POOL_SIZE. Production still set the old name, so checkout fell back to a pool of 8 connections; requests queued until the load balancer gave up and returned 502s. The canary stage received too little traffic to exhaust the smaller pool.',
      stableAfter: 36,
      stableMessage: 'The faulty release has been rolled back and orders are going through again. We are monitoring checkout closely.',
      resolveAfter: 70,
      resolveMessage: 'Checkout has worked normally since the rollback. Orders that failed during the incident were not charged.',
      followUps: [
        { title: 'Add a canary stage that runs at 10% of production traffic', assignee: 'omar', dueDays: 14, doneDays: 12 },
        { title: 'Alert on checkout 5xx rate above 2% for 3 minutes', assignee: 'liam', dueDays: 21, doneDays: 18 },
      ],
      postmortem: {
        afterDays: 3,
        status: 'published',
        well: ['The checkout monitor caught the 502s within two minutes of the deploy.', 'We rolled back before debugging, which kept the outage to about half an hour.'],
        wrong: ['The canary stage only took 1% of traffic, far too little to exhaust the smaller connection pool.', 'Nothing checks that renamed settings are actually set in production.'],
        lucky: ['It happened on a quiet afternoon rather than during a sale.'],
      },
    },
    {
      t0: ago(84, '09:40'),
      title: 'Order confirmation emails delayed up to 40 minutes',
      severity: 'SEV-4',
      services: ['notifications'],
      declareAfter: 12,
      declaredBy: 'sofia',
      commander: 'diego',
      summary: 'Support heard from customers who had not received their order confirmation. The emails were queuing at our email provider.',
      impact: { scope: 'Order confirmation emails arrived 10 to 40 minutes late for about 2,300 customers.', startBefore: 30 },
      steps: [
        { at: 14, note: 'The provider is throttling us: its relay answers 421 to most of our connections, and our sending IPs are shared with the marketing campaign that went out this morning.' },
        { at: 18, link: 'https://status.mailer.example', title: 'Email provider status', kind: 'other' },
        { at: 20, task: 'Ask the provider to move us to a separate transactional pool', assignee: 'diego', done: 50 },
        { at: 52, note: 'The provider moved transactional email to a separate pool. The queue is draining at about 400 emails a minute.' },
      ],
      stableAfter: 60,
      resolveAfter: 95,
      rootCause: 'Order confirmations shared an IP pool with marketing email. A large campaign pushed the pool over the provider’s rate limit, so transactional email was throttled with it.',
      followUps: [{ title: 'Move transactional email to a dedicated IP pool', assignee: 'diego', dueDays: 30, doneDays: 21 }],
    },
    {
      t0: ago(80, '16:20'),
      title: 'Search p99 latency above 2s',
      severity: 'SEV-3',
      services: ['search'],
      alert: { service: 'search', summary: 'search-api p99 latency 2.4s (threshold 1.5s)', severity: 'error' },
      declareAfter: 5,
      ackAfter: 7,
      declaredBy: 'kenji',
      summary: 'Search slowed down sharply after this afternoon’s synonym dictionary update.',
      impact: { scope: 'About 15% of search queries took longer than 2 seconds.' },
      steps: [
        { at: 8, note: 'Every slow query expands through the new synonym list (340 terms added today). Some expand into hundreds of terms.' },
        { at: 10, task: 'Revert the synonym dictionary update', done: 38 },
        { at: 14, link: '/apm/services/search-api', title: 'search-api traces', kind: 'trace' },
      ],
      stableAfter: 45,
      clearAfter: 50,
      resolveAfter: 80,
      rootCause: 'The new synonym dictionary contained chains of synonyms that the search engine expanded transitively, so common words turned into queries with hundreds of terms.',
      followUps: [{ title: 'Load-test synonym dictionary updates before they ship', assignee: 'kenji', dueDays: 14, doneDays: 10 }],
    },
    {
      t0: ago(77, '13:12'),
      title: 'Storefront down for all customers after CDN configuration change',
      severity: 'SEV-1',
      services: ['storefront'],
      tags: ['cause:config-change'],
      monitor: { key: 'storefront', message: 'Unexpected status 403 (expected 200-299)', recoverAfter: 41 },
      ackAfter: 2,
      declareAfter: 4,
      declaredBy: 'maya',
      roles: { communications_lead: 'sofia', operations_lead: 'diego', scribe: 'kenji' },
      summary: 'Every request to the storefront got a 403 Forbidden from the CDN. Customers could not browse or buy anything.',
      impact: { scope: 'The website and checkout were unreachable for all customers for 41 minutes.' },
      statusPage: { impact: 'critical', components: ['website', 'checkout'], message: 'Our website is unavailable. We are working on it with the highest priority.' },
      steps: [
        { at: 5, link: 'https://meet.acme.example/war-room', title: 'War room', kind: 'war_room' },
        { at: 7, by: 'diego', note: 'The 403s come from the CDN edge, not from us: the origin sees no traffic at all. The WAF rules were changed shortly before the outage.', starred: true },
        { at: 11, update: 'identified', message: 'A configuration change at our CDN is blocking visitors. We are reverting it.' },
        { at: 12, task: 'Revert the WAF user-agent rule', assignee: 'diego', done: 24 },
        { at: 25, task: 'Purge the CDN cache for every storefront page', assignee: 'diego', done: 36 },
        { at: 30, by: 'sofia', note: 'Support has had about 400 contacts. There is a banner in the help center and a post on social media.' },
      ],
      rootCause:
        'A WAF rule added to block a scraper matched the user agent of every current browser. The CDN also cached the 403 responses, so pages stayed blocked until the cache was purged.',
      stableAfter: 45,
      resolveAfter: 75,
      followUps: [
        { title: 'Roll out CDN rule changes to one region first', assignee: 'diego', dueDays: 21, doneDays: 19 },
        { title: 'Run storefront synthetics from three regions', assignee: 'liam', dueDays: 14 },
      ],
      postmortem: {
        afterDays: 2,
        status: 'published',
        well: ['The storefront monitor alerted before the first customer report.', 'Roles were handed out straight away, so support and engineering were not working over each other.'],
        wrong: ['The WAF rule went live everywhere at once.', 'Cached 403 responses kept pages blocked after the rule was reverted.'],
        lucky: ['The person who made the change was online and could explain it within minutes.'],
      },
    },
    {
      t0: ago(73, '10:05'),
      title: 'Admin dashboard charts not loading',
      severity: 'SEV-5',
      services: [],
      declareAfter: 20,
      declaredBy: 'hannah',
      summary: 'Charts on the internal admin dashboard showed "Failed to load data". Internal only, no customer impact.',
      steps: [
        { at: 22, note: 'The analytics API answers 401 to the dashboard’s service token.' },
        { at: 24, task: 'Rotate the analytics service token', done: 40 },
      ],
      resolveAfter: 45,
      rootCause: 'The dashboard’s service token was issued with a one-year lifetime and expired. Nothing tracked when it would expire.',
      followUps: [{ title: 'Inventory service tokens and alert 30 days before they expire', assignee: 'hannah', dueDays: 30, doneDays: 26 }],
    },
    {
      t0: ago(70, '08:30'),
      title: 'Password reset links expiring immediately',
      severity: 'SEV-3',
      services: ['identity'],
      declareAfter: 25,
      declaredBy: 'sofia',
      commander: 'diego',
      summary: 'Customers reported that password reset links said "expired" as soon as they opened them.',
      impact: { scope: 'About 1,900 password reset requests failed, so those customers could not reset their password.', startBefore: 110 },
      steps: [
        { at: 27, by: 'sofia', note: 'Support has 35 tickets about expired reset links today. Every one was opened within minutes of the email arriving.' },
        { at: 35, note: 'Found it: the token service now stores the link lifetime in seconds, but the reset handler compares it with milliseconds. Every link expires after 3.6 seconds.' },
        { at: 40, task: 'Ship the reset link lifetime fix', assignee: 'diego', done: 95 },
        { at: 100, by: 'sofia', note: 'Sent a fresh reset link to every customer who opened a ticket.' },
      ],
      rootCause: 'A token service change stored the reset link lifetime in seconds while the reset handler expected milliseconds. Unit tests mocked the clock on both sides, so the mismatch never showed up.',
      stableAfter: 105,
      resolveAfter: 130,
      followUps: [{ title: 'Add an end-to-end test that completes a password reset', assignee: 'diego', dueDays: 14, doneDays: 9 }],
    },
  ];
}

function historicB(): Spec[] {
  return [
    {
      t0: ago(66, '19:45'),
      title: 'Amex card payments declined',
      severity: 'SEV-2',
      services: ['payments'],
      tags: ['cause:third-party'],
      alert: { service: 'payments', summary: 'Amex authorization success rate 0% (expected > 95%)', severity: 'critical' },
      ackAfter: 3,
      declareAfter: 9,
      declaredBy: 'priya',
      roles: { communications_lead: 'sofia', operations_lead: 'omar' },
      summary: 'Every American Express authorization failed. Visa and Mastercard payments were not affected.',
      impact: { scope: 'About 6% of orders, every one paid with American Express, could not be completed.' },
      statusPage: {
        impact: 'major',
        components: ['payments'],
        publicTitle: 'American Express payments failing',
        message: 'Payments with American Express cards are failing. Other cards and PayPal work normally. We are investigating.',
      },
      steps: [
        { at: 11, note: 'Only Amex fails, and it fails during the TLS handshake with the processor’s Amex endpoint. The other card networks use a different endpoint.', starred: true },
        { at: 18, by: 'omar', note: 'Certificate pin mismatch: the processor rotated the certificate on its Amex endpoint tonight and our client pins the old one.' },
        { at: 20, update: 'identified', message: 'We have found the cause and are deploying a fix.' },
        { at: 22, task: 'Pin the new certificate for the Amex endpoint', assignee: 'omar', done: 55 },
      ],
      rootCause:
        'Our payments client pinned the leaf certificate of the processor’s American Express endpoint. The processor rotated it as announced two weeks earlier, but the notice went to a mailbox nobody reads.',
      stableAfter: 62,
      resolveAfter: 105,
      followUps: [
        { title: 'Stop pinning leaf certificates in the payments client', assignee: 'omar', dueDays: 14, doneDays: 11 },
        { title: 'Route processor notices to the payments team channel', assignee: 'priya', dueDays: 7, doneDays: 2 },
      ],
      postmortem: {
        afterDays: 4,
        status: 'published',
        well: ['The authorization alert is split by card network, so we knew it was Amex only from the first minute.'],
        wrong: ['The processor announced the rotation two weeks ahead, but the notice went to an unmonitored mailbox.', 'Pinning a leaf certificate turns every routine rotation into an outage.'],
        lucky: ['Most Amex customers retried with another card.'],
      },
    },
    {
      t0: ago(61, '03:15'),
      title: 'Spike of 404s on product pages',
      severity: 'unknown',
      services: ['storefront'],
      alert: { service: 'storefront', summary: 'Storefront 404 rate 18% (threshold 5%)', severity: 'warning' },
      ackAfter: 4,
      declareAfter: 8,
      summary: 'The storefront 404 rate jumped in the middle of the night.',
      steps: [
        { at: 12, note: 'All of the 404s come from one crawler requesting product pages we retired last year. Customers are not affected.' },
        { at: 18, patch: { tags: ['false-positive'] } },
      ],
      clearAfter: 20,
      resolveAfter: 25,
      rootCause: 'A search engine crawler worked through an old sitemap that still listed retired products. The 404s were correct.',
    },
    {
      t0: ago(57, '11:00'),
      title: 'Read replica lag above 5 minutes',
      severity: 'SEV-4',
      services: ['database'],
      alert: { service: 'database', summary: 'Replica db-2 replication lag 312s (threshold 60s)', severity: 'warning' },
      declareAfter: 6,
      ackAfter: 12,
      declaredBy: 'hannah',
      summary: 'Replica db-2 fell more than five minutes behind the primary, so reports read from it showed stale numbers.',
      steps: [
        { at: 8, note: 'A finance export is holding a long transaction open on db-2 and replay is waiting for it.' },
        { at: 10, task: 'Cancel the finance export and run it again tonight', done: 20 },
      ],
      stableAfter: 25,
      resolveAfter: 40,
    },
    {
      t0: ago(52, '15:30'),
      title: 'Android 14 users can’t sign in',
      severity: 'SEV-3',
      services: ['identity'],
      tags: ['platform:android'],
      declareAfter: 30,
      declaredBy: 'sofia',
      commander: 'diego',
      roles: { customer_liaison: 'sofia' },
      summary: 'Customers on Android 14 were sent straight back to the sign-in page after signing in.',
      impact: { scope: 'Customers using Chrome on Android 14 could not stay signed in.', startBefore: 180 },
      steps: [
        { at: 33, by: 'sofia', note: 'Support has 60 tickets since the latest Chrome update rolled out, all of them from Android 14.' },
        { at: 45, note: 'Reproduced on a test phone: the session cookie is set but never sent back.' },
        { at: 70, note: 'One sign-in path marks the session cookie Partitioned without Secure, and the new Chrome rejects such cookies.', starred: true },
        { at: 75, task: 'Mark every session cookie Secure', done: 140 },
        { at: 90, by: 'sofia', task: 'Email affected customers with a workaround', assignee: 'sofia', done: 210 },
      ],
      rootCause: 'A sign-in path set the session cookie with the Partitioned attribute but without Secure. The latest Chrome on Android rejects such cookies, so the session was lost right after signing in.',
      stableAfter: 150,
      resolveAfter: 220,
      followUps: [{ title: 'Add Android 14 Chrome to the sign-in test matrix', assignee: 'diego', dueDays: 14, doneDays: 12 }],
      postmortem: {
        afterDays: 3,
        status: 'in_review',
        well: ['Support spotted the pattern quickly and collected device details for us.'],
        wrong: ['No Android 14 device was in the sign-in test matrix.', 'Customer reports piled up for three hours before anyone declared an incident.'],
        lucky: ['Customers could still sign in from the app and from desktop browsers.'],
      },
    },
    {
      t0: ago(48, '12:10'),
      title: 'Order history timing out',
      severity: 'SEV-2',
      services: ['checkout', 'database'],
      tags: ['cause:migration'],
      alert: { service: 'checkout', summary: 'GET /api/orders p95 latency 9.8s (threshold 2s)', severity: 'critical' },
      ackAfter: 3,
      declareAfter: 8,
      declaredBy: 'liam',
      roles: { operations_lead: 'hannah', communications_lead: 'sofia' },
      summary: 'The order history page and the orders API timed out for most customers.',
      impact: { scope: 'Most customers could not see their order history for about 50 minutes. Placing orders still worked.' },
      steps: [
        { at: 10, note: 'p95 of GET /api/orders went from 180ms to almost 10s right after the lunchtime deploy.' },
        { at: 12, page: { policies: ['database'] }, message: 'Order queries are timing out after the deploy. Please join the incident.', ack: 3 },
        { at: 20, by: 'hannah', note: 'Migration 0142 failed half way: it dropped the index on orders(customer_id) but never created the new one, so every order history query scans the whole table.', starred: true },
        { at: 22, task: 'Recreate the orders(customer_id) index concurrently', assignee: 'hannah', done: 52 },
      ],
      rootCause: 'Migration 0142 replaced the orders(customer_id) index in two steps. The second step failed on a lock timeout, the deploy carried on anyway, and order history queries fell back to full table scans.',
      stableAfter: 58,
      resolveAfter: 85,
      followUps: [
        { title: 'Fail deploys when a migration fails', assignee: 'hannah', dueDays: 3, doneDays: 1 },
        { title: 'Set statement timeouts for API database roles', assignee: 'omar', dueDays: 14 },
      ],
      postmortem: {
        afterDays: 3,
        status: 'published',
        well: ['The latency alert fired within minutes and pointed straight at the orders API.', 'Paging the database team early got the right person on the problem.'],
        wrong: ['The deploy carried on after the migration failed half way.', 'API queries have no statement timeout, so slow queries piled up and held on to connections.'],
        lucky: ['Placing orders uses a different index and kept working.'],
      },
    },
    {
      t0: ago(44, '22:00'),
      title: 'Search suggestions showing stale products',
      severity: 'SEV-4',
      services: ['search'],
      declareAfter: 15,
      declaredBy: 'kenji',
      summary: 'Search suggestions still listed products that sold out or were removed days ago.',
      impact: { scope: 'Search suggestions showed sold-out and removed products to every customer.' },
      steps: [
        { at: 18, note: 'The nightly suggestions snapshot has failed for four days: its storage bucket is over quota.' },
        { at: 25, task: 'Clean up old snapshots and rebuild the suggestions index', done: 180 },
      ],
      stableAfter: 200,
      resolveAfter: 1620,
      rootCause: 'Old suggestion snapshots were never deleted. Once the bucket reached its quota the nightly job failed quietly and suggestions kept being served from the last good snapshot.',
      followUps: [{ title: 'Alert when the suggestions snapshot is more than 6 hours old', assignee: 'kenji', dueDays: 7, doneDays: 5 }],
    },
    {
      t0: ago(40, '07:50'),
      title: 'Partner webhooks delayed by up to 2 hours',
      severity: 'SEV-3',
      services: ['notifications'],
      alert: { service: 'notifications', summary: 'Partner webhook queue depth 48,210 (threshold 5,000)', severity: 'error' },
      declareAfter: 10,
      ackAfter: 14,
      declaredBy: 'diego',
      summary: 'Order and shipping webhooks to partners were delivered up to two hours late.',
      impact: { scope: '14 partners received order and shipping webhooks up to 2 hours late.' },
      steps: [
        { at: 12, note: 'One partner’s endpoint takes 30 seconds to time out and every delivery worker is stuck waiting on it, so everyone else queues behind them.', starred: true },
        { at: 20, task: 'Pause deliveries to the slow partner endpoint', done: 95 },
      ],
      stableAfter: 110,
      resolveAfter: 180,
      rootCause: 'All partners shared one pool of delivery workers. A single slow endpoint held every worker until its requests timed out.',
      followUps: [{ title: 'Give each partner its own delivery worker pool', assignee: 'diego', dueDays: 30, doneDays: 24 }],
    },
  ];
}

function historicC(): Spec[] {
  return [
    {
      t0: ago(36, '18:02'),
      title: 'Checkout unavailable during the flash sale',
      severity: 'SEV-1',
      services: ['checkout', 'payments'],
      tags: ['cause:capacity'],
      monitor: { key: 'checkout', message: 'Timeout after 10000ms', recoverAfter: 38 },
      ackAfter: 1,
      declareAfter: 3,
      declaredBy: 'maya',
      roles: { communications_lead: 'liam', operations_lead: 'priya', scribe: 'kenji', customer_liaison: 'sofia' },
      summary: 'Checkout stopped responding a few minutes into the spring flash sale. Carts could be filled but no order could be placed.',
      impact: { scope: 'No customer could complete an order for 38 minutes at the start of the flash sale.' },
      statusPage: { impact: 'critical', components: ['checkout', 'payments'], message: 'Customers cannot place orders right now. We are working on it with the highest priority.' },
      steps: [
        { at: 4, link: 'https://meet.acme.example/war-room', title: 'War room', kind: 'war_room' },
        { at: 6, by: 'priya', note: 'Every checkout pod is waiting for a database connection. Each request holds its connection while it waits for the payment processor, and at sale traffic the pool runs dry.', starred: true },
        { at: 7, page: { policies: ['database'] }, message: 'Checkout is out of database connections during the flash sale. Please join the war room.', ack: 2 },
        { at: 9, update: 'identified', message: 'Checkout is overloaded by sale traffic. We are adding capacity.' },
        { at: 10, task: 'Double the checkout database pool and scale checkout to 24 pods', assignee: 'priya', done: 30 },
        { at: 12, by: 'sofia', task: 'Extend the sale by two hours and tell customers', assignee: 'sofia', done: 60 },
        { at: 18, by: 'hannah', note: 'The primary is fine at 40% CPU, so we have room for the bigger pool.' },
        { at: 30, by: 'priya', note: 'New pods are live and orders are going through. Error rate is falling fast.', starred: true },
      ],
      rootCause:
        'Checkout held a database connection for the whole payment authorization, so connections were in use about five times longer than needed. Flash sale traffic was eight times normal and exhausted the pool within minutes.',
      stableAfter: 44,
      resolveAfter: 95,
      resolveMessage: 'Checkout has been stable since we added capacity. The sale has been extended by two hours.',
      followUps: [
        { title: 'Release the database connection before calling the payment processor', assignee: 'priya', dueDays: 14, doneDays: 10 },
        { title: 'Load-test checkout at 10x normal traffic before each sale', assignee: 'omar', dueDays: 21, doneDays: 15 },
        { title: 'Add a waiting room for flash sales', assignee: 'omar', dueDays: 30 },
      ],
      postmortem: {
        afterDays: 2,
        status: 'published',
        well: ['Everyone needed was in the war room within five minutes.', 'Extending the sale turned an angry evening into a good one for most customers.'],
        wrong: ['We never load-tested checkout at sale traffic.', 'Holding a database connection across a call to a third party is a known anti-pattern that slipped through review.'],
        lucky: ['The database itself had plenty of headroom for the bigger pool.'],
      },
    },
    {
      t0: ago(31, '10:20'),
      title: 'Typos in the order confirmation email template',
      severity: 'SEV-5',
      services: ['notifications'],
      declareAfter: 10,
      declaredBy: 'sofia',
      summary: 'The new order confirmation template went out with two typos in the subject line.',
      steps: [{ at: 12, task: 'Fix the template and send a test order', done: 40 }],
      resolveAfter: 50,
    },
    {
      t0: ago(29, '23:10'),
      title: 'Leaked API token rotated',
      severity: 'SEV-3',
      services: ['identity'],
      tags: ['security', 'cause:credential-leak'],
      private: true,
      declareAfter: 5,
      declaredBy: 'liam',
      roles: { operations_lead: 'diego' },
      summary: 'An admin API token was found in a public gist. It has been revoked and we are checking whether it was used.',
      steps: [
        { at: 6, note: 'The token was in a public gist for about two hours. The gist has been taken down.', starred: true },
        { at: 8, task: 'Revoke the token and issue a new one', assignee: 'diego', done: 25 },
        { at: 30, by: 'diego', note: 'Audit logs show no use of the token from outside our network.' },
      ],
      stableAfter: 40,
      resolveAfter: 140,
      followUps: [{ title: 'Restrict admin tokens to our egress IP ranges', assignee: 'diego', dueDays: 14, doneDays: 13 }],
    },
    {
      t0: ago(27, '09:05'),
      title: 'Rate limiter blocking office IP ranges',
      severity: 'SEV-3',
      services: ['storefront', 'identity'],
      declareAfter: 10,
      declaredBy: 'kenji',
      summary: 'Staff in the office got "Too many requests" from the storefront and sign-in.',
      steps: [
        { at: 12, note: 'The whole office shares two egress IPs, and the new rate limits count requests per IP.' },
        { at: 14, task: 'Allowlist the office egress IPs in the rate limiter', done: 45 },
      ],
      stableAfter: 50,
      resolveAfter: 75,
    },
    {
      t0: ago(23, '14:40'),
      title: 'Customers charged twice for some orders',
      severity: 'SEV-2',
      services: ['payments', 'checkout'],
      tags: ['cause:bug'],
      alert: { service: 'payments', summary: 'Duplicate captures detected: 37 in 10 minutes', severity: 'critical' },
      declareAfter: 6,
      ackAfter: 9,
      declaredBy: 'priya',
      roles: { communications_lead: 'sofia', operations_lead: 'omar' },
      summary: 'Some card payments were captured twice. Affected customers were refunded automatically.',
      impact: { scope: '212 customers were charged twice for one order.', startBefore: 25 },
      statusPage: {
        impact: 'minor',
        components: ['payments'],
        publicTitle: 'Some customers charged twice',
        message: 'A small number of customers were charged twice for one order. We are fixing the cause and every duplicate charge will be refunded.',
      },
      steps: [
        { at: 8, note: 'The capture retry sends a new idempotency key on every attempt, so a timeout followed by a retry captures twice.', starred: true },
        { at: 10, task: 'Turn off capture retries', assignee: 'omar', done: 30 },
        { at: 15, by: 'sofia', task: 'Refund every duplicate capture', assignee: 'sofia', done: 110 },
        { at: 35, by: 'omar', note: 'Retries are off. No duplicate captures since then.' },
      ],
      rootCause: 'A refactor of the payments client generated a new idempotency key for each capture retry instead of reusing the first one, so a slow processor response followed by a retry captured the payment twice.',
      stableAfter: 40,
      resolveAfter: 120,
      followUps: [
        { title: 'Reuse idempotency keys across capture retries', assignee: 'omar', dueDays: 7, doneDays: 5 },
        { title: 'Reconcile captures against orders daily', assignee: 'priya', dueDays: 21 },
      ],
      postmortem: {
        afterDays: 4,
        status: 'in_review',
        well: ['The duplicate capture alert fired within ten minutes of the first double charge.', 'Every affected customer was refunded the same day.'],
        wrong: ['The refactor that broke idempotency had no test with a retried capture.'],
        lucky: ['The processor was only slow for half an hour, which limited the number of retries.'],
      },
    },
    {
      t0: ago(19, '06:30'),
      title: 'Product images failing to resize',
      severity: 'SEV-4',
      services: ['storefront'],
      alert: { service: 'storefront', summary: 'Image resize worker error rate 24% (threshold 5%)', severity: 'warning' },
      ackAfter: 5,
      declareAfter: 12,
      declaredBy: 'diego',
      summary: 'New product images showed as broken thumbnails.',
      impact: { scope: 'About 120 product pages showed broken images.' },
      steps: [
        { at: 14, note: 'The failing uploads are all HEIC photos from the new supplier, which the resize worker does not support.' },
        { at: 16, task: 'Convert the supplier’s HEIC images to JPEG and reprocess them', done: 32 },
      ],
      stableAfter: 35,
      resolveAfter: 60,
    },
    {
      t0: ago(15, '04:12'),
      title: 'Primary database failover',
      severity: 'SEV-3',
      services: ['database', 'checkout'],
      tags: ['cause:hardware'],
      monitor: { key: 'database', message: 'connect ETIMEDOUT', recoverAfter: 6 },
      ackAfter: 2,
      declareAfter: 4,
      declaredBy: 'hannah',
      summary: 'The primary database host failed and the cluster promoted a replica.',
      impact: { scope: 'Checkout and sign-in returned errors for 6 minutes during the failover.' },
      steps: [
        { at: 5, note: 'db-1 stopped answering after a disk controller fault. db-2 has been promoted to primary.', starred: true },
        { at: 9, note: 'Applications reconnected once the DNS record of the primary expired. Everything is talking to db-2 now.' },
      ],
      stableAfter: 12,
      resolveAfter: 50,
      rootCause: 'A disk controller failure took db-1 offline. Failover worked, but clients kept using the old address until its 5-minute DNS TTL expired.',
      followUps: [
        { title: 'Replace db-1 and add it back as a replica', assignee: 'hannah', dueDays: 3, doneDays: 2 },
        { title: 'Lower the DNS TTL of the primary record to 30 seconds', assignee: 'liam', dueDays: 21 },
      ],
      postmortem: {
        afterDays: 2,
        status: 'draft',
        well: ['Automatic failover promoted db-2 without anyone touching it.'],
        wrong: ['A 5-minute DNS TTL kept clients on the dead primary for most of the outage.'],
        lucky: ['It happened in the quietest hour of the night.'],
      },
    },
  ];
}

function historicD(): Spec[] {
  return [
    {
      t0: ago(12, '13:25'),
      title: 'Search ignoring category filters',
      severity: 'SEV-4',
      services: ['search'],
      declareAfter: 18,
      declaredBy: 'kenji',
      summary: 'Filtering search results by category had no effect: every category showed the same results.',
      impact: { scope: 'Category filters on search results did nothing for every customer.', startBefore: 60 },
      steps: [
        { at: 20, note: 'Since the query builder refactor the category filter goes into the scoring clause instead of the filter clause.' },
        { at: 22, task: 'Move the category back into the filter clause', done: 80 },
      ],
      resolveAfter: 90,
    },
    {
      t0: ago(9, '08:05'),
      title: 'EU customers unable to sign in',
      severity: 'SEV-2',
      services: ['identity', 'storefront'],
      tags: ['region:eu-west'],
      alert: { service: 'identity', summary: 'Sign-in success rate in eu-west 41% (expected > 97%)', severity: 'critical' },
      declareAfter: 5,
      ackAfter: 8,
      declaredBy: 'liam',
      roles: { operations_lead: 'diego', communications_lead: 'sofia' },
      summary: 'Most sign-in attempts from Europe failed with a certificate error.',
      impact: { scope: 'About 60% of sign-in attempts from Europe failed for 72 minutes.' },
      statusPage: { impact: 'major', components: ['signin'], publicTitle: 'Sign-in failing for customers in Europe', message: 'Many customers in Europe cannot sign in. We are investigating.' },
      steps: [
        { at: 7, note: 'Only eu-west is affected. Other regions sign in normally.' },
        { at: 12, by: 'diego', note: 'The eu-west load balancer serves a certificate that expired this morning. It was renewed everywhere else but this load balancer was set up by hand and missed the rotation.', starred: true },
        { at: 14, update: 'identified', message: 'An expired certificate in our European region is causing sign-in failures. We are replacing it.' },
        { at: 15, task: 'Install the renewed certificate on the eu-west load balancer', assignee: 'diego', done: 65 },
      ],
      stableAfter: 72,
      resolveAfter: 110,
      rootCause: 'The eu-west load balancer was created by hand during a migration and was not part of the automated certificate rotation, so its certificate expired.',
      followUps: [
        { title: 'Monitor certificate expiry on every load balancer', assignee: 'diego', dueDays: 14 },
        { title: 'Move the eu-west load balancer into Terraform', assignee: 'liam', dueDays: 10, doneDays: 6 },
      ],
      postmortem: {
        afterDays: 3,
        status: 'draft',
        well: ['The regional sign-in alert pointed straight at eu-west.'],
        wrong: ['A hand-built load balancer was invisible to certificate automation.', 'Nothing warned us that the certificate was about to expire.'],
        lucky: ['It happened on a Monday morning with the whole team online.'],
      },
    },
    {
      t0: ago(6, '17:45'),
      title: 'RSS feed returning stale prices',
      severity: 'SEV-5',
      services: ['storefront'],
      declareAfter: 30,
      declaredBy: 'hannah',
      commander: 'omar',
      summary: 'The product RSS feed used by price comparison sites showed yesterday’s prices.',
      steps: [{ at: 32, task: 'Invalidate the feed cache after each price import', assignee: 'omar', done: 60 }],
      resolveAfter: 70,
    },
    {
      t0: ago(4, '11:30'),
      title: 'Promo codes applied twice to order totals',
      severity: 'SEV-3',
      services: ['checkout'],
      tags: ['cause:bug'],
      declareAfter: 20,
      declaredBy: 'priya',
      summary: 'Orders using a promo code got the discount twice when the cart was edited after the code was applied.',
      impact: { scope: 'About 640 orders were undercharged by a second discount.', startBefore: 90 },
      steps: [
        { at: 22, note: 'Editing the cart re-applies every promotion without removing the ones already applied.' },
        { at: 24, task: 'Turn off promo codes in checkout', assignee: 'priya', done: 30 },
        { at: 26, task: 'Fix promotion recalculation when the cart changes', assignee: 'omar', done: 65 },
      ],
      stableAfter: 70,
      resolveAfter: 140,
      followUps: [{ title: 'Add property-based tests for promotion totals', assignee: 'omar', dueDays: 7 }],
    },
    {
      t0: ago(2, '02:20'),
      title: 'Product images slow in APAC',
      severity: 'SEV-4',
      services: ['storefront'],
      tags: ['cause:third-party'],
      alert: { service: 'storefront', summary: 'Image p95 load time in ap-northeast 4.2s (threshold 1.5s)', severity: 'warning' },
      declareAfter: 6,
      ackAfter: 11,
      declaredBy: 'kenji',
      summary: 'Product images loaded slowly for customers in Asia-Pacific.',
      impact: { scope: 'Product pages loaded 2 to 4 seconds slower for customers in Asia-Pacific.' },
      steps: [
        { at: 8, note: 'Our CDN reports degraded performance at its Tokyo and Osaka edges. Nothing to change on our side yet.' },
        { at: 10, link: 'https://status.cdn.example', title: 'CDN status', kind: 'other' },
      ],
      stableAfter: 60,
      resolveAfter: 95,
    },
    {
      t0: ago(1, '05:10'),
      title: 'Billing jobs backlog',
      severity: 'SEV-3',
      services: ['payments'],
      alert: { service: 'payments', summary: 'Invoice job queue depth 12,400 (threshold 2,000)', severity: 'error' },
      ackAfter: 4,
      declareAfter: 15,
      declaredBy: 'omar',
      summary: 'Month-end invoice jobs piled up and invoices went out late.',
      steps: [
        { at: 17, note: 'Month-end volume is three times a normal day and we still run a fixed four invoice workers.' },
        { at: 19, task: 'Scale invoice workers to 12', done: 30 },
      ],
      stableAfter: 90,
      resolveAfter: 140,
      followUps: [{ title: 'Autoscale invoice workers on queue depth', assignee: 'omar', dueDays: 10 }],
    },
  ];
}

// ------------------------------------------------------------------ happening now

function liveSpecs(): Spec[] {
  return [
    {
      t0: SEARCH_LAG_T0,
      title: 'Product search index falling behind',
      severity: 'SEV-3',
      services: ['search'],
      alert: { service: 'search', summary: 'Indexer lag 47 minutes on products-v3', severity: 'error' },
      ackAfter: 4,
      declareAfter: 9,
      declaredBy: 'kenji',
      summary: 'New and updated products take close to an hour to show up in search.',
      impact: { scope: 'New products and price changes appear in search up to an hour late.', startBefore: 40 },
      steps: [
        { at: 12, note: 'The indexer is spending most of its time on variant updates from the overnight catalog import.', starred: true },
        {
          at: 15,
          link: `/logs?q=service%3Aindexer%20status%3Aerror&from=${SEARCH_LAG_T0 - 45 * MINUTE}&to=${SEARCH_LAG_T0 + 15 * MINUTE}`,
          title: 'Indexer errors',
          kind: 'log',
        },
        { at: 18, task: 'Reindex products-v3 from the latest snapshot', done: 70 },
        { at: 20, task: 'Check the catalog import for duplicate variants', assignee: 'hannah' },
        { at: 25, update: 'identified', message: 'A large catalog import is slowing down indexing. We are reindexing from a snapshot.' },
        { at: 40, by: 'liam', note: 'The catalog import has finished and the lag has stopped growing.' },
        { at: 100, task: 'Alert on indexer consumer lag above 10 minutes', assignee: 'kenji', followUp: true, dueDays: 6 },
      ],
      clearAfter: 90,
      stableAfter: 95,
    },
    {
      t0: STUFFING_T0,
      title: 'Credential stuffing against sign-in',
      severity: 'SEV-4',
      services: ['identity'],
      tags: ['security', 'cause:abuse'],
      private: true,
      declareAfter: 6,
      declaredBy: 'liam',
      roles: { operations_lead: 'diego' },
      summary: 'A botnet is trying leaked email and password pairs against sign-in.',
      steps: [
        { at: 8, note: 'About 1,800 failed sign-ins a minute from roughly 3,000 IP addresses, all with credentials from an old third-party breach.', starred: true },
        { at: 10, link: '/logs?q=service%3Aidentity%20event%3Alogin_failed', title: 'Failed sign-ins', kind: 'log' },
        { at: 14, task: 'Require a CAPTCHA after two failed sign-ins', assignee: 'diego' },
        { at: 16, task: 'Force a password reset for accounts that were accessed', assignee: 'liam' },
        { at: 22, by: 'diego', note: 'The CAPTCHA rule is live for sign-ins from the worst ASNs. Failed attempts are down by half.' },
        { at: 30, note: '23 accounts were signed in to successfully. Their sessions have been revoked and the owners will get a reset email.' },
      ],
    },
    {
      t0: PAYMENTS_T0,
      title: 'Card payments failing at checkout',
      severity: 'SEV-2',
      services: ['payments', 'checkout'],
      tags: ['cause:third-party', 'team:payments'],
      monitor: { key: 'payments', message: 'Unexpected status 503 (expected 200-299)' },
      ackAfter: 4,
      declareAfter: 7,
      declaredBy: 'oncall',
      summary: 'Card authorizations through Paycore, our primary card processor, are timing out. Stripeline is our backup processor.',
      impact: { scope: 'About 40% of card payments fail. PayPal and gift cards work.', startBefore: 1 },
      statusPage: {
        impact: 'major',
        components: ['payments', 'checkout'],
        publicTitle: 'Card payments failing',
        message: 'Some card payments are failing at checkout. PayPal and gift cards are not affected. We are investigating.',
      },
      autoAckPages: false,
      steps: [
        { at: 1, alert: { service: 'payments', summary: 'Card authorization error rate 38% (threshold 5%)', severity: 'critical' }, ack: 3 },
        { at: 9, alert: { service: 'checkout', summary: 'Checkout conversion dropped 31% below forecast', severity: 'error' }, ack: 2, linkAt: 11 },
        { at: 10, ackPages: 'platform' },
        { at: 12, note: 'Paycore authorizations time out after 10 seconds. Their status page says nothing yet.', starred: true },
        { at: 13, by: 'maya', commander: 'maya' },
        { at: 14, role: 'communications_lead', user: 'sofia' },
        { at: 14, role: 'operations_lead', user: 'diego' },
        { at: 15, update: 'identified', message: 'Our card processor is timing out. We are moving card payments to our backup processor.' },
        { at: 16, severity: 'SEV-1' },
        {
          at: 17,
          by: 'diego',
          link: '/metrics?q=sum%3Apayments.authorizations%7Bstatus%3Aerror%7D%20by%20%7Bprocessor%7D',
          title: 'Authorization errors by processor',
          kind: 'metric',
          starred: true,
        },
        { at: 17, by: 'diego', link: 'https://runbooks.acme.example/payments/processor-failover', title: 'Processor failover runbook', kind: 'runbook' },
        { at: 18, role: 'scribe', user: 'kenji' },
        { at: 19, page: { users: ['hannah'] }, message: 'Can you check whether the Paycore timeouts line up with our connection pool limits?' },
        { at: 20, task: 'Fail over card authorization to Stripeline', assignee: 'diego', done: 31 },
        { at: 21, task: 'Post status page updates every 30 minutes', assignee: 'sofia' },
        { at: 22, task: 'Open a priority ticket with Paycore', assignee: 'priya' },
        { at: 23, task: 'Export the list of failed orders for follow-up emails', assignee: 'omar' },
        { at: 27, by: 'sofia', note: 'Support has about 140 contacts about failed payments. Macro sent: retry with PayPal or try again later.' },
        { at: 31, by: 'diego', note: 'Stripeline is taking 25% of card traffic with a 0.4% error rate. Ramping up in steps.', starred: true },
        { at: 33, by: 'sofia', update: 'identified', message: 'We are moving card payments to our backup processor and more payments are succeeding. PayPal and gift cards work normally.' },
        { at: 37, note: 'Ramping Stripeline to 50%. Holding there for ten minutes before going further.' },
        { at: 40, by: 'kenji', note: 'Paycore has confirmed a partial outage in their EU region.' },
      ],
    },
  ];
}

// ------------------------------------------------------------------ telemetry

// Real metrics and logs behind the open incidents, so the links pinned on them show the problem:
// card authorization errors by processor (INC-29), the search indexer's lag (INC-27) and failed
// sign-ins (INC-28). No spans are stored; the query seam answers spans queries with synthetic APM
// numbers that have the payments outage in them.

/** Stable pseudo-random value in [0, 1) for a series and a second, so charts are noisy but repeatable. */
function noise(key: string, t: number): number {
  let h = 2166136261;
  for (const c of `${key}@${Math.floor(t / 1000)}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) / 4294967296;
}

/** Daily traffic shape: busiest at 15:00 UTC, quietest at 03:00. */
const traffic = (t: number) => 1 + 0.35 * Math.sin(((t % DAY) / DAY - 0.375) * 2 * Math.PI);

/** Share of card payments sent to Stripeline, the backup processor, as the INC-29 failover ramps up. */
function stripelineShare(t: number): number {
  const m = (t - PAYMENTS_T0) / MINUTE;
  return m < 29 ? 0 : m < 31 ? 0.1 : m < 37 ? 0.25 : 0.5;
}

/** Paycore has been timing out on about 40% of authorizations since a minute before INC-29 began. */
const paycoreErrorRate = (t: number) =>
  t >= PAYMENTS_T0 - MINUTE ? 0.37 + 0.06 * noise('paycore.errors', t) : 0.002 + 0.004 * noise('paycore.errors', t);

/** Search indexer lag in minutes: 47 when INC-27 began, levelling off near 58, then down once the reindex landed. */
function indexerLag(t: number): number {
  const m = (t - SEARCH_LAG_T0) / MINUTE;
  const wobble = noise('indexer.lag', t);
  if (m < -40 || m >= 90) return 0.4 + 0.6 * wobble;
  if (m < 0) return 0.5 + ((m + 40) / 40) * 46.5 + wobble;
  if (m < 40) return 47 + (m / 40) * 11 + wobble;
  return Math.max(1, 58 - ((m - 40) / 50) * 57) + wobble;
}

/** Failed sign-ins a minute: a trickle, then the botnet (INC-28), halved once the CAPTCHA rule went live. */
function failedSignIns(t: number): number {
  const m = (t - STUFFING_T0) / MINUTE;
  const wobble = noise('identity.failed', t);
  return m < 0 ? 4 + 6 * wobble : m < 22 ? 1700 + 250 * wobble : 820 + 160 * wobble;
}

/** Telemetry is written in ten-second steps, the metric store's raw resolution, so charts are smooth at any zoom. */
const TELEMETRY_STEP = 10_000;
/** Telemetry has been written up to here; the server keeps writing it as time passes. */
let telemetryWritten = Math.floor(NOW / TELEMETRY_STEP) * TELEMETRY_STEP;

/** A count for one step from a per-minute rate, rounded up or down (repeatably) so small rates still add up. */
const perStep = (key: string, t: number, perMinute: number) => Math.floor((perMinute * TELEMETRY_STEP) / MINUTE + noise(key, t));

/** Metric samples for [from, to): card authorizations, the search indexer's lag and sign-ins. */
function telemetryMetrics(from: number, to: number): MetricSampleInput[] {
  const samples: MetricSampleInput[] = [];
  const env = 'prod';
  const share = TELEMETRY_STEP / MINUTE;
  for (let t = from; t < to; t += TELEMETRY_STEP) {
    const cards = 620 * share * traffic(t) * (0.9 + 0.2 * noise('payments.cards', t));
    const backup = cards * stripelineShare(t);
    const primary = cards - backup;
    const primaryErrors = Math.round(primary * paycoreErrorRate(t));
    const backupErrors = Math.round(backup * (0.002 + 0.004 * noise('stripeline.errors', t)));
    const count = (name: string, value: number, tags: Record<string, string>) => samples.push({ name, kind: 'count', timestamp: t, value, tags: { env, ...tags } });
    const gauge = (name: string, value: number, unit: string, tags: Record<string, string>) =>
      samples.push({ name, kind: 'gauge', unit, timestamp: t, value, tags: { env, ...tags } });

    count('payments.authorizations', Math.round(primary) - primaryErrors, { service: 'payments', processor: 'paycore', status: 'ok' });
    count('payments.authorizations', primaryErrors, { service: 'payments', processor: 'paycore', status: 'error' });
    // Timed-out authorizations take the whole 10 second client timeout.
    const paycoreMs = (210 + 60 * noise('paycore.latency', t)) * (1 - paycoreErrorRate(t)) + 10_000 * paycoreErrorRate(t);
    gauge('payments.authorization.duration', Math.round(paycoreMs), 'millisecond', { service: 'payments', processor: 'paycore' });
    if (backup > 0) {
      count('payments.authorizations', Math.round(backup) - backupErrors, { service: 'payments', processor: 'stripeline', status: 'ok' });
      count('payments.authorizations', backupErrors, { service: 'payments', processor: 'stripeline', status: 'error' });
      gauge('payments.authorization.duration', Math.round(290 + 70 * noise('stripeline.latency', t)), 'millisecond', { service: 'payments', processor: 'stripeline' });
    }
    gauge('search.indexer.lag', Math.round(indexerLag(t) * 10) / 10, 'minute', { service: 'indexer', index: 'products-v3' });
    count('identity.signins', Math.round(150 * share * traffic(t) * (0.9 + 0.2 * noise('identity.ok', t))), { service: 'identity', outcome: 'success' });
    count('identity.signins', perStep('identity.failed.count', t, failedSignIns(t)), { service: 'identity', outcome: 'failure' });
  }
  return samples;
}

const INDEXER_ERRORS = [
  'Applying a variant batch to products-v3 timed out after 30000 ms; retrying (attempt 2 of 5)',
  'Bulk request to products-v3 rejected: write queue is full (1000 pending)',
  'Variant update for sku-{n} gave up after 5 attempts; it will be picked up by the next full sync',
];

/**
 * Logs for [from, to): search indexer errors, Paycore timeouts and failed sign-ins. Only a sample
 * of the timeouts and failed sign-ins is written, to keep the dev data small.
 */
function telemetryLogs(from: number, to: number): LogInput[] {
  const logs: LogInput[] = [];
  const log = (t: number, i: number, entry: Omit<LogInput, 'timestamp' | 'env' | 'source'>) =>
    logs.push({ timestamp: t + Math.floor(noise(`log.${entry.service}.${i}`, t) * TELEMETRY_STEP), env: 'prod', source: 'nodejs', ...entry });

  for (let t = from; t < to; t += TELEMETRY_STEP) {
    const lag = (t - SEARCH_LAG_T0) / MINUTE;
    const indexerErrors = perStep('log.indexer', t, lag >= -40 && lag < 40 ? 5.5 : lag >= 40 && lag < 90 ? 1 : 0);
    for (let i = 0; i < indexerErrors; i++) {
      const message = INDEXER_ERRORS[Math.floor(noise(`log.indexer.kind.${i}`, t) * INDEXER_ERRORS.length)]!;
      log(t, i, {
        status: 'error',
        service: 'indexer',
        host: 'search-indexer-1',
        message: message.replace('{n}', String(10_000 + Math.floor(noise(`sku.${i}`, t) * 89_999))),
        attributes: { index: 'products-v3', batch: { size: 1000 }, import: { id: 'catalog-nightly' } },
        tags: { team: 'search' },
      });
    }

    if (t >= PAYMENTS_T0 - MINUTE) {
      const timeouts = perStep('log.payments', t, (620 * traffic(t) * (1 - stripelineShare(t)) * paycoreErrorRate(t)) / 30);
      for (let i = 0; i < timeouts; i++) {
        const order = `ord_${Math.floor(noise(`order.${i}`, t) * 1e9).toString(36)}`;
        log(t, i, {
          status: 'error',
          service: 'payments',
          host: `payments-${1 + (i % 3)}`,
          message: `Card authorization for ${order} timed out after 10000 ms (processor paycore, region eu-west)`,
          attributes: { processor: 'paycore', duration: 10_000, order: { id: order }, http: { method: 'POST', status_code: 504, url: 'https://api.paycore.example/v2/authorizations' } },
          tags: { team: 'payments' },
        });
      }
    }

    if (t >= NOW - 2 * HOUR) {
      const failed = perStep('log.identity', t, failedSignIns(t) / 60);
      for (let i = 0; i < failed; i++) {
        const k = Math.floor(noise(`ip.${i}`, t) * 762);
        const ip = `${['192.0.2', '198.51.100', '203.0.113'][k % 3]}.${1 + (k % 254)}`;
        const email = `customer${Math.floor(noise(`user.${i}`, t) * 90_000) + 10_000}@example.net`;
        log(t, i, {
          status: 'warn',
          service: 'identity',
          host: `identity-${1 + (i % 2)}`,
          message: `Sign-in failed for ${email}: invalid password`,
          attributes: { usr: { email }, network: { client: { ip } }, evt: { name: 'login_failed', outcome: 'failure' } },
          tags: { team: 'identity', event: 'login_failed' },
        });
      }
    }
  }
  return logs;
}

const APM_BASE: Record<string, { rps: number; ms: number }> = {
  checkout: { rps: 14, ms: 180 },
  payments: { rps: 10, ms: 240 },
  search: { rps: 40, ms: 45 },
  identity: { rps: 6, ms: 90 },
};
const LATENCY_FACTOR: Partial<Record<MeasureAgg, number>> = { min: 0.2, p50: 0.8, avg: 1, p75: 1.2, p90: 1.8, p95: 2.4, p99: 4, max: 6 };

/** One service's requests a second, error ratio and mean latency (ms) at a moment. */
function apmAt(service: string, t: number) {
  const base = APM_BASE[service]!;
  const wobble = noise(`apm.${service}`, t);
  const rps = base.rps * traffic(t) * (0.9 + 0.2 * wobble);
  const outage = t >= PAYMENTS_T0 - MINUTE;
  if (outage && service === 'payments') {
    const failing = paycoreErrorRate(t) * (1 - stripelineShare(t));
    return { rps, errors: failing, ms: base.ms * (1 - failing) + 10_000 * failing };
  }
  if (outage && service === 'checkout') return { rps: rps * 0.7, errors: 0.08 + 0.03 * wobble, ms: base.ms * 2.5 };
  return { rps, errors: 0.002 + 0.004 * wobble, ms: base.ms * (0.85 + 0.3 * wobble) };
}

/** The query seam's spans source: APM numbers for the shop's services (by `service`), with the payments outage in them. */
async function syntheticSpans(q: TelemetryQuery, range: QueryRange): Promise<SourceResult> {
  const all = Object.keys(APM_BASE);
  const named = all.filter((s) => new RegExp(`(^|\\s)service:${s}(\\s|$)`).test(q.query));
  const services = named.length ? named : all;
  const byService = q.groupBy?.length === 1 && q.groupBy[0] === 'service';
  const warnings = q.groupBy?.length && !byService ? ['The dev data can only group spans by service, so these are not grouped.'] : [];
  const agg = q.measure?.agg ?? 'count';
  const unit = agg === 'error_rate' ? 'percent' : agg in LATENCY_FACTOR || agg === 'sum' ? 'millisecond' : undefined;
  const series = (byService ? services.map((s) => [s]) : [services]).slice(0, q.limit ?? 10).map((members) => {
    const group: Record<string, string> = byService ? { service: members[0]! } : {};
    const points: Array<[number, number | null]> = [];
    for (let t = range.from; t < range.to; t += range.step) {
      const stats = members.map((s) => apmAt(s, t));
      const rps = stats.reduce((n, x) => n + x.rps, 0);
      const requests = rps * (range.step / 1000);
      const meanMs = stats.reduce((n, x) => n + x.rps * x.ms, 0) / rps;
      const value =
        agg === 'count' ? Math.round(requests)
        : agg === 'error_rate' ? Math.round((stats.reduce((n, x) => n + x.rps * x.errors, 0) / rps) * 10_000) / 100
        : agg === 'cardinality' ? Math.round(requests * 0.3)
        : agg === 'sum' ? Math.round(requests * meanMs)
        : Math.round(meanMs * (LATENCY_FACTOR[agg] ?? 1));
      points.push([t, value]);
    }
    return { group, label: groupLabel(group) || agg, points, ...(unit ? { unit } : {}) };
  });
  return { series, warnings };
}

/** Writes the metrics and logs for [from, to), both multiples of TELEMETRY_STEP. */
async function writeTelemetry(from: number, to: number): Promise<{ samples: number; logs: number }> {
  const samples = telemetryMetrics(from, to);
  const written = await ingestMetrics(ctx, samples, { maxPastMs: 9 * HOUR });
  const records = telemetryLogs(from, to);
  let logged = 0;
  for (let i = 0; i < records.length; i += 5000) logged += (await writeLogs(ctx, records.slice(i, i + 5000))).accepted;
  if (written.accepted !== samples.length || logged !== records.length) {
    const reason = written.errors?.[0] ? ` (${written.errors[0]})` : '';
    throw new Error(`Only ${written.accepted} of ${samples.length} metric samples and ${logged} of ${records.length} logs were written${reason}`);
  }
  return { samples: samples.length, logs: records.length };
}

/** Eight hours of telemetry up to now, and synthetic spans behind the telemetry query seam. */
async function seedTelemetry(): Promise<{ samples: number; logs: number }> {
  setTelemetryQueryOverride((c, q, range) => (q.source === 'spans' ? syntheticSpans(q, range) : queryStores(c, q, range)));
  return writeTelemetry(telemetryWritten - 8 * HOUR, telemetryWritten);
}

// ------------------------------------------------------------------ run

async function main() {
  const started = Date.now();
  await at(NOW - HISTORY_DAYS * DAY - 2 * HOUR, createPeople);
  await at(NOW - HISTORY_DAYS * DAY - HOUR, setupWorkspace);

  const specs = [...historicA(), ...historicB(), ...historicC(), ...historicD(), ...liveSpecs()];
  const outages = specs.flatMap((s): Outage[] =>
    s.monitor ? [{ key: s.monitor.key, start: s.t0 - MINUTE, end: s.monitor.recoverAfter !== undefined ? s.t0 + s.monitor.recoverAfter * MINUTE : NOW }] : [],
  );
  await backfill(outages);
  await at(NOW - (HISTORY_DAYS - 1) * DAY, setupIncidentSettings);

  const events = plan(specs);
  for (const e of events) {
    try {
      await at(e.t, e.run);
    } catch (err) {
      throw new Error(`${e.label} (${iso(e.t)}): ${errorMessage(err)}`);
    }
  }

  // Card payments have been failing since the last incident began, and the monitor kept checking.
  const live = specs[specs.length - 1]!;
  const failing = live.monitor!;
  for (let t = live.t0 + MINUTE; t < NOW - 30_000; t += MINUTE) await at(t, () => check(failing.key, t, 'down', failing.message));

  const list = await api<Json[]>('GET', '/incidents?limit=100');
  const open = list.filter((i) => i.state !== 'resolved');
  const expected = ['INC-27', 'INC-28', 'INC-29'];
  const openKeys = open.map((i) => String(i.key)).sort();
  if (list.length !== specs.length || openKeys.join() !== expected.join()) {
    throw new Error(`Expected ${specs.length} incidents with ${expected.join(', ')} open, got ${list.length} with ${openKeys.join(', ') || 'none'} open`);
  }
  const followUps = await api<Json[]>('GET', '/incidents/follow-ups?status=all');
  const telemetry = await seedTelemetry();
  console.log(
    `Seeded ${list.length} incidents (${open.length} open), ${followUps.length} follow-ups and ${events.length} events, plus ${telemetry.samples} metric samples and ${telemetry.logs} logs, in ${((Date.now() - started) / 1000).toFixed(1)}s.`,
  );
}

async function serve() {
  try {
    await app.listen({ port, host });
  } catch (err) {
    const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
    console.error(
      busy
        ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm --filter @opsvorn/server exec tsx scripts/dev-incidents.ts`
        : `Could not listen on ${host}:${port}: ${errorMessage(err)}`,
    );
    await opsvorn.close().catch(() => undefined);
    sink.close();
    process.exit(1);
  }
  await opsvorn.start();

  // The shop keeps running, so its telemetry keeps arriving: write each ten seconds as it passes.
  let writing: Promise<unknown> = Promise.resolve();
  const live = setInterval(() => {
    const to = Math.floor(Date.now() / TELEMETRY_STEP) * TELEMETRY_STEP;
    if (to <= telemetryWritten) return;
    const from = telemetryWritten;
    telemetryWritten = to;
    writing = writing.then(() => writeTelemetry(from, to)).catch((err: unknown) => console.error(`Could not write live telemetry: ${errorMessage(err)}`));
  }, TELEMETRY_STEP);

  const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
  console.log(`
  Opsvorn incident management dev data is running at ${baseUrl}

  Sign in:      dev@example.com / ${PASSWORD}  (Maya Okafor, the owner and commander of INC-29)
                or <first name>@example.com: liam@ is an admin, noah@ a viewer and the others
                responders (diego, priya, omar, hannah, kenji, sofia); same password
  Incidents:    ${baseUrl}/incidents  (INC-29 is a live SEV-1, INC-28 is private)
  Status page:  ${baseUrl}/status/acme
  Telemetry:    metrics and logs for payments, the search indexer and sign-ins (8 hours, and
                live while this runs) behind the open incidents' links; APM queries are synthetic
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    clearInterval(live);
    await writing;
    setTelemetryQueryOverride(null);
    await opsvorn.close().catch(() => undefined);
    sink.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

// Called last, so every constant and script above is initialised first.
await main().catch(async (err: unknown) => {
  console.error(`Could not seed the incident history: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
});
await serve();
