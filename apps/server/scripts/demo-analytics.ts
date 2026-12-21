// Product analytics demo data: 5,000 shoppers of the Acme outdoor shop over 30 days, recorded the way
// a real store sends them. The web shop sends analytics.js page and track calls, the iOS app sends
// analytics-swift screen calls, and the order service sends analytics-node events. Identify calls
// merge anonymous browsing into a customer when they sign up or log in on another device.
//
// The data tells these stories:
// - Web 1.42.0 (day -6, 07:10 UTC) made payment confirmation poll the order API. Confirmations
//   slowed to 3-12 s and often timed out until the 1.42.1 hotfix 14 hours later. The checkout funnel
//   dips that day, and "Why did they drop?" points at the version, the slow
//   POST /api/checkout/confirm and the confirmation timeout.
// - The one-page checkout experiment (50/50 since day -14) wins with a significant lift.
// - The winter sale newsletter goes out 75 minutes before the demo starts and runs into the card
//   processor outage 34 minutes before it. "Checkout conversion" pages the checkout on-call and
//   "Payment errors spiking" notifies the ops channel.
// - checkout 2.15.0 (coupon engine v2) breaks some coupon redemptions, and web 1.43.0 throws the
//   'price' TypeError on a few product pages (the same release the RUM demo shows).
// - Live, more sale shoppers (still hitting the outage) start visits every 20 seconds, and each of
//   their calls is sent when it happens.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import { patchEventDef, patchPropDef } from '../src/telemetry/analytics/defs';
import { ingestMessages } from '../src/telemetry/analytics/ingest';
import { createMonitor, evaluateMonitor, type MonitorInput } from '../src/telemetry/analytics/monitors';
import { createSaved, type SavedInput } from '../src/telemetry/analytics/saved';
import type { MessageType, NormalizedMessage } from '../src/telemetry/analytics/segment';
import { createSegment, snapshotSegments, type SegmentInput } from '../src/telemetry/analytics/segments';
import { createSource } from '../src/telemetry/analytics/sources';
import { jsonParam, query } from '../src/telemetry/analytics/sqlutil';
import type { AnalyticsMonitor, MonitorState } from '../src/telemetry/analytics/types';
import { parseUserAgent } from '../src/telemetry/rum/ua';
import type { DemoKit, DemoPillar, DemoSeed } from './demo-kit';
import { DAY, ENV, HOUR, MINUTE, Random, seeded, storyFor, type Story } from './demo-shop';

const SECOND = 1000;
export const SHOP = 'https://shop.acme.example';
const WEB_SOURCE = 'Acme Shop (web)';
const WINDOW = 30 * DAY;
const LIVE_EVERY = 20 * SECOND;
const SEND_EVERY = 2 * SECOND;
const EXISTING_SHARE = 0.4;
const FIRST_ORDER_ID = 48210;
const PEOPLE = 5000;

// ------------------------------------------------------------------ helpers

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/°/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Picks items with the given relative weights. */
class Weighted<T> {
  private readonly cum: number[] = [];
  private readonly total: number;
  constructor(private readonly items: ReadonlyArray<readonly [T, number]>) {
    let total = 0;
    for (const [, w] of items) this.cum.push((total += w));
    this.total = total;
  }
  pick(r: Random): T {
    const x = r.next() * this.total;
    let lo = 0;
    let hi = this.cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.cum[mid]! > x) hi = mid;
      else lo = mid + 1;
    }
    return this.items[lo]![0];
  }
}

const uuid = (r: Random) => `${r.hex(8)}-${r.hex(4)}-4${r.hex(3)}-${'89ab'[r.int(0, 3)]}${r.hex(3)}-${r.hex(12)}`;
/** Exponentially distributed delay with the given mean. */
const exp = (r: Random, mean: number) => -Math.log(1 - r.next()) * mean;
const round2 = (n: number) => Math.round(n * 100) / 100;
const dayStart = (t: number) => Math.floor(t / DAY) * DAY;
const iso = (t: number) => new Date(t).toISOString();
const fmt = (n: number) => n.toLocaleString('en-US');

// ------------------------------------------------------------------ the shop

interface Product {
  id: string;
  sku: string;
  name: string;
  slug: string;
  category: string;
  price: number;
  winter: boolean;
}

const CATALOG: Array<[string, string, number, boolean]> = [
  ['Summit 45L Backpack', 'Backpacks', 189, false],
  ['Featherlight 2P Tent', 'Tents', 349, false],
  ['Trailblazer Hiking Boots', 'Footwear', 179, false],
  ['Alpine Down Jacket', 'Apparel', 279, true],
  ['Ridge Trekking Poles', 'Accessories', 89, false],
  ['Canyon Water Filter', 'Camp Kitchen', 49, false],
  ['Basecamp 15°F Sleeping Bag', 'Sleeping', 229, true],
  ['Merino Base Layer Crew', 'Apparel', 79, true],
  ['Beacon 400 Headlamp', 'Accessories', 39, false],
  ['Insulated Bottle 1L', 'Camp Kitchen', 29, false],
  ['Storm Shell Rain Jacket', 'Apparel', 199, false],
  ['Camp Stove Duo', 'Camp Kitchen', 119, false],
  ['Expedition 4-Season Tent', 'Tents', 529, true],
  ['Trail Runner GTX', 'Footwear', 139, false],
  ['Daypack 22L', 'Backpacks', 99, false],
  ['Powder 25 Snowshoes', 'Winter', 249, true],
  ['Thermal Insulated Gloves', 'Apparel', 59, true],
  ['Ultralight Camp Chair', 'Camp Furniture', 119, false],
];

const PRODUCTS: Product[] = CATALOG.map(([name, category, price, winter], i) => ({
  id: `prod_${1001 + i}`,
  sku: `ACM-${category.slice(0, 3).toUpperCase()}-${1001 + i}`,
  name,
  slug: slugify(name),
  category,
  price,
  winter,
}));

// Popularity follows a Zipf curve over the catalog order.
const popular = (list: Product[]) => new Weighted(list.map((p) => [p, 1 / (PRODUCTS.indexOf(p) + 1) ** 0.9] as const));
const ANY_PRODUCT = popular(PRODUCTS);
const WINTER_PRODUCTS = popular(PRODUCTS.filter((p) => p.winter));
const BY_CATEGORY = new Map([...new Set(PRODUCTS.map((p) => p.category))].map((c) => [c, popular(PRODUCTS.filter((p) => p.category === c))]));

const productProps = (p: Product) => ({ product_id: p.id, sku: p.sku, name: p.name, category: p.category, price: p.price, currency: 'USD' });

interface Search {
  query: string;
  category: string | null;
  results: number;
}

const SEARCHES = new Weighted<Search>(
  (
    [
      ['tent', 'Tents', 12, 14],
      ['backpack', 'Backpacks', 9, 10],
      ['hiking boots', 'Footwear', 7, 9],
      ['down jacket', 'Apparel', 5, 8],
      ['sleeping bag', 'Sleeping', 4, 7],
      ['rain jacket', 'Apparel', 6, 6],
      ['headlamp', 'Accessories', 3, 5],
      ['gloves', 'Apparel', 8, 5],
      ['snowshoes', 'Winter', 2, 4],
      ['camp stove', 'Camp Kitchen', 3, 4],
      ['merino', 'Apparel', 4, 4],
      ['trekking poles', 'Accessories', 2, 3],
      ['water filter', 'Camp Kitchen', 2, 3],
      ['crampons', null, 0, 2],
      ['avalanche beacon', null, 0, 2],
    ] as Array<[string, string | null, number, number]>
  ).map(([q, category, results, w]) => [{ query: q, category, results }, w] as const),
);

interface Country {
  code: string;
  /** UTC offset in hours, for the local time of day. */
  offset: number;
  locale: string;
  tz: string;
}

const COUNTRIES = new Weighted<Country>(
  (
    [
      ['US', -5, 24, 'en-US', 'America/New_York'],
      ['US', -8, 16, 'en-US', 'America/Los_Angeles'],
      ['CA', -5, 7, 'en-CA', 'America/Toronto'],
      ['GB', 0, 12, 'en-GB', 'Europe/London'],
      ['DE', 1, 10, 'de-DE', 'Europe/Berlin'],
      ['FR', 1, 6, 'fr-FR', 'Europe/Paris'],
      ['NL', 1, 4, 'nl-NL', 'Europe/Amsterdam'],
      ['SE', 1, 3, 'sv-SE', 'Europe/Stockholm'],
      ['AU', 10, 5, 'en-AU', 'Australia/Sydney'],
      ['JP', 9, 3, 'ja-JP', 'Asia/Tokyo'],
      ['BR', -3, 4, 'pt-BR', 'America/Sao_Paulo'],
      ['IN', 5.5, 4, 'en-IN', 'Asia/Kolkata'],
      ['IE', 0, 2, 'en-IE', 'Europe/Dublin'],
    ] as Array<[string, number, number, string, string]>
  ).map(([code, offset, w, locale, tz]) => [{ code, offset, locale, tz }, w] as const),
);

// Relative traffic by local hour of day.
const HOURLY = [0.25, 0.15, 0.1, 0.08, 0.08, 0.12, 0.25, 0.45, 0.65, 0.8, 0.9, 0.95, 1.0, 0.95, 0.9, 0.9, 0.95, 1.05, 1.2, 1.4, 1.5, 1.35, 0.95, 0.55];

/** A visit time in [lo, hi) that follows the shopper's local daily rhythm (busier evenings and weekends). */
function visitAt(r: Random, c: Country, lo: number, hi: number): number {
  let t = lo;
  for (let i = 0; i < 40; i++) {
    t = lo + r.next() * (hi - lo);
    const local = new Date(t + c.offset * HOUR);
    const weekend = local.getUTCDay() === 0 || local.getUTCDay() === 6;
    if (r.next() * 1.875 < HOURLY[local.getUTCHours()]! * (weekend ? 1.25 : 1)) return t;
  }
  return t;
}

const FIRST_NAMES = [
  'Olivia', 'Liam', 'Emma', 'Noah', 'Ava', 'Lucas', 'Mia', 'Ethan', 'Sofia', 'Mateo', 'Amelia', 'Leo', 'Harper', 'Oliver', 'Chloe',
  'Elijah', 'Hannah', 'James', 'Zoe', 'Henry', 'Nora', 'Kai', 'Lena', 'Felix', 'Maya', 'Hugo', 'Clara', 'Jonas', 'Ines', 'Arjun',
  'Priya', 'Kenji', 'Yuki', 'Rafael', 'Camila', 'Diego', 'Freya', 'Erik', 'Astrid', 'Ivy', 'Aisha', 'Omar', 'Lucy', 'Samuel', 'Isla',
  'Finn', 'Ruby', 'Theo', 'Elena', 'Marco',
];
const LAST_NAMES = [
  'Smith', 'Johnson', 'Garcia', 'Brown', 'Miller', 'Davis', 'Martinez', 'Wilson', 'Anderson', 'Taylor', 'Thomas', 'Moore', 'Jackson',
  'White', 'Harris', 'Clark', 'Lewis', 'Walker', 'Young', 'King', 'Wright', 'Scott', 'Green', 'Baker', 'Adams', 'Nelson', 'Hill',
  'Campbell', 'Mitchell', 'Roberts', 'Muller', 'Schmidt', 'Schneider', 'Fischer', 'Weber', 'Dubois', 'Martin', 'Bernard', 'Jansen',
  'de Vries', 'Lindqvist', 'Andersson', 'Tanaka', 'Suzuki', 'Sato', 'Silva', 'Santos', 'Patel', 'Sharma', 'Murphy',
];

const UA = {
  chromeWin: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  chromeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  firefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  iosSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  samsung:
    'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  chromeIos:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
};

type DeviceClass = 'desktop' | 'mobile' | 'tablet';

interface Agent {
  cls: DeviceClass;
  browser: string;
  os: string;
  device: string;
  iosSafari: boolean;
}

function agent(ua: string, cls: DeviceClass): Agent {
  const p = parseUserAgent(ua);
  return { cls, browser: p.browser, os: p.os, device: p.device === 'other' ? cls : p.device, iosSafari: ua === UA.iosSafari };
}

const AGENTS: Record<DeviceClass, Weighted<Agent>> = {
  desktop: new Weighted([
    [agent(UA.chromeWin, 'desktop'), 0.42],
    [agent(UA.chromeMac, 'desktop'), 0.22],
    [agent(UA.safariMac, 'desktop'), 0.16],
    [agent(UA.edge, 'desktop'), 0.12],
    [agent(UA.firefox, 'desktop'), 0.08],
  ]),
  mobile: new Weighted([
    [agent(UA.iosSafari, 'mobile'), 0.5],
    [agent(UA.chromeAndroid, 'mobile'), 0.32],
    [agent(UA.samsung, 'mobile'), 0.1],
    [agent(UA.chromeIos, 'mobile'), 0.08],
  ]),
  tablet: new Weighted([[agent(UA.ipad, 'tablet'), 1]]),
};
const CLASSES = new Weighted<DeviceClass>([
  ['desktop', 0.5],
  ['mobile', 0.44],
  ['tablet', 0.06],
]);
const IPHONES = ['iPhone15,4', 'iPhone16,1', 'iPhone16,2', 'iPhone17,3', 'iPhone14,5', 'iPhone14,7'];

interface Utm {
  source: string;
  medium: string;
  campaign: string;
}

interface Channel {
  key: string;
  kind: 'direct' | 'organic' | 'cpc' | 'social' | 'referral' | 'email';
  referrer: string | null;
  utm: Utm | null;
  bounce: number;
}

const DIRECT: Channel = { key: 'direct', kind: 'direct', referrer: null, utm: null, bounce: 0.27 };
const GOOGLE: Channel = { key: 'google', kind: 'organic', referrer: 'https://www.google.com/', utm: null, bounce: 0.25 };
const INSTAGRAM: Channel = {
  key: 'instagram',
  kind: 'social',
  referrer: 'https://l.instagram.com/',
  utm: { source: 'instagram', medium: 'social', campaign: 'winter_drop' },
  bounce: 0.4,
};
const CHANNELS = new Weighted<Channel>([
  [DIRECT, 22],
  [GOOGLE, 28],
  [
    {
      key: 'google_cpc',
      kind: 'cpc',
      referrer: 'https://www.google.com/',
      utm: { source: 'google', medium: 'cpc', campaign: 'winter_gear' },
      bounce: 0.3,
    },
    14,
  ],
  [INSTAGRAM, 12],
  [{ key: 'outdoorgearlab', kind: 'referral', referrer: 'https://outdoorgearlab.example/best-tents', utm: null, bounce: 0.22 }, 8],
  [
    {
      key: 'facebook',
      kind: 'social',
      referrer: 'https://l.facebook.com/',
      utm: { source: 'facebook', medium: 'social', campaign: 'winter_drop' },
      bounce: 0.38,
    },
    6,
  ],
  [{ key: 'bing', kind: 'organic', referrer: 'https://www.bing.com/', utm: null, bounce: 0.26 }, 4],
  [{ key: 'reddit', kind: 'referral', referrer: 'https://www.reddit.com/r/CampingGear/', utm: null, bounce: 0.33 }, 4],
  [{ key: 'youtube', kind: 'referral', referrer: 'https://www.youtube.com/', utm: null, bounce: 0.3 }, 2],
]);
const RETURNING = new Weighted<Channel>([
  [DIRECT, 55],
  [GOOGLE, 25],
  [INSTAGRAM, 20],
]);
const WINTER_SALE: Channel = {
  key: 'winter_sale',
  kind: 'email',
  referrer: null,
  utm: { source: 'newsletter', medium: 'email', campaign: 'winter_sale' },
  bounce: 0.15,
};
const WEEKLY_PICKS: Channel = {
  key: 'weekly_picks',
  kind: 'email',
  referrer: null,
  utm: { source: 'newsletter', medium: 'email', campaign: 'weekly_picks' },
  bounce: 0.3,
};

interface Landing {
  path: string;
  title: string;
  product?: Product;
}

const HOME: Landing = { path: '/', title: 'Outdoor gear for every season' };
const productPage = (p: Product): Landing => ({ path: `/products/${p.slug}`, title: p.name, product: p });

function landingFor(r: Random, ch: Channel): Landing {
  const x = r.next();
  switch (ch.kind) {
    case 'direct':
      return x < 0.6 ? HOME : x < 0.85 ? productPage(ANY_PRODUCT.pick(r)) : { path: '/collections/new-arrivals', title: 'New arrivals' };
    case 'organic': {
      if (x < 0.55) return productPage(ANY_PRODUCT.pick(r));
      if (x < 0.8) return HOME;
      const category = ANY_PRODUCT.pick(r).category;
      return { path: `/collections/${slugify(category)}`, title: category };
    }
    case 'cpc':
      return { path: '/collections/winter-gear', title: 'Winter gear' };
    case 'social':
      return productPage(WINTER_PRODUCTS.pick(r));
    case 'referral':
      return productPage((ch.key === 'outdoorgearlab' ? BY_CATEGORY.get('Tents')! : ANY_PRODUCT).pick(r));
    case 'email':
      return ch === WINTER_SALE
        ? { path: '/collections/winter-sale', title: 'Winter Sale: 20% off cold-weather gear' }
        : { path: '/collections/weekly-picks', title: 'Weekly picks' };
  }
}

const SIGNUP_METHODS = new Weighted<string>([
  ['email', 0.6],
  ['google', 0.3],
  ['apple', 0.1],
]);
const PAYMENT_METHODS = new Weighted<string>([
  ['card', 0.7],
  ['paypal', 0.18],
  ['apple_pay', 0.12],
]);
const WINTER20 = { code: 'WINTER20', pct: 0.2 };
const WELCOME10 = { code: 'WELCOME10', pct: 0.1 };

interface Failure {
  error: string;
  step: 'coupon' | 'payment' | 'confirmation';
  /** Chance the shopper tries again. */
  retry: number;
}

const COUPON_BUG: Failure = { error: 'Something went wrong applying your coupon', step: 'coupon', retry: 0.5 };
const CARD_TIMEOUT: Failure = { error: 'Card processor timed out (502)', step: 'payment', retry: 0.3 };
const CONFIRM_TIMEOUT: Failure = { error: 'TimeoutError: Payment confirmation timed out after 10000 ms', step: 'confirmation', retry: 0.25 };
const DECLINED: Failure = { error: 'Your card was declined', step: 'payment', retry: 0.5 };
const PRICE_ERROR = "TypeError: Cannot read properties of undefined (reading 'price')";
const VARIANT_ERROR = "TypeError: Cannot read properties of undefined (reading 'variant')";

const WEB_LIBRARY = { name: 'analytics.js', version: 'npm:next-1.72.0' };
const SERVER_CONTEXT = { library: { name: 'analytics-node', version: '2.1.0' } };

interface Club {
  id: string;
  name: string;
  kind: 'hiking' | 'climbing' | 'running';
  members: number;
}

// ------------------------------------------------------------------ shoppers

interface Device {
  anonymousId: string;
  agent: Agent;
  /** Signed in on this device (analytics.js remembers the user id). */
  linked: boolean;
  /** An identify call was sent from this device. */
  identified: boolean;
}

interface App {
  model: string;
  /** How long after a release this shopper updates the app. */
  lag: number;
  /** Share of the shopper's visits made in the app. */
  share: number;
  identified: boolean;
  anonymousId: string;
}

interface Person {
  userId: string;
  name: string;
  email: string;
  country: Country;
  existing: boolean;
  createdAt: number | null;
  identifiedAt: number | null;
  plan: 'free' | 'pro';
  variant: 'control' | 'one_page';
  primary: Device;
  second: Device | null;
  ios: App | null;
  club: Club | null;
  groupSent: boolean;
  lastEnd: number;
  saleRecipient: boolean;
  saleClicked: boolean;
}

interface Visit {
  at: number;
  channel: Channel;
}

interface Release {
  at: number;
  version: string;
  build: string;
}

export interface NewsletterSend {
  at: number;
  channel: Channel;
  rate: number;
  delay: number;
  recipients: number;
}

export interface PerfRow {
  session_id: string;
  lcp: number;
  inp: number;
  slow: Array<{ name: string; ms: number }>;
  errors: number;
  top_error: string | null;
}

export interface AcmeData {
  web: NormalizedMessage[];
  ios: NormalizedMessage[];
  /** Server-side events (orders, upgrades): user id only, no session. */
  backend: NormalizedMessage[];
  /** Performance of each web session, as Vigil RUM would record it. */
  perf: PerfRow[];
  stats: { sessions: number; iosSessions: number; checkouts: number; orders: number; revenue: number };
}

interface SessInit {
  person: Person;
  sessionId: string;
  t: number;
  anonymousId: string;
  userId: string | null;
  browser: string | null;
  os: string;
  device: string;
  version: string;
  referrer: string | null;
  context: Record<string, unknown>;
  /** The browser of a web session; null in the iOS app. */
  agent: Agent | null;
  live: boolean;
}

/** One visit: collects the calls the shopper's device and the backend send. */
class Sess {
  readonly msgs: NormalizedMessage[] = [];
  readonly backend: NormalizedMessage[] = [];
  readonly slow: Array<{ name: string; ms: number }> = [];
  readonly cart: Array<{ product: Product; quantity: number }> = [];
  errors = 0;
  topError: string | null = null;
  t: number;
  userId: string | null;
  private path: string | null = null;
  private url: string | null = null;

  constructor(
    private readonly r: Random,
    readonly o: SessInit,
  ) {
    this.t = o.t;
    this.userId = o.userId;
  }

  get ios(): boolean {
    return this.o.agent === null;
  }

  wait(min: number, max: number): void {
    this.t += this.r.between(min, max);
  }

  /** Time spent on a page before moving on. */
  dwell(): void {
    this.t += Math.min(Math.max(this.r.lat(28_000, 0.7), 3_000), 300_000);
  }

  private emit(type: MessageType, name: string | null, properties: Record<string, unknown>, extra: Partial<NormalizedMessage> = {}): void {
    const o = this.o;
    this.msgs.push({
      type,
      name,
      userId: this.userId,
      anonymousId: o.anonymousId,
      previousId: null,
      groupId: null,
      traits: null,
      properties,
      context: o.context,
      ts: Math.round(this.t),
      messageId: o.live ? uuid(this.r) : null,
      dedupKey: null,
      sessionId: o.sessionId,
      page: this.path,
      url: this.url,
      referrer: o.referrer,
      browser: o.browser,
      os: o.os,
      device: o.device,
      country: o.person.country.code,
      version: o.version,
      ...extra,
    });
  }

  pageview(path: string, title: string, search = '', utm: Utm | null = null): void {
    const full = `${title} — Acme Shop`;
    this.path = path;
    this.url = `${SHOP}${path}${search}`;
    const props: Record<string, unknown> = { path, title: full, url: this.url };
    if (search) props.search = search;
    if (this.o.referrer) props.referrer = this.o.referrer;
    let context: Record<string, unknown> = { ...this.o.context, page: { title: full } };
    if (utm) {
      Object.assign(props, { utm_source: utm.source, utm_medium: utm.medium, utm_campaign: utm.campaign });
      context = { ...context, campaign: { name: utm.campaign, source: utm.source, medium: utm.medium } };
    }
    this.emit('page', '$pageview', props, { context });
  }

  screen(name: string, properties: Record<string, unknown> = {}): void {
    this.emit('screen', '$screen', { name, ...properties }, { page: name });
  }

  track(name: string, properties: Record<string, unknown>): void {
    this.emit('track', name, properties);
  }

  identify(traits: Record<string, unknown>): void {
    this.userId = this.o.person.userId;
    this.emit('identify', null, {}, { traits });
  }

  group(club: Club): void {
    this.emit('group', null, {}, { groupId: club.id, traits: { name: club.name, kind: club.kind, members: club.members } });
  }

  /** A call from the shop's backend (analytics-node): user id only, no session or device. */
  server(type: 'track' | 'identify', name: string | null, properties: Record<string, unknown>, traits: Record<string, unknown> | null, at: number): void {
    this.backend.push({
      type,
      name,
      userId: this.o.person.userId,
      anonymousId: null,
      previousId: null,
      groupId: null,
      traits,
      properties,
      context: SERVER_CONTEXT,
      ts: Math.round(at),
      messageId: this.o.live ? uuid(this.r) : null,
      dedupKey: null,
      sessionId: null,
      page: null,
      url: null,
      referrer: null,
      browser: null,
      os: null,
      device: null,
      country: null,
      version: null,
    });
  }

  slowCall(name: string, ms: number): void {
    this.slow.push({ name, ms: Math.round(ms) });
  }

  jsError(message: string): void {
    this.errors++;
    this.topError ??= message;
  }

  /** Checkout failures win over JavaScript errors as the session's top error. */
  checkoutError(message: string): void {
    this.errors++;
    this.topError = message;
  }
}

export interface AcmeSimOptions {
  /** When the demo story starts (the card outage began 34 minutes before). */
  start: number;
  /** Generate visits up to this time (defaults to start). */
  now?: number;
  people?: number;
  seed?: number;
}

/** Simulates the Acme shop's shoppers: 30 days of history, then a live trickle. */
export class AcmeSim {
  readonly story: Story;
  readonly now: number;
  readonly windowStart: number;
  readonly peopleCount: number;
  readonly experimentStart: number;
  readonly webReleases: Release[];
  readonly iosReleases: Release[];
  readonly sends: NewsletterSend[];
  readonly people: Person[] = [];
  private readonly r: Random;
  private readonly clubs: Club[];
  private readonly fans: Person[] = [];
  private out: AcmeData = emptyData();
  private nextOrder = FIRST_ORDER_ID;

  constructor(opts: AcmeSimOptions) {
    const start = opts.start;
    this.story = storyFor(start);
    this.now = Math.max(opts.now ?? start, start);
    this.windowStart = this.now - WINDOW;
    this.peopleCount = opts.people ?? PEOPLE;
    this.r = new Random(seeded(opts.seed ?? 20_261_211));
    const day6 = dayStart(start - 6 * DAY);
    this.webReleases = [
      { at: -Infinity, version: '1.41.0', build: '' },
      { at: dayStart(start - 20 * DAY) + 14 * HOUR + 20 * MINUTE, version: '1.41.3', build: '' },
      { at: day6 + 7 * HOUR + 10 * MINUTE, version: '1.42.0', build: '' },
      { at: day6 + 21 * HOUR + 35 * MINUTE, version: '1.42.1', build: '' },
      { at: this.story.frontendDeploy, version: '1.43.0', build: '' },
    ];
    this.iosReleases = [
      { at: -Infinity, version: '5.12.0', build: '512004' },
      { at: dayStart(start - 9 * DAY) + 17 * HOUR, version: '5.12.1', build: '512107' },
      { at: dayStart(start - 2 * DAY) + 16 * HOUR, version: '5.13.0', build: '513012' },
    ];
    this.experimentStart = dayStart(start - 14 * DAY) + 15 * HOUR;
    this.sends = [
      ...[20, 13, 6].map((d) => ({ at: dayStart(start - d * DAY) + 14 * HOUR, channel: WEEKLY_PICKS, rate: 0.08, delay: 3 * HOUR, recipients: 0 })),
      { at: start - 75 * MINUTE, channel: WINTER_SALE, rate: 0.2, delay: 47 * MINUTE, recipients: 0 },
    ];
    const places = ['Cascade', 'Granite', 'Ridgeline', 'Summit', 'Timberline', 'Bluebird', 'Redwood', 'Alpine', 'Canyon', 'Northshore'];
    const kinds = [
      ['Hiking Club', 'hiking'],
      ['Climbing Collective', 'climbing'],
      ['Trail Runners', 'running'],
    ] as const;
    this.clubs = places.flatMap((place) =>
      kinds.map(([suffix, kind]) => {
        const name = `${place} ${suffix}`;
        return { id: `club_${slugify(name).replace(/-/g, '_')}`, name, kind, members: this.r.int(25, 420) };
      }),
    );
  }

  get winterSale(): NewsletterSend {
    return this.sends[this.sends.length - 1]!;
  }

  /** The 30-day history, sorted by time within each source. */
  generate(): AcmeData {
    this.out = emptyData();
    for (let i = 0; i < this.peopleCount; i++) {
      const p = this.newPerson(this.r.chance(EXISTING_SHARE));
      this.people.push(p);
      this.simulate(p);
    }
    for (const p of this.people) if (p.saleRecipient && !p.saleClicked) this.fans.push(p);
    return this.finalize();
  }

  /**
   * A few visits starting over the next LIVE_EVERY: sale shoppers (still hitting the outage) and new
   * visitors. Their calls run into the future; a LiveFeed sends each one when its time comes.
   */
  live(now: number): AcmeData {
    this.out = emptyData();
    const r = this.r;
    const n = 1 + r.poisson(0.4);
    for (let i = 0; i < n; i++) {
      const at = now + r.between(0, LIVE_EVERY);
      const fan = r.chance(0.65) ? this.takeFan(at) : null;
      if (fan) {
        fan.saleClicked = true;
        if (fan.ios && r.chance(0.3)) this.iosSession(fan, { at, channel: DIRECT }, true);
        else this.webSession(fan, { at, channel: WINTER_SALE }, true);
      } else {
        const p = this.newPerson(false);
        this.people.push(p);
        this.webSession(p, { at, channel: CHANNELS.pick(r) }, true);
      }
    }
    return this.finalize();
  }

  private takeFan(at: number): Person | null {
    for (let tries = 0; tries < 5 && this.fans.length; tries++) {
      const i = this.r.int(0, this.fans.length - 1);
      const p = this.fans[i]!;
      if (p.lastEnd >= at - 2 * MINUTE) continue;
      this.fans[i] = this.fans[this.fans.length - 1]!;
      this.fans.pop();
      return p;
    }
    return null;
  }

  private finalize(): AcmeData {
    const out = this.out;
    for (const list of [out.web, out.ios, out.backend]) list.sort((a, b) => a.ts - b.ts);
    for (const m of out.backend) if (m.name === 'order_completed') m.properties.order_id = `ord_${this.nextOrder++}`;
    return out;
  }

  private newApp(): App {
    const r = this.r;
    return { model: r.pick(IPHONES), lag: exp(r, 1.5 * DAY), share: 0.6, identified: false, anonymousId: uuid(r) };
  }

  private newPerson(existing: boolean): Person {
    const r = this.r;
    const idx = this.people.length + 1;
    const first = r.pick(FIRST_NAMES);
    const last = r.pick(LAST_NAMES);
    const cls = CLASSES.pick(r);
    const createdAt = existing ? this.windowStart - r.between(1, 700) * DAY : null;
    return {
      userId: `usr_${r.hex(10)}`,
      name: `${first} ${last}`,
      email: `${first}.${last}${idx}@example.com`.toLowerCase().replace(/\s+/g, ''),
      country: COUNTRIES.pick(r),
      existing,
      createdAt,
      identifiedAt: createdAt,
      plan: existing && r.chance(0.15) ? 'pro' : 'free',
      variant: r.chance(0.5) ? 'control' : 'one_page',
      primary: { anonymousId: uuid(r), agent: AGENTS[cls].pick(r), linked: existing, identified: false },
      second: r.chance(0.12)
        ? { anonymousId: uuid(r), agent: AGENTS[cls === 'desktop' ? 'mobile' : 'desktop'].pick(r), linked: false, identified: false }
        : null,
      ios: existing && r.chance(0.25) ? this.newApp() : null,
      club: r.chance(0.05) ? r.pick(this.clubs) : null,
      groupSent: false,
      lastEnd: 0,
      saleRecipient: false,
      saleClicked: false,
    };
  }

  private traits(p: Person): Record<string, unknown> {
    return { email: p.email, name: p.name, plan: p.plan, created_at: iso(p.createdAt ?? this.now) };
  }

  private release(list: Release[], t: number): Release {
    let cur = list[0]!;
    for (const rel of list) if (rel.at <= t) cur = rel;
    return cur;
  }

  /** Plays one shopper's visits in time order, with newsletters arriving in between. */
  private simulate(p: Person): void {
    const r = this.r;
    const end = this.now - 2 * MINUTE;
    const queue: Visit[] = [];
    if (p.existing) {
      const n = 1 + r.poisson(r.lat(3.5, 0.6));
      for (let i = 0; i < n; i++) queue.push({ at: visitAt(r, p.country, this.windowStart, end), channel: RETURNING.pick(r) });
    } else {
      queue.push({ at: visitAt(r, p.country, this.windowStart, end), channel: CHANNELS.pick(r) });
    }
    let sendIdx = 0;
    for (;;) {
      queue.sort((a, b) => a.at - b.at);
      const next = queue[0];
      const send = this.sends[sendIdx];
      if (send && (!next || send.at <= next.at)) {
        sendIdx++;
        if (p.identifiedAt === null || p.identifiedAt > send.at) continue;
        send.recipients++;
        if (send.channel === WINTER_SALE) p.saleRecipient = true;
        if (!r.chance(send.rate)) continue;
        const at = send.at + exp(r, send.delay);
        if (at >= end) continue;
        queue.push({ at, channel: send.channel });
        if (send.channel === WINTER_SALE) p.saleClicked = true;
        continue;
      }
      if (!next) break;
      queue.shift();
      const ran = this.visit(p, next, false);
      if (ran && !p.existing && r.chance(p.identifiedAt !== null ? 0.55 : 0.38)) {
        const around = p.lastEnd + exp(r, 3.5 * DAY);
        const at = visitAt(r, p.country, around - 12 * HOUR, around + 12 * HOUR);
        if (at < end) queue.push({ at, channel: RETURNING.pick(r) });
      }
    }
  }

  private visit(p: Person, v: Visit, live: boolean): boolean {
    if (p.ios && p.identifiedAt !== null && v.channel.kind !== 'email' && this.r.chance(p.ios.share)) return this.iosSession(p, v, live);
    return this.webSession(p, v, live);
  }

  private startAt(p: Person, v: Visit, live: boolean): number | null {
    const t = Math.max(v.at, p.lastEnd + 2 * MINUTE);
    if (live) return t;
    return t < this.now - 2 * MINUTE ? t : null;
  }

  private webSession(p: Person, v: Visit, live: boolean): boolean {
    const r = this.r;
    const t0 = this.startAt(p, v, live);
    if (t0 === null) return false;
    const device = p.second && p.identifiedAt !== null && p.identifiedAt < t0 && r.chance(0.3) ? p.second : p.primary;
    const ag = device.agent;
    const sale = v.channel === WINTER_SALE;
    const s = new Sess(r, {
      person: p,
      sessionId: uuid(r),
      t: t0,
      anonymousId: device.anonymousId,
      userId: device.linked ? p.userId : null,
      browser: ag.browser,
      os: ag.os,
      device: ag.device,
      version: this.release(this.webReleases, t0).version,
      referrer: v.channel.referrer,
      context: { library: WEB_LIBRARY, locale: p.country.locale, timezone: p.country.tz },
      agent: ag,
      live,
    });
    const landing = landingFor(r, v.channel);
    s.pageview(landing.path, landing.title, '', v.channel.utm);
    if (landing.product) this.browse(s, p, landing.product, sale);
    if (device.linked && !device.identified) {
      s.wait(200, 800);
      s.identify(this.traits(p));
      device.identified = true;
    }
    this.joinClub(s, p);
    if (r.chance((sale ? 0.15 : v.channel.bounce) + (ag.cls === 'mobile' ? 0.05 : 0))) return this.finish(s, p, live);

    if (!device.linked && p.identifiedAt !== null && p.identifiedAt < s.t && r.chance(0.35)) this.login(s, p, device);
    if (landing !== HOME && r.chance(0.3)) {
      s.dwell();
      s.pageview(HOME.path, HOME.title);
    }
    let searched: Search | null = null;
    if (r.chance(sale ? 0.2 : 0.35)) {
      searched = SEARCHES.pick(r);
      s.dwell();
      s.pageview('/search', `Search: ${searched.query}`, `?q=${encodeURIComponent(searched.query)}`);
      s.wait(300, 1500);
      s.track('search', { query: searched.query, results: searched.results });
      if (r.chance(s.t >= this.story.searchDrift ? 0.25 : 0.08)) s.slowCall('GET /api/search', r.between(1100, 2600));
      if (searched.results === 0 && r.chance(0.5)) return this.finish(s, p, live);
    }
    const views = 1 + r.poisson(sale ? 1.5 : 1.2);
    for (let i = landing.product ? 1 : 0; i < views; i++) {
      const product = this.pickProduct(sale, searched);
      s.dwell();
      s.pageview(`/products/${product.slug}`, product.name);
      this.browse(s, p, product, sale);
    }
    if (r.chance(0.05)) s.slowCall('GET /api/recommendations', r.between(1200, 3200));
    if (r.chance(0.03)) s.jsError(VARIANT_ERROR);
    if (s.o.version === '1.43.0' && r.chance(0.015)) s.jsError(PRICE_ERROR);
    if (p.identifiedAt === null && r.chance(0.055)) this.signup(s, p, device);
    if (s.cart.length && r.chance(sale ? 0.7 : 0.55)) this.checkout(s, p, device, sale);
    if (p.identifiedAt !== null && p.identifiedAt <= s.t && p.plan === 'free' && r.chance(0.015)) this.upgrade(s, p);
    return this.finish(s, p, live);
  }

  private iosSession(p: Person, v: Visit, live: boolean): boolean {
    const r = this.r;
    const app = p.ios!;
    const t0 = this.startAt(p, v, live);
    if (t0 === null) return false;
    const rel = this.release(this.iosReleases, t0 - app.lag);
    const s = new Sess(r, {
      person: p,
      sessionId: uuid(r),
      t: t0,
      anonymousId: app.anonymousId,
      userId: p.userId,
      browser: null,
      os: 'iOS',
      device: 'mobile',
      version: rel.version,
      referrer: null,
      context: {
        library: { name: 'analytics-swift', version: '1.6.2' },
        app: { name: 'Acme Shop', version: rel.version, build: rel.build, namespace: 'com.acme.shop' },
        device: { type: 'ios', model: app.model, manufacturer: 'Apple' },
        locale: p.country.locale,
        timezone: p.country.tz,
      },
      agent: null,
      live,
    });
    s.screen('Home');
    if (!app.identified) {
      s.wait(100, 400);
      s.identify(this.traits(p));
      app.identified = true;
    }
    this.joinClub(s, p);
    if (r.chance(0.15)) return this.finish(s, p, live);
    let searched: Search | null = null;
    if (r.chance(0.3)) {
      searched = SEARCHES.pick(r);
      s.dwell();
      s.screen('Search');
      s.wait(2000, 8000);
      s.track('search', { query: searched.query, results: searched.results });
    }
    const views = 1 + r.poisson(1.3);
    for (let i = 0; i < views; i++) {
      const product = this.pickProduct(false, searched);
      s.dwell();
      s.screen('Product', { product_id: product.id, product_name: product.name });
      this.browse(s, p, product, false);
    }
    if (s.cart.length && r.chance(0.6)) this.checkout(s, p, null, false);
    return this.finish(s, p, live);
  }

  private pickProduct(sale: boolean, searched: Search | null): Product {
    if (sale) return WINTER_PRODUCTS.pick(this.r);
    if (searched?.category && this.r.chance(0.7)) return BY_CATEGORY.get(searched.category)!.pick(this.r);
    return ANY_PRODUCT.pick(this.r);
  }

  /** Looks at a product and maybe adds it to the cart. */
  private browse(s: Sess, p: Person, product: Product, sale: boolean): void {
    const r = this.r;
    s.wait(1000, 6000);
    const props = productProps(product);
    s.track('product_viewed', props);
    const rate = (sale ? 0.4 : s.ios ? 0.25 : 0.22) + (p.plan === 'pro' ? 0.05 : 0);
    if (!r.chance(rate)) return;
    s.wait(5000, 40_000);
    const quantity = r.chance(0.03) ? 3 : r.chance(0.15) ? 2 : 1;
    s.cart.push({ product, quantity });
    const cartValue = s.cart.reduce((sum, item) => sum + item.product.price * item.quantity, 0);
    s.track('add_to_cart', { ...props, quantity, cart_value: round2(cartValue) });
  }

  private joinClub(s: Sess, p: Person): void {
    if (!p.club || p.groupSent || !s.userId) return;
    s.wait(100, 400);
    s.group(p.club);
    p.groupSent = true;
  }

  private login(s: Sess, p: Person, device: Device): void {
    s.dwell();
    s.pageview('/login', 'Sign in');
    s.wait(10_000, 40_000);
    s.identify(this.traits(p));
    device.linked = true;
    device.identified = true;
    this.joinClub(s, p);
  }

  private signup(s: Sess, p: Person, device: Device): void {
    const r = this.r;
    s.dwell();
    s.pageview('/signup', 'Create your account');
    s.wait(15_000, 60_000);
    p.identifiedAt = s.t;
    p.createdAt = s.t;
    s.identify(this.traits(p));
    device.linked = true;
    device.identified = true;
    s.wait(100, 500);
    s.track('signup', { method: SIGNUP_METHODS.pick(r) });
    this.joinClub(s, p);
    if (!p.ios && r.chance(0.03)) p.ios = this.newApp();
  }

  private upgrade(s: Sess, p: Person): void {
    const r = this.r;
    s.dwell();
    s.pageview('/pro', 'Acme Pro membership');
    s.wait(20_000, 90_000);
    s.server('track', 'plan_upgraded', { from: 'free', to: 'pro', price: 49, billing: 'yearly', currency: 'USD' }, null, s.t + r.between(200, 900));
    s.server('identify', null, {}, { plan: 'pro' }, s.t + r.between(1000, 2000));
    p.plan = 'pro';
  }

  private checkout(s: Sess, p: Person, device: Device | null, sale: boolean): void {
    const r = this.r;
    const story = this.story;
    if (device) {
      if (p.identifiedAt === null) this.signup(s, p, device);
      else if (!device.linked) this.login(s, p, device);
      if (r.chance(0.6)) {
        s.dwell();
        s.pageview('/cart', 'Your cart');
      }
      s.dwell();
      s.pageview('/checkout', 'Checkout');
    } else {
      s.dwell();
      s.screen('Cart');
      s.dwell();
      s.screen('Checkout');
    }
    this.out.stats.checkouts++;
    const checkoutId = `chk_${r.hex(12)}`;
    const subtotal = round2(s.cart.reduce((sum, item) => sum + item.product.price * item.quantity, 0));
    const items = s.cart.reduce((sum, item) => sum + item.quantity, 0);
    const coupon = sale ? (r.chance(0.5) ? WINTER20 : null) : r.chance(0.06) ? WELCOME10 : null;
    const discount = coupon ? round2(subtotal * coupon.pct) : 0;
    const value = round2(subtotal - discount);
    const variant = device && s.t >= this.experimentStart ? p.variant : null;
    if (variant) {
      s.wait(100, 400);
      s.track('experiment_viewed', {
        experiment_id: 'one_page_checkout',
        experiment_name: 'One-page checkout',
        variation_id: variant,
        variation_name: variant === 'control' ? 'Control' : 'One-page checkout',
      });
    }
    s.wait(200, 900);
    const started: Record<string, unknown> = { checkout_id: checkoutId, value, items, currency: 'USD' };
    if (coupon) started.coupon = coupon.code;
    if (variant) started['$feature/one_page_checkout'] = variant;
    s.track('checkout_started', started);

    const method = PAYMENT_METHODS.pick(r);
    // The card processor outage ramps up over six minutes and hits card and Apple Pay payments.
    const ramp = () => (method !== 'paypal' && s.t >= story.stripeOutage ? Math.min(1, (s.t - story.stripeOutage) / (6 * MINUTE)) : 0);
    const regression = device !== null && s.o.version === '1.42.0';
    s.wait(8000, 40_000);
    let abandon =
      0.13 +
      (s.ios || s.o.agent?.cls === 'mobile' ? 0.05 : 0) +
      (s.o.agent?.iosSafari ? 0.02 : 0) -
      (p.plan === 'pro' ? 0.05 : 0) -
      (variant === 'one_page' ? 0.11 : 0);
    const outage = ramp();
    if (regression && r.chance(0.85)) {
      s.slowCall('POST /api/checkout/confirm', r.between(3000, 12_000));
      abandon += 0.25;
    } else if (outage > 0) {
      s.slowCall('POST /api/checkout', r.between(3000, 3400));
      abandon += 0.3 * outage;
    } else if (r.chance(0.04)) {
      s.slowCall('POST /api/checkout', r.between(1500, 4000));
      abandon += 0.2;
    }
    if (r.chance(abandon)) return;

    for (let attempt = 1; ; attempt++) {
      const failure = this.failure(s, coupon !== null, regression, ramp());
      if (!failure) break;
      s.wait(failure.step === 'confirmation' ? 10_000 : 2000, failure.step === 'confirmation' ? 11_000 : 6000);
      s.track('checkout_error', { checkout_id: checkoutId, error: failure.error, step: failure.step, attempt, payment_method: method });
      s.checkoutError(failure.error);
      if (attempt >= 3 || !r.chance(failure.retry)) return;
      s.wait(20_000, 90_000);
    }

    s.wait(1500, 5000);
    if (device) s.pageview('/checkout/confirmation', 'Order confirmed');
    else s.screen('Order Confirmation');
    const shipping = value >= 99 ? 0 : 7.95;
    const tax = round2(value * 0.08);
    const order: Record<string, unknown> = {
      order_id: '',
      checkout_id: checkoutId,
      revenue: value,
      total: round2(value + shipping + tax),
      shipping,
      tax,
      discount,
      currency: 'USD',
      payment_method: method,
      products: s.cart.map(({ product, quantity }) => ({
        product_id: product.id,
        sku: product.sku,
        name: product.name,
        category: product.category,
        price: product.price,
        quantity,
      })),
    };
    if (coupon) order.coupon = coupon.code;
    if (sale) order.campaign = 'winter_sale';
    s.server('track', 'order_completed', order, null, s.t + r.between(200, 900));
    this.out.stats.orders++;
    this.out.stats.revenue += value;
  }

  private failure(s: Sess, coupon: boolean, regression: boolean, outage: number): Failure | null {
    const r = this.r;
    if (coupon && s.t >= this.story.checkoutDeploy && r.chance(0.12)) return COUPON_BUG;
    if (outage > 0 && r.chance(0.5 * outage)) return CARD_TIMEOUT;
    if (regression && r.chance(0.55)) return CONFIRM_TIMEOUT;
    if (r.chance(0.02)) return DECLINED;
    return null;
  }

  private finish(s: Sess, p: Person, live: boolean): true {
    const r = this.r;
    let last = s.t;
    for (const m of s.msgs) last = Math.max(last, m.ts);
    for (const m of s.backend) last = Math.max(last, m.ts);
    // History visits never end in the future: slide late ones back. Live calls wait in a LiveFeed instead.
    const limit = this.now - 30 * SECOND;
    if (!live && last > limit) {
      const shift = Math.ceil(last - limit);
      for (const m of s.msgs) m.ts -= shift;
      for (const m of s.backend) m.ts -= shift;
      last = limit;
    }
    p.lastEnd = last;
    const out = this.out;
    out.stats.sessions++;
    for (const m of s.msgs) (s.ios ? out.ios : out.web).push(m);
    for (const m of s.backend) out.backend.push(m);
    if (s.ios) out.stats.iosSessions++;
    else {
      const cls = s.o.agent!.cls;
      out.perf.push({
        session_id: s.o.sessionId,
        lcp: Math.round(r.lat(cls === 'desktop' ? 1500 : cls === 'mobile' ? 2600 : 2000, 0.45)),
        inp: Math.round(r.lat(cls === 'desktop' ? 110 : cls === 'mobile' ? 210 : 160, 0.5)),
        slow: s.slow,
        errors: s.errors,
        top_error: s.topError,
      });
    }
    return true;
  }
}

function emptyData(): AcmeData {
  return { web: [], ios: [], backend: [], perf: [], stats: { sessions: 0, iosSessions: 0, checkouts: 0, orders: 0, revenue: 0 } };
}

/** Holds live calls until their time comes, so they arrive the way the shop would send them. */
export class LiveFeed {
  private queue = emptyData();

  add(data: AcmeData): void {
    const q = this.queue;
    q.web.push(...data.web);
    q.ios.push(...data.ios);
    q.backend.push(...data.backend);
    q.perf.push(...data.perf);
  }

  /** The calls due by `now`, oldest first, with the performance of web sessions that have nothing left to send. */
  take(now: number): AcmeData | null {
    const q = this.queue;
    const due = emptyData();
    const split = (list: NormalizedMessage[], into: NormalizedMessage[]): NormalizedMessage[] => {
      const later: NormalizedMessage[] = [];
      for (const m of list) (m.ts <= now ? into : later).push(m);
      into.sort((a, b) => a.ts - b.ts);
      return later;
    };
    q.web = split(q.web, due.web);
    q.ios = split(q.ios, due.ios);
    q.backend = split(q.backend, due.backend);
    const open = new Set(q.web.map((m) => m.sessionId));
    const waiting: PerfRow[] = [];
    for (const row of q.perf) (open.has(row.session_id) ? waiting : due.perf).push(row);
    q.perf = waiting;
    return due.web.length || due.ios.length || due.backend.length || due.perf.length ? due : null;
  }
}

// ------------------------------------------------------------------ storing

export interface SourceIds {
  web: string;
  ios: string;
  backend: string;
}

/**
 * Stores the calls the way the Segment endpoints would, then attaches the sessions' RUM performance.
 * `onTime` stores each call as received when it happened, for history the shop sent live.
 */
export async function ingestAcme(ctx: Pick<Ctx, 'db' | 'mutex'>, data: AcmeData, ids: SourceIds, onTime = false): Promise<number> {
  let stored = 0;
  const lists: Array<[NormalizedMessage[], string]> = [
    [data.web, ids.web],
    [data.ios, ids.ios],
    [data.backend, ids.backend],
  ];
  for (const [list, sourceId] of lists) {
    if (!list.length) continue;
    for (const m of list) if (m.messageId) m.dedupKey = `${sourceId}:${m.messageId}`;
    stored += (await ingestMessages(ctx, list, { sourceId, receivedOnTime: onTime })).stored;
  }
  for (let i = 0; i < data.perf.length; i += 2000) {
    const rows = data.perf.slice(i, i + 2000);
    await ctx.db.execute(sql`
      update analytics_sessions s
      set rum = true, lcp_ms = x.lcp, inp_ms = x.inp, slow_requests = coalesce(x.slow, '[]'::jsonb),
          error_count = x.errors, top_error = x.top_error, updated_at = now()
      from jsonb_to_recordset(${jsonParam(rows)}) as x(session_id text, lcp float8, inp float8, slow jsonb, errors int, top_error text)
      where s.session_id = x.session_id`);
  }
  return stored;
}

// ------------------------------------------------------------------ seed

const EVENT_DOCS: Array<[string, string, string[]]> = [
  ['$pageview', 'A page of the web shop was viewed (analytics.js page call). Landing pages carry the utm_* campaign properties.', ['web']],
  ['$screen', 'A screen of the iOS app was viewed (analytics-swift screen call).', ['ios']],
  ['search', 'The shopper searched the catalog. results is the number of matching products; zero-result searches often end the visit.', ['discovery']],
  ['product_viewed', 'A product page (web) or product screen (iOS) was viewed.', ['discovery', 'ecommerce']],
  ['add_to_cart', 'A product was added to the cart. cart_value is the cart total afterwards (USD).', ['ecommerce']],
  [
    'checkout_started',
    'Checkout opened. value is the cart total after discounts; $feature/one_page_checkout carries the experiment variant.',
    ['ecommerce', 'checkout'],
  ],
  ['checkout_error', 'A checkout attempt failed at the coupon, payment or confirmation step. The shopper may retry.', ['checkout', 'errors']],
  [
    'order_completed',
    'Order placed, sent by the order service (analytics-node). revenue is after discounts, before tax and shipping.',
    ['ecommerce', 'revenue'],
  ],
  ['signup', 'An account was created (email, Google or Apple).', ['growth']],
  ['experiment_viewed', 'The shopper saw an experiment variation (experiment_id, variation_id).', ['experiments']],
  ['plan_upgraded', 'Upgraded to Acme Pro, sent by the billing service.', ['growth', 'revenue']],
];

const funnelStep = (event: string, label: string) => ({ event, label });

function analyses(): Array<SavedInput & { owner: 'ada' | 'grace' | 'alan' | 'katherine' }> {
  const insight = (q: Record<string, unknown>) => ({
    range: '30d',
    interval: 'day',
    breakdown: null,
    formula: '',
    compare: false,
    display: 'line',
    filters: [],
    segmentId: null,
    ...q,
  });
  return [
    {
      owner: 'ada',
      kind: 'funnel',
      name: 'Checkout funnel',
      description: 'From any visit to a placed order, within a day.',
      pinned: true,
      query: {
        steps: [
          funnelStep('$any', 'Visited'),
          funnelStep('product_viewed', 'Viewed a product'),
          funnelStep('add_to_cart', 'Added to cart'),
          funnelStep('checkout_started', 'Started checkout'),
          funnelStep('order_completed', 'Placed an order'),
        ],
        range: '30d',
        windowMinutes: 1440,
        order: 'ordered',
        breakdown: null,
        filters: [],
        segmentId: null,
      },
    },
    {
      owner: 'grace',
      kind: 'funnel',
      name: 'Checkout completion',
      description: 'Started checkouts that become orders within an hour. Web 1.42.0 and the card outage both show up here.',
      pinned: true,
      query: {
        steps: [funnelStep('checkout_started', 'Started checkout'), funnelStep('order_completed', 'Placed an order')],
        range: '7d',
        windowMinutes: 60,
        order: 'ordered',
        breakdown: null,
        filters: [],
        segmentId: null,
      },
    },
    {
      owner: 'ada',
      kind: 'insight',
      name: 'Daily active shoppers',
      description: 'Unique shoppers per day on the web shop and the iOS app, against the previous period.',
      pinned: true,
      query: insight({ series: [{ event: '$any', math: 'uniques', label: 'Active shoppers' }], compare: true }),
    },
    {
      owner: 'katherine',
      kind: 'insight',
      name: 'Revenue by plan',
      description: 'Order revenue (after discounts) per day, Pro members against free accounts.',
      pinned: false,
      query: insight({
        series: [{ event: 'order_completed', math: 'sum', property: 'revenue', label: 'Revenue' }],
        breakdown: { scope: 'user', key: 'plan' },
        display: 'bar',
      }),
    },
    {
      owner: 'alan',
      kind: 'insight',
      name: 'Orders by acquisition channel',
      description: 'Orders by the site that first referred the shopper.',
      pinned: false,
      query: insight({
        series: [{ event: 'order_completed', math: 'total', label: 'Orders' }],
        interval: 'week',
        breakdown: { scope: 'user', key: '$initial_referring_domain' },
        display: 'table',
      }),
    },
    {
      owner: 'grace',
      kind: 'insight',
      name: 'Winter sale newsletter',
      description: 'Click-throughs from the winter sale email and the orders they placed.',
      pinned: true,
      query: insight({
        series: [
          {
            event: '$pageview',
            math: 'uniques',
            label: 'Clicked through',
            filters: [{ key: 'utm_campaign', op: 'eq', value: 'winter_sale' }],
          },
          { event: 'order_completed', math: 'total', label: 'Sale orders', filters: [{ key: 'campaign', op: 'eq', value: 'winter_sale' }] },
        ],
        range: '24h',
        interval: 'hour',
        display: 'bar',
      }),
    },
    {
      owner: 'katherine',
      kind: 'retention',
      name: 'New shopper retention',
      description: 'Of the shoppers who signed up each week, how many placed an order in the weeks after.',
      pinned: false,
      query: {
        startEvent: { event: 'signup' },
        returnEvent: { event: 'order_completed' },
        period: 'week',
        periods: null,
        mode: 'first_time',
        bounded: true,
        breakdown: null,
        range: '30d',
        filters: [],
        segmentId: null,
      },
    },
    {
      owner: 'alan',
      kind: 'paths',
      name: 'After searching',
      description: 'What shoppers do after a search, including the zero-result searches that end visits.',
      pinned: false,
      query: { start: { event: 'search' }, end: null, depth: 5, include: 'all', nodesPerStep: 6, range: '7d', filters: [], segmentId: null },
    },
    {
      owner: 'ada',
      kind: 'experiment',
      name: 'One-page checkout',
      description: 'one_page_checkout (50/50): does the one-page checkout lift orders within a day of exposure?',
      pinned: true,
      query: {
        exposure: { event: 'experiment_viewed', filters: [{ key: 'experiment_id', op: 'eq', value: 'one_page_checkout' }] },
        variantProperty: 'variation_id',
        goal: { event: 'order_completed' },
        control: 'control',
        windowMinutes: 1440,
        range: '14d',
        filters: [],
        segmentId: null,
      },
    },
  ];
}

const SEGMENTS: SegmentInput[] = [
  {
    name: 'Acme Pro members',
    description: 'Shoppers on the Pro membership.',
    definition: { match: 'all', conditions: [{ type: 'property', filter: { scope: 'user', key: 'plan', op: 'eq', value: 'pro' } }] },
  },
  {
    name: 'Power shoppers',
    description: 'Three or more orders in the last 30 days.',
    definition: { match: 'all', conditions: [{ type: 'event', event: 'order_completed', op: 'gte', count: 3, days: 30 }] },
  },
  {
    name: 'Cart abandoners (7 days)',
    description: 'Added something to the cart in the last week but placed no order.',
    definition: {
      match: 'all',
      conditions: [
        { type: 'event', event: 'add_to_cart', op: 'gte', count: 1, days: 7 },
        { type: 'event', event: 'order_completed', op: 'eq', count: 0, days: 7 },
      ],
    },
  },
  {
    name: 'Winter sale clickers',
    description: 'Opened the shop from the winter sale newsletter today.',
    definition: {
      match: 'all',
      conditions: [
        {
          type: 'event',
          event: '$pageview',
          filters: [{ key: 'utm_campaign', op: 'eq', value: 'winter_sale' }],
          op: 'gte',
          count: 1,
          days: 1,
        },
      ],
    },
  },
];

const CONVERSION_MONITOR = 'Checkout conversion';

/** Monitors with how far back their history is backfilled when the demo starts. */
function monitorSpecs(kit: DemoKit): Array<{ input: MonitorInput; history: 'recent' | 'week+recent' | 'week' }> {
  const ops = kit.story.opsChannelId ? [kit.story.opsChannelId] : [];
  return [
    {
      history: 'recent',
      input: {
        name: CONVERSION_MONITOR,
        query: {
          kind: 'funnel',
          steps: [funnelStep('checkout_started', 'Started checkout'), funnelStep('order_completed', 'Placed an order')],
          windowMinutes: 60,
          order: 'ordered',
        },
        condition: { type: 'threshold', op: 'below', value: 70 },
        windowMinutes: 30,
        lagMinutes: 5,
        minSample: 15,
        intervalMinutes: 5,
        action: 'page',
        serviceId: kit.story.services.checkout,
        channelIds: ops,
        severity: 'high',
      },
    },
    {
      history: 'week+recent',
      input: {
        name: 'Payment errors spiking',
        query: {
          kind: 'insight',
          series: { event: 'checkout_error', math: 'total', filters: [{ key: 'step', op: 'eq', value: 'payment' }] },
        },
        condition: { type: 'threshold', op: 'above', value: 5 },
        windowMinutes: 30,
        lagMinutes: 0,
        minSample: 0,
        intervalMinutes: 5,
        action: 'notify',
        channelIds: ops,
        severity: 'warning',
      },
    },
    {
      history: 'week',
      input: {
        name: 'Revenue vs last week',
        query: { kind: 'insight', series: { event: 'order_completed', math: 'sum', property: 'revenue' } },
        condition: { type: 'change', op: 'drop', pct: 60, compareTo: '1w' },
        windowMinutes: 1440,
        lagMinutes: 15,
        minSample: 20,
        intervalMinutes: 60,
        action: 'notify',
        channelIds: ops,
        severity: 'warning',
      },
    },
    {
      history: 'week',
      input: {
        name: 'Active shoppers vs last week',
        query: { kind: 'insight', series: { event: '$any', math: 'uniques' } },
        condition: { type: 'change', op: 'drop', pct: 30, compareTo: '1w' },
        windowMinutes: 1440,
        lagMinutes: 0,
        minSample: 50,
        intervalMinutes: 60,
        action: 'notify',
        channelIds: ops,
        severity: 'info',
      },
    },
  ];
}

/** Evaluation times for a monitor's backfilled history. */
function historyTimes(kind: 'recent' | 'week+recent' | 'week', now: number): number[] {
  const out: number[] = [];
  const step = (from: number, to: number, every: number) => {
    for (let t = from; t <= to; t += every) out.push(t);
  };
  if (kind === 'week') step(now - 7 * DAY, now - HOUR, 2 * HOUR);
  if (kind === 'week+recent') step(now - 7 * DAY, now - 3 * HOUR - MINUTE, HOUR);
  if (kind !== 'week') step(now - 3 * HOUR, now - 5 * MINUTE, 5 * MINUTE);
  return out;
}

/** Records what the monitors would have seen before the demo started (the monitors' own state is left alone). */
async function backfillHistory(ctx: Ctx, monitors: Array<{ monitor: AnalyticsMonitor; history: 'recent' | 'week+recent' | 'week' }>, now: number) {
  for (const { monitor, history } of monitors) {
    const rows: Array<{ ts: string; value: number | null; baseline: number | null; sample: number; state: MonitorState }> = [];
    let prev = 'no_data' as MonitorState;
    for (const t of historyTimes(history, now)) {
      const ev = await evaluateMonitor(ctx, monitor, t);
      const state: MonitorState = ev.state === 'no_data' && prev === 'alert' ? 'alert' : ev.state;
      rows.push({ ts: iso(t), value: ev.value, baseline: ev.baseline, sample: ev.sample, state });
      prev = state;
    }
    if (!rows.length) continue;
    await ctx.db.execute(sql`
      insert into analytics_monitor_history (monitor_id, ts, value, baseline, sample, state)
      select ${monitor.id}::uuid, x.ts, x.value, x.baseline, x.sample, x.state
      from jsonb_to_recordset(${jsonParam(rows)}) as x(ts timestamptz, value float8, baseline float8, sample int, state text)`);
  }
}

async function postChangeEvents(kit: DemoKit, sim: AcmeSim): Promise<void> {
  const sec = (t: number) => Math.floor(t / 1000);
  const deploy = (service: string, version: string, at: number, text: string, source = 'argocd') => ({
    title: service === 'ios-app' ? `Released Acme Shop iOS ${version}` : `Deployed ${service} ${version} to ${ENV}`,
    text,
    date_happened: sec(at),
    kind: 'deployment',
    service,
    env: ENV,
    version,
    tags: [`env:${ENV}`, `service:${service}`, `version:${version}`],
    alert_type: 'success',
    aggregation_key: `deploy:${service}`,
    source,
    source_type_name: source,
    url: service === 'ios-app' ? undefined : `https://github.com/acme/${service}/releases/tag/v${version}`,
  });
  const web = (version: string) => sim.webReleases.find((r) => r.version === version)!.at;
  const ios = (version: string) => sim.iosReleases.find((r) => r.version === version)!;
  const synced = (version: string) => `Argo CD synced \`web-frontend\` to \`ghcr.io/acme/web-frontend:${version}\` (3/3 pods healthy).`;
  const events: Array<Record<string, unknown>> = [
    deploy('web-frontend', '1.41.3', web('1.41.3'), `${synced('1.41.3')}\n\n- Size guide on product pages (#2764)\n- Fix sticky header on Safari (#2770)`),
    deploy(
      'web-frontend',
      '1.42.0',
      web('1.42.0'),
      `${synced('1.42.0')}\n\n- Payment confirmation now polls the order API instead of waiting for the webhook (#2788)\n- Saved carts across devices (#2791)`,
    ),
    deploy(
      'web-frontend',
      '1.42.1',
      web('1.42.1'),
      `${synced('1.42.1')}\n\n- Hotfix: revert payment confirmation polling (#2803); confirmations were timing out after 10 s`,
    ),
    {
      title: 'one_page_checkout experiment started (50/50)',
      text: 'Half of web shoppers now get the one-page checkout. Exposures are tracked with `experiment_viewed`.',
      date_happened: sec(sim.experimentStart),
      kind: 'feature_flag',
      service: 'web-frontend',
      env: ENV,
      tags: ['flag:one_page_checkout', 'experiment:one_page_checkout'],
      alert_type: 'info',
      source: 'feature-flags',
    },
    ...sim.sends.map((send) => ({
      title:
        send.channel === WINTER_SALE
          ? `Winter sale newsletter sent to ${fmt(send.recipients)} subscribers`
          : `Weekly picks newsletter sent to ${fmt(send.recipients)} subscribers`,
      text:
        send.channel === WINTER_SALE
          ? 'Subject: "Winter Sale: 20% off cold-weather gear". Links carry utm_campaign=winter_sale.'
          : 'Subject: "This week\'s picks for the trail". Links carry utm_campaign=weekly_picks.',
      date_happened: sec(send.at),
      kind: 'custom',
      tags: [`campaign:${send.channel.key}`, 'channel:email'],
      alert_type: 'info',
      source: 'newsletter',
    })),
    deploy('ios-app', '5.12.1', ios('5.12.1').at, 'Build 512107 released to all users.\n\n- Fix cart badge count after sign-in', 'app_store_connect'),
    deploy('ios-app', '5.13.0', ios('5.13.0').at, 'Build 513012, phased release.\n\n- Winter collection on the home screen\n- Faster product images', 'app_store_connect'),
  ];
  for (const event of events) {
    try {
      await kit.api('POST', '/events', event);
    } catch (err) {
      kit.log(`analytics: change event "${String(event.title)}" failed: ${errorMessage(err)}`);
    }
  }
}

async function describeEvents(ctx: Ctx): Promise<void> {
  for (const [name, description, tags] of EVENT_DOCS) {
    await patchEventDef(ctx, name, { description, tags, verified: true }).catch(() => undefined);
  }
  await patchPropDef(
    ctx,
    { scope: 'event', event: 'order_completed', key: 'revenue' },
    { description: 'Order value after discounts, before tax and shipping (USD).' },
  ).catch(() => undefined);
  await patchPropDef(ctx, { scope: 'user', key: 'plan' }, { description: 'Membership plan: free or pro (Acme Pro, $49 a year).' }).catch(
    () => undefined,
  );
}

async function step<T>(kit: DemoKit, label: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (err) {
    kit.log(`analytics: ${label} failed: ${errorMessage(err)}`);
    return undefined;
  }
}

/** Seeds the Acme demo; it logs a failure instead of throwing. */
export const seed: DemoSeed = async (kit) => {
  try {
    return await seedAcme(kit);
  } catch (err) {
    kit.log(`analytics: demo data failed: ${errorMessage(err)}`);
    return undefined;
  }
};

async function seedAcme(kit: DemoKit): Promise<DemoPillar | undefined> {
  const { ctx } = kit;
  const [already] = await query<{ id: string }>(ctx, sql`select id from analytics_sources where name = ${WEB_SOURCE} limit 1`);
  if (already) return undefined;
  const people = kit.story.people;
  const owner = people.ada.id;
  const sources: SourceIds = {
    web: (await createSource(ctx, { name: WEB_SOURCE, kind: 'browser', allowedOrigins: [SHOP] }, owner)).id,
    ios: (await createSource(ctx, { name: 'Acme Shop iOS', kind: 'mobile' }, owner)).id,
    backend: (await createSource(ctx, { name: 'Acme Shop backend', kind: 'server' }, owner)).id,
  };

  const sim = new AcmeSim({ start: kit.start, now: Date.now() });
  const began = Date.now();
  const data = sim.generate();
  const generated = Date.now();
  const stored = await ingestAcme(ctx, data, sources, true);
  kit.log(
    `analytics: ${fmt(stored)} events from ${fmt(sim.peopleCount)} shoppers (${fmt(data.stats.orders)} orders): ` +
      `generated in ${generated - began} ms, stored in ${Date.now() - generated} ms`,
  );

  await step(kit, 'change events', () => postChangeEvents(kit, sim));
  await step(kit, 'event definitions', () => describeEvents(ctx));
  for (const segment of SEGMENTS) await step(kit, `segment ${segment.name}`, () => createSegment(ctx, segment, owner));
  for (const { owner: who, ...input } of analyses()) await step(kit, `analysis ${input.name}`, () => createSaved(ctx, input, people[who].id));
  const monitors: Array<{ monitor: AnalyticsMonitor; history: 'recent' | 'week+recent' | 'week' }> = [];
  for (const spec of monitorSpecs(kit)) {
    const monitor = await step(kit, `monitor ${spec.input.name}`, () => createMonitor(ctx, spec.input, owner));
    if (monitor) monitors.push({ monitor, history: spec.history });
  }

  let outage = 'Checkout conversion collapses during the card outage; its monitor pages the checkout on-call';
  const conversion = monitors.find((m) => m.monitor.name === CONVERSION_MONITOR)?.monitor;
  if (conversion) {
    const ev = await evaluateMonitor(ctx, conversion, Date.now()).catch(() => null);
    if (ev?.value !== null && ev?.value !== undefined && ev.state === 'alert') {
      outage = `Checkout conversion fell to ${Math.round(ev.value)}% in the card outage; its monitor pages the checkout on-call`;
    }
  }

  const pending = new Set<Promise<unknown>>();
  const watch = (label: string, work: Promise<unknown>) => {
    const tracked: Promise<unknown> = work
      .catch((err) => kit.log(`analytics: ${label} failed: ${errorMessage(err)}`))
      .finally(() => pending.delete(tracked));
    pending.add(tracked);
  };
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;
  const feed = new LiveFeed();
  let nextVisits = 0;
  const pillar: DemoPillar = {
    lines: [
      `Analytics:    ${fmt(sim.peopleCount)} Acme shoppers over 30 days: funnels, retention, paths and experiments (/product-analytics)`,
      `              ${outage}`,
    ],
    start() {
      watch('segment history', snapshotSegments(ctx, Date.now(), 120));
      watch('monitor history', backfillHistory(ctx, monitors, Date.now()));
      timer = setInterval(() => {
        const now = Date.now();
        if (now >= nextVisits) {
          feed.add(sim.live(now));
          nextVisits = now + LIVE_EVERY;
        }
        if (busy) return;
        const due = feed.take(now);
        if (!due) return;
        busy = true;
        watch(
          'live events',
          ingestAcme(ctx, due, sources).finally(() => {
            busy = false;
          }),
        );
      }, SEND_EVERY);
      timer.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await Promise.allSettled([...pending]);
    },
  };
  return pillar;
}
