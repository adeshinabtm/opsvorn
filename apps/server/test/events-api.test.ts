// Change events: the Datadog-compatible Events API (auth, body mapping, encodings), listing,
// deletion, retention and the deployment events APM writes on its own.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChangeEvent, ChangeEventList, DatadogEvent } from '../src/shared/insights';
import { recordChangeEvents } from '../src/telemetry/intake/changes';
import { applyEventRetention, scanDeployEvents, writeChangeEvent } from '../src/telemetry/insights/events';
import { bootApm, type Session } from './apm-fixtures';
import { HOUR, MIN, writeTraffic } from './insights-fixtures';

let s: Session;
let token: string;
let viewer: string;
let responder: string;

const post = (body: unknown, headers: Record<string, string> = {}) =>
  s.opsvorn.app.inject({
    method: 'POST',
    url: '/api/v1/events',
    payload: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  });

beforeAll(async () => {
  s = await bootApm();
  token = (await s.ok<{ token: string }>('POST', '/ingest-keys', { body: { name: 'ci-pipeline' } })).token;
  viewer = (await s.addUser('Vera', 'viewer')).cookie;
  responder = (await s.addUser('Rita', 'responder')).cookie;
}, 60_000);

afterAll(async () => {
  await s?.opsvorn.close();
});

describe('POST /api/v1/events', () => {
  it('accepts Datadog events with an ingest key', async () => {
    const at = Math.floor(Date.now() / 1000) - 600;
    const res = await post(
      {
        title: 'Deployed checkout 2.15.0',
        text: '%%% \n**Coupons** rewrite \n %%%',
        date_happened: at,
        tags: ['service:checkout', 'env:prod', 'version:2.15.0', 'team:web', 'canary'],
        alert_type: 'success',
        source_type_name: 'Jenkins',
        aggregation_key: 'deploy-checkout',
        priority: 'low',
        host: 'ci-1',
        unknown_field: true,
      },
      { 'dd-api-key': token },
    );
    expect(res.statusCode).toBe(202);
    const { status, event } = res.json() as { status: string; event: DatadogEvent & { opsvorn: ChangeEvent } };
    expect(status).toBe('ok');
    expect(event).toMatchObject({
      title: 'Deployed checkout 2.15.0',
      date_happened: at,
      alert_type: 'success',
      priority: 'low',
      host: 'ci-1',
      aggregation_key: 'deploy-checkout',
      source_type_name: 'Jenkins',
      url: `http://opsvorn.test/events?event=${event.id}`,
    });
    expect([...event.tags].sort()).toEqual(['canary', 'env:prod', 'service:checkout', 'team:web', 'version:2.15.0']);
    expect(event.opsvorn).toMatchObject({
      ts: at * 1000,
      kind: 'deployment',
      service: 'checkout',
      env: 'prod',
      version: '2.15.0',
      source: 'jenkins',
      author: null,
      tags: { service: 'checkout', env: 'prod', version: '2.15.0', team: 'web', canary: '' },
      meta: { ingestKey: 'ci-pipeline', source_type_name: 'Jenkins' },
    });
    // Any key header Datadog clients use works (Authorization: Bearer too), and gzip bodies.
    const gz = await post(gzipSync(JSON.stringify({ title: 'Flag checkout.new-coupons enabled', alert_type: 'critical' })), { authorization: `Bearer ${token}`, 'content-encoding': 'gzip' });
    expect(gz.statusCode).toBe(202);
    expect(gz.json().event.opsvorn).toMatchObject({ kind: 'feature_flag', alertType: 'info', source: 'api' });
    const plain = await post(JSON.stringify({ title: 'Raised pool size', kind: 'config', service: 'payments' }), { 'x-api-key': token, 'content-type': 'text/plain' });
    expect(plain.statusCode).toBe(202);
    expect(plain.json().event.opsvorn).toMatchObject({ kind: 'config', service: 'payments', tags: { service: 'payments' } });
  });

  it('accepts events from logged-in responders on the same origin', async () => {
    const res = await post({ title: 'Rotated TLS certificates', kind: 'infrastructure' }, { cookie: s.cookie, 'sec-fetch-site': 'same-origin' });
    expect(res.statusCode).toBe(202);
    expect(res.json().event.opsvorn).toMatchObject({ author: 'Olive Owner', source: 'manual', kind: 'infrastructure' });
    expect((await post({ title: 'x' }, { cookie: s.cookie, 'sec-fetch-site': 'cross-site' })).statusCode).toBe(403);
    expect((await post({ title: 'x' }, { cookie: s.cookie, origin: 'http://evil.test', host: 'opsvorn.test' })).statusCode).toBe(403);
    expect((await post({ title: 'x' }, { cookie: viewer })).statusCode).toBe(403);
    expect((await post({ title: 'x' }, { cookie: responder })).statusCode).toBe(202);
  });

  it('rejects unauthenticated and invalid events', async () => {
    expect((await post({ title: 'x' })).statusCode).toBe(401);
    expect((await post({ title: 'x' }, { 'dd-api-key': 'vik_not-a-real-key-0000000000000000' })).statusCode).toBe(401);
    const key = { 'dd-api-key': token };
    expect((await post({ text: 'no title' }, key)).statusCode).toBe(400);
    expect((await post('{"title": ', key)).statusCode).toBe(400);
    expect((await post({ title: 'x', url: 'javascript:alert(1)' }, key)).statusCode).toBe(400);
    expect((await post({ title: 'x', kind: 'weather' }, key)).statusCode).toBe(400);
    expect((await post({ title: 'x', date_happened: Math.floor(Date.now() / 1000) - 200 * 86_400 }, key)).statusCode).toBe(400);
    expect((await post({ title: 'x', date_happened: Math.floor(Date.now() / 1000) + 86_400 }, key)).statusCode).toBe(400);
    expect((await post('<event/>', { ...key, 'content-type': 'application/xml' })).statusCode).toBe(415);
  });
});

describe('listing events', () => {
  const T = Math.floor(Date.now() / MIN) * MIN - 3 * HOUR;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const add = async (name: string, minutes: number, kind: ChangeEvent['kind'], service: string | null, extra: Record<string, unknown> = {}) => {
      const e = await writeChangeEvent(s.opsvorn.ctx, { ts: T + minutes * MIN, kind, title: name, service, env: 'prod', source: 'api', ...extra });
      ids[name] = e!.id;
    };
    await add('Deployed cart 1.4.0', 0, 'deployment', 'cart', { version: '1.4.0', source: 'github', author: 'octocat' });
    await add('Enabled coupon flag', 10, 'feature_flag', 'cart', { text: 'Rolls out coupon v2 to 50%' });
    await add('Resized database', 20, 'infrastructure', null, { tags: { region: 'eu-west-1' } });
    await add('Deployed search 3.0.0', 30, 'deployment', 'search', { version: '3.0.0' });
    await add('Deployed cart 1.4.1', 40, 'deployment', 'cart', { version: '1.4.1' });
  });

  const range = `from=${T - MIN}&to=${T + HOUR}`;

  it('lists events newest first with counts per kind and a histogram', async () => {
    const list = await s.ok<ChangeEventList>('GET', `/events?${range}`, { cookie: viewer });
    expect(list.events.map((e) => e.title)).toEqual(['Deployed cart 1.4.1', 'Deployed search 3.0.0', 'Resized database', 'Enabled coupon flag', 'Deployed cart 1.4.0']);
    expect(list.total).toBe(5);
    expect(list.counts).toMatchObject({ deployment: 3, feature_flag: 1, infrastructure: 1, config: 0 });
    const histogramTotal = list.histogram.buckets.reduce((n, b) => n + Object.values(b.counts).reduce((a, c) => a + (c ?? 0), 0), 0);
    expect(histogramTotal).toBe(5);
    expect(list.nextCursor).toBeNull();
  });

  it.each([
    ['service:(search OR CART) kind:deployment', ['Deployed cart 1.4.1', 'Deployed search 3.0.0', 'Deployed cart 1.4.0']],
    ['kind:(infrastructure OR feature_flag)', ['Resized database', 'Enabled coupon flag']],
    ['tags.region:eu-* OR "coupon v2"', ['Resized database', 'Enabled coupon flag']],
    ['Deployed -version:1.* NOT service:cart', ['Deployed search 3.0.0']],
    ['-region:eu-west-1 -kind:deployment', ['Enabled coupon flag']],
  ])('searches %s', async (q, titles) => {
    const list = await s.ok<ChangeEventList>('GET', `/events?${range}&q=${encodeURIComponent(q)}`);
    expect(list.events.map((e) => e.title)).toEqual(titles);
  });

  it('explains an invalid search', async () => {
    const res = await s.call('GET', `/events?${range}&q=${encodeURIComponent('service:(cart')}`);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/^Invalid query: /);
  });

  it('filters by kind, service and search terms (counts ignore the kind filter)', async () => {
    const deploys = await s.ok<ChangeEventList>('GET', `/events?${range}&kind=deployment&service=cart`);
    expect(deploys.events.map((e) => e.title)).toEqual(['Deployed cart 1.4.1', 'Deployed cart 1.4.0']);
    expect(deploys.counts).toMatchObject({ deployment: 2, feature_flag: 1 });
    const text = await s.ok<ChangeEventList>('GET', `/events?${range}&q=${encodeURIComponent('coupon')}`);
    expect(text.events.map((e) => e.title)).toEqual(['Enabled coupon flag']);
    const terms = await s.ok<ChangeEventList>('GET', `/events?${range}&q=${encodeURIComponent('author:octocat version:1.4.0')}`);
    expect(terms.events.map((e) => e.title)).toEqual(['Deployed cart 1.4.0']);
    const tag = await s.ok<ChangeEventList>('GET', `/events?${range}&q=${encodeURIComponent('region:eu-west-1')}`);
    expect(tag.events.map((e) => e.title)).toEqual(['Resized database']);
    expect((await s.call('GET', `/events?${range}&kind=weather`)).statusCode).toBe(400);
    expect((await s.call('GET', `/events?${range}`, { cookie: null })).statusCode).toBe(401);
  });

  it('pages through results with a cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: ChangeEventList = await s.ok('GET', `/events?${range}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...page.events.map((e) => e.title));
      expect(page.total).toBe(5);
      cursor = page.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual(['Deployed cart 1.4.1', 'Deployed search 3.0.0', 'Resized database', 'Enabled coupon flag', 'Deployed cart 1.4.0']);
  });

  it('answers Datadog-style queries (start/end in seconds, tags, sources)', async () => {
    const start = Math.floor((T - MIN) / 1000);
    const end = Math.floor((T + HOUR) / 1000);
    const res = await s.ok<{ status: string; events: DatadogEvent[] }>('GET', `/events?start=${start}&end=${end}&tags=service:cart&sources=github`);
    expect(res.status).toBe('ok');
    expect(res.events).toHaveLength(1);
    expect(res.events[0]).toMatchObject({ id: ids['Deployed cart 1.4.0'], title: 'Deployed cart 1.4.0', date_happened: Math.floor(T / 1000), source_type_name: 'github' });
    expect(res.events[0]!.tags).toEqual(expect.arrayContaining(['service:cart', 'env:prod', 'version:1.4.0']));
  });

  it('gets and deletes single events', async () => {
    const id = ids['Resized database']!;
    expect(await s.ok<ChangeEvent>('GET', `/events/${id}`, { cookie: viewer })).toMatchObject({ id, kind: 'infrastructure', service: null, tags: { region: 'eu-west-1', env: 'prod' } });
    expect((await s.call('DELETE', `/events/${id}`, { cookie: responder })).statusCode).toBe(403);
    expect((await s.call('DELETE', `/events/${id}`)).statusCode).toBe(204);
    expect((await s.call('GET', `/events/${id}`)).statusCode).toBe(404);
    expect((await s.call('DELETE', `/events/${id}`)).statusCode).toBe(404);
  });

  it('deletes events past retention', async () => {
    await writeChangeEvent(s.opsvorn.ctx, { ts: Date.now() - 100 * 86_400_000, kind: 'custom', title: 'Ancient history' });
    expect(await applyEventRetention(s.opsvorn.ctx)).toBe(1);
    expect(await applyEventRetention(s.opsvorn.ctx)).toBe(0);
  });
});

describe('automatic deployment events', () => {
  it('records each new APM version once, skipping the first version and announced ones', async () => {
    const now = Math.floor(Date.now() / MIN) * MIN - 2 * MIN;
    const version = (t: number) => (t < now - 40 * MIN ? '1.0.0' : t < now - 20 * MIN ? '1.1.0' : '1.2.0');
    // 1.2.0 was announced through the API by the deploy pipeline.
    const announced = await post({ title: 'Deploy billing', tags: ['service:billing', 'env:prod', 'version:1.2.0'], date_happened: Math.floor((now - 21 * MIN) / 1000) }, { 'dd-api-key': token });
    expect(announced.statusCode).toBe(202);
    await writeTraffic(s.opsvorn.ctx, { service: 'billing', route: '/api/invoices', from: now - 60 * MIN, to: now, perMinute: 2, version });

    expect(await scanDeployEvents(s.opsvorn.ctx)).toBe(1);
    expect(await scanDeployEvents(s.opsvorn.ctx)).toBe(0);
    const list = await s.ok<ChangeEventList>('GET', `/events?from=${now - 2 * HOUR}&to=${Date.now()}&service=billing&kind=deployment`);
    expect(list.events.map((e) => [e.version, e.source])).toEqual([
      ['1.2.0', 'api'],
      ['1.1.0', 'apm'],
    ]);
    const apm = list.events[1]!;
    expect(apm).toMatchObject({ title: 'Deployed billing 1.1.0', author: 'Opsvorn APM', env: 'prod', tags: { previous_version: '1.0.0' } });
    // The first span of the version (two requests a minute, at :15 and :45).
    expect(apm.ts).toBe(now - 40 * MIN + 15_000);
    expect(apm.text).toContain('replacing `1.0.0`');

    // Turned off: nothing is recorded.
    await s.ok('PUT', '/insights/settings', { body: { autoDeployEvents: false } });
    await writeTraffic(s.opsvorn.ctx, { service: 'billing', route: '/api/invoices', from: now - 5 * MIN, to: now, perMinute: 2, version: () => '1.3.0' });
    expect(await scanDeployEvents(s.opsvorn.ctx)).toBe(0);
  });
});

describe('integration change events', () => {
  it('stores events recorded by integrations once per dedup key', async () => {
    const at = Date.now() - 20 * MIN;
    const event = {
      timestamp: at,
      kind: 'deployment' as const,
      title: 'checkout rolled out 2.16.0 in shop',
      service: 'checkout',
      env: 'prod',
      version: '2.16.0',
      tags: { cluster: 'prod-use1' },
      source: 'kubernetes',
      dedupKey: 'prod-use1/shop/checkout/42',
    };
    expect(await recordChangeEvents(s.opsvorn.ctx, [event])).toBe(1);
    await recordChangeEvents(s.opsvorn.ctx, [event]);
    const list = await s.ok<ChangeEventList>('GET', `/events?from=${at - MIN}&to=${Date.now()}&service=checkout&q=${encodeURIComponent('2.16.0')}`);
    expect(list.events).toHaveLength(1);
    expect(list.events[0]).toMatchObject({ kind: 'deployment', source: 'kubernetes', version: '2.16.0', tags: { cluster: 'prod-use1', service: 'checkout' } });
  });
});
