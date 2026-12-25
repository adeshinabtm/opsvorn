// Session replay end to end: the public intake (recorder delivery, CORS, client tokens, encodings,
// limits, the privacy floor, settings and sampling), the API behind the player and the RUM pages
// (list, filters, sorts, detail, segment paging, lookups, heatmaps, deletion, settings) and retention.
import { randomBytes, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  ReplayHeatmap,
  ReplayHeatmapView,
  ReplayLookup,
  ReplayRecord,
  ReplaySegmentsResponse,
  ReplaySessionDetail,
  ReplaySessionList,
  ReplaySettings,
} from '../src/shared/replay';
import type { RumApp } from '../src/shared/rum';
import { ingestReplaySegment } from '../src/telemetry/replay/ingest';
import { replaySegments } from '../src/telemetry/replay/query';
import { pruneReplays } from '../src/telemetry/replay/retention';
import { replayRecorder } from '../src/telemetry/replay/sdk';
import { rumAppByToken } from '../src/telemetry/rum/apps';
import { batch, bootRum, type Json, newSessionId, newViewId, page, type RumHarness, UA } from './rum-helpers';

const DAY = 86_400_000;
/** Request headers of a page on the shop's origin. */
const SHOP = { origin: 'https://shop.test', 'user-agent': UA.chromeMac };

let h: RumHarness;
let shop: RumApp;

beforeAll(async () => {
  h = await bootRum();
  shop = await h.createApp({ name: 'Shop', service: 'shop-web', allowedOrigins: ['https://shop.test', 'https://*.shop.test'] });
});

afterAll(async () => {
  await h?.close();
});

// ------------------------------------------------------------------ recordings

/** One recorder instance (page load) of a session; each `seg` call is the next segment. */
function recording(session = newSessionId(), o: { url?: string; privacy?: string; name?: string; w?: number; h?: number } = {}) {
  const view = newViewId();
  const pageId = `pg${randomBytes(4).toString('hex')}`;
  let seq = 0;
  return {
    session,
    view,
    page: pageId,
    seg: (records: Json[], extra: Json = {}): Json => ({
      v: 1,
      session,
      view,
      page: pageId,
      seq: seq++,
      url: o.url ?? 'https://shop.test/checkout',
      ...(o.name ? { name: o.name } : {}),
      w: o.w ?? 1280,
      h: o.h ?? 800,
      privacy: o.privacy ?? 'mask-user-input',
      sdk: 'opsvorn-replay-js/test',
      records,
      ...extra,
    }),
  };
}

/** The meta record and full snapshot of a small checkout page. */
function start(t: number, o: { href?: string; w?: number; h?: number; dh?: number; text?: string } = {}): Json[] {
  return [
    { t, k: 'meta', href: o.href ?? 'https://shop.test/checkout', w: o.w ?? 1280, h: o.h ?? 800, dh: o.dh ?? 3000 },
    {
      t,
      k: 'full',
      sx: 0,
      sy: 0,
      node: {
        id: 1,
        ty: 0,
        c: [
          { id: 2, ty: 1, n: 'html' },
          {
            id: 3,
            ty: 2,
            n: 'html',
            a: { lang: 'en' },
            c: [
              { id: 4, ty: 2, n: 'head', a: {}, c: [{ id: 5, ty: 2, n: 'style', a: { _css: 'body { margin: 0 }' }, c: [] }] },
              {
                id: 6,
                ty: 2,
                n: 'body',
                a: {},
                c: [
                  { id: 7, ty: 2, n: 'h1', a: { title: 'Checkout for Ada' }, c: [{ id: 8, ty: 3, x: o.text ?? 'Hello Ada' }] },
                  { id: 9, ty: 2, n: 'input', a: { type: 'text', name: 'name', value: 'Ada Lovelace' }, c: [] },
                  { id: 10, ty: 2, n: 'img', a: { src: 'https://shop.test/ada.png', alt: 'Ada portrait' }, c: [] },
                  { id: 11, ty: 2, n: 'button', a: { id: 'pay', onclick: 'pay()' }, c: [{ id: 12, ty: 3, x: 'Pay 4111 1111 1111 1111' }] },
                ],
              },
            ],
          },
        ],
      },
    },
  ];
}

const click = (t: number, x: number, y: number, o: { id?: number; tg?: string; kind?: 'click' | 'dead'; sy?: number } = {}): Json => ({
  t,
  k: o.kind ?? 'click',
  id: o.id ?? 11,
  x,
  y,
  px: x,
  py: y + (o.sy ?? 0),
  tg: o.tg ?? 'button#pay',
});
const scroll = (t: number, y: number, dh = 3000): Json => ({ t, k: 'scroll', id: 1, x: 0, y, dh });
const move = (t: number): Json => ({ t, k: 'move', p: [[10, 10, 0]] });

function nodeById(root: Json | undefined, id: number): Json | undefined {
  if (!root) return undefined;
  if (root.id === id) return root;
  for (const c of [...((root.c as Json[] | undefined) ?? []), ...(root.sr ? [root.sr as Json] : [])]) {
    const found = nodeById(c, id);
    if (found) return found;
  }
  return undefined;
}

interface PostOptions {
  headers?: Record<string, string>;
  gzip?: boolean;
  contentType?: string;
  viaHeader?: boolean;
}

/** Posts a segment the way the recorder does: gzip without a Content-Type, or a text/plain beacon. */
function post(token: string | null, payload: unknown, o: PostOptions = {}, harness = h) {
  const raw = Buffer.isBuffer(payload) || typeof payload === 'string' ? payload : JSON.stringify(payload);
  const query = token && !o.viaHeader ? `?token=${encodeURIComponent(token)}` : '';
  return harness.opsvorn.app.inject({
    method: 'POST',
    url: `/rum/v1/replay${query}`,
    payload: o.gzip ? gzipSync(raw) : raw,
    headers: {
      ...SHOP,
      ...(o.contentType ? { 'content-type': o.contentType } : {}),
      ...(token && o.viaHeader ? { 'x-opsvorn-rum-token': token } : {}),
      ...o.headers,
    },
  });
}

const detailOf = (id: string) => h.api<ReplaySessionDetail>('GET', `/replay/sessions/${id}`);
const recordsOf = async (id: string): Promise<ReplayRecord[]> =>
  (await h.api<ReplaySegmentsResponse>('GET', `/replay/sessions/${id}/segments`)).segments.flatMap((s) => s.records);

// ------------------------------------------------------------------ intake

describe('recorder delivery', () => {
  it('serves the minified recorder with cache validators and without its test hooks', async () => {
    const rec = replayRecorder();
    const res = await h.opsvorn.app.inject({ method: 'GET', url: '/rum/v1/replay.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': 'text/javascript; charset=utf-8',
      etag: rec.etag,
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
    });
    expect(res.headers['cache-control']).toContain('max-age=3600');
    expect(res.body).toBe(rec.js);
    expect(res.body).not.toContain('_internal');
    expect(rec.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(rec.bytes).toBeLessThan(48 * 1024);

    const cached = await h.opsvorn.app.inject({ method: 'GET', url: '/rum/v1/replay.js', headers: { 'if-none-match': `W/${rec.etag}` } });
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe('');
  });
});

describe('intake', () => {
  it('answers preflights from allowed origins only', async () => {
    const preflight = (origin: string) =>
      h.opsvorn.app.inject({
        method: 'OPTIONS',
        url: `/rum/v1/replay?token=${shop.clientToken}`,
        headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
      });
    const ok = await preflight('https://eu.shop.test');
    expect(ok.statusCode).toBe(204);
    expect(ok.headers).toMatchObject({
      'access-control-allow-origin': 'https://eu.shop.test',
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-max-age': '86400',
      vary: 'Origin',
    });
    const evil = await preflight('https://evilshop.test');
    expect(evil.statusCode).toBe(204);
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('requires a valid client token and an allowed origin, and tells the recorder to stop otherwise', async () => {
    const r = recording();
    const t = Date.now() - 5000;
    let res = await post(null, r.seg(start(t)));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ stop: true, error: expect.stringContaining('Missing client token') });
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.test');

    res = await post('rum_not_a_token', r.seg(start(t)));
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Invalid or revoked client token', stop: true });

    res = await post(shop.clientToken, r.seg(start(t)), { headers: { origin: 'https://evil.test' } });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ stop: true });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();

    res = await post(shop.clientToken, r.seg(start(t)), { viaHeader: true });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ ok: true, stored: true });
  });

  it('stores gzip segments sent without a content type and text/plain beacons, once each', async () => {
    const r = recording();
    const t0 = Date.now() - 20_000;
    let res = await post(shop.clientToken, r.seg([...start(t0), move(t0 + 500)]), { gzip: true });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ ok: true, stored: true });

    const second = r.seg([click(t0 + 1000, 100, 200)]);
    res = await post(shop.clientToken, second, { contentType: 'text/plain;charset=UTF-8' });
    expect(res.json()).toEqual({ ok: true, stored: true });
    // A retried request is acknowledged without being stored twice.
    res = await post(shop.clientToken, second, { contentType: 'text/plain;charset=UTF-8' });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ ok: true, stored: false, reason: 'duplicate' });

    const { replay, segments } = await detailOf(r.session);
    expect(replay).toMatchObject({
      appId: shop.id,
      appName: 'Shop',
      sessionId: r.session,
      durationMs: 1000,
      live: true,
      segmentCount: 2,
      recordCount: 4,
      viewCount: 1,
      clickCount: 1,
      firstUrl: 'https://shop.test/checkout',
      viewport: { w: 1280, h: 800 },
      privacy: 'mask-user-input',
      sdkVersion: 'opsvorn-replay-js/test',
    });
    expect(segments.map((s) => [s.seq, s.hasFull, s.route, s.records])).toEqual([
      [0, true, '/checkout', 3],
      [1, false, '/checkout', 1],
    ]);
    expect((await recordsOf(r.session)).map((x) => x.k)).toEqual(['meta', 'full', 'move', 'click']);
  });

  it('corrects the client clock from sent_at', async () => {
    const r = recording();
    const now = Date.now();
    const behind = 3 * 3600_000;
    const res = await post(shop.clientToken, r.seg([...start(now - behind - 4000), move(now - behind - 3000)], { sent_at: now - behind }));
    expect(res.json()).toEqual({ ok: true, stored: true });
    const { replay } = await detailOf(r.session);
    expect(Math.abs(Date.parse(replay.startedAt) - (now - 4000))).toBeLessThan(2000);
    expect(replay.durationMs).toBe(1000);
  });

  it('rejects malformed segments and ignores stale ones', async () => {
    const r = recording();
    const t = Date.now() - 5000;
    const cases: Array<[unknown, number, RegExp]> = [
      ['', 400, /^Request body is empty$/],
      ['{"v":', 400, /^Invalid JSON/],
      [{ ...r.seg(start(t)), v: 2 }, 400, /^Invalid segment: v: /],
      [{ ...r.seg(start(t)), session: 'no' }, 400, /^Invalid segment: session: invalid session id$/],
      [r.seg([{ t, k: 'nope' }, { k: 'meta' }]), 400, /^Invalid segment: no valid records$/],
    ];
    for (const [body, status, error] of cases) {
      const res = await post(shop.clientToken, body, { contentType: 'text/plain' });
      expect(res.statusCode, String(error)).toBe(status);
      expect(res.json().error).toMatch(error);
      expect(res.json().stop).toBeUndefined();
    }
    const stale = await post(shop.clientToken, r.seg(start(Date.now() - 7 * 3600_000)));
    expect(stale.statusCode).toBe(202);
    expect(stale.json()).toEqual({ ok: true, stored: false, reason: 'Segment is too old' });

    // Malformed records are dropped and counted; the rest of the segment is kept.
    const partial = await post(shop.clientToken, r.seg([...start(t), { t, k: 'click', id: 'x' }, { t, k: 'log', l: 'info', m: 'hi' }]));
    expect(partial.json()).toEqual({ ok: true, stored: true, dropped: 2 });
  });

  it('limits body sizes, before and after decompression', async () => {
    let res = await post(shop.clientToken, 'x'.repeat(2 * 1024 * 1024 + 1), { contentType: 'text/plain' });
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('Request body exceeds 2048 KB');
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.test');

    res = await post(shop.clientToken, gzipSync(Buffer.alloc(17 * 1024 * 1024, 0x20)));
    expect(res.statusCode).toBe(413);
    expect(res.json().error).toBe('Decompressed body exceeds 16 MB');
  });

  it('enforces the minimum privacy level and scrubs card numbers', async () => {
    const app = await h.createApp({ name: 'Private shop', service: 'private-web' });
    const t0 = Date.now() - 10_000;
    const loose = recording(undefined, { privacy: 'allow' });
    let res = await post(
      app.clientToken,
      loose.seg([
        ...start(t0),
        { t: t0 + 100, k: 'input', id: 9, v: 'Ada Byron' },
        { t: t0 + 150, k: 'input', id: 13, c: true },
        { t: t0 + 200, k: 'mut', at: [{ id: 9, a: { value: 'typed', onclick: 'x()' } }], tx: [{ id: 8, x: 'Card 4111111111111111' }] },
        { t: t0 + 300, k: 'log', l: 'error', m: 'Payment failed for 4111 1111 1111 1111' },
      ]),
    );
    // The checkbox state is form input: dropped under the default `mask-user-input` floor.
    expect(res.json()).toEqual({ ok: true, stored: true, dropped: 1 });
    let records = await recordsOf(loose.session);
    let full = records.find((x) => x.k === 'full') as Json;
    expect(nodeById(full.node, 9)?.a).toEqual({ type: 'text', name: 'name', value: '************' });
    expect(nodeById(full.node, 8)?.x).toBe('Hello Ada');
    expect(nodeById(full.node, 7)?.a).toEqual({ title: 'Checkout for Ada' });
    expect(nodeById(full.node, 11)?.a).toEqual({ id: 'pay' });
    expect(nodeById(full.node, 12)?.x).toBe('Pay **** **** **** ****');
    expect(records.find((x) => x.k === 'input')).toMatchObject({ v: '*********' });
    expect(records.find((x) => x.k === 'mut')).toMatchObject({ at: [{ id: 9, a: { value: '*****' } }], tx: [{ id: 8, x: 'Card ****************' }] });
    expect(records.find((x) => x.k === 'log')).toMatchObject({ m: 'Payment failed for **** **** **** ****' });
    expect((await detailOf(loose.session)).replay).toMatchObject({ privacy: 'mask-user-input', inputCount: 1, consoleErrorCount: 1 });

    await h.api('PUT', `/replay/settings/${app.id}`, { minPrivacy: 'mask' });
    const strict = recording();
    res = await post(app.clientToken, strict.seg([...start(t0), { t: t0 + 100, k: 'log', l: 'warn', m: 'Slow cart' }]));
    expect(res.json()).toEqual({ ok: true, stored: true });
    records = await recordsOf(strict.session);
    full = records.find((x) => x.k === 'full') as Json;
    expect(nodeById(full.node, 8)?.x).toBe('xxxxx xxx');
    expect(nodeById(full.node, 7)?.a).toEqual({ title: 'xxxxxxxx xxx xxx' });
    expect(nodeById(full.node, 9)?.a.value).toBe('xxx xxxxxxxx');
    expect(nodeById(full.node, 10)?.a).toEqual({ alt: 'xxx xxxxxxxx' });
    expect(nodeById(full.node, 5)?.a).toEqual({ _css: 'body { margin: 0 }' });
    expect(records.find((x) => x.k === 'log')).toMatchObject({ m: 'xxxx xxxx' });
    expect((await detailOf(strict.session)).replay.privacy).toBe('mask');
  });

  it('rounds and clamps coordinates', async () => {
    const r = recording();
    const t = Date.now() - 3000;
    const [meta, full] = start(t);
    const res = await post(shop.clientToken, {
      ...r.seg([
        { ...meta, w: 1280.4, h: 799.6, dh: 2999.5 },
        { ...full, sx: undefined, sy: 'top' },
        { t: t + 10, k: 'scroll', id: 1, x: 0, y: 100.5, dh: 1e12 },
        { t: t + 20, k: 'click', id: 11, x: 10.6, y: 20.2, px: 1e12, py: 120.7, tg: 'b'.repeat(300) },
      ]),
      w: 1280.2,
    });
    expect(res.json()).toEqual({ ok: true, stored: true });
    const records = await recordsOf(r.session);
    expect((records as Json[]).map(({ t: _t, ...x }) => (x.k === 'full' ? { k: x.k, sx: x.sx, sy: x.sy } : x))).toEqual([
      { k: 'meta', href: 'https://shop.test/checkout', w: 1280, h: 800, dh: 3000 },
      { k: 'full', sx: 0, sy: 0 },
      { k: 'scroll', id: 1, x: 0, y: 101, dh: 10_000_000 },
      { k: 'click', id: 11, x: 11, y: 20, px: 10_000_000, py: 121, tg: 'b'.repeat(200) },
    ]);
    expect((await detailOf(r.session)).replay.viewport).toEqual({ w: 1280, h: 800 });
  });

  it('applies the application settings: off, sampling, synthetic checks and the session size cap', async () => {
    const app = await h.createApp({ name: 'Sampled shop', service: 'sampled-web' });
    const t = Date.now() - 5000;
    await h.api('PUT', `/replay/settings/${app.id}`, { sampleRate: 0 });
    let res = await post(app.clientToken, recording().seg(start(t)));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ ok: true, stored: false, stop: true, reason: 'Session not sampled for replay' });

    const check = recording();
    res = await post(app.clientToken, check.seg(start(t)), { headers: { 'user-agent': UA.synthetics } });
    expect(res.json()).toEqual({ ok: true, stored: true });

    // Sessions the RUM application samples out are never recorded either.
    const rumSampled = await h.createApp({ name: 'RUM sampled', service: 'rum-sampled-web', sessionSampleRate: 0 });
    res = await post(rumSampled.clientToken, recording().seg(start(t)));
    expect(res.json()).toMatchObject({ stored: false, stop: true });

    const saved = await h.api<ReplaySettings>('PUT', `/replay/settings/${app.id}`, { enabled: false, sampleRate: 100 });
    expect(saved).toMatchObject({ appId: app.id, appName: 'Sampled shop', enabled: false, sampleRate: 100, minPrivacy: 'mask-user-input' });
    res = await post(app.clientToken, recording().seg(start(t)), { headers: { 'user-agent': UA.synthetics } });
    expect(res.json()).toEqual({ ok: true, stored: false, stop: true, reason: 'Session replay is disabled for this application' });
    await h.api('PUT', `/replay/settings/${app.id}`, { enabled: true });

    await h.opsvorn.ctx.db.execute(sql`update replay_sessions set bytes = ${64 * 1024 * 1024} where session_id = ${check.session}`);
    res = await post(app.clientToken, check.seg([move(t + 100)]), { headers: { 'user-agent': UA.synthetics } });
    expect(res.json()).toEqual({ ok: true, stored: false, stop: true, reason: 'Session exceeds 64 MB of recording' });
  });
});

describe('intake rate limit', () => {
  it('limits each application to OPSVORN_REPLAY_RATE_LIMIT_KB of recording per second', async () => {
    const previous = process.env.OPSVORN_REPLAY_RATE_LIMIT_KB;
    process.env.OPSVORN_REPLAY_RATE_LIMIT_KB = '1';
    const slow = await bootRum();
    try {
      const a = await slow.createApp({ name: 'Throttled', service: 'throttled-web' });
      const b = await slow.createApp({ name: 'Other', service: 'other-web' });
      const t = Date.now() - 5000;
      const big = () => recording().seg(start(t, { text: 'lorem ipsum '.repeat(1200) }));
      let res = await post(a.clientToken, big(), {}, slow);
      expect(res.json()).toEqual({ ok: true, stored: true });
      res = await post(a.clientToken, big(), {}, slow);
      expect(res.statusCode).toBe(429);
      expect(res.json().error).toBe('Rate limit exceeded: at most 1 KB of recording per second per application');
      const wait = Number(res.headers['retry-after']);
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(10);
      expect(res.headers['access-control-allow-origin']).toBe('https://shop.test');
      expect((await post(b.clientToken, big(), {}, slow)).statusCode).toBe(202);
    } finally {
      await slow.close();
      if (previous === undefined) delete process.env.OPSVORN_REPLAY_RATE_LIMIT_KB;
      else process.env.OPSVORN_REPLAY_RATE_LIMIT_KB = previous;
    }
  });
});

// ------------------------------------------------------------------ API

describe('replay API', () => {
  let app: RumApp;
  let now: number;
  // A: desktop, signed-in user, RUM errors, rage and dead clicks, two views.
  // B: iPhone, console error, scrolled to the bottom, still live.
  // C: no RUM session, form input only, the longest.
  // D: no full snapshot yet (not playable).
  const A = recording(undefined, { url: 'https://shop.test/checkout' });
  const B = recording(undefined, { url: 'https://shop.test/checkout', w: 390, h: 844 });
  const C = recording(undefined, { url: 'https://shop.test/cart' });
  const D = recording();
  let A2: ReturnType<typeof recording>;
  let viewer: { id: string; cookie: string };

  const list = (query: string) => h.api<ReplaySessionList>('GET', `/replay/sessions?app=${app.id}&${query}`);
  const ids = (l: ReplaySessionList) => l.replays.map((r) => r.sessionId);

  beforeAll(async () => {
    app = await h.createApp({ name: 'Replay shop', service: 'replay-web', env: 'prod' });
    viewer = await h.addUser('Vera', 'viewer');
    now = Date.now();
    const ok = async (res: Promise<{ json(): Json }>) => expect((await res).json()).toMatchObject({ ok: true, stored: true });

    // C: 200 s to 140 s ago.
    const c0 = now - 200_000;
    await ok(post(app.clientToken, C.seg([...start(c0, { href: 'https://shop.test/cart' }), { t: c0 + 1000, k: 'input', id: 9, v: 'Ada' }, { t: c0 + 2000, k: 'input', id: 9, v: 'Ada L' }, move(c0 + 60_000)])));

    // A: 120 s to 90 s ago, then a second view.
    const a0 = now - 120_000;
    const pa = page(A.session, 'https://shop.test/checkout', { viewId: A.view });
    await h.ingest(
      app,
      batch([pa.view(a0), pa.error(a0 + 5000, { message: 'Payment failed', type: 'TypeError' }), pa.error(a0 + 6000, { message: 'Retry failed', type: 'TypeError' })], {
        user: { id: 'u-ada', name: 'Ada Lovelace', email: 'ada@example.com' },
        version: '2.0.0',
      }),
      { userAgent: UA.chromeMac, country: 'DE' },
    );
    await ok(
      post(
        app.clientToken,
        A.seg([
          ...start(a0),
          { t: a0 + 500, k: 'mut', tx: [{ id: 8, x: 'Paying…' }] },
          click(a0 + 1000, 640, 500),
          click(a0 + 1300, 641, 501),
          click(a0 + 1600, 642, 502),
          click(a0 + 3000, 100, 60, { id: 7, tg: 'h1', kind: 'dead' }),
          scroll(a0 + 4000, 1400),
          move(a0 + 20_000),
        ]),
      ),
    );
    A2 = recording(A.session, { url: 'https://shop.test/thanks' });
    await ok(post(app.clientToken, A2.seg([...start(a0 + 25_000, { href: 'https://shop.test/thanks' }), move(a0 + 30_000)])));

    // B: 50 s to 45 s ago, on an iPhone.
    const b0 = now - 50_000;
    const pb = page(B.session, 'https://shop.test/checkout', { viewId: B.view });
    await h.ingest(app, batch([pb.view(b0)]), { userAgent: UA.safariIphone });
    await ok(
      post(
        app.clientToken,
        B.seg([
          ...start(b0, { w: 390, h: 844 }),
          { t: b0 + 500, k: 'mut', at: [{ id: 11, a: { class: 'busy' } }] },
          click(b0 + 1000, 195, 700),
          scroll(b0 + 2000, 2156),
          { t: b0 + 3000, k: 'log', l: 'error', m: 'Uncaught TypeError: x is undefined' },
          move(b0 + 5000),
        ]),
        { headers: { 'user-agent': UA.safariIphone } },
      ),
    );

    // D: mutations only.
    await ok(post(app.clientToken, D.seg([{ t: now - 30_000, k: 'mut', tx: [{ id: 8, x: 'later' }] }])));
  });

  it('lists playable sessions with their RUM context and stats', async () => {
    const all = await list('');
    expect(ids(all)).toEqual([B.session, A.session, C.session]);
    expect(all.total).toBe(3);
    expect(all.stats).toMatchObject({ sessions: 3, withErrors: 2, frustrated: 1, avgDurationMs: Math.round((60_000 + 30_000 + 5000) / 3) });
    expect(all.stats.bytes).toBeGreaterThan(0);

    const [b, a, c] = all.replays;
    expect(a).toMatchObject({
      appName: 'Replay shop',
      durationMs: 30_000,
      live: false,
      segmentCount: 2,
      viewCount: 2,
      clickCount: 3,
      deadClickCount: 1,
      rageClickCount: 1,
      errorCount: 2,
      frustrationCount: 2,
      browser: 'Chrome',
      device: 'desktop',
      country: 'DE',
      version: '2.0.0',
      user: { id: 'u-ada', name: 'Ada Lovelace', email: 'ada@example.com' },
    });
    expect(b).toMatchObject({ live: true, durationMs: 5000, browser: 'Safari', os: 'iOS', device: 'mobile', consoleErrorCount: 1, errorCount: 1, viewport: { w: 390, h: 844 } });
    expect(c).toMatchObject({ durationMs: 60_000, inputCount: 2, browser: null, user: { id: null, name: null, email: null }, firstUrl: 'https://shop.test/cart' });
  });

  it('filters and sorts', async () => {
    const cases: Array<[string, string[]]> = [
      ['sort=oldest', [C.session, A.session, B.session]],
      ['sort=duration', [C.session, A.session, B.session]],
      ['sort=errors', [A.session, B.session, C.session]],
      ['sort=frustration', [A.session, B.session, C.session]],
      ['sort=activity', [A.session, C.session, B.session]],
      ['hasErrors=true', [B.session, A.session]],
      ['hasFrustration=1', [A.session]],
      ['minDurationMs=20000', [A.session, C.session]],
      ['maxDurationMs=10000', [B.session]],
      ['device=mobile', [B.session]],
      ['browser=Chrome', [A.session]],
      ['country=de', [A.session]],
      ['route=/thanks', [A.session]],
      ['view=/thanks', [A.session]],
      ['version=2.0.0', [A.session]],
      ['env=staging', []],
      ['synthetics=only', []],
      ['synthetics=include', [B.session, A.session, C.session]],
      ['query=ada%40example', [A.session]],
      ['query=cart', [C.session]],
      [`query=${C.session}`, [C.session]],
      [`from=${now - 100_000}`, [B.session, A.session]],
      [`to=${now - 130_000}`, [C.session]],
      ['limit=1&offset=1', [A.session]],
      ['hasErrors=&device=', [B.session, A.session, C.session]],
    ];
    for (const [query, expected] of cases) expect(ids(await list(query)), query).toEqual(expected);
    expect((await list('limit=1')).total).toBe(3);

    for (const bad of [`from=${now}&to=${now - 1}`, 'sort=random', 'limit=0', 'app=not-a-uuid', 'hasErrors=maybe', 'synthetics=all']) {
      expect((await h.apiRaw('GET', `/replay/sessions?${bad}`)).statusCode, bad).toBe(400);
    }
  });

  it('returns one session with its segments, and pages through their records', async () => {
    const { replay, segments } = await detailOf(A.session);
    expect(replay.sessionId).toBe(A.session);
    expect(segments.map((s) => [s.viewId, s.route, s.hasFull])).toEqual([
      [A.view, '/checkout', true],
      [A2.view, '/thanks', true],
    ]);
    expect((await h.api<ReplaySessionDetail>('GET', `/replay/sessions/${A.session}?app=${app.id}`)).replay.appId).toBe(app.id);
    expect((await h.apiRaw('GET', `/replay/sessions/${A.session}?app=${shop.id}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', `/replay/sessions/${newSessionId()}`)).statusCode).toBe(404);
    expect((await h.apiRaw('GET', '/replay/sessions/not%20an%20id')).statusCode).toBe(400);
    expect((await h.apiRaw('GET', `/replay/sessions/${D.session}`)).statusCode).toBe(200);

    const first = await replaySegments(h.opsvorn.ctx, app.id, A.session, null, 1);
    expect(first.segments.map((s) => s.viewId)).toEqual([A.view]);
    expect(first.next).toMatch(/^\d+~pg[0-9a-f]{8}~0$/);
    const rest = await h.api<ReplaySegmentsResponse>('GET', `/replay/sessions/${A.session}/segments?cursor=${encodeURIComponent(first.next!)}`);
    expect(rest.segments.map((s) => [s.viewId, s.url, s.records.map((r) => r.k)])).toEqual([[A2.view, 'https://shop.test/thanks', ['meta', 'full', 'move']]]);
    expect(rest.next).toBeNull();
    const whole = await h.api<ReplaySegmentsResponse>('GET', `/replay/sessions/${A.session}/segments?app=${app.id}`);
    expect(whole.segments).toHaveLength(2);
    expect(whole.next).toBeNull();
    expect((await h.apiRaw('GET', `/replay/sessions/${A.session}/segments?cursor=nope`)).statusCode).toBe(400);
  });

  it('looks sessions up for the RUM pages', async () => {
    const unknown = newSessionId();
    const found = await h.api<ReplayLookup>('GET', `/replay/lookup?sessions=${[A.session, B.session, D.session, unknown].join(',')}`);
    expect(Object.keys(found.replays).sort()).toEqual([A.session, B.session].sort());
    expect(found.replays[A.session]).toMatchObject({ appId: app.id, durationMs: 30_000 });
    expect((await h.api<ReplayLookup>('GET', `/replay/lookup?app=${shop.id}&sessions=${A.session}`)).replays).toEqual({});
    expect((await h.apiRaw('GET', '/replay/lookup?sessions=a,b')).statusCode).toBe(400);
  });

  it('builds click and scroll heatmaps per route', async () => {
    const { views } = await h.api<{ views: ReplayHeatmapView[] }>('GET', `/replay/heatmaps?app=${app.id}`);
    expect(views).toEqual([
      { route: '/checkout', clicks: 4, deadClicks: 1, rageClicks: 1, sessions: 2 },
      { route: '/cart', clicks: 0, deadClicks: 0, rageClicks: 0, sessions: 1 },
      { route: '/thanks', clicks: 0, deadClicks: 0, rageClicks: 0, sessions: 1 },
    ]);

    const map = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${app.id}&route=${encodeURIComponent('/checkout')}`);
    expect(map.sessions).toBe(2);
    expect(map.points).toHaveLength(6);
    expect(map.points.filter((p) => p.kind === 'rage')).toEqual([{ x: 642, y: 502, vw: 1280, kind: 'rage', target: 'button#pay' }]);
    expect(map.points.filter((p) => p.kind === 'dead')).toEqual([{ x: 100, y: 60, vw: 1280, kind: 'dead', target: 'h1' }]);
    expect(map.targets).toEqual([
      { target: 'button#pay', clicks: 4, dead: 0, rage: 1 },
      { target: 'h1', clicks: 0, dead: 1, rage: 0 },
    ]);
    // A reached 2200 of 3000 px, B the bottom.
    expect(map.scrollReach).toEqual([100, 100, 100, 100, 100, 100, 100, 50, 50, 50]);
    // Of the latest visits, the one with the most clicks on the page (A rather than the newer B), up to its first click, without the pointer.
    expect(map.background).toMatchObject({ sessionId: A.session, width: 1280, height: 800, url: 'https://shop.test/checkout' });
    expect(map.background!.records.map((r) => r.k)).toEqual(['meta', 'full', 'mut']);
    expect(map.background!.at).toBe(map.background!.records[2]!.t);

    const mobile = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${app.id}&route=/checkout&device=mobile`);
    expect(mobile).toMatchObject({ device: 'mobile', sessions: 1, scrollReach: Array(10).fill(100) });
    expect(mobile.background).toMatchObject({ sessionId: B.session, width: 390, height: 844 });
    expect(mobile.points).toEqual([{ x: 195, y: 700, vw: 390, kind: 'click', target: 'button#pay' }]);
    const none = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${app.id}&route=/nowhere`);
    expect(none).toMatchObject({ points: [], targets: [], sessions: 0, background: null, scrollReach: Array(10).fill(0) });
    expect((await h.apiRaw('GET', `/replay/heatmap?app=${app.id}`)).statusCode).toBe(400);
  });

  it('draws heatmap backgrounds with what rendered after the snapshot, until the first interaction', async () => {
    const split = await h.createApp({ name: 'Split shop', service: 'split-web' });
    const s = recording(undefined, { url: 'https://shop.test/split' });
    const t0 = Date.now() - 40_000;
    const send = async (records: Json[]) => expect((await post(split.clientToken, s.seg(records))).json()).toMatchObject({ ok: true, stored: true });
    // The recorder sends the snapshot on its own; the products arrive in the next segment.
    await send(start(t0, { href: 'https://shop.test/split' }));
    await send([{ t: t0 + 800, k: 'mut', tx: [{ id: 8, x: 'Loaded' }] }, move(t0 + 1200)]);
    await send([{ t: t0 + 5200, k: 'mut', at: [{ id: 11, a: { class: 'ready' } }] }, click(t0 + 6000, 640, 500), { t: t0 + 6100, k: 'mut', tx: [{ id: 8, x: 'Paying…' }] }]);
    await send([{ t: t0 + 9000, k: 'mut', tx: [{ id: 8, x: 'Paid' }] }]);
    const map = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${split.id}&route=/split`);
    expect(map.background!.records.map((r) => [r.k, r.t])).toEqual([
      ['meta', t0],
      ['full', t0],
      ['mut', t0 + 800],
      ['mut', t0 + 5200],
    ]);
    expect(map.background!.at).toBe(t0 + 5200);

    // A browser check's later visit stays out of the points and the background.
    const bot = recording(undefined, { url: 'https://shop.test/split' });
    await h.ingest(split, batch([page(bot.session, 'https://shop.test/split', { viewId: bot.view }).view(t0 + 20_000)], { synthetic: true }), { userAgent: UA.synthetics });
    const botPost = await post(split.clientToken, bot.seg([...start(t0 + 20_000, { href: 'https://shop.test/split' }), click(t0 + 21_000, 20, 30)]), {
      headers: { 'user-agent': UA.synthetics },
    });
    expect(botPost.json()).toMatchObject({ ok: true, stored: true });
    const after = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${split.id}&route=/split`);
    expect(after.points).toEqual([{ x: 640, y: 500, vw: 1280, kind: 'click', target: 'button#pay' }]);
    expect(after.sessions).toBe(1);
    expect(after.background).toMatchObject({ sessionId: s.session, at: t0 + 5200 });
    const { views } = await h.api<{ views: ReplayHeatmapView[] }>('GET', `/replay/heatmaps?app=${split.id}`);
    expect(views).toEqual([{ route: '/split', clicks: 1, deadClicks: 0, rageClicks: 0, sessions: 1 }]);
  });

  it('draws all-device heatmaps on a visit from the device most clicks came from', async () => {
    const mixed = await h.createApp({ name: 'Mixed shop', service: 'mixed-web' });
    const t0 = Date.now() - 60_000;
    const visit = async (at: number, clicks: number, phone = false) => {
      const size = phone ? { w: 390, h: 844 } : {};
      const r = recording(undefined, { url: 'https://shop.test/mixed', ...size });
      const records = [...start(at, { href: 'https://shop.test/mixed', ...size }), ...Array.from({ length: clicks }, (_, i) => click(at + 1000 + i * 2000, 100 + i * 80, 300))];
      const res = await post(mixed.clientToken, r.seg(records), phone ? { headers: { 'user-agent': UA.safariIphone } } : {});
      expect(res.json()).toMatchObject({ ok: true, stored: true });
      return r.session;
    };
    await visit(t0, 2);
    const desktop = await visit(t0 + 10_000, 2);
    const phone = await visit(t0 + 20_000, 3, true);
    // The phone visit has the most clicks, but most clicks came from desktops.
    const all = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${mixed.id}&route=/mixed`);
    expect(all.points).toHaveLength(7);
    expect(all.background).toMatchObject({ sessionId: desktop, width: 1280 });
    const mobile = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${mixed.id}&route=/mixed&device=mobile`);
    expect(mobile.background).toMatchObject({ sessionId: phone, width: 390 });
  });

  it('keeps heatmap backgrounds in recording order when segment clocks disagree', async () => {
    const skewed = await h.createApp({ name: 'Skewed shop', service: 'skewed-web' });
    const s = recording(undefined, { url: 'https://shop.test/skewed' });
    const t0 = Date.now() - 30_000;
    const send = async (records: Json[]) => expect((await post(skewed.clientToken, s.seg(records))).json()).toMatchObject({ ok: true, stored: true });
    await send(start(t0, { href: 'https://shop.test/skewed' }));
    // The page rendered just after the snapshot, but this segment's skew correction puts it 3 ms earlier.
    await send([{ t: t0 - 3, k: 'mut', tx: [{ id: 8, x: 'Your cart' }] }, click(t0 + 2000, 640, 500)]);
    const map = await h.api<ReplayHeatmap>('GET', `/replay/heatmap?app=${skewed.id}&route=/skewed`);
    expect(map.background!.records.map((r) => [r.k, r.t])).toEqual([
      ['meta', t0],
      ['full', t0],
      ['mut', t0],
    ]);
    expect(map.background!.at).toBe(t0);
  });

  it('lets viewers watch, and only admins delete or change settings', async () => {
    const res = await h.apiRaw('GET', `/replay/sessions?app=${app.id}`, undefined, viewer.cookie);
    expect(res.statusCode).toBe(200);
    expect((await h.apiRaw('GET', '/replay/settings', undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('DELETE', `/replay/sessions/${C.session}`, undefined, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('PUT', `/replay/settings/${app.id}`, { enabled: false }, viewer.cookie)).statusCode).toBe(403);
    expect((await h.apiRaw('GET', `/replay/sessions?app=${app.id}`, undefined, '')).statusCode).toBe(401);
  });

  it('validates settings and reports usage', async () => {
    for (const body of [{ sampleRate: 101 }, { minPrivacy: 'hide' }, { enabled: 'yes' }, { retention: 5 }]) {
      expect((await h.apiRaw('PUT', `/replay/settings/${app.id}`, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await h.apiRaw('PUT', `/replay/settings/${randomUUID()}`, { enabled: true })).statusCode).toBe(404);
    const { apps, recorder } = await h.api<{ apps: ReplaySettings[]; recorder: { version: string; bytes: number; url: string } }>('GET', '/replay/settings');
    expect(apps.find((s) => s.appId === app.id)).toMatchObject({
      appName: 'Replay shop',
      enabled: true,
      sampleRate: 100,
      minPrivacy: 'mask-user-input',
      updatedAt: null,
      usage: { sessions: 4, segments: 5 },
    });
    const rec = replayRecorder();
    expect(recorder).toEqual({ version: rec.version, bytes: rec.bytes, url: 'http://opsvorn.test/rum/v1/replay.js' });
  });

  it('deletes a recording', async () => {
    expect(await h.api('DELETE', `/replay/sessions/${C.session}`)).toEqual({ ok: true });
    expect((await h.apiRaw('GET', `/replay/sessions/${C.session}`)).statusCode).toBe(404);
    expect((await h.apiRaw('DELETE', `/replay/sessions/${C.session}`)).statusCode).toBe(404);
    expect(ids(await list(''))).toEqual([B.session, A.session]);
    const { views } = await h.api<{ views: ReplayHeatmapView[] }>('GET', `/replay/heatmaps?app=${app.id}`);
    expect(views.map((v) => v.route)).toEqual(['/checkout', '/thanks']);
  });
});

describe('retention', () => {
  it('prunes recordings older than the retention period', async () => {
    const app = await h.createApp({ name: 'Retention shop', service: 'retention-web' });
    const row = (await rumAppByToken(h.opsvorn.ctx, app.clientToken))!;
    const now = Date.now();
    const old = recording();
    const then = now - 40 * DAY;
    const stored = await ingestReplaySegment(h.opsvorn.ctx, row, old.seg([...start(then), click(then + 500, 10, 10)]), { now: then + 1000, userAgent: UA.chromeMac });
    expect(stored).toEqual({ ok: true, stored: true });
    const fresh = recording();
    await ingestReplaySegment(h.opsvorn.ctx, row, fresh.seg([...start(now - 5000), click(now - 4000, 10, 10)]), { userAgent: UA.chromeMac });

    expect(await pruneReplays(h.opsvorn.ctx, now, { retentionDays: 30 })).toEqual({ segments: 1, interactions: 2, sessions: 1 });
    expect((await h.apiRaw('GET', `/replay/sessions/${old.session}`)).statusCode).toBe(404);
    expect((await detailOf(fresh.session)).segments).toHaveLength(1);
    expect(await pruneReplays(h.opsvorn.ctx, now, { retentionDays: 30 })).toEqual({ segments: 0, interactions: 0, sessions: 0 });
  });
});
