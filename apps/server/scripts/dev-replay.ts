/**
 * Session Replay dev server: Opsvorn in memory with the Acme shop's RUM application, two days of
 * recorded visits (the replay demo's shoppers: rage clicks on Checkout while the payment provider
 * times out, dead clicks on "Apply coupon", a slow search on a phone, browser checks), a new
 * visitor every couple of minutes, and the real shop instrumented with the RUM SDK and the replay
 * recorder at a 100% replay sample rate. Headless Chromium browses the shop at startup so that
 * real recordings arrive; browse the shop yourself and find your visit under Replays.
 *
 *   pnpm --filter @opsvorn/server exec tsx scripts/dev-replay.ts
 *
 *   PORT             port for the Opsvorn UI/API (default 4019)
 *   HOST             interface to bind (default 127.0.0.1)
 *   REPLAY_VISITS    generated visitors besides the story's (default 25)
 *   REPLAY_BROWSERS  set to 0 to skip the headless browser visits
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
import { type RumApp, rumSnippet } from '../src/shared/rum';
import { writeLogs } from '../src/telemetry/logs/store';
import { getRumAppRow } from '../src/telemetry/rum/apps';
import { type ReplayDemo, seedReplayDemo } from './demo-replay';
import { HERO_IMAGE, productImage } from './replay-demo/dom';
import { CATALOG, CURRENT_VERSION, FEATURED, SHOP, searchCatalog, shopApiLogs } from './rum-demo/traffic';

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';

const port = Number(process.env.PORT?.trim() || 4019);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://localhost:${port}`;
const procedural = Math.min(200, Math.max(0, Math.round(Number(process.env.REPLAY_VISITS ?? 25) || 0)));
const browsers = process.env.REPLAY_BROWSERS?.trim() !== '0';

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

// ------------------------------------------------------------------ the demo shop

// The shop of the RUM dev server (scripts/rum-demo), with the replay demo's pictures: the hero is
// an SVG (served under the shop's bitmap URL) and the products are the same illustrations.
const demoDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'rum-demo');
const shopFiles = {
  html: readFileSync(path.join(demoDir, 'index.html'), 'utf8'),
  js: readFileSync(path.join(demoDir, 'app.js')),
  css: readFileSync(path.join(demoDir, 'shop.css')),
};
const dataUri = (uri: string) => Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64');
const heroSvg = dataUri(HERO_IMAGE);
let snippet = '';

async function readBody(req: http.IncomingMessage): Promise<string> {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;

/** The shop's JSON API; the payment provider is down, so checkout always fails. */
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
    await sleep(between(700, 1600));
    body = { results: searchCatalog(url.searchParams.get('q') ?? '') };
  } else if (method === 'POST' && url.pathname === '/api/cart') {
    await readBody(req);
    await sleep(between(50, 140));
    [status, body] = [201, { ok: true }];
  } else if (method === 'POST' && url.pathname === '/api/checkout') {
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
  if (url.pathname === '/img/hero.bmp') return send(200, 'image/svg+xml', heroSvg, 'public, max-age=3600');
  const img = url.pathname.match(/^\/img\/p\/(\d+)\.svg$/);
  if (img) {
    const product = CATALOG.find((p) => p.id === Number(img[1]));
    return product ? send(200, 'image/svg+xml', dataUri(productImage(product)), 'public, max-age=3600') : send(404, 'text/plain', 'Not found');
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

let demo: ReplayDemo;
let shop: RumApp;
try {
  const setup = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/setup',
    payload: { name: 'Dev User', email: EMAIL, password: PASSWORD, orgName: 'Acme' },
  });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;

  shop = await api<RumApp>('POST', '/rum/apps', {
    name: 'Acme Shop',
    service: 'shop-web',
    env: 'prod',
    allowedOrigins: [SHOP, shopUrl],
    traceOrigins: [SHOP, shopUrl],
  });
  // Every visit to the real shop is recorded.
  snippet = rumSnippet(baseUrl, shop, CURRENT_VERSION).replace(/sessionSampleRate: [\d.]+/, (m) => `${m},\n    sessionReplaySampleRate: 100`);

  const row = await getRumAppRow(ctx, shop.id);
  if (!row) throw new Error('the RUM application disappeared');
  const started = Date.now();
  process.stdout.write('  Recording the shop\'s visitors…');
  demo = await seedReplayDemo({ ctx, app: row, start: started, procedural, log: (msg) => console.warn(msg) });
  const { visits, segments, events, problems } = demo.stats;
  process.stdout.write(
    `\r  Recorded ${visits} visits (${segments} replay segments, ${events} RUM events) in ${((Date.now() - started) / 1000).toFixed(1)}s${problems.length ? ` (${problems.length} problems!)` : ''}\n`,
  );
} catch (err) {
  console.error(`\nCould not seed the Session Replay dev server: ${errorMessage(err)}`);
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
demo.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
const maya = demo.visits.find((v) => v.name.startsWith('Maya'));
console.log(`
  Opsvorn Session Replay dev server is running at ${baseUrl}

  Sign in:     ${EMAIL} / ${PASSWORD}
  Replays:     ${baseUrl}/rum/replay  (heatmaps: ${baseUrl}/rum/replay/heatmaps)
${maya ? `  Story:       ${baseUrl}/rum/replay/${maya.session}?app=${shop.id}\n               (Maya rage-clicks Checkout while the payment provider times out)\n` : ''}  Demo shop:   ${shopUrl}  (recorded at 100%: browse it, then find your visit under Replays)
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Generated visitors keep arriving while it runs. Everything lives in memory (Ctrl+C to stop).
`);

// ------------------------------------------------------------------ live browser visits

const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0';

interface Journey {
  name: string;
  userAgent: string;
  viewport: { width: number; height: number };
  mobile?: boolean;
  country: string;
  synthetic?: boolean;
  run: (page: Page, mobile: boolean) => Promise<void>;
}

const think = (page: Page, min = 600, max = 1600) => page.waitForTimeout(between(min, max));

/** Moves the pointer to an element in small steps, as a hand would, and clicks it (taps on phones). */
async function press(page: Page, selector: string, mobile: boolean, times = 1) {
  const el = page.locator(selector).first();
  await el.scrollIntoViewIfNeeded();
  if (mobile) {
    for (let i = 0; i < times; i++) await el.tap();
    return;
  }
  const fx = between(0.35, 0.65);
  const fy = between(0.35, 0.65);
  const point = async () => {
    const box = await el.boundingBox();
    if (!box) throw new Error(`${selector} is not visible`);
    return { x: box.x + box.width * fx, y: box.y + box.height * fy };
  };
  const near = await point();
  await page.mouse.move(near.x, near.y, { steps: Math.round(between(10, 20)) });
  await think(page, 150, 350);
  // Images that finished loading meanwhile may have moved it.
  const { x, y } = await point();
  await page.mouse.move(x, y);
  for (let i = 0; i < times; i++) {
    await page.mouse.click(x, y);
    // Rapid repeated clicks on a button that does nothing are what rage clicks look like.
    if (i < times - 1) await page.waitForTimeout(between(140, 260));
  }
}

/** Scrolls the page by about `dy` pixels in a few wheel turns. */
async function skim(page: Page, dy: number, mobile: boolean) {
  for (let done = 0; done < dy; done += 160) {
    if (mobile) await page.evaluate((by) => window.scrollBy(0, by), 160);
    else await page.mouse.wheel(0, 160);
    await page.waitForTimeout(between(90, 180));
  }
}

/** Types over a field's current value key by key, so the recording shows the typing. */
async function retype(page: Page, selector: string, text: string, delay: number) {
  const field = page.locator(selector);
  await field.selectText();
  await field.pressSequentially(text, { delay });
}

async function signIn(page: Page, mobile: boolean, name: string, email: string) {
  await press(page, '#account-link', mobile);
  // The shop pre-fills the form; typing after its value would make the e-mail invalid.
  await retype(page, '#sign-in input[name=name]', name, 70);
  await retype(page, '#sign-in input[name=email]', email, 55);
  await think(page, 300, 700);
  await press(page, '#sign-in button[type=submit]', mobile);
  await page.waitForSelector('#sign-out');
}

async function addFirstToCart(page: Page, mobile: boolean, list: string) {
  await press(page, `${list} a.card`, mobile);
  await page.waitForSelector('#add-to-cart');
  await think(page, 1000, 2200);
  await press(page, '#add-to-cart', mobile);
  await page.waitForSelector('.note:not(:empty)');
}

const JOURNEYS: Journey[] = [
  {
    name: 'Ada on desktop Chrome: dead clicks on "Apply coupon", rage clicks on a failing checkout',
    userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${CHROME} Safari/537.36`,
    viewport: { width: 1440, height: 900 },
    country: 'GB',
    async run(page, mobile) {
      await page.goto(shopUrl, { waitUntil: 'load' });
      await page.waitForSelector('#featured a.card');
      await skim(page, 480, mobile);
      await think(page);
      await signIn(page, mobile, 'Ada Lovelace', 'ada@example.com');
      await press(page, 'a.brand', mobile);
      await page.waitForSelector('#featured a.card');
      await addFirstToCart(page, mobile, '#featured');
      await press(page, 'a.cart-link', mobile);
      await page.waitForSelector('#apply-coupon');
      await think(page);
      await press(page, '#apply-coupon', mobile);
      await think(page, 1200, 2000);
      await press(page, '#apply-coupon', mobile, 2);
      await think(page);
      await press(page, '#checkout', mobile);
      await think(page, 1500, 2200);
      await press(page, '#checkout', mobile, 4);
      await page.waitForFunction(() => document.querySelector('.note.error')?.textContent?.includes('Payment failed'), null, { timeout: 15_000 });
      await think(page, 1500, 2500);
    },
  },
  {
    name: 'Anonymous iPhone visitor: slow search for a rain jacket',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    viewport: { width: 390, height: 844 },
    mobile: true,
    country: 'CA',
    async run(page, mobile) {
      await page.goto(`${shopUrl}/search`, { waitUntil: 'load' });
      await press(page, '#q', mobile);
      await page.locator('#q').pressSequentially('rain jacket', { delay: 110 });
      await press(page, 'form.search button[type=submit]', mobile);
      await page.waitForSelector('#results a.card', { timeout: 15_000 });
      await think(page);
      await skim(page, 640, mobile);
      await think(page);
      await addFirstToCart(page, mobile, '#results');
      await think(page);
      await page.goBack();
      await page.waitForSelector('#results a.card', { timeout: 15_000 });
      await think(page, 1200, 2000);
    },
  },
  {
    name: 'Synthetic browser check: home, product, cart',
    userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36 opsvorn-synthetics/1.0`,
    viewport: { width: 1280, height: 800 },
    country: 'US',
    synthetic: true,
    async run(page, mobile) {
      await page.goto(shopUrl, { waitUntil: 'load' });
      await page.waitForSelector('#featured a.card');
      await addFirstToCart(page, mobile, '#featured');
      await press(page, 'a.cart-link', mobile);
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
  const mobile = j.mobile ?? false;
  const context = await browser.newContext({
    userAgent: j.userAgent,
    viewport: j.viewport,
    isMobile: mobile,
    hasTouch: mobile,
    deviceScaleFactor: mobile ? 3 : 1,
    locale: 'en-US',
    proxy: { server: proxy.url },
  });
  // A loaded machine renders slowly; wait longer than Playwright's 30 s before giving up.
  context.setDefaultTimeout(60_000);
  try {
    if (j.synthetic) await context.addInitScript(() => Object.assign(window, { __OPSVORN_SYNTHETICS__: true }));
    const page = await context.newPage();
    await j.run(page, mobile);
    await page.evaluate(() => (window as unknown as { OpsvornRum?: { flush(): void } }).OpsvornRum?.flush());
    await page.waitForTimeout(500);
    // Leaving the page ends the last view and sends it, and the recording's last segment, with a beacon.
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
    console.warn('  Live browser visits skipped: playwright-core is not installed.');
    return;
  }
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: ctx.config.browserExecutablePath || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  } catch (err) {
    console.warn(`  Live browser visits skipped: no Chromium (${errorMessage(err).split('\n')[0]}). Run \`pnpm exec playwright-core install chromium\` or set OPSVORN_BROWSER_PATH.`);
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
        const lines = errorMessage(err).split('\n');
        const waiting = lines.find((l) => /waiting for/.test(l))?.trim();
        console.warn(`  Live browser visit "${j.name}" failed: ${lines[0]}${waiting ? ` (${waiting})` : ''}`);
      }
    }
  } finally {
    await browser.close().catch(() => undefined);
  }
  console.log(`  Live browser visits: ${done} of ${JOURNEYS.length} recorded through the real SDK and recorder.`);
}

// ------------------------------------------------------------------ shutdown

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await demo?.stop().catch(() => undefined);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

if (browsers) await browseShop();
