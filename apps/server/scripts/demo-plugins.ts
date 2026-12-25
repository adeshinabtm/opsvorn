// Demo data for plugins: four example plugins installed from the built-in sample registry
// ("Opsvorn examples") and wired into the real seams. A JSON field check monitors a local "Acme
// inventory API", a Matrix room channel delivers to a local fake homeserver, a CSV data source
// reads the inventory's stock report and the release notes plugin feeds its timeline panel. The
// other six examples stay in the marketplace, not installed. Check history and a week of plugin
// usage are backfilled so the plugin pages are not empty.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, inArray } from 'drizzle-orm';
import { channels, monitorEvents, monitors, pluginKv, pluginLogs, plugins, pluginUsage, pluginVersions } from '../src/db/schema';
import { backfillHistory, type HistoryItem } from './demo-checks';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MATRIX_TOKEN = 'demo-matrix-token';
const ROOM_ID = '!ops:acme.test';
const CHANNEL_NAME = 'Ops Matrix room';
const JSON_CHECK = 'opsvorn.json-field-check';
const MATRIX = 'opsvorn.matrix-notifier';
const CSV = 'opsvorn.csv-over-http';
const RELEASES = 'opsvorn.release-notes';

/** What a dev script can show on top of the banner lines. */
export interface PluginsDemo extends DemoPillar {
  /** The local fake: the Acme inventory API and a Matrix homeserver. */
  fakeUrl: string;
  /** The CSV data source of the plugin page with the stock report filled in. */
  csvLink: string;
  /** Called for every message the fake Matrix room receives. */
  onMatrixMessage(fn: (roomId: string, text: string) => void): void;
}

// ---------------------------------------------------------------- the local fake

/** Units in stock: they sell through the day and are replenished overnight (UTC). */
function stockAt(t: number) {
  const hour = (t % DAY) / HOUR;
  const sold = hour < 5 ? 0 : (hour - 5) * 16;
  const ams = Math.round(760 - sold * 0.55 + 9 * Math.sin(t / 1_700_000));
  const iad = Math.round(610 - sold * 0.45 + 7 * Math.cos(t / 2_300_000));
  return { ams, iad, backordered: Math.max(0, Math.round(3 + 2.5 * Math.sin(t / 5_400_000))) };
}

interface Fake {
  url: string;
  listeners: Array<(roomId: string, text: string) => void>;
  close(): Promise<void>;
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

/** The Acme inventory API (JSON and a CSV report) and a Matrix homeserver that accepts room messages. */
async function startFake(): Promise<Fake> {
  const listeners: Fake['listeners'] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      if (body.length < 200_000) body += c;
    });
    req.on('end', () => {
      if (req.method === 'GET' && url.pathname === '/inventory') {
        const s = stockAt(Date.now());
        // A real service is a few network hops away.
        setTimeout(
          () =>
            json(res, 200, {
              status: 'ok',
              service: 'inventory',
              version: '0.9.1',
              items: { available: s.ams + s.iad, reserved: 37, backordered: s.backordered },
              warehouses: [
                { id: 'ams-1', available: s.ams, healthy: true },
                { id: 'iad-2', available: s.iad, healthy: true },
              ],
              updatedAt: new Date().toISOString(),
            }),
          12 + Math.floor(Math.random() * 18),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/inventory/stock.csv') {
        const step = 15 * 60_000;
        const end = Date.now() - (Date.now() % step);
        const lines = ['time,ams_available,iad_available,backordered'];
        for (let t = end - DAY; t <= end; t += step) {
          const s = stockAt(t);
          lines.push(`${new Date(t).toISOString()},${s.ams},${s.iad},${s.backordered}`);
        }
        res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' }).end(`${lines.join('\n')}\n`);
        return;
      }
      const send = /^\/_matrix\/client\/v3\/rooms\/([^/]+)\/send\/m\.room\.message\/[^/]+$/.exec(url.pathname);
      if (req.method === 'PUT' && send) {
        if (req.headers.authorization !== `Bearer ${MATRIX_TOKEN}`) return json(res, 401, { errcode: 'M_UNKNOWN_TOKEN', error: 'Invalid access token' });
        let text = '';
        try {
          text = String((JSON.parse(body) as { body?: unknown }).body ?? '');
        } catch {
          return json(res, 400, { errcode: 'M_NOT_JSON', error: 'Content not JSON.' });
        }
        const roomId = decodeURIComponent(send[1]!);
        for (const fn of listeners) fn(roomId, text);
        return json(res, 200, { event_id: `$${randomBytes(12).toString('base64url')}` });
      }
      json(res, 404, { errcode: 'M_UNRECOGNIZED', error: 'Unrecognized request' });
    });
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    listeners,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------- history

/** Small deterministic PRNG so the backfilled usage looks the same every run. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Busier during the (UTC) working day. */
const diurnal = (t: number) => 0.55 + 0.45 * Math.sin((2 * Math.PI * ((t % DAY) / HOUR - 8)) / 24);

type UsageRow = typeof pluginUsage.$inferInsert;
type LogRow = typeof pluginLogs.$inferInsert;

interface Release {
  hoursAgo: number;
  service: string;
  version: string;
  notes: string;
  author: 'ada' | 'grace' | 'alan' | 'katherine';
}

/** When a past release was published (minutes vary, the same every run). */
const releasedAt = (r: Release, now: number) => now - r.hoursAgo * HOUR - Math.floor(prng(r.hoursAgo)() * 40) * 60_000;

const PAST_RELEASES: Release[] = [
  { hoursAgo: 150, service: 'checkout', version: '2.14.0', notes: 'Faster cart totals; Apple Pay on mobile web.', author: 'grace' },
  { hoursAgo: 118, service: 'search', version: '1.8.3', notes: 'Typo-tolerant product names and a 20% smaller index.', author: 'alan' },
  { hoursAgo: 75, service: 'inventory', version: '0.9.0', notes: 'Per-warehouse availability in GET /inventory.', author: 'katherine' },
  { hoursAgo: 49, service: 'payments', version: '3.2.0', notes: 'Soft card declines are retried once; refund webhooks.', author: 'ada' },
  { hoursAgo: 27, service: 'checkout', version: '2.14.1', notes: 'Fixes rounding of percentage discount codes.', author: 'grace' },
];

// ---------------------------------------------------------------- seed

export async function seedPlugins(kit: DemoKit): Promise<PluginsDemo | undefined> {
  if (process.env.OPSVORN_PLUGINS_DISABLED === '1') return undefined;
  const fake = await startFake();
  try {
    return await seedWith(kit, fake);
  } catch (err) {
    kit.log(`Plugins: the demo plugins could not be installed (${err instanceof Error ? err.message : String(err)})`);
    await fake.close().catch(() => undefined);
    return undefined;
  }
}

export const seed: DemoSeed = (kit) => seedPlugins(kit);

async function seedWith(kit: DemoKit, fake: Fake): Promise<PluginsDemo> {
  const { api, ctx } = kit;
  const db = ctx.db;
  const now = Date.now();
  const nameOf = (who: Release['author']) => kit.story.people[who].name ?? who[0]!.toUpperCase() + who.slice(1);
  const optional = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      kit.log(`Plugins: ${what} failed (${err instanceof Error ? err.message : String(err)})`);
      return undefined;
    }
  };

  // Plugins may only reach public hosts unless an admin lists a private one: the fake is local.
  const { config } = await api<{ config: { privateHosts: string[] } }>('GET', '/plugins/config');
  if (!config.privateHosts.includes('127.0.0.1')) await api('PUT', '/plugins/config', { privateHosts: [...config.privateHosts, '127.0.0.1'] });

  // Installs from the sample registry, approving exactly what each package asks for (and trusting
  // the examples' publisher key the first time).
  const before = new Map((await db.select({ id: plugins.id, version: plugins.version }).from(plugins)).map((r) => [r.id, r.version]));
  const fresh = new Set<string>();
  const install = async (pluginId: string, version?: string) => {
    const review = await api<{ token: string; requested: unknown; needsTrust: boolean; blockers: string[] }>('POST', '/plugins/review', {
      registry: 'sample',
      pluginId,
      ...(version ? { version } : {}),
    });
    if (review.blockers.length) throw new Error(`${pluginId}: ${review.blockers[0]}`);
    await api('POST', '/plugins/install', { token: review.token, permissions: review.requested, ...(review.needsTrust ? { trustKey: true } : {}) });
    fresh.add(pluginId);
  };
  if (!before.has(JSON_CHECK)) {
    // 1.0.0 first, then the upgrade, so the plugin has a version to roll back to.
    await install(JSON_CHECK, '1.0.0');
    await install(JSON_CHECK);
  }
  for (const id of [MATRIX, CSV, RELEASES]) if (!before.has(id)) await install(id);

  if (fresh.has(MATRIX)) await api('PUT', `/plugins/${MATRIX}/secrets/MATRIX_TOKEN`, { value: MATRIX_TOKEN });

  // A notification channel of the plugin's type, like any built-in one.
  let channelId = (await db.select({ id: channels.id }).from(channels).where(eq(channels.name, CHANNEL_NAME)))[0]?.id;
  if (!channelId) {
    const ch = await api<{ id: string }>('POST', '/channels', {
      name: CHANNEL_NAME,
      type: `plugin:${MATRIX}:matrix`,
      config: { homeserver: fake.url, roomId: ROOM_ID, msgtype: 'm.notice' },
    });
    channelId = ch.id;
    await optional('the Matrix channel test', async () => {
      const res = await api<{ ok: boolean; error?: string }>('POST', `/channels/${ch.id}/test`);
      if (!res.ok) throw new Error(res.error ?? 'not delivered');
    });
  }

  // Monitors of the plugin's check type, paging through the Matrix room.
  const inventory = `${fake.url}/inventory`;
  const plans = [
    {
      name: 'Inventory API JSON check',
      severity: 'high' as const,
      config: { path: 'status', operator: 'equals', expected: 'ok' },
      outage: undefined,
    },
    {
      name: 'Warehouse stock level',
      severity: 'warning' as const,
      config: { path: 'items.available', operator: 'greater-than', expected: '100', writeMetric: true },
      outage: { daysAgo: 4, minutes: 16, message: 'Expected items.available to be greater than "100", got 0' },
    },
  ];
  const existing = new Set((await db.select({ name: monitors.name }).from(monitors).where(inArray(monitors.name, plans.map((p) => p.name)))).map((r) => r.name));
  const history: HistoryItem[] = [];
  const created: Array<{ id: string; name: string }> = [];
  for (const plan of plans) {
    if (existing.has(plan.name)) continue;
    const config = { pluginId: JSON_CHECK, checkType: 'json-field', url: inventory, method: 'GET', ...plan.config };
    const m = await api<{ id: string }>('POST', '/monitors', {
      name: plan.name,
      type: 'plugin',
      intervalSeconds: 60,
      timeoutMs: 10_000,
      severity: plan.severity,
      serviceId: kit.story.services.checkout,
      tags: ['inventory', 'plugin'],
      channelIds: [channelId],
      runbookUrl: 'https://runbooks.example.com/inventory-api',
      config,
    });
    created.push({ id: m.id, name: plan.name });
    // One real run through the plugin gives the history its message and facts.
    const sample = await optional(`a test run of "${plan.name}"`, () =>
      api<{ status: string; message: string; latencyMs: number; details?: unknown }>('POST', `/plugins/${JSON_CHECK}/checks/json-field/test`, { config }),
    );
    const up = sample?.status === 'up';
    history.push({
      id: m.id,
      latency: Math.max(20, sample?.latencyMs ?? 30),
      intervalSeconds: 60,
      outage: plan.outage,
      message: up ? sample.message : `${plan.config.path} is as expected`,
      details: (up ? (sample.details ?? null) : null) as HistoryItem['details'],
    });
  }
  if (history.length) await optional('the monitor history', () => backfillHistory(db, history));

  // Releases: a week of them stored the way the plugin's action stores them, and one real run.
  if (fresh.has(RELEASES)) {
    await optional('the past releases', async () => {
      const rows = PAST_RELEASES.map((r) => {
        const at = releasedAt(r, now);
        const id = randomBytes(6).toString('hex');
        const value = {
          id,
          service: r.service,
          version: r.version,
          notes: r.notes,
          url: `https://git.acme.test/acme/${r.service}/releases/tag/v${r.version}`,
          author: nameOf(r.author),
          publishedAt: new Date(at).toISOString(),
          source: 'opsvorn',
        };
        return { pluginId: RELEASES, key: `release:${String(9_999_999_999_999 - at).padStart(13, '0')}:${id}`, value, expiresAt: new Date(at + 90 * DAY), updatedAt: new Date(at) };
      });
      await db.insert(pluginKv).values(rows).onConflictDoNothing();
    });
    await optional('the release notes action', () =>
      api('POST', `/plugins/${RELEASES}/actions/publish/run`, {
        input: { service: 'inventory', version: '0.9.1', notes: 'Stock report as CSV at /inventory/stock.csv.', author: nameOf('katherine') },
      }),
    );
  }

  // The stock report through the CSV data source (this also warms its cache).
  const csvQuery = { url: `${fake.url}/inventory/stock.csv`, timeColumn: 'time', limitToRange: true };
  await optional('the CSV query', () => api('POST', `/plugins/${CSV}/datasources/csv/query`, { query: csvQuery, from: now - DAY, to: now }));

  if (fresh.size) await optional('the plugin history', () => backfillActivity(kit, fresh, created, now));

  return {
    fakeUrl: fake.url,
    csvLink: `${kit.baseUrl}/plugins/${CSV}/data?ds=csv&t=24h&query=${encodeURIComponent(JSON.stringify(csvQuery))}`,
    onMatrixMessage: (fn) => void fake.listeners.push(fn),
    lines: [
      `Plugins:      4 examples from the sample registry: a JSON field check on 2 monitors, a Matrix room`,
      `              channel, a CSV data source and a release timeline; 6 more in the marketplace (${kit.baseUrl}/plugins)`,
    ],
    stop: () => fake.close(),
  };
}

/**
 * Backdates the installs (the JSON field check was upgraded three days ago) and fills a week of
 * hourly usage and the log lines the plugins would have written, matching the monitor history.
 */
async function backfillActivity(kit: DemoKit, fresh: Set<string>, created: Array<{ id: string; name: string }>, now: number): Promise<void> {
  const db = kit.ctx.db;
  const thisHour = now - (now % HOUR);
  const installed: Record<string, { daysAgo: number; versions?: Record<string, number> }> = {
    [JSON_CHECK]: { daysAgo: 32, versions: { '1.0.0': 32, '1.1.0': 3 } },
    [MATRIX]: { daysAgo: 31 },
    [CSV]: { daysAgo: 19 },
    [RELEASES]: { daysAgo: 12 },
  };
  for (const [id, { daysAgo, versions }] of Object.entries(installed)) {
    if (!fresh.has(id)) continue;
    const at = (days: number) => new Date(now - days * DAY - 3 * HOUR);
    const latest = versions ? Math.min(...Object.values(versions)) : daysAgo;
    await db.update(plugins).set({ installedAt: at(daysAgo), updatedAt: at(latest) }).where(eq(plugins.id, id));
    for (const [version, days] of Object.entries(versions ?? {})) {
      await db.update(pluginVersions).set({ installedAt: at(days) }).where(and(eq(pluginVersions.pluginId, id), eq(pluginVersions.version, version)));
    }
    if (!versions) await db.update(pluginVersions).set({ installedAt: at(daysAgo) }).where(eq(pluginVersions.pluginId, id));
  }

  const usage: UsageRow[] = [];
  const logs: LogRow[] = [];
  const add = (pluginId: string, contribution: string, hour: number, calls: number, avgMs: number, errors = 0) => {
    if (fresh.has(pluginId) && calls > 0) usage.push({ pluginId, contribution, hour: new Date(hour), calls, errors, totalMs: Math.round(calls * avgMs * 10) / 10 });
  };
  const upgradedAt = now - 3 * DAY - 3 * HOUR;
  const rand = prng(7);
  for (let hour = thisHour - 7 * DAY; hour < thisHour; hour += HOUR) {
    const busy = diurnal(hour);
    // Two monitors every minute; the stock level also writes its value as a metric since 1.1.0.
    add(JSON_CHECK, 'check:json-field', hour, 120, 26 + rand() * 9);
    add(JSON_CHECK, 'host:http.fetch', hour, 120, 0);
    if (hour >= upgradedAt) add(JSON_CHECK, 'host:metrics.write', hour, 60, 0);
    // Dashboards and the Data tab: downloads are cached for 30 s.
    const queries = Math.round(8 + 30 * busy * (0.7 + rand() * 0.6));
    const downloads = Math.ceil(queries * (0.35 + rand() * 0.2));
    const failed = hour === thisHour - 31 * HOUR ? 3 : 0;
    add(CSV, 'datasource:csv', hour, queries, 22 + 30 * rand(), failed);
    add(CSV, 'host:kv.get', hour, queries, 0);
    add(CSV, 'host:http.fetch', hour, downloads, 0);
    add(CSV, 'host:kv.set', hour, downloads - failed, 0);
    const views = Math.round(3 + 12 * busy * (0.6 + rand() * 0.8));
    add(RELEASES, 'datasource:releases', hour, views, 8 + 8 * rand());
    add(RELEASES, 'host:kv.list', hour, views, 0);
  }

  // Each release went through the plugin's action.
  for (const r of PAST_RELEASES) {
    const at = releasedAt(r, now);
    add(RELEASES, 'action:publish', at - (at % HOUR), 1, 14);
    add(RELEASES, 'host:kv.set', at - (at % HOUR), 1, 0);
    if (fresh.has(RELEASES)) logs.push({ pluginId: RELEASES, level: 'info', message: `Published ${r.service} ${r.version}`, attrs: null, createdAt: new Date(at + 400) });
  }

  // The stock level outage four days ago went to the Matrix room (down, then up).
  const stock = created.find((c) => c.name === 'Warehouse stock level');
  if (stock && fresh.has(MATRIX)) {
    const events = await db
      .select({ at: monitorEvents.createdAt, to: monitorEvents.toStatus })
      .from(monitorEvents)
      .where(and(eq(monitorEvents.monitorId, stock.id), inArray(monitorEvents.toStatus, ['down', 'up'])));
    for (const e of events.filter((x) => now - x.at.getTime() < 7 * DAY && now - x.at.getTime() > 2 * HOUR)) {
      const at = e.at.getTime() + 600;
      add(MATRIX, 'notifier:matrix', at - (at % HOUR), 1, 95 + rand() * 60);
      add(MATRIX, 'host:secrets.get', at - (at % HOUR), 1, 0);
      add(MATRIX, 'host:http.fetch', at - (at % HOUR), 1, 0);
      logs.push({
        pluginId: MATRIX,
        level: 'info',
        message: `Sent monitor_status message to ${ROOM_ID}`,
        attrs: { eventId: `$${randomBytes(12).toString('base64url')}` },
        createdAt: new Date(at),
      });
    }
  }

  // Rows of the same plugin, contribution and hour add up (the live counters land in this hour).
  const merged = new Map<string, UsageRow>();
  for (const u of usage) {
    const key = `${u.pluginId}\0${u.contribution}\0${u.hour.getTime()}`;
    const prev = merged.get(key);
    if (prev) {
      prev.calls = (prev.calls ?? 0) + (u.calls ?? 0);
      prev.errors = (prev.errors ?? 0) + (u.errors ?? 0);
      prev.totalMs = (prev.totalMs ?? 0) + (u.totalMs ?? 0);
    } else merged.set(key, { ...u });
  }
  const rows = [...merged.values()];
  for (let i = 0; i < rows.length; i += 500) await db.insert(pluginUsage).values(rows.slice(i, i + 500)).onConflictDoNothing();
  if (logs.length) await db.insert(pluginLogs).values(logs);
}
