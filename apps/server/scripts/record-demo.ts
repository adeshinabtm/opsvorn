/**
 * Records the web demo (https://opsvorn.com/demo). A demo server whose clock is stopped answers a real browser
 * that opens every page and uses its controls; each answer is kept, so the demo needs no server. How the
 * recording is replayed: docs/web-demo.md.
 *
 *   pnpm --filter @opsvorn/server record:demo [--base <url> --at <ms>] [--out <dir>] [--workers <n>] [--only <regex> | --pages <file>] [--add] [--max <pages>]
 *
 *   --base     a demo that is already frozen (OPSVORN_DEMO_FREEZE=7 pnpm demo); without it one is started
 *   --at       what that demo printed after "Frozen at": the time and its local servers, in quotes
 *   --out      default apps/web/demo/recording
 *   --workers  browsers at a time (default 3)
 *   --only     only pages whose path matches, without following links
 *   --pages    only the pages listed in a file, one per line, without following links. A line with /api/… or with
 *              POST /api/… {"its":"body"} is asked for as it is: what a click on a row fetches where the page has no
 *              address for that row
 *   --add      adds to what --out holds already, which has to be of the same demo
 *   --max      stops after that many pages (default 4000); Ctrl+C stops earlier. Both save what there is.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { chromium, request as httpRequest, type BrowserContext, type Page, type Route } from 'playwright-core';
import { EXAMPLE, isRead, isServer, question } from '../../web/src/demo/match';
import { SEARCH_FILE, type DemoSearchData } from '../src/shared/demo-search';
import { captureDemoSearch } from './demo-search';

const { values: args } = parseArgs({
  options: {
    base: { type: 'string' },
    at: { type: 'string' },
    out: { type: 'string' },
    workers: { type: 'string', default: '3' },
    only: { type: 'string' },
    pages: { type: 'string' },
    add: { type: 'boolean', default: false },
    max: { type: 'string' },
  },
});
const webDir = fileURLToPath(new URL('../../web/', import.meta.url));
const out = path.resolve(args.out ?? path.join(webDir, 'demo/recording'));
const only = args.only ? new RegExp(args.only) : null;
const listed = args.pages ? readFileSync(args.pages, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean) : null;
let maxPages = Number(args.max) || 4000;

const EMAIL = 'demo@example.com';
const PASSWORD = 'opsvorn-demo';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ the server

const children: ChildProcess[] = [];
process.on('exit', () => children.forEach((c) => c.kill()));

async function startDemo(): Promise<{ base: string; at: string }> {
  const port = 3399;
  console.log('Starting a demo; its history takes a few minutes, then it settles for seven more.');
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), HOST: '127.0.0.1', OPSVORN_DEMO_FREEZE: '7' };
  delete env.DATABASE_URL;
  const server = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./demo.ts', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(server);
  const at = await new Promise<string>((resolve, reject) => {
    let text = '';
    server.stdout.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      const frozen = /Frozen at (.*)\n/.exec(text)?.[1];
      if (frozen) resolve(frozen);
    });
    server.on('exit', () => reject(new Error(`The demo stopped:\n${text.slice(-2000)}`)));
  });
  return { base: `http://localhost:${port}`, at };
}

// ------------------------------------------------------------------ what is kept

interface Answer {
  times: number[];
  sizes: number[];
  status: number;
  type: string;
  body: string;
}

const answers = new Map<string, Answer[]>();
/** Every distinct body once, with the visit that saw it first. */
const bodies = new Map<string, { data: Buffer; type: string; visit: number }>();
const visits: string[] = [];
let search: DemoSearchData | null = null;
const refused = new Map<string, number>();
const failures = new Map<string, number>();
const count = (tally: Map<string, number>, key: string) => tally.set(key, (tally.get(key) ?? 0) + 1);

let base = '';
const portNames = new Map<string, string>();
const shortName = os.hostname().replace(/\..*$/, '');
const username = os.userInfo().username;
// GitHub's account is literally "runner", also a common product word. Its full home path remains private.
const machine = [os.homedir(), shortName, ...(username === 'runner' ? [] : [username]), ...lanAddresses()].filter((s) => s.length > 3);

function lanAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && !i.internal)
    .map((i) => i!.address);
}

const repository = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');
const nameOf = (port: string) => `${portNames.get(port) ?? `service-${port}`}.acme.test`;

/** Nothing recorded may name this machine or an address on it. */
function clean(text: string): string {
  let result = text.replaceAll(base, EXAMPLE).replaceAll(base.replace('localhost', '127.0.0.1'), EXAMPLE).replaceAll(repository, '/srv/opsvorn');
  result = result.replaceAll(os.hostname(), 'opsvorn-1').replaceAll(shortName, 'opsvorn-1');
  // As a pattern, inside JSON.
  result = result.replace(/127(\\+\.)0\1\d\1(\d+):(\d{4,5})\b/g, (_, dot: string, _last: string, port: string) => nameOf(port).replaceAll('.', dot));
  result = result.replace(/\b(https?:\/\/)?(?:127\.0\.0\.1|localhost):(\d{4,5})\b/g, (_, scheme: string | undefined, port: string) => {
    const name = nameOf(port);
    return scheme ? `https://${name}` : name;
  });
  return result;
}

async function captureSearch(at: number): Promise<DemoSearchData> {
  const client = await httpRequest.newContext({ baseURL: base, timeout: 90_000 });
  try {
    const login = await client.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { origin: base } });
    if (!login.ok()) throw new Error(`Could not sign in for demo search: ${login.status()}`);
    const data = await captureDemoSearch(async (method, url, body) => {
      const response = await client.fetch(url, { method, data: body });
      if (!response.ok()) throw new Error(`${method} ${url}: ${response.status()}`);
      return response.json() as Promise<unknown>;
    }, at);
    return JSON.parse(clean(JSON.stringify(data))) as DemoSearchData;
  } finally {
    await client.dispose();
  }
}

const hashOf = (data: Buffer) => createHash('sha256').update(data).digest('hex').slice(0, 16);

function keep(method: string, url: string, body: string | null, status: number, type: string, data: Buffer, visit: number) {
  const { key, times, sizes } = question(method, clean(url), body && clean(body));
  const list = answers.get(key) ?? answers.set(key, []).get(key)!;
  if (list.some((a) => a.times.join() === times.join() && a.sizes.join() === sizes.join())) return;
  const kept = /json|text|xml|javascript/.test(type) ? Buffer.from(clean(data.toString('utf8'))) : data;
  const hash = hashOf(kept);
  if (!bodies.has(hash)) bodies.set(hash, { data: kept, type, visit });
  list.push({ times, sizes, status, type, body: hash });
}

// ------------------------------------------------------------------ the browser

async function openBrowser(at: number) {
  const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
  const context = await browser.newContext({
    baseURL: base,
    viewport: { width: 1440, height: 900 },
    timezoneId: 'UTC',
    locale: 'en-US',
    reducedMotion: 'reduce',
  });
  await context.clock.setFixedTime(at);
  await context.addInitScript(() => {
    navigator.clipboard.writeText = async () => undefined;
  });
  // tsx wraps the functions sent to the page in a helper that only exists here.
  await context.addInitScript('globalThis.__name = (f) => f');
  const login = await context.request.post('/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD }, headers: { origin: base } });
  if (!login.ok()) throw new Error(`Could not sign in: ${login.status()}`);
  return { browser, context };
}

interface Visitor {
  page: Page;
  visit: number;
  open: Set<string>;
}

async function newVisitor(context: BrowserContext): Promise<Visitor> {
  const page = await context.newPage();
  page.setDefaultTimeout(4000);
  const me: Visitor = { page, visit: -1, open: new Set() };
  page.on('popup', (p) => void p.close().catch(() => undefined));
  page.on('dialog', (d) => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()).catch(() => undefined));
  await page.route((url) => isServer(url.pathname), (route) => answer(me, route));
  await page.route((url) => url.origin !== new URL(base).origin && /^(127\.0\.0\.1|localhost)$/.test(url.hostname), (route) => picture(me, route));
  return me;
}

let serial = 0;
async function answer(me: Visitor, route: Route) {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== new URL(base).origin || request.resourceType() === 'eventsource') return route.abort();
  const method = request.method();
  const where = url.pathname;
  if (!isRead(method, where)) {
    count(refused, `${method} ${where.replace(/[0-9a-f-]{20,}|\b\d+\b/g, ':id')}`);
    return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"Not while recording"}' });
  }
  const id = String(++serial);
  me.open.add(id);
  const { visit } = me;
  try {
    const response = await route.fetch({ timeout: 90_000 });
    const data = await response.body();
    const status = response.status();
    if (status >= 400) count(failures, `${status} ${method} ${where}`);
    const type = response.headers()['content-type'] ?? '';
    if (status < 500) keep(method, where + url.search, request.postData(), status, type, data, visit);
    if (status === 200 && type.includes('json') && !listed && !only) enqueueTraces(JSON.parse(data.toString('utf8')));
    await route.fulfill({ response, body: data });
  } catch {
    await route.abort().catch(() => undefined);
  } finally {
    me.open.delete(id);
  }
}

/** Pictures of the companies in the demo come from its own local servers. */
async function picture({ visit }: Visitor, route: Route) {
  const url = route.request().url();
  const response = await route.fetch({ timeout: 10_000 }).catch(() => null);
  if (!response) return route.abort().catch(() => undefined);
  const data = await response.body();
  const type = response.headers()['content-type'] ?? '';
  if (response.ok() && type.startsWith('image/')) keep('GET', url, null, 200, type, data, visit);
  await route.fulfill({ response, body: data }).catch(() => undefined);
}

/** Until the page has asked for nothing for a moment. */
async function settled(me: Visitor, limit = 15_000) {
  const end = Date.now() + limit;
  let quiet = 0;
  while (Date.now() < end && quiet < 3) {
    await sleep(40);
    quiet = me.open.size ? 0 : quiet + 1;
  }
}

// ------------------------------------------------------------------ pages

/** Words that are part of a route; every other part of a path names a thing. */
const words = new Set<string>();
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : []));
for (const file of sources(path.join(webDir, 'src'))) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(/\b(?:path|to)=["']([^"']*)["']|["'`](\/[A-Za-z0-9][A-Za-z0-9_./-]*)/g))
    for (const part of (m[1] ?? m[2]!).split('/')) if (part && !part.startsWith(':') && !part.startsWith('*')) words.add(part);
}

function startPaths(): string[] {
  const app = readFileSync(path.join(webDir, 'src/App.tsx'), 'utf8');
  const sidebar = readFileSync(path.join(webDir, 'src/layout/nav.ts'), 'utf8');
  const nav = [...sidebar.matchAll(/\{\s*to:\s*'([^']+)',\s*label:/g)].map((m) => m[1]!);
  const routes = [...app.matchAll(/<Route\s+path="([^"]*)"/g)]
    .map((m) => m[1]!)
    .filter((p) => p !== '*' && !p.includes(':') && !p.startsWith('/'))
    .map((p) => `/${p.replace(/\/?\*$/, '')}`);
  return [...new Set(['/', ...nav, ...routes])];
}

const SKIP = /^\/(login|logout|setup|set-password|forgot|demo|api|docs|install|sdk|open-source|blog)(?![\w-])/;
/** Things a visitor may well open one after the other. */
const POPULAR = /^\/(alerts|monitors|incidents|dashboards|services|apm\/services|apm\/traces|errors\/issues|infrastructure\/hosts|status|slos|schedules)\/:$/;

const TRACE = '/apm/traces/:';

function patternOf(link: string): string {
  const [where, query] = link.split('?', 2) as [string, string?];
  const id = /^(?:[0-9]+|[0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f-]{27,})$/i;
  const parts = where.split('/').map((part) => (!part || (words.has(part) && !id.test(part)) ? part : ':'));
  return parts.join('/') + (query ? `?${[...new URLSearchParams(query).keys()].sort().join('&')}` : '');
}

interface Stop {
  path: string;
  pattern: string;
  /** Position among the pages of its kind. */
  nth: number;
}

/** By rank: kinds of pages that were not opened yet come before more pages of a kind that was. */
const queue: Stop[][] = [];
const known = new Set<string>();
const perPattern = new Map<string, number>();

/** A request in the list of pages: its method, address and body. */
const REQUEST = /^(?:(POST) )?(\/api\/\S+)(?: (.+))?$/;

function enqueue(link: string) {
  const clear = REQUEST.test(link) ? link : link.replace(/#.*$/, '').replace(/(.)\/$/, '$1');
  if (known.has(clear) || (!listed && SKIP.test(clear))) return;
  known.add(clear);
  const pattern = patternOf(clear);
  const nth = perPattern.get(pattern) ?? 0;
  if (!listed && nth >= (pattern === TRACE ? 1000 : POPULAR.test(pattern) ? 150 : 60)) return;
  perPattern.set(pattern, nth + 1);
  const rank = POPULAR.test(pattern) ? Math.floor(nth / 12) : nth;
  (queue[rank] ??= []).push({ path: clear, pattern, nth });
}

/** Spans, logs and results open their trace with a click on the row, which no link on the page tells. */
function enqueueTraces(value: unknown) {
  if (!value || typeof value !== 'object') return;
  let rows = 0;
  for (const part of Object.values(value)) {
    const id: unknown = part?.traceId;
    if (typeof id === 'string' && id && Array.isArray(value) && rows++ < 10) enqueue(`/apm/traces/${id}`);
    enqueueTraces(part);
  }
}

const waiting = () => queue.reduce((n, stops) => n + stops.length, 0);

/** A page that navigates away while it is asked gives no answer; a mistake in the question itself has to show. */
const orElse =
  <T>(value: T) =>
  (err: Error): T => {
    if (/(Reference|Type|Syntax)Error/.test(err.message)) throw err;
    return value;
  };

const linksOf = (page: Page) =>
  page
    .evaluate(() =>
      [...document.querySelectorAll('main a[href^="/"], [role=dialog] a[href^="/"], [role=menu] a[href^="/"], .status-page a[href^="/"]')].map((a) => a.getAttribute('href')!),
    )
    .catch(orElse<string[]>([]));

/** Marks the next control that was not used yet and says what it is. */
const pick = (o: { seen: string[]; inDialog?: boolean; tabsOnly?: boolean; perKind: number }) => {
  document.querySelectorAll('[data-now]').forEach((e) => e.removeAttribute('data-now'));
  const visible = (e: Element) => {
    const r = e.getBoundingClientRect();
    const c = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && c.visibility !== 'hidden' && c.pointerEvents !== 'none';
  };
  const root = o.inDialog ? [...document.querySelectorAll('[role=dialog]')].filter(visible).at(-1) : (document.querySelector('main') ?? document.body);
  if (!root) return null;
  const selector = o.inDialog || o.tabsOnly ? '[role=tab],button[aria-pressed],button[aria-haspopup],button[aria-expanded]' : 'button,[role=tab],[role=switch],[role=button],summary,[role=checkbox]';
  for (const e of root.querySelectorAll<HTMLElement>(selector)) {
    if (!visible(e) || (e as HTMLButtonElement).disabled || e.getAttribute('aria-disabled') === 'true' || e.closest('a')) continue;
    if (['aria-pressed', 'aria-selected'].some((a) => e.getAttribute(a) === 'true') || e.getAttribute('aria-current')) continue;
    const name = (e.getAttribute('aria-label') || e.innerText || e.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (/sign out|log out|copy|^(close|cancel|back|save|delete|remove)\b/i.test(name)) continue;
    const kind = `${e.tagName}|${e.getAttribute('role') ?? ''}|${String(e.getAttribute('class') ?? '').slice(0, 120)}`;
    const id = `${kind}|${name}`;
    if (o.seen.includes(id) || o.seen.filter((x) => x.startsWith(`${kind}|`)).length >= o.perKind) continue;
    e.setAttribute('data-now', '');
    e.scrollIntoView({ block: 'center' });
    return id;
  }
  return null;
};

const surface = (page: Page) =>
  page
    .evaluate(() => {
      const visible = (e: Element) => e.getBoundingClientRect().width > 0;
      const count = (s: string) => [...document.querySelectorAll(s)].filter(visible).length;
      return { dialogs: count('[role=dialog]'), menus: count('[role=menu],[role=listbox]'), path: location.pathname };
    })
    .catch(orElse({ dialogs: 0, menus: 0, path: '' }));

async function closeAll(page: Page) {
  for (let i = 0; i < 4; i++) {
    const s = await surface(page);
    if (!s.dialogs && !s.menus) return true;
    await page.keyboard.press('Escape').catch(() => undefined);
    await sleep(90);
    const leave = page.getByRole('button', { name: /^(Discard|Discard changes|Leave)$/ }).last();
    if (await leave.isVisible().catch(() => false)) await leave.click({ timeout: 800 }).catch(() => undefined);
  }
  return false;
}

async function follow(page: Page) {
  if (only || listed) return;
  for (const link of await linksOf(page)) enqueue(link);
}

async function use(me: Visitor, click: () => Promise<void>) {
  await click().catch(() => undefined);
  await settled(me, 8000);
  await follow(me.page);
}

async function record(me: Visitor, stop: Stop) {
  const { page } = me;
  me.visit = visits.push(stop.path) - 1;
  const go = async () => {
    await page.goto(stop.path, { waitUntil: 'load', timeout: 30_000 }).catch(() => undefined);
    // The page's own code loads after that, and only then asks for its data.
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
    await settled(me);
  };
  const request = REQUEST.exec(stop.path);
  if (request) {
    const [, method = 'GET', url, body] = request;
    if (!page.url().startsWith(base)) await page.goto(`${base}/profile`, { waitUntil: 'load' });
    await page.evaluate(
      (r) => fetch(r.url, { method: r.method, body: r.body, headers: r.body ? { 'content-type': 'application/json' } : undefined }).then((a) => a.text()),
      { method, url: url!, body },
    );
    return settled(me);
  }
  await go();
  await follow(page);

  const home = (await surface(page)).path;
  const thorough = stop.nth < 2;
  const seen: string[] = [];
  for (let clicks = 0; clicks < (thorough ? 60 : 14); clicks++) {
    const now = page.locator('[data-now]').first();
    const next = await page.evaluate(pick, { seen, tabsOnly: !thorough, perKind: 12 }).catch(orElse(null));
    if (!next) break;
    seen.push(next);
    await use(me, () => now.click({ timeout: 1200 }));
    const s = await surface(page);
    if (s.menus) {
      const items = page.locator('[role=menu]:visible [role^=menuitem], [role=listbox]:visible [role=option]');
      const count = Math.min(await items.count().catch(() => 0), 14);
      for (let i = 0; i < count; i++) {
        if (i && !(await surface(page)).menus) {
          await closeAll(page);
          await page.evaluate(pick, { seen: seen.slice(0, -1), tabsOnly: !thorough, perKind: 99 }).catch(orElse(null));
          await now.click({ timeout: 1200 }).catch(() => undefined);
          await sleep(60);
        }
        await use(me, () => items.nth(i).click({ timeout: 1000 }));
        if ((await surface(page)).path !== home) await go();
      }
    } else if (s.dialogs) {
      const inside: string[] = [];
      for (let i = 0; i < 12; i++) {
        const tab = await page.evaluate(pick, { seen: inside, inDialog: true, perKind: 12 }).catch(orElse(null));
        if (!tab) break;
        inside.push(tab);
        await use(me, () => now.click({ timeout: 1200 }));
        if ((await surface(page)).menus) await page.keyboard.press('Escape').catch(() => undefined);
      }
    }
    if (!(await closeAll(page)) || (await surface(page)).path !== home) await go();
  }
}

// ------------------------------------------------------------------ writing it down

/** An answer as the index lists it; its body is in a pack at a position, or in a file. */
type Listed = [times: number[], sizes: number[], status: number, type: string, where: number | string, position?: number];

/** Takes over what an earlier run recorded. */
function load(at: number) {
  const unzip = (file: string) => JSON.parse(gunzipSync(readFileSync(path.join(out, file))).toString('utf8')) as unknown;
  const index = unzip('index.bin') as { at: number; answers: Record<string, Listed[]> };
  if (index.at !== at) throw new Error(`${out} holds a demo whose clock stopped at ${index.at}, not at ${at}: record it without --add`);
  const packs: unknown[][] = [];
  for (const [key, list] of Object.entries(index.answers)) {
    answers.set(
      key,
      list.map(([times, sizes, status, kind, where, position]) => {
        const type = kind === 'json' ? 'application/json' : kind;
        if (typeof where === 'string') {
          const hash = where.replace(/\.\w+$/, '');
          if (!bodies.has(hash)) bodies.set(hash, { data: readFileSync(path.join(out, 'media', where)), type, visit: 0 });
          return { times, sizes, status, type, body: hash };
        }
        const pack = (packs[where] ??= unzip(`${where}.bin`) as unknown[]);
        const data = Buffer.from(kind === 'json' ? JSON.stringify(pack[position!]) : (pack[position!] as string));
        const hash = hashOf(data);
        if (!bodies.has(hash)) bodies.set(hash, { data, type, visit: where });
        return { times, sizes, status, type, body: hash };
      }),
    );
  }
  visits.push(...packs.map(() => 'recorded earlier'));
}

function save(at: number) {
  const next = `${out}.next`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(path.join(next, 'media'), { recursive: true });
  const packs = new Map<number, string[]>();
  /** Where a body went: [pack, position], or the name of a file. */
  const place = new Map<string, [number, number] | string>();
  const leaks = new Map<string, number>();
  if (search) {
    const text = JSON.stringify(search);
    for (const word of machine) if (text.includes(word)) count(leaks, word);
    writeFileSync(path.join(next, `${SEARCH_FILE}.bin`), gzipSync(text, { level: 9 }));
  }
  for (const [hash, { data, type, visit }] of bodies) {
    if (/^image\//.test(type) || !/json|text|xml|javascript/.test(type)) {
      const file = `${hash}.${/svg/.test(type) ? 'svg' : (/\/(\w+)/.exec(type)?.[1] ?? 'bin')}`;
      writeFileSync(path.join(next, 'media', file), data);
      place.set(hash, file);
      continue;
    }
    const text = data.toString('utf8');
    for (const word of machine) if (text.includes(word)) count(leaks, word);
    const pack = packs.get(visit) ?? packs.set(visit, []).get(visit)!;
    place.set(hash, [visit, pack.push(/json/.test(type) ? text : JSON.stringify(text)) - 1]);
  }
  const names = [...packs.keys()];
  let size = 0;
  for (const [n, visit] of names.entries()) {
    const packed = gzipSync(`[${packs.get(visit)!.join(',\n')}]`, { level: 9 });
    size += packed.length;
    writeFileSync(path.join(next, `${n}.bin`), packed);
  }
  const index = Object.fromEntries(
    [...answers].map(([key, list]) => [
      key,
      list.map((a) => {
        const where = place.get(a.body)!;
        const spot = typeof where === 'string' ? [where] : [names.indexOf(where[0]), where[1]];
        return [a.times, a.sizes, a.status, /json/.test(a.type) ? 'json' : a.type, ...spot];
      }),
    ]),
  );
  const packedIndex = gzipSync(JSON.stringify({ at, answers: index, search: search ? { alerts: search.alerts.length, logs: search.logs.length, events: search.events.length } : undefined }), { level: 9 });
  writeFileSync(path.join(next, 'index.bin'), packedIndex);
  rmSync(out, { recursive: true, force: true });
  renameSync(next, out);
  const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`;
  console.log(`${visits.length} pages, ${[...answers.values()].reduce((n, l) => n + l.length, 0)} answers, ${bodies.size} different: ${mb(size)} in ${names.length} packs, index ${mb(packedIndex.length)}${search ? `; search: ${search.alerts.length} alerts, ${search.logs.length} logs, ${search.events.length} events` : ''}`);
  if (leaks.size) {
    console.error(`The recording names this machine: ${[...leaks].map(([w, n]) => `${w} (${n})`).join(', ')}`);
    process.exitCode = 1;
  }
}

// ------------------------------------------------------------------ main

if (args.base && !args.at) throw new Error('--base needs --at, what that demo printed after "Frozen at"');
const demo = args.base ? { base: args.base.replace(/\/$/, ''), at: args.at! } : await startDemo();
base = demo.base;
const [time, ...servers] = demo.at.trim().split(/\s+/);
const at = Number(time);
for (const server of servers) {
  const [port, name] = server.split('=') as [string, string];
  const taken = [...portNames.values()].filter((n) => n.replace(/-\d+$/, '') === name).length;
  portNames.set(port, taken ? `${name}-${taken + 1}` : name);
}
console.log(`Recording ${base}, whose clock stopped at ${new Date(at).toISOString()}`);
if (args.add) load(at);
search = await captureSearch(at);
maxPages += visits.length;
for (const p of listed ?? startPaths()) if (!only || only.test(p)) enqueue(p);
if (only && !waiting()) enqueue(args.only!);

process.once('SIGINT', () => (maxPages = 0));
process.once('SIGTERM', () => {
  if (at) save(at);
  process.exit(0);
});

const started = Date.now();
let busy = 0;
await Promise.all(
  Array.from({ length: Number(args.workers) }, async () => {
    const { browser, context } = await openBrowser(at);
    let me = await newVisitor(context);
    for (;;) {
      const stop = visits.length < maxPages ? queue.find((stops) => stops?.length)?.shift() : undefined;
      if (!stop) {
        if (!busy) break;
        await sleep(300);
        continue;
      }
      busy++;
      try {
        await record(me, stop);
      } catch (err) {
        console.warn(`${stop.path}: ${(err as Error).message.split('\n')[0]}`);
        await me.page.close().catch(() => undefined);
        me = await newVisitor(context);
      }
      busy--;
      if (visits.length % 500 === 0) save(at);
      if (visits.length % 50 === 0) console.log(`${visits.length} pages of ${perPattern.size} kinds, ${waiting()} waiting, ${bodies.size} answers, ${Math.round((Date.now() - started) / 1000)} s`);
    }
    // Now and then Chrome never confirms that it closed.
    await Promise.race([browser.close(), sleep(5000)]);
  }),
);
save(at);
const show = (title: string, list: Map<string, number>) => list.size && console.log(`${title}\n${[...list].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([k, n]) => `  ${n} ${k}`).join('\n')}`);
show('Refused:', refused);
show('Errors:', failures);
process.exit();
