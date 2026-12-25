// Generated traffic for the RUM dev server (scripts/dev-rum.ts): a few days of history for the
// "Acme Outfitters" shop, ingested through the real RUM pipeline, then a live trickle of sessions.
// Every traced API call also writes shop-api backend logs carrying the browser's trace id.
//
// The data tells a story worth exploring in the UI:
//  - release 1.4.1 shipped an unoptimised 2.3 MB product image (product-page LCP and CLS regress,
//    fixed in 1.4.2) and a coupon bug ("Apply coupon" throws a TypeError: error clicks, still open);
//  - tabs left open across a deploy fail to load code-split chunks (ChunkLoadError) and reload;
//  - the payment provider had an outage about 30 hours ago (checkout 500s and rage clicks);
//  - mobile visitors on slow networks get worse vitals, the home hero shifts the layout and search
//    is slow and janky everywhere.
import { randomBytes } from 'node:crypto';
import type { Ctx } from '../../src/engine/context';
import { RUM_LIMITS } from '../../src/shared/rum';
import { writeLogs } from '../../src/telemetry/logs/store';
import { rumAppByToken } from '../../src/telemetry/rum/apps';
import { ingestRumBatch } from '../../src/telemetry/rum/ingest';
import { rumBatchSchema } from '../../src/telemetry/rum/wire';
import type { LogInput } from '../../src/telemetry/types';

const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const TICK_MS = 5_000;
const LOG_CHUNK = 2_000;
const MAX_VIEWS = 12;

export const SHOP = 'https://shop.acme.example';
const CDN = 'https://cdn.acme.example';
const RECS = 'https://recs.acme.example';
const PAYGATE_JS = 'https://js.paygate.example/v3/checkout.js';
const FONT = 'https://fonts.acme.example/inter-var.woff2';
const VENDOR_HASH = '5e8a10c4';
const SDK = 'opsvorn-rum-js/1.0.0';

// ---------------------------------------------------------------- catalogue

export interface Product {
  id: number;
  name: string;
  price: number;
  category: string;
  description: string;
}

export const CATALOG: Product[] = [
  { id: 1001, name: 'Trail Runner 2', price: 129, category: 'Footwear', description: 'A light, grippy trail shoe with a rock plate and a roomy toe box for long days out.' },
  { id: 1002, name: 'Summit Rain Jacket', price: 189, category: 'Clothing', description: 'Three-layer waterproof shell with pit zips and a helmet-compatible hood.' },
  { id: 1003, name: 'Basecamp Tent 2P', price: 349, category: 'Camping', description: 'A freestanding two-person tent that pitches in minutes and shrugs off spring storms.' },
  { id: 1004, name: 'Alpine Daypack 24L', price: 99, category: 'Packs', description: 'A ventilated daypack with a hydration sleeve, hip-belt pockets and a rain cover.' },
  { id: 1005, name: 'Merino Crew Socks', price: 22, category: 'Clothing', description: 'Cushioned merino socks that stay warm when wet and never smell.' },
  { id: 1006, name: 'Ridge Trekking Poles', price: 119, category: 'Accessories', description: 'Carbon folding poles with cork grips and a quick-lock length adjuster.' },
  { id: 1007, name: 'Cascade Water Bottle', price: 29, category: 'Accessories', description: 'An insulated 750 ml steel bottle that keeps water cold for a full day.' },
  { id: 1008, name: 'Lumen Headlamp 400', price: 49, category: 'Accessories', description: 'A 400-lumen rechargeable headlamp with a red night mode and a lock switch.' },
];
const PRODUCT_WEIGHTS = [16, 11, 9, 10, 6, 5, 5, 7];
/** Products on the home page. */
export const FEATURED = [1001, 1003, 1004, 1008];
const QUERIES = ['tent', 'trail runner', 'rain jacket', 'backpack', 'headlamp', 'socks', 'trekking poles', 'water bottle', 'sleeping bag', 'trail'];

/** Products whose name or category contains a word of the query, the way the shop's search works. */
export function searchCatalog(query: string): Product[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return CATALOG.filter((p) => words.some((w) => p.name.toLowerCase().includes(w) || p.category.toLowerCase().includes(w)));
}

// ---------------------------------------------------------------- randomness

/** A small seeded PRNG (mulberry32) with the distributions the generator needs. */
export class Dice {
  private state: number;
  private spare: number | null = null;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  float(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }

  chance(p: number): boolean {
    return this.float() < p;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.float() * (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.float() * items.length)];
  }

  weighted<T>(items: readonly T[], weight: (item: T, index: number) => number): T {
    const total = items.reduce((sum, item, i) => sum + weight(item, i), 0);
    let r = this.float() * total;
    for (let i = 0; i < items.length; i++) {
      r -= weight(items[i], i);
      if (r < 0) return items[i];
    }
    return items[items.length - 1];
  }

  /** Standard normal (Box-Muller). */
  normal(): number {
    if (this.spare !== null) {
      const s = this.spare;
      this.spare = null;
      return s;
    }
    const u = 1 - this.float();
    const v = this.float();
    const r = Math.sqrt(-2 * Math.log(u));
    this.spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }

  /** Log-normal around `median`: most values close to it, with a long tail above. */
  logn(median: number, sigma: number): number {
    return median * Math.exp(sigma * this.normal());
  }

  poisson(mean: number): number {
    if (mean > 30) return Math.max(0, Math.round(mean + Math.sqrt(mean) * this.normal()));
    const limit = Math.exp(-mean);
    let k = 0;
    let p = 1;
    do {
      k++;
      p *= this.float();
    } while (p > limit);
    return k - 1;
  }
}

const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number) => Math.round(v);

// ---------------------------------------------------------------- visitors

type Family = 'chrome' | 'safari' | 'firefox';

interface Client {
  ua: string;
  weight: number;
  /** CPU slowness: 1 is a fast laptop. */
  speed: number;
  mobile: boolean;
  family: Family;
}

const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0';
const CLIENTS: Client[] = [
  { ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36`, weight: 27, speed: 1, mobile: false, family: 'chrome' },
  { ua: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${CHROME} Safari/537.36`, weight: 13, speed: 0.8, mobile: false, family: 'chrome' },
  { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', weight: 10, speed: 0.85, mobile: false, family: 'safari' },
  { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0', weight: 6, speed: 1.05, mobile: false, family: 'firefox' },
  { ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36 Edg/131.0.0.0`, weight: 5, speed: 1, mobile: false, family: 'chrome' },
  { ua: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', weight: 2, speed: 1, mobile: false, family: 'firefox' },
  { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', weight: 19, speed: 1.45, mobile: true, family: 'safari' },
  { ua: `Mozilla/5.0 (Linux; Android 14; Pixel 8) ${CHROME} Mobile Safari/537.36`, weight: 13, speed: 1.9, mobile: true, family: 'chrome' },
  { ua: `Mozilla/5.0 (Linux; Android 14; SM-A536B) ${CHROME} Mobile Safari/537.36`, weight: 5, speed: 2.4, mobile: true, family: 'chrome' },
  { ua: 'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', weight: 3, speed: 1.2, mobile: false, family: 'safari' },
];
/** What an Opsvorn browser check looks like to the SDK. */
const SYNTHETIC_CLIENT: Client = {
  ua: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36 opsvorn-synthetics/1.0`,
  weight: 0,
  speed: 0.9,
  mobile: false,
  family: 'chrome',
};

interface Country {
  code: string;
  weight: number;
  /** Network slowness: 1 is a good connection close to the CDN. */
  net: number;
  store: 'us' | 'eu' | 'intl';
}

const COUNTRIES: Country[] = [
  { code: 'US', weight: 32, net: 1, store: 'us' },
  { code: 'GB', weight: 9, net: 1.15, store: 'eu' },
  { code: 'DE', weight: 8, net: 1.2, store: 'eu' },
  { code: 'CA', weight: 6, net: 1.05, store: 'us' },
  { code: 'FR', weight: 5, net: 1.2, store: 'eu' },
  { code: 'IN', weight: 7, net: 2.1, store: 'intl' },
  { code: 'BR', weight: 5, net: 1.8, store: 'intl' },
  { code: 'AU', weight: 4, net: 1.7, store: 'intl' },
  { code: 'JP', weight: 4, net: 1.5, store: 'intl' },
  { code: 'NL', weight: 3, net: 1.15, store: 'eu' },
  { code: 'ES', weight: 3, net: 1.25, store: 'eu' },
  { code: 'SE', weight: 2, net: 1.2, store: 'eu' },
  { code: 'MX', weight: 3, net: 1.6, store: 'intl' },
  { code: 'NG', weight: 2, net: 2.4, store: 'intl' },
  { code: 'SG', weight: 2, net: 1.4, store: 'intl' },
];

interface User {
  id: string;
  name: string;
  email: string;
}

// Fictional customers. Real first/last pairs share an index, and the mix below never pairs them.
const FIRST = ['Ada', 'Grace', 'Alan', 'Katherine', 'Margaret', 'Edsger', 'Barbara', 'Donald', 'Frances', 'Radia', 'Hedy', 'Dennis', 'Annie', 'Claude', 'Mary', 'Niklaus', 'Leslie', 'Shafi', 'Evelyn', 'Joan', 'Lynn', 'Ivan', 'Jean', 'Sophie'];
const LAST = ['Lovelace', 'Hopper', 'Turing', 'Johnson', 'Hamilton', 'Dijkstra', 'Liskov', 'Knuth', 'Allen', 'Perlman', 'Lamarr', 'Ritchie', 'Easley', 'Shannon', 'Keller', 'Wirth', 'Lamport', 'Goldwasser', 'Boyd', 'Clarke', 'Conway', 'Sutherland', 'Bartik', 'Wilson'];
const USERS: User[] = Array.from({ length: 48 }, (_, i) => {
  const first = FIRST[i % FIRST.length];
  const last = LAST[(i * 7 + 5 + Math.floor(i / FIRST.length) * 11) % LAST.length];
  return { id: `u_${1001 + i}`, name: `${first} ${last}`, email: `${first}.${last}@example.com`.toLowerCase() };
});

const REFERRERS: Array<{ url?: string; weight: number; utm?: boolean }> = [
  { url: 'https://www.google.com/', weight: 45 },
  { weight: 30 },
  { url: 'https://www.bing.com/', weight: 6 },
  { url: 'https://l.instagram.com/', weight: 9 },
  { weight: 10, utm: true },
];

/** Sessions per hour of the day (UTC): about 300 a day. */
const HOURLY = [5, 4, 3, 3, 3, 4, 6, 9, 12, 14, 15, 15, 16, 18, 21, 23, 24, 23, 21, 19, 16, 12, 9, 7];

// ---------------------------------------------------------------- the shop's history

interface Release {
  version: string;
  at: number;
  hash: string;
}

interface World {
  releases: Release[];
  /** Payment provider outage [start, end]. */
  outage: [number, number];
}

function worldAt(now: number): World {
  const hour = (t: number) => Math.floor(t / HOUR) * HOUR;
  return {
    releases: [
      { version: '1.4.0', at: 0, hash: 'a41c9e07' },
      { version: '1.4.1', at: hour(now - 53 * HOUR) + 14 * MIN, hash: '7d02bf3a' },
      { version: '1.4.2', at: hour(now - 17 * HOUR) + 32 * MIN, hash: 'c93e15d4' },
    ],
    outage: [hour(now - 31 * HOUR) + 12 * MIN, hour(now - 29 * HOUR) + 40 * MIN],
  };
}

/** The release the shop serves now (the live demo shop reports it too). */
export const CURRENT_VERSION = '1.4.2';

const releaseAt = (w: World, t: number) => w.releases.filter((r) => r.at <= t).pop() ?? w.releases[0];

// ---------------------------------------------------------------- backend logs

export interface ShopApiCall {
  method: string;
  /** Path and query, e.g. /api/search?q=tent. */
  path: string;
  /** Route template, e.g. /api/products/:id. */
  route: string;
  status: number;
  durationMs: number;
  /** Request start (epoch ms). */
  at: number;
  traceId?: string | null;
  /** Checkout failed because the payment provider timed out (rather than erroring). */
  timeout?: boolean;
}

const SEARCH_SQL = 'select id, name, price from products where search_vector @@ plainto_tsquery($1) order by ts_rank(search_vector, plainto_tsquery($1)) desc limit 48';

/** The shop-api logs for one request: an access log plus the warnings and errors it caused. */
export function shopApiLogs(call: ShopApiCall): LogInput[] {
  const duration = round(call.durationMs);
  const end = round(call.at + call.durationMs);
  const traceId = call.traceId ?? null;
  const host = `shop-api-${1 + (traceId ? parseInt(traceId.slice(-4), 16) % 3 : 0)}`;
  const base = { service: 'shop-api', host, source: 'nodejs', env: 'prod', tags: { team: 'storefront' }, traceId, spanId: traceId ? hex(8) : null };
  const http = { method: call.method, route: call.route, path: call.path, status_code: call.status };
  const out: LogInput[] = [];
  if (call.route === '/api/search' && duration > 2000) {
    const query = new URL(call.path, SHOP).searchParams.get('q') ?? '';
    out.push({ ...base, timestamp: end - 3, status: 'warn', message: 'Slow search query', attributes: { http, search: { query }, db: { system: 'postgresql', statement: SEARCH_SQL, duration_ms: duration - 40 } } });
  }
  if (call.route === '/api/checkout' && call.status >= 500) {
    const message = call.timeout ? 'Payment authorization failed: paygate timed out after 3000 ms' : 'Payment authorization failed: paygate returned 502';
    out.push({
      ...base,
      timestamp: end - 2,
      status: 'error',
      message,
      attributes: {
        http,
        payment: { provider: 'paygate' },
        error: {
          kind: call.timeout ? 'TimeoutError' : 'PaymentProviderError',
          message,
          stack: `PaymentProviderError: ${message}\n    at authorize (/srv/shop-api/src/payments/paygate.ts:88:13)\n    at async placeOrder (/srv/shop-api/src/routes/checkout.ts:41:5)`,
        },
      },
    });
  }
  out.push({
    ...base,
    timestamp: end,
    status: call.status >= 500 ? 'error' : call.status >= 400 ? 'warn' : 'info',
    message: `${call.method} ${call.path} ${call.status} ${duration}ms`,
    attributes: { http, duration_ms: duration },
  });
  return out;
}

// ---------------------------------------------------------------- sessions

type RouteKind = 'home' | 'product' | 'search' | 'cart' | 'account';
type LoadingType = 'initial_load' | 'route_change';

interface Page {
  route: RouteKind;
  product?: Product;
  query?: string;
  utm?: boolean;
}

interface Emission {
  /** When the SDK would send it. */
  at: number;
  version: string;
  event: Record<string, unknown>;
}

interface PlannedSession {
  id: string;
  start: number;
  ua: string;
  country: string;
  synthetic: boolean;
  user?: User;
  /** When the visitor became known (Infinity while anonymous). */
  identifiedAt: number;
  context: Record<string, string>;
  emissions: Emission[];
  logs: LogInput[];
  sent: number;
  logsSent: number;
}

const PROFILES: Record<RouteKind, { dwell: number; inp: number; render: number }> = {
  home: { dwell: 14_000, inp: 95, render: 30 },
  product: { dwell: 26_000, inp: 110, render: 40 },
  search: { dwell: 18_000, inp: 260, render: 60 },
  cart: { dwell: 30_000, inp: 140, render: 35 },
  account: { dwell: 22_000, inp: 90, render: 25 },
};

const ENTRIES: Array<[RouteKind, number]> = [
  ['home', 52],
  ['product', 30],
  ['search', 12],
  ['account', 4],
  ['cart', 2],
];

const TRANSITIONS: Record<RouteKind, Array<[RouteKind | 'exit', number]>> = {
  home: [['product', 45], ['search', 20], ['cart', 6], ['account', 6], ['exit', 23]],
  product: [['product', 22], ['cart', 26], ['search', 10], ['home', 12], ['exit', 30]],
  search: [['product', 48], ['search', 16], ['home', 6], ['exit', 30]],
  cart: [['home', 14], ['account', 12], ['search', 8], ['exit', 66]],
  account: [['home', 30], ['cart', 25], ['exit', 45]],
};

/** Code-split chunk of each route (stale tabs fail to load them after a deploy). */
const CHUNKS: Record<RouteKind, number> = { home: 118, product: 412, search: 563, cart: 771, account: 905 };

interface ViewRef {
  id: string;
  ctx: { url: string; referrer?: string };
  clicked: boolean;
}

function urlOf(page: Page): string {
  switch (page.route) {
    case 'home':
      return `${SHOP}/${page.utm ? '?utm_source=newsletter&utm_campaign=summer-sale' : ''}`;
    case 'product':
      return `${SHOP}/products/${page.product!.id}`;
    case 'search':
      return page.query ? `${SHOP}/search?q=${encodeURIComponent(page.query)}` : `${SHOP}/search`;
    default:
      return `${SHOP}/${page.route}`;
  }
}

/** Plans one visit: every event the SDK would send, when it would send it, and the backend logs. */
function planSession(w: World, d: Dice, start: number, synthetic: boolean): PlannedSession {
  const client = synthetic ? SYNTHETIC_CLIENT : d.weighted(CLIENTS, (c) => c.weight);
  const country = synthetic ? COUNTRIES[0] : d.weighted(COUNTRIES, (c) => c.weight);
  const mobile = client.mobile;
  const net = country.net * (mobile ? 1.35 : 1) * d.logn(1, 0.25);
  const speed = client.speed * d.logn(1, 0.15);

  let rel = releaseAt(w, start);
  let stale = false;
  const previous = w.releases[w.releases.indexOf(rel) - 1];
  if (!synthetic && previous && d.chance(0.35 * Math.exp(-(start - rel.at) / (50 * MIN)))) {
    rel = previous;
    stale = true;
  }

  const s: PlannedSession = {
    id: hex(16),
    start,
    ua: client.ua,
    country: country.code,
    synthetic,
    identifiedAt: Infinity,
    context: synthetic ? { store: 'us' } : { ab_checkout: d.chance(0.5) ? 'v2' : 'control', store: country.store },
    emissions: [],
    logs: [],
    sent: 0,
    logsSent: 0,
  };
  const identify = (t: number) => {
    if (s.user) return;
    s.user = d.pick(USERS);
    s.identifiedAt = t;
  };
  if (!synthetic && d.chance(0.1)) identify(start);
  // Returning visitors may still have a cart in localStorage.
  let cart: Product[] = !synthetic && d.chance(0.12) ? [d.weighted(CATALOG, (_, i) => PRODUCT_WEIGHTS[i])] : [];
  const seen = new Set<string>();

  // ---- event helpers
  const emit = (v: ViewRef, ts: number, body: Record<string, unknown>, at = ts) =>
    s.emissions.push({ at: round(at), version: rel.version, event: { ts: round(ts), session_id: s.id, view_id: v.id, view: v.ctx, ...body } });
  const resource = (v: ViewRef, ts: number, type: string, url: string, duration: number, extra: { method?: string; status?: number; size?: number; traceId?: string; spanId?: string } = {}) => {
    const r: Record<string, unknown> = { type, url, duration: round(duration) };
    if (extra.method) r.method = extra.method;
    if (extra.status !== undefined) r.status = extra.status;
    if (extra.size) r.size = extra.size;
    if (extra.traceId) Object.assign(r, { trace_id: extra.traceId, span_id: extra.spanId });
    emit(v, ts, { type: 'resource', resource: r });
    return ts + duration;
  };
  // Images and scripts come from the browser cache the second time.
  const asset = (v: ViewRef, ts: number, type: string, url: string, duration: number, size: number) => {
    if (seen.has(url)) return resource(v, ts, type, url, d.logn(6, 0.6));
    seen.add(url);
    return resource(v, ts, type, url, duration, { size });
  };
  const error = (v: ViewRef, ts: number, e: { message: string; type?: string; stack?: string; source: string; handling?: string; resource?: Record<string, unknown> }) =>
    emit(v, ts, { type: 'error', error: e });
  const networkError = (v: ViewRef, ts: number, method: string, url: string, status: number, trace?: { trace_id: string; span_id: string }) =>
    error(v, ts, { message: `${method} ${url.split('?')[0]} failed: ${status || 'network error'}`, type: status ? 'HttpError' : 'NetworkError', source: 'network', resource: { method, url, status, ...trace } });
  /** A traced call to the shop's own API. Returns when it finished. */
  const api = (v: ViewRef, ts: number, method: string, path: string, route: string, status: number, duration: number, size: number, timeout = false) => {
    const traceId = hex(16);
    const spanId = hex(8);
    const end = resource(v, ts, 'fetch', `${SHOP}${path}`, duration, { method, status, size, traceId, spanId });
    if (status >= 500) networkError(v, end, method, `${SHOP}${path}`, status, { trace_id: traceId, span_id: spanId });
    s.logs.push(...shopApiLogs({ method, path, route, status, durationMs: duration, at: ts, traceId, timeout }));
    return end;
  };
  /** A click (or a burst of clicks on the same element). The SDK sends it a second after the last click. */
  const click = (v: ViewRef, times: number[], name: string, target: string, errorAt: number[] = []) => {
    const last = times[times.length - 1];
    const frustration: string[] = [];
    if (times.some((t, i) => i > 1 && t - times[i - 2] <= 1000)) frustration.push('rage_click');
    if (errorAt.some((t) => t >= times[0] && t <= last + 1000)) frustration.push('error_click');
    emit(v, times[0], { type: 'action', action: { type: 'click', name, target, count: times.length, frustration } }, last + 1000);
    v.clicked = true;
  };
  const custom = (v: ViewRef, ts: number, name: string, attributes?: Record<string, unknown>) =>
    emit(v, ts, { type: 'action', action: { type: 'custom', name }, ...(attributes ? { attributes } : {}) });
  const longTask = (v: ViewRef, ts: number, duration: number) => {
    emit(v, ts, { type: 'long_task', long_task: { duration: round(duration) } });
    return ts + duration;
  };

  // ---- navigation
  const pickProduct = (except?: Product, among: Product[] = CATALOG) => {
    const pool = among.filter((p) => p !== except);
    return pool.length ? d.weighted(pool, (p) => PRODUCT_WEIGHTS[CATALOG.indexOf(p)]) : d.pick(CATALOG);
  };
  const pickQuery = (except?: string) => d.pick(QUERIES.filter((q) => q !== except));
  const nextPage = (from: Page): Page | undefined => {
    if (synthetic) return from.route === 'home' ? { route: 'product', product: CATALOG[0] } : from.route === 'product' ? { route: 'cart' } : undefined;
    // The empty search form: type a query or give up.
    if (from.route === 'search' && !from.query) return d.chance(0.85) ? { route: 'search', query: pickQuery() } : undefined;
    let kind = d.weighted(TRANSITIONS[from.route], ([, weight]) => weight)[0];
    const results = from.route === 'search' && from.query ? searchCatalog(from.query) : CATALOG;
    if (kind === 'product' && !results.length) kind = d.chance(0.6) ? 'search' : 'exit';
    switch (kind) {
      case 'exit':
        return undefined;
      case 'product':
        return { route: 'product', product: pickProduct(from.product, from.route === 'home' ? CATALOG.filter((p) => FEATURED.includes(p.id)) : results) };
      case 'search':
        if (from.route === 'search') return { route: 'search', query: pickQuery(from.query) };
        if (from.route === 'home' && d.chance(0.35)) return { route: 'search', query: 'trail' };
        return { route: 'search' };
      default:
        return { route: kind };
    }
  };
  /** The link or button that leads from one page to the next, as the SDK names it. */
  const navAction = (from: Page, to: Page): { name: string; target: string } => {
    switch (to.route) {
      case 'product':
        return { name: `${to.product!.name} $${to.product!.price.toFixed(2)}`, target: 'a.card' };
      case 'cart':
        return { name: `Cart ${cart.length}`, target: 'a.cart-link' };
      case 'account':
        return { name: s.user ? s.user.name.split(' ')[0] : 'Sign in', target: 'a#account-link' };
      case 'home':
        return d.chance(0.5) ? { name: 'Acme Outfitters', target: 'a.brand' } : { name: 'Shop', target: 'a' };
      case 'search':
        if (from.route === 'search' && to.query) return { name: 'Search', target: 'button.btn.primary' };
        if (from.route === 'home' && to.query) return { name: 'Shop the sale', target: 'a.btn.primary' };
        return { name: 'Search', target: 'a' };
    }
  };

  // ---- one view: loading, interactions, the click that leaves it. Returns where to go next.
  const view = (page: Page, start: number, loadingType: LoadingType, referrer: string | undefined, last: boolean): { end: number; next?: Page; reload?: boolean } => {
    const v: ViewRef = { id: hex(8), ctx: { url: urlOf(page), ...(referrer ? { referrer } : {}) }, clicked: false };
    const initial = loadingType === 'initial_load';
    const profile = PROFILES[page.route];
    const finish = (end: number, loading: number, vitals: { ttfb?: number; fcp?: number; lcp?: number; cls?: number }) => {
      const inp = v.clicked ? round(clamp(d.logn(profile.inp * speed, 0.45), 16, 4000)) : undefined;
      const common = { type: 'view', loading_type: loadingType, loading_time: round(loading), ttfb: vitals.ttfb, fcp: vitals.fcp };
      emit(v, start, { ...common, active: true, time_spent: round(Math.min(loading + 50, end - start)) }, Math.min(start + loading + 50, end));
      emit(v, start, { ...common, active: false, time_spent: round(end - start), lcp: vitals.lcp, cls: vitals.cls, inp }, end);
    };

    // Document, styles and bundles on a full page load.
    let ttfb: number | undefined;
    let fcp: number | undefined;
    let contentAt = start + d.int(3, 25);
    if (initial) {
      ttfb = round(clamp(d.logn(150 * net, 0.45), 25, 8000));
      const at = start + ttfb;
      const cssEnd = asset(v, at + 8, 'css', `${SHOP}/app.${rel.hash}.css`, d.logn(90 * net, 0.5), 38_912);
      const vendorEnd = asset(v, at + 12, 'script', `${SHOP}/vendor.${VENDOR_HASH}.js`, d.logn(260 * net, 0.5), 421_337);
      const appEnd = asset(v, at + 14, 'script', `${SHOP}/app.${rel.hash}.js`, d.logn(180 * net, 0.5), 186_204);
      asset(v, cssEnd + 4, 'font', FONT, d.logn(120 * net, 0.5), 98_304);
      fcp = round(Math.max(ttfb + d.logn(420 * speed, 0.35), cssEnd - start + 16));
      contentAt = Math.max(vendorEnd, appEnd, start + fcp) + d.logn(110 * speed, 0.4);
    }

    // A tab opened before the last deploy asks for a chunk that no longer exists.
    if (!initial && stale && !synthetic && d.chance(0.5)) {
      const chunk = `${SHOP}/${CHUNKS[page.route]}.${rel.hash}.js`;
      const failed = resource(v, contentAt, 'script', chunk, d.logn(90 * net, 0.4), { status: 404, size: 312 });
      error(v, failed + 2, {
        message: `Loading chunk ${CHUNKS[page.route]} failed.\n(error: ${chunk})`,
        type: 'ChunkLoadError',
        stack: `ChunkLoadError: Loading chunk ${CHUNKS[page.route]} failed.\n(error: ${chunk})\n    at __webpack_require__.f.j (${SHOP}/app.${rel.hash}.js:1:10442)\n    at ${SHOP}/app.${rel.hash}.js:1:1312`,
        source: 'source',
        handling: 'unhandled',
      });
      const end = failed + d.logn(3000, 0.5);
      finish(end, failed + 100 - start, { cls: 0 });
      return { end, ...(d.chance(0.7) ? { next: page, reload: true } : {}) };
    }

    // ---- route content
    let ready: number;
    let lcpAt: number;
    let cls = d.chance(0.6) ? 0 : d.logn(0.015, 0.9);
    switch (page.route) {
      case 'home': {
        // The hero has no dimensions: everything below it jumps when it arrives.
        const heroEnd = asset(v, contentAt + 2, 'image', `${CDN}/img/hero-summer-2400.jpg`, d.logn(900 * net * (mobile ? 1.3 : 1), 0.45), 1_148_211);
        const apiEnd = api(v, contentAt + 4, 'GET', '/api/products?featured=1', '/api/products', 200, d.logn(110 * net, 0.4) + 20, 3_412);
        let thumbs = apiEnd;
        for (const id of FEATURED) thumbs = Math.max(thumbs, asset(v, apiEnd + d.int(8, 30), 'image', `${CDN}/img/p/${id}-320.webp`, d.logn(120 * net, 0.5), 18_000 + (id % 7) * 2_100));
        if (initial && mobile && d.chance(0.5)) longTask(v, contentAt + d.int(20, 120), 50 + d.logn(70 * speed, 0.5));
        if (client.family === 'chrome' && d.chance(0.015))
          error(v, heroEnd + d.int(50, 400), { message: 'ResizeObserver loop completed with undelivered notifications.', source: 'source', handling: 'unhandled' });
        ready = Math.max(heroEnd, thumbs) + d.logn(profile.render * speed, 0.4);
        lcpAt = heroEnd + d.int(12, 40);
        cls = mobile ? d.logn(0.12, 0.7) : d.logn(0.035, 0.8);
        break;
      }
      case 'product': {
        const p = page.product!;
        const apiEnd = api(v, contentAt + 3, 'GET', `/api/products/${p.id}`, '/api/products/:id', 200, d.logn(70 * net, 0.4) + 15, 1_204);
        // 1.4.1 shipped the original 2400px PNG instead of the resized WebP.
        const big = rel.version === '1.4.1';
        const imgEnd = big
          ? asset(v, apiEnd + d.int(6, 20), 'image', `${CDN}/img/p/${p.id}-2400.png`, d.logn(1700 * net * (mobile ? 1.3 : 1), 0.4), 2_310_448)
          : asset(v, apiEnd + d.int(6, 20), 'image', `${CDN}/img/p/${p.id}-1200.webp`, d.logn(260 * net, 0.45), 186_122);
        if (big) cls = d.logn(0.17, 0.45);
        // Recommendations come from another team's service (not traced: a different origin).
        const recsAt = apiEnd + d.int(10, 40);
        const recsUrl = `${RECS}/v2/recommendations?product=${p.id}`;
        const roll = d.float();
        const dropped = mobile ? 0.025 : 0.008;
        let recsEnd: number;
        if (roll < dropped + 0.012) {
          const status = roll < dropped ? 0 : 503;
          recsEnd = resource(v, recsAt, 'fetch', recsUrl, status ? d.logn(240 * net, 0.4) : d.logn(4000, 0.5), { method: 'GET', status });
          networkError(v, recsEnd, 'GET', recsUrl, status);
          error(v, recsEnd + 3, {
            message: 'Recommendations unavailable',
            type: 'Error',
            stack: `Error: Recommendations unavailable\n    at loadRecommendations (${SHOP}/app.${rel.hash}.js:2:9121)\n    at async renderProduct (${SHOP}/app.${rel.hash}.js:2:8410)`,
            source: 'custom',
            handling: 'handled',
          });
        } else {
          recsEnd = resource(v, recsAt, 'fetch', recsUrl, d.logn(160 * net, 0.5), { method: 'GET', status: 200, size: 2_048 });
        }
        if (d.chance(0.3)) longTask(v, apiEnd + d.int(5, 30), 50 + d.logn(85 * speed, 0.4));
        ready = Math.max(imgEnd, recsEnd) + d.logn(profile.render * speed, 0.4);
        lcpAt = imgEnd + d.int(10, 30);
        break;
      }
      case 'search': {
        if (!page.query) {
          ready = contentAt + d.logn(profile.render * speed, 0.4);
          lcpAt = ready;
          break;
        }
        const q = page.query;
        const apiEnd = api(v, contentAt + 3, 'GET', `/api/search?q=${encodeURIComponent(q)}`, '/api/search', 200, d.logn(1350, 0.35) + net * 60, 6_144);
        // Results are "ranked" on the main thread.
        let cursor = apiEnd + 2;
        for (let i = d.int(1, 3); i > 0; i--) cursor = longTask(v, cursor, 50 + d.logn(150 * speed, 0.35)) + d.int(1, 15);
        let images = cursor;
        for (const p of searchCatalog(q).slice(0, 6)) images = Math.max(images, asset(v, cursor + d.int(5, 25), 'image', `${CDN}/img/p/${p.id}-320.webp`, d.logn(120 * net, 0.5), 18_000 + (p.id % 7) * 2_100));
        ready = images + d.logn(profile.render * speed, 0.4);
        lcpAt = cursor + d.int(10, 30);
        break;
      }
      case 'cart': {
        const apiEnd = api(v, contentAt + 3, 'GET', '/api/cart', '/api/cart', 200, d.logn(60 * net, 0.4) + 10, 640);
        const payEnd = asset(v, contentAt + d.int(5, 15), 'script', PAYGATE_JS, d.logn(340 * net, 0.5), 96_512);
        if (d.chance(0.012)) error(v, payEnd + d.int(5, 60), { message: 'Script error.', source: 'source', handling: 'unhandled' });
        if (d.chance(0.015)) error(v, payEnd + 8000, { message: 'Payment widget failed to initialise: timeout after 8000ms', source: 'console', handling: 'handled' });
        ready = Math.max(apiEnd, payEnd) + d.logn(profile.render * speed, 0.4);
        lcpAt = apiEnd + d.int(10, 30);
        break;
      }
      case 'account': {
        const known = s.identifiedAt <= contentAt;
        const apiEnd = api(v, contentAt + 3, 'GET', '/api/me', '/api/me', known ? 200 : 401, d.logn(45 * net, 0.4) + 8, known ? 312 : 64);
        ready = apiEnd + d.logn(profile.render * speed, 0.4);
        lcpAt = ready;
        break;
      }
    }

    // ---- interactions, one after another
    let cursor = ready + d.logn(2500, 0.7);
    let busyUntil = ready;
    if (page.route === 'product' && (synthetic || d.chance(0.35))) {
      const p = page.product!;
      click(v, [cursor], 'Add to cart', 'button#add-to-cart.btn.primary');
      const end = api(v, cursor + 4, 'POST', '/api/cart', '/api/cart', 201, d.logn(90 * net, 0.4) + 10, 96);
      custom(v, end + 2, 'add_to_cart', { product: p.id, price: p.price });
      cart = [...cart, p];
      busyUntil = end;
      cursor = end + d.logn(3000, 0.6);
    }
    if (page.route === 'cart' && cart.length && !synthetic) {
      if (d.chance(0.3)) {
        // "Apply coupon" has thrown since 1.4.1: the coupon lookup returns null.
        const buggy = rel.version !== '1.4.0';
        const thrown = cursor + 1;
        click(v, [cursor], 'Apply coupon', 'button#apply-coupon.btn', buggy ? [thrown] : []);
        if (buggy) error(v, thrown, { ...couponError(client.family, rel.hash), source: 'source', handling: 'unhandled' });
        busyUntil = cursor + 50;
        cursor += d.logn(2500, 0.6);
      }
      if (d.chance(0.55)) {
        if (d.chance(0.7)) identify(cursor);
        const outage = cursor >= w.outage[0] && cursor <= w.outage[1];
        if (!d.chance(outage ? 0.72 : 0.04)) {
          click(v, [cursor], 'Checkout', 'button#checkout.btn.primary');
          const end = api(v, cursor + 4, 'POST', '/api/checkout', '/api/checkout', 200, d.logn(650 * net, 0.35) + 150, 220);
          custom(v, end + 2, 'checkout', { items: cart.length, value: cart.reduce((sum, p) => sum + p.price, 0) });
          cart = [];
          busyUntil = end;
        } else {
          // Nothing seems to happen, so some people hammer the button: every click is another request.
          const times = [cursor];
          if (d.chance(0.45)) for (let i = d.int(2, 5); i > 0; i--) times.push(times[times.length - 1] + d.int(150, 320));
          const errors: number[] = [];
          for (const t of times) {
            const end = api(v, t + 4, 'POST', '/api/checkout', '/api/checkout', 500, outage ? d.logn(3100, 0.08) : d.logn(600 * net, 0.4) + 200, 64, outage);
            error(v, end + 2, { message: 'Checkout failed: Payment provider unavailable', source: 'console', handling: 'handled' });
            errors.push(end);
            busyUntil = Math.max(busyUntil, end);
          }
          click(v, times, 'Checkout', 'button#checkout.btn.primary', errors);
        }
        cursor = busyUntil + d.logn(2500, 0.6);
      }
    }
    if (page.route === 'account' && !s.user && !synthetic && d.chance(0.55)) {
      click(v, [cursor], 'Sign in', 'button.btn.primary');
      custom(v, cursor + 5, 'sign_in');
      identify(cursor);
      busyUntil = cursor + 20;
      cursor += d.logn(2000, 0.6);
    }

    // ---- leave
    const dwell = synthetic ? d.int(1200, 2500) : clamp(d.logn(profile.dwell, 0.8), 1500, 600_000);
    const end = Math.max(start + dwell, busyUntil + d.int(400, 2500));
    const next = last ? undefined : nextPage(page);
    if (next) {
      const nav = navAction(page, next);
      click(v, [end - d.int(2, 8)], nav.name, nav.target);
      if (nav.target === 'button.btn.primary' && next.query) custom(v, end - 1, 'search', { query: next.query });
    }
    const lcp = initial ? round(Math.max(fcp ?? 0, lcpAt - start)) : undefined;
    finish(end, ready - start, { ttfb, fcp, lcp, cls: Math.round(clamp(cls, 0, 2) * 10_000) / 10_000 });
    return { end, next };
  };

  // ---- the visit
  const entryReferrer: (typeof REFERRERS)[number] = synthetic ? { weight: 1 } : d.weighted(REFERRERS, (r) => r.weight);
  const entry = synthetic ? 'home' : d.weighted(ENTRIES, ([, weight]) => weight)[0];
  let page: Page =
    entry === 'product'
      ? { route: 'product', product: pickProduct() }
      : entry === 'search'
        ? { route: 'search', query: pickQuery() }
        : { route: entry, ...(entry === 'home' && entryReferrer.utm ? { utm: true } : {}) };
  let t = start;
  let loadingType: LoadingType = 'initial_load';
  let referrer = entryReferrer.url;
  for (let i = 0; i < MAX_VIEWS; i++) {
    const res = view(page, t, loadingType, referrer, i === MAX_VIEWS - 1);
    if (!res.next) break;
    if (res.reload) {
      // A reload picks up the current release.
      t = res.end + d.int(600, 2500);
      loadingType = 'initial_load';
      rel = releaseAt(w, t);
      stale = false;
    } else {
      t = res.end + 1;
      loadingType = 'route_change';
      referrer = urlOf(page);
    }
    page = res.next;
  }

  s.emissions.sort((a, b) => a.at - b.at);
  s.logs.sort((a, b) => a.timestamp - b.timestamp);
  return s;
}

function couponError(family: Family, hash: string): { message: string; type: string; stack: string } {
  const file = `${SHOP}/app.${hash}.js`;
  switch (family) {
    case 'safari':
      return { type: 'TypeError', message: "null is not an object (evaluating 'coupon.percent')", stack: `@${file}:2:18240\ndispatchEvent@[native code]` };
    case 'firefox':
      return { type: 'TypeError', message: 'coupon is null', stack: `cartPage/<@${file}:2:18234\n` };
    default:
      return { type: 'TypeError', message: "Cannot read properties of null (reading 'percent')", stack: `TypeError: Cannot read properties of null (reading 'percent')\n    at HTMLButtonElement.<anonymous> (${file}:2:18234)` };
  }
}

// ---------------------------------------------------------------- ingestion

export interface ShopTrafficOptions {
  /** Client token of the RUM application the traffic belongs to. */
  token: string;
  /** Days of history to backfill (default 3). */
  days?: number;
  /** Live sessions relative to the usual daily curve (default 1: about 300 a day). */
  rate?: number;
  seed?: number;
  log?: (message: string) => void;
}

export interface ShopTrafficStats {
  sessions: number;
  events: number;
  rejected: number;
  logs: number;
}

/** Backfills the shop's history, then keeps simulating visitors until stopped. */
export class ShopTraffic {
  readonly stats: ShopTrafficStats = { sessions: 0, events: 0, rejected: 0, logs: 0 };
  private readonly world: World;
  private readonly dice: Dice;
  private readonly days: number;
  private readonly rate: number;
  private pending: PlannedSession[] = [];
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private nextSynthetic: number;
  private warned = false;

  constructor(
    private readonly ctx: Ctx,
    private readonly opts: ShopTrafficOptions,
  ) {
    const now = Date.now();
    this.world = worldAt(now);
    this.dice = new Dice(opts.seed ?? 20_261_211);
    this.days = opts.days ?? 3;
    this.rate = opts.rate ?? 1;
    this.nextSynthetic = Math.ceil(now / (3 * HOUR)) * 3 * HOUR + 7 * MIN;
  }

  /** Ingests every session of the last `days` days that has already happened (oldest first). */
  async backfill(onProgress?: (done: number, total: number) => void): Promise<void> {
    const now = Date.now();
    const sessions: PlannedSession[] = [];
    for (let h = Math.floor((now - this.days * DAY) / HOUR) * HOUR; h < now; h += HOUR) {
      const hour = new Date(h).getUTCHours();
      for (let i = this.dice.poisson(HOURLY[hour] * this.rate); i > 0; i--) {
        const start = h + this.dice.float() * HOUR;
        if (start < now - 60_000) sessions.push(planSession(this.world, this.dice, start, false));
      }
      if (hour % 3 === 0 && h + 7 * MIN < now) sessions.push(planSession(this.world, this.dice, h + 7 * MIN, true));
    }
    sessions.sort((a, b) => a.start - b.start);
    const logs: LogInput[] = [];
    const maxAgeMs = (this.days + 1) * DAY;
    for (const [i, s] of sessions.entries()) {
      await this.send(s, now, logs, maxAgeMs);
      if (logs.length >= LOG_CHUNK) await this.flushLogs(logs);
      if (s.sent < s.emissions.length || s.logsSent < s.logs.length) this.pending.push(s);
      if (onProgress && (i % 100 === 99 || i === sessions.length - 1)) onProgress(i + 1, sessions.length);
    }
    await this.flushLogs(logs);
  }

  /** Starts the live trickle: new visitors every few seconds and the rest of in-progress visits. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.tick()
        .catch((err: unknown) => this.opts.log?.(`RUM traffic failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          this.running = null;
        });
    }, TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running;
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    const mean = (HOURLY[new Date(now).getUTCHours()] * this.rate * TICK_MS) / HOUR;
    for (let i = this.dice.poisson(mean); i > 0; i--) this.pending.push(planSession(this.world, this.dice, now - this.dice.float() * TICK_MS, false));
    if (now >= this.nextSynthetic) {
      this.pending.push(planSession(this.world, this.dice, now, true));
      this.nextSynthetic += 3 * HOUR;
    }
    const logs: LogInput[] = [];
    for (const s of this.pending) await this.send(s, now, logs);
    this.pending = this.pending.filter((s) => s.sent < s.emissions.length || s.logsSent < s.logs.length);
    await this.flushLogs(logs);
  }

  /** Sends what the session's SDK would have sent by `now`. */
  private async send(s: PlannedSession, now: number, logs: LogInput[], maxAgeMs: number = RUM_LIMITS.maxEventAgeMs): Promise<void> {
    const first = s.sent === 0;
    while (s.logsSent < s.logs.length && s.logs[s.logsSent].timestamp <= now) logs.push(s.logs[s.logsSent++]);
    const due: Emission[] = [];
    while (s.sent < s.emissions.length && s.emissions[s.sent].at <= now) due.push(s.emissions[s.sent++]);
    if (!due.length) return;
    if (first) this.stats.sessions++;
    const app = await rumAppByToken(this.ctx, this.opts.token);
    if (!app) throw new Error('the RUM application no longer exists');
    // One batch per release (a reload after a ChunkLoadError switches versions), 500 events at most.
    for (let i = 0; i < due.length; ) {
      const version = due[i].version;
      const events: unknown[] = [];
      while (i < due.length && due[i].version === version && events.length < RUM_LIMITS.batchEvents) events.push(due[i++].event);
      const batch = rumBatchSchema.parse({
        sdk: SDK,
        service: 'shop-web',
        env: 'prod',
        version,
        ...(s.user && s.identifiedAt <= now ? { user: s.user } : {}),
        context: s.context,
        ...(s.synthetic ? { synthetic: true } : {}),
        events,
      });
      const res = await ingestRumBatch(this.ctx, app, batch, { userAgent: s.ua, country: s.country, now, maxAgeMs });
      this.stats.events += res.accepted;
      this.stats.rejected += res.rejected;
      if (res.rejected && !this.warned) {
        this.warned = true;
        this.opts.log?.(`RUM traffic: ${res.rejected} invalid events (${res.errors?.join('; ') ?? 'no details'})`);
      }
    }
  }

  private async flushLogs(logs: LogInput[]): Promise<void> {
    while (logs.length) {
      const chunk = logs.splice(0, LOG_CHUNK);
      const res = await writeLogs(this.ctx, chunk);
      this.stats.logs += res.accepted;
    }
  }
}
