// Session Replay demo (3/3): simulated visits to the Acme shop. A visit drives the shop's pages
// (dom.ts) on a virtual clock, with the element boxes measured in a real browser (layout.ts), and
// keeps what the browser SDKs would have sent: the replay recorder's segments (opsvorn-replay.js)
// and the RUM SDK's events (opsvorn-rum.js). demo-replay.ts posts both through the real intakes.
import type { ReplayRecord } from '../../src/shared/replay';
import { CATALOG, Dice, FEATURED, type Product, SHOP } from '../rum-demo/traffic';
import {
  APP_HASH,
  Batch,
  IdMap,
  QUERIES,
  type ShopDom,
  type VEl,
  type VNode,
  VENDOR_HASH,
  accountMain,
  activeLink,
  cartMain,
  deadCandidate,
  describe,
  featuredGrid,
  findKey,
  firstName,
  homeMain,
  isEl,
  productById,
  productLoading,
  productMain,
  resultsOf,
  searchMain,
  searchResults,
  serDoc,
  shopDom,
  stars,
} from './dom';
import { type Box, Layout, type Placed, VIEWPORTS, type Viewport, type ViewportName } from './layout';

const MIN = 60_000;
const HOUR = 3_600_000;
const FRAME = 1000 / 60;
const CDN = 'https://cdn.acme.example';
const RECS = 'https://recs.acme.example';
const STRIPE_JS = 'https://js.stripe.com/v3/';
const FONT = 'https://fonts.acme.example/inter-var.woff2';
const REPLAY_SDK = '1.0.0';
/** opsvorn-replay.js: buffer limit, unload beacon size and flush interval. */
const MAX_BUFFER = 300_000;
const BEACON = 60_000;
const TICK = 5_000;

const round = (v: number) => Math.round(v);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const hex = (d: Dice, bytes: number) => Array.from({ length: bytes }, () => d.int(0, 255).toString(16).padStart(2, '0')).join('');
const minJerk = (s: number) => s * s * s * (10 - 15 * s + 6 * s * s);
const easeInOut = (s: number) => (s < 0.5 ? 2 * s * s : 1 - (-2 * s + 2) ** 2 / 2);
const easeOut = (s: number) => 1 - (1 - s) ** 3;

// ---------------------------------------------------------------- who visits

type Family = 'chrome' | 'safari' | 'firefox';

interface Client {
  ua: string;
  weight: number;
  /** CPU slowness: 1 is a fast laptop. */
  speed: number;
  family: Family;
  /** Window sizes the visit can have (layout.ts measured these). */
  viewports: ViewportName[];
}

export type ClientName = 'winChrome' | 'macChrome' | 'macSafari' | 'winFirefox' | 'winEdge' | 'linuxFirefox' | 'iphone' | 'pixel' | 'galaxy';

const CHROME = 'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0';
const CLIENTS: Record<ClientName, Client> = {
  winChrome: { ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36`, weight: 27, speed: 1, family: 'chrome', viewports: ['d1536', 'd1440', 'd1280'] },
  macChrome: { ua: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${CHROME} Safari/537.36`, weight: 13, speed: 0.8, family: 'chrome', viewports: ['d1440', 'd1536'] },
  macSafari: { ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', weight: 10, speed: 0.85, family: 'safari', viewports: ['d1440'] },
  winFirefox: { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0', weight: 6, speed: 1.05, family: 'firefox', viewports: ['d1536', 'd1280'] },
  winEdge: { ua: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36 Edg/131.0.0.0`, weight: 5, speed: 1, family: 'chrome', viewports: ['d1536', 'd1280'] },
  linuxFirefox: { ua: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', weight: 2, speed: 1, family: 'firefox', viewports: ['d1280', 'd1440'] },
  iphone: { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1', weight: 19, speed: 1.45, family: 'safari', viewports: ['m390'] },
  pixel: { ua: `Mozilla/5.0 (Linux; Android 14; Pixel 8) ${CHROME} Mobile Safari/537.36`, weight: 13, speed: 1.9, family: 'chrome', viewports: ['m412'] },
  galaxy: { ua: `Mozilla/5.0 (Linux; Android 14; SM-A536B) ${CHROME} Mobile Safari/537.36`, weight: 5, speed: 2.4, family: 'chrome', viewports: ['m412'] },
};
/** An Opsvorn browser check (Playwright): no session sampling, no human hesitation. */
const SYNTHETIC: Client = {
  ua: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36 opsvorn-synthetics/1.0`,
  weight: 0,
  speed: 0.9,
  family: 'chrome',
  viewports: ['d1280'],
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
const countryOf = (code: string) => COUNTRIES.find((c) => c.code === code) ?? COUNTRIES[0]!;

const REFERRERS: Array<{ url?: string; weight: number; utm?: boolean }> = [
  { url: 'https://www.google.com/', weight: 45 },
  { weight: 30 },
  { url: 'https://www.bing.com/', weight: 6 },
  { url: 'https://l.instagram.com/', weight: 9 },
  { weight: 10, utm: true },
];

export interface Shopper {
  id: string;
  name: string;
  email: string;
}

/** A shopper as the shop's sign-in form makes them (app.js). */
export function shopper(name: string, email = `${name.toLowerCase().replace(/\s+/g, '.')}@example.com`): Shopper {
  return { id: `u_${email.replace(/[^a-z0-9]/g, '').slice(0, 24)}`, name, email };
}

// Fictional shoppers; their first names are the account link texts layout.ts measured.
const SHOPPERS = ['Maya Patel', 'Liam Chen', 'Noah Garcia', 'Zoe Martin', 'Omar Haddad', 'Ines Silva', 'Kenji Watanabe', 'Priya Nair', 'Lucas Moreau', 'Hana Kim'].map((n) => shopper(n));
const PRODUCT_WEIGHTS = [16, 11, 9, 10, 6, 5, 5, 7];

type RouteKind = 'home' | 'product' | 'search' | 'cart' | 'account';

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

// ---------------------------------------------------------------- the shop's history

interface Release {
  version: string;
  at: number;
  hash: string;
}

/** The shop as the demo tells it: three releases, and the payment provider failing since 34 minutes ago. */
export interface ShopWorld {
  now: number;
  releases: Release[];
  /** When checkout started to time out (demo-shop.ts's Stripe outage, still going on). */
  outage: number;
}

export function shopWorld(now: number): ShopWorld {
  const hour = (t: number) => Math.floor(t / HOUR) * HOUR;
  return {
    now,
    releases: [
      { version: '1.4.0', at: 0, hash: 'a41c9e07' },
      { version: '1.4.1', at: hour(now - 53 * HOUR) + 14 * MIN, hash: '7d02bf3a' },
      { version: '1.4.2', at: hour(now - 17 * HOUR) + 32 * MIN, hash: APP_HASH },
    ],
    outage: now - 34 * MIN,
  };
}

const releaseAt = (w: ShopWorld, t: number) => w.releases.filter((r) => r.at <= t).pop() ?? w.releases[0]!;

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

let layout: Layout | null = null;
/** The measured boxes, shared by all visits (the demo test checks `misses`). */
export const shopLayout = (): Layout => (layout ??= Layout.load());

// ---------------------------------------------------------------- virtual time

interface Job {
  at: number;
  seq: number;
  fn: () => void;
}

/** The visit's event loop: timers and network responses run in time order as the visitor waits. */
export class Clock {
  private jobs: Job[] = [];
  private seq = 0;

  constructor(public now: number) {}

  get t(): number {
    return round(this.now);
  }

  at(when: number, fn: () => void): void {
    this.jobs.push({ at: Math.max(when, this.now), seq: this.seq++, fn });
  }

  after(ms: number, fn: () => void): void {
    this.at(this.now + ms, fn);
  }

  /** Runs the jobs due by `to`, in order, then moves the clock to `to`. */
  advance(to: number): void {
    for (;;) {
      let next: Job | undefined;
      for (const j of this.jobs) if (j.at <= to && (!next || j.at < next.at || (j.at === next.at && j.seq < next.seq))) next = j;
      if (!next) break;
      this.jobs.splice(this.jobs.indexOf(next), 1);
      this.now = Math.max(this.now, next.at);
      next.fn();
    }
    this.now = Math.max(this.now, to);
  }

  wait(ms: number): void {
    this.advance(this.now + Math.max(0, ms));
  }

  clear(): void {
    this.jobs = [];
  }
}

// ---------------------------------------------------------------- the recorder

/** One request of the recorder: the envelope as posted to the intake, and when it was sent. */
export interface SimSegment {
  at: number;
  body: {
    v: 1;
    session: string;
    view: string;
    page: string;
    seq: number;
    from: number;
    to: number;
    url: string;
    w: number;
    h: number;
    privacy: string;
    sdk: string;
    /** The tab's clock when it was sent (the intake corrects skew with it). */
    sent_at: number;
    records: ReplayRecord[];
  };
}

/** What the recorder reads from the page. */
interface Page {
  clock: Clock;
  session: string;
  vp: Viewport;
  dom: ShopDom;
  /** Vertical scroll position. */
  sy: number;
  docHeight(): number;
}

const FIELD = /^(?:input|textarea|select)$/;

/** opsvorn-replay.js on one page load, fed by the simulation instead of DOM events. */
class Recorder {
  readonly ids = new IdMap();
  readonly segments: SimSegment[] = [];
  private buf: Array<{ r: ReplayRecord; n: number }> = [];
  private size = 0;
  private from = 0;
  private to = 0;
  private seq = 0;
  private view = '';
  private href = '';
  /** Last time the page reacted (DOM changes, scrolling, typing): a click with no reaction is dead. */
  private acted = 0;
  private closed = false;
  private moves: Array<[number, number, number]> = [];
  private moveAt = 0;
  private moveT = 0;
  private scrolling = false;
  /** Field values as last sent, so that only changes are recorded. */
  private values = new Map<number, string>();

  constructor(
    private p: Page,
    readonly page: string,
  ) {}

  private push(r: ReplayRecord): void {
    if (this.closed) return;
    const n = JSON.stringify(r).length + 1;
    this.buf.push({ r, n });
    this.size += n;
    if (!this.from || r.t < this.from) this.from = r.t;
    if (r.t > this.to) this.to = r.t;
    if (this.size >= MAX_BUFFER || this.buf.length >= 5000) this.flush();
  }

  private flushMoves(): void {
    const p = this.moves;
    this.moves = [];
    if (p.length) this.push({ t: this.moveAt, k: 'move', p });
  }

  flush(unload = false): void {
    if (unload && this.scrolling) this.flushScrolls();
    this.flushMoves();
    if (!this.buf.length) return;
    const recs = this.buf;
    const { clock, session, vp } = this.p;
    const head = { v: 1 as const, session, view: this.view, page: this.page, from: this.from, to: this.to, url: this.href, w: vp.w, h: vp.h, privacy: 'mask-user-input', sdk: REPLAY_SDK };
    this.buf = [];
    this.size = this.from = this.to = 0;
    const send = (list: typeof recs) => this.segments.push({ at: clock.t, body: { ...head, seq: this.seq++, sent_at: clock.t, records: list.map((b) => b.r) } });
    if (!unload) {
      send(recs);
      return;
    }
    // At unload the recorder uses sendBeacon, which takes about 60 KB per request.
    let part: typeof recs = [];
    let len = 0;
    for (const b of recs) {
      if (part.length && len + b.n - 1 > BEACON - 1000) {
        send(part);
        part = [];
        len = 0;
      }
      part.push(b);
      len += b.n;
    }
    send(part);
  }

  private prime(el: VEl, all: boolean): void {
    if (FIELD.test(el.tag) && el.id !== undefined && (all || !this.values.has(el.id))) this.values.set(el.id, stars(el.value ?? ''));
    for (const c of el.c) if (isEl(c)) this.prime(c, all);
  }

  private snapshot(dh = this.p.docHeight()): void {
    const { clock, dom, vp } = this.p;
    this.flushMoves();
    this.acted = clock.t;
    this.push({ t: this.acted, k: 'meta', href: this.href, w: vp.w, h: vp.h, dh });
    this.push({ t: this.acted, k: 'full', node: serDoc(dom, this.ids), sx: 0, sy: round(this.p.sy) });
    this.prime(dom.html, true);
    this.flush();
  }

  /** Starts recording: a snapshot, then a flush every five seconds. */
  attach(view: string, href: string): void {
    this.startView(view, href);
    const tick = () => {
      if (this.closed) return;
      this.flush();
      this.p.clock.after(TICK, tick);
    };
    this.p.clock.after(TICK, tick);
  }

  /**
   * A new RUM view (a route change): what was recorded goes out, then a snapshot. pushState runs
   * before the app renders, so the snapshot has the new URL over the old page and its height `dh`.
   */
  startView(view: string, href: string, dh?: number): void {
    if (this.closed) return;
    this.flush();
    this.view = view;
    this.href = href;
    this.snapshot(dh);
  }

  mutated(b: Batch): void {
    if (this.closed) return;
    const r = b.record(this.p.clock.t, this.ids, this.p.dom.html);
    if (!r) return;
    this.acted = r.t;
    this.push(r);
    this.prime(this.p.dom.html, false);
  }

  click(el: VEl, x: number, y: number): void {
    if (this.closed || el.id === undefined) return;
    const t = this.p.clock.t;
    const c = { t, k: 'click' as const, id: el.id, x: round(x), y: round(y), px: round(x), py: round(y) + round(this.p.sy), tg: describe(el) };
    this.push(c);
    if (deadCandidate(el)) this.p.clock.at(t + 1000, () => this.acted < c.t && this.push({ ...c, k: 'dead' }));
  }

  scrolled(): void {
    if (this.closed) return;
    this.acted = this.p.clock.t;
    if (this.scrolling) return;
    this.scrolling = true;
    this.p.clock.after(100, () => this.flushScrolls());
  }

  private flushScrolls(): void {
    if (!this.scrolling) return;
    this.scrolling = false;
    this.push({ t: this.p.clock.t, k: 'scroll', id: this.ids.of(this.p.dom.doc), x: 0, y: round(this.p.sy), dh: this.p.docHeight() });
  }

  input(el: VEl): void {
    if (this.closed || el.id === undefined) return;
    const t = this.p.clock.t;
    this.acted = t;
    const v = stars(el.value ?? '');
    if (this.values.get(el.id) === v) return;
    this.values.set(el.id, v);
    this.push({ t, k: 'input', id: el.id, v });
  }

  move(x: number, y: number): void {
    if (this.closed) return;
    const t = this.p.clock.t;
    if (t - this.moveT < 50) return;
    this.moveT = t;
    if (!this.moves.length) this.moveAt = t;
    this.moves.push([round(x), round(y), t - this.moveAt]);
    if (t - this.moveAt >= 500) this.flushMoves();
  }

  focus(el: VEl | null): void {
    if (this.closed || (el && el.id === undefined)) return;
    this.push({ t: this.p.clock.t, k: 'focus', id: el ? el.id! : null });
  }

  log(l: 'warn' | 'error', m: string): void {
    this.push({ t: this.p.clock.t, k: 'log', l, m: m.slice(0, 500) });
  }

  /** The tab is closed: `visibilitychange` to hidden, and the last records go out as beacons. */
  close(): void {
    if (this.closed) return;
    this.push({ t: this.p.clock.t, k: 'vis', v: false });
    this.flush(true);
    this.closed = true;
  }
}

// ---------------------------------------------------------------- a visit

interface Route {
  kind: RouteKind;
  product?: Product;
  query?: string;
}

function routeOf(path: string): Route {
  const u = new URL(path, SHOP);
  const m = /^\/products\/(\d+)$/.exec(u.pathname);
  if (m) return { kind: 'product', product: productById(Number(m[1])) };
  if (u.pathname === '/search') return { kind: 'search', query: (u.searchParams.get('q') ?? '').trim() };
  if (u.pathname === '/cart') return { kind: 'cart' };
  if (u.pathname === '/account') return { kind: 'account' };
  return { kind: 'home' };
}

interface RumView {
  id: string;
  ctx: { url: string; referrer?: string };
  start: number;
  loadingType: 'initial_load' | 'route_change';
  kind: RouteKind;
  ttfb?: number;
  fcp?: number;
  /** When the page had loaded (computed when its requests start). */
  ready: number | null;
  lcpAt: number | null;
  cls: number;
  clicked: boolean;
}

/** A RUM event and when the SDK would have sent it. */
export interface Emission {
  at: number;
  version: string;
  event: Record<string, unknown>;
}

interface PendingClick {
  el: VEl;
  name: string;
  target: string;
  times: number[];
  t: number;
  err: boolean;
  view: RumView;
}

export type Outcome = 'ok' | 'timeout' | 'error';

/** The RUM SDK's name for a clicked element; text nodes are joined with spaces, as the shop's markup has whitespace between tags. */
function actionName(el: VEl): string {
  const texts: string[] = [];
  const walk = (n: VNode) => {
    if (!isEl(n)) texts.push(n.x);
    else if (n.tag !== 'script' && n.tag !== 'style') n.c.forEach(walk);
  };
  walk(el);
  const s = el.a['data-opsvorn-action'] || el.a['aria-label'] || texts.join(' ') || el.a.title || el.a.alt || el.a.placeholder || el.a.name || '';
  return s.slice(0, 400).replace(/\s+/g, ' ').trim().slice(0, 100) || el.tag;
}

function textOf(n: VNode): string {
  if (!isEl(n)) return n.x;
  return n.tag === 'script' || n.tag === 'style' ? '' : n.c.map(textOf).join('');
}

function findId(el: VEl, id: string): VEl | null {
  if (el.a.id === id) return el;
  for (const c of el.c) {
    const found = isEl(c) ? findId(c, id) : null;
    if (found) return found;
  }
  return null;
}

export interface VisitOptions {
  name: string;
  seed: number;
  start: number;
  /** A client, or 'synthetic' for an Opsvorn browser check. */
  client: ClientName | 'synthetic';
  viewport?: ViewportName;
  country?: string;
  user?: Shopper;
  /** Product ids already in the cart (localStorage) when the visit starts. */
  cart?: number[];
  /** Keeps drawing session ids until one is sampled for replay (the intake drops the others). */
  sampled?: (session: string) => boolean;
}

/** One browser tab on the shop: the page, the visitor's hand, and both SDKs. */
export class Visit implements Page {
  readonly d: Dice;
  readonly clock: Clock;
  readonly session: string;
  readonly client: Client;
  readonly synthetic: boolean;
  readonly vpName: ViewportName;
  readonly vp: Viewport;
  readonly mobile: boolean;
  readonly country: Country;
  readonly context: Record<string, string>;
  readonly start: number;
  end = 0;
  user: Shopper | undefined;
  identifiedAt = Infinity;
  cart: Product[];
  dom!: ShopDom;
  rec: Recorder | null = null;
  path = '/';
  route: Route = { kind: 'home' };
  /** The route's content has rendered. */
  loaded = false;
  sy = 0;
  left = false;
  /** Outcome of the last checkout request. */
  lastOutcome: Outcome | null = null;
  readonly emissions: Emission[] = [];
  private view!: RumView;
  private rel: Release;
  private net: number;
  private speed: number;
  /** Slowness of the visitor's hand and typing (1 is typical). */
  private hand: number;
  private renderId = 0;
  private inflight = 0;
  private mx: number;
  private my: number;
  private focused: VEl | null = null;
  private pending: PendingClick | null = null;
  private seen = new Set<string>();
  private outcomes: Outcome[] = [];

  constructor(
    readonly world: ShopWorld,
    readonly opts: VisitOptions,
  ) {
    const d = (this.d = new Dice(opts.seed));
    this.synthetic = opts.client === 'synthetic';
    this.client = opts.client === 'synthetic' ? SYNTHETIC : CLIENTS[opts.client];
    this.vpName = opts.viewport ?? d.pick(this.client.viewports);
    this.vp = VIEWPORTS[this.vpName];
    this.mobile = this.vp.mobile;
    this.country = countryOf(opts.country ?? 'US');
    this.start = opts.start;
    this.clock = new Clock(opts.start);
    this.rel = releaseAt(world, opts.start);
    this.net = this.country.net * (this.mobile ? 1.35 : 1) * d.logn(1, 0.25);
    this.speed = this.client.speed * d.logn(1, 0.15);
    this.hand = this.synthetic ? 1 : d.logn(1, 0.18);
    this.context = this.synthetic ? { store: 'us' } : { ab_checkout: d.chance(0.5) ? 'v2' : 'control', store: this.country.store };
    let session = hex(d, 16);
    for (let i = 0; !this.synthetic && opts.sampled && !opts.sampled(session) && i < 200; i++) session = hex(d, 16);
    this.session = session;
    if (opts.user) {
      this.user = opts.user;
      this.identifiedAt = opts.start;
    }
    this.cart = (opts.cart ?? []).map(productById);
    this.mx = this.vp.w * (0.3 + d.float() * 0.4);
    this.my = this.vp.h * (0.15 + d.float() * 0.5);
  }

  get pathname(): string {
    return this.path.split('?')[0]!;
  }

  get label(): string {
    return this.user ? firstName(this.user.name) : 'Sign in';
  }

  /** Checkout requests from now on end this way (the heroes' stories). */
  force(...outcomes: Outcome[]): this {
    this.outcomes.push(...outcomes);
    return this;
  }

  // ---- what the RUM SDK sends

  private emit(v: RumView, ts: number, body: Record<string, unknown>, at = ts): void {
    this.emissions.push({ at: round(at), version: this.rel.version, event: { ts: round(ts), session_id: this.session, view_id: v.id, view: v.ctx, ...body } });
  }

  private resource(ts: number, type: string, url: string, duration: number, extra: { method?: string; status?: number; size?: number } = {}): number {
    const r: Record<string, unknown> = { type, url, duration: round(duration) };
    if (extra.method) r.method = extra.method;
    if (extra.status !== undefined) r.status = extra.status;
    if (extra.size) r.size = extra.size;
    this.emit(this.view, ts, { type: 'resource', resource: r });
    return ts + duration;
  }

  /** Images, styles and scripts come from the browser cache the second time. */
  private asset(ts: number, type: string, url: string, duration: number, size: number): number {
    if (this.seen.has(url)) return this.resource(ts, type, url, this.d.logn(6, 0.6));
    this.seen.add(url);
    return this.resource(ts, type, url, duration, { size });
  }

  /** An error now; a click in the second before it becomes an error click. */
  private raise(e: { message: string; type?: string; stack?: string; source: string; handling?: string; resource?: Record<string, unknown> }): void {
    const t = this.clock.t;
    if (this.pending && t - this.pending.t < 1000) this.pending.err = true;
    this.emit(this.view, t, { type: 'error', error: e });
  }

  private consoleError(message: string): void {
    this.rec?.log('error', message);
    this.raise({ message, source: 'console', handling: 'handled' });
  }

  private custom(name: string, attributes?: Record<string, unknown>): void {
    this.emit(this.view, this.clock.t, { type: 'action', action: { type: 'custom', name }, ...(attributes ? { attributes } : {}) });
  }

  private longTask(ts: number, duration: number): number {
    this.emit(this.view, ts, { type: 'long_task', long_task: { duration: round(duration) } });
    return ts + duration;
  }

  /** A call to the shop's API: its resource now, then the response (a network error from 500 up) and `done`. */
  private api(ts: number, method: string, path: string, status: number, duration: number, size: number, done?: () => void): number {
    const url = `${SHOP}${path}`;
    const end = this.resource(ts, 'fetch', url, duration, { method, status, size });
    this.inflight++;
    this.clock.at(end, () => {
      this.inflight--;
      if (status >= 500) this.raise({ message: `${method} ${url.split('?')[0]} failed: ${status}`, type: 'HttpError', source: 'network', resource: { method, url, status } });
      done?.();
    });
    return end;
  }

  private rumClick(el: VEl): void {
    const t = this.clock.t;
    let c = this.pending;
    if (c && c.el === el && t - c.t < 1000) c.times.push(t);
    else {
      this.flushClick();
      c = this.pending = { el, name: actionName(el), target: describe(el), times: [t], t, err: false, view: this.view };
    }
    c.t = t;
    const pending = c;
    this.clock.at(t + 1000, () => pending.t === t && this.pending === pending && this.flushClick());
  }

  private flushClick(): void {
    const c = this.pending;
    if (!c) return;
    this.pending = null;
    const frustration: string[] = [];
    if (c.times.some((t, i) => i > 1 && t - c.times[i - 2]! <= 1000)) frustration.push('rage_click');
    if (c.err) frustration.push('error_click');
    this.emit(c.view, c.times[0]!, { type: 'action', action: { type: 'click', name: c.name, target: c.target, count: c.times.length, frustration } }, this.clock.t);
    c.view.clicked = true;
  }

  private newView(loadingType: RumView['loadingType'], referrer?: string): void {
    this.view = { id: hex(this.d, 8), ctx: { url: SHOP + this.path, ...(referrer ? { referrer } : {}) }, start: this.clock.t, loadingType, kind: this.route.kind, ready: null, lcpAt: null, cls: 0, clicked: false };
  }

  private endView(): void {
    this.flushClick();
    const v = this.view;
    const end = this.clock.t;
    const loading = Math.min(v.ready ?? end, end) - v.start;
    const inp = v.clicked ? round(clamp(this.d.logn(PROFILES[v.kind].inp * this.speed, 0.45), 16, 4000)) : undefined;
    const common = { type: 'view', loading_type: v.loadingType, loading_time: round(loading), ttfb: v.ttfb, fcp: v.fcp };
    this.emit(v, v.start, { ...common, active: true, time_spent: round(Math.min(loading + 50, end - v.start)) }, Math.min(v.start + loading + 50, end));
    const lcp = v.loadingType === 'initial_load' && v.lcpAt !== null && v.lcpAt <= end ? round(Math.max(v.fcp ?? 0, v.lcpAt - v.start)) : undefined;
    this.emit(v, v.start, { ...common, active: false, time_spent: round(end - v.start), lcp, cls: Math.round(clamp(v.cls, 0, 2) * 10_000) / 10_000, inp }, end);
  }

  // ---- the shop (app.js)

  /** The page state's name in the measured layouts, or null while its content loads. */
  private layoutKey(): string | null {
    const r = this.route;
    switch (r.kind) {
      case 'home':
        return 'home';
      case 'product':
        return this.loaded ? `product:${r.product!.id}` : null;
      case 'search':
        return r.query && this.loaded && QUERIES.includes(r.query) ? `search:${r.query}` : 'search';
      case 'cart':
        return `cart:${Math.min(this.cart.length, 3)}`;
      case 'account':
        return this.user ? 'account:in' : 'account';
    }
  }

  docHeight(): number {
    const key = this.layoutKey();
    return key ? shopLayout().pageHeight(this.vpName, key, this.label, this.cart.length) : this.vp.h;
  }

  private mutate(fn: (b: Batch) => void): void {
    const b = new Batch();
    fn(b);
    this.rec?.mutated(b);
    if (this.focused && !this.attached(this.focused)) this.focused = null;
  }

  private attached(n: VNode): boolean {
    let p: VNode | null | undefined = n;
    while (p && p !== this.dom.html) p = p.parent;
    return p === this.dom.html;
  }

  find(key: string): VEl | null {
    return findKey(this.dom.html, key);
  }

  private updateNav(b: Batch): void {
    b.text(this.dom.count, String(this.cart.length));
    b.text(this.dom.account, this.label);
    for (const a of this.dom.links) b.toggle(a, 'active', activeLink(a, this.pathname));
  }

  private mainNow(): VNode[] {
    const r = this.route;
    switch (r.kind) {
      case 'home':
        return homeMain(false);
      case 'product':
        return productLoading();
      case 'search':
        return searchMain(r.query ?? '');
      case 'cart':
        return cartMain(this.cart);
      case 'account':
        return accountMain(this.user);
    }
  }

  /** The first page load: document, styles and bundles, then the app renders and the recorder starts. */
  open(path: string, referrer?: string): this {
    const { d, net, speed } = this;
    const start = this.clock.t;
    this.path = path;
    this.route = routeOf(path);
    this.newView('initial_load', referrer);
    const ttfb = round(clamp(d.logn(150 * net, 0.45), 25, 8000));
    const at = start + ttfb;
    const cssEnd = this.asset(at + 8, 'css', `${SHOP}/app.${this.rel.hash}.css`, d.logn(90 * net, 0.5), 38_912);
    const vendorEnd = this.asset(at + 12, 'script', `${SHOP}/vendor.${VENDOR_HASH}.js`, d.logn(260 * net, 0.5), 421_337);
    const appEnd = this.asset(at + 14, 'script', `${SHOP}/app.${this.rel.hash}.js`, d.logn(180 * net, 0.5), 186_204);
    this.asset(cssEnd + 4, 'font', FONT, d.logn(120 * net, 0.5), 98_304);
    const fcp = round(Math.max(ttfb + d.logn(420 * speed, 0.35), cssEnd - start + 16));
    this.view.ttfb = ttfb;
    this.view.fcp = fcp;
    this.clock.advance(Math.max(vendorEnd, appEnd, start + fcp) + d.logn(110 * speed, 0.4));
    this.dom = shopDom(this.label, this.cart.length, this.pathname, this.mainNow(), this.rel.hash);
    this.loaded = this.route.kind === 'cart' || this.route.kind === 'account' || (this.route.kind === 'search' && !this.route.query);
    this.loadRoute(true);
    // The RUM SDK loads the recorder for sessions sampled for replay.
    this.clock.wait(5 + d.logn(60 * net, 0.5));
    this.rec = new Recorder(this, hex(d, 8));
    this.rec.attach(this.view.id, SHOP + this.path);
    return this;
  }

  /** app.js go(): pushState (a new RUM view, and a snapshot, when the path changes), then render. */
  go(href: string): void {
    const u = new URL(href, SHOP);
    const before = this.pathname;
    const prev = this.view.ctx.url;
    const dh = this.docHeight();
    this.path = u.pathname + u.search;
    this.route = routeOf(this.path);
    if (u.pathname !== before) {
      this.endView();
      this.newView('route_change', prev);
      this.rec?.startView(this.view.id, SHOP + this.path, dh);
    }
    this.renderId++;
    this.loaded = this.route.kind === 'cart' || this.route.kind === 'account' || (this.route.kind === 'search' && !this.route.query);
    if (this.sy > 0) {
      this.sy = 0;
      this.clock.after(FRAME, () => this.rec?.scrolled());
    }
    this.mutate((b) => {
      this.updateNav(b);
      b.replace(this.dom.main, this.mainNow());
    });
    this.loadRoute(false);
  }

  /** The route's requests; the content renders when they answer, unless the visitor moved on. */
  private loadRoute(initial: boolean): void {
    const { d, net, speed, mobile } = this;
    const v = this.view;
    const id = this.renderId;
    const live = () => id === this.renderId;
    const profile = PROFILES[this.route.kind];
    const t0 = this.clock.t;
    let cls = d.chance(0.6) ? 0 : d.logn(0.015, 0.9);
    let ready: number;
    let lcpAt: number;
    switch (this.route.kind) {
      case 'home': {
        const heroEnd = this.asset(t0 + 2, 'image', `${CDN}/img/hero-summer-2400.jpg`, d.logn(900 * net * (mobile ? 1.3 : 1), 0.45), 1_148_211);
        const apiEnd = this.api(t0 + 4, 'GET', '/api/products?featured=1', 200, d.logn(110 * net, 0.4) + 20, 3_412, () => {
          if (!live()) return;
          const featured = findId(this.dom.main, 'featured');
          if (featured) this.mutate((b) => b.replace(featured, [featuredGrid()]));
          this.loaded = true;
        });
        let thumbs = apiEnd;
        for (const fid of FEATURED) thumbs = Math.max(thumbs, this.asset(apiEnd + d.int(8, 30), 'image', `${CDN}/img/p/${fid}-320.webp`, d.logn(120 * net, 0.5), 18_000 + (fid % 7) * 2_100));
        if (initial && mobile && d.chance(0.5)) this.longTask(t0 + d.int(20, 120), 50 + d.logn(70 * speed, 0.5));
        ready = Math.max(heroEnd, thumbs) + d.logn(profile.render * speed, 0.4);
        lcpAt = heroEnd + d.int(12, 40);
        cls = mobile ? d.logn(0.12, 0.7) : d.logn(0.035, 0.8);
        break;
      }
      case 'product': {
        const p = this.route.product!;
        const apiEnd = this.api(t0 + 3, 'GET', `/api/products/${p.id}`, 200, d.logn(70 * net, 0.4) + 15, 1_204, () => {
          if (!live()) return;
          this.loaded = true;
          this.mutate((b) => b.replace(this.dom.main, productMain(p)));
        });
        // 1.4.1 shipped the original 2400px PNG instead of the resized WebP.
        const big = this.rel.version === '1.4.1';
        const imgEnd = big
          ? this.asset(apiEnd + d.int(6, 20), 'image', `${CDN}/img/p/${p.id}-2400.png`, d.logn(1700 * net * (mobile ? 1.3 : 1), 0.4), 2_310_448)
          : this.asset(apiEnd + d.int(6, 20), 'image', `${CDN}/img/p/${p.id}-1200.webp`, d.logn(260 * net, 0.45), 186_122);
        if (big) cls = d.logn(0.17, 0.45);
        const recsEnd = this.resource(apiEnd + d.int(10, 40), 'fetch', `${RECS}/v2/recommendations?product=${p.id}`, d.logn(160 * net, 0.5), { method: 'GET', status: 200, size: 2_048 });
        if (d.chance(0.3)) this.longTask(apiEnd + d.int(5, 30), 50 + d.logn(85 * speed, 0.4));
        ready = Math.max(imgEnd, recsEnd) + d.logn(profile.render * speed, 0.4);
        lcpAt = imgEnd + d.int(10, 30);
        break;
      }
      case 'search': {
        const q = this.route.query ?? '';
        if (!q) {
          ready = t0 + d.logn(profile.render * speed, 0.4);
          lcpAt = ready;
          break;
        }
        const apiEnd = this.api(t0 + 3, 'GET', `/api/search?q=${encodeURIComponent(q)}`, 200, d.logn(1350, 0.35) + net * 60, 6_144);
        // Results are "ranked" on the main thread before they render.
        let cursor = apiEnd + 2;
        for (let i = d.int(1, 3); i > 0; i--) cursor = this.longTask(cursor, 50 + d.logn(150 * speed, 0.35)) + d.int(1, 15);
        this.clock.at(cursor, () => {
          if (!live()) return;
          const results = findId(this.dom.main, 'results');
          this.loaded = true;
          if (results) this.mutate((b) => b.replace(results, resultsOf(q)));
        });
        let images = cursor;
        for (const p of searchResults(q).slice(0, 6)) images = Math.max(images, this.asset(cursor + d.int(5, 25), 'image', `${CDN}/img/p/${p.id}-320.webp`, d.logn(120 * net, 0.5), 18_000 + (p.id % 7) * 2_100));
        ready = images + d.logn(profile.render * speed, 0.4);
        lcpAt = cursor + d.int(10, 30);
        break;
      }
      case 'cart': {
        const apiEnd = this.api(t0 + 3, 'GET', '/api/cart', 200, d.logn(60 * net, 0.4) + 10, 640);
        const payEnd = this.asset(t0 + d.int(5, 15), 'script', STRIPE_JS, d.logn(340 * net, 0.5), 96_512);
        ready = Math.max(apiEnd, payEnd) + d.logn(profile.render * speed, 0.4);
        lcpAt = apiEnd + d.int(10, 30);
        break;
      }
      case 'account': {
        const known = this.identifiedAt <= t0;
        const apiEnd = this.api(t0 + 3, 'GET', '/api/me', known ? 200 : 401, d.logn(45 * net, 0.4) + 8, known ? 312 : 64);
        ready = apiEnd + d.logn(profile.render * speed, 0.4);
        lcpAt = ready;
        break;
      }
    }
    if (v.ready === null) {
      v.ready = ready;
      v.lcpAt = lcpAt;
      v.cls = cls;
    }
  }

  /** What a click on an element does in the shop. */
  private effect(el: VEl): void {
    if (el.tag === 'a' && 'data-link' in el.a) {
      const href = el.a.href ?? '/';
      if (href !== this.path) this.go(href);
      return;
    }
    switch (el.key) {
      case 'add':
        return this.addToCart();
      case 'apply':
        // "Apply coupon" has thrown since 1.4.1: the coupon lookup returns null. Nothing changes on the page.
        return this.raise({ ...couponError(this.client.family, this.rel.hash), source: 'source', handling: 'unhandled' });
      case 'checkout':
        return this.checkout();
      case 'search-btn': {
        const q = (this.find('q')?.value ?? '').trim();
        this.custom('search', { query: q });
        return this.go(`/search?q=${encodeURIComponent(q)}`);
      }
      case 'signin':
        return this.signIn();
    }
  }

  private addToCart(): void {
    const p = this.route.product!;
    const note = this.find('note');
    this.api(this.clock.t + 4, 'POST', '/api/cart', 201, this.d.logn(90 * this.net, 0.4) + 10, 96, () => {
      this.cart.push(p);
      this.mutate((b) => {
        this.updateNav(b);
        if (note && this.attached(note)) b.text(note, `${p.name} is in your cart.`);
      });
      this.custom('add_to_cart', { product: p.id, price: p.price });
    });
  }

  private checkoutOutcome(): Outcome {
    const forced = this.outcomes.shift();
    if (forced) return forced;
    const t = this.clock.t;
    if (t >= this.world.outage && this.d.chance(0.04 + 0.17 * Math.min(1, (t - this.world.outage) / (12 * MIN)))) return 'timeout';
    return this.d.chance(0.03) ? 'error' : 'ok';
  }

  private checkout(): void {
    const note = this.find('note');
    if (note) this.mutate((b) => b.text(note, 'Placing your order…'));
    const outcome = (this.lastOutcome = this.checkoutOutcome());
    const { d, net } = this;
    const duration = outcome === 'timeout' ? d.logn(3100, 0.08) : outcome === 'error' ? d.logn(600 * net, 0.4) + 200 : d.logn(650 * net, 0.35) + 150;
    this.api(this.clock.t + 4, 'POST', '/api/checkout', outcome === 'ok' ? 200 : 502, duration, outcome === 'ok' ? 220 : 64, () => {
      const ok = outcome === 'ok';
      if (!ok) this.consoleError('Checkout failed: Payment provider unavailable');
      if (note && this.attached(note)) this.mutate((b) => b.text(note, ok ? 'Order placed!' : 'Payment failed. Please try again.'));
      if (ok) this.custom('checkout', { items: this.cart.length, value: Math.round(this.cart.reduce((sum, p) => sum + p.price, 0) * 100) / 100 });
    });
  }

  private signIn(): void {
    const name = (this.find('name')?.value ?? '').trim();
    const email = (this.find('email')?.value ?? '').trim().toLowerCase();
    this.user = shopper(name, email);
    this.identifiedAt = this.clock.t;
    this.custom('sign_in');
    this.mutate((b) => {
      b.replace(this.dom.main, accountMain(this.user));
      this.updateNav(b);
    });
  }

  // ---- the visitor's hand

  private el(key: string): VEl {
    const el = this.find(key);
    if (!el) throw new Error(`replay demo: "${this.opts.name}" looks for "${key}" on ${this.path}`);
    return el;
  }

  has(key: string): boolean {
    return this.find(key) !== null;
  }

  /** An element's measured box: in the page, or in the viewport for the sticky header. */
  private place(key: string): Placed {
    return shopLayout().place(this.vpName, this.layoutKey() ?? '(loading)', key, this.label, this.cart.length);
  }

  /** Where in a box the visitor clicks: near the middle; a script clicks the exact centre. */
  private aim(b: Box): [number, number] {
    if (this.synthetic) return [b[0] + b[2] / 2, b[1] + b[3] / 2];
    const f = () => clamp(0.5 + this.d.normal() * 0.14, 0.15, 0.85);
    return [b[0] + b[2] * f(), b[1] + b[3] * f()];
  }

  /** Scrolls an element into view when it is not (below the header); returns the point to aim at in the viewport. */
  private reveal(key: string): [number, number] {
    const { box, fixed } = this.place(key);
    const [x, y] = this.aim(box);
    if (fixed) return [x, y];
    const top = shopLayout().headerHeight(this.vpName, this.label, this.cart.length);
    const inView = y - this.sy;
    if (inView < top + 8 || inView > this.vp.h - 16) {
      const room = this.vp.h - top;
      this.scrollTo(y - top - room * (this.synthetic ? 0.5 : 0.25 + this.d.float() * 0.3));
    }
    return [x, y - this.sy];
  }

  private setScroll(y: number): void {
    const next = round(clamp(y, 0, Math.max(0, this.docHeight() - this.vp.h)));
    if (next === round(this.sy)) return;
    this.sy = next;
    this.rec?.scrolled();
  }

  /** Runs `step` on every frame for `ms`, with the eased progress. */
  private animate(ms: number, step: (s: number) => void, ease: (s: number) => number = (s) => s): void {
    const t0 = this.clock.now;
    const frames = Math.max(1, Math.round(ms / FRAME));
    for (let i = 1; i <= frames; i++) {
      this.clock.advance(t0 + i * FRAME);
      step(ease(i / frames));
    }
  }

  /** Scrolls the page: wheel flicks on a desktop, swipes on a phone, at once for a script. */
  scrollTo(target: number): this {
    const max = Math.max(0, this.docHeight() - this.vp.h);
    const to = round(clamp(target, 0, max));
    if (Math.abs(to - this.sy) < 2) return this;
    if (this.synthetic) this.setScroll(to);
    else if (this.mobile) this.swipeTo(to);
    else this.wheelTo(to);
    return this;
  }

  private wheelTo(target: number): void {
    const d = this.d;
    for (let n = 0; Math.abs(target - this.sy) >= 2 && n < 30; n++) {
      const from = this.sy;
      const to = from + Math.sign(target - from) * Math.min(Math.abs(target - from), d.int(300, 700));
      this.animate(d.logn(340, 0.25) * this.hand, (s) => this.setScroll(from + (to - from) * s), easeOut);
      if (Math.abs(target - this.sy) >= 2) this.clock.wait(d.logn(260, 0.5) * this.hand);
    }
  }

  /** Finger drags (recorded as touch moves) followed by momentum. */
  private swipeTo(target: number): void {
    const d = this.d;
    for (let n = 0; Math.abs(target - this.sy) >= 2 && n < 30; n++) {
      const from = this.sy;
      const dir = Math.sign(target - from);
      const total = Math.min(Math.abs(target - from), d.int(260, 950));
      const drag = Math.min(total, d.int(110, round(this.vp.h * 0.4)));
      const x0 = clamp(this.vp.w * (0.5 + d.normal() * 0.12), 24, this.vp.w - 24);
      const y0 = this.vp.h * (dir > 0 ? 0.62 + d.float() * 0.2 : 0.22 + d.float() * 0.2);
      const drift = d.normal() * 10;
      this.animate(d.logn(170, 0.3) * this.hand, (s) => {
        this.mx = x0 + drift * s;
        this.my = y0 - dir * drag * s;
        this.rec?.move(this.mx, this.my);
        this.setScroll(from + dir * drag * s);
      });
      const mid = this.sy;
      const end = from + dir * total;
      if (Math.abs(end - mid) >= 2) this.animate(d.logn(560, 0.3), (s) => this.setScroll(mid + (end - mid) * s), easeOut);
      if (Math.abs(target - this.sy) >= 2) this.clock.wait(d.logn(420, 0.5) * this.hand);
    }
  }

  /** Moves the mouse to a point in the viewport: a smooth, slightly curved stroke, sometimes overshooting. */
  private glide(x: number, y: number): void {
    if (this.mobile) return;
    x = clamp(x, 1, this.vp.w - 2);
    y = clamp(y, 0, this.vp.h - 2);
    if (this.synthetic) {
      this.mx = x;
      this.my = y;
      this.rec?.move(x, y);
      return;
    }
    const d = this.d;
    const x0 = this.mx;
    const y0 = this.my;
    const dist = Math.hypot(x - x0, y - y0);
    if (dist < 3) return;
    const over = dist > 200 && d.chance(0.2);
    const k = over ? 1.03 + d.float() * 0.05 : 1;
    const tx = clamp(x0 + (x - x0) * k, 1, this.vp.w - 2);
    const ty = clamp(y0 + (y - y0) * k, 0, this.vp.h - 2);
    const bend = d.normal() * 0.12 * dist;
    const cx = (x0 + tx) / 2 - ((ty - y0) / dist) * bend;
    const cy = (y0 + ty) / 2 + ((tx - x0) / dist) * bend;
    this.stroke(x0, y0, cx, cy, tx, ty, (160 + 110 * Math.log2(dist / 30 + 1)) * this.hand);
    if (over) this.stroke(tx, ty, (tx + x) / 2, (ty + y) / 2, x, y, 110 + d.float() * 90);
  }

  private stroke(x0: number, y0: number, cx: number, cy: number, x1: number, y1: number, ms: number): void {
    this.animate(
      ms,
      (s) => {
        const u = 1 - s;
        this.mx = u * u * x0 + 2 * u * s * cx + s * s * x1;
        this.my = u * u * y0 + 2 * u * s * cy + s * s * y1;
        this.rec?.move(this.mx, this.my);
      },
      minJerk,
    );
  }

  /** Focus follows a press: fields always, buttons and links too except in Safari; anything else blurs. */
  private focus(el: VEl): void {
    const field = FIELD.test(el.tag);
    const next = field || ((el.tag === 'button' || el.tag === 'a') && this.client.family !== 'safari') ? el : null;
    if (next === this.focused) return;
    this.focused = next;
    this.rec?.focus(next);
  }

  /** A press at a point of the viewport: mousedown (focus), release, click; a tap adds the compatibility mouse move. */
  private press(el: VEl, x: number, y: number): void {
    const hold = this.synthetic ? 8 : this.d.logn(this.mobile ? 95 : 80, 0.3);
    if (this.mobile) {
      this.clock.wait(hold);
      this.mx = x;
      this.my = y;
      this.rec?.move(x, y);
      this.focus(el);
    } else {
      this.focus(el);
      this.clock.wait(hold);
    }
    this.rec?.click(el, x, y);
    this.rumClick(el);
    this.effect(el);
  }

  /** Enter in a field submits its form: the browser clicks the submit button, without a pointer position. */
  private submit(key: string): void {
    const el = this.el(key);
    const { box, fixed } = this.place(key);
    this.rec?.click(el, box[0] + box[2] / 2, box[1] + box[3] / 2 - (fixed ? 0 : this.sy));
    this.rumClick(el);
    this.effect(el);
  }

  private keyDelay(ch: string): number {
    return clamp(this.d.logn((this.mobile ? 240 : 140) * this.hand * (ch === ' ' ? 1.3 : 1), 0.45), 35, 1500);
  }

  private setValue(el: VEl, value: string): void {
    el.value = value;
    this.rec?.input(el);
  }

  // ---- what the scripts do

  /** Clicks (taps) a named element, scrolling to it and moving there first; `times` hammers it. */
  click(key: string, opts: { times?: number; gap?: number } = {}): this {
    if (this.left) return this;
    const el = this.el(key);
    const [x, y] = this.reveal(key);
    this.glide(x, y);
    if (!this.synthetic) this.clock.wait(this.d.logn(this.mobile ? 140 : 90, 0.4) * this.hand);
    const times = opts.times ?? 1;
    for (let i = 0; i < times && !this.left && this.attached(el); i++) {
      if (i > 0) this.clock.wait(this.d.logn(opts.gap ?? 210, 0.3));
      const jx = i && !this.synthetic ? this.d.normal() * 2.5 : 0;
      const jy = i && !this.synthetic ? this.d.normal() * 2.5 : 0;
      if (jx || jy) this.glide(x + jx, y + jy);
      this.press(el, x + jx, y + jy);
    }
    return this;
  }

  /** Types into a field: clicks it, replaces what is there and types at a human pace (a script fills it). */
  type(key: string, text: string, opts: { enter?: boolean } = {}): this {
    if (this.left) return this;
    const el = this.el(key);
    this.click(key);
    if (this.synthetic) this.setValue(el, text);
    else {
      // Select all first (no event) when the field has a value: the first key replaces it.
      if (el.value) this.clock.wait(this.d.logn(300, 0.35) * this.hand);
      let value = '';
      for (const ch of text) {
        if (this.d.chance(this.mobile ? 0.04 : 0.025)) {
          this.clock.wait(this.keyDelay(ch));
          this.setValue(el, value + 'qwertyuiopasdfghjklzxcvbnm'[this.d.int(0, 25)]!);
          this.clock.wait(this.d.logn(380, 0.4) * this.hand);
          this.setValue(el, value);
        }
        this.clock.wait(this.keyDelay(ch));
        value += ch;
        this.setValue(el, value);
      }
    }
    if (opts.enter) {
      this.clock.wait(this.synthetic ? 20 : this.d.logn(280, 0.35) * this.hand);
      this.submit(key === 'q' ? 'search-btn' : 'signin');
    }
    return this;
  }

  /** Rests the mouse on an element without clicking it. */
  hover(key: string, ms = this.d.logn(1400, 0.4)): this {
    if (this.left) return this;
    const [x, y] = this.reveal(key);
    this.glide(x, y);
    return this.wait(ms);
  }

  /** Reads for about `ms`; the mouse drifts now and then. */
  read(ms: number): this {
    const end = this.clock.now + ms;
    while (!this.left && this.clock.now < end) {
      this.clock.advance(Math.min(end, this.clock.now + this.d.logn(1500, 0.6)));
      if (this.clock.now < end && !this.mobile && !this.synthetic && this.d.chance(0.55)) {
        this.glide(this.mx + this.d.normal() * 90, this.my + this.d.normal() * 60);
      }
    }
    return this;
  }

  /** Brings an element into view and reads around it. */
  glance(key: string, ms = this.d.logn(1800, 0.4)): this {
    if (this.left) return this;
    const [x, y] = this.reveal(key);
    if (!this.mobile) this.glide(x + this.d.normal() * 40, y + this.d.normal() * 25);
    return this.read(ms);
  }

  /** Scrolls down through the page to `depth` (a fraction of the scrollable height), reading on the way. */
  skim(depth: number): this {
    if (this.left) return this;
    const max = Math.max(0, this.docHeight() - this.vp.h);
    if (max < 40) return this.read(this.d.logn(2200, 0.5));
    const stops = this.d.int(1, 3);
    for (let i = 1; i <= stops; i++) this.scrollTo(max * depth * (i / stops)).read(this.d.logn(1700, 0.5));
    return this;
  }

  wait(ms: number): this {
    if (!this.left) this.clock.wait(ms);
    return this;
  }

  /** Waits until the page has loaded and no request is open, then takes a moment to see it. */
  settle(): this {
    if (this.left) return this;
    const limit = this.clock.now + 20_000;
    while (this.clock.now < limit && (!this.loaded || this.inflight > 0)) this.clock.wait(50);
    return this.wait(this.synthetic ? this.d.logn(60, 0.3) : this.d.logn(500, 0.5) * this.hand);
  }

  /** Closes the tab: the mouse heads for the tabs first, then the page is hidden. */
  leave(): this {
    if (this.left) return this;
    if (!this.mobile && !this.synthetic && this.d.chance(0.6)) this.glide(this.mx + this.d.normal() * 160, 0);
    this.endView();
    this.rec?.close();
    this.left = true;
    this.end = this.clock.t;
    this.clock.clear();
    return this;
  }

  result(): SimulatedVisit {
    if (!this.left) this.leave();
    const body = this.dom.html.c.find((c): c is VEl => isEl(c) && c.tag === 'body');
    return {
      name: this.opts.name,
      session: this.session,
      ua: this.client.ua,
      country: this.country.code,
      synthetic: this.synthetic,
      user: this.user,
      identifiedAt: this.identifiedAt,
      context: this.context,
      start: this.start,
      end: this.end,
      segments: this.rec?.segments ?? [],
      emissions: [...this.emissions].sort((a, b) => a.at - b.at),
      finalText: body ? textOf(body) : '',
    };
  }
}

// ---------------------------------------------------------------- what the demo records

export interface SimulatedVisit {
  name: string;
  session: string;
  ua: string;
  country: string;
  synthetic: boolean;
  user?: Shopper;
  /** When the visitor signed in (Infinity when they never did). */
  identifiedAt: number;
  context: Record<string, string>;
  start: number;
  end: number;
  segments: SimSegment[];
  /** The RUM SDK's events, in the order they were sent. */
  emissions: Emission[];
  /** The page's text when the tab closed: what the player shows at the end. */
  finalText: string;
}

interface Plan {
  name: string;
  start: number;
  client: ClientName | 'synthetic';
  viewport?: ViewportName;
  country?: string;
  referrer?: string;
  user?: Shopper;
  cart?: number[];
  path: string;
  outcomes?: Outcome[];
  /** What the visitor does; all chance comes from the visit's dice, so a plan replays the same way. */
  script: (v: Visit) => void;
}

function runVisit(world: ShopWorld, plan: Plan, seed: number, sampled?: (session: string) => boolean): SimulatedVisit {
  const v = new Visit(world, { name: plan.name, seed, start: plan.start, client: plan.client, viewport: plan.viewport, country: plan.country, user: plan.user, cart: plan.cart, sampled });
  if (plan.outcomes) v.force(...plan.outcomes);
  v.open(plan.path, plan.referrer);
  plan.script(v);
  return v.leave().result();
}

const GOOGLE = 'https://www.google.com/';

/** The recordings the demo's story points at. */
function heroes(world: ShopWorld): Plan[] {
  const S = world.now;
  const checkoutCheck = (start: number, outcome: Outcome): Plan => ({
    name: 'Browser check: checkout journey',
    start,
    client: 'synthetic',
    viewport: 'd1280',
    country: 'US',
    path: '/',
    outcomes: [outcome],
    script: (v) => void v.settle().click('card-1001').settle().click('add').settle().click('nav-cart').settle().click('checkout').settle().wait(400),
  });
  return [
    {
      name: 'Maya: rage clicks on Checkout during the payment outage',
      start: S - 9 * MIN,
      client: 'winChrome',
      viewport: 'd1536',
      country: 'US',
      referrer: GOOGLE,
      user: SHOPPERS[0],
      cart: [1005],
      path: '/',
      outcomes: ['timeout', 'timeout', 'timeout', 'timeout', 'timeout', 'timeout'],
      script: (v) =>
        void v
          .settle()
          .skim(0.4)
          .glance('card-1004', 1300)
          .click('card-1004')
          .settle()
          .glance('desc', 2600)
          .click('add')
          .settle()
          .read(1100)
          .click('nav-cart')
          .settle()
          .read(2400)
          .click('checkout')
          .settle()
          .read(1900)
          .click('checkout')
          .wait(1200)
          .click('checkout', { times: 4, gap: 230 })
          .settle()
          .read(3200),
    },
    {
      name: 'Dead clicks on "Apply coupon"',
      start: S - 2 * HOUR - 40 * MIN,
      client: 'macSafari',
      viewport: 'd1440',
      country: 'GB',
      referrer: 'https://l.instagram.com/',
      path: '/',
      outcomes: ['ok'],
      script: (v) =>
        void v
          .settle()
          .read(1600)
          .click('hero-cta')
          .settle()
          .glance('card-1001', 1500)
          .click('card-1001')
          .settle()
          .glance('desc', 2200)
          .click('add')
          .settle()
          .read(900)
          .click('nav-cart')
          .settle()
          .read(1800)
          .click('apply')
          .wait(1500)
          .click('apply', { times: 3, gap: 320 })
          .read(2400)
          .click('checkout')
          .settle()
          .read(2600),
    },
    {
      name: 'Slow search on a phone',
      start: S - 22 * MIN,
      client: 'pixel',
      viewport: 'm412',
      country: 'IN',
      referrer: GOOGLE,
      path: '/search',
      script: (v) => void v.settle().type('q', 'rain jacket', { enter: true }).settle().glance('card-1002', 1200).click('card-1002').settle().glance('desc', 3500).read(1800),
    },
    {
      name: 'Abandoned cart',
      start: S - 5 * HOUR,
      client: 'winFirefox',
      viewport: 'd1536',
      country: 'DE',
      path: '/',
      script: (v) =>
        void v.settle().skim(0.6).glance('card-1003', 1200).click('card-1003').settle().glance('desc', 4200).click('add').settle().read(1400).click('nav-cart').settle().read(2200).hover('checkout', 2800).read(1600),
    },
    checkoutCheck(S - 4 * MIN, 'timeout'),
    checkoutCheck(S - 3 * HOUR - 4 * MIN, 'ok'),
    checkoutCheck(S - 6 * HOUR - 4 * MIN, 'ok'),
    {
      name: 'Sign in and buy on an iPhone',
      start: S - 7 * HOUR,
      client: 'iphone',
      viewport: 'm390',
      country: 'US',
      path: '/account',
      outcomes: ['ok'],
      script: (v) =>
        void v
          .settle()
          .type('name', 'Liam Chen')
          .type('email', 'liam.chen@example.com')
          .click('signin')
          .settle()
          .read(1200)
          .click('nav-shop')
          .settle()
          .skim(0.5)
          .click('card-1004')
          .settle()
          .glance('desc', 2400)
          .click('add')
          .settle()
          .click('nav-cart')
          .settle()
          .read(1500)
          .click('checkout')
          .settle()
          .read(2200),
    },
  ];
}

// ---------------------------------------------------------------- everyone else

const CLIENT_NAMES = Object.keys(CLIENTS) as ClientName[];
const pickProduct = (d: Dice) => d.weighted(CATALOG, (_, i) => PRODUCT_WEIGHTS[i] ?? 1);
const UTM = 'utm_source=newsletter&utm_medium=email&utm_campaign=summer-trail-sale';

function entryPath(d: Dice): string {
  switch (d.weighted(ENTRIES, ([, w]) => w)[0]) {
    case 'product':
      return `/products/${pickProduct(d).id}`;
    case 'search':
      return d.chance(0.6) ? `/search?q=${encodeURIComponent(d.pick(QUERIES))}` : '/search';
    case 'account':
      return '/account';
    case 'cart':
      return '/cart';
    default:
      return '/';
  }
}

/** One page of a wandering visit; false when the visitor leaves. */
function browse(v: Visit, d: Dice): boolean {
  const dwell = (kind: RouteKind, f: number) => d.logn(PROFILES[kind].dwell * f, 0.5);
  switch (v.route.kind) {
    case 'home': {
      if (d.chance(0.7)) v.skim(d.float() * 0.8);
      else v.read(dwell('home', 0.3));
      const r = d.float();
      if (r < 0.5) {
        const id = d.pick(FEATURED);
        v.glance(`card-${id}`, d.logn(900, 0.5)).click(`card-${id}`);
      } else if (r < 0.68) v.click(d.chance(0.35) ? 'hero-cta' : 'nav-search');
      else if (r < 0.74) v.click('nav-cart');
      else if (r < 0.79) v.click('nav-account');
      else return false;
      return true;
    }
    case 'product': {
      v.glance('desc', dwell('product', 0.35));
      if (v.cart.length < 3 && d.chance(0.35)) v.click('add').settle().read(d.logn(1200, 0.5));
      const r = d.float();
      if (r < 0.3) v.click('nav-cart');
      else if (r < 0.42) v.click('nav-search');
      else if (r < 0.66) v.click(d.chance(0.6) ? 'nav-shop' : 'brand');
      else return false;
      return true;
    }
    case 'search': {
      const q = v.route.query ?? '';
      const found = q ? searchResults(q).slice(0, 6) : [];
      if (!q) {
        v.read(d.logn(1400, 0.5));
        if (!d.chance(0.85)) return false;
        v.type('q', d.pick(QUERIES), { enter: true });
        return true;
      }
      if (!found.length) {
        v.read(d.logn(1800, 0.5));
        if (!d.chance(0.6)) return false;
        v.type('q', d.pick(QUERIES), { enter: true });
        return true;
      }
      v.read(d.logn(1200, 0.5));
      const r = d.float();
      if (r < 0.5) {
        const p = d.pick(found);
        v.glance(`card-${p.id}`, d.logn(900, 0.5)).click(`card-${p.id}`);
      } else if (r < 0.64) v.type('q', d.pick(QUERIES), { enter: true });
      else if (r < 0.7) v.click('nav-shop');
      else return false;
      return true;
    }
    case 'cart': {
      if (!v.cart.length) {
        v.read(d.logn(1600, 0.5));
        if (!d.chance(0.5)) return false;
        v.click('browse');
        return true;
      }
      v.read(dwell('cart', 0.12));
      if (d.chance(0.3)) {
        v.click('apply');
        if (d.chance(0.25)) v.wait(d.logn(900, 0.4)).click('apply', { times: d.int(3, 4), gap: d.logn(260, 0.3) });
        v.read(d.logn(1500, 0.5));
      }
      if (d.chance(0.55)) {
        v.click('checkout').settle();
        if (v.lastOutcome === 'timeout') {
          v.wait(800 + d.float() * 1200);
          if (d.chance(0.45)) {
            const n = d.int(2, 5);
            v.force(...Array.from({ length: n }, (): Outcome => 'timeout')).click('checkout', { times: n, gap: d.logn(240, 0.3) });
          }
        } else if (v.lastOutcome === 'error' && d.chance(0.4)) v.wait(d.logn(1500, 0.4)).click('checkout');
        v.settle().read(d.logn(2000, 0.5));
        if (v.lastOutcome === 'ok') return false;
      }
      const r = d.float();
      if (r < 0.14) v.click('nav-shop');
      else if (r < 0.24) v.click('nav-account');
      else if (r < 0.32) v.click('nav-search');
      else return false;
      return true;
    }
    case 'account': {
      if (!v.user && d.chance(0.55)) {
        const who = d.pick(SHOPPERS);
        const enter = d.chance(0.4);
        v.type('name', who.name).type('email', who.email, { enter });
        if (!enter) v.click('signin');
        v.settle().read(d.logn(1500, 0.5));
      } else v.read(dwell('account', 0.15));
      const r = d.float();
      if (r < 0.35) v.click('nav-shop');
      else if (r < 0.6) v.click('nav-cart');
      else return false;
      return true;
    }
  }
}

/** A visitor wandering the shop; `outage` ones come back to pay during the payment outage. */
function wanderPlan(d: Dice, name: string, start: number, outage = false): Plan {
  const ref = d.weighted(REFERRERS, (r) => r.weight);
  let path = outage ? (d.chance(0.5) ? '/cart' : `/products/${pickProduct(d).id}`) : entryPath(d);
  if (ref.utm) path += `${path.includes('?') ? '&' : '?'}${UTM}`;
  const views = d.int(2, 8);
  return {
    name,
    start,
    client: d.weighted(CLIENT_NAMES, (c) => CLIENTS[c].weight),
    country: d.weighted(COUNTRIES, (c) => c.weight).code,
    referrer: ref.url,
    user: d.chance(0.2) ? d.pick(SHOPPERS) : undefined,
    cart: outage || d.chance(0.12) ? [pickProduct(d).id] : [],
    path,
    script: (v) => {
      const deadline = v.clock.now + 15 * MIN;
      v.settle();
      for (let i = 0; i < views && !v.left && v.clock.now < deadline && browse(v, v.d); i++) v.settle();
    },
  };
}

const DEMO_SEED = 20_261_211;

/**
 * The demo's recordings: the story's visits, then `procedural` visitors over the last two days
 * (about one in eight during the payment outage). `sampled` keeps the sessions the intake records.
 */
export function demoVisits(world: ShopWorld, opts: { procedural?: number; sampled?: (session: string) => boolean; seed?: number } = {}): SimulatedVisit[] {
  const seed = opts.seed ?? DEMO_SEED;
  const d = new Dice(seed);
  const plans = heroes(world);
  const n = opts.procedural ?? 25;
  const late = Math.round(n / 8);
  for (let i = 0; i < n; i++) {
    const start = i < late ? world.now - (14 + d.float() * 19) * MIN : world.now - 20 * MIN - d.float() * (46 * HOUR - 20 * MIN);
    plans.push(wanderPlan(d, `Visitor ${i + 1}`, round(start), i < late));
  }
  return plans.map((p, i) => runVisit(world, p, seed + 7919 * (i + 1), opts.sampled)).sort((a, b) => a.start - b.start);
}

/** A visit that has just ended at `now`, for the demo's live traffic. Records after `now` (rare) are dropped. */
export function liveVisit(world: ShopWorld, now: number, seed: number, sampled?: (session: string) => boolean): SimulatedVisit {
  const plan = wanderPlan(new Dice(seed), 'Live visitor', now);
  let v = runVisit(world, plan, seed, sampled);
  for (let i = 0; i < 3 && v.end > now; i++) {
    plan.start = now - (v.end - v.start) - 1000;
    v = runVisit(world, plan, seed, sampled);
  }
  if (v.end > now) {
    v.segments = v.segments.filter((s) => s.at <= now);
    v.emissions = v.emissions.filter((e) => e.at <= now);
  }
  return v;
}
