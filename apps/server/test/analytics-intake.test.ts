// The Segment-compatible tracking API and the native intake: the payloads the official libraries
// send, write keys, CORS, dedup and the error answers.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AnalyticsEventRow, AnalyticsSource, PersonProfile } from '../src/telemetry/analytics/types';
import { bootAnalytics, type AnalyticsHarness, type Json } from './analytics-helpers';

let h: AnalyticsHarness;
let server: AnalyticsSource;
let browser: AnalyticsSource;

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SHOP = 'https://shop.example.com';

beforeAll(async () => {
  h = await bootAnalytics();
  server = await h.createSource({ name: 'Shop backend', kind: 'server' });
  browser = await h.createSource({ name: 'Shop web', kind: 'browser', allowedOrigins: [SHOP] });
});

afterAll(async () => {
  await h?.close();
});

const events = async (ref: string) => (await h.api<{ events: AnalyticsEventRow[] }>('GET', `/analytics/users/${encodeURIComponent(ref)}/events`)).events;
const profile = (ref: string) => h.api<PersonProfile>('GET', `/analytics/users/${encodeURIComponent(ref)}`);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** What @segment/analytics-node sends to `${host}/v1/batch`. */
function nodeBatch(writeKey: string, messages: Json[]): Json {
  const library = { name: '@segment/analytics-node', version: '2.1.2' };
  return {
    batch: messages.map((m, i) => ({
      context: { library },
      integrations: {},
      messageId: `node-next-${Date.now()}-${i}-${Math.random().toString(16).slice(2)}`,
      timestamp: ago(5),
      _metadata: { nodeVersion: '20.11.0', jsRuntime: 'node' },
      ...m,
    })),
    writeKey,
    sentAt: new Date().toISOString(),
  };
}

/** What analytics.js (analytics-next) sends to `${apiHost}/t`, `/p`, `/i` as text/plain. */
function browserCall(writeKey: string, fields: Json): Json {
  return {
    timestamp: ago(1),
    integrations: {},
    context: {
      page: { path: '/products/blue-mug', referrer: 'https://www.google.com/', search: '?utm_source=newsletter', title: 'Blue Mug', url: `${SHOP}/products/blue-mug?utm_source=newsletter` },
      userAgent: CHROME,
      locale: 'en-US',
      library: { name: 'analytics.js', version: 'npm:next-1.70.0' },
      campaign: { source: 'newsletter', medium: 'email', name: 'spring-sale' },
    },
    messageId: `ajs-next-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    anonymousId: 'f3c1b2a0-5a8e-4d8e-9f3a-anon-browser',
    userId: null,
    writeKey,
    sentAt: new Date().toISOString(),
    _metadata: { bundled: ['Segment.io'], unbundled: [], bundledIds: [] },
    ...fields,
  };
}

describe('Segment HTTP tracking API', () => {
  it('accepts analytics-node batches with the write key as the Basic username', async () => {
    const body = nodeBatch(server.writeKey, [
      { type: 'identify', userId: 'user-123', traits: { name: 'Ada Lovelace', email: 'ada@example.com', plan: 'pro' } },
      { type: 'track', userId: 'user-123', event: 'Order Completed', properties: { order_id: 'o-1', revenue: 42.5, currency: 'USD' } },
      { type: 'group', userId: 'user-123', groupId: 'acme-inc', traits: { name: 'Acme Inc', employees: 120 } },
    ]);
    const res = await h.segment('batch', body, { basic: server.writeKey, headers: { 'user-agent': 'analytics-node-next/latest' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ success: true });

    const p = await profile('user-123');
    expect(p).toMatchObject({ userId: 'user-123', name: 'Ada Lovelace', email: 'ada@example.com', plan: 'pro', identified: true, groupId: 'acme-inc' });
    expect(p.group).toMatchObject({ groupId: 'acme-inc', name: 'Acme Inc' });
    const [order] = await events('user-123');
    expect(order).toMatchObject({ type: 'track', name: 'Order Completed', userId: 'user-123', properties: { order_id: 'o-1', revenue: 42.5, currency: 'USD' } });
    // A server library's events carry no browser.
    expect(order!.browser).toBeNull();

    const src = await h.api<AnalyticsSource>('GET', `/analytics/sources/${server.id}`);
    // Every call counts (identify, track, group).
    expect(src.eventCount).toBe(3);
    expect(src.lastEventAt).not.toBeNull();
  });

  it('accepts analytics.js text/plain calls with the write key in the body, on the short paths', async () => {
    const headers = { origin: SHOP, 'user-agent': CHROME };
    const call = (path: string, fields: Json) => h.segment(path, browserCall(browser.writeKey, fields), { contentType: 'text/plain;charset=UTF-8', headers });

    const page = await call('p', { type: 'page', name: 'Blue Mug', properties: { path: '/products/blue-mug', title: 'Blue Mug', url: `${SHOP}/products/blue-mug` } });
    expect(page.statusCode).toBe(200);
    expect(page.headers['access-control-allow-origin']).toBe(SHOP);
    expect((await call('t', { type: 'track', event: 'Product Viewed', properties: { sku: 'mug-1', price: 12 } })).statusCode).toBe(200);
    // Delivery metrics are acknowledged and dropped.
    expect((await h.segment('m', { series: [] }, { contentType: 'text/plain' })).statusCode).toBe(200);

    const anon = await events('f3c1b2a0-5a8e-4d8e-9f3a-anon-browser');
    expect(anon.map((e) => e.name).sort()).toEqual(['$pageview', 'Product Viewed']);
    const pv = anon.find((e) => e.name === '$pageview')!;
    expect(pv).toMatchObject({ type: 'page', page: '/products/blue-mug', browser: 'Chrome', os: 'macOS', userId: null });
    expect(pv.properties).toMatchObject({ name: 'Blue Mug', utm_source: 'newsletter', utm_campaign: 'spring-sale' });

    // Logging in: identify carries both ids, so the anonymous history joins the user.
    expect((await call('i', { type: 'identify', userId: 'user-77', traits: { email: 'grace@example.com', plan: 'free' } })).statusCode).toBe(200);
    const merged = await events('user-77');
    expect(merged.map((e) => e.name).sort()).toEqual(['$pageview', 'Product Viewed']);
    expect((await profile('user-77')).identities.sort()).toEqual(['a:f3c1b2a0-5a8e-4d8e-9f3a-anon-browser', 'u:user-77']);
  });

  it('accepts the batching dispatcher (/b) with the write key on each message', async () => {
    const batch = [
      browserCall(browser.writeKey, { type: 'track', event: 'Added To Cart', userId: 'user-88', anonymousId: 'anon-88', properties: { sku: 'mug-1' } }),
      browserCall(browser.writeKey, { type: 'track', event: 'Checkout Started', userId: 'user-88', anonymousId: 'anon-88' }),
    ];
    const res = await h.segment('b', { batch, sentAt: new Date().toISOString() }, { contentType: 'text/plain', headers: { origin: SHOP } });
    expect(res.statusCode).toBe(200);
    expect((await events('user-88')).map((e) => e.name).sort()).toEqual(['Added To Cart', 'Checkout Started']);
  });

  it('accepts gzip bodies (analytics-python, analytics-go)', async () => {
    const body = gzipSync(JSON.stringify(nodeBatch(server.writeKey, [{ type: 'track', userId: 'user-gz', event: 'Report Exported' }])));
    const res = await h.segment('batch', body, { basic: server.writeKey, headers: { 'content-encoding': 'gzip' } });
    expect(res.statusCode).toBe(200);
    expect((await events('user-gz')).map((e) => e.name)).toEqual(['Report Exported']);
  });

  it('drops repeated messageIds from the same source', async () => {
    const msg = { type: 'track', userId: 'user-dup', event: 'Signed Up', messageId: 'retry-1', timestamp: ago(3) };
    for (let i = 0; i < 3; i++) expect((await h.segment('track', msg, { basic: server.writeKey })).statusCode).toBe(200);
    expect(await events('user-dup')).toHaveLength(1);
  });

  it('serves analytics-next CDN settings that point delivery at Opsvorn', async () => {
    const res = await h.opsvorn.app.inject({ method: 'GET', url: `/segment/v1/projects/${browser.writeKey}/settings` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.json().integrations['Segment.io']).toMatchObject({ apiKey: browser.writeKey, apiHost: 'opsvorn.test/segment/v1', protocol: 'http' });
    expect(res.json().metrics.sampleRate).toBe(0);
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/segment/v1/projects/vwk_unknown/settings' })).statusCode).toBe(404);
  });

  it('answers CORS preflights', async () => {
    const res = await h.opsvorn.app.inject({
      method: 'OPTIONS',
      url: '/segment/v1/t',
      headers: { origin: SHOP, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(SHOP);
    expect(res.headers['access-control-allow-headers']).toContain('authorization');
  });

  it('rejects missing and unknown keys, disabled sources, foreign origins and invalid messages', async () => {
    const track = { type: 'track', userId: 'u', event: 'X' };
    const missing = await h.segment('track', track);
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toMatchObject({ success: false });
    expect((await h.segment('track', track, { basic: 'vwk_not-a-real-key' })).statusCode).toBe(401);
    expect((await h.segment('track', { ...track, writeKey: browser.writeKey }, { headers: { origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect((await h.segment('track', { type: 'track', event: 'No ids' }, { basic: server.writeKey })).statusCode).toBe(400);
    expect((await h.segment('track', '{not json', { basic: server.writeKey })).statusCode).toBe(400);
    expect((await h.segment('alias', { type: 'alias', userId: 'u' }, { basic: server.writeKey })).statusCode).toBe(400);
    expect((await h.segment('nope', track, { basic: server.writeKey })).statusCode).toBe(404);
    const huge = JSON.stringify({ ...track, properties: { blob: 'x'.repeat(1_100_000) } });
    expect((await h.segment('track', huge, { basic: server.writeKey })).statusCode).toBe(413);

    const off = await h.createSource({ name: 'Old app', kind: 'mobile' });
    await h.api('PATCH', `/analytics/sources/${off.id}`, { enabled: false });
    expect((await h.segment('track', track, { basic: off.writeKey })).statusCode).toBe(403);
  });

  it('rotates write keys', async () => {
    const src = await h.createSource({ name: 'Rotating' });
    const rotated = await h.api<AnalyticsSource>('POST', `/analytics/sources/${src.id}/rotate`);
    expect(rotated.writeKey).not.toBe(src.writeKey);
    expect((await h.segment('track', { type: 'track', userId: 'r', event: 'X' }, { basic: src.writeKey })).statusCode).toBe(401);
    expect((await h.segment('track', { type: 'track', userId: 'r', event: 'X' }, { basic: rotated.writeKey })).statusCode).toBe(200);
  });
});

describe('ingest keys and the native endpoint', () => {
  it('accepts an ingest key on the Segment API and the native endpoint', async () => {
    const { token } = await h.api<{ token: string }>('POST', '/ingest-keys', { name: 'Backend' });
    expect((await h.segment('track', { type: 'track', userId: 'user-ik', event: 'Invoice Paid' }, { basic: token })).statusCode).toBe(200);

    const native = await h.opsvorn.app.inject({
      method: 'POST',
      url: '/api/v1/analytics/events',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify([
        { userId: 'user-ik', event: 'Invoice Sent', properties: { amount: 90 } },
        { type: 'identify', userId: 'user-ik', traits: { plan: 'enterprise' } },
        { event: 'Missing ids' },
      ]),
    });
    expect(native.statusCode).toBe(200);
    expect(native.json()).toMatchObject({ success: true, accepted: 2, stored: 1, duplicates: 0 });
    expect(native.json().errors).toHaveLength(1);
    expect((await events('user-ik')).map((e) => e.name).sort()).toEqual(['Invoice Paid', 'Invoice Sent']);
    expect((await profile('user-ik')).plan).toBe('enterprise');
  });

  it('requires a key or a responder session', async () => {
    const res = await h.opsvorn.app.inject({ method: 'POST', url: '/api/v1/analytics/events', payload: { userId: 'x', event: 'X' } });
    expect(res.statusCode).toBe(401);
    const viewer = await h.addUser('Vera', 'viewer');
    const asViewer = await h.opsvorn.app.inject({ method: 'POST', url: '/api/v1/analytics/events', headers: { cookie: viewer.cookie }, payload: { userId: 'x', event: 'X' } });
    expect(asViewer.statusCode).toBe(403);
  });
});

describe('rate limiting', () => {
  it('answers 429 with retry-after once a source exceeds its budget', async () => {
    const prev = process.env.OPSVORN_ANALYTICS_RATE_LIMIT;
    process.env.OPSVORN_ANALYTICS_RATE_LIMIT = '1';
    const limited = await bootAnalytics();
    try {
      const src = await limited.createSource({ name: 'Chatty' });
      const batch = (n: number) => ({ batch: Array.from({ length: n }, (_, i) => ({ type: 'track', userId: `u${i}`, event: 'Ping' })) });
      expect((await limited.segment('batch', batch(10), { basic: src.writeKey })).statusCode).toBe(200);
      const res = await limited.segment('batch', batch(5), { basic: src.writeKey });
      expect(res.statusCode).toBe(429);
      expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      if (prev === undefined) delete process.env.OPSVORN_ANALYTICS_RATE_LIMIT;
      else process.env.OPSVORN_ANALYTICS_RATE_LIMIT = prev;
      await limited.close();
    }
  });
});
