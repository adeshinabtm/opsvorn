/**
 * Runs Opsvorn with an in-memory database and the feature flags demo data (scripts/demo-flags.ts),
 * for working on and reviewing the flag pages:
 *
 * - eleven live flags and an archived one across development, staging and production, with
 *   targeting rules, segments, SDK keys, approvals and a scheduled change,
 * - a guarded rollout still moving (web-dark-mode) and one its guard paused when the payments
 *   gateway went down (new-checkout),
 * - a finished and a running experiment with exposures and conversions,
 * - 30 days of evaluation counts and code references, and
 * - synthetic per-variation APM numbers behind the flags' Impact tab and the error-rate guard,
 *   answered through the telemetry query seam (no spans are stored).
 *
 * Evaluations, experiment units and conversions keep arriving while it runs.
 *
 *   PORT=4030 pnpm --filter @opsvorn/server exec tsx scripts/dev-flags.ts
 *
 * Sign in as dev@example.com (Ada Lovelace, the owner), grace@example.com (an admin), or
 * alan@example.com and katherine@example.com (responders). Every password is opsvorn-dev-pass.
 *
 *   PORT  port for the Opsvorn UI/API (default 4030)
 *   HOST  interface to bind (default 127.0.0.1, so the dev logins are not exposed to your network)
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { inArray } from 'drizzle-orm';
import { createOpsvorn } from '../src/app';
import { monitors } from '../src/db/schema';
import { errorMessage } from '../src/lib/util';
import { groupLabel, type MeasureAgg, type TelemetryQuery } from '../src/shared/query';
import { queryStores, setTelemetryQueryOverride, type QueryRange, type SourceResult } from '../src/telemetry/query';
import { seedFlags, type FlagTraffic } from './demo-flags';
import type { DemoKit, DemoPillar } from './demo-kit';

type Json = Record<string, any>;

const PASSWORD = 'opsvorn-dev-pass';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** When the story starts: the payments gateway has been failing for the 34 minutes before it. */
const START = Date.now();
const OUTAGE_T0 = START - 34 * MINUTE;

const port = Number(process.env.PORT?.trim() || 4030);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;

// ------------------------------------------------------------------ the fake shop and webhook sink

/** Serves the monitored endpoints (the payments gateway is failing) and accepts every webhook. */
const sink = http.createServer((req, res) => {
  const json = (status: number, body: string) => res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    req.resume();
    req.on('end', () => json(200, '{"ok":true}'));
    return;
  }
  if ((req.url ?? '/').startsWith('/api/payments/health')) json(503, '{"status":"degraded","error":"card processor timeout"}');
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

let cookie = '';
const sessionCookie = (headers: Json) => String(headers['set-cookie'] ?? '').split(';')[0]!;

/** Calls the API as Ada; paths without /api/ get the /api/v1 prefix. */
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

/** The people, services, monitors, SLO and channel the flags refer to (pnpm demo has many more). */
async function createStory(): Promise<DemoKit['story']> {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Ada Lovelace', email: 'dev@example.com', password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode >= 400) throw new Error(`setup -> ${setup.statusCode} ${setup.body.slice(0, 300)}`);
  cookie = sessionCookie(setup.headers);
  const me = await api('GET', '/auth/me');
  const person = async (name: string, email: string, role: 'admin' | 'responder', timezone: string) => {
    const created = await api('POST', '/users', { name, email, role, timezone, password: PASSWORD });
    return { id: (created.user?.id ?? created.id) as string, name, email };
  };
  const people = {
    ada: { id: (me.user?.id ?? me.id) as string, name: 'Ada Lovelace', email: 'dev@example.com' },
    grace: await person('Grace Hopper', 'grace@example.com', 'admin', 'America/New_York'),
    alan: await person('Alan Turing', 'alan@example.com', 'responder', 'Europe/London'),
    katherine: await person('Katherine Johnson', 'katherine@example.com', 'responder', 'America/Chicago'),
  };

  const service = async (name: string, description: string) => (await api('POST', '/services', { name, description })).id as string;
  const services = {
    checkout: await service('Checkout', 'Cart, checkout and order placement'),
    payments: await service('Payments', 'Card payments through the payment gateway'),
    search: await service('Search', 'Product search and autocomplete'),
  };

  const monitor = async (name: string, serviceId: string, urlPath: string, severity: string) =>
    (
      await api('POST', '/monitors', {
        type: 'http',
        name,
        intervalSeconds: 20,
        failureThreshold: 2,
        serviceId,
        severity,
        tags: ['prod'],
        config: { url: `${sinkUrl}${urlPath}`, expectedStatus: '200-299' },
      })
    ).id as string;
  const payments = await monitor('Payments gateway', services.payments, '/api/payments/health', 'critical');
  const checkoutApi = await monitor('Checkout API health', services.checkout, '/api/health', 'critical');
  // The checkout API has been fine for a month; the gateway went down 34 minutes before the story.
  await ctx.db.update(monitors).set({ createdAt: new Date(START - 30 * DAY) }).where(inArray(monitors.id, [payments, checkoutApi]));
  await ctx.db.update(monitors).set({ status: 'up', statusChangedAt: new Date(START - 30 * DAY) }).where(inArray(monitors.id, [checkoutApi]));
  await ctx.db.update(monitors).set({ status: 'down', statusChangedAt: new Date(OUTAGE_T0) }).where(inArray(monitors.id, [payments]));
  await api('POST', '/slos', { name: 'Checkout availability', monitorIds: [checkoutApi], target: 99.9, windowDays: 30, serviceId: services.checkout });

  const ops = await api('POST', '/channels', { name: 'Ops webhook', type: 'webhook', config: { url: `${sinkUrl}/hooks/ops` } });
  return { people, services, statusPage: { id: '', component: () => '' }, opsChannelId: ops.id as string };
}

// ------------------------------------------------------------------ synthetic APM numbers per variation

const FLAG_ATTRIBUTE = '@feature_flag.';
/** Each latency aggregate relative to p95. */
const LATENCY_FACTOR: Partial<Record<MeasureAgg, number>> = { min: 0.1, p50: 0.45, avg: 0.55, p75: 0.7, p90: 0.9, p95: 1, p99: 1.6, max: 3 };
/** How much slower than the usual 140 ms (p95) each variation is. */
const SLOWER: Record<string, Record<string, number>> = { 'search-ranking': { semantic: 1.8, hybrid: 1.45 } };

/** Deterministic noise in [0, 1) for a series and bucket, so reloading a chart shows the same numbers. */
function noise(...parts: Array<string | number>): number {
  let h = 2166136261;
  for (const c of parts.join('|')) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
}

/** Errors (percent) and p95 latency (ms) of requests served `variation` of `flagKey` at `t`. */
function healthAt(flagKey: string, variation: string, t: number): { errors: number; p95: number } {
  const wobble = noise(flagKey, variation, Math.floor(t / MINUTE));
  let errors = 0.3 + 0.15 * wobble;
  let p95 = 140 * (SLOWER[flagKey]?.[variation] ?? 1) * (0.9 + 0.2 * wobble);
  // The new payments client handles the gateway's timeouts badly: its guard paused the rollout.
  if (flagKey === 'new-checkout' && t >= OUTAGE_T0) {
    errors = variation === 'on' ? 7.1 + 0.8 * wobble : 1.6 + 0.4 * wobble;
    p95 *= variation === 'on' ? 3.2 : 2.1;
  }
  return { errors, p95 };
}

interface BucketCell {
  n: number;
  /** Sums weighted by request count, divided by `n` when read. */
  errors: number;
  p95: number;
}

/**
 * Requests per variation in [t, t + step), sampled at up to 60 points so a long bucket sees a rollout
 * that began inside it. Time after `now` has no requests yet.
 */
function bucketStats(traffic: FlagTraffic, flagKey: string, t: number, step: number, now: number): Map<string, BucketCell> {
  const samples = Math.max(1, Math.min(60, Math.round(step / MINUTE)));
  const width = step / samples;
  const out = new Map<string, BucketCell>();
  for (let i = 0; i < samples; i++) {
    const at = t + i * width;
    if (at > now) break;
    for (const [variation, share] of Object.entries(traffic.shares(flagKey, at))) {
      const n = traffic.rate(flagKey) * share * (width / MINUTE) * (0.85 + 0.3 * noise(flagKey, variation, 'n', at));
      if (n <= 0) continue;
      const { errors, p95 } = healthAt(flagKey, variation, at);
      const cell = out.get(variation) ?? { n: 0, errors: 0, p95: 0 };
      cell.n += n;
      cell.errors += n * errors;
      cell.p95 += n * p95;
      out.set(variation, cell);
    }
  }
  return out;
}

/** The query seam's spans source for `@feature_flag.<key>` groupings; everything else goes to the stores. */
function syntheticFlagSpans(traffic: FlagTraffic, q: TelemetryQuery, range: QueryRange): SourceResult {
  const attribute = q.groupBy![0]!;
  const flagKey = attribute.slice(FLAG_ATTRIBUTE.length);
  const agg = q.measure?.agg ?? 'count';
  const unit = agg === 'error_rate' ? 'percent' : agg in LATENCY_FACTOR || agg === 'sum' ? 'millisecond' : undefined;
  const now = Date.now();
  const buckets: Array<{ t: number; cells: Map<string, BucketCell> }> = [];
  const volume = new Map<string, number>();
  for (let t = range.from; t < range.to; t += range.step) {
    const cells = bucketStats(traffic, flagKey, t, range.step, now);
    for (const [variation, cell] of cells) volume.set(variation, (volume.get(variation) ?? 0) + cell.n);
    buckets.push({ t, cells });
  }
  const variations = [...volume.keys()].sort((a, b) => volume.get(b)! - volume.get(a)!).slice(0, q.limit ?? 10);
  const series = variations.map((variation) => {
    const group = { [attribute]: variation };
    const points: Array<[number, number | null]> = buckets.map(({ t, cells }) => {
      const cell = cells.get(variation);
      const n = cell ? Math.round(cell.n) : 0;
      if (!cell || !n) return [t, agg === 'count' || agg === 'cardinality' ? 0 : null];
      const errors = cell.errors / cell.n;
      const p95 = cell.p95 / cell.n;
      const value =
        agg === 'count' ? n
        : agg === 'error_rate' ? Math.round(errors * 100) / 100
        : agg === 'cardinality' ? Math.round(n * 0.3)
        : agg === 'sum' ? Math.round(n * p95 * (LATENCY_FACTOR.avg ?? 1))
        : Math.round(p95 * (LATENCY_FACTOR[agg] ?? 1));
      return [t, value];
    });
    return { group, label: groupLabel(group), points, ...(unit ? { unit } : {}) };
  });
  return { series, warnings: [] };
}

// ------------------------------------------------------------------ run

let pillar: DemoPillar;
try {
  const started = Date.now();
  const story = await createStory();
  const kit: DemoKit = {
    ctx,
    api,
    baseUrl,
    shopUrl: sinkUrl,
    cachePort: 0,
    start: START,
    story,
    ingestKey: async (name) => (await api<{ token: string }>('POST', '/ingest-keys', { name })).token,
    log: (message) => console.warn(message),
  };
  const seeded = await seedFlags(kit);
  pillar = seeded.pillar;
  const { traffic } = seeded;
  setTelemetryQueryOverride((c, q, range) =>
    q.source === 'spans' && q.groupBy?.length === 1 && q.groupBy[0]!.startsWith(FLAG_ATTRIBUTE)
      ? Promise.resolve(syntheticFlagSpans(traffic, q, range))
      : queryStores(c, q, range),
  );
  console.log(`Seeded the feature flags demo data in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} catch (err) {
  console.error(`Could not seed the feature flags demo data: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(
    busy
      ? `Port ${port} is already in use. Try: PORT=${port + 1} pnpm --filter @opsvorn/server exec tsx scripts/dev-flags.ts`
      : `Could not listen on ${host}:${port}: ${errorMessage(err)}`,
  );
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(1);
}
await opsvorn.start();
pillar.start?.();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn feature flags dev data is running at ${baseUrl}

  Sign in:      dev@example.com / ${PASSWORD}  (Ada Lovelace, the owner); grace@ is an admin,
                alan@ and katherine@ are responders; same password
${(pillar.lines ?? []).map((l) => `  ${l}`).join('\n')}
  Telemetry:    the Impact tab's per-variation numbers are synthetic (no spans are stored)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await Promise.resolve(pillar.stop?.()).catch(() => undefined);
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  sink.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
