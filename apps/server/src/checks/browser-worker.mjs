// Browser test worker. Runs in its own Node process (plain JS, no loader required) so a hung page or a
// crashed browser can never take down the server. checks/browser.ts drives it over IPC, one call at a
// time:
//
//   launch → open(device) → step × N (or script) → close → open(next device) … → exit
//
// The parent keeps variables, TOTP codes, HTTP steps and subtests; the worker only drives the page and
// collects what happened in it: per-step screenshots, a network waterfall, console messages, Web
// Vitals per navigation, APM spans for first-party requests and the RUM session id.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { chromium } from 'playwright-core';

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const LIMITS = { network: 300, console: 200, spans: 100, shotBytes: 300 * 1024, text: 500, url: 500, legacy: 20 };
const TRACED_TYPES = new Set(['document', 'xhr', 'fetch']);
const POSITIONAL_RE = /:nth-(child|of-type|last-child|last-of-type)\(|\bnth=|:(first|last)-(child|of-type)\b|\[\d+\]/;
const SUFFIX = 'Opsvorn-Synthetics/1.0';

let browser = null;
let baseUserAgent = null;
let run = null;
let closing = false;

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'exit') return shutdown();
  if (msg.type !== 'call') return;
  const fn = METHODS[msg.method];
  try {
    if (!fn) throw new Error(`Unknown method ${msg.method}`);
    const value = await fn(msg.params ?? {});
    process.send?.({ type: 'reply', id: msg.id, ok: true, value });
  } catch (err) {
    process.send?.({ type: 'reply', id: msg.id, ok: false, error: errorText(err) });
  }
});
process.on('disconnect', () => shutdown());

async function shutdown() {
  if (closing) return;
  closing = true;
  await Promise.race([browser?.close(), sleep(3000)]).catch(() => {});
  process.exit(0);
}

const METHODS = {
  async launch({ executablePath, timeoutMs, proxy, args = [] }) {
    browser = await chromium.launch({
      headless: true,
      executablePath: executablePath || undefined,
      proxy,
      args: ['--no-sandbox', '--disable-dev-shm-usage', ...args],
      timeout: Math.max(5000, timeoutMs ?? 30_000),
    });
    return { version: browser.version() };
  },
  open,
  step,
  script,
  close,
};

// ------------------------------------------------------------------ helpers

function sleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

function errorText(err) {
  const text = String(err?.message ?? err ?? 'Error');
  // Playwright errors carry a call log after the first line; keep the useful part.
  return text
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .filter((l) => l.trim() && !/^\s*(=+|Call log:|- )/.test(l))
    .slice(0, 2)
    .join(' ')
    .replace(/^(locator|page|frame|elementHandle)\.\w+: /, '')
    .slice(0, 600);
}

const clip = (s, n = LIMITS.text) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

function toRegex(v) {
  const m = /^\/(.*)\/([dgimsuy]*)$/s.exec(v ?? '');
  try {
    return m ? new RegExp(m[1], m[2]) : new RegExp(v ?? '');
  } catch {
    throw new Error(`Invalid regular expression ${v}`);
  }
}

const isSlashRegex = (v) => typeof v === 'string' && v.length > 2 && v.startsWith('/') && /\/[dgimsuy]*$/.test(v.slice(1));

function textMatches(actual, op, expected) {
  const a = String(actual ?? '');
  const e = String(expected ?? '');
  switch (op) {
    case 'equals':
      return a.trim() === e.trim();
    case 'matches':
      return toRegex(e).test(a);
    case 'not_contains':
      return !a.includes(e);
    case 'starts_with':
      return a.startsWith(e);
    default:
      return a.includes(e);
  }
}

const OP_WORDS = { equals: 'equal', matches: 'match', not_contains: 'not contain', starts_with: 'start with', contains: 'contain' };

function compareCount(actual, op, want) {
  switch (op) {
    case 'gte':
      return actual >= want;
    case 'lte':
      return actual <= want;
    case 'gt':
      return actual > want;
    case 'lt':
      return actual < want;
    default:
      return actual === want;
  }
}

/** "200-299", "200,301-302" */
function statusIn(status, spec) {
  if (!spec) return status > 0 && status < 400;
  return String(spec)
    .split(',')
    .some((part) => {
      const [lo, hi] = part.split('-').map((x) => Number(x.trim()));
      return hi ? status >= lo && status <= hi : status === lo;
    });
}

function urlMatches(url, pattern) {
  if (!pattern) return true;
  if (isSlashRegex(pattern)) return toRegex(pattern).test(url);
  if (pattern.includes('*')) return globRegex(pattern).test(url);
  return url.includes(pattern);
}

function globRegex(glob) {
  const body = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(glob.includes('://') ? `^${body}$` : body);
}

/** Polls `fn` until it returns a truthy value or the time is up; returns the last value. */
async function until(fn, timeoutMs, everyMs = 200) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value || Date.now() >= deadline) return value;
    await sleep(Math.min(everyMs, deadline - Date.now()));
  }
}

async function capture(page) {
  const shot = async (quality) => page.screenshot({ type: 'jpeg', quality, timeout: 5000, scale: 'css' });
  let buf = await shot(55);
  if (buf.length > LIMITS.shotBytes) buf = await shot(30);
  return buf.length > LIMITS.shotBytes ? undefined : buf.toString('base64');
}

async function defaultUserAgent() {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const ua = await page.evaluate(() => navigator.userAgent);
    return ua.replace('HeadlessChrome', 'Chrome');
  } finally {
    await context.close().catch(() => {});
  }
}

// ------------------------------------------------------------------ open a device context

async function open(p) {
  if (!browser) throw new Error('The browser is not running');
  if (run) await close().catch(() => {});
  baseUserAgent ??= await defaultUserAgent();
  const em = p.emulation ?? {};
  const device = p.device ?? null;
  const userAgent = `${device?.userAgent ?? baseUserAgent} ${SUFFIX}`;
  const options = {
    viewport: device?.viewport ?? p.viewport ?? { width: 1280, height: 800 },
    userAgent,
    acceptDownloads: true,
    ignoreHTTPSErrors: !!em.ignoreHttpsErrors,
  };
  if (device) Object.assign(options, { deviceScaleFactor: device.deviceScaleFactor, isMobile: device.isMobile, hasTouch: device.hasTouch });
  if (em.locale) options.locale = em.locale;
  if (em.timezoneId) options.timezoneId = em.timezoneId;
  if (em.colorScheme) options.colorScheme = em.colorScheme;
  if (em.geolocation) Object.assign(options, { geolocation: em.geolocation, permissions: ['geolocation'] });
  if (em.httpCredentials?.username) options.httpCredentials = em.httpCredentials;
  if (em.proxy?.server) options.proxy = em.proxy;
  const context = await browser.newContext(options);
  context.setDefaultTimeout(15_000);
  context.setDefaultNavigationTimeout(30_000);

  const r = {
    context,
    page: null,
    scope: null,
    userAgent,
    t0: p.runStart ?? Date.now(),
    stepIndex: -1,
    stepName: '',
    network: [],
    netByRequest: new Map(),
    console: [],
    consoleErrors: [],
    failedRequests: [],
    navs: new Map(),
    downloads: [],
    dialogs: { accept: true, promptText: undefined },
    firstParty: new Set((em.apmHosts ?? []).map((h) => String(h).toLowerCase())),
    mainHost: null,
    traceId: p.traceId,
    synthetics: p.synthetics ?? {},
    headers: p.headers ?? {},
    blocked: (em.blockedUrls ?? []).filter(Boolean).map((b) => (isSlashRegex(b) ? toRegex(b) : b.includes('*') ? globRegex(b) : { test: (u) => u.includes(b) })),
    spans: [],
    spanByRequest: new Map(),
    stepSpans: 0,
    network_dropped: 0,
    throttle: networkConditions(em),
  };
  run = r;
  if (p.startUrl) noteFirstParty(r, p.startUrl);

  await context.addInitScript(INIT_SCRIPT, { ...r.synthetics });
  const cookies = (p.cookies ?? []).filter((c) => c?.name).map((c) => ({ name: c.name, value: String(c.value ?? ''), domain: c.domain, path: c.path || '/' }));
  // Cookies without a domain belong to the first page: set them before the first navigation.
  r.pendingCookies = cookies.filter((c) => !c.domain).map(({ domain, path, ...c }) => c);
  const scoped = cookies.filter((c) => c.domain);
  if (scoped.length) await context.addCookies(scoped);

  await context.route('**/*', (route) => routeRequest(r, route));
  context.on('request', (req) => onRequest(r, req));
  context.on('requestfinished', (req) => void onRequestDone(r, req, null));
  context.on('requestfailed', (req) => void onRequestDone(r, req, req.failure()?.errorText ?? 'failed'));
  context.on('console', (msg) => onConsole(r, msg));
  context.on('weberror', (err) => pushConsole(r, 'error', `Uncaught ${err.error()?.message ?? err.error()}`, err.page()?.url()));
  context.on('dialog', async (dialog) => {
    const accept = dialog.type() === 'beforeunload' || r.dialogs.accept;
    pushConsole(r, 'info', `Dialog (${dialog.type()}): ${dialog.message()} — ${accept ? 'accepted' : 'dismissed'}`);
    await (accept ? dialog.accept(r.dialogs.promptText) : dialog.dismiss()).catch(() => {});
  });
  context.on('page', (page) => void attachPage(r, page));

  const page = await context.newPage();
  await attachPage(r, page);
  r.page = page;
  r.scope = page;
  return { userAgent };
}

function networkConditions(em) {
  const kbps = (n) => Math.max(1, Math.round((n * 1024) / 8));
  switch (em.network) {
    case 'offline':
      return { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
    case 'fast_3g':
      return { offline: false, latency: 562, downloadThroughput: kbps(1600), uploadThroughput: kbps(750) };
    case 'slow_3g':
      return { offline: false, latency: 2000, downloadThroughput: kbps(500), uploadThroughput: kbps(500) };
    case 'custom':
      if (!em.customNetwork) return null;
      return {
        offline: false,
        latency: Math.max(0, em.customNetwork.latencyMs ?? 0),
        downloadThroughput: kbps(em.customNetwork.downloadKbps ?? 10_000),
        uploadThroughput: kbps(em.customNetwork.uploadKbps ?? 10_000),
      };
    default:
      return null;
  }
}

async function attachPage(r, page) {
  if (page.__opsvornAttached) return;
  page.__opsvornAttached = true;
  page.on('download', (download) => {
    r.downloads.push({ name: download.suggestedFilename(), url: download.url(), step: r.stepIndex, download });
  });
  if (r.throttle) {
    try {
      const cdp = await r.context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', r.throttle);
    } catch {
      // A page that closed straight away.
    }
  }
}

/** The first page's host gets the trace and test headers (plus `emulation.apmHosts`); later hosts do not. */
function noteFirstParty(r, url) {
  if (r.mainHost) return;
  try {
    r.mainHost = new URL(url).host.toLowerCase();
    r.firstParty.add(r.mainHost);
  } catch {
    // Not a URL: the navigation itself reports it.
  }
}

function stepLabel(r) {
  return r.stepIndex >= 0 ? `Step ${r.stepIndex + 1}: ${r.stepName}`.slice(0, 200) : 'Page load';
}

async function routeRequest(r, route) {
  const req = route.request();
  const url = req.url();
  try {
    if (r.blocked.some((b) => b.test(url))) return await route.abort('blockedbyclient');
    let host = '';
    try {
      host = new URL(url).host.toLowerCase();
    } catch {
      // data: and blob: URLs
    }
    if (!host || !r.firstParty.has(host)) return await route.fallback();
    const headers = { ...req.headers(), ...r.headers };
    if (r.synthetics.testId) headers['x-opsvorn-synthetics-test-id'] = r.synthetics.testId;
    if (r.synthetics.resultId) headers['x-opsvorn-synthetics-result-id'] = r.synthetics.resultId;
    if (r.traceId && TRACED_TYPES.has(req.resourceType()) && r.spans.length < LIMITS.spans && !headers.traceparent) {
      const spanId = crypto.randomBytes(8).toString('hex');
      headers.traceparent = `00-${r.traceId}-${spanId}-01`;
      const span = { spanId, startUs: Date.now() * 1000, durationUs: 0, name: stepLabel(r), method: req.method(), url: clip(url, LIMITS.url), open: true };
      r.spans.push(span);
      r.spanByRequest.set(req, span);
      r.stepSpans++;
    }
    await route.fallback({ headers });
  } catch {
    // The page or context closed while the request was in flight.
  }
}

function onRequest(r, req) {
  if (r.network.length >= LIMITS.network) {
    r.network_dropped++;
    return;
  }
  const entry = {
    url: clip(req.url(), LIMITS.url),
    method: req.method(),
    status: 0,
    resourceType: req.resourceType(),
    startMs: Date.now() - r.t0,
    durationMs: 0,
    step: r.stepIndex >= 0 ? r.stepIndex : undefined,
  };
  r.network.push(entry);
  r.netByRequest.set(req, entry);
}

async function onRequestDone(r, req, failure) {
  const entry = r.netByRequest.get(req);
  const span = r.spanByRequest.get(req);
  const t = req.timing();
  const end = Date.now();
  let status = 0;
  let size;
  if (!failure) {
    const res = await req.response().catch(() => null);
    status = res?.status() ?? 0;
    const sizes = await req.sizes().catch(() => null);
    if (sizes) size = Math.max(0, sizes.responseBodySize) + Math.max(0, sizes.responseHeadersSize);
  }
  const startEpoch = t?.startTime > 0 ? t.startTime : null;
  const duration = t && t.responseEnd >= 0 ? t.responseEnd : startEpoch ? end - startEpoch : 0;
  if (entry) {
    if (startEpoch) entry.startMs = Math.round(startEpoch - r.t0);
    entry.durationMs = Math.max(0, Math.round(duration));
    entry.status = status;
    if (size !== undefined) entry.size = size;
    if (failure) entry.failure = failure;
    const timing = phases(t);
    if (timing) entry.timing = timing;
    if (span) entry.traceId = r.traceId;
    if (span) entry.spanId = span.spanId;
  }
  if (span) {
    span.durationUs = Math.max(0, Math.round(duration * 1000));
    if (startEpoch) span.startUs = Math.round(startEpoch * 1000);
    if (status) span.statusCode = status;
    if (failure) span.error = failure;
    else if (status >= 500) span.error = `HTTP ${status}`;
    span.open = false;
  }
  if (r.failedRequests.length < LIMITS.legacy && (failure || status >= 400)) {
    r.failedRequests.push(`${req.method()} ${clip(req.url(), 200)} — ${failure ?? `HTTP ${status}`}`);
  }
}

function phases(t) {
  if (!t) return undefined;
  const d = (a, b) => (a >= 0 && b >= 0 && b >= a ? Math.round((b - a) * 10) / 10 : undefined);
  const out = {
    blocked: t.domainLookupStart > 0 ? Math.round(t.domainLookupStart * 10) / 10 : t.connectStart > 0 ? Math.round(t.connectStart * 10) / 10 : undefined,
    dns: d(t.domainLookupStart, t.domainLookupEnd),
    connect: d(t.connectStart, t.secureConnectionStart >= 0 ? t.secureConnectionStart : t.connectEnd),
    tls: d(t.secureConnectionStart, t.connectEnd),
    wait: d(t.requestStart, t.responseStart),
    receive: d(t.responseStart, t.responseEnd),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return Object.keys(out).length ? out : undefined;
}

const LEVELS = { error: 'error', warning: 'warning', info: 'info', debug: 'debug' };

function onConsole(r, msg) {
  const level = LEVELS[msg.type()] ?? 'log';
  pushConsole(r, level, msg.text(), msg.location()?.url);
}

function pushConsole(r, level, text, url) {
  if (level === 'error' && r.consoleErrors.length < LIMITS.legacy) r.consoleErrors.push(clip(text, 300));
  if (r.console.length >= LIMITS.console) return;
  r.console.push({ level, text: clip(text), atMs: Date.now() - r.t0, ...(r.stepIndex >= 0 ? { step: r.stepIndex } : {}), ...(url ? { url: clip(url, LIMITS.url) } : {}) });
}

// Runs in every page before its own scripts: marks the session synthetic for the RUM SDK and
// measures Web Vitals (LCP, CLS session windows, INP, TBT, FCP).
function INIT_SCRIPT(ids) {
  try {
    Object.defineProperty(window, '__OPSVORN_SYNTHETICS__', { value: Object.freeze(ids), configurable: false, writable: false });
  } catch {
    window.__OPSVORN_SYNTHETICS__ = ids;
  }
  const v = { lcp: 0, cls: 0, inp: 0, tbt: 0, fcp: 0 };
  Object.defineProperty(window, '__opsvornVitals', { value: v, configurable: false });
  const observe = (type, cb, extra) => {
    try {
      new PerformanceObserver((list) => list.getEntries().forEach(cb)).observe({ type, buffered: true, ...extra });
    } catch {
      // Not supported by this page (about:blank, old engines).
    }
  };
  observe('paint', (e) => {
    if (e.name === 'first-contentful-paint') v.fcp = e.startTime;
  });
  observe('largest-contentful-paint', (e) => {
    v.lcp = e.renderTime || e.loadTime || e.startTime;
  });
  let win = 0;
  let first = 0;
  let last = 0;
  observe('layout-shift', (e) => {
    if (e.hadRecentInput) return;
    if (win && e.startTime - last < 1000 && e.startTime - first < 5000) win += e.value;
    else {
      win = e.value;
      first = e.startTime;
    }
    last = e.startTime;
    if (win > v.cls) v.cls = win;
  });
  observe('longtask', (e) => {
    if (v.fcp && e.startTime >= v.fcp) v.tbt += Math.max(0, e.duration - 50);
  });
  observe(
    'event',
    (e) => {
      if (e.interactionId && e.duration > v.inp) v.inp = e.duration;
    },
    { durationThreshold: 16 },
  );
  observe('first-input', (e) => {
    if (e.duration > v.inp) v.inp = e.duration;
  });
}

async function readVitals(r, page) {
  if (!page || page.isClosed()) return;
  const data = await Promise.race([
    page
      .evaluate(() => {
        const nav = performance.getEntriesByType('navigation')[0];
        const v = window.__opsvornVitals || {};
        const ms = (n) => (typeof n === 'number' && n > 0 ? Math.round(n) : undefined);
        return {
          origin: performance.timeOrigin,
          url: location.href,
          ttfb: ms(nav && nav.responseStart),
          fcp: ms(v.fcp),
          lcp: ms(v.lcp),
          cls: typeof v.cls === 'number' ? Math.round(v.cls * 1000) / 1000 : undefined,
          inp: ms(v.inp),
          tbt: typeof v.tbt === 'number' ? Math.round(v.tbt) : undefined,
          domContentLoaded: ms(nav && nav.domContentLoadedEventEnd),
          load: ms(nav && nav.loadEventEnd),
        };
      })
      .catch(() => null),
    sleep(2000).then(() => null),
  ]);
  if (!data || !/^https?:/.test(data.url)) return;
  const prev = r.navs.get(data.origin);
  const { origin, ...vitals } = data;
  for (const k of Object.keys(vitals)) if (vitals[k] === undefined) delete vitals[k];
  vitals.url = clip(vitals.url, LIMITS.url);
  r.navs.set(origin, { ...vitals, step: prev?.step ?? (r.stepIndex >= 0 ? r.stepIndex : undefined) });
}

// ------------------------------------------------------------------ locators

function candidates(scope, spec) {
  const l = spec?.locator ?? {};
  const exact = l.exact === true;
  const out = [];
  if (l.role) out.push({ strategy: 'role', value: l.name ? `${l.role} "${l.name}"` : l.role, loc: scope.getByRole(l.role, l.name ? { name: l.name, exact } : {}) });
  if (l.label) out.push({ strategy: 'label', value: l.label, loc: scope.getByLabel(l.label, { exact }) });
  if (l.placeholder) out.push({ strategy: 'placeholder', value: l.placeholder, loc: scope.getByPlaceholder(l.placeholder, { exact }) });
  if (l.text) out.push({ strategy: 'text', value: l.text, loc: scope.getByText(l.text, { exact }) });
  if (l.testId) out.push({ strategy: 'testId', value: l.testId, loc: scope.getByTestId(l.testId) });
  const css = l.css || spec?.selector;
  if (css) out.push({ strategy: 'css', value: css, loc: scope.locator(css) });
  if (l.xpath) out.push({ strategy: 'xpath', value: l.xpath, loc: scope.locator(`xpath=${l.xpath}`) });
  return out;
}

const hasTarget = (spec) => Boolean(spec?.selector || (spec?.locator && Object.values(spec.locator).some((v) => typeof v === 'string' && v)));

// Roles already read `button "Sign in"`; other values are quoted.
const describeCandidates = (list) => list.map((c) => `${c.strategy} ${c.strategy === 'role' ? c.value : JSON.stringify(c.value)}`).join(', ');

/**
 * Finds the element of a step: each strategy is tried in order until one matches, polling every
 * 200ms. Records which strategy matched and why the match may be fragile.
 */
async function resolve(scope, spec, timeoutMs, { visible = false } = {}) {
  const list = candidates(scope, spec);
  if (!list.length) throw new Error('This step needs an element: add a locator or a CSS selector');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      let count = 0;
      try {
        count = await c.loc.count();
      } catch (err) {
        const text = errorText(err);
        if (/selector|Unexpected token|not a valid|parse/i.test(text)) throw new Error(`Invalid ${c.strategy} locator ${JSON.stringify(c.value)}: ${text}`);
      }
      if (count > 0) {
        let el = c.loc.first();
        if (visible && count > 1) {
          for (let k = 0; k < Math.min(count, 20); k++) {
            if (await c.loc.nth(k).isVisible().catch(() => false)) {
              el = c.loc.nth(k);
              break;
            }
          }
        }
        const reasons = [];
        if (i > 0) reasons.push(`${describeCandidates(list.slice(0, i))} matched nothing; fell back to ${c.strategy}`);
        if (count > 1) reasons.push(`${count} elements matched; used the first`);
        if ((c.strategy === 'css' || c.strategy === 'xpath') && POSITIONAL_RE.test(c.value)) reasons.push('relies on a positional selector');
        const match = { strategy: c.strategy, value: clip(c.value, 300), fragile: reasons.length > 0, tried: list.slice(0, i + 1).map((x) => x.strategy) };
        if (reasons.length) match.reason = reasons.join('; ');
        return { el, match };
      }
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(200, deadline - Date.now()));
  }
  throw new Error(`No element matched ${describeCandidates(list)} within ${timeoutMs}ms`);
}

// ------------------------------------------------------------------ steps

async function evalCode(r, code) {
  const src = String(code ?? '').trim();
  if (!src) throw new Error('Enter the JavaScript to run');
  const body = /\breturn\b/.test(src) || /[;\n]/.test(src.replace(/;\s*$/, '')) ? src : `return (${src.replace(/;\s*$/, '')});`;
  const expr = `(async () => {\n${body}\n})()`;
  if (r.scope === r.page) return r.page.evaluate(expr);
  const handle = await r.scope.locator(':root').elementHandle({ timeout: 5000 });
  const frame = await handle.ownerFrame();
  return frame.evaluate(expr);
}

function serialize(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

async function perform(r, s, timeoutMs) {
  const page = r.page;
  const scope = r.scope;
  const target = () => resolve(scope, s, timeoutMs);
  const left = (startedAt) => Math.max(500, timeoutMs - (Date.now() - startedAt));
  const t = Date.now();
  switch (s.action) {
    case 'goto': {
      let url = (s.value || s.selector || '').trim();
      if (!url) throw new Error('Enter the URL to open');
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) {
        if (!/^https?:/.test(page.url())) throw new Error(`${url} is a relative URL: the first navigation needs a full URL`);
        url = new URL(url, page.url()).toString();
      }
      noteFirstParty(r, url);
      if (r.pendingCookies?.length) {
        await r.context.addCookies(r.pendingCookies.map((c) => ({ ...c, url })));
        r.pendingCookies = [];
      }
      const res = await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
      if (res && res.status() >= 400) throw new Error(`Navigation returned HTTP ${res.status()}`);
      return {};
    }
    case 'go_back':
      await page.goBack({ waitUntil: 'load', timeout: timeoutMs });
      return {};
    case 'go_forward':
      await page.goForward({ waitUntil: 'load', timeout: timeoutMs });
      return {};
    case 'reload':
      await page.reload({ waitUntil: 'load', timeout: timeoutMs });
      return {};
    case 'click':
    case 'dblclick':
    case 'right_click':
    case 'hover':
    case 'check':
    case 'uncheck': {
      const { el, match } = await target();
      const opts = { timeout: left(t), ...(s.modifiers?.length ? { modifiers: s.modifiers } : {}) };
      if (s.action === 'click') await el.click(opts);
      else if (s.action === 'dblclick') await el.dblclick(opts);
      else if (s.action === 'right_click') await el.click({ ...opts, button: 'right' });
      else if (s.action === 'hover') await el.hover(opts);
      else if (s.action === 'check') await el.check({ timeout: left(t) });
      else await el.uncheck({ timeout: left(t) });
      return { locator: match };
    }
    case 'fill': {
      const { el, match } = await target();
      await el.fill(s.value ?? '', { timeout: left(t) });
      return { locator: match };
    }
    case 'type': {
      if (!hasTarget(s)) {
        await page.keyboard.type(s.value ?? '', { delay: s.delayMs ?? 50 });
        return {};
      }
      const { el, match } = await target();
      await el.pressSequentially(s.value ?? '', { delay: s.delayMs ?? 50, timeout: left(t) });
      return { locator: match };
    }
    case 'press': {
      const key = (s.value ?? '').trim();
      if (!key) throw new Error('Enter the key to press, e.g. Enter or Control+A');
      if (!hasTarget(s)) {
        await page.keyboard.press(key);
        return {};
      }
      const { el, match } = await target();
      await el.press(key, { timeout: left(t) });
      return { locator: match };
    }
    case 'select': {
      const { el, match } = await target();
      await el.selectOption(s.value ?? '', { timeout: left(t) });
      return { locator: match };
    }
    case 'scroll': {
      if (hasTarget(s)) {
        const { el, match } = await target();
        await el.scrollIntoViewIfNeeded({ timeout: left(t) });
        return { locator: match };
      }
      const v = (s.value ?? 'down').trim().toLowerCase();
      if (v === 'top') await page.evaluate(() => window.scrollTo(0, 0));
      else if (v === 'bottom') await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      else {
        const [x, y] = v.includes(',') ? v.split(',').map((n) => Number(n.trim()) || 0) : [0, v === 'up' ? -600 : v === 'down' ? 600 : Number(v) || 0];
        await page.evaluate(([dx, dy]) => window.scrollBy(dx, dy), [x, y]);
      }
      await sleep(150);
      return {};
    }
    case 'upload': {
      const { el, match } = await target();
      const files = (s.files ?? []).map((f) => ({ name: f.name, mimeType: f.mimeType || 'application/octet-stream', buffer: Buffer.from(f.content ?? '', 'base64') }));
      if (!files.length) throw new Error('Add at least one file to upload');
      await el.setInputFiles(files, { timeout: left(t) });
      return { locator: match };
    }
    case 'drag': {
      const src = await target();
      const dst = await resolve(scope, { locator: s.target, selector: s.target?.selector }, left(t));
      await src.el.dragTo(dst.el, { timeout: left(t) });
      return { locator: src.match };
    }
    case 'wait': {
      const ms = Math.min(Math.max(Number(s.value) || 1000, 0), 60_000, timeoutMs);
      await sleep(ms);
      return {};
    }
    case 'wait_for': {
      const { el, match } = await resolve(scope, s, timeoutMs, { visible: true });
      await el.waitFor({ state: 'visible', timeout: left(t) });
      return { locator: match };
    }
    case 'wait_for_url': {
      const op = s.operator ?? (isSlashRegex(s.value) ? 'matches' : 'contains');
      await page.waitForURL((u) => textMatches(u.toString(), op, s.value ?? ''), { timeout: timeoutMs, waitUntil: 'commit' });
      return {};
    }
    case 'wait_for_network_idle':
      await page.waitForLoadState('networkidle', { timeout: timeoutMs });
      return {};
    case 'switch_tab': {
      const v = (s.value ?? '').trim();
      const found = await until(async () => {
        const pages = r.context.pages().filter((p) => !p.isClosed());
        // No value: the most recently opened other tab. A number: that tab (1 is the first).
        if (!v) return pages.filter((p) => p !== page).pop() ?? null;
        if (/^\d+$/.test(v)) return pages[Number(v) - 1] ?? null;
        for (const p of pages) {
          if (p.url().includes(v)) return p;
          if ((await p.title().catch(() => '')).includes(v)) return p;
        }
        return null;
      }, timeoutMs);
      if (!found) throw new Error(v ? `No tab matches "${v}"` : 'No other tab is open');
      r.page = found;
      r.scope = found;
      await found.bringToFront().catch(() => {});
      await found.waitForLoadState('load', { timeout: left(t) }).catch(() => {});
      return {};
    }
    case 'switch_frame': {
      const v = (s.value ?? '').trim().toLowerCase();
      if (!hasTarget(s) || v === 'main' || v === 'top') {
        r.scope = page;
        return {};
      }
      const { el, match } = await target();
      r.scope = el.contentFrame();
      await r.scope.locator(':root').waitFor({ state: 'attached', timeout: left(t) });
      return { locator: match };
    }
    case 'dialog':
      r.dialogs = { accept: s.accept !== false, promptText: s.value || undefined };
      return {};
    case 'run_js': {
      const value = await evalCode(r, s.value);
      return value === undefined ? {} : { output: clip(serialize(value), 500) };
    }
    case 'assert_js': {
      const value = await until(async () => evalCode(r, s.value).catch((err) => ({ __error: errorText(err) })), Math.min(timeoutMs, 5000));
      if (value && typeof value === 'object' && '__error' in value) throw new Error(value.__error);
      if (!value) throw new Error(`The script returned ${serialize(value)}`);
      return {};
    }
    case 'extract': {
      if (!s.variable) throw new Error('Name the variable to set');
      const from = s.from ?? (hasTarget(s) ? 'text' : 'url');
      let value = '';
      let locator;
      if (from === 'url') value = page.url();
      else if (from === 'js') value = serialize(await evalCode(r, s.value));
      else {
        const { el, match } = await target();
        locator = match;
        if (from === 'value') value = await el.inputValue({ timeout: left(t) });
        else if (from === 'attribute') {
          if (!s.attribute) throw new Error('Choose the attribute to read');
          value = (await el.getAttribute(s.attribute, { timeout: left(t) })) ?? '';
        } else value = (await el.innerText({ timeout: left(t) })).trim();
      }
      if (from !== 'js' && s.value) {
        const m = toRegex(s.value).exec(value);
        if (!m) throw new Error(`"${clip(value, 120)}" does not match ${s.value}`);
        value = m[1] ?? m[0];
      }
      return { extracted: { [s.variable]: clip(value, 10_000) }, ...(locator ? { locator } : {}) };
    }
    case 'screenshot':
      return { forceShot: true };
    case 'assert_text': {
      const op = s.operator ?? 'contains';
      let el = scope.locator('body');
      let locator;
      if (hasTarget(s)) ({ el, match: locator } = await target());
      let actual = '';
      const ok = await until(async () => {
        actual = await el.innerText({ timeout: 2000 }).catch(() => '');
        return textMatches(actual, op, s.value);
      }, left(t));
      if (!ok) throw new Error(`Text ${hasTarget(s) ? `of ${locator?.value ?? 'the element'} ` : 'of the page '}is "${clip(actual.trim(), 160)}"; expected it to ${OP_WORDS[op] ?? op} "${s.value ?? ''}"`);
      return locator ? { locator } : {};
    }
    case 'assert_visible': {
      const { el, match } = await resolve(scope, s, timeoutMs, { visible: true });
      await el.waitFor({ state: 'visible', timeout: left(t) }).catch(() => {
        throw new Error(`${match.value} is on the page but not visible`);
      });
      return { locator: match };
    }
    case 'assert_present': {
      const { match } = await target();
      return { locator: match };
    }
    case 'assert_absent':
    case 'assert_hidden': {
      const list = candidates(scope, s);
      if (!list.length) throw new Error('This step needs an element: add a locator or a CSS selector');
      const hidden = s.action === 'assert_hidden';
      const ok = await until(async () => {
        for (const c of list) {
          const n = await c.loc.count().catch(() => 0);
          if (!n) continue;
          if (!hidden) return false;
          for (let k = 0; k < Math.min(n, 20); k++) if (await c.loc.nth(k).isVisible().catch(() => false)) return false;
        }
        return true;
      }, timeoutMs);
      if (!ok) throw new Error(`${describeCandidates(list)} ${hidden ? 'is still visible' : 'is still on the page'}`);
      return {};
    }
    case 'assert_attribute': {
      if (!s.attribute) throw new Error('Choose the attribute to check');
      const { el, match } = await target();
      const op = s.operator ?? 'equals';
      let actual = null;
      const ok = await until(async () => {
        actual = await el.getAttribute(s.attribute, { timeout: 2000 }).catch(() => null);
        return actual !== null && textMatches(actual, op, s.value);
      }, left(t));
      if (!ok) throw new Error(actual === null ? `${match.value} has no ${s.attribute} attribute` : `${s.attribute} is "${clip(actual, 160)}"; expected it to ${OP_WORDS[op] ?? op} "${s.value ?? ''}"`);
      return { locator: match };
    }
    case 'assert_url': {
      const op = s.operator ?? (isSlashRegex(s.value) ? 'matches' : 'contains');
      const ok = await until(async () => textMatches(page.url(), op, s.value), Math.min(timeoutMs, 5000));
      if (!ok) throw new Error(`URL ${page.url()} does not ${OP_WORDS[op] ?? op} ${s.value ?? ''}`);
      return {};
    }
    case 'assert_title': {
      const op = s.operator ?? 'contains';
      let title = '';
      const ok = await until(async () => textMatches((title = await page.title().catch(() => '')), op, s.value), Math.min(timeoutMs, 5000));
      if (!ok) throw new Error(`Title is "${clip(title, 160)}"; expected it to ${OP_WORDS[op] ?? op} "${s.value ?? ''}"`);
      return {};
    }
    case 'assert_page_contains':
    case 'assert_page_not_contains': {
      const want = s.action === 'assert_page_contains';
      const ok = await until(async () => {
        const text = await scope.locator('body').innerText({ timeout: 2000 }).catch(() => '');
        return text.includes(s.value ?? '') === want;
      }, timeoutMs);
      if (!ok) throw new Error(want ? `The page does not contain "${s.value ?? ''}"` : `The page contains "${s.value ?? ''}"`);
      return {};
    }
    case 'assert_count': {
      const list = candidates(scope, s);
      if (!list.length) throw new Error('This step needs an element: add a locator or a CSS selector');
      const want = Number(s.value);
      if (!Number.isFinite(want)) throw new Error('Enter the expected number of elements');
      const op = s.operator ?? 'eq';
      let count = 0;
      const ok = await until(async () => {
        count = 0;
        for (const c of list) {
          count = await c.loc.count().catch(() => 0);
          if (count) break;
        }
        return compareCount(count, op, want);
      }, timeoutMs);
      if (!ok) throw new Error(`Found ${count} element(s); expected ${{ eq: '', gte: 'at least ', lte: 'at most ', gt: 'more than ', lt: 'fewer than ' }[op] ?? ''}${want}`);
      return {};
    }
    case 'assert_download': {
      const op = s.operator ?? 'contains';
      const found = await until(async () => r.downloads.find((d) => !s.value || textMatches(d.name, op, s.value)), timeoutMs);
      if (!found) throw new Error(s.value ? `No download matching "${s.value}"` : 'Nothing was downloaded');
      const failure = await Promise.race([found.download.failure(), sleep(left(t)).then(() => 'did not finish in time')]);
      if (failure) throw new Error(`Download of ${found.name} failed: ${failure}`);
      const path = await found.download.path().catch(() => null);
      const size = path ? (await fs.stat(path).catch(() => null))?.size : undefined;
      if (size === 0) throw new Error(`${found.name} is empty`);
      return { output: `${found.name}${size ? ` (${size} bytes)` : ''}` };
    }
    case 'assert_no_console_errors': {
      const errors = r.console.filter((c) => c.level === 'error');
      if (errors.length) throw new Error(`${errors.length} console error(s): ${clip(errors[0].text, 200)}`);
      return {};
    }
    case 'assert_request': {
      const method = s.method?.toUpperCase();
      let seen = null;
      const ok = await until(async () => {
        for (const e of r.network) {
          if (!urlMatches(e.url, s.value) || (method && e.method !== method)) continue;
          if (!e.status && !e.failure) continue;
          seen = e;
          if (statusIn(e.status, s.status)) return true;
        }
        return false;
      }, timeoutMs);
      if (!ok) {
        if (seen) throw new Error(`${seen.method} ${seen.url} returned ${seen.failure ?? `HTTP ${seen.status}`}; expected ${s.status ?? '< 400'}`);
        throw new Error(`No ${method ?? ''} request matching ${s.value ?? 'any URL'} was made`.replace(/\s+/g, ' '));
      }
      return {};
    }
    case 'assert_visual': {
      let png;
      let locator;
      if (hasTarget(s)) {
        const { el, match } = await target();
        locator = match;
        png = await el.screenshot({ type: 'png', timeout: left(t), animations: 'disabled', caret: 'hide', scale: 'css' });
      } else png = await page.screenshot({ type: 'png', timeout: left(t), animations: 'disabled', caret: 'hide', scale: 'css' });
      return { visualPng: png.toString('base64'), ...(locator ? { locator } : {}) };
    }
    default:
      throw new Error(`Unknown action ${s.action}`);
  }
}

/** shots: 'all' (after every step), 'failure' (failed and screenshot steps) or 'none'. */
async function step({ index, name, step: s, timeoutMs, shots }) {
  const r = run;
  if (!r) throw new Error('No browser page is open');
  r.stepIndex = index;
  r.stepName = name;
  r.stepSpans = 0;
  const started = Date.now();
  const result = { name, kind: s.action, status: 'passed', durationMs: 0 };
  let extra = {};
  try {
    extra = (await perform(r, s, Math.max(1000, timeoutMs))) ?? {};
  } catch (err) {
    result.status = 'failed';
    result.error = errorText(err);
  }
  result.durationMs = Date.now() - started;
  if (extra.locator) result.locator = extra.locator;
  if (extra.output) result.output = extra.output;
  const page = r.page;
  result.url = clip(page.url(), LIMITS.url);
  if (r.stepSpans && r.traceId) result.traceIds = [r.traceId];
  await readVitals(r, page);
  let shot;
  const wanted = shots === 'all' || (shots !== 'none' && (extra.forceShot || result.status === 'failed'));
  if (wanted && !page.isClosed()) shot = await capture(page).catch(() => undefined);
  return { result, screenshot: shot, extracted: extra.extracted, visualPng: extra.visualPng };
}

async function script({ code, vars, shots, timeoutMs, timeoutMessage }) {
  const r = run;
  if (!r) throw new Error('No browser page is open');
  const steps = [];
  const images = [];
  const stepFn = async (name, fn) => {
    const started = Date.now();
    r.stepIndex = steps.length;
    r.stepName = String(name);
    try {
      await fn();
      steps.push({ name: String(name), kind: 'script', status: 'passed', durationMs: Date.now() - started, url: clip(r.page.url(), LIMITS.url) });
    } catch (err) {
      steps.push({ name: String(name), kind: 'script', status: 'failed', durationMs: Date.now() - started, error: errorText(err), url: clip(r.page.url(), LIMITS.url) });
      throw Object.assign(new Error(errorText(err)), { stepName: String(name), reported: true });
    } finally {
      await readVitals(r, r.page);
      const failed = steps[steps.length - 1]?.status === 'failed';
      if (shots === 'all' || (shots !== 'none' && failed)) images[steps.length - 1] = await capture(r.page).catch(() => undefined);
    }
  };
  const assert = (condition, message = 'Assertion failed') => {
    if (!condition) throw new Error(message);
  };
  let error;
  let timer;
  try {
    const fn = new AsyncFunction('page', 'context', 'step', 'assert', 'vars', code);
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutMessage || `Timeout after ${timeoutMs}ms`)), Math.max(1000, timeoutMs));
    });
    await Promise.race([fn(r.page, r.context, stepFn, assert, { ...(vars ?? {}) }), timeout]);
  } catch (err) {
    error = { message: errorText(err), stepName: err?.stepName, reported: err?.reported === true };
  } finally {
    clearTimeout(timer);
  }
  const finalShot = error && !error.reported && shots !== 'none' && !r.page.isClosed() ? await capture(r.page).catch(() => undefined) : undefined;
  await readVitals(r, r.page);
  return { steps, screenshots: images, error, finalShot };
}

async function close() {
  const r = run;
  if (!r) return null;
  run = null;
  const pages = r.context.pages().filter((p) => !p.isClosed());
  for (const p of pages) await readVitals(r, p);
  let rumSessionId = null;
  for (const p of [r.page, ...pages]) {
    if (!p || p.isClosed()) continue;
    // Flush the RUM SDK so the session reaches Opsvorn before the page goes away.
    const id = await Promise.race([
      p.evaluate(() => (window.OpsvornRum && window.OpsvornRum.getSessionId ? (window.OpsvornRum.flush && window.OpsvornRum.flush(), window.OpsvornRum.getSessionId() || null) : null)).catch(() => null),
      sleep(2000).then(() => null),
    ]);
    if (id) {
      rumSessionId = id;
      await sleep(400);
      break;
    }
  }
  const url = r.page && !r.page.isClosed() ? r.page.url() : undefined;
  await Promise.race([r.context.close(), sleep(5000)]).catch(() => {});
  const now = Date.now() * 1000;
  const spans = r.spans.map(({ open, ...s }) => (open ? { ...s, durationUs: Math.max(0, now - s.startUs), error: s.error ?? 'No response before the run ended' } : s));
  return {
    network: r.network.sort((a, b) => a.startMs - b.startMs),
    networkDropped: r.network_dropped,
    console: r.console,
    consoleErrors: r.consoleErrors,
    failedRequests: r.failedRequests,
    pages: [...r.navs.values()],
    rumSessionId,
    spans,
    url: url ? clip(url, LIMITS.url) : undefined,
    userAgent: r.userAgent,
  };
}
