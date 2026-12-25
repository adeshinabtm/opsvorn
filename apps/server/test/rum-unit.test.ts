// Pure parts of Real User Monitoring: user agents, error grouping, routes, CORS, rate limiting, the
// wire format, the SDK minifier and the SDK's own logic (run in a VM, from the shipped minified
// build as well as from source).
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { formatDuration, formatVital, normalizeRoute, RUM_LIMITS, rumSnippet, vitalRating } from '../src/shared/rum';
import { parseTraceOrigin } from '../src/telemetry/rum/apps';
import { originAllowed, parseOriginPattern } from '../src/telemetry/rum/cors';
import { errorFingerprint, normalizeErrorMessage, parseStack } from '../src/telemetry/rum/fingerprint';
import { sessionHash, sessionSampled, viewRoute } from '../src/telemetry/rum/ingest';
import { TokenBucketLimiter } from '../src/telemetry/rum/ratelimit';
import { minifyJs, rumSdk, rumSdkSource } from '../src/telemetry/rum/sdk';
import { parseUserAgent } from '../src/telemetry/rum/ua';
import { parseEvents, rumBatchSchema } from '../src/telemetry/rum/wire';

describe('user agent parsing', () => {
  const cases: Array<[string, string, string, string, string]> = [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.91 Safari/537.36', 'Chrome', '124', 'Windows', 'desktop'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.2478.67', 'Edge', '124', 'Windows', 'desktop'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 OPR/109.0.0.0', 'Opera', '109', 'Windows', 'desktop'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0', 'Firefox', '125', 'Linux', 'desktop'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Safari/605.1.15', 'Safari', '17.4', 'macOS', 'desktop'],
    ['Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'Chrome', '124', 'ChromeOS', 'desktop'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_4_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4.1 Mobile/15E148 Safari/604.1', 'Safari', '17.4', 'iOS', 'mobile'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1', 'Chrome', '124', 'iOS', 'mobile'],
    ['Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1', 'Safari', '16.6', 'iPadOS', 'tablet'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.6367.82 Mobile Safari/537.36', 'Chrome', '124', 'Android', 'mobile'],
    ['Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', 'Chrome', '124', 'Android', 'tablet'],
    ['Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0.0.0 Mobile Safari/537.36', 'Samsung Internet', '24', 'Android', 'mobile'],
    ['Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/124.0.0.0 Safari/537.36', 'Headless Chrome', '124', 'Linux', 'bot'],
  ];
  it.each(cases)('%s', (ua, browser, browserVersion, os, device) => {
    expect(parseUserAgent(ua)).toMatchObject({ browser, browserVersion, os, device });
  });

  it('classifies crawlers, tools and missing user agents', () => {
    expect(parseUserAgent('Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)')).toMatchObject({ browser: 'Bot', device: 'bot' });
    expect(parseUserAgent('curl/8.4.0').device).toBe('bot');
    expect(parseUserAgent('')).toEqual({ browser: 'Other', browserVersion: null, os: 'Other', osVersion: null, device: 'other' });
    expect(parseUserAgent(null).device).toBe('other');
  });
});

describe('error grouping', () => {
  const chrome = [
    "TypeError: Cannot read properties of undefined (reading 'price')",
    '    at addToCart (https://shop.example.com/assets/app.3f9a1c2b.js:12:3456)',
    '    at HTMLButtonElement.onclick (https://shop.example.com/assets/app.3f9a1c2b.js:40:12)',
  ].join('\n');
  const firefox = ['addToCart@https://shop.example.com/assets/app.77aa99bb.js:12:3456', 'onclick@https://shop.example.com/assets/app.77aa99bb.js:40:12'].join('\n');
  const message = "Cannot read properties of undefined (reading 'price')";

  it('parses Chrome and Firefox stacks', () => {
    expect(parseStack(chrome)[0]).toEqual({ fn: 'addToCart', file: 'https://shop.example.com/assets/app.3f9a1c2b.js', line: 12, col: 3456 });
    expect(parseStack(firefox)).toHaveLength(2);
    expect(parseStack(firefox)[1]).toMatchObject({ fn: 'onclick', line: 40 });
    expect(parseStack(undefined)).toEqual([]);
  });

  it('normalizes variable parts of messages', () => {
    expect(normalizeErrorMessage('Order 12345 not found')).toBe('Order <n> not found');
    expect(normalizeErrorMessage('Failed to fetch https://api.x.io/v1/orders/9f8e7d6c?x=1')).toBe('Failed to fetch <url>');
    expect(normalizeErrorMessage('id 0x1f3a not found')).toBe('id <hex> not found');
    expect(normalizeErrorMessage('user "bob@example.com" missing')).toBe('user "<email>" missing');
  });

  it('groups the same bug across browsers and releases', () => {
    const a = errorFingerprint({ type: 'TypeError', message, stack: chrome, source: 'source' });
    const b = errorFingerprint({ type: 'TypeError', message, stack: firefox, source: 'source' });
    expect(a).toEqual(b);
    expect(a.culprit).toBe('addToCart (/assets/app.js)');
    // Same message with different numbers: one issue. Another type or culprit: another issue.
    const n1 = errorFingerprint({ type: 'Error', message: 'Order 1 not found', source: 'custom' });
    const n2 = errorFingerprint({ type: 'Error', message: 'Order 2 not found', source: 'custom' });
    expect(n1.fingerprint).toBe(n2.fingerprint);
    expect(errorFingerprint({ type: 'RangeError', message, stack: chrome, source: 'source' }).fingerprint).not.toBe(a.fingerprint);
    expect(errorFingerprint({ type: 'TypeError', message, stack: chrome.replace(/addToCart/g, 'checkout'), source: 'source' }).fingerprint).not.toBe(a.fingerprint);
  });

  it('groups network errors by endpoint and status class', () => {
    const net = (url: string, status: number) =>
      errorFingerprint({ type: 'HttpError', message: `POST ${url} failed: ${status}`, source: 'network', resource: { method: 'POST', url, status } });
    const a = net('https://api.x.io/v1/orders/123', 500);
    expect(a.culprit).toBe('POST api.x.io/v1/orders/?');
    expect(net('https://api.x.io/v1/orders/456', 503).fingerprint).toBe(a.fingerprint);
    expect(net('https://api.x.io/v1/orders/456', 404).fingerprint).not.toBe(a.fingerprint);
    expect(net('https://api.x.io/v1/carts/456', 500).fingerprint).not.toBe(a.fingerprint);
  });
});

describe('routes', () => {
  it.each([
    ['/', '/'],
    ['', '/'],
    ['/product/123', '/product/?'],
    ['/users/42/orders/9f8e7d6c-1234-4321-abcd-0123456789ab', '/users/?/orders/?'],
    ['/files/5f2b8c9d0e1a2b3c4d5e6f70', '/files/?'],
    ['/item/sku-12345', '/item/?'],
    ['/p/ABC123XYZ', '/p/?'],
    ['/v2/token/eyJhbGciOiJIUzI1NiJ9.e30.c2lnbmF0dXJl', '/v2/token/?'],
    ['/u/bob%40example.com', '/u/?'],
    ['/search/red%20shoes', '/search/?'],
    ['/api/v1/users/42?expand=1#top', '/api/v1/users/?'],
    ['/html5/web3-wallet/', '/html5/web3-wallet'],
    ['//docs//GettingStarted', '/docs/GettingStarted'],
    ['relative/path', '/relative/path'],
    ['/assets/vendor.5e8a10c4.js', '/assets/vendor.?.js'],
    ['/static/js/main.4f9a2c1b.chunk.js', '/static/js/main.?.chunk.js'],
    ['/img/p/1001.svg', '/img/p/?.svg'],
    ['/412.a41c9e.js', '/?.?.js'],
    ['/fonts/inter-var.woff2', '/fonts/inter-var.woff2'],
    ['/blog/2024.12.25', '/blog/?'],
    ['/u/ada.lovelace@example.com', '/u/?'],
  ])('%s -> %s', (input, route) => {
    expect(normalizeRoute(input)).toBe(route);
  });

  it('caps depth and length', () => {
    expect(normalizeRoute('/a'.repeat(30))).toBe(`${'/a'.repeat(12)}/…`);
    expect(normalizeRoute(`/${'x'.repeat(60)}`)).toBe('/?');
  });

  it('uses the route name set by the app, and hash routes', () => {
    expect(viewRoute({ url: 'https://shop.example.com/product/12', name: 'Product page' })).toBe('Product page');
    expect(viewRoute({ url: 'https://shop.example.com/product/12?ref=x' })).toBe('/product/?');
    expect(viewRoute({ url: 'https://shop.example.com/#/orders/77?tab=1' })).toBe('/#/orders/?');
    expect(viewRoute({ url: 'https://shop.example.com/about#team' })).toBe('/about');
  });
});

describe('web vitals', () => {
  it('rates values with the Core Web Vitals thresholds', () => {
    expect([vitalRating('lcp', 2500), vitalRating('lcp', 2501), vitalRating('lcp', 4001)]).toEqual(['good', 'needs_improvement', 'poor']);
    expect([vitalRating('inp', 200), vitalRating('inp', 500), vitalRating('inp', 501)]).toEqual(['good', 'needs_improvement', 'poor']);
    expect([vitalRating('cls', 0.1), vitalRating('cls', 0.25), vitalRating('cls', 0.26)]).toEqual(['good', 'needs_improvement', 'poor']);
    expect([vitalRating('fcp', 1800), vitalRating('ttfb', 1801)]).toEqual(['good', 'poor']);
    expect(vitalRating('lcp', null)).toBeNull();
    expect([formatVital('lcp', 2534), formatVital('inp', 87), formatVital('cls', 0.0567)]).toEqual(['2.53 s', '87 ms', '0.06']);
  });

  it('formats durations without rounding into the next unit', () => {
    expect([999.6, 9_996, 59_960, 119_600, 3_599_600].map(formatDuration)).toEqual(['1.00 s', '10.0 s', '1m 0s', '2m 0s', '1h 0m']);
  });

  it('builds the setup snippet', () => {
    const snippet = rumSnippet('https://opsvorn.example.com', { clientToken: 'vrc_abc', service: 'shop-web', env: 'prod', traceOrigins: ['https://api.example.com'], sessionSampleRate: 50 }, '1.4.2');
    expect(snippet).toContain('<script src="https://opsvorn.example.com/rum/v1/sdk.js"></script>');
    expect(snippet).toContain("token: 'vrc_abc'");
    expect(snippet).toContain("traceOrigins: ['https://api.example.com']");
    expect(snippet).toContain('sessionSampleRate: 50');
  });
});

describe('origins', () => {
  it('validates allowed-origin and trace-origin entries', () => {
    expect(['https://Shop.Example.com/', 'http://*.example.org', '*', 'shop.example.com', 'https://exa mple.com', 'https://x.io:8443', 'ftp://x.io'].map(parseOriginPattern)).toEqual([
      'https://shop.example.com',
      'http://*.example.org',
      '*',
      null,
      null,
      'https://x.io:8443',
      null,
    ]);
    expect(['https://api.example.com/', 'https://*.example.com', 'https://api.example.com/v1/', 'api.example.com', 'javascript:alert(1)'].map(parseTraceOrigin)).toEqual([
      'https://api.example.com',
      'https://*.example.com',
      'https://api.example.com/v1',
      null,
      null,
    ]);
  });

  it('matches exact origins and wildcard subdomains', () => {
    expect(originAllowed([], null)).toBe(true);
    expect(originAllowed(['*'], 'https://anything.io')).toBe(true);
    expect(originAllowed(['https://shop.example.com'], 'https://SHOP.example.com')).toBe(true);
    expect(originAllowed(['https://shop.example.com'], 'https://evil.com')).toBe(false);
    expect(originAllowed(['https://shop.example.com'], null)).toBe(false);
    expect(originAllowed(['https://*.example.org'], 'https://a.b.example.org')).toBe(true);
    expect(originAllowed(['https://*.example.org'], 'https://example.org')).toBe(false);
    expect(originAllowed(['https://*.example.org'], 'https://evilexample.org')).toBe(false);
    expect(originAllowed(['https://*.example.org'], 'http://a.example.org')).toBe(false);
  });
});

describe('token bucket', () => {
  it('allows bursts, then throttles until tokens refill', () => {
    const limiter = new TokenBucketLimiter(10, 100);
    const t = 1_000_000;
    expect(limiter.take('a', 80, t)).toBe(0);
    expect(limiter.take('a', 30, t)).toBe(1); // 20 left: 10 more take a second
    expect(limiter.take('a', 20, t)).toBe(0); // a refused request takes nothing
    expect(limiter.take('a', 50, t)).toBe(5);
    expect(limiter.take('a', 50, t + 5000)).toBe(0);
    expect(limiter.take('b', 100, t)).toBe(0); // keys are independent
  });

  it('lets a batch larger than the burst through a full bucket', () => {
    const limiter = new TokenBucketLimiter(1, 10);
    expect(limiter.take('a', 500, 0)).toBe(0);
    expect(limiter.take('a', 1, 0)).toBe(1);
  });

  it('bounds the number of tracked keys', () => {
    const limiter = new TokenBucketLimiter(1, 5, 10);
    for (let i = 0; i < 25; i++) expect(limiter.take(`k${i}`, 5, 0)).toBe(0);
    expect((limiter as unknown as { buckets: Map<string, unknown> }).buckets.size).toBeLessThanOrEqual(10);
  });
});

describe('wire format', () => {
  const base = { ts: 1_700_000_000_000, session_id: 'a'.repeat(32), view_id: 'b'.repeat(16), view: { url: 'https://shop.example.com/' } };

  it('validates each event on its own', () => {
    const res = parseEvents([
      { ...base, type: 'view', lcp: 1200, cls: 0.05 },
      { ...base, type: 'action', action: { type: 'click', name: 'x'.repeat(500), frustration: ['rage_click'], count: 3 } },
      { ...base, type: 'resource', resource: { type: 'fetch', url: '/api', duration: 12, trace_id: 'not-a-trace', span_id: 'c'.repeat(16) } },
      { ...base, type: 'error', error: { message: 'boom', source: 'weird' } },
      { ...base, type: 'view', lcp: -5 },
      { ...base, type: 'teleport' },
      { ...base, session_id: 'short', type: 'long_task', long_task: { duration: 80 } },
      'not an object',
    ]);
    expect(res.events.map((e) => e.type)).toEqual(['view', 'action', 'resource', 'error']);
    expect(res.rejected).toBe(4);
    expect(res.errors[0]).toMatch(/^events\[4\]\.lcp: /);
    const [, action, resource, error] = res.events as any[];
    expect(action.action.name).toHaveLength(200);
    expect(resource.resource.trace_id).toBeUndefined();
    expect(resource.resource.span_id).toBe('c'.repeat(16));
    expect(error.error.source).toBe('source');
  });

  it('limits batches', () => {
    expect(rumBatchSchema.safeParse({ events: Array(RUM_LIMITS.batchEvents + 1).fill({}) }).success).toBe(false);
    expect(rumBatchSchema.safeParse({ events: 'nope' }).success).toBe(false);
    const ok = rumBatchSchema.parse({ events: [], synthetic: 'yes', user: { id: 7 }, sent_at: 'later' });
    expect(ok).toMatchObject({ events: [], synthetic: undefined, user: undefined, sent_at: undefined });
  });
});

describe('SDK minifier', () => {
  const program = `(function (root) {
  'use strict';
  var re = /a\\/b[/]c/g; // a regex with slashes
  var quote = 'it\\'s // not a comment /* nor this */';
  var tpl = \`template // literal\`;
  var count = 1;
  var twice = (a) => a * 2;
  var obj = { created: 5, label: 'x' };
  /*@test*/
  var hidden = 1;
  /*@end*/
  root.out = {
    re: re.source,
    quote: quote,
    tpl: tpl,
    sum: count + +1,
    diff: count - -1,
    twice: twice(3),
    internal: obj.created,
    hidden: typeof hidden,
    yes: true,
  };
})(this);
`;
  const run = (code: string) => {
    const ctx = vm.createContext({});
    new vm.Script(code).runInContext(ctx);
    return (ctx as { out: Record<string, unknown> }).out;
  };

  it('keeps the program working', () => {
    const expected = run(program);
    expect(expected).toMatchObject({ re: 'a\\/b[/]c', quote: "it's // not a comment /* nor this */", sum: 2, diff: 2, twice: 6, internal: 5, hidden: 'number', yes: true });
    const min = minifyJs(program);
    expect(min.length).toBeLessThan(program.length * 0.6);
    expect(min).not.toContain('created'); // an internal property, shortened
    // Test hooks are dropped unless asked for.
    expect(run(min)).toEqual({ ...expected, hidden: 'undefined' });
    expect(run(minifyJs(program, { mangle: false }))).toEqual({ ...expected, hidden: 'undefined' });
    expect(run(minifyJs(program, { testHooks: true }))).toEqual(expected);
  });

  it('rejects code outside the supported subset', () => {
    expect(() => minifyJs('var a = `x${1}`;')).toThrow(/template substitutions/);
    expect(() => minifyJs("var o = { created: 1 }; var k = 'created';")).toThrow(/internal property "created"/);
    expect(() => minifyJs('(function () { var fetch = 1; return fetch; })();')).toThrow(/shadows a global/);
    // A missing semicolon cannot silently change the program: the output no longer parses.
    expect(() => new vm.Script(minifyJs('var a = 1\nvar b = 2'))).toThrow(SyntaxError);
  });
});

/** Loads an SDK build into a fresh VM context (no DOM) and returns its test hooks. */
function sdkInternals(build: 'minified' | 'source') {
  const code = build === 'minified' ? minifyJs(rumSdkSource(), { testHooks: true }) : rumSdkSource();
  const ctx = vm.createContext({ crypto: webcrypto, URL, setTimeout, clearTimeout, setInterval });
  new vm.Script(code).runInContext(ctx);
  return (ctx as any).OpsvornRum._internal;
}

describe('browser SDK bundle', () => {
  it('is small and exposes only the public API', () => {
    const sdk = rumSdk();
    expect(sdk.bytes).toBeLessThan(13 * 1024);
    expect(sdk.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(sdk.js).not.toContain('_internal');
    const ctx = vm.createContext({});
    new vm.Script(sdk.js).runInContext(ctx);
    const api = (ctx as any).OpsvornRum;
    expect(Object.keys(api).sort()).toEqual(['addAction', 'addError', 'clearUser', 'flush', 'getSessionId', 'init', 'setGlobalContext', 'setUser', 'startSessionReplayRecording', 'startView', 'stopSessionReplayRecording', 'version']);
    // Without a document nothing starts, and nothing throws.
    expect(() => api.init({ token: 'vrc_x' })).not.toThrow();
    expect(api.getSessionId()).toBeUndefined();
    expect(sdk.mjs).toContain('export default globalThis.OpsvornRum;');
  });
});

describe.each(['minified', 'source'] as const)('browser SDK logic (%s build)', (build) => {
  const I = sdkInternals(build);

  it('samples sessions exactly like the server', () => {
    expect(I.fnv('abc')).toBe(sessionHash('abc'));
    let kept = 0;
    for (let i = 0; i < 2000; i++) {
      const id = webcrypto.randomUUID().replace(/-/g, '');
      expect(I.sampled(id, 37.5)).toBe(sessionSampled(id, 37.5));
      if (sessionSampled(id, 37.5)) kept++;
    }
    expect(kept / 2000).toBeGreaterThan(0.32);
    expect(kept / 2000).toBeLessThan(0.43);
    expect([I.sampled('x', 100), I.sampled('x', 0)]).toEqual([true, false]);
  });

  it('expires sessions after 15 minutes of inactivity or 4 hours', () => {
    const id = 'a'.repeat(32);
    const s = I.parseSession(`${id}|1000|2000|1`);
    expect(s).toMatchObject({ id, sampled: true });
    expect(I.parseSession('bad|1|2|1')).toBe(false);
    expect(I.parseSession(`${id}|2000|1000|1`)).toBe(false);
    expect(I.parseSession(null)).toBe(false);
    expect(I.sessionAt(s, 2000 + 14 * 60_000)).toBe(true);
    expect(I.sessionAt(s, 2000 + 15 * 60_000)).toBe(false);
    const long = I.parseSession(`${id}|1000|${1000 + 4 * 3600_000 - 1}|0`);
    expect(I.sessionAt(long, 1000 + 4 * 3600_000)).toBe(false);
  });

  it('computes CLS with session windows', () => {
    const cls = { v: 0 };
    I.clsAdd(cls, { startTime: 0, value: 0.1 });
    I.clsAdd(cls, { startTime: 500, value: 0.1 });
    // More than a second later: a new window, smaller than the first one.
    I.clsAdd(cls, { startTime: 3000, value: 0.05 });
    // Shifts right after input do not count.
    I.clsAdd(cls, { startTime: 3100, value: 0.5, hadRecentInput: true });
    expect(cls.v).toBeCloseTo(0.2, 10);
    // Windows close after five seconds even when shifts keep coming.
    const steady = { v: 0 };
    for (let t = 0; t <= 9000; t += 900) I.clsAdd(steady, { startTime: t, value: 0.01 });
    expect(steady.v).toBeCloseTo(0.06, 10);
  });

  it('selects INP from the slowest interactions', () => {
    const inp = {};
    I.inpAdd(inp, { interactionId: 1, duration: 40 });
    I.inpAdd(inp, { interactionId: 1, duration: 120 });
    I.inpAdd(inp, { interactionId: 2, duration: 80 });
    I.inpAdd(inp, { interactionId: 0, duration: 999 }); // not an interaction
    expect(I.inpValue(inp)).toBe(120);
    expect(I.inpValue({})).toBeUndefined();
    // With 120 interactions, the two slowest are treated as outliers.
    const many: Record<number, number> = {};
    for (let i = 1; i <= 120; i++) I.inpAdd(many, { interactionId: i, duration: i });
    expect(I.inpValue(many, 120)).toBe(118);
    expect(I.inpValue(inp, 120)).toBe(80);
  });

  it('builds W3C trace context and matches trace origins', () => {
    expect(I.traceparent('a'.repeat(32), 'b'.repeat(16))).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`);
    const origins = ['https://api.example.com', 'https://*.example.net', 'https://x.io/api/'];
    expect(I.traceMatch('https://api.example.com/v1/cart', origins)).toBe(true);
    expect(I.traceMatch('https://API.example.com', origins)).toBe(true);
    expect(I.traceMatch('https://api.example.com.evil.io/', origins)).toBe(false);
    expect(I.traceMatch('https://a.b.example.net/x', origins)).toBe(true);
    expect(I.traceMatch('https://example.net/x', origins)).toBe(false);
    expect(I.traceMatch('https://x.io/api/v2', origins)).toBe(true);
    expect(I.traceMatch('https://x.io/apix', ['https://x.io/api'])).toBe(false);
    expect(I.traceMatch('https://y.io/z', [/y\.io/])).toBe(true);
    expect(I.traceMatch('https://y.io/z', undefined)).toBe(false);
  });

  it('redacts credentials and secrets from URLs', () => {
    expect(I.redact('https://u:p@x.io/a?token=1&q=2#access_token=3')).toBe('https://x.io/a?token=[redacted]&q=2#access_token=[redacted]');
    expect(I.redact('/p?session_id=9&page=2&key=k&code=c&keyboard=1&password=hunter2')).toBe('/p?session_id=[redacted]&page=2&key=[redacted]&code=[redacted]&keyboard=1&password=[redacted]');
  });

  it('names clicked elements and detects rage clicks', () => {
    // A DOM element stand-in: `closest` matches the selectors listed for each element.
    const el = (tag: string, attrs: Record<string, string>, text = '', parent: any = null, selectors: string[] = []) => ({
      tagName: tag,
      nodeType: 1,
      textContent: text,
      className: attrs.class ?? '',
      id: attrs.id ?? '',
      getAttribute: (k: string) => attrs[k] ?? null,
      closest(selector: string) {
        const wanted = selector.split(',');
        for (let n: any = this; n; n = n._parent) if (n._selectors.some((s: string) => wanted.includes(s))) return n;
        return null;
      },
      _selectors: selectors,
      _parent: parent,
    });
    const button = el('BUTTON', { class: 'btn primary big', id: 'add' }, '  Add   to cart ', null, ['button']);
    expect(I.actionName(el('SPAN', {}, 'Add', button))).toBe('Add to cart');
    expect(I.describe(button)).toBe('button#add.btn.primary');
    expect(I.actionName(el('A', { 'aria-label': 'Home' }, 'H', null, ['a']))).toBe('Home');
    expect(I.actionName(el('DIV', {}, '', el('DIV', { 'data-opsvorn-action': 'checkout' }, 'x', null, ['[data-opsvorn-action]'])))).toBe('checkout');
    expect(I.actionName(el('DIV', {}, ''))).toBe('div');
    expect(I.rage([0, 300, 900])).toBe(true);
    expect(I.rage([0, 600, 1200])).toBe(false);
    expect(I.rage([0, 100])).toBe(false);
  });
});
