/**
 * Real User Monitoring dev server: Opsvorn in memory with a RUM application ("Acme Shop") for the
 * "Acme Outfitters" demo shop, three days of generated traffic (sessions, vitals, errors,
 * frustration signals and the matching backend logs), a live trickle of new visitors, and the real
 * shop instrumented with the RUM SDK. Headless Chromium browses the shop a few times at startup so
 * real SDK events flow; open the shop yourself to create more sessions.
 *
 *   PORT=3998 pnpm --filter @opsvorn/server exec tsx scripts/dev-rum.ts
 *
 *   PORT          port for the Opsvorn UI/API (default 3998)
 *   HOST          interface to bind (default 127.0.0.1)
 *   RUM_DAYS      days of generated history (default 3)
 *   RUM_RATE      generated traffic, 1 being about 300 sessions a day (default 2)
 *   RUM_BROWSERS  set to 0 to skip the headless browser sessions
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 */
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, Page } from 'playwright-core';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { groupLabel, type TelemetryQuery } from '../src/shared/query';
import { rumSnippet } from '../src/shared/rum';
import type { RumApp } from '../src/shared/rum';
import { writeLogs } from '../src/telemetry/logs/store';
import { queryStores, type QueryRange, setTelemetryQueryOverride, type SourceResult } from '../src/telemetry/query';
import { CATALOG, CURRENT_VERSION, FEATURED, type Product, SHOP, searchCatalog, shopApiLogs, ShopTraffic } from './rum-demo/traffic';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 3998);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const days = Math.min(7, Math.max(1, Number(process.env.RUM_DAYS) || 3));
const rate = Math.min(10, Math.max(0.1, Number(process.env.RUM_RATE) || 2));
const browsers = process.env.RUM_BROWSERS?.trim() !== '0';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);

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
async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as object, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

// Spans are another pillar's store: answer span queries with steady synthetic series so dashboards
// and monitors built on them have data. Metrics (including the RUM-derived ones) and logs are real.
const SPAN_VALUES: Record<string, string[]> = {
  service: ['shop-api', 'paygate-proxy'],
  env: ['prod'],
  resource_name: ['GET /api/products', 'GET /api/products/:id', 'GET /api/search', 'POST /api/cart', 'POST /api/checkout'],
};
const LATENCY_MS: Record<string, number> = { min: 8, p50: 95, avg: 140, p75: 160, p90: 260, p95: 340, p99: 720, max: 2400 };

function noise(key: string, t: number): number {
  let h = 2166136261;
  for (const c of `${key}|${t}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

function fakeSpans(q: TelemetryQuery, range: QueryRange): SourceResult {
  let groups: Array<Record<string, string>> = [{}];
  for (const key of q.groupBy ?? []) groups = groups.flatMap((g) => (SPAN_VALUES[key] ?? ['a', 'b']).map((v) => ({ ...g, [key]: v })));
  groups = groups.slice(0, q.limit ?? 10);
  const agg = q.measure?.agg ?? 'count';
  return {
    warnings: [],
    series: groups.map((group, gi) => {
      const label = groupLabel(group) || (agg === 'count' ? 'count' : q.measure?.field ? `${agg}(${q.measure.field})` : agg);
      const points: Array<[number, number | null]> = [];
      for (let t = range.from; t < range.to; t += range.step) {
        const hour = new Date(t).getUTCHours();
        const load = (1 + 0.6 * Math.sin(((hour - 9) / 24) * 2 * Math.PI)) / (gi + 1);
        const n = noise(label, t);
        const value =
          agg === 'count' ? Math.round(load * (range.step / 1000) * 0.4 * (0.85 + 0.3 * n))
          : agg === 'error_rate' ? Math.round((0.6 + 1.2 * n) * 100) / 100
          : agg === 'cardinality' ? Math.round(load * (range.step / 1000) * 0.1 * (0.85 + 0.3 * n))
          : agg === 'sum' ? Math.round(load * (range.step / 1000) * 0.4 * 140)
          : Math.round((LATENCY_MS[agg] ?? 140) * (0.8 + 0.4 * n) * (1 + 0.15 * gi));
        points.push([t, value]);
      }
      return { group, label, points, ...(agg === 'error_rate' ? { unit: 'percent' } : {}) };
    }),
  };
}
setTelemetryQueryOverride(async (c, q, range) => (q.source === 'spans' ? fakeSpans(q, range) : queryStores(c, q, range)));

// ------------------------------------------------------------------ the demo shop

const demoDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rum-demo');
const shopFiles = {
  html: readFileSync(path.join(demoDir, 'index.html'), 'utf8'),
  js: readFileSync(path.join(demoDir, 'app.js')),
  css: readFileSync(path.join(demoDir, 'shop.css')),
};
let snippet = '';

type Rgb = [number, number, number];
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** An uncompressed 800x500 sunrise over the mountains (1.2 MB): the shop's deliberately heavy hero. */
function heroBmp(): Buffer {
  const w = 800;
  const h = 500;
  const row = w * 3;
  const buf = Buffer.alloc(54 + row * h);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(w, 18);
  buf.writeInt32LE(h, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(row * h, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  const stops: Array<[number, Rgb]> = [
    [0, [38, 42, 104]],
    [0.38, [176, 96, 140]],
    [0.56, [246, 150, 112]],
    [0.7, [255, 212, 150]],
  ];
  const skyAt = (y: number): Rgb => {
    const f = y / h;
    for (let i = 1; i < stops.length; i++) if (f <= stops[i][0]) return mix(stops[i - 1][1], stops[i][1], (f - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]));
    return stops[stops.length - 1][1];
  };
  const ridge = (base: number, waves: Array<[number, number, number]>) => Array.from({ length: w }, (_, x) => base - waves.reduce((s, [amp, len, phase]) => s + amp * Math.sin(x / len + phase), 0));
  const layers: Array<{ top: number[]; color: Rgb; haze: number }> = [
    { top: ridge(285, [[48, 110, 0.6], [20, 41, 2.1], [7, 13, 0]]), color: [150, 108, 150], haze: 0.35 },
    { top: ridge(345, [[55, 150, 2.4], [18, 57, 0.3], [6, 17, 1]]), color: [88, 64, 112], haze: 0.15 },
    { top: ridge(420, [[24, 180, 1.2], [12, 63, 0], [4, 9, 0.4]]), color: [40, 34, 62], haze: 0 },
  ];
  const sun = { x: 560, y: 318, r: 52 };
  for (let y = 0; y < h; y++) {
    const sky = skyAt(y);
    const offset = 54 + (h - 1 - y) * row;
    for (let x = 0; x < w; x++) {
      let c: Rgb = sky;
      const d = Math.hypot(x - sun.x, y - sun.y);
      if (d < sun.r) c = [255, 244, 214];
      else c = mix(c, [255, 226, 170], 0.55 * Math.max(0, 1 - (d - sun.r) / 170) ** 2);
      for (const l of layers) if (y >= l.top[x]) c = mix(mix(l.color, sky, l.haze), [12, 10, 24], Math.min(0.5, ((y - l.top[x]) / h) * 0.9));
      buf[offset + x * 3] = Math.round(c[2]);
      buf[offset + x * 3 + 1] = Math.round(c[1]);
      buf[offset + x * 3 + 2] = Math.round(c[0]);
    }
  }
  return buf;
}
const hero = heroBmp();

const GLYPHS: Record<string, string> = {
  Footwear: '<path d="M84 128c0-16 10-38 24-44l20 12c14 8 34 12 52 14l42 6c16 2 26 12 26 24v8H84z"/><rect x="80" y="146" width="172" height="12" rx="6"/>',
  Clothing: '<path d="M128 62l-42 20 14 34 18-7v74h84v-74l18 7 14-34-42-20c-4 13-15 20-32 20s-28-7-32-20z"/>',
  Camping: '<path d="M160 58l-84 104h168z"/><path fill="#fff" opacity=".35" d="M160 104l-24 58h48z"/>',
  Packs: '<rect x="114" y="58" width="92" height="110" rx="24"/><rect x="132" y="96" width="56" height="36" rx="8" fill="#fff" opacity=".3"/>',
  Accessories: '<circle cx="160" cy="110" r="46"/><circle cx="160" cy="110" r="20" fill="#fff" opacity=".35"/>',
};

/** A flat product illustration: a category glyph on a gradient. */
function productSvg(p: Product): string {
  const hue = (p.id * 47) % 360;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220" viewBox="0 0 320 220"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 70% 90%)"/><stop offset="1" stop-color="hsl(${(hue + 30) % 360} 55% 74%)"/></linearGradient></defs><rect width="320" height="220" fill="url(#g)"/><g fill="hsl(${hue} 40% 30%)" opacity=".85">${GLYPHS[p.category] ?? GLYPHS.Accessories}</g></svg>`;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;

/** The shop's JSON API. Every call writes shop-api logs carrying the browser's trace id. */
async function shopApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  const started = Date.now();
  const method = req.method ?? 'GET';
  const traceId = String(req.headers.traceparent ?? '').match(TRACEPARENT)?.[1] ?? null;
  let route = url.pathname;
  let status = 200;
  let body: unknown;
  let m: RegExpMatchArray | null;
  if (method === 'GET' && url.pathname === '/api/products') {
    await sleep(between(40, 120));
    body = { products: FEATURED.map((id) => CATALOG.find((p) => p.id === id)) };
  } else if (method === 'GET' && (m = url.pathname.match(/^\/api\/products\/(\d+)$/))) {
    route = '/api/products/:id';
    await sleep(between(30, 90));
    const product = CATALOG.find((p) => p.id === Number(m![1]));
    if (product) body = product;
    else [status, body] = [404, { error: 'Product not found' }];
  } else if (method === 'GET' && url.pathname === '/api/search') {
    // Slow on purpose: the search service does a full-text scan.
    await sleep(between(900, 2200));
    body = { results: searchCatalog(url.searchParams.get('q') ?? '') };
  } else if (method === 'POST' && url.pathname === '/api/cart') {
    await readBody(req);
    await sleep(between(50, 140));
    [status, body] = [201, { ok: true }];
  } else if (method === 'POST' && url.pathname === '/api/checkout') {
    // The payment provider is down for good in the live shop.
    await readBody(req);
    await sleep(between(400, 800));
    [status, body] = [500, { error: 'Payment provider unavailable' }];
  } else {
    [status, body] = [404, { error: 'Not found' }];
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
  const call = { method, path: url.pathname + url.search, route, status, durationMs: Date.now() - started, at: started, traceId };
  await writeLogs(ctx, shopApiLogs(call)).catch(() => undefined);
}

async function handleShop(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://shop.local');
  const send = (status: number, type: string, body: string | Buffer, cache = 'no-store') => {
    res.writeHead(status, { 'content-type': type, 'cache-control': cache });
    res.end(body);
  };
  if (url.pathname.startsWith('/api/')) return shopApi(req, res, url);
  if (url.pathname === '/app.js') return send(200, 'text/javascript; charset=utf-8', shopFiles.js);
  if (url.pathname === '/shop.css') return send(200, 'text/css; charset=utf-8', shopFiles.css);
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (url.pathname === '/img/hero.bmp') {
    // A slow origin for a huge image: a poor LCP on every home page load.
    await sleep(between(600, 900));
    return send(200, 'image/bmp', hero);
  }
  const img = url.pathname.match(/^\/img\/p\/(\d+)\.svg$/);
  if (img) {
    const product = CATALOG.find((p) => p.id === Number(img[1]));
    return product ? send(200, 'image/svg+xml', productSvg(product), 'public, max-age=3600') : send(404, 'text/plain', 'Not found');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'Method not allowed');
  // Every other path is a client-side route of the single-page app.
  return send(200, 'text/html; charset=utf-8', shopFiles.html.replace('<!--OPSVORN_RUM-->', snippet));
}

const shopServer = http.createServer((req, res) => {
  handleShop(req, res).catch((err: unknown) => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: errorMessage(err) }));
  });
});
await new Promise<void>((resolve) => shopServer.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shopServer.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ seed

let traffic: ShopTraffic;
try {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Dev User', email: EMAIL, password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;

  const shop = await api<RumApp>('POST', '/rum/apps', {
    name: 'Acme Shop',
    service: 'shop-web',
    env: 'prod',
    allowedOrigins: [SHOP, shopUrl],
    traceOrigins: [SHOP, shopUrl],
  });
  // An application with no data yet, to show the setup instructions.
  await api<RumApp>('POST', '/rum/apps', { name: 'Docs site', service: 'docs-web', env: 'prod', allowedOrigins: ['https://docs.acme.example'] });
  snippet = rumSnippet(baseUrl, shop, CURRENT_VERSION);

  traffic = new ShopTraffic(ctx, { token: shop.clientToken, days, rate, log: (msg) => console.warn(msg) });
  const started = Date.now();
  await traffic.backfill((done, total) => process.stdout.write(`\r  Generating ${days} days of shop traffic: ${done}/${total} sessions`));
  const { sessions, events, rejected, logs } = traffic.stats;
  process.stdout.write(`\r  Generated ${sessions} sessions, ${events} RUM events and ${logs} backend logs in ${((Date.now() - started) / 1000).toFixed(1)}s${rejected ? ` (${rejected} events rejected!)` : ''}\n`);
} catch (err) {
  console.error(`\nCould not seed the RUM dev server: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  process.exit(1);
}

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  process.exit(1);
}
await opsvorn.start();
traffic.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn RUM dev server is running at ${baseUrl}

  Sign in:     ${EMAIL} / ${PASSWORD}
  RUM:         ${baseUrl}/rum
  Demo shop:   ${shopUrl}  (instrumented with the RUM SDK: browse it to record your own session)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Generated visitors keep arriving while it runs. Everything lives in memory (Ctrl+C to stop).
`);

// ------------------------------------------------------------------ live browser sessions

const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0';

interface Journey {
  name: string;
  userAgent: string;
  viewport: { width: number; height: number };
  mobile?: boolean;
  country: string;
  synthetic?: boolean;
  run: (page: Page) => Promise<void>;
}

const think = (page: Page, min = 600, max = 1600) => page.waitForTimeout(between(min, max));

async function signIn(page: Page, name: string, email: string) {
  await page.click('#account-link');
  await page.fill('#sign-in input[name=name]', name);
  await page.fill('#sign-in input[name=email]', email);
  await think(page, 300, 700);
  await page.click('#sign-in button[type=submit]');
  await page.waitForSelector('#sign-out');
}

async function addFirstToCart(page: Page, list: string) {
  await page.click(`${list} a.card >> nth=0`);
  await page.waitForSelector('#add-to-cart');
  await think(page, 1000, 2500);
  await page.click('#add-to-cart');
  await page.waitForSelector('.note:not(:empty)');
}

async function checkout(page: Page, clicks: number) {
  await page.click('a.cart-link');
  await page.waitForSelector('#checkout');
  await think(page);
  // Rapid repeated clicks on a failing button are what rage clicks look like.
  for (let i = 0; i < clicks; i++) {
    await page.click('#checkout');
    await page.waitForTimeout(120);
  }
  await page.waitForFunction(() => document.querySelector('.note.error')?.textContent?.includes('Payment failed'), null, { timeout: 15_000 });
}

const JOURNEYS: Journey[] = [
  {
    name: 'Ada on desktop Chrome: coupon error and rage clicks on a failing checkout',
    userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${CHROME} Safari/537.36`,
    viewport: { width: 1440, height: 900 },
    country: 'GB',
    async run(page) {
      await page.goto(shopUrl, { waitUntil: 'load' });
      await page.waitForSelector('#featured a.card');
      await think(page);
      await signIn(page, 'Ada Lovelace', 'ada@example.com');
      await page.click('a.brand');
      await page.waitForSelector('#featured a.card');
      await addFirstToCart(page, '#featured');
      await page.click('a.cart-link');
      await page.waitForSelector('#apply-coupon');
      await think(page);
      await page.click('#apply-coupon');
      await think(page, 1200, 2000);
      await checkout(page, 4);
      await think(page);
    },
  },
  {
    name: 'Grace on Windows Chrome: slow search, then checkout',
    userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36`,
    viewport: { width: 1366, height: 768 },
    country: 'US',
    async run(page) {
      await page.goto(`${shopUrl}/`, { waitUntil: 'load' });
      await page.waitForSelector('#featured a.card');
      await signIn(page, 'Grace Hopper', 'grace@example.com');
      await page.click('header nav a[href="/search"]');
      await page.fill('#q', 'tent');
      await think(page, 400, 900);
      await page.click('form.search button[type=submit]');
      await page.waitForSelector('#results a.card', { timeout: 15_000 });
      await addFirstToCart(page, '#results');
      await checkout(page, 1);
      await think(page);
    },
  },
  {
    name: 'Anonymous iPhone visitor: sale banner to checkout',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    viewport: { width: 390, height: 844 },
    mobile: true,
    country: 'CA',
    async run(page) {
      await page.goto(shopUrl, { waitUntil: 'load' });
      await page.waitForSelector('#featured a.card');
      await think(page, 1500, 2500);
      await page.click('.hero a.btn.primary');
      await page.waitForSelector('#results a.card', { timeout: 15_000 });
      await addFirstToCart(page, '#results');
      await checkout(page, 2);
    },
  },
  {
    name: 'Anonymous Android visitor: search and back navigation',
    userAgent: `Mozilla/5.0 (Linux; Android 14; Pixel 8) ${CHROME} Mobile Safari/537.36`,
    viewport: { width: 412, height: 915 },
    mobile: true,
    country: 'DE',
    async run(page) {
      await page.goto(`${shopUrl}/search`, { waitUntil: 'load' });
      await page.fill('#q', 'rain jacket');
      await page.click('form.search button[type=submit]');
      await page.waitForSelector('#results a.card', { timeout: 15_000 });
      await page.click('#results a.card >> nth=0');
      await page.waitForSelector('#add-to-cart');
      await think(page, 1500, 2500);
      await page.goBack();
      await page.waitForSelector('#results a.card', { timeout: 15_000 });
      await think(page);
      await page.goBack();
      await page.waitForSelector('#q');
    },
  },
  {
    name: 'Synthetic browser check: home, product, cart',
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36 opsvorn-synthetics/1.0`,
    viewport: { width: 1280, height: 800 },
    country: 'US',
    synthetic: true,
    async run(page) {
      await page.goto(shopUrl, { waitUntil: 'load' });
      await page.waitForSelector('#featured a.card');
      await addFirstToCart(page, '#featured');
      await page.click('a.cart-link');
      await page.waitForSelector('#checkout');
    },
  },
];

/**
 * A forward proxy for one journey's browser that adds the country header a CDN in front of Opsvorn
 * would. (Playwright's request interception would lose the beacon a page sends as it unloads.)
 */
async function countryProxy(country: string): Promise<{ url: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...req.headers, 'x-country-code': country };
    delete headers['proxy-connection'];
    const upstream = http.request({ hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: req.method, headers }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function runJourney(browser: Browser, j: Journey): Promise<void> {
  const proxy = await countryProxy(j.country);
  const context = await browser.newContext({
    userAgent: j.userAgent,
    viewport: j.viewport,
    isMobile: j.mobile ?? false,
    hasTouch: j.mobile ?? false,
    deviceScaleFactor: j.mobile ? 3 : 1,
    locale: 'en-US',
    proxy: { server: proxy.url },
  });
  try {
    if (j.synthetic) await context.addInitScript(() => Object.assign(window, { __OPSVORN_SYNTHETICS__: true }));
    const page = await context.newPage();
    await j.run(page);
    await page.evaluate(() => (window as unknown as { OpsvornRum?: { flush(): void } }).OpsvornRum?.flush());
    await page.waitForTimeout(500);
    // Leaving the page ends the last view and sends it with a beacon.
    await page.goto('about:blank');
    await page.waitForTimeout(1000);
  } finally {
    await context.close();
    proxy.close();
  }
}

async function browseShop(): Promise<void> {
  let chromium: typeof import('playwright-core').chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    console.warn('  Live browser sessions skipped: playwright-core is not installed.');
    return;
  }
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: ctx.config.browserExecutablePath || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  } catch (err) {
    console.warn(`  Live browser sessions skipped: no Chromium (${errorMessage(err).split('\n')[0]}). Run \`pnpm exec playwright-core install chromium\` or set OPSVORN_BROWSER_PATH.`);
    return;
  }
  let done = 0;
  try {
    for (const j of JOURNEYS) {
      if (stopping) break;
      try {
        await runJourney(browser, j);
        done++;
      } catch (err) {
        console.warn(`  Live browser session "${j.name}" failed: ${errorMessage(err).split('\n')[0]}`);
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
  }
  console.log(`  Live browser sessions: ${done} of ${JOURNEYS.length} recorded through the real SDK.`);
}

// ------------------------------------------------------------------ shutdown

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await traffic.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

if (browsers) await browseShop();
