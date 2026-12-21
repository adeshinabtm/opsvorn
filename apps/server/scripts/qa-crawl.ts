/**
 * QA UI crawl: visits every page of the web app in Chromium, as an admin and as a viewer, and records
 * what goes wrong on each one: console and page errors, failed API calls (4xx and 5xx), error states,
 * "page not found", pages stuck loading (a page still loading after 15 s gets a second visit at the end of
 * the queue), empty states, horizontal overflow, text squeezed to a few pixels,
 * requests that try to leave the machine (they are blocked) and, for viewers, write controls they cannot
 * use. Writes a JSON result, a markdown summary and a screenshot per page.
 *
 *   pnpm exec tsx scripts/qa-crawl.ts --serve --out <dir>      starts `scripts/demo.ts` on --port, crawls it, stops it
 *   pnpm exec tsx scripts/qa-crawl.ts --base http://127.0.0.1:4072 --out <dir>
 *
 * The seeds are every sidebar entry (NAV in apps/web/src/layout/AppShell.tsx) and every route of
 * apps/web/src/App.tsx without parameters. Links in each page's <main> are followed breadth-first,
 * once per route pattern: a path segment that is not a literal route segment anywhere in the web app
 * counts as a parameter, so each list's first row is opened once. The viewer visits the admin's pages.
 *
 *   --port 4072  --width 1440  --roles admin,viewer  --depth 3  --max 900  --concurrency 3
 *   --only <regex>   start from the matching seed paths only (links are still followed up to --depth)
 *   --tag <name>     names the results (default w<width>)
 *   --out <dir>      results and screenshots (default ~/vigil-wt/.logs/qa-crawl)
 *   --warm <s>       with --serve, how long at most to wait for the demo's telemetry and database backfills (default 600)
 *   --a11y           instead of crawling, checks keyboard and screen-reader basics on the most used pages:
 *                    accessible names, field labels, visible focus, the first Tab stops and dialog focus traps
 *   --list           prints the seed paths and exits
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request } from 'playwright-core';

type Role = 'admin' | 'viewer' | 'anonymous';

interface PageResult {
  role: Role;
  path: string;
  pattern: string;
  from: string | null;
  depth: number;
  finalPath: string;
  title: string;
  heading: string;
  ms: number;
  consoleErrors: string[];
  pageErrors: string[];
  api: Array<{ method: string; path: string; status: number }>;
  failed: string[];
  external: string[];
  errorStates: string[];
  denied: string[];
  accessNotices: string[];
  notFound: boolean;
  stuckLoading: boolean;
  /** Still loading on the first visit; this result is from the second one. */
  retried: boolean;
  emptyStates: string[];
  overflow: { px: number; offenders: string[] } | null;
  squeezed: string[];
  writeControls: string[];
  shot: string;
}

interface Item {
  path: string;
  depth: number;
  from: string | null;
  retried?: boolean;
}

interface Snapshot {
  title: string;
  heading: string;
  path: string;
  errorStates: string[];
  denied: string[];
  accessNotices: string[];
  notFound: boolean;
  loading: boolean;
  emptyStates: string[];
  overflow: { px: number; offenders: string[] } | null;
  squeezed: string[];
  links: string[];
  writeControls: string[];
}

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webSrc = path.resolve(serverDir, '../web/src');

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1]! : fallback;
};
const port = Number(opt('port', process.env.PORT ?? '4072'));
const base = opt('base', `http://127.0.0.1:${port}`).replace(/\/$/, '');
const width = Number(opt('width', '1440'));
const height = width >= 1920 ? 1080 : width <= 1024 ? 768 : 900;
const roles = opt('roles', 'admin,viewer').split(',') as Role[];
const maxDepth = Number(opt('depth', '3'));
const maxPages = Number(opt('max', '900'));
const concurrency = Number(opt('concurrency', '3'));
const only = flag('only') ? new RegExp(opt('only', '.*')) : null;
const tag = opt('tag', `w${width}`);
const outDir = path.resolve(opt('out', path.join(os.homedir(), 'vigil-wt/.logs/qa-crawl')));
const owner = { email: opt('email', 'demo@example.com'), password: opt('password', 'vigil-demo') };
const VIEWER = { email: 'qa-viewer@example.com', password: 'qa-viewer-pass-1', name: 'QA Viewer' };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const log = (line: string) => process.stderr.write(`[qa-crawl] ${line}\n`);

// ------------------------------------------------------------------ routes

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sources(full, out);
    else if (/\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

/** Literal route segments anywhere in the web app: route paths, absolute path literals and relative links. */
function routeWords(): Set<string> {
  const words = new Set<string>();
  const add = (p: string) => {
    for (const s of p.split(/[?#]/)[0]!.split('/')) if (s && !s.startsWith(':') && s !== '*' && !/^\d+$/.test(s)) words.add(s);
  };
  for (const file of sources(webSrc)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\bpath=["']([^"']*)["']/g)) add(m[1]!);
    for (const m of src.matchAll(/["'`](\/[A-Za-z0-9][A-Za-z0-9_./-]*)/g)) add(m[1]!);
    for (const m of src.matchAll(/\bto=["']([A-Za-z0-9][A-Za-z0-9_/-]*)["']/g)) add(m[1]!);
  }
  return words;
}

/** The sidebar and the App.tsx routes that take no parameter. */
function seedPaths(): string[] {
  const app = readFileSync(path.join(webSrc, 'App.tsx'), 'utf8');
  const shell = readFileSync(path.join(webSrc, 'layout/AppShell.tsx'), 'utf8');
  const nav = [...shell.matchAll(/\{\s*to:\s*'([^']+)',\s*label:/g)].map((m) => m[1]!);
  const routes = [...app.matchAll(/<Route\s+(index\b|path="([^"]*)")/g)]
    .map((m) => (m[1] === 'index' ? '/' : m[2]!))
    .filter((p) => p === '/' || (p !== '*' && !p.includes(':') && !p.startsWith('/')))
    .map((p) => (p === '/' ? p : `/${p.replace(/\/?\*$/, '')}`));
  return [...new Set(['/', ...nav, ...routes])];
}

const words = routeWords();
/** The route a path belongs to; a `tab` query parameter counts, since tabs are pages of their own. */
const patternOf = (p: string) => {
  const [pathname, query = ''] = p.split('#')[0]!.split('?');
  const route =
    pathname!
      .split('/')
      .map((s, i) => (i === 0 || s === '' || words.has(safeDecode(s)) ? s : ':p'))
      .join('/') || '/';
  const tab = new URLSearchParams(query).get('tab');
  return tab ? `${route}?tab=${tab}` : route;
};
const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// ------------------------------------------------------------------ browser-side code (strings: tsx would add helpers to functions)

/** True while the page is busy rendering: no <main> yet, or a "Loading..." spinner in it. */
const BUSY_JS = `(() => {
  const root = document.querySelector('main') || (location.pathname.startsWith('/status/') || location.pathname === '/login' ? document.body : null);
  if (!root) return true;
  return [...root.querySelectorAll('svg.animate-spin')].some((s) => /^Loading/.test((s.parentElement && s.parentElement.textContent || '').trim()));
})()`;

const snapshotJs = (viewer: boolean) => `(() => {
  const main = document.querySelector('main') || document.body;
  const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim();
  const loading = [...main.querySelectorAll('svg.animate-spin')].some((s) => /^Loading/.test(text(s.parentElement)));
  const failures = [...main.querySelectorAll('h3')].filter((h) => text(h) === 'Something went wrong').map((h) => text(h.nextElementSibling).slice(0, 200) || 'Something went wrong');
  const DENIED = /\\b(role|roles|permission|permissions|not allowed|forbidden|admins? only|only admins?|owners? only|access)\\b/i;
  const errorStates = failures.filter((t) => !DENIED.test(t));
  const denied = failures.filter((t) => DENIED.test(t));
  const NO_ACCESS = "You don't have access";
  const accessNotices = [...main.querySelectorAll('h3')].filter((h) => text(h) === NO_ACCESS).map((h) => text(h.nextElementSibling).slice(0, 200) || NO_ACCESS);
  const emptyStates = [...main.querySelectorAll('h3')]
    .filter((h) => h.parentElement && h.parentElement.classList.contains('text-center') && h.parentElement.classList.contains('flex-col'))
    .map((h) => text(h))
    .filter((t) => t !== 'Something went wrong' && t !== NO_ACCESS);
  const notFound = text(document.querySelector('h1')) === 'Page not found' || emptyStates.includes('Page not found');

  // Horizontal overflow: the outermost elements reaching past the viewport that no scroll container clips.
  const vw = document.documentElement.clientWidth;
  const px = document.documentElement.scrollWidth - vw;
  const offenders = [];
  const seen = new Set();
  // Walks the containing-block chain: an absolutely positioned box (an sr-only label, say) is only
  // clipped by overflow on or above its nearest positioned ancestor, so it can escape a scroll container.
  const isClipped = (el) => {
    let escaping = false;
    for (let p = el; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (p !== el && (!escaping || cs.position !== 'static')) {
        if (cs.overflowX !== 'visible') return true;
        escaping = false;
      }
      if (cs.position === 'fixed') return true;
      if (cs.position === 'absolute') escaping = true;
    }
    return false;
  };
  for (const el of document.body.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if ((r.width === 0 && r.height === 0) || r.right <= vw + 1) continue;
    if ((el.parentElement && seen.has(el.parentElement)) || isClipped(el)) continue;
    seen.add(el);
    if (offenders.length < 6) {
      const cls = typeof el.className === 'string' ? el.className.split(/\\s+/).filter(Boolean).slice(0, 5).join('.') : '';
      offenders.push(el.tagName.toLowerCase() + (cls ? '.' + cls : '') + ' "' + text(el).slice(0, 40) + '" +' + Math.round(r.right - vw) + 'px');
    }
  }
  // Squeezed text: truncated text left under 24 px wide, such as a name pushed aside by badges. A card that
  // clips its content hides this from the overflow check.
  const squeezed = [];
  for (const el of main.querySelectorAll('*')) {
    if (squeezed.length >= 6) break;
    if (el.scrollWidth <= el.clientWidth + 1 || getComputedStyle(el).textOverflow !== 'ellipsis') continue;
    const r = el.getBoundingClientRect();
    const t = text(el);
    if (r.height > 0 && r.width < 24 && t.length > 2) squeezed.push(el.tagName.toLowerCase() + ' "' + t.slice(0, 40) + '" ' + Math.round(r.width) + 'px wide');
  }

  const links = [...main.querySelectorAll('a[href]')]
    .map((a) => new URL(a.getAttribute('href'), location.href))
    .filter((u) => u.origin === location.origin && !u.pathname.startsWith('/api/'))
    .map((u) => u.pathname + u.search);

  const WRITE = /^(new|create|add|delete|remove|edit|save|import|invite|archive|duplicate|clone|enable|disable|pause|resume|acknowledge|ack|resolve|escalate|declare|upload|publish|rotate|revoke|reset|apply|deploy|mute|snooze|assign|merge|connect|install|configure|set up|record|retry|rerun|re-run|start|stop)\\b/i;
  // Reviewed in docs/qa.md: these change only the viewer's own view, favorites, profile, assistant chats or a
  // local form (whose save is role-gated), or open a setup guide. Pairs of [page path, control label].
  const VIEWER_OK = [
    [/./, /^(pause live updates|add to favorites|remove from favorites)$/i],
    [/^\\/(metrics|logs|logs\\/analytics|product-analytics\\/(funnels|insights))$/, /^(add|add query|add formula|edit as code|add facet|add field|add step|add series)$/i],
    [/^\\/product-analytics$/, /^pause$/i],
    [/^\\/rum\\/replay\\//, /^pause \\(space\\)$/i],
    [/^\\/assistant\\//, /^(new chat|new notebook|new investigation|create key|create a monitor for)/i],
    [/^\\/profile$/, /^(add|add rule|create api key)$/i],
    [/^\\/config-as-code$/, /^import$/i],
    [/^\\/(infrastructure|data-sources\\/cloud\\/|integrations\\/)/, /^(add hosts|set up|connect a (slack|teams) channel)/i],
    [/^\\/catalog\\/(import|new)$/, /^(upload files|new on-call service)$/i],
    [/^\\/usage\\/attribution$/, /^remove /i],
  ];
  const reviewed = (label) => VIEWER_OK.some(([page, name]) => page.test(location.pathname) && name.test(label));
  const writeControls = ${viewer}
    ? [...new Set([...main.querySelectorAll('button, a[href], [role="button"]')]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          // :disabled also covers controls inside a disabled fieldset.
          if (!(r.width > 0 && r.height > 0) || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return false;
          if (el.tagName === 'A') return /\\/(new|edit|create|import)(\\/|$|\\?)/.test(el.getAttribute('href'));
          const label = (el.getAttribute('aria-label') || text(el)).slice(0, 60);
          return WRITE.test(label) && !reviewed(label);
        })
        .map((el) => (el.getAttribute('aria-label') || text(el)).slice(0, 60)))]
    : [];

  return {
    title: document.title,
    heading: text(document.querySelector('main h1') || document.querySelector('h1')).slice(0, 120),
    path: location.pathname + location.search,
    errorStates,
    denied,
    accessNotices,
    notFound,
    loading,
    emptyStates,
    overflow: px > 1 || offenders.length ? { px: Math.max(px, 0), offenders } : null,
    squeezed,
    links: [...new Set(links)],
    writeControls,
  };
})()`;

// ------------------------------------------------------------------ the demo

async function serve(): Promise<ChildProcess> {
  const tsx = createRequire(import.meta.url).resolve('tsx/cli');
  const child = spawn(process.execPath, [tsx, 'scripts/demo.ts'], {
    cwd: serverDir,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logFile = path.join(outDir, `demo-${tag}.log`);
  let text = '';
  const onData = (b: Buffer) => {
    text += b.toString();
    writeFileSync(logFile, text);
  };
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  const started = Date.now();
  while (!text.includes('Opsvorn demo is running at')) {
    if (child.exitCode !== null) throw new Error(`The demo exited (${child.exitCode}); see ${logFile}`);
    if (Date.now() - started > 600_000) throw new Error(`The demo did not start in 10 minutes; see ${logFile}`);
    await sleep(500);
  }
  log(`demo up in ${((Date.now() - started) / 1000).toFixed(0)} s (pid ${child.pid}); waiting for the telemetry and database backfills`);
  const warm = Date.now();
  // The database history backfill ends last, and requests can wait 20 s or more until it does.
  const backfills = [/Continuous profiles:|profiles failed/i, /^Databases: (\d+ h of history|the history backfill failed)/m];
  while (backfills.some((done) => !done.test(text)) && Date.now() - warm < Number(opt('warm', '600')) * 1000) await sleep(1000);
  log(`warm after ${((Date.now() - warm) / 1000).toFixed(0)} s`);
  return child;
}

// ------------------------------------------------------------------ one tab

const isLocal = (url: string) => {
  if (!/^(https?|wss?):/.test(url)) return true;
  const host = new URL(url).hostname;
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
};
const isApi = (r: Request) => new URL(r.url()).pathname.startsWith('/api/') && ['fetch', 'xhr'].includes(r.resourceType());
const push = (list: string[], value: string) => {
  if (!list.includes(value) && list.length < 20) list.push(value);
};
const shortUrl = (url: string) => {
  const u = new URL(url);
  return (isLocal(url) ? `${u.pathname}${u.search}` : `${u.origin}${u.pathname}`).slice(0, 160);
};

class Tab {
  inflight = new Set<Request>();
  current: PageResult | null = null;

  private constructor(readonly page: Page) {
    page.on('request', (r) => {
      if (isApi(r)) this.inflight.add(r);
    });
    page.on('requestfinished', (r) => this.inflight.delete(r));
    page.on('requestfailed', (r) => {
      this.inflight.delete(r);
      const err = r.failure()?.errorText ?? '';
      if (this.current && err !== 'net::ERR_ABORTED' && err !== 'net::ERR_BLOCKED_BY_CLIENT') push(this.current.failed, `${r.method()} ${shortUrl(r.url())}: ${err}`);
    });
    page.on('response', (res) => {
      if (!this.current || res.status() < 400) return;
      const req = res.request();
      const url = new URL(res.url());
      if (url.pathname.startsWith('/api/')) this.current.api.push({ method: req.method(), path: `${url.pathname}${url.search}`.slice(0, 200), status: res.status() });
      else push(this.current.failed, `${req.method()} ${shortUrl(res.url())}: ${res.status()}`);
    });
    page.on('console', (msg) => {
      if (!this.current) return;
      const text = msg.text();
      if (msg.type() === 'error' && !text.startsWith('Failed to load resource')) push(this.current.consoleErrors, text.slice(0, 400));
      if (msg.type() === 'warning' && text.startsWith('UI error')) push(this.current.pageErrors, text.slice(0, 400));
    });
    page.on('pageerror', (err) => {
      if (this.current) push(this.current.pageErrors, `${err.name}: ${err.message}`.slice(0, 400));
    });
  }

  static async open(context: BrowserContext): Promise<Tab> {
    const tab = new Tab(await context.newPage());
    // Nothing leaves the machine: requests to other hosts are blocked and recorded.
    await tab.page.route(
      (url) => !isLocal(url.href),
      (route) => {
        if (tab.current) push(tab.current.external, shortUrl(route.request().url()));
        return route.abort('blockedbyclient');
      },
    );
    return tab;
  }
}

async function visit(tab: Tab, role: Role, item: Item, index: number): Promise<{ result: PageResult; links: string[] }> {
  const result: PageResult = {
    role,
    path: item.path,
    pattern: patternOf(item.path),
    from: item.from,
    depth: item.depth,
    finalPath: '',
    title: '',
    heading: '',
    ms: 0,
    consoleErrors: [],
    pageErrors: [],
    api: [],
    failed: [],
    external: [],
    errorStates: [],
    denied: [],
    accessNotices: [],
    notFound: false,
    stuckLoading: false,
    retried: Boolean(item.retried),
    emptyStates: [],
    overflow: null,
    squeezed: [],
    writeControls: [],
    shot: '',
  };
  tab.inflight.clear();
  tab.current = result;
  const started = Date.now();
  try {
    await tab.page.goto(`${base}${item.path}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } catch (err) {
    push(result.pageErrors, `navigation: ${(err as Error).message.split('\n')[0]}`);
  }
  // Settled: nothing loading and no API call in flight for 600 ms, or 15 seconds at most.
  let quiet = 0;
  while (Date.now() - started < 15_000) {
    await sleep(200);
    const busy = await tab.page.evaluate(BUSY_JS).catch(() => true);
    if (!busy && tab.inflight.size === 0) {
      quiet += 200;
      if (quiet >= 600 && Date.now() - started > 1200) break;
    } else quiet = 0;
  }
  result.ms = Date.now() - started;
  const snap = (await tab.page.evaluate(snapshotJs(role === 'viewer')).catch((err: Error) => {
    push(result.pageErrors, `snapshot: ${err.message.split('\n')[0]}`);
    return null;
  })) as Snapshot | null;
  if (snap) {
    result.finalPath = snap.path;
    result.title = snap.title;
    result.heading = snap.heading;
    result.errorStates = snap.errorStates;
    result.denied = snap.denied;
    result.accessNotices = snap.accessNotices;
    result.notFound = snap.notFound;
    result.stuckLoading = snap.loading;
    result.emptyStates = snap.emptyStates;
    result.overflow = snap.overflow;
    result.squeezed = snap.squeezed;
    result.writeControls = snap.writeControls;
  }
  const slug = item.path.replace(/^\//, '').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 100) || 'overview';
  const dir = path.join(outDir, tag, role);
  mkdirSync(dir, { recursive: true });
  result.shot = path.join(dir, `${String(index).padStart(3, '0')}-${slug}.jpg`);
  await tab.page.screenshot({ path: result.shot, type: 'jpeg', quality: 60 }).catch(() => undefined);
  await sleep(100);
  tab.current = null;
  return { result, links: snap?.links ?? [] };
}

// ------------------------------------------------------------------ passes

async function newContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
}

async function login(context: BrowserContext, who: { email: string; password: string }) {
  const res = await context.request.post(`${base}/api/v1/auth/login`, { data: { email: who.email, password: who.password }, timeout: 180_000 });
  if (!res.ok()) throw new Error(`login as ${who.email}: ${res.status()} ${await res.text()}`);
}

async function ensureViewer(context: BrowserContext) {
  const res = await context.request.post(`${base}/api/v1/users`, { data: { ...VIEWER, role: 'viewer' }, timeout: 180_000 });
  if (!res.ok() && res.status() !== 409) throw new Error(`creating the viewer: ${res.status()} ${await res.text()}`);
}

async function crawl(context: BrowserContext, role: Role, items: Item[], discover: boolean): Promise<PageResult[]> {
  const queue = [...items];
  const patterns = new Set(items.map((i) => patternOf(i.path)));
  const results: PageResult[] = [];
  let active = 0;
  let index = 0;
  const tabs = await Promise.all(Array.from({ length: concurrency }, () => Tab.open(context)));
  await Promise.all(
    tabs.map(async (tab) => {
      for (;;) {
        const item = queue.shift();
        if (!item) {
          if (!active) return;
          await sleep(100);
          continue;
        }
        active++;
        const n = index++;
        const { result, links } = await visit(tab, role, item, n);
        if (result.stuckLoading && !item.retried) {
          // Pages stall while the server or the machine is busy, mostly the first ones of a crawl. Try
          // once more at the end of the queue so the links a stalled page would have shown are not lost.
          rmSync(result.shot, { force: true });
          queue.push({ ...item, retried: true });
          active--;
          log(`${role} #${n} ${item.path} ${result.ms}ms still loading, will retry`);
          continue;
        }
        results.push(result);
        active--;
        const flags = [
          result.pageErrors.length && 'PAGE-ERROR',
          result.consoleErrors.length && 'console',
          result.api.some((a) => a.status >= 500) && 'API-5xx',
          result.api.some((a) => a.status < 500) && 'api-4xx',
          result.errorStates.length && 'ERROR-STATE',
          result.notFound && 'NOT-FOUND',
          result.stuckLoading && 'stuck',
          result.retried && 'retried',
          result.overflow && 'overflow',
          result.squeezed.length && 'squeezed',
        ].filter(Boolean);
        log(`${role} #${n} ${item.path} ${result.ms}ms ${flags.join(' ')}`);
        if (!discover || item.depth >= maxDepth) continue;
        for (const link of links) {
          const pattern = patternOf(link);
          if (patterns.has(pattern) || patterns.size >= maxPages || /^\/(status|share)\//.test(link) || /^\/(login|setup)\b|log-?out|sign-?out/i.test(link)) continue;
          patterns.add(pattern);
          queue.push({ path: link, depth: item.depth + 1, from: item.path });
        }
      }
    }),
  );
  await Promise.all(tabs.map((t) => t.page.close()));
  return results.sort((a, b) => a.depth - b.depth || a.path.localeCompare(b.path));
}

// ------------------------------------------------------------------ report

interface Category {
  key: string;
  label: string;
  test: (r: PageResult) => boolean;
  detail: (r: PageResult) => string[];
}

const apiLine = (a: PageResult['api'][number]) => `${a.status} ${a.method} ${a.path.split('?')[0]}`;
const CATEGORIES: Category[] = [
  { key: 'pageErrors', label: 'Page errors', test: (r) => r.pageErrors.length > 0, detail: (r) => r.pageErrors },
  { key: 'consoleErrors', label: 'Console errors', test: (r) => r.consoleErrors.length > 0, detail: (r) => r.consoleErrors },
  { key: 'api5xx', label: 'API 5xx', test: (r) => r.api.some((a) => a.status >= 500), detail: (r) => r.api.filter((a) => a.status >= 500).map(apiLine) },
  { key: 'api4xx', label: 'API 4xx', test: (r) => r.api.some((a) => a.status < 500), detail: (r) => r.api.filter((a) => a.status < 500).map(apiLine) },
  { key: 'failed', label: 'Failed requests', test: (r) => r.failed.length > 0, detail: (r) => r.failed },
  { key: 'errorStates', label: 'Error states', test: (r) => r.errorStates.length > 0, detail: (r) => r.errorStates },
  { key: 'denied', label: 'Permission notices shown as errors', test: (r) => r.denied.length > 0, detail: (r) => r.denied },
  { key: 'accessNotices', label: 'Access notices', test: (r) => r.accessNotices.length > 0, detail: (r) => r.accessNotices },
  { key: 'notFound', label: 'Page not found', test: (r) => r.notFound, detail: () => ['Page not found'] },
  { key: 'stuckLoading', label: 'Still loading after 15 s', test: (r) => r.stuckLoading, detail: () => ['still loading after 15 s, twice'] },
  { key: 'retried', label: 'Loaded on the second visit', test: (r) => r.retried && !r.stuckLoading, detail: () => ['still loading after 15 s on the first visit'] },
  { key: 'overflow', label: 'Horizontal overflow', test: (r) => Boolean(r.overflow), detail: (r) => r.overflow?.offenders ?? [] },
  { key: 'squeezed', label: 'Text squeezed under 24 px', test: (r) => r.squeezed.length > 0, detail: (r) => r.squeezed },
  { key: 'external', label: 'Requests to other hosts (blocked)', test: (r) => r.external.length > 0, detail: (r) => r.external },
  { key: 'emptyStates', label: 'Empty states', test: (r) => r.emptyStates.length > 0, detail: (r) => r.emptyStates },
  { key: 'writeControls', label: 'Viewer write controls', test: (r) => r.writeControls.length > 0, detail: (r) => r.writeControls },
];

function summarize(results: PageResult[]) {
  const byRole: Record<string, Record<string, number>> = {};
  for (const r of results) {
    const counts = (byRole[r.role] ??= { pages: 0 });
    counts.pages = (counts.pages ?? 0) + 1;
    for (const c of CATEGORIES) if (c.test(r)) counts[c.key] = (counts[c.key] ?? 0) + 1;
  }
  return byRole;
}

function markdown(results: PageResult[], counts: ReturnType<typeof summarize>, ms: number): string {
  const seen = Object.keys(counts);
  const lines = [
    `# QA UI crawl: ${tag}`,
    '',
    `${base} at ${width}x${height}: ${results.length} pages in ${(ms / 60_000).toFixed(1)} min (${new Date().toISOString()}).`,
    '',
    `| Pages with | ${seen.join(' | ')} |`,
    `| --- | ${seen.map(() => '---:').join(' | ')} |`,
    `| (visited) | ${seen.map((r) => counts[r]!.pages ?? 0).join(' | ')} |`,
    ...CATEGORIES.map((c) => `| ${c.label} | ${seen.map((r) => counts[r]![c.key] ?? 0).join(' | ')} |`),
    '',
  ];
  for (const c of CATEGORIES) {
    const hits = results.filter(c.test);
    if (!hits.length) continue;
    lines.push(`## ${c.label}`, '');
    // One line per message with every page it shows on.
    const groups = new Map<string, Set<string>>();
    for (const r of hits) {
      for (const d of c.detail(r)) {
        const set = groups.get(d) ?? new Set<string>();
        set.add(`${r.role === 'admin' ? '' : `${r.role}:`}${r.path}`);
        groups.set(d, set);
      }
    }
    for (const [message, pages] of [...groups].sort((a, b) => b[1].size - a[1].size)) {
      const list = [...pages];
      lines.push(`- ${message.replace(/\|/g, '\\|').replace(/\n/g, ' ')} (${list.length}): ${list.slice(0, 8).join(', ')}${list.length > 8 ? ', ...' : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ keyboard and screen-reader basics (--a11y)

/** Controls without an accessible name, form fields without a label, images without alt text, positive tabindex. */
const A11Y_JS = `(() => {
  const text = (el) => ((el && el.textContent) || '').replace(/\\s+/g, ' ').trim();
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden';
  };
  const describe = (el) => {
    const icon = el.querySelector('svg[class*="lucide-"]');
    const name = icon ? [...icon.classList].find((c) => c.startsWith('lucide-') && c !== 'lucide') : '';
    const where = el.closest('main') ? 'main' : el.closest('aside, nav') ? 'nav' : el.closest('header') ? 'header' : el.closest('[role=dialog]') ? 'dialog' : 'page';
    return where + ' ' + el.tagName.toLowerCase() + (name ? '[' + name.slice(7) + ']' : '') + (el.getAttribute('role') ? '[role=' + el.getAttribute('role') + ']' : '');
  };
  const labelled = (el) =>
    Boolean((el.getAttribute('aria-label') || '').trim()) ||
    Boolean((el.getAttribute('title') || '').trim()) ||
    (el.getAttribute('aria-labelledby') || '').split(/\\s+/).some((id) => id && text(document.getElementById(id))) ||
    [...(el.labels || [])].some((l) => text(l));
  const named = (el) => labelled(el) || text(el) !== '' || [...el.querySelectorAll('img[alt], svg title')].some((i) => (i.alt || text(i)).trim());
  const unnamed = [...document.querySelectorAll('button, a[href], [role=button], [role=menuitem], [role=tab], [role=switch], [role=checkbox]')]
    .filter((el) => visible(el) && !named(el))
    .map(describe);
  const unlabeled = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea')]
    .filter((el) => visible(el) && !labelled(el) && !el.closest('label') && !(el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]')))
    .map((el) => describe(el) + (el.type ? '[' + el.type + ']' : '') + (el.placeholder ? ' "' + el.placeholder.slice(0, 30) + '"' : ''));
  return {
    unnamed,
    unlabeled,
    imagesWithoutAlt: [...document.querySelectorAll('img:not([alt])')].filter(visible).map((i) => describe(i)),
    positiveTabindex: [...document.querySelectorAll('[tabindex]')].filter((el) => Number(el.getAttribute('tabindex')) > 0).map(describe),
    h1: [...document.querySelectorAll('h1')].map(text),
    lang: document.documentElement.lang,
  };
})()`;

/** Where focus is and whether it shows: compares the focused element's look with its look after a blur. */
const FOCUS_JS = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  // The element or a wrapper that styles :focus-within (up to two levels up).
  const nodes = [el, el.parentElement, el.parentElement && el.parentElement.parentElement].filter(Boolean);
  const look = () =>
    nodes
      .map((n) => {
        const cs = getComputedStyle(n);
        const outline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && !/rgba\\(\\d+, \\d+, \\d+, 0\\)|transparent/.test(cs.outlineColor) ? cs.outlineStyle + cs.outlineColor : '';
        return [outline, cs.boxShadow, cs.borderColor, cs.backgroundColor, cs.color, cs.textDecorationLine].join('|');
      })
      .join('||');
  const focused = look();
  const r = el.getBoundingClientRect();
  const text = ((el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '') + '').replace(/\\s+/g, ' ').trim().slice(0, 40);
  const where = el.closest('[role=dialog]') ? 'dialog' : el.closest('main') ? 'main' : el.closest('aside, nav') ? 'nav' : el.closest('header') ? 'header' : 'page';
  el.blur();
  const shows = look() !== focused;
  el.focus({ preventScroll: true });
  return { tag: el.tagName.toLowerCase(), text, where, shows, onScreen: r.width > 0 && r.height > 0 };
})()`;

interface FocusStop {
  tag: string;
  text: string;
  where: string;
  shows: boolean;
  onScreen: boolean;
}

interface A11yResult {
  path: string;
  unnamed: string[];
  unlabeled: string[];
  imagesWithoutAlt: string[];
  positiveTabindex: string[];
  h1: string[];
  lang: string;
  firstStops: string[];
  skipLink: boolean;
  noVisibleFocus: string[];
  offscreenFocus: string[];
  dialogs: Array<{ trigger: string; named: boolean; trapped: boolean; escapes: boolean; restores: boolean; leaks: string[] }>;
}

async function settle(page: Page) {
  const started = Date.now();
  let quiet = 0;
  while (Date.now() - started < 15_000) {
    await sleep(200);
    const busy = await page.evaluate(BUSY_JS).catch(() => true);
    quiet = busy ? 0 : quiet + 200;
    if (quiet >= 800) break;
  }
  // Without transitions a style read right after focus or blur is the final look.
  await page.addStyleTag({ content: '*, *::before, *::after { transition: none !important; animation: none !important; }' }).catch(() => undefined);
}

/** Tabs through `count` stops, starting from where focus is now. */
async function walk(page: Page, count: number): Promise<FocusStop[]> {
  const stops: FocusStop[] = [];
  for (let i = 0; i < count; i++) {
    await page.keyboard.press('Tab');
    const stop = (await page.evaluate(FOCUS_JS).catch(() => null)) as FocusStop | null;
    if (stop) stops.push(stop);
  }
  return stops;
}

// Each dialog is opened from the keyboard: focus the trigger, then press the key.
interface DialogCheck {
  name: string;
  trigger: (page: Page) => Locator;
  key: string;
}

const DIALOGS: Record<string, DialogCheck[]> = {
  '/monitors': [{ name: 'Import monitors', trigger: (page) => page.locator('main').getByRole('button', { name: 'Import', exact: true }).first(), key: 'Enter' }],
  '/incidents': [{ name: 'Declare incident', trigger: (page) => page.locator('main').getByRole('button', { name: /^Declare incident$/ }).first(), key: 'Enter' }],
  '/': [{ name: 'Command palette (Ctrl/Cmd K)', trigger: (page) => page.locator('main').locator('a[href], button').first(), key: 'ControlOrMeta+k' }],
};
if (width < 1024) DIALOGS['/']!.push({ name: 'Mobile navigation', trigger: (page) => page.getByRole('button', { name: 'Open navigation' }), key: 'Enter' });

async function checkDialog(page: Page, dialog: DialogCheck) {
  const result = { trigger: dialog.name, named: false, trapped: false, escapes: false, restores: false, leaks: [] as string[] };
  await dialog.trigger(page).focus();
  await page.evaluate(`window.__qaTrigger = document.activeElement`);
  await page.keyboard.press(dialog.key);
  const box = page.locator('[role=dialog][aria-modal=true]').last();
  await box.waitFor({ timeout: 5000 });
  await sleep(300);
  result.named = await box.evaluate((el) => Boolean(el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')));
  const stops = await walk(page, 25);
  result.leaks = [...new Set(stops.filter((s) => s.where !== 'dialog').map((s) => `${s.where} ${s.tag} "${s.text}"`))].slice(0, 5);
  result.trapped = stops.length > 0 && result.leaks.length === 0;
  await page.keyboard.press('Escape');
  await sleep(400);
  result.escapes = (await page.locator('[role=dialog][aria-modal=true]').count()) === 0;
  result.restores = await page.evaluate(`Boolean(window.__qaTrigger && window.__qaTrigger !== document.body && (document.activeElement === window.__qaTrigger))`).then(Boolean);
  return result;
}

async function a11y(browser: Browser): Promise<A11yResult[]> {
  const context = await newContext(browser);
  await login(context, owner);
  const page = await context.newPage();
  await page.route(
    (url) => !isLocal(url.href),
    (route) => route.abort('blockedbyclient'),
  );
  // The most used pages and the first detail page of each list.
  const paths = ['/', '/monitors', 'detail:/monitors', '/monitors/new', '/alerts', 'detail:/alerts', '/incidents', 'detail:/incidents', '/on-call', '/dashboards', 'detail:/dashboards', '/logs'];
  const details: Record<string, string> = {};
  const results: A11yResult[] = [];
  for (const entry of paths) {
    let target = entry;
    if (entry.startsWith('detail:')) {
      const list = entry.slice(7);
      const found = details[list];
      if (!found) {
        log(`a11y: no detail page found on ${list}`);
        continue;
      }
      target = found;
    }
    await page.goto(`${base}${target}`, { waitUntil: 'domcontentloaded' });
    await settle(page);
    const links = (await page.evaluate(snapshotJs(false)).catch(() => null)) as Snapshot | null;
    const list = target.replace(/\/$/, '');
    const detail = links?.links.find((l) => patternOf(l.split('?')[0]!) === `${list}/:p`);
    if (detail) details[list] = detail;
    const basics = (await page.evaluate(A11Y_JS)) as Omit<A11yResult, 'path' | 'firstStops' | 'skipLink' | 'noVisibleFocus' | 'offscreenFocus' | 'dialogs'>;
    // From the top of the page: where the first Tab stops go, and whether a skip link leads past the sidebar.
    await page.evaluate('document.activeElement && document.activeElement.blur(); window.scrollTo(0, 0)');
    const top = await walk(page, 1);
    let skipLink = false;
    if (top[0]?.tag === 'a' && /skip/i.test(top[0].text)) {
      await page.keyboard.press('Enter');
      skipLink = await page.locator('main').evaluate((el) => el === document.activeElement);
    }
    top.push(...await walk(page, 5));
    // Inside the page's main area: every focus stop should show.
    await page.locator('main').focus();
    const inMain = await walk(page, 30);
    const result: A11yResult = {
      path: target,
      ...basics,
      firstStops: top.map((s) => `${s.where} ${s.tag} "${s.text}"`),
      skipLink,
      noVisibleFocus: [...new Set([...top, ...inMain].filter((s) => s.onScreen && !s.shows).map((s) => `${s.where} ${s.tag} "${s.text}"`))],
      offscreenFocus: [...new Set([...top, ...inMain].filter((s) => !s.onScreen).map((s) => `${s.where} ${s.tag} "${s.text}"`))],
      dialogs: [],
    };
    for (const dialog of DIALOGS[target] ?? []) {
      await page.goto(`${base}${target}`, { waitUntil: 'domcontentloaded' });
      await settle(page);
      result.dialogs.push(
        await checkDialog(page, dialog).catch((err: Error) => ({ trigger: dialog.name, named: false, trapped: false, escapes: false, restores: false, leaks: [`could not open: ${err.message.split('\n')[0]}`] })),
      );
    }
    results.push(result);
    log(`a11y ${target}: ${result.unnamed.length} unnamed, ${result.unlabeled.length} unlabeled, ${result.noVisibleFocus.length} without visible focus`);
  }
  await context.close();
  // The sign-in page, signed out.
  const anon = await newContext(browser);
  const login_ = await anon.newPage();
  await login_.goto(`${base}/login`, { waitUntil: 'domcontentloaded' });
  await settle(login_);
  const basics = (await login_.evaluate(A11Y_JS)) as Omit<A11yResult, 'path' | 'firstStops' | 'skipLink' | 'noVisibleFocus' | 'offscreenFocus' | 'dialogs'>;
  const stops = await walk(login_, 12);
  results.push({
    path: '/login (signed out)',
    ...basics,
    firstStops: stops.slice(0, 6).map((s) => `${s.where} ${s.tag} "${s.text}"`),
    skipLink: false,
    noVisibleFocus: [...new Set(stops.filter((s) => s.onScreen && !s.shows).map((s) => `${s.where} ${s.tag} "${s.text}"`))],
    offscreenFocus: [...new Set(stops.filter((s) => !s.onScreen).map((s) => `${s.where} ${s.tag} "${s.text}"`))],
    dialogs: [],
  });
  await anon.close();
  return results;
}

function a11yMarkdown(results: A11yResult[]): string {
  const count = (list: string[]) => {
    const map = new Map<string, number>();
    for (const item of list) map.set(item, (map.get(item) ?? 0) + 1);
    return [...map].map(([item, n]) => (n > 1 ? `${item} ×${n}` : item)).join('; ');
  };
  const lines = [
    `# Keyboard and screen-reader basics: ${tag}`,
    '',
    `${base} at ${width}x${height} (${new Date().toISOString()}).`,
    '',
    '| Page | Unnamed controls | Unlabeled fields | No visible focus | Images without alt | h1 | Dialogs (named, trapped, Escape, focus back) |',
    '| --- | ---: | ---: | ---: | ---: | --- | --- |',
    ...results.map(
      (r) =>
        `| ${r.path} | ${r.unnamed.length} | ${r.unlabeled.length} | ${r.noVisibleFocus.length} | ${r.imagesWithoutAlt.length} | ${r.h1.length ? r.h1.join(', ').slice(0, 40) : 'none'} | ${
          r.dialogs.map((d) => `${d.trigger}: ${[d.named, d.trapped, d.escapes, d.restores].map((b) => (b ? 'yes' : 'NO')).join('/')}`).join('; ') || ''
        } |`,
    ),
    '',
  ];
  for (const r of results) {
    lines.push(`## ${r.path}`, '');
    lines.push(`- First Tab stops: ${r.firstStops.join(' → ') || 'none'}${r.skipLink ? ' (skip link)' : ''}`);
    if (r.unnamed.length) lines.push(`- Unnamed controls: ${count(r.unnamed)}`);
    if (r.unlabeled.length) lines.push(`- Unlabeled fields: ${count(r.unlabeled)}`);
    if (r.noVisibleFocus.length) lines.push(`- No visible focus: ${r.noVisibleFocus.join('; ')}`);
    if (r.offscreenFocus.length) lines.push(`- Focus on hidden elements: ${r.offscreenFocus.join('; ')}`);
    if (r.imagesWithoutAlt.length) lines.push(`- Images without alt: ${count(r.imagesWithoutAlt)}`);
    if (r.positiveTabindex.length) lines.push(`- Positive tabindex: ${count(r.positiveTabindex)}`);
    for (const d of r.dialogs) if (d.leaks.length) lines.push(`- ${d.trigger}: focus left the dialog to ${d.leaks.join('; ')}`);
    lines.push('');
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ main

async function main() {
  if (flag('list')) {
    process.stdout.write(`${seedPaths().filter((p) => !only || only.test(p)).join('\n')}\n${words.size} route words\n`);
    return;
  }
  mkdirSync(outDir, { recursive: true });
  const demo = flag('serve') ? await serve() : null;
  const started = Date.now();
  const browser = await chromium.launch();
  const results: PageResult[] = [];
  try {
    if (flag('a11y')) {
      const checks = await a11y(browser);
      writeFileSync(path.join(outDir, `a11y-${tag}.json`), JSON.stringify(checks, null, 2));
      writeFileSync(path.join(outDir, `a11y-${tag}.md`), a11yMarkdown(checks));
      log(`done: ${checks.length} pages, ${path.join(outDir, `a11y-${tag}.md`)}`);
      return;
    }
    const seeds = seedPaths().filter((p) => !only || only.test(p));
    log(`${seeds.length} seed paths, ${words.size} route words, ${width}x${height}, roles ${roles.join(',')}`);
    let items: Item[] = seeds.map((p) => ({ path: p, depth: 0, from: null }));
    if (roles.includes('admin')) {
      const context = await newContext(browser);
      await login(context, owner);
      if (roles.includes('viewer')) await ensureViewer(context);
      const admin = await crawl(context, 'admin', items, true);
      results.push(...admin);
      items = admin.map((r) => ({ path: r.path, depth: r.depth, from: r.from }));
      await context.close();
    }
    if (roles.includes('viewer')) {
      const context = await newContext(browser);
      if (!roles.includes('admin')) {
        await login(context, owner);
        await ensureViewer(context);
        await context.clearCookies();
      }
      await login(context, VIEWER);
      results.push(...(await crawl(context, 'viewer', items, false)));
      await context.close();
    }
    if (roles.includes('anonymous') || (!only && roles.includes('admin'))) {
      // Signed out: the public pages render, and every app page sends people to the login page.
      const context = await newContext(browser);
      const product = ['/', '/welcome', '/demo', '/solutions', '/pricing', '/about', '/blog', '/docs', '/docs/incident-demo', '/docs/first-alert', '/docs/agent', '/docs/dashboards', '/docs/telemetry-monitors', '/docs/on-call-import', '/docs/cve-notices', '/docs/notifications'];
      const anon = await crawl(
        context,
        'anonymous',
        [...product, '/login', '/status/acme', '/setup', '/monitors', '/alerts/1', '/agent', '/dashboards', '/schedules/import', '/app-security/settings'].map((p) => ({ path: p, depth: 0, from: null })),
        false,
      );
      for (const r of anon) {
        if (product.includes(r.path)) {
          if (r.finalPath !== r.path || !r.heading || !r.title.includes('Opsvorn')) push(r.pageErrors, `signed out, ${r.path} did not render the product page`);
        } else if (!['/login', '/status/acme'].includes(r.path) && !r.finalPath.startsWith('/login')) {
          push(r.pageErrors, `signed out, ${r.path} ended at ${r.finalPath} instead of /login`);
        }
      }
      results.push(...anon);
      await context.close();
    }
  } finally {
    await browser.close();
    if (demo) {
      demo.kill('SIGTERM');
      for (let i = 0; i < 30 && demo.exitCode === null && demo.signalCode === null; i++) await sleep(500);
      if (demo.exitCode === null && demo.signalCode === null) demo.kill('SIGKILL');
    }
  }
  const ms = Date.now() - started;
  const counts = summarize(results);
  writeFileSync(path.join(outDir, `crawl-${tag}.json`), JSON.stringify({ base, width, height, ms, counts, results }, null, 2));
  writeFileSync(path.join(outDir, `crawl-${tag}.md`), markdown(results, counts, ms));
  log(`done: ${results.length} pages in ${(ms / 60_000).toFixed(1)} min, ${path.join(outDir, `crawl-${tag}.md`)}`);
  process.stdout.write(`${JSON.stringify(counts)}\n`);
}

await main();
