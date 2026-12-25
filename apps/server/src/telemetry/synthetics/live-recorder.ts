// Live recorder: a real Chromium on the server, streamed to the browser test editor as JPEG frames
// (CDP screencast). Clicks, typing, scrolling and navigation are forwarded to the page and recorded
// as steps whose locators (role and name, label, placeholder, text, test id, then a unique CSS
// fallback) are computed inside the page. Nothing to install: it works from any browser.
import { randomUUID } from 'node:crypto';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import type { Ctx } from '../../engine/context';
import { interpolate } from '../../lib/template';
import { conflict, errorMessage, HttpError } from '../../lib/util';
import { BROWSER_ACTIONS, DEVICES, type BrowserConfig, type BrowserLocator, type BrowserStep, type DeviceId, type KeyModifier } from '../../shared/synthetics';
import { createApiState } from '../../checks/api';
import { resolveEnv } from './env';

export const MAX_RECORDER_SESSIONS = 2;
export const RECORDER_IDLE_MS = 15 * 60_000;
const MAX_STEPS = 200;
const NAV_TIMEOUT_MS = 30_000;
const ACTION_TIMEOUT_MS = 10_000;

export interface ElementInfo {
  locator: BrowserLocator;
  tag: string;
  type: string;
  role: string;
  name: string;
  text: string;
  value: string | null;
  editable: boolean;
  password: boolean;
  checkable: boolean;
  checked: boolean;
  select: Array<{ value: string; label: string }> | null;
  rect: { x: number; y: number; width: number; height: number };
}

export type RecorderInput =
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right'; clickCount?: number; modifiers?: KeyModifier[] }
  | { type: 'move'; x: number; y: number }
  | { type: 'scroll'; x: number; y: number; deltaX: number; deltaY: number }
  | { type: 'type'; text: string }
  | { type: 'key'; key: string }
  | { type: 'select'; x: number; y: number; value: string }
  | { type: 'navigate'; url: string }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' };

export type RecorderAssertion =
  | { kind: 'text' | 'visible' | 'hover'; x: number; y: number }
  | { kind: 'extract'; x: number; y: number; variable: string }
  | { kind: 'url' }
  | { kind: 'title' }
  | { kind: 'page_contains'; value: string };

export type RecorderEvent =
  | { type: 'frame'; seq: number; data: string; width: number; height: number }
  | { type: 'steps'; steps: BrowserStep[] }
  | { type: 'page'; url: string; title: string }
  | { type: 'replay'; index: number; total: number; status: 'passed' | 'failed' | 'skipped'; error?: string }
  | { type: 'closed'; reason: string };

export interface RecorderState {
  id: string;
  device: DeviceId;
  viewport: { width: number; height: number };
  url: string;
  title: string;
  steps: BrowserStep[];
  /** Steps after the one the recording started from ("edit from this step"). */
  tail: BrowserStep[];
  testId: string | null;
  frame: { seq: number; data: string; width: number; height: number } | null;
  replay: Array<{ index: number; status: 'passed' | 'failed' | 'skipped'; error?: string }>;
  startedAt: string;
  idleTimeoutMs: number;
}

interface Session {
  id: string;
  userId: string;
  device: DeviceId;
  viewport: { width: number; height: number };
  hasTouch: boolean;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession | null;
  steps: BrowserStep[];
  tail: BrowserStep[];
  testId: string | null;
  frame: RecorderState['frame'];
  seq: number;
  listeners: Set<(e: RecorderEvent) => void>;
  lastActive: number;
  startedAt: Date;
  queue: Promise<unknown>;
  closed: boolean;
  replay: RecorderState['replay'];
  vars: Record<string, string>;
}

const sessions = new Map<string, Session>();
let sweeper: NodeJS.Timeout | null = null;

// In-page code is kept as source text: functions compiled by tsx/esbuild may reference helpers that
// do not exist in the page.
const INSPECT_JS = String.raw`(args) => {
  const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) : t; };
  const deepAt = (x, y) => {
    let el = document.elementFromPoint(x, y);
    while (el && el.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
    return el;
  };
  const base = args.focused ? document.activeElement : deepAt(args.x, args.y);
  if (!base || base === document.documentElement || (args.focused && base === document.body)) return null;
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=option],[role=combobox],[role=textbox],[contenteditable=""],[contenteditable="true"]';
  const el = args.exact ? base : (base.closest(INTERACTIVE) || base);
  const tag = el.tagName.toLowerCase();
  const type = (el.getAttribute('type') || '').toLowerCase();
  const textOf = (n) => clip(n.innerText !== undefined ? n.innerText : n.textContent, 300);
  const byId = (id) => { const n = document.getElementById(id); return n ? textOf(n) : ''; };
  const labelText = (n) => {
    const lb = n.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map(byId).filter(Boolean).join(' '); if (t) return clip(t, 80); }
    const al = n.getAttribute('aria-label'); if (al && al.trim()) return clip(al, 80);
    if (n.labels && n.labels.length) { const t = clip(n.labels[0].innerText, 80); if (t) return t; }
    return '';
  };
  const NON_TEXT = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'];
  const editable = tag === 'textarea' || (tag === 'input' && !NON_TEXT.includes(type)) || el.isContentEditable === true;
  const roleOf = () => {
    const explicit = el.getAttribute('role'); if (explicit) return explicit.split(/\s+/)[0];
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'img' && el.getAttribute('alt')) return 'img';
    if (tag === 'input') {
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (['', 'text', 'email', 'tel', 'url', 'password'].includes(type)) return type === 'password' ? '' : el.hasAttribute('list') ? 'combobox' : 'textbox';
    }
    return '';
  };
  const role = roleOf();
  const nameOf = () => {
    const l = labelText(el); if (l) return l;
    if (tag === 'input' && ['button', 'submit', 'reset'].includes(type)) return clip(el.value || (type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : ''), 80);
    if (tag === 'img') return clip(el.getAttribute('alt'), 80);
    if (!['input', 'select', 'textarea'].includes(tag) && ['button', 'link', 'heading', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch'].includes(role)) {
      const t = textOf(el); if (t && t.length <= 80) return t;
      const img = el.querySelector('img[alt]'); if (img) return clip(img.getAttribute('alt'), 80);
    }
    const title = el.getAttribute('title'); if (title) return clip(title, 80);
    return '';
  };
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c));
  const generated = (s) => /\d{3,}|[a-f0-9]{8,}|^:|^(css|sc|jsx|emotion|chakra|mui|svelte|ember)-|__[a-zA-Z0-9]{5,}$/.test(s);
  const unique = (sel, n) => { try { const all = document.querySelectorAll(sel); return all.length === 1 && all[0] === n; } catch (e) { return false; } };
  const cssFor = (n) => {
    const t = n.tagName.toLowerCase();
    if (n.id && !generated(n.id)) { const s = '#' + esc(n.id); if (unique(s, n)) return s; }
    for (const a of ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label', 'placeholder', 'title', 'alt', 'for', 'href', 'type']) {
      const v = n.getAttribute(a);
      if (!v || v.length > 80 || /^javascript:/i.test(v)) continue;
      const s = t + '[' + a + '="' + v.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]';
      if (unique(s, n)) return s;
    }
    const classes = Array.from(n.classList).filter((c) => !generated(c)).slice(0, 3);
    if (classes.length) { const s = t + classes.map((c) => '.' + esc(c)).join(''); if (unique(s, n)) return s; }
    return null;
  };
  const pathFor = (n) => {
    const direct = cssFor(n); if (direct) return direct;
    const parts = [];
    let cur = n;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && parts.length < 8) {
      const own = cur === n ? null : cssFor(cur);
      if (own) { parts.unshift(own); break; }
      const t = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (!parent || t === 'body') { parts.unshift(t); break; }
      const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
      parts.unshift(same.length > 1 ? t + ':nth-of-type(' + (same.indexOf(cur) + 1) + ')' : t);
      cur = parent;
    }
    const sel = parts.join(' > ');
    return unique(sel, n) ? sel : sel || null;
  };
  const name = nameOf();
  const locator = {};
  if (editable || tag === 'select') {
    const lbl = labelText(el);
    if (lbl) locator.label = lbl;
    else if (el.getAttribute('placeholder')) locator.placeholder = clip(el.getAttribute('placeholder'), 80);
    else if (role && name) { locator.role = role; locator.name = name; }
  } else if (role && name) { locator.role = role; locator.name = name; }
  else if (!role) { const t = textOf(el); if (t && t.length <= 60 && el.children.length === 0) locator.text = t; }
  const testId = el.getAttribute('data-testid');
  if (testId) locator.testId = testId;
  const css = pathFor(el);
  if (css) locator.css = css;
  const r = el.getBoundingClientRect();
  return {
    locator, tag, type, role, name,
    text: textOf(el),
    value: 'value' in el && typeof el.value === 'string' ? el.value.slice(0, 2000) : el.isContentEditable ? textOf(el) : null,
    editable, password: type === 'password',
    checkable: (tag === 'input' && (type === 'checkbox' || type === 'radio')) || ['checkbox', 'radio', 'switch'].includes(role),
    checked: el.checked === true || el.getAttribute('aria-checked') === 'true',
    select: tag === 'select' ? Array.from(el.options).slice(0, 300).map((o) => ({ value: o.value, label: clip(o.label || o.text, 120) })) : null,
    rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
  };
}`;

const sameLocator = (a: BrowserLocator | undefined, b: BrowserLocator | undefined) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

function emit(s: Session, e: RecorderEvent) {
  for (const fn of s.listeners) {
    try {
      fn(e);
    } catch {
      // A broken listener must not stop the others.
    }
  }
}

function pushSteps(s: Session) {
  emit(s, { type: 'steps', steps: s.steps });
}

function record(s: Session, step: BrowserStep) {
  if (s.steps.length >= MAX_STEPS) throw new HttpError(409, `A test can have at most ${MAX_STEPS} steps`);
  s.steps.push(step);
}

function getSession(id: string, user: { id: string; role: string }): Session {
  const s = sessions.get(id);
  if (!s || s.closed) throw new HttpError(404, 'This recorder session is closed');
  if (s.userId !== user.id && user.role !== 'admin') throw new HttpError(403, 'This recorder session belongs to someone else');
  return s;
}

/** Runs one action at a time per session (inputs arrive faster than the page reacts). */
function serial<T>(s: Session, fn: () => Promise<T>): Promise<T> {
  const next = s.queue.then(fn, fn);
  s.queue = next.catch(() => undefined);
  s.lastActive = Date.now();
  return next;
}

async function inspect(page: Page, args: { x?: number; y?: number; focused?: boolean; exact?: boolean }): Promise<ElementInfo | null> {
  return (await page.evaluate(`(${INSPECT_JS})(${JSON.stringify(args)})`).catch(() => null)) as ElementInfo | null;
}

async function attachScreencast(s: Session, page: Page) {
  if (s.cdp) await s.cdp.detach().catch(() => undefined);
  s.cdp = null;
  const cdp = await s.context.newCDPSession(page);
  cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number; metadata: { deviceWidth?: number; deviceHeight?: number } }) => {
    s.seq += 1;
    s.frame = { seq: s.seq, data: f.data, width: Math.round(f.metadata.deviceWidth ?? s.viewport.width), height: Math.round(f.metadata.deviceHeight ?? s.viewport.height) };
    emit(s, { type: 'frame', ...s.frame });
    cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => undefined);
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: s.viewport.width, maxHeight: s.viewport.height, everyNthFrame: 1 });
  s.cdp = cdp;
}

/** A still frame right away (the screencast only sends frames when the page repaints). */
async function snapshot(s: Session) {
  const buf = await s.page.screenshot({ type: 'jpeg', quality: 70, timeout: 5000 }).catch(() => null);
  if (!buf) return;
  s.seq += 1;
  s.frame = { seq: s.seq, data: buf.toString('base64'), width: s.viewport.width, height: s.viewport.height };
  emit(s, { type: 'frame', ...s.frame });
}

async function pageInfo(s: Session) {
  const title = await s.page.title().catch(() => '');
  emit(s, { type: 'page', url: s.page.url(), title });
  return { url: s.page.url(), title };
}

function watchPage(s: Session, page: Page) {
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame() && page === s.page) void pageInfo(s);
  });
  page.on('close', () => {
    if (s.closed || page !== s.page) return;
    const rest = s.context.pages().filter((p) => p !== page && !p.isClosed());
    const prev = rest[rest.length - 1];
    if (!prev) return;
    s.page = prev;
    void attachScreencast(s, prev).then(() => snapshot(s)).then(() => pageInfo(s));
  });
}

export function recorderStats() {
  return { sessions: sessions.size, max: MAX_RECORDER_SESSIONS };
}

/** Starts a session. With `steps` and `fromStep`, replays the steps before it first ("edit from this step"). */
export async function startRecorder(
  ctx: Pick<Ctx, 'config' | 'log'>,
  user: { id: string },
  opts: {
    url?: string;
    device?: DeviceId;
    config?: BrowserConfig;
    fromStep?: number;
    testId?: string | null;
    /** The steps as the editor sent them (with masked secrets): what the session hands back. Default: `config.steps`. */
    shownSteps?: BrowserStep[];
  },
): Promise<RecorderState> {
  for (const s of sessions.values()) if (s.userId === user.id) await closeSession(s, 'You started another recording');
  if (sessions.size >= MAX_RECORDER_SESSIONS) throw conflict(`${MAX_RECORDER_SESSIONS} recordings are already open on this server; try again when one ends`);
  const config = opts.config ?? {};
  const allSteps = (config.steps ?? []).filter((st) => st && typeof st === 'object');
  const fromStep = opts.fromStep === undefined ? undefined : Math.max(0, Math.min(Math.floor(opts.fromStep), allSteps.length));
  const prefix = fromStep === undefined ? [] : allSteps.slice(0, fromStep);
  const shown = opts.shownSteps?.length === allSteps.length ? opts.shownSteps : allSteps;
  const tail = fromStep === undefined ? [] : shown.slice(fromStep);
  const startUrl = opts.url?.trim() || (prefix.length ? '' : ((allSteps.find((st) => st.action === 'goto')?.value ?? '').trim() || ''));
  if (!prefix.length && !/^https?:\/\//i.test(startUrl)) throw new HttpError(400, 'Enter the full URL to start from (http:// or https://)');

  const device = opts.device ?? config.devices?.[0] ?? 'desktop';
  const profile = DEVICES[device] ?? DEVICES.desktop;
  const viewport = !opts.device && !config.devices?.length && config.viewport ? config.viewport : profile.viewport;
  const env = await resolveEnv(config);
  const state = createApiState({ timeoutMs: 60_000, env, testVariables: config.variables });
  const soft = (t: string) => interpolate(t, state.vars, state.fns);

  const { chromium } = await import('playwright-core');
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: ctx.config.browserExecutablePath || undefined, args: ['--no-sandbox', '--disable-dev-shm-usage'], timeout: 30_000 });
  } catch (err) {
    ctx.log.error(`Recorder: could not start Chromium (${errorMessage(err).split('\n')[0]}). Install it with "playwright-core install chromium" or set OPSVORN_BROWSER_PATH.`);
    throw new HttpError(503, 'The recording browser could not start. Try again in a minute, or add the steps by hand.');
  }
  const em = config.emulation ?? {};
  const baseUa = await browser
    .newPage()
    .then(async (p) => {
      const ua = await p.evaluate('navigator.userAgent').catch(() => '');
      await p.close().catch(() => undefined);
      return String(ua).replace('HeadlessChrome', 'Chrome');
    })
    .catch(() => '');
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    isMobile: profile.isMobile,
    hasTouch: profile.hasTouch,
    userAgent: `${profile.userAgent ?? baseUa} Opsvorn-Synthetics/1.0 (recorder)`.trim(),
    ignoreHTTPSErrors: em.ignoreHttpsErrors === true,
    ...(em.locale ? { locale: em.locale } : {}),
    ...(em.timezoneId ? { timezoneId: em.timezoneId } : {}),
    ...(em.colorScheme ? { colorScheme: em.colorScheme } : {}),
    ...(em.geolocation ? { geolocation: em.geolocation, permissions: ['geolocation'] } : {}),
    ...(em.httpCredentials?.username ? { httpCredentials: { username: soft(em.httpCredentials.username), password: soft(em.httpCredentials.password) } } : {}),
  });
  context.setDefaultTimeout(ACTION_TIMEOUT_MS);
  const page = await context.newPage();
  const s: Session = {
    id: randomUUID(),
    userId: user.id,
    device,
    viewport,
    hasTouch: profile.hasTouch,
    browser,
    context,
    page,
    cdp: null,
    steps: [],
    tail,
    testId: opts.testId ?? null,
    frame: null,
    seq: 0,
    listeners: new Set(),
    lastActive: Date.now(),
    startedAt: new Date(),
    queue: Promise.resolve(),
    closed: false,
    replay: [],
    vars: state.vars,
  };
  sessions.set(s.id, s);
  ensureSweeper();
  browser.on('disconnected', () => void closeSession(s, 'The browser closed'));
  watchPage(s, page);
  context.on('page', (p) => {
    if (s.closed || p === s.page) return;
    watchPage(s, p);
    void serial(s, async () => {
      await p.waitForLoadState('domcontentloaded', { timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
      s.page = p;
      record(s, { action: 'switch_tab', name: 'Switch to the new tab' });
      pushSteps(s);
      await attachScreencast(s, p);
      await snapshot(s);
      await pageInfo(s);
    });
  });
  try {
    await attachScreencast(s, page);
    if (prefix.length) {
      // Replay synchronously so the state returned is the page after the prefix.
      await replay(s, prefix, shown, soft);
    } else {
      await page.goto(startUrl, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS }).catch((err) => {
        throw new HttpError(400, `Could not open ${startUrl}: ${errorMessage(err).split('\n')[0]}`);
      });
      s.steps.push({ action: 'goto', value: startUrl });
    }
    await snapshot(s);
  } catch (err) {
    await closeSession(s, 'Could not start');
    throw err;
  }
  return present(s, await pageInfo(s));
}

async function locate(page: Page, spec: { locator?: BrowserLocator; selector?: string }) {
  const l = spec.locator ?? {};
  const exact = l.exact === true;
  const list = [
    l.role ? page.getByRole(l.role as Parameters<Page['getByRole']>[0], l.name ? { name: l.name, exact } : {}) : null,
    l.label ? page.getByLabel(l.label, { exact }) : null,
    l.placeholder ? page.getByPlaceholder(l.placeholder, { exact }) : null,
    l.text ? page.getByText(l.text, { exact }) : null,
    l.testId ? page.getByTestId(l.testId) : null,
    l.css || spec.selector ? page.locator((l.css || spec.selector)!) : null,
    l.xpath ? page.locator(`xpath=${l.xpath}`) : null,
  ].filter((x): x is NonNullable<typeof x> => x !== null);
  if (!list.length) throw new Error('The step has no locator');
  const deadline = Date.now() + ACTION_TIMEOUT_MS;
  for (;;) {
    for (const loc of list) if ((await loc.count().catch(() => 0)) > 0) return loc.first();
    if (Date.now() > deadline) throw new Error('No element matched the step');
    await new Promise((r) => setTimeout(r, 200));
  }
}

const REPLAYED = new Set(['goto', 'go_back', 'go_forward', 'reload', 'click', 'dblclick', 'right_click', 'hover', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'scroll', 'wait', 'wait_for', 'wait_for_url', 'wait_for_network_idle', 'run_js', 'extract', 'switch_tab']);

/** Replays the interactions of the first steps (assertions are skipped: they do not change the page). Runs `steps` (secrets restored); the session keeps `shown[i]`, the same step as the editor sent it. */
async function replay(s: Session, steps: BrowserStep[], shown: BrowserStep[], soft: (t: string) => string) {
  const total = steps.length;
  for (let index = 0; index < total; index++) {
    const raw = steps[index];
    if (!REPLAYED.has(raw.action)) {
      s.replay.push({ index, status: 'skipped' });
      emit(s, { type: 'replay', index, total, status: 'skipped' });
      s.steps.push(shown[index] ?? raw);
      continue;
    }
    const step: BrowserStep = { ...raw, ...(raw.value !== undefined ? { value: soft(raw.value) } : {}), ...(raw.selector ? { selector: soft(raw.selector) } : {}) };
    if (raw.locator) step.locator = Object.fromEntries(Object.entries(raw.locator).map(([k, v]) => [k, typeof v === 'string' ? soft(v) : v])) as BrowserLocator;
    try {
      await replayOne(s, step);
      s.replay.push({ index, status: 'passed' });
      emit(s, { type: 'replay', index, total, status: 'passed' });
      s.steps.push(shown[index] ?? raw);
    } catch (err) {
      const error = errorMessage(err).split('\n')[0].slice(0, 300);
      s.replay.push({ index, status: 'failed', error });
      emit(s, { type: 'replay', index, total, status: 'failed', error });
      // Keep the failed step and the rest for the user to fix from here.
      s.tail = [...shown.slice(index, total), ...s.tail];
      return;
    }
  }
}

async function replayOne(s: Session, step: BrowserStep) {
  const page = s.page;
  const value = step.value ?? '';
  switch (step.action) {
    case 'goto': {
      const url = /^[a-z][a-z0-9+.-]*:/i.test(value.trim()) ? value.trim() : new URL(value.trim(), page.url()).toString();
      await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
      return;
    }
    case 'go_back':
      await page.goBack({ waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
      return;
    case 'go_forward':
      await page.goForward({ waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
      return;
    case 'reload':
      await page.reload({ waitUntil: 'load', timeout: NAV_TIMEOUT_MS });
      return;
    case 'wait':
      await page.waitForTimeout(Math.min(Number(value) || 1000, 30_000));
      return;
    case 'wait_for_url':
      await page.waitForURL((u) => u.toString().includes(value), { timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
      return;
    case 'wait_for_network_idle':
      await page.waitForLoadState('networkidle', { timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
      return;
    case 'run_js':
      await page.evaluate(`(async () => { ${value} })()`);
      return;
    case 'switch_tab': {
      const pages = s.context.pages().filter((p) => !p.isClosed());
      const other = pages.filter((p) => p !== page);
      const next = other[other.length - 1];
      if (next) {
        s.page = next;
        await attachScreencast(s, next);
      }
      return;
    }
    case 'scroll': {
      if (step.locator || step.selector) {
        await (await locate(page, step)).scrollIntoViewIfNeeded();
        return;
      }
      const v = (value || 'down').trim().toLowerCase();
      if (v === 'top') await page.evaluate('window.scrollTo(0, 0)');
      else if (v === 'bottom') await page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)');
      else {
        const [x, y] = v.includes(',') ? v.split(',').map((n) => Number(n.trim()) || 0) : [0, v === 'up' ? -600 : v === 'down' ? 600 : Number(v) || 0];
        await page.evaluate(`window.scrollBy(${x}, ${y})`);
      }
      return;
    }
    case 'press':
      if (step.locator || step.selector) await (await locate(page, step)).press(value);
      else await page.keyboard.press(value);
      return;
    case 'type':
      if (step.locator || step.selector) await (await locate(page, step)).pressSequentially(value, { delay: 20 });
      else await page.keyboard.type(value, { delay: 20 });
      return;
    case 'extract': {
      if (!step.variable) return;
      if (step.from === 'url') s.vars[step.variable] = page.url();
      else if (step.from === 'js') s.vars[step.variable] = String(await page.evaluate(value));
      else {
        const el = await locate(page, step);
        s.vars[step.variable] = step.from === 'value' ? await el.inputValue() : step.from === 'attribute' ? ((await el.getAttribute(step.attribute ?? '')) ?? '') : (await el.innerText()).trim();
      }
      return;
    }
    default: {
      const el = await locate(page, step);
      const mods = step.modifiers?.length ? { modifiers: step.modifiers } : {};
      if (step.action === 'click') await el.click(mods);
      else if (step.action === 'dblclick') await el.dblclick(mods);
      else if (step.action === 'right_click') await el.click({ ...mods, button: 'right' });
      else if (step.action === 'hover') await el.hover();
      else if (step.action === 'fill') await el.fill(value);
      else if (step.action === 'select') await el.selectOption(value);
      else if (step.action === 'check') await el.check();
      else if (step.action === 'uncheck') await el.uncheck();
      else if (step.action === 'wait_for') await el.waitFor({ state: 'visible' });
    }
  }
}

function present(s: Session, page?: { url: string; title: string }): RecorderState {
  return {
    id: s.id,
    device: s.device,
    viewport: s.viewport,
    url: page?.url ?? s.page.url(),
    title: page?.title ?? '',
    steps: s.steps,
    tail: s.tail,
    testId: s.testId,
    frame: s.frame,
    replay: s.replay,
    startedAt: s.startedAt.toISOString(),
    idleTimeoutMs: RECORDER_IDLE_MS,
  };
}

export async function recorderState(id: string, user: { id: string; role: string }): Promise<RecorderState> {
  const s = getSession(id, user);
  return present(s, { url: s.page.url(), title: await s.page.title().catch(() => '') });
}

export function subscribeRecorder(id: string, user: { id: string; role: string }, fn: (e: RecorderEvent) => void): () => void {
  const s = getSession(id, user);
  s.listeners.add(fn);
  return () => s.listeners.delete(fn);
}

/** Waits for a frame newer than `after` (at most `waitMs`). */
export async function nextFrame(id: string, user: { id: string; role: string }, after: number, waitMs: number): Promise<RecorderState['frame']> {
  const s = getSession(id, user);
  if (s.frame && s.frame.seq > after) return s.frame;
  return new Promise((resolve) => {
    const done = (f: RecorderState['frame']) => {
      clearTimeout(timer);
      s.listeners.delete(listener);
      resolve(f);
    };
    const listener = (e: RecorderEvent) => {
      if (e.type === 'frame') done(s.frame);
      else if (e.type === 'closed') done(null);
    };
    const timer = setTimeout(() => done(s.frame), Math.max(0, Math.min(waitMs, 25_000)));
    s.listeners.add(listener);
  });
}

const clampX = (s: Session, x: number) => Math.max(0, Math.min(Math.round(x), s.viewport.width - 1));
const clampY = (s: Session, y: number) => Math.max(0, Math.min(Math.round(y), s.viewport.height - 1));

/** Last `fill` step of this element, to update while the user keeps typing. */
function typingStep(s: Session, locator: BrowserLocator): BrowserStep | null {
  const last = s.steps[s.steps.length - 1];
  return last && last.action === 'fill' && sameLocator(last.locator, locator) ? last : null;
}

async function settle(s: Session) {
  await s.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 120));
}

export interface InputReply {
  steps: BrowserStep[];
  select?: { options: Array<{ value: string; label: string }>; x: number; y: number };
  warning?: string;
}

export function recorderInput(id: string, user: { id: string; role: string }, input: RecorderInput): Promise<InputReply> {
  const s = getSession(id, user);
  return serial(s, async () => {
    const page = s.page;
    const reply: InputReply = { steps: s.steps };
    switch (input.type) {
      case 'move':
        await page.mouse.move(clampX(s, input.x), clampY(s, input.y));
        return reply;
      case 'click': {
        const x = clampX(s, input.x);
        const y = clampY(s, input.y);
        const info = await inspect(page, { x, y });
        if (info?.select) return { ...reply, select: { options: info.select, x, y } };
        if (s.hasTouch && input.button !== 'right') await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y, { button: input.button ?? 'left', clickCount: input.clickCount ?? 1 });
        if (info?.locator && Object.keys(info.locator).length) {
          const after = await inspect(page, { x, y });
          if (info.checkable) record(s, { action: info.role === 'radio' || after?.checked ? 'check' : 'uncheck', locator: info.locator });
          else if (input.button === 'right') record(s, { action: 'right_click', locator: info.locator });
          else if ((input.clickCount ?? 1) >= 2) {
            const last = s.steps[s.steps.length - 1];
            if (last?.action === 'click' && sameLocator(last.locator, info.locator)) s.steps.pop();
            record(s, { action: 'dblclick', locator: info.locator });
          } else if (!info.editable) record(s, { action: 'click', locator: info.locator, ...(input.modifiers?.length ? { modifiers: input.modifiers } : {}) });
          // Clicking into a text field only focuses it: the typing that follows is recorded as `fill`.
        }
        await settle(s);
        break;
      }
      case 'select': {
        const info = await inspect(page, { x: clampX(s, input.x), y: clampY(s, input.y) });
        if (!info?.select) throw new HttpError(400, 'There is no drop-down list at this point');
        await (await locate(page, { locator: info.locator })).selectOption(input.value);
        record(s, { action: 'select', locator: info.locator, value: input.value });
        break;
      }
      case 'scroll': {
        await page.mouse.move(clampX(s, input.x), clampY(s, input.y));
        await page.mouse.wheel(Math.round(input.deltaX), Math.round(input.deltaY));
        const last = s.steps[s.steps.length - 1];
        if (last?.action === 'scroll' && !last.locator && /^-?\d+,-?\d+$/.test(last.value ?? '')) {
          const [x, y] = last.value!.split(',').map(Number);
          last.value = `${x + Math.round(input.deltaX)},${y + Math.round(input.deltaY)}`;
        } else record(s, { action: 'scroll', value: `${Math.round(input.deltaX)},${Math.round(input.deltaY)}` });
        await new Promise((r) => setTimeout(r, 80));
        break;
      }
      case 'type': {
        const text = String(input.text ?? '');
        if (!text) return reply;
        const focused = await inspect(page, { focused: true, exact: true });
        await page.keyboard.type(text);
        if (focused?.editable && Object.keys(focused.locator).length) {
          const now = await inspect(page, { focused: true, exact: true });
          const value = now?.value ?? `${focused.value ?? ''}${text}`;
          const existing = typingStep(s, focused.locator);
          if (existing) existing.value = value;
          else record(s, { action: 'fill', locator: focused.locator, value });
          if (focused.password) reply.warning = 'You typed into a password field: store the password as a secret global variable and use {{ NAME }} in this step.';
        } else {
          const last = s.steps[s.steps.length - 1];
          if (last?.action === 'type' && !last.locator) last.value = `${last.value ?? ''}${text}`;
          else record(s, { action: 'type', value: text });
        }
        break;
      }
      case 'key': {
        const key = String(input.key ?? '').trim();
        if (!key || key.length > 40) throw new HttpError(400, 'Unknown key');
        const focused = await inspect(page, { focused: true, exact: true });
        await page.keyboard.press(key);
        if (focused?.editable && /^(Backspace|Delete)$/.test(key)) {
          const now = await inspect(page, { focused: true, exact: true });
          const existing = typingStep(s, focused.locator);
          if (existing) existing.value = now?.value ?? existing.value;
          else record(s, { action: 'fill', locator: focused.locator, value: now?.value ?? '' });
        } else if (focused && Object.keys(focused.locator).length && (focused.editable || focused.tag === 'select' || focused.tag === 'button')) {
          record(s, { action: 'press', locator: focused.locator, value: key });
        } else record(s, { action: 'press', value: key });
        await settle(s);
        break;
      }
      case 'navigate': {
        let url = String(input.url ?? '').trim();
        if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = new URL(url, page.url()).toString();
        if (!/^https?:/i.test(url)) throw new HttpError(400, 'Only http:// and https:// addresses can be opened');
        await page.goto(url, { waitUntil: 'load', timeout: NAV_TIMEOUT_MS }).catch((err) => {
          throw new HttpError(400, `Could not open ${url}: ${errorMessage(err).split('\n')[0]}`);
        });
        record(s, { action: 'goto', value: url });
        break;
      }
      case 'back':
        await page.goBack({ waitUntil: 'load', timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
        record(s, { action: 'go_back' });
        break;
      case 'forward':
        await page.goForward({ waitUntil: 'load', timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
        record(s, { action: 'go_forward' });
        break;
      case 'reload':
        await page.reload({ waitUntil: 'load', timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
        record(s, { action: 'reload' });
        break;
      default:
        throw new HttpError(400, 'Unknown input');
    }
    pushSteps(s);
    return { ...reply, steps: s.steps };
  });
}

/** The element under a point, for the highlight while picking what to assert. */
export function recorderInspect(id: string, user: { id: string; role: string }, x: number, y: number): Promise<ElementInfo | null> {
  const s = getSession(id, user);
  s.lastActive = Date.now();
  return inspect(s.page, { x: clampX(s, x), y: clampY(s, y), exact: true });
}

export function recorderAssert(id: string, user: { id: string; role: string }, a: RecorderAssertion): Promise<{ steps: BrowserStep[]; step: BrowserStep }> {
  const s = getSession(id, user);
  return serial(s, async () => {
    const page = s.page;
    let step: BrowserStep;
    if (a.kind === 'url') {
      const u = new URL(page.url());
      step = { action: 'assert_url', operator: 'contains', value: `${u.pathname}${u.search}` };
    } else if (a.kind === 'title') {
      step = { action: 'assert_title', operator: 'contains', value: (await page.title()).trim().slice(0, 120) };
    } else if (a.kind === 'page_contains') {
      const value = String(a.value ?? '').trim();
      if (!value) throw new HttpError(400, 'Enter the text the page must contain');
      step = { action: 'assert_page_contains', value: value.slice(0, 500) };
    } else {
      const info = await inspect(page, { x: clampX(s, a.x), y: clampY(s, a.y), exact: a.kind !== 'hover' });
      if (!info || !Object.keys(info.locator).length) throw new HttpError(400, 'There is no element at this point');
      if (a.kind === 'text') {
        const text = (info.editable ? (info.value ?? '') : info.text).slice(0, 120);
        if (!text) throw new HttpError(400, 'This element has no text: assert that it is visible instead');
        step = { action: 'assert_text', locator: info.locator, operator: 'contains', value: text };
      } else if (a.kind === 'visible') step = { action: 'assert_visible', locator: info.locator };
      else if (a.kind === 'hover') {
        await page.mouse.move(clampX(s, a.x), clampY(s, a.y));
        step = { action: 'hover', locator: info.locator };
      } else {
        const variable = String((a as { variable?: string }).variable ?? '')
          .trim()
          .toUpperCase();
        if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(variable)) throw new HttpError(400, 'Variable names use A-Z, 0-9 and _ and start with a letter');
        step = { action: 'extract', locator: info.locator, variable, from: info.editable ? 'value' : 'text' };
        s.vars[variable] = info.editable ? (info.value ?? '') : info.text;
      }
    }
    record(s, step);
    pushSteps(s);
    return { steps: s.steps, step };
  });
}

/** Replaces the recorded steps (the editor deleted, reordered or renamed some). */
export function setRecorderSteps(id: string, user: { id: string; role: string }, steps: unknown): BrowserStep[] {
  const s = getSession(id, user);
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) throw new HttpError(400, `Send at most ${MAX_STEPS} steps`);
  const actions = new Set<string>(BROWSER_ACTIONS);
  for (const st of steps) {
    if (!st || typeof st !== 'object' || !actions.has(String((st as BrowserStep).action))) throw new HttpError(400, 'Each step needs a valid action');
  }
  s.steps = steps as BrowserStep[];
  s.lastActive = Date.now();
  pushSteps(s);
  return s.steps;
}

export async function stopRecorder(id: string, user: { id: string; role: string }): Promise<{ steps: BrowserStep[]; tail: BrowserStep[]; device: DeviceId; viewport: { width: number; height: number } }> {
  const s = getSession(id, user);
  const out = { steps: s.steps, tail: s.tail, device: s.device, viewport: s.viewport };
  await closeSession(s, 'Recording stopped');
  return out;
}

async function closeSession(s: Session, reason: string) {
  if (s.closed) return;
  s.closed = true;
  sessions.delete(s.id);
  emit(s, { type: 'closed', reason });
  s.listeners.clear();
  await s.cdp?.detach().catch(() => undefined);
  await Promise.race([s.browser.close().catch(() => undefined), new Promise((r) => setTimeout(r, 5000))]);
  if (!sessions.size && sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
}

function ensureSweeper() {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) if (now - s.lastActive > RECORDER_IDLE_MS) void closeSession(s, 'Closed after 15 minutes without activity');
  }, 30_000);
  sweeper.unref();
}

export async function closeAllRecorders(): Promise<void> {
  await Promise.all([...sessions.values()].map((s) => closeSession(s, 'The server is shutting down')));
}
