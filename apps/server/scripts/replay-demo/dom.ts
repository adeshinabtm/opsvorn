// Session Replay demo (1/3): the Acme Outfitters shop of scripts/rum-demo/app.js as a small virtual
// DOM, serialized the way the browser recorder (src/telemetry/replay/sdk/opsvorn-replay.js) does under
// the default "mask-user-input" privacy level, with the shop's page changes turned into the
// recorder's mutation records. Used by the visit simulator (visits.ts) and by the layout
// measurements (measure-layout.ts), which render the same pages in Chromium.
import { readFileSync } from 'node:fs';
import type { ReplayAdd, ReplayDocumentNode, ReplayElementNode, ReplayMutationRecord, ReplayNode } from '../../src/shared/replay';
import { CATALOG, FEATURED, type Product, SHOP, searchCatalog } from '../rum-demo/traffic';

export const CSS = readFileSync(new URL('../rum-demo/shop.css', import.meta.url), 'utf8');
export const APP_HASH = 'c93e15d4';
export const VENDOR_HASH = '5e8a10c4';
export const QUERIES = ['tent', 'trail runner', 'rain jacket', 'backpack', 'headlamp', 'socks', 'trekking poles', 'water bottle', 'sleeping bag', 'trail'];

// ---------------------------------------------------------------- images

type Rgb = [number, number, number];
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const rgb = (c: Rgb) => `rgb(${c.map((v) => Math.round(v)).join(',')})`;
const svgUri = (svg: string) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

// The demo shop's images are inlined (the recorder keeps data: URIs as they are) so that the player
// shows them: a real recording references the site's image URLs, which the player loads from the site.
const GLYPHS: Record<string, string> = {
  Footwear: '<path d="M84 128c0-16 10-38 24-44l20 12c14 8 34 12 52 14l42 6c16 2 26 12 26 24v8H84z"/><rect x="80" y="146" width="172" height="12" rx="6"/>',
  Clothing: '<path d="M128 62l-42 20 14 34 18-7v74h84v-74l18 7 14-34-42-20c-4 13-15 20-32 20s-28-7-32-20z"/>',
  Camping: '<path d="M160 58l-84 104h168z"/><path fill="#fff" opacity=".35" d="M160 104l-24 58h48z"/>',
  Packs: '<rect x="114" y="58" width="92" height="110" rx="24"/><rect x="132" y="96" width="56" height="36" rx="8" fill="#fff" opacity=".3"/>',
  Accessories: '<circle cx="160" cy="110" r="46"/><circle cx="160" cy="110" r="20" fill="#fff" opacity=".35"/>',
};
const productImages = new Map<number, string>();

/** A product illustration (the RUM dev server's): a category glyph on a gradient. */
export function productImage(p: Product): string {
  let uri = productImages.get(p.id);
  if (!uri) {
    const hue = (p.id * 47) % 360;
    uri = svgUri(
      `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220" viewBox="0 0 320 220"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 70% 90%)"/><stop offset="1" stop-color="hsl(${(hue + 30) % 360} 55% 74%)"/></linearGradient></defs><rect width="320" height="220" fill="url(#g)"/><g fill="hsl(${hue} 40% 30%)" opacity=".85">${GLYPHS[p.category] ?? GLYPHS.Accessories}</g></svg>`,
    );
    productImages.set(p.id, uri);
  }
  return uri;
}

/** The home page's sunrise over the mountains (the RUM dev server's hero bitmap, drawn as an SVG). */
function heroSvg(): string {
  const w = 800;
  const h = 500;
  const stops: Array<[number, Rgb]> = [
    [0, [38, 42, 104]],
    [0.38, [176, 96, 140]],
    [0.56, [246, 150, 112]],
    [0.7, [255, 212, 150]],
    [1, [255, 212, 150]],
  ];
  const skyAt = (y: number): Rgb => {
    const f = y / h;
    for (let i = 1; i < stops.length; i++) if (f <= stops[i]![0]) return mix(stops[i - 1]![1], stops[i]![1], (f - stops[i - 1]![0]) / (stops[i]![0] - stops[i - 1]![0]));
    return stops[stops.length - 1]![1];
  };
  const layers: Array<{ base: number; waves: Array<[number, number, number]>; color: Rgb; haze: number }> = [
    { base: 285, waves: [[48, 110, 0.6], [20, 41, 2.1], [7, 13, 0]], color: [150, 108, 150], haze: 0.35 },
    { base: 345, waves: [[55, 150, 2.4], [18, 57, 0.3], [6, 17, 1]], color: [88, 64, 112], haze: 0.15 },
    { base: 420, waves: [[24, 180, 1.2], [12, 63, 0], [4, 9, 0.4]], color: [40, 34, 62], haze: 0 },
  ];
  const defs: string[] = [
    `<linearGradient id="s" x1="0" y1="0" x2="0" y2="1">${stops.map(([o, c]) => `<stop offset="${o}" stop-color="${rgb(c)}"/>`).join('')}</linearGradient>`,
    '<radialGradient id="glow" cx="560" cy="318" r="222" gradientUnits="userSpaceOnUse"><stop offset=".23" stop-color="#ffe2aa" stop-opacity=".55"/><stop offset=".62" stop-color="#ffe2aa" stop-opacity=".14"/><stop offset="1" stop-color="#ffe2aa" stop-opacity="0"/></radialGradient>',
  ];
  const shapes: string[] = [];
  layers.forEach((l, i) => {
    const points: string[] = [];
    let top = h;
    for (let x = 0; x <= w; x += 10) {
      const y = l.base - l.waves.reduce((s, [amp, len, phase]) => s + amp * Math.sin(x / len + phase), 0);
      top = Math.min(top, y);
      points.push(`${x},${Math.round(y * 10) / 10}`);
    }
    const color = mix(l.color, skyAt(l.base), l.haze);
    defs.push(
      `<linearGradient id="r${i}" gradientUnits="userSpaceOnUse" x1="0" y1="${Math.round(top)}" x2="0" y2="${Math.round(top + 278)}"><stop offset="0" stop-color="${rgb(color)}"/><stop offset="1" stop-color="${rgb(mix(color, [12, 10, 24], 0.5))}"/></linearGradient>`,
    );
    shapes.push(`<polygon fill="url(#r${i})" points="${points.join(' ')} ${w},${h} 0,${h}"/>`);
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs>${defs.join('')}</defs><rect width="${w}" height="${h}" fill="url(#s)"/><circle cx="560" cy="318" r="222" fill="url(#glow)"/><circle cx="560" cy="318" r="52" fill="#fff4d6"/>${shapes.join('')}</svg>`;
}
export const HERO_IMAGE = svgUri(heroSvg());

// ---------------------------------------------------------------- virtual DOM

export interface VText {
  x: string;
  id?: number;
  parent?: VEl | null;
}

export interface VEl {
  tag: string;
  /** Attributes in document order. */
  a: Record<string, string>;
  c: VNode[];
  id?: number;
  parent?: VEl | null;
  /** Name of the element in the measured layouts (layout.json). */
  key?: string;
  /** Current value of a form field. */
  value?: string;
}

export type VNode = VEl | VText;
type Kid = VNode | string | null | undefined | false | Kid[];

export const isEl = (n: VNode): n is VEl => 'tag' in n;
const FIELD = /^(?:input|textarea|select)$/;

function append(el: VEl, kids: Kid[]): void {
  for (const k of kids) {
    if (Array.isArray(k)) append(el, k);
    else if (k) {
      const n: VNode = typeof k === 'string' ? { x: k } : k;
      n.parent = el;
      el.c.push(n);
    }
  }
}

/** An element; the attribute `$k` names it for the layouts. */
export function h(tag: string, attrs: Record<string, string | undefined> | null = null, ...kids: Kid[]): VEl {
  const el: VEl = { tag, a: {}, c: [] };
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined) continue;
    if (k === '$k') el.key = v;
    else el.a[k] = v;
  }
  if (FIELD.test(tag)) el.value = el.a.value ?? '';
  append(el, kids);
  return el;
}

export function findKey(root: VEl, key: string): VEl | null {
  if (root.key === key) return root;
  for (const c of root.c) {
    if (!isEl(c)) continue;
    const found = findKey(c, key);
    if (found) return found;
  }
  return null;
}

function topOf(n: VNode): VNode {
  let top = n;
  while (top.parent) top = top.parent;
  return top;
}

/** `classList.toggle(cls, on)`: true when the class attribute changed. */
export function toggleClass(el: VEl, cls: string, on: boolean): boolean {
  const list = (el.a.class ?? '').split(/\s+/).filter(Boolean);
  const i = list.indexOf(cls);
  if (on === i >= 0) return false;
  if (on) list.push(cls);
  else list.splice(i, 1);
  el.a.class = list.join(' ');
  return true;
}

/** The recorder's short description of a clicked element: tag, id and two classes. */
export function describe(el: VEl): string {
  const cls = (el.a.class ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.');
  const id = el.a.id && /^[\w-]{1,40}$/.test(el.a.id) ? `#${el.a.id}` : '';
  return `${el.tag}${id}${cls ? `.${cls}` : ''}`.slice(0, 100);
}

/** Clicks on these can be dead clicks (links with an href and form fields never are). */
export function deadCandidate(el: VEl): boolean {
  if (/^(?:input|textarea|select|option|label|video|audio|summary|details|html|body)$/.test(el.tag)) return false;
  if (el.tag === 'a') return !('href' in el.a);
  return el.tag === 'button' || el.a.role === 'button';
}

// ---------------------------------------------------------------- the shop's pages (app.js)

export const money = (n: number) => `$${n.toFixed(2)}`;
export const firstName = (name: string) => name.split(' ')[0]!;
export const productById = (id: number) => CATALOG.find((p) => p.id === id)!;

const card = (p: Product) =>
  h(
    'a',
    { class: 'card', href: `/products/${p.id}`, 'data-link': '', $k: `card-${p.id}` },
    h('img', { src: productImage(p), alt: '', width: '320', height: '220' }),
    h('span', { class: 'name' }, p.name),
    h('span', { class: 'price' }, money(p.price)),
  );
const grid = (products: Product[]) => h('div', { class: 'grid' }, products.map(card));

export const featuredGrid = () => grid(FEATURED.map(productById));

export function homeMain(loaded: boolean): VNode[] {
  return [
    h(
      'section',
      { class: 'hero' },
      h('img', { src: HERO_IMAGE, alt: 'A mountain ridge at sunrise', $k: 'hero' }),
      h(
        'div',
        { class: 'hero-copy' },
        h('h1', null, 'Summer trail sale'),
        h('p', null, 'Up to 30% off packs, tents and trail runners.'),
        h('a', { class: 'btn primary', href: '/search?q=trail', 'data-link': '', $k: 'hero-cta' }, 'Shop the sale'),
      ),
    ),
    h('h2', null, 'Featured gear'),
    h('div', { id: 'featured' }, loaded ? featuredGrid() : h('div', { class: 'grid' }, [0, 1, 2, 3].map(() => h('div', { class: 'card skeleton' })))),
  ];
}

export const productLoading = (): VNode[] => [h('p', { class: 'muted' }, 'Loading…')];

export function productMain(p: Product): VNode[] {
  return [
    h(
      'article',
      { class: 'product' },
      h('img', { src: productImage(p), alt: p.name, width: '480', height: '330', $k: 'p-img' }),
      h(
        'div',
        null,
        h('p', { class: 'muted' }, p.category),
        h('h1', null, p.name),
        h('p', { class: 'price big' }, money(p.price)),
        h('p', { $k: 'desc' }, p.description),
        h('button', { class: 'btn primary', id: 'add-to-cart', type: 'button', $k: 'add' }, 'Add to cart'),
        h('p', { class: 'note', role: 'status', $k: 'note' }),
      ),
    ),
  ];
}

/** The search results as the shop ranks them: most query words in the name first, then cheapest. */
export function searchResults(q: string): Product[] {
  const words = q.toLowerCase().split(/\s+/);
  const score = (p: Product) => words.filter((w) => p.name.toLowerCase().includes(w)).length;
  return searchCatalog(q)
    .slice()
    .sort((a, b) => score(b) - score(a) || a.price - b.price);
}

export function searchMain(q: string): VNode[] {
  return [
    h('h1', null, 'Search'),
    h(
      'form',
      { class: 'search', role: 'search' },
      h('label', { for: 'q', class: 'sr-only' }, 'Search products'),
      h('input', { id: 'q', name: 'q', value: q, placeholder: 'Tents, packs, trail runners…', autocomplete: 'off', $k: 'q' }),
      h('button', { class: 'btn primary', type: 'submit', $k: 'search-btn' }, 'Search'),
    ),
    h('div', { id: 'results', $k: 'results' }, q ? h('p', { class: 'muted' }, `Searching for “${q}”…`) : null),
  ];
}

export function resultsOf(q: string): VNode[] {
  const ranked = searchResults(q);
  return [ranked.length ? grid(ranked) : h('p', { class: 'muted' }, `Nothing matches “${q}”.`)];
}

export function cartMain(cart: Product[]): VNode[] {
  if (!cart.length) {
    return [h('section', { class: 'empty' }, h('h1', null, 'Your cart is empty'), h('a', { class: 'btn primary', href: '/', 'data-link': '', $k: 'browse' }, 'Browse gear'))];
  }
  const total = cart.reduce((sum, p) => sum + p.price, 0);
  return [
    h('h1', null, 'Your cart'),
    h(
      'ul',
      { class: 'lines' },
      cart.map((p, i) => h('li', { $k: `line-${i}` }, h('span', null, p.name), h('span', { class: 'price' }, money(p.price)))),
    ),
    h(
      'div',
      { class: 'coupon' },
      h('label', { for: 'coupon' }, 'Coupon code'),
      h('input', { id: 'coupon', value: 'SUMMER30', $k: 'coupon' }),
      h('button', { class: 'btn', id: 'apply-coupon', type: 'button', $k: 'apply' }, 'Apply coupon'),
    ),
    h('p', { class: 'total' }, 'Total ', h('strong', { id: 'total', $k: 'total' }, money(total))),
    h('button', { class: 'btn primary', id: 'checkout', type: 'button', $k: 'checkout' }, 'Checkout'),
    h('p', { class: 'note error', role: 'alert', $k: 'note' }),
  ];
}

export function accountMain(user?: { name: string; email: string } | null): VNode[] {
  if (user) {
    return [
      h('h1', null, `Hi ${firstName(user.name)}`),
      h('p', { class: 'muted' }, `Signed in as ${user.email}`),
      h('button', { class: 'btn', id: 'sign-out', type: 'button', $k: 'signout' }, 'Sign out'),
    ];
  }
  return [
    h('h1', null, 'Sign in'),
    h(
      'form',
      { class: 'form', id: 'sign-in' },
      h('label', null, 'Name ', h('input', { name: 'name', value: 'Ada Lovelace', required: '', $k: 'name' })),
      h('label', null, 'Email ', h('input', { name: 'email', type: 'email', value: 'ada@example.com', required: '', $k: 'email' })),
      h('button', { class: 'btn primary', type: 'submit', $k: 'signin' }, 'Sign in'),
    ),
  ];
}

/** The shop's page: the static shell of index.html around `main#app`. */
export interface ShopDom {
  doc: { id?: number; dt: { id?: number } };
  html: VEl;
  main: VEl;
  count: VEl;
  account: VEl;
  /** The navigation links whose "active" class follows the route. */
  links: VEl[];
}

/** Whether a navigation link is highlighted on a path (updateNav in app.js). */
export function activeLink(a: VEl, path: string): boolean {
  const href = a.a.href ?? '';
  return href === '/' ? path === '/' : path.startsWith(href);
}

export function shopDom(label: string, count: number, path: string, main: VNode[], hash = APP_HASH): ShopDom {
  const count$ = h('span', { id: 'cart-count', class: 'count' }, String(count));
  const links = [
    h('a', { href: '/', 'data-link': '', $k: 'nav-shop' }, 'Shop'),
    h('a', { href: '/search', 'data-link': '', $k: 'nav-search' }, 'Search'),
    h('a', { href: '/account', 'data-link': '', id: 'account-link', $k: 'nav-account' }, label),
    h('a', { href: '/cart', 'data-link': '', class: 'cart-link', $k: 'nav-cart' }, 'Cart ', count$),
  ];
  const app = h('main', { id: 'app' }, main);
  const html = h(
    'html',
    { lang: 'en' },
    h(
      'head',
      null,
      h('meta', { charset: 'utf-8' }),
      h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('title', null, 'Acme Outfitters'),
      h('link', { rel: 'stylesheet', href: `/app.${hash}.css` }),
      h('script', { src: `/vendor.${VENDOR_HASH}.js`, defer: '' }),
      h('script', { src: `/app.${hash}.js`, defer: '' }),
    ),
    h(
      'body',
      null,
      h('header', { class: 'top' }, h('a', { href: '/', class: 'brand', 'data-link': '', $k: 'brand' }, 'Acme Outfitters'), h('nav', { 'aria-label': 'Main' }, links)),
      app,
      h('footer', { $k: 'footer' }, 'Acme Outfitters · Free shipping on orders over $75 · 30-day returns'),
    ),
  );
  for (const a of links) toggleClass(a, 'active', activeLink(a, path));
  return { doc: { dt: {} }, html, main: app, count: count$, account: links[2]!, links };
}

// ---------------------------------------------------------------- recording

/** The recorder's node ids, assigned in document order the first time a node is serialized. */
export class IdMap {
  last = 0;
  of(n: { id?: number }): number {
    if (n.id === undefined) n.id = ++this.last;
    return n.id;
  }
}

const URL_ATTR = /^(?:href|src|srcset|action|formaction|poster|background|xlink:href|cite)$/;
export const stars = (s: string) => '*'.repeat(Math.min(s.length, 50));

function attrOut(tag: string, k: string, v: string): string | null {
  if (FIELD.test(tag) && (k === 'value' || k === 'checked')) return null;
  if (URL_ATTR.test(k)) {
    if (/^data:/i.test(v)) return v.length > 32_768 ? null : v;
    return !v || v.startsWith('#') ? v : new URL(v, `${SHOP}/`).href;
  }
  return v;
}

/** A node as the recorder serializes it: absolute URLs, masked field values, inlined stylesheets. */
export function serNode(n: VNode, ids: IdMap): ReplayNode {
  if (!isEl(n)) return { id: ids.of(n), ty: 3, x: n.x };
  const o: ReplayElementNode = { id: ids.of(n), ty: 2, n: n.tag, a: {}, c: [] };
  for (const [k, v] of Object.entries(n.a)) {
    const out = attrOut(n.tag, k, v);
    if (out !== null) o.a[k] = out;
  }
  if (FIELD.test(n.tag)) o.a.value = stars(n.value ?? '');
  if (n.tag === 'link' && n.a.rel === 'stylesheet') o.a._css = CSS;
  if (n.tag !== 'script' && n.tag !== 'style') o.c = n.c.map((c) => serNode(c, ids));
  return o;
}

export function serDoc(dom: ShopDom, ids: IdMap): ReplayDocumentNode {
  const id = ids.of(dom.doc);
  return { id, ty: 0, c: [{ id: ids.of(dom.doc.dt), ty: 1, n: 'html' }, serNode(dom.html, ids)] };
}

/**
 * The DOM changes of one task, recorded as the recorder's MutationObserver callback does: removed
 * nodes first, then the added subtrees per parent (last child first, each inserted before the
 * sibling after it), then the attribute changes.
 */
export class Batch {
  private removed: number[] = [];
  private added = new Set<VNode>();
  private changed = new Map<VEl, Set<string>>();

  /** `el.innerHTML = ...`. */
  replace(el: VEl, kids: VNode[]): this {
    for (const c of el.c) {
      if (c.id !== undefined && el.id !== undefined) this.removed.push(c.id);
      c.parent = null;
    }
    el.c = [];
    append(el, kids);
    for (const c of el.c) this.added.add(c);
    return this;
  }

  /** `el.textContent = s`. */
  text(el: VEl, s: string): this {
    return this.replace(el, s ? [{ x: s }] : []);
  }

  toggle(el: VEl, cls: string, on: boolean): this {
    if (toggleClass(el, cls, on)) {
      const names = this.changed.get(el) ?? new Set<string>();
      names.add('class');
      this.changed.set(el, names);
    }
    return this;
  }

  /** The mutation record for these changes, or null when the recorder would not send one. */
  record(t: number, ids: IdMap, root: VEl): ReplayMutationRecord | null {
    const out: ReplayMutationRecord = { t, k: 'mut' };
    const known = ids.last;
    // Added nodes still in the page under a node the recorder knows, recorded from their topmost
    // added ancestor's parent.
    const cand = new Set([...this.added].filter((n) => n.parent && n.parent.id !== undefined && topOf(n) === root));
    const parents = new Set<VEl>();
    for (const n of cand) {
      let a = n.parent ?? null;
      while (a && !cand.has(a)) a = a.parent ?? null;
      if (!a) parents.add(n.parent!);
    }
    const adds: ReplayAdd[] = [];
    for (const p of parents) {
      let next: number | null = null;
      for (let i = p.c.length - 1; i >= 0; i--) {
        const c = p.c[i]!;
        if (cand.has(c)) adds.push({ p: p.id!, n: next, s: serNode(c, ids) });
        if (c.id !== undefined) next = c.id;
      }
    }
    const at: NonNullable<ReplayMutationRecord['at']> = [];
    for (const [el, names] of this.changed) {
      if (el.id === undefined || el.id > known) continue;
      const a: Record<string, string | null> = {};
      for (const k of names) a[k] = el.a[k] ?? null;
      at.push({ id: el.id, a });
    }
    if (this.removed.length) out.r = this.removed;
    if (adds.length) out.a = adds;
    if (at.length) out.at = at;
    return out.r || out.a || out.at ? out : null;
  }
}

// ---------------------------------------------------------------- layout pages

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const VOID = /^(?:img|input|meta|link|br|hr)$/;

/** HTML of a subtree for the layout measurements: named elements carry `data-k`, no scripts. */
export function toHtml(n: VNode): string {
  if (!isEl(n)) return esc(n.x);
  if (n.tag === 'script') return '';
  if (n.tag === 'link' && n.a.rel === 'stylesheet') return `<style>${CSS}</style>`;
  const attrs = Object.entries(n.a)
    .map(([k, v]) => ` ${k}="${esc(v)}"`)
    .join('');
  const open = `<${n.tag}${attrs}${n.key ? ` data-k="${esc(n.key)}"` : ''}>`;
  return VOID.test(n.tag) ? open : `${open}${n.c.map(toHtml).join('')}</${n.tag}>`;
}

export interface LayoutPage {
  key: string;
  path: string;
  main: VNode[];
}

/** Every page state the visits interact with, by layout key (measured once per viewport). */
export function layoutPages(): LayoutPage[] {
  const pages: LayoutPage[] = [
    { key: 'home', path: '/', main: homeMain(true) },
    { key: 'search', path: '/search', main: searchMain('') },
    { key: 'account', path: '/account', main: accountMain(null) },
    { key: 'account:in', path: '/account', main: accountMain({ name: 'Maya Patel', email: 'maya.patel@example.com' }) },
  ];
  for (const p of CATALOG) pages.push({ key: `product:${p.id}`, path: `/products/${p.id}`, main: productMain(p) });
  for (const q of QUERIES) {
    const main = searchMain(q);
    main[2] = h('div', { id: 'results', $k: 'results' }, resultsOf(q));
    pages.push({ key: `search:${q}`, path: `/search?q=${encodeURIComponent(q)}`, main });
  }
  for (let n = 0; n <= 3; n++) pages.push({ key: `cart:${n}`, path: '/cart', main: cartMain(CATALOG.slice(0, n)) });
  return pages;
}

/** A complete document of a page state for the layout measurements. */
export function layoutDocument(page: LayoutPage, label = 'Sign in', count = 0): string {
  return `<!doctype html>${toHtml(shopDom(label, count, page.path.split('?')[0]!, page.main).html)}`;
}
