// The public RUM endpoints end to end: SDK delivery, CORS, client tokens, body encodings, validation,
// rate limiting, sampling and clock skew, and the shipped SDK running in a fake browser whose
// batches go through the intake into the session store.
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RumApp, RumIssue, RumSessionDetail, RumSessionList } from '../src/shared/rum';
import { rumSdk } from '../src/telemetry/rum/sdk';
import { batch, bootRum, type Json, newSessionId, page, type RumHarness, stack, UA } from './rum-helpers';

let h: RumHarness;
let open: RumApp;
let shop: RumApp;

/** Request headers of a page on the shop's main origin. */
const SHOP = { origin: 'https://shop.test', 'user-agent': UA.chromeMac };

beforeAll(async () => {
  h = await bootRum({ rumRateLimit: 20 });
  open = await h.createApp({ name: 'Open app', service: 'open-web' });
  shop = await h.createApp({
    name: 'Shop',
    service: 'shop-web',
    env: 'staging',
    allowedOrigins: ['https://shop.test', 'https://*.shop.test'],
    traceOrigins: ['https://api.shop.test'],
  });
});

afterAll(async () => {
  await h?.close();
});

const get = (url: string, headers: Record<string, string> = {}) => h.opsvorn.app.inject({ method: 'GET', url, headers });
const sessionDetail = (id: string) => h.api<RumSessionDetail>('GET', `/rum/sessions/${id}`);
const oneView = (url = 'https://shop.test/') => batch([page(newSessionId(), url).view(Date.now() - 1000)]);
const countBy = (values: string[]) => values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});

describe('SDK delivery', () => {
  it('serves the minified classic script with cache validators and cross-origin headers', async () => {
    const sdk = rumSdk();
    const res = await get('/rum/v1/sdk.js');
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'public, max-age=3600, stale-while-revalidate=86400',
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
      'timing-allow-origin': '*',
      etag: sdk.etag,
    });
    expect(res.body).toBe(sdk.js);
    expect(Buffer.byteLength(res.body)).toBe(sdk.bytes);
    expect(sdk.bytes).toBeLessThan(13 * 1024);

    for (const tag of [sdk.etag, `W/${sdk.etag}`, `"stale", ${sdk.etag}`, '*']) {
      const cached = await get('/rum/v1/sdk.js', { 'if-none-match': tag });
      expect(cached.statusCode, tag).toBe(304);
      expect(cached.body).toBe('');
      expect(cached.headers.etag).toBe(sdk.etag);
    }
    expect((await get('/rum/v1/sdk.js', { 'if-none-match': '"stale"' })).statusCode).toBe(200);
  });

  it('serves an ES module build that finds the intake from import.meta.url', async () => {
    const sdk = rumSdk();
    const res = await get('/rum/v1/sdk.mjs');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/javascript; charset=utf-8');
    const etag = String(res.headers.etag);
    expect(etag).not.toBe(sdk.etag);
    expect(res.body.startsWith('globalThis.__OPSVORN_RUM_SRC__=import.meta.url;\n')).toBe(true);
    expect(res.body.endsWith('export default globalThis.OpsvornRum;\n')).toBe(true);
    expect(res.body).toContain(sdk.js);
    expect((await get('/rum/v1/sdk.mjs', { 'if-none-match': etag })).statusCode).toBe(304);
    expect((await get('/rum/v1/sdk.mjs', { 'if-none-match': sdk.etag })).statusCode).toBe(200);
  });
});

describe('CORS', () => {
  const preflight = (token: string, origin: string) =>
    h.opsvorn.app.inject({
      method: 'OPTIONS',
      url: `/rum/v1/events?token=${token}`,
      headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-opsvorn-rum-token' },
    });

  it('answers preflights from allowed origins', async () => {
    for (const origin of ['https://shop.test', 'https://checkout.shop.test', 'https://eu.checkout.shop.test', 'https://SHOP.test']) {
      const res = await preflight(shop.clientToken, origin);
      expect(res.statusCode, origin).toBe(204);
      expect(res.headers).toMatchObject({
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type, content-encoding, x-opsvorn-rum-token',
        'access-control-max-age': '86400',
      });
      expect(String(res.headers.vary)).toContain('Origin');
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  it('withholds CORS headers from other origins, lookalikes included', async () => {
    for (const origin of ['https://evil.test', 'https://evilshop.test', 'https://shop.test.evil.io', 'http://shop.test', 'http://checkout.shop.test']) {
      const res = await preflight(shop.clientToken, origin);
      expect(res.statusCode, origin).toBe(204);
      expect(res.headers['access-control-allow-origin'], origin).toBeUndefined();
      expect(res.headers['access-control-allow-methods']).toBeUndefined();
    }
  });

  it('lets browsers read the error for an unknown token', async () => {
    const res = await preflight('vrc_unknownunknownunknown', 'https://anywhere.test');
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://anywhere.test');
  });
});

describe('client tokens and origins', () => {
  it('requires a valid client token', async () => {
    let res = await h.intake(null, oneView(), { headers: SHOP });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('Missing client token: pass ?token= or the X-Opsvorn-RUM-Token header');
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.test');

    for (const token of ['vrc_doesnotexistdoesnotexist', 'not-a-token', `${shop.clientToken}x`]) {
      res = await h.intake(token, oneView(), { headers: SHOP });
      expect(res.statusCode, token).toBe(401);
      expect(res.json().error).toBe('Invalid or revoked client token');
    }
  });

  it('rejects origins the application does not allow', async () => {
    for (const origin of ['https://evil.test', 'https://evilshop.test', 'https://shop.test.evil.io', 'http://shop.test']) {
      const res = await h.intake(shop.clientToken, oneView(), { headers: { ...SHOP, origin } });
      expect(res.statusCode, origin).toBe(403);
      expect(res.json().error).toBe(`Origin ${origin} is not allowed for this application`);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    const res = await h.intake(shop.clientToken, oneView(), { headers: { 'user-agent': UA.chromeMac } });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('Origin (none) is not allowed for this application');
  });

  it('accepts any origin when the application lists none', async () => {
    const cases: Array<Record<string, string>> = [{ origin: 'https://anything.example' }, {}];
    for (const headers of cases) {
      const res = await h.intake(open.clientToken, oneView('https://anything.example/'), { headers });
      expect(res.statusCode).toBe(202);
      expect(res.headers['access-control-allow-origin']).toBe(headers.origin ?? '*');
    }
  });
});

describe('batches', () => {
  it('accepts the SDK format, JSON, gzip and bare arrays', async () => {
    const now = Date.now();
    const p = page(newSessionId(), 'https://shop.test/cart');

    // text/plain with the token in the query string: the SDK's CORS-simple request
    let res = await h.intake(shop.clientToken, batch([p.view(now - 5000, { loading_time: 900, time_spent: 4500 })], { sent_at: now }), { headers: SHOP });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.test');
    expect(String(res.headers.vary)).toContain('Origin');

    // JSON with the token header, from a subdomain
    res = await h.intake(shop.clientToken, batch([p.action(now - 4000, { name: 'Checkout' })]), {
      viaHeader: true,
      contentType: 'application/json',
      headers: { ...SHOP, origin: 'https://checkout.shop.test' },
    });
    expect(res.statusCode).toBe(202);
    expect(res.headers['access-control-allow-origin']).toBe('https://checkout.shop.test');

    // gzip, declared and sniffed
    const gz = (events: Json[]) => gzipSync(JSON.stringify(batch(events)));
    res = await h.intake(shop.clientToken, gz([p.error(now - 3000, { message: 'Boom', type: 'Error' })]), { headers: { ...SHOP, 'content-encoding': 'gzip' } });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });
    res = await h.intake(shop.clientToken, gz([p.resource(now - 2000, { url: 'https://api.shop.test/cart', duration: 120, status: 200 })]), { headers: SHOP });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });

    // a bare array of events
    res = await h.intake(shop.clientToken, [p.longTask(now - 1000, 80)], { headers: SHOP });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });

    const { session, events } = await sessionDetail(p.sessionId);
    expect(session).toMatchObject({
      appId: shop.id,
      appName: 'Shop',
      service: 'shop-web',
      env: 'staging',
      browser: 'Chrome',
      os: 'macOS',
      device: 'desktop',
      synthetic: false,
      viewCount: 1,
      actionCount: 1,
      errorCount: 1,
      resourceCount: 1,
      longTaskCount: 1,
      firstUrl: 'https://shop.test/cart',
    });
    expect(events.map((e) => e.type)).toEqual(['view', 'action', 'error', 'resource', 'long_task']);
    expect(events[0]).toMatchObject({ route: '/cart', durationMs: 4500, vitals: { loading: 900 } });
  });

  it('keeps the valid events of a batch and reports the invalid ones', async () => {
    const p = page(newSessionId(), 'https://shop.test/');
    const events: unknown[] = [p.view(Date.now() - 1000), { type: 'view', ts: 1 }, { type: 'nope' }, 'junk'];
    const res = await h.intake(shop.clientToken, { sdk: 'opsvorn-rum-js/test', events }, { headers: SHOP });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toMatchObject({ accepted: 1, rejected: 3, dropped: 0 });
    expect(body.errors).toHaveLength(3);
    expect(body.errors[0]).toMatch(/^events\[1\]\.session_id: /);
    expect(body.errors[1]).toMatch(/^events\[2\]/);
    expect(body.errors[2]).toMatch(/^events\[3\]/);
  });

  it('rejects malformed batches', async () => {
    const cases: Array<[unknown, RegExp]> = [
      ['', /^Request body is empty$/],
      ['{"events": [', /^Invalid JSON: /],
      ['"hello"', /^Invalid batch: /],
      [{ events: 'nope' }, /^Invalid batch: events: /],
      [{ events: Array.from({ length: 501 }, () => ({})) }, /^Invalid batch: events: at most 500 events per batch$/],
    ];
    for (const [payload, message] of cases) {
      const res = await h.intake(shop.clientToken, payload, { headers: SHOP });
      expect(res.statusCode, String(payload)).toBe(400);
      expect(res.json().error).toMatch(message);
      expect(res.headers['access-control-allow-origin']).toBe('https://shop.test');
    }
  });

  it('limits body sizes, before and after decompression', async () => {
    let res = await h.intake(shop.clientToken, 'x'.repeat(1024 * 1024 + 1), { headers: SHOP });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('Request body exceeds 1024 KB');
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.test');

    res = await h.intake(shop.clientToken, gzipSync(Buffer.alloc(9 * 1024 * 1024, 0x20)), { headers: { ...SHOP, 'content-encoding': 'gzip' } });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('Decompressed body exceeds 8 MB');
  });

  it('rate limits each application separately', async () => {
    const throttled = await h.createApp({ name: 'Throttled', service: 'throttled-web' });
    const junk = { events: Array.from({ length: 150 }, () => ({})) };
    const first = await h.intake(throttled.clientToken, junk);
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ accepted: 0, rejected: 150, dropped: 0 });

    const second = await h.intake(throttled.clientToken, junk);
    expect(second.statusCode).toBe(429);
    expect(second.json().error).toBe('Rate limit exceeded: at most 20 events per second per application');
    const wait = Number(second.headers['retry-after']);
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(5);

    expect((await h.intake(open.clientToken, oneView())).statusCode).toBe(202);
  });
});

describe('ingest rules', () => {
  it('corrects client clock skew from sent_at', async () => {
    const now = Date.now();
    const behind = 2 * 3600_000;
    const p = page(newSessionId(), 'https://shop.test/skewed');
    const res = await h.intake(shop.clientToken, batch([p.view(now - behind - 5000, { time_spent: 4000 })], { sent_at: now - behind }), { headers: SHOP });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });
    const { session, events } = await sessionDetail(p.sessionId);
    const ts = Date.parse(events[0]!.ts);
    expect(Math.abs(ts - (now - 5000))).toBeLessThan(2000);
    expect(Date.parse(session.startedAt)).toBe(ts);
    expect(Date.parse(session.lastSeenAt)).toBe(ts + 4000);
  });

  it('records the country from CDN headers and the device from the user agent', async () => {
    const p = page(newSessionId(), 'https://m.shop.test/');
    const res = await h.intake(shop.clientToken, batch([p.view(Date.now() - 1000)]), {
      headers: { origin: 'https://m.shop.test', 'user-agent': UA.safariIphone, 'cf-ipcountry': 'de' },
    });
    expect(res.statusCode).toBe(202);
    const { session, events } = await sessionDetail(p.sessionId);
    expect(session).toMatchObject({ browser: 'Safari', os: 'iOS', device: 'mobile', country: 'DE' });
    expect(events[0]).toMatchObject({ browser: 'Safari', os: 'iOS', device: 'mobile', country: 'DE' });
  });

  it('samples sessions out, except synthetic ones', async () => {
    const sampled = await h.createApp({ name: 'Sampled out', service: 'sampled-web', sessionSampleRate: 0 });
    const real = page(newSessionId(), 'https://sampled.test/');
    let res = await h.intake(sampled.clientToken, batch([real.view(Date.now() - 1000), real.action(Date.now() - 500, { name: 'Buy' })]), {
      headers: { 'user-agent': UA.chromeMac },
    });
    expect(res.json()).toEqual({ accepted: 0, rejected: 0, dropped: 2 });

    const byAgent = page(newSessionId(), 'https://sampled.test/');
    res = await h.intake(sampled.clientToken, batch([byAgent.view(Date.now() - 1000)]), { headers: { 'user-agent': UA.synthetics } });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });
    const byFlag = page(newSessionId(), 'https://sampled.test/');
    res = await h.intake(sampled.clientToken, batch([byFlag.view(Date.now() - 1000)], { synthetic: true }), { headers: { 'user-agent': UA.chromeMac } });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });

    const list = (synthetics = '') => h.api<RumSessionList>('GET', `/rum/sessions?app=${sampled.id}&synthetics=${synthetics}`);
    expect((await list()).total).toBe(0);
    const only = await list('only');
    expect(only.total).toBe(2);
    expect(only.sessions.map((s) => s.id).sort()).toEqual([byAgent.sessionId, byFlag.sessionId].sort());
    expect(only.sessions.every((s) => s.synthetic)).toBe(true);
    expect((await list('include')).total).toBe(2);
    expect((await h.apiRaw('GET', `/rum/sessions/${real.sessionId}`)).statusCode).toBe(404);
  });

  it('drops events older than six hours', async () => {
    const now = Date.now();
    const p = page(newSessionId(), 'https://shop.test/late');
    const res = await h.intake(shop.clientToken, batch([p.view(now - 7 * 3600_000), p.action(now - 1000, { name: 'Late click' })]), { headers: SHOP });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 1 });
    const { session } = await sessionDetail(p.sessionId);
    expect(session).toMatchObject({ viewCount: 0, actionCount: 1 });
  });
});

// ---------------------------------------------------------------- the SDK in a fake browser

interface Sent {
  url: string;
  init?: Json;
}

interface FakeBrowserOptions {
  url: string;
  userAgent?: string;
  /** document.currentScript.src; null when the SDK runs as an ES module. */
  script?: string | null;
  /** Sets window.__OPSVORN_SYNTHETICS__, as Opsvorn browser checks do. */
  synthetic?: boolean;
}

/**
 * Just enough of a browser to run the shipped SDK in a VM. Listeners, performance observers and
 * fetch calls are recorded; timers never fire, so a click is held until its view ends and batches
 * are only sent by an explicit OpsvornRum.flush().
 */
function fakeBrowser(opts: FakeBrowserOptions) {
  const sent: Sent[] = [];
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const observers = new Map<string, (list: { getEntries(): unknown[] }) => void>();
  const responses = new Map<string, { status: number; length?: number }>();
  const storage = new Map<string, string>();
  const listen = (scope: string) => (type: string, fn: (ev: unknown) => void) => {
    listeners.set(`${scope}:${type}`, [...(listeners.get(`${scope}:${type}`) ?? []), fn]);
  };
  const location: Json = {};
  const navigate = (href: string) => {
    const u = new URL(href, location.href);
    Object.assign(location, { href: u.href, origin: u.origin, protocol: u.protocol, host: u.host, hostname: u.hostname, pathname: u.pathname, search: u.search, hash: u.hash });
  };
  navigate(opts.url);
  const timeOrigin = Date.now() - 3000;

  class PerformanceObserver {
    static supportedEntryTypes = ['largest-contentful-paint', 'paint', 'layout-shift', 'event', 'first-input', 'resource', 'longtask'];
    constructor(private readonly callback: (list: { getEntries(): unknown[] }) => void) {}
    observe(o: { type: string }) {
      observers.set(o.type, this.callback);
    }
  }

  const win: Json = {
    crypto: webcrypto,
    URL,
    Headers,
    Request,
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setInterval: () => 0,
    fetch: async (input: unknown, init?: Json) => {
      const url = String(input);
      sent.push({ url, init });
      const reply = [...responses].find(([prefix]) => url.startsWith(prefix))?.[1] ?? { status: 202 };
      return { type: 'cors', status: reply.status, headers: new Headers(reply.length ? { 'content-length': String(reply.length) } : {}) };
    },
    document: {
      visibilityState: 'visible',
      referrer: 'https://www.google.com/',
      currentScript: opts.script === null ? null : { src: opts.script ?? 'http://opsvorn.test/rum/v1/sdk.js' },
      addEventListener: listen('document'),
    },
    location,
    navigator: { userAgent: opts.userAgent ?? UA.chromeMac, onLine: true },
    performance: {
      timeOrigin,
      now: () => Date.now() - timeOrigin,
      getEntriesByType: (type: string) => (type === 'navigation' ? [{ responseStart: 180, loadEventEnd: 1500 }] : []),
    },
    history: {
      pushState: (_state: unknown, _title: string, url: string) => navigate(url),
      replaceState: (_state: unknown, _title: string, url: string) => navigate(url),
    },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, String(value)),
    },
    addEventListener: listen('window'),
    PerformanceObserver,
    ...(opts.synthetic ? { __OPSVORN_SYNTHETICS__: true } : {}),
  };
  vm.createContext(win);

  return {
    win,
    timeOrigin,
    sent,
    run: (src: string) => vm.runInContext(src, win),
    get rum(): Json {
      return win.OpsvornRum;
    },
    /** Status (and Content-Length) of responses to URLs starting with `prefix`. */
    respond: (prefix: string, status: number, length?: number) => void responses.set(prefix, { status, length }),
    /** Delivers performance entries to the SDK's observer of `type`. */
    emit: (type: string, ...entries: Json[]) => observers.get(type)?.({ getEntries: () => entries }),
    dispatch: (scope: 'window' | 'document', type: string, ev: Json = {}) => {
      for (const fn of listeners.get(`${scope}:${type}`) ?? []) fn({ type, ...ev });
    },
    /** Batches the SDK posted to the intake. */
    posts: () =>
      sent
        .filter((s) => s.url.startsWith('http://opsvorn.test/rum/v1/events'))
        .map((s) => ({ url: s.url, init: s.init ?? {}, raw: String(s.init?.body), body: JSON.parse(String(s.init?.body)) as Json })),
  };
}

/** A clicked element: enough for the SDK's action naming (selectors match by tag name only). */
function element(tag: string, props: { id?: string; className?: string; text?: string }) {
  const el: Json = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: props.id ?? '',
    className: props.className ?? '',
    textContent: props.text ?? '',
    getAttribute: () => null,
    closest: (selectors: string) => (selectors.split(',').includes(tag) ? el : null),
  };
  return el;
}

describe('browser SDK end to end', () => {
  it('records a session in the browser and the intake stores it', async () => {
    const b = fakeBrowser({ url: 'https://shop.test/checkout?step=2&token=secret#summary' });
    b.respond('https://api.shop.test/', 200, 512);
    b.respond('https://pay.shop.test/', 503);
    b.run(rumSdk().js);
    const rum = b.rum;
    rum.setUser({ id: 'u-42', name: 'Ada Lovelace', email: 'ada@example.com' });
    rum.setGlobalContext({ plan: 'pro', cart_items: 3 });
    rum.init({ token: shop.clientToken, service: 'shop-web', env: 'staging', version: '1.4.2', traceOrigins: ['https://api.shop.test'] });
    const sessionId: string = rum.getSessionId();
    expect(sessionId).toMatch(/^[0-9a-f]{32}$/);

    // the page's performance timeline
    b.emit('paint', { name: 'first-paint', startTime: 300 }, { name: 'first-contentful-paint', startTime: 420 });
    b.emit('largest-contentful-paint', { startTime: 1200 }, { startTime: 1800 });
    b.emit(
      'layout-shift',
      { startTime: 500, value: 0.03, hadRecentInput: false },
      { startTime: 900, value: 0.02, hadRecentInput: false },
      { startTime: 950, value: 0.5, hadRecentInput: true },
    );
    b.emit('event', { interactionId: 7, duration: 180 }, { interactionId: 7, duration: 120 }, { interactionId: 8, duration: 96 }, { interactionId: 0, duration: 400 });
    b.emit(
      'resource',
      { name: 'https://cdn.shop.test/img/hero.jpg', initiatorType: 'img', startTime: 300, duration: 450, transferSize: 250000, responseStatus: 200 },
      { name: 'https://api.shop.test/cart', initiatorType: 'fetch', startTime: 400, duration: 80 },
      { name: 'http://opsvorn.test/rum/v1/sdk.js', initiatorType: 'script', startTime: 10, duration: 30 },
    );
    b.emit('longtask', { startTime: 1200, duration: 120 });

    // a click on "Pay now", followed by errors
    b.dispatch('document', 'click', { target: element('button', { id: 'pay', className: 'btn primary', text: '\n  Pay now  ' }) });
    const widget = Object.assign(new Error('Payment widget failed to load'), {
      stack: 'Error: Payment widget failed to load\n    at loadWidget (https://shop.test/assets/app.3f9a1c7e.js:40:11)',
    });
    rum.addError(widget, { widget: 'stripe' });
    const crash = Object.assign(new TypeError("Cannot read properties of undefined (reading 'price')"), {
      stack: stack("Cannot read properties of undefined (reading 'price')", 'renderTotal', 'https://shop.test/assets/app.3f9a1c7e.js', 12, 34),
    });
    b.dispatch('window', 'error', { error: crash, message: crash.message });

    // the page's own API calls (the SDK's response handlers run before these awaits resume)
    await b.win.fetch('https://api.shop.test/cart');
    await b.win.fetch('https://pay.shop.test/charge', { method: 'POST', body: '{"amount":4200}' });

    // a client-side navigation, a custom action on the new view, then a flush
    b.win.history.pushState({}, '', '/product/42?ref=home');
    rum.addAction('add_to_cart', { sku: 'SKU-42' });
    rum.flush();

    // trace context only for traceOrigins
    const traced = b.sent.find((s) => s.url === 'https://api.shop.test/cart')!;
    const traceparent = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(new Headers(traced.init?.headers).get('traceparent') ?? '');
    expect(traceparent).not.toBeNull();
    const charge = b.sent.find((s) => s.url === 'https://pay.shop.test/charge')!;
    expect(charge.init).toMatchObject({ method: 'POST', body: '{"amount":4200}' });
    expect(new Headers(charge.init?.headers).get('traceparent')).toBeNull();

    // one CORS-simple batch to the intake next to the script
    const posts = b.posts();
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post.url).toBe(`http://opsvorn.test/rum/v1/events?token=${shop.clientToken}`);
    expect(post.init).toMatchObject({ method: 'POST', keepalive: true });
    expect(post.init.headers).toBeUndefined();
    expect(post.body).toMatchObject({
      sdk: 'opsvorn-rum-js/1.0.0',
      service: 'shop-web',
      env: 'staging',
      version: '1.4.2',
      user: { id: 'u-42', name: 'Ada Lovelace', email: 'ada@example.com' },
      context: { plan: 'pro', cart_items: 3 },
      synthetic: false,
    });
    expect(Math.abs(post.body.sent_at - Date.now())).toBeLessThan(10_000);
    expect(countBy(post.body.events.map((e: Json) => e.type))).toEqual({ resource: 3, long_task: 1, error: 3, action: 2, view: 2 });
    expect(post.raw).not.toContain('secret');

    const res = await h.intake(shop.clientToken, post.raw, { headers: SHOP });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 11, rejected: 0, dropped: 0 });

    const checkoutUrl = 'https://shop.test/checkout?step=2&token=[redacted]#summary';
    const { session, events } = await sessionDetail(sessionId);
    expect(session).toMatchObject({
      appId: shop.id,
      service: 'shop-web',
      env: 'staging',
      version: '1.4.2',
      user: { id: 'u-42', name: 'Ada Lovelace', email: 'ada@example.com' },
      context: { plan: 'pro', cart_items: 3 },
      browser: 'Chrome',
      os: 'macOS',
      device: 'desktop',
      synthetic: false,
      viewCount: 2,
      errorCount: 3,
      actionCount: 2,
      frustrationCount: 1,
      resourceCount: 3,
      longTaskCount: 1,
      firstUrl: checkoutUrl,
      lastUrl: 'https://shop.test/product/42?ref=home',
    });

    const views = events.filter((e) => e.type === 'view');
    expect(views.map((v) => [v.kind, v.route])).toEqual([
      ['initial_load', '/checkout'],
      ['route_change', '/product/?'],
    ]);
    expect(views[0]).toMatchObject({ url: checkoutUrl, attributes: { referrer: 'https://www.google.com/' } });
    expect(views[0]!.vitals).toEqual({ lcp: 1800, fcp: 420, ttfb: 180, cls: 0.05, inp: 180 });
    expect(views[0]!.durationMs).toBeGreaterThanOrEqual(3000);
    expect(views[1]).toMatchObject({ url: 'https://shop.test/product/42?ref=home', vitals: {}, attributes: { referrer: checkoutUrl } });

    const actions = events.filter((e) => e.type === 'action');
    expect(actions.find((a) => a.kind === 'click')).toMatchObject({
      name: 'Pay now',
      route: '/checkout',
      frustration: 'error_click',
      attributes: { target: 'button#pay.btn.primary' },
    });
    expect(actions.find((a) => a.kind === 'custom')).toMatchObject({ name: 'add_to_cart', route: '/product/?', attributes: { sku: 'SKU-42' } });

    const errors = events.filter((e) => e.type === 'error');
    expect(errors.map((e) => e.kind).sort()).toEqual(['custom', 'network', 'source']);
    expect(errors.find((e) => e.kind === 'custom')).toMatchObject({
      name: 'Payment widget failed to load',
      route: '/checkout',
      attributes: { widget: 'stripe', type: 'Error', handling: 'handled' },
    });
    expect(errors.find((e) => e.kind === 'source')).toMatchObject({
      name: "Cannot read properties of undefined (reading 'price')",
      attributes: { type: 'TypeError', handling: 'unhandled' },
    });
    expect(errors.find((e) => e.kind === 'network')).toMatchObject({
      name: 'POST https://pay.shop.test/charge failed: 503',
      status: 503,
      attributes: { type: 'HttpError', resource: { method: 'POST', url: 'https://pay.shop.test/charge', status: 503 } },
    });

    const resources = events.filter((e) => e.type === 'resource');
    expect(resources.find((r) => r.name === 'GET /cart')).toMatchObject({
      kind: 'fetch',
      host: 'api.shop.test',
      path: '/cart',
      status: 200,
      sizeBytes: 512,
      traceId: traceparent![1],
      attributes: { method: 'GET', spanId: traceparent![2], pageUrl: checkoutUrl },
    });
    expect(resources.find((r) => r.name === 'POST /charge')).toMatchObject({ kind: 'fetch', host: 'pay.shop.test', status: 503, traceId: null });
    expect(resources.find((r) => r.kind === 'image')).toMatchObject({ name: '/img/hero.jpg', host: 'cdn.shop.test', durationMs: 450, sizeBytes: 250000, status: 200 });

    const longTask = events.find((e) => e.type === 'long_task')!;
    expect(longTask.durationMs).toBe(120);
    expect(Math.abs(Date.parse(longTask.ts) - (b.timeOrigin + 1200))).toBeLessThan(2000);

    // the errors are grouped into issues
    const { issues } = await h.api<{ issues: RumIssue[] }>('GET', `/rum/errors?app=${shop.id}&limit=500`);
    const mine = issues.filter((i) => ['Payment widget failed to load', "Cannot read properties of undefined (reading 'price')", 'POST https://pay.shop.test/charge failed: 503'].includes(i.message));
    expect(mine.map((i) => i.type).sort()).toEqual(['Error', 'HttpError', 'TypeError']);
    expect(mine.find((i) => i.type === 'TypeError')).toMatchObject({ source: 'source', count: 1, sessions: 1, status: 'open' });
    expect(mine.find((i) => i.type === 'TypeError')!.culprit).toMatch(/^renderTotal /);
    expect(mine.find((i) => i.type === 'HttpError')).toMatchObject({ source: 'network', culprit: 'POST pay.shop.test/charge' });
  });

  it('links the error of a failed traced request to its backend trace', async () => {
    const b = fakeBrowser({ url: 'https://shop.test/cart' });
    b.respond('https://api.shop.test/', 502);
    b.run(rumSdk().js);
    b.rum.init({ token: shop.clientToken, traceOrigins: ['https://api.shop.test'] });
    await b.win.fetch('https://api.shop.test/checkout', { method: 'POST' });
    b.rum.flush();

    const sent = b.sent.find((s) => s.url === 'https://api.shop.test/checkout')!;
    const [, traceId, spanId] = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(new Headers(sent.init?.headers).get('traceparent') ?? '')!;
    const post = b.posts()[0]!;
    expect(post.body.events.find((e: Json) => e.type === 'error').error.resource).toEqual({ method: 'POST', url: 'https://api.shop.test/checkout', status: 502, trace_id: traceId, span_id: spanId });
    expect((await h.intake(shop.clientToken, post.raw, { headers: SHOP })).statusCode).toBe(202);

    const { events } = await sessionDetail(b.rum.getSessionId());
    expect(events.find((e) => e.type === 'resource')).toMatchObject({ traceId, attributes: { spanId } });
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      kind: 'network',
      status: 502,
      traceId,
      attributes: { spanId, resource: { method: 'POST', url: 'https://api.shop.test/checkout', status: 502 } },
    });
  });

  it('runs as an ES module, marks browser-check sessions synthetic and honors the sample rate', async () => {
    const mjs = rumSdk().mjs.replace('import.meta.url', JSON.stringify('http://opsvorn.test/rum/v1/sdk.mjs')).replace('export default globalThis.OpsvornRum;\n', '');

    const check = fakeBrowser({ url: 'https://shop.test/', script: null, synthetic: true });
    check.run(mjs);
    check.rum.init({ token: shop.clientToken, sessionSampleRate: 0 });
    check.rum.flush();
    const posts = check.posts();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe(`http://opsvorn.test/rum/v1/events?token=${shop.clientToken}`);
    expect(posts[0]!.body.synthetic).toBe(true);
    expect(posts[0]!.body.events.map((e: Json) => e.type)).toEqual(['view']);

    const res = await h.intake(shop.clientToken, posts[0]!.raw, { headers: SHOP });
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });
    const id: string = check.rum.getSessionId();
    const only = await h.api<RumSessionList>('GET', `/rum/sessions?app=${shop.id}&synthetics=only`);
    expect(only.sessions.map((s) => s.id)).toEqual([id]);
    const real = await h.api<RumSessionList>('GET', `/rum/sessions?app=${shop.id}&limit=200`);
    expect(real.sessions.map((s) => s.id)).not.toContain(id);

    // a real visitor outside the sample sends nothing
    const visitor = fakeBrowser({ url: 'https://shop.test/' });
    visitor.run(rumSdk().js);
    visitor.rum.init({ token: shop.clientToken, sessionSampleRate: 0 });
    visitor.rum.addAction('ignored');
    visitor.rum.flush();
    expect(visitor.sent).toHaveLength(0);
  });
});
