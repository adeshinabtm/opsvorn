import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { platformDrains } from '../src/db/schema';
import type { Drain, DrainWithToken } from '../src/shared/drains';
import { type ChangeEventInput, setChangeEventSink } from '../src/telemetry/intake/changes';
import type { MetricSampleInput } from '../src/telemetry/metrics/store';
import { detectDataset } from '../src/telemetry/shippers/drains/cloudflare';
import { herokuValue } from '../src/telemetry/shippers/drains/heroku';
import { verifyNetlifyJws } from '../src/telemetry/shippers/drains/netlify';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';
import { fixture } from './shippers-helpers';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const at = (iso: string) => Date.parse(iso);
/** One octet-counted logplex frame. */
const frame = (line: string) => `${Buffer.byteLength(line) + 1} ${line}\n`;
const HELLO = frame('<190>1 2026-12-12T23:58:04.000000+00:00 host app web.1 - hello');

let h: Harness;
const events: ChangeEventInput[] = [];

beforeAll(async () => {
  h = await bootIntake();
  setChangeEventSink(async (_ctx, list) => {
    events.push(...list);
  });
});

afterAll(async () => {
  setChangeEventSink(null);
  await h?.close();
});

beforeEach(() => {
  stores.reset();
  events.length = 0;
});

const createDrain = (platform: string, name: string, extra: Json = {}) => h.api<DrainWithToken>('POST', '/drains', { platform, name, ...extra });
const getDrain = (id: string) => h.api<Drain>('GET', `/drains/${id}`);
const pathOf = (url: string, kind?: string) => `${new URL(url).pathname}${kind ? `/${kind}` : ''}`;

function post(path: string, payload: string | Buffer, headers: Record<string, string> = {}) {
  return h.send('POST', path, payload, { key: null, headers: { 'content-type': 'application/json', ...headers } });
}

function metrics(name: string, tags: Record<string, string> = {}): MetricSampleInput[] {
  return (stores.metrics as MetricSampleInput[]).filter((m) => m.name === name && Object.entries(tags).every(([k, v]) => m.tags[k] === v));
}

function metric(name: string, tags: Record<string, string> = {}): MetricSampleInput {
  const found = metrics(name, tags);
  expect(found, `${name} ${JSON.stringify(tags)}`).toHaveLength(1);
  return found[0]!;
}

const hmacOf = (alg: 'sha1' | 'sha256', secret: string, body: string | Buffer) => crypto.createHmac(alg, secret).update(body);
const sha256Hex = (body: string | Buffer) => crypto.createHash('sha256').update(body).digest('hex');
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** An HS256 JWS like Netlify's X-Webhook-Signature. */
function jws(secret: string, claims: Json, header: Json = { alg: 'HS256', typ: 'JWT' }): string {
  const input = `${b64url(header)}.${b64url(claims)}`;
  return `${input}.${crypto.createHmac('sha256', secret).update(input).digest('base64url')}`;
}

async function auditOf(id: string): Promise<Array<{ action: string; meta: Json }>> {
  const { entries } = await h.api<{ entries: Json[] }>('GET', '/audit?entityType=platform_drain&limit=200');
  return entries.filter((e) => e.entityId === id).map((e) => ({ action: e.action, meta: e.meta }));
}

describe('drain admin API', () => {
  it('returns the URL token once and never exposes it or secret values afterwards', async () => {
    const created = await createDrain('heroku', 'shop-api', {
      secrets: { authorization: 'Basic dmlnaWw6aHVudGVyMg==', webhookSecret: 'whsec-heroku-1' },
      config: { env: 'production', tags: { team: 'shop' } },
    });
    expect(created.token).toMatch(/^vgd_[A-Za-z0-9_-]{32}$/);
    expect(created.url).toBe(`http://opsvorn.test/drains/heroku/${created.token}`);
    expect(created.drain).toMatchObject({
      platform: 'heroku',
      name: 'shop-api',
      enabled: true,
      status: 'pending',
      lastError: null,
      lastReceivedAt: null,
      tokenPrefix: created.token.slice(0, 10),
      urlHint: `http://opsvorn.test/drains/heroku/${created.token.slice(0, 10)}…`,
      config: { service: null, env: 'production', derivedMetrics: true, tags: { team: 'shop' } },
      secretFields: ['authorization', 'webhookSecret'],
      stats: { deliveries: 0, logs: 0, metrics: 0, changes: 0, rejected: 0, bytes: 0, failures: 0, recent: [], recentChanges: [] },
    });

    const list = await h.api<Drain[]>('GET', '/drains?platform=heroku');
    expect(list.map((d) => d.id)).toContain(created.drain.id);
    expect(await h.api<Drain[]>('GET', '/drains?platform=netlify')).not.toContainEqual(expect.objectContaining({ id: created.drain.id }));
    const shown = JSON.stringify([list, await getDrain(created.drain.id)]);
    for (const secret of [created.token, 'whsec-heroku-1', 'dmlnaWw6aHVudGVyMg==']) expect(shown).not.toContain(secret);

    const [row] = await h.opsvorn.ctx.db.select().from(platformDrains).where(eq(platformDrains.id, created.drain.id));
    expect(row!.tokenHash).toBe(sha256Hex(created.token));
    expect(row!.secrets).toMatch(/^enc:v1:/);
    expect(row!.secrets).not.toContain('whsec-heroku-1');
    expect(await auditOf(created.drain.id)).toEqual([{ action: 'create', meta: { platform: 'heroku', name: 'shop-api', secrets: ['authorization', 'webhookSecret'] } }]);
  });

  it('validates input and only lets admins make changes', async () => {
    const bad = await h.apiRaw('POST', '/drains', { platform: 'heroku', name: 'x', secrets: { signingSecret: 'nope' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('Unknown secret "signingSecret" for heroku drains (use webhookSecret, authorization)');
    expect((await h.apiRaw('POST', '/drains', { platform: 'render', name: 'x' })).statusCode).toBe(400);
    expect((await h.apiRaw('POST', '/drains', { platform: 'vercel', name: '  ' })).statusCode).toBe(400);

    const { drain } = await createDrain('netlify', 'acl');
    const viewer = await h.addUser('Vera', 'viewer');
    expect((await h.apiRaw('GET', '/drains', undefined, viewer.cookie)).statusCode).toBe(200);
    expect((await h.apiRaw('GET', `/drains/${drain.id}`, undefined, viewer.cookie)).statusCode).toBe(200);
    const writes: Array<[string, string, unknown]> = [
      ['POST', '/drains', { platform: 'netlify', name: 'mine' }],
      ['PATCH', `/drains/${drain.id}`, { name: 'renamed' }],
      ['POST', `/drains/${drain.id}/rotate`, undefined],
      ['DELETE', `/drains/${drain.id}`, undefined],
    ];
    for (const [method, path, body] of writes) expect((await h.apiRaw(method, path, body, viewer.cookie)).statusCode, `${method} ${path}`).toBe(403);
    expect((await getDrain(drain.id)).name).toBe('acl');
    expect((await h.apiRaw('GET', '/drains/00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
  });

  it('merges config updates, adds and removes secrets, and audits what changed', async () => {
    const { drain } = await createDrain('vercel', 'shop', { secrets: { signingSecret: 'sign-1', verifyToken: 'verify-1' }, config: { service: 'web', tags: { team: 'a' } } });
    const updated = await h.api<Drain>('PATCH', `/drains/${drain.id}`, {
      name: 'shop-prod',
      config: { env: 'production' },
      secrets: { verifyToken: null, authorization: 'Bearer abc' },
    });
    expect(updated).toMatchObject({
      name: 'shop-prod',
      config: { service: 'web', env: 'production', derivedMetrics: true, tags: { team: 'a' } },
      secretFields: ['authorization', 'signingSecret'],
    });
    const cleared = await h.api<Drain>('PATCH', `/drains/${drain.id}`, { enabled: false, config: { service: null, derivedMetrics: false }, secrets: { authorization: '' } });
    expect(cleared).toMatchObject({ enabled: false, config: { service: null, env: 'production', derivedMetrics: false, tags: { team: 'a' } }, secretFields: ['signingSecret'] });

    const wrong = await h.apiRaw('PATCH', `/drains/${drain.id}`, { secrets: { jwsSecret: 'x' } });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error).toBe('Unknown secret "jwsSecret" for vercel drains (use signingSecret, verifyToken, webhookSecret, authorization)');

    expect(await auditOf(drain.id)).toEqual([
      { action: 'update', meta: { platform: 'vercel', name: 'shop-prod', secrets: ['authorization'] } },
      { action: 'update', meta: { platform: 'vercel', name: 'shop-prod', secrets: ['authorization', 'verifyToken'] } },
      { action: 'create', meta: { platform: 'vercel', name: 'shop', secrets: ['signingSecret', 'verifyToken'] } },
    ]);
  });

  it('rotates the URL token (the old URL stops working) and deletes drains', async () => {
    const created = await createDrain('cloudflare', 'zone-logs');
    const oldPath = pathOf(created.url);
    expect((await h.send('GET', oldPath, undefined, { key: null })).json()).toEqual({ status: 'ok' });

    const rotated = await h.api<DrainWithToken>('POST', `/drains/${created.drain.id}/rotate`);
    expect(rotated.token).not.toBe(created.token);
    expect(rotated.drain.tokenPrefix).toBe(rotated.token.slice(0, 10));
    const stale = await h.send('GET', oldPath, undefined, { key: null });
    expect(stale.statusCode).toBe(404);
    expect(stale.json().code).toBe('unknown_drain');
    expect((await h.send('GET', pathOf(rotated.url), undefined, { key: null })).statusCode).toBe(200);

    await h.api('DELETE', `/drains/${created.drain.id}`);
    expect((await h.apiRaw('GET', `/drains/${created.drain.id}`)).statusCode).toBe(404);
    expect((await post(pathOf(rotated.url), '{"content":"test"}')).json().code).toBe('unknown_drain');
    expect((await auditOf(created.drain.id)).map((e) => e.action)).toEqual(['delete', 'rotate_token', 'create']);
  });
});

describe('drain delivery routing', () => {
  it('explains unknown platforms, tokens, kinds and malformed URLs', async () => {
    const heroku = await createDrain('heroku', 'routing');
    const cloudflare = await createDrain('cloudflare', 'routing-cf');
    const token = heroku.token;
    const cases: Array<[string, string, number, string, string?]> = [
      ['POST', `/drains/render/${token}`, 404, 'unknown_platform', 'Unknown platform "render" (use heroku, vercel, netlify, cloudflare)'],
      ['POST', `/drains/heroku/vgd_${'A'.repeat(32)}`, 404, 'unknown_drain'],
      ['POST', '/drains/heroku/not-a-token', 404, 'unknown_drain'],
      ['POST', `/drains/vercel/${token}`, 404, 'unknown_drain'],
      ['POST', `/drains/heroku/${token}/metrics`, 404, 'unsupported_kind', 'Unsupported drain path "metrics" for heroku (use logs, webhook)'],
      ['POST', `/drains/cloudflare/${cloudflare.token}/Bad-Dataset`, 404, 'unsupported_kind'],
      ['POST', `/drains/heroku/${token}/logs/extra`, 404, 'not_found', 'Not found: drain URLs look like /drains/<platform>/<token>'],
      ['GET', '/drains/heroku', 404, 'not_found'],
      ['GET', '/drains/', 404, 'not_found'],
      ['POST', '/drains/', 404, 'not_found'],
      ['GET', '/drains', 404, 'not_found'],
      ['POST', '/drains', 404, 'not_found'],
    ];
    for (const [method, url, status, code, error] of cases) {
      const res = await h.send(method, url, method === 'POST' ? 'x' : undefined, { key: null, headers: { 'content-type': 'text/plain' } });
      expect(res.statusCode, `${method} ${url}`).toBe(status);
      expect(res.json(), `${method} ${url}`).toMatchObject({ code, ...(error ? { error } : {}) });
    }
    for (const kind of ['', '/logs', '/webhook']) expect((await h.send('GET', `${pathOf(heroku.url)}${kind}`, undefined, { key: null })).json()).toEqual({ status: 'ok' });
    expect((await h.send('GET', `${pathOf(cloudflare.url)}/http_requests`, undefined, { key: null })).statusCode).toBe(200);
  });

  it('acknowledges empty test deliveries without storing anything', async () => {
    const { drain, url } = await createDrain('netlify', 'empty');
    const res = await post(pathOf(url), '');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(stores.calls).toBe(0);
    expect((await getDrain(drain.id)).stats.deliveries).toBe(0);
  });

  it('rate limits clients that guess tokens', async () => {
    const from = (url: string, method: 'GET' | 'POST' = 'POST') =>
      h.opsvorn.app.inject({ method, url, payload: method === 'POST' ? 'x' : undefined, headers: { 'content-type': 'text/plain' }, remoteAddress: '198.51.100.77' });
    for (let i = 0; i < 60; i++) expect((await from(`/drains/heroku/vgd_guess${String(i).padStart(16, '0')}`)).statusCode).toBe(404);
    const limited = await from(`/drains/heroku/vgd_guess${'9'.repeat(16)}`);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('30');
    expect(limited.json().code).toBe('rate_limited');
    // Real drains keep working for that client, and other clients are not affected.
    const { url } = await createDrain('heroku', 'rate-limited-client');
    expect((await from(pathOf(url), 'GET')).statusCode).toBe(200);
    expect((await post(`/drains/heroku/vgd_${'B'.repeat(32)}`, 'x')).statusCode).toBe(404);
  });
});

describe('Heroku drains', () => {
  const logplex = { 'content-type': 'application/logplex-1', 'logplex-msg-count': '15', 'user-agent': 'Logplex/v123', 'logplex-drain-token': 'd.6b2b1c1e' };

  it('maps a logplex batch to logs, router and runtime metrics and release change events', async () => {
    const { drain, url } = await createDrain('heroku', 'shop-api');
    const res = await post(pathOf(url), fixture('drains/heroku-logplex.txt'), logplex);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', logs: 15, metrics: 24, changes: 3, rejected: 0 });

    expect(stores.logs.map((l) => l.status)).toEqual(['info', 'info', 'error', 'warn', 'error', 'info', 'info', 'info', 'warn', 'error', 'info', 'info', 'info', 'info', 'info']);
    expect(stores.logs.every((l) => l.service === 'shop-api' && l.source === 'heroku' && l.env === null)).toBe(true);
    const [get, , timeout, json] = stores.logs;
    expect(get).toMatchObject({
      timestamp: at('2026-12-12T23:58:01.104Z'),
      message: expect.stringContaining('method=GET path="/products?page=2"'),
      attributes: {
        'http.method': 'GET',
        'http.url': '/products?page=2',
        'http.host': 'shop-api.herokuapp.com',
        'http.status_code': 200,
        'http.request_id': '5c1b8a4e-2f0e-4c1d-9d1e-0a6f2c7e9b11',
        'network.client.ip': '203.0.113.7',
        'heroku.router.dyno': 'web.1',
        'heroku.router.connect_ms': 1,
        'heroku.router.service_ms': 18,
        'http.response_bytes': 1532,
        'heroku.router.protocol': 'https',
        'heroku.source': 'heroku',
        'heroku.process': 'router',
      },
    });
    expect(timeout!.attributes).toMatchObject({ 'heroku.error.code': 'H12', 'heroku.error.desc': 'Request timeout', 'http.status_code': 503 });
    expect(json).toMatchObject({ message: 'slow query', status: 'warn', traceId: TRACE, attributes: { 'heroku.process': 'web.1', 'heroku.dyno_type': 'web' } });

    const base = { service: 'shop-api' };
    expect(metrics('heroku.router.requests').map((m) => [m.tags, m.value])).toEqual([
      [{ ...base, status_class: '2xx', dyno: 'web.1', method: 'GET' }, 1],
      [{ ...base, status_class: '2xx', dyno: 'web.2', method: 'POST' }, 1],
      [{ ...base, status_class: '5xx', dyno: 'web.1', method: 'GET' }, 1],
    ]);
    expect(metrics('heroku.router.service').map((m) => m.observations)).toEqual([[18], [231], [30000]]);
    expect(metric('heroku.router.errors')).toMatchObject({ kind: 'count', value: 1, tags: { ...base, code: 'H12', dyno: 'web.1' } });
    expect(metrics('heroku.router.bytes').map((m) => [m.tags.dyno, m.value])).toEqual([
      ['web.1', 1532],
      ['web.2', 412],
      ['web.1', 0],
    ]);
    expect(metric('jobs.processed')).toMatchObject({ kind: 'count', value: 12, tags: { ...base, source: 'worker.1' } });
    expect(metric('jobs.latency')).toMatchObject({ kind: 'distribution', observations: [84], unit: 'millisecond' });
    expect(metric('queue.depth')).toMatchObject({ kind: 'gauge', value: 3 });
    const dyno = { ...base, dyno: 'web.1', dyno_type: 'web' };
    expect(metric('heroku.dyno.memory_total', dyno)).toMatchObject({ kind: 'gauge', value: 212.5 * 1024 ** 2, unit: 'byte' });
    expect(metric('heroku.dyno.memory_quota', dyno).value).toBe(512 * 1024 ** 2);
    expect(metric('heroku.dyno.load_avg_1m', dyno).value).toBe(0.46);
    const pg = { ...base, addon: 'postgresql-curved-12345', database: 'DATABASE' };
    expect(metric('heroku.postgres.db_size', pg)).toMatchObject({ value: 26219348271, unit: 'byte' });
    expect(metric('heroku.postgres.active_connections', pg).value).toBe(92);
    expect(metric('heroku.postgres.index_cache_hit_rate', pg).value).toBe(0.99723);
    expect(stores.metrics).toHaveLength(24);

    expect(events).toEqual([
      expect.objectContaining({
        kind: 'infrastructure',
        title: 'Scaled shop-api: web@3:Standard-1X worker@1:Standard-1X',
        author: 'ops@example.com',
        timestamp: at('2026-12-12T23:59:40Z'),
        dedupKey: `heroku:${drain.id}:scale:${at('2026-12-12T23:59:40Z')}`,
      }),
      {
        timestamp: at('2026-12-12T23:59:01Z'),
        kind: 'deployment',
        title: 'shop-api v42: Deploy 2c3d4e5f',
        text: 'Deploy 2c3d4e5f by dev@example.com',
        service: 'shop-api',
        env: null,
        version: 'v42',
        tags: { commit: '2c3d4e5f' },
        source: 'heroku',
        author: 'dev@example.com',
        alertType: 'success',
        dedupKey: `heroku:${drain.id}:v42`,
      },
      expect.objectContaining({ kind: 'config', title: 'shop-api v43: Set FEATURE_CHECKOUT_V2 config vars', version: 'v43', author: 'ops@example.com' }),
    ]);

    const after = await getDrain(drain.id);
    expect(after).toMatchObject({ status: 'active', lastError: null, stats: { deliveries: 1, logs: 15, metrics: 24, changes: 3, rejected: 0, failures: 0 } });
    expect(after.stats.recent[0]).toMatchObject({ kind: 'logs', status: 200, logs: 15, metrics: 24, changes: 3 });
    expect(after.stats.recentChanges.map((c) => c.title)).toEqual(['Scaled shop-api: web@3:Standard-1X worker@1:Standard-1X', 'shop-api v43: Set FEATURE_CHECKOUT_V2 config vars', 'shop-api v42: Deploy 2c3d4e5f']);

    // A redelivered batch lists each change once.
    await post(pathOf(url), fixture('drains/heroku-logplex.txt'), logplex);
    expect((await getDrain(drain.id)).stats.recentChanges).toHaveLength(3);
  });

  it('pairs a release line with the action from the previous delivery, in the "by user" wording', async () => {
    const { url } = await createDrain('heroku', 'split', { config: { service: 'shop', env: 'production', tags: { team: 'core' } } });
    const api = (time: string, text: string) => frame(`<45>1 ${time} host app api - ${text}`);
    await post(pathOf(url), api('2026-12-12T23:59:00.000000+00:00', 'Rollback to v41 by user ops@example.com'), { 'content-type': 'application/logplex-1' });
    expect(events).toEqual([]);
    const res = await post(pathOf(url), api('2026-12-12T23:59:02.000000+00:00', 'Release v45 created by user ops@example.com'), { 'content-type': 'application/logplex-1' });
    expect(res.json().changes).toBe(1);
    expect(events[0]).toMatchObject({
      kind: 'deployment',
      title: 'shop v45: Rollback to v41',
      text: 'Rollback to v41 by ops@example.com',
      author: 'ops@example.com',
      service: 'shop',
      env: 'production',
      tags: { team: 'core' },
    });
    expect(stores.logs[0]).toMatchObject({ service: 'shop', env: 'production', tags: { team: 'core' } });
    await post(pathOf(url), api('2026-12-12T23:59:30.000000+00:00', 'Scaled to web@2:Standard-1X by user ops@example.com'), { 'content-type': 'application/logplex-1' });
    expect(events[1]).toMatchObject({ kind: 'infrastructure', title: 'Scaled shop: web@2:Standard-1X', author: 'ops@example.com' });
  });

  it('reports messages missing from the declared Logplex-Msg-Count', async () => {
    const { url } = await createDrain('heroku', 'short');
    const res = await post(pathOf(url), HELLO, { 'content-type': 'application/logplex-1', 'logplex-msg-count': '3' });
    expect(res.json()).toMatchObject({ status: 'ok', logs: 1, rejected: 2, errors: expect.arrayContaining(['Logplex-Msg-Count was 3 but 1 message(s) could be read']) });
  });

  it('checks the Authorization header, including Basic credentials from the drain URL', async () => {
    const { drain, url } = await createDrain('heroku', 'auth', { secrets: { authorization: 'drain-pass' } });
    const body = HELLO;
    const basic = (cred: string) => `Basic ${Buffer.from(cred).toString('base64')}`;

    const missing = await post(pathOf(url), body);
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({ error: 'This drain requires an Authorization header', code: 'unauthorized' });
    const wrong = await post(pathOf(url), body, { authorization: basic('opsvorn:hunter2') });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe('The Authorization header does not match the one configured for this drain');
    expect(stores.calls).toBe(0);
    expect(await getDrain(drain.id)).toMatchObject({ status: 'error', lastError: 'The Authorization header does not match the one configured for this drain', stats: { deliveries: 2, failures: 2 } });

    for (const authorization of [basic('opsvorn:drain-pass'), 'Bearer drain-pass', 'drain-pass']) {
      expect((await post(pathOf(url), body, { authorization })).statusCode, authorization).toBe(200);
    }
    expect(await getDrain(drain.id)).toMatchObject({ status: 'active', lastError: null, stats: { deliveries: 5, logs: 3, failures: 2 } });
  });

  it('verifies app webhooks and maps releases and builds to change events', async () => {
    const { drain, url } = await createDrain('heroku', 'hooks', { secrets: { webhookSecret: 'hook-secret' } });
    const path = pathOf(url, 'webhook');
    const sign = (body: string) => ({ 'heroku-webhook-hmac-sha256': hmacOf('sha256', 'hook-secret', body).digest('base64') });
    const release = JSON.stringify({
      id: 'b1b2c3',
      resource: 'release',
      action: 'update',
      actor: { email: 'ci@example.com' },
      data: { id: 'rel-44', status: 'succeeded', version: 44, description: 'Deploy abcdef1', app: { name: 'shop-api' }, user: { email: 'dev@example.com' }, updated_at: '2026-12-12T23:59:50Z' },
    });

    const forged = await post(path, release, { 'heroku-webhook-hmac-sha256': hmacOf('sha256', 'other', release).digest('base64') });
    expect(forged.statusCode).toBe(403);
    expect(forged.json()).toEqual({ error: 'Heroku-Webhook-Hmac-SHA256 does not match the webhook secret', code: 'invalid_signature' });
    expect(await getDrain(drain.id)).toMatchObject({ status: 'error', lastError: 'Heroku-Webhook-Hmac-SHA256 does not match the webhook secret' });

    const ok = await post(path, release, sign(release));
    expect(ok.json()).toEqual({ status: 'ok', logs: 0, metrics: 0, changes: 1, rejected: 0 });
    expect(events).toEqual([
      {
        timestamp: at('2026-12-12T23:59:50Z'),
        kind: 'deployment',
        title: 'shop-api v44: Deploy abcdef1',
        text: 'Deploy abcdef1',
        service: 'shop-api',
        env: null,
        version: 'v44',
        tags: { commit: 'abcdef1' },
        source: 'heroku',
        author: 'dev@example.com',
        alertType: 'success',
        dedupKey: `heroku:${drain.id}:v44`,
      },
    ]);
    expect(await getDrain(drain.id)).toMatchObject({ status: 'active', lastError: null, stats: { changes: 1, failures: 1 } });

    events.length = 0;
    const build = JSON.stringify({
      resource: 'build',
      action: 'update',
      data: { id: 'bld-9', status: 'failed', app: { name: 'shop-api' }, user: { email: 'dev@example.com' }, source_blob: { version: '2c3d4e5f6a7b8c9d0e1f', version_description: 'Fix cart totals' }, updated_at: '2026-12-13T00:01:00Z' },
    });
    expect((await post(path, build, sign(build))).json().changes).toBe(1);
    expect(events[0]).toMatchObject({
      kind: 'deployment',
      title: 'shop-api build failed (2c3d4e5f6a7b)',
      text: 'Fix cart totals',
      version: '2c3d4e5f6a7b8c9d0e1f',
      alertType: 'error',
      dedupKey: 'heroku:build:bld-9:failed',
    });

    const other = JSON.stringify({ resource: 'dyno', action: 'create', data: { status: 'up' } });
    expect((await post(path, other, sign(other))).json()).toMatchObject({ changes: 0 });
    const notJson = 'not json';
    expect((await post(path, notJson, sign(notJson))).json().code).toBe('invalid_payload');
  });
});

describe('Vercel drains', () => {
  const body = fixture('drains/vercel-logs.ndjson');
  const signed = (secret: string, payload: string | Buffer, headers: Record<string, string> = {}) => ({
    'content-type': 'application/x-ndjson',
    'x-vercel-signature': hmacOf('sha1', secret, payload).digest('hex'),
    ...headers,
  });

  it('echoes the verification token and checks x-vercel-signature', async () => {
    const { drain, url } = await createDrain('vercel', 'shop-logs', { secrets: { signingSecret: 'sign-secret', verifyToken: 'verify-abc' } });
    const probe = await h.send('GET', pathOf(url), undefined, { key: null });
    expect(probe.statusCode).toBe(200);
    expect(probe.headers['x-vercel-verify']).toBe('verify-abc');

    const unsigned = await post(pathOf(url), body, { 'content-type': 'application/x-ndjson' });
    expect(unsigned.statusCode).toBe(403);
    expect(unsigned.json()).toEqual({ error: 'Missing x-vercel-signature header', code: 'invalid_signature' });
    expect(unsigned.headers['x-vercel-verify']).toBe('verify-abc');
    const forged = await post(pathOf(url), body, signed('wrong-secret', body));
    expect(forged.json()).toEqual({ error: 'x-vercel-signature does not match the signing secret', code: 'invalid_signature' });
    expect(stores.calls).toBe(0);

    const gz = zlib.gzipSync(body);
    const ok = await post(pathOf(url), gz, signed('sign-secret', gz, { 'content-encoding': 'gzip' }));
    expect(ok.statusCode).toBe(200);
    expect(ok.json().logs).toBe(6);
    expect(await getDrain(drain.id)).toMatchObject({ status: 'active', stats: { deliveries: 3, failures: 2, logs: 6 } });
  });

  it('maps log lines, trace ids and proxy fields, counting each request once', async () => {
    const { drain, url } = await createDrain('vercel', 'logs', { secrets: { signingSecret: 'sign-secret' } });
    const res = await post(pathOf(url), body, signed('sign-secret', body));
    expect(res.json()).toEqual({ status: 'ok', logs: 6, metrics: 9, changes: 0, rejected: 0 });

    expect(stores.logs.every((l) => l.service === 'shop' && l.env === 'production' && l.source === 'vercel')).toBe(true);
    const [created, report, notFound, crashed, revalidated, build] = stores.logs;
    expect(created).toMatchObject({
      message: 'order created',
      status: 'info',
      traceId: '1b02cd14bb8642fd092bc23f54c7ffcd',
      spanId: 'f24e8631bd11faa7',
      tags: { version: 'dpl_7pQrS2tUvW3xYzA1' },
      attributes: { order_id: 1042, 'http.method': 'POST', 'http.status_code': 201, 'vercel.proxy.cache': 'MISS', 'network.client.ip': '203.0.113.7' },
    });
    expect(report!.message).toMatch(/^REPORT RequestId/);
    expect(notFound).toMatchObject({ message: 'GET /old-page 404', status: 'warn' });
    expect(crashed).toMatchObject({ status: 'error', attributes: { 'vercel.function.crashed': true, 'http.status_code': 504 } });
    expect(revalidated).toMatchObject({ attributes: { 'vercel.proxy.background_revalidation': true, 'http.status_code': 200 } });
    expect(build).toMatchObject({ status: 'info', attributes: { 'vercel.source': 'build' } });

    const base = { service: 'shop', env: 'production' };
    expect(metrics('vercel.requests').map((m) => m.tags)).toEqual([
      { ...base, status_class: '2xx', method: 'POST', cache: 'MISS', source: 'lambda' },
      { ...base, status_class: '4xx', method: 'GET', cache: 'HIT', source: 'static' },
      { ...base, status_class: '5xx', method: 'GET', cache: 'MISS', source: 'lambda' },
    ]);
    expect(metric('vercel.request.duration', { source: 'lambda' }).observations).toEqual([238, 10020]);
    expect(metric('vercel.request.duration', { source: 'static' }).observations).toEqual([8]);
    expect(metric('vercel.response.bytes', { source: 'lambda' }).value).toBe(412);
    expect(metric('vercel.response.bytes', { source: 'static' }).value).toBe(1290);
    expect(metric('vercel.errors', { source: 'lambda' }).value).toBe(1);
    expect(metric('vercel.function.duration', { entrypoint: 'api/orders.ts' }).observations).toEqual([238.04]);

    // Vercel retries deliveries: the same requests are not counted twice.
    stores.reset();
    const again = await post(pathOf(url), body, signed('sign-secret', body));
    expect(again.json().logs).toBe(6);
    expect(metrics('vercel.requests')).toEqual([]);
    expect((await getDrain(drain.id)).stats).toMatchObject({ deliveries: 2, logs: 12 });
  });

  it('counts requests from a delivery that could not be stored when it is retried', async () => {
    const { drain, url } = await createDrain('vercel', 'retry', { config: { env: 'staging' } });
    stores.mode = 'throw';
    const failed = await post(pathOf(url), body);
    expect(failed.statusCode).toBe(503);
    expect(failed.headers['retry-after']).toBe('30');
    expect(failed.json().code).toBe('unavailable');
    expect(await getDrain(drain.id)).toMatchObject({ status: 'error', lastError: expect.stringMatching(/temporarily unavailable/), stats: { failures: 1 } });

    stores.mode = 'accept';
    expect((await post(pathOf(url), body)).json()).toMatchObject({ logs: 6, metrics: 9 });
    expect(metrics('vercel.requests')).toHaveLength(3);
    expect(stores.logs[0]!.env).toBe('staging');
    expect(await getDrain(drain.id)).toMatchObject({ status: 'active', lastError: null });
  });

  it('maps signed deployment webhooks to change events', async () => {
    const { url } = await createDrain('vercel', 'deploys', { secrets: { webhookSecret: 'hook-secret' } });
    const path = pathOf(url, 'webhook');
    const succeeded = fixture('drains/vercel-deployment-succeeded.json');
    const res = await post(path, succeeded, signed('hook-secret', succeeded));
    expect(res.json()).toEqual({ status: 'ok', logs: 0, metrics: 0, changes: 1, rejected: 0 });
    expect(events[0]).toEqual({
      timestamp: 1797119640000,
      kind: 'deployment',
      title: 'Deployment of shop (production) succeeded',
      text: 'Speed up checkout\n\nCommit `9f8e7d6c5b4a` on `main` (acme/shop)\n\nhttps://shop-7pqrs2-acme.vercel.app',
      service: 'shop',
      env: 'production',
      version: 'dpl_7pQrS2tUvW3xYzA1',
      tags: { commit: '9f8e7d6c5b4a39281706f5e4d3c2b1a098765432', branch: 'main', repo: 'acme/shop' },
      source: 'vercel',
      url: 'https://vercel.com/acme/shop/7pQrS2tUvW3xYzA1',
      author: 'Ada Lovelace',
      alertType: 'success',
      dedupKey: 'vercel:dpl_7pQrS2tUvW3xYzA1:deployment.succeeded',
    });

    const failed = fixture('drains/vercel-deployment-error.json');
    await post(path, failed, signed('hook-secret', failed));
    expect(events[1]).toMatchObject({ title: 'Deployment of shop (production) failed', alertType: 'error', version: 'dpl_8qRsT3uVwX4yZaB2', timestamp: 1797119850000 });

    expect((await post(path, succeeded)).statusCode).toBe(403);
    expect((await post(path, 'nope', signed('hook-secret', 'nope'))).json().code).toBe('invalid_payload');
    expect(events).toHaveLength(2);
  });
});

describe('Netlify drains', () => {
  const body = fixture('drains/netlify-logs.ndjson');

  it('maps traffic, function, edge, server, deploy and WAF logs with derived metrics', async () => {
    const { url } = await createDrain('netlify', 'shop', { secrets: { authorization: 'Bearer netlify-token' } });
    expect((await post(pathOf(url), body)).statusCode).toBe(401);
    expect((await post(pathOf(url), body, { authorization: 'Bearer other' })).statusCode).toBe(401);

    const res = await post(pathOf(url), body, { authorization: 'Bearer netlify-token' });
    expect(res.json()).toEqual({ status: 'ok', logs: 8, metrics: 8, changes: 0, rejected: 0 });
    expect(stores.logs.map((l) => [l.message, l.status])).toEqual([
      ['GET https://shop.netlify.app/products?page=2 200', 'info'],
      [expect.stringMatching(/^POST https:\/\/shop\.netlify\.app\/\S+ 502$/), 'error'],
      [expect.any(String), 'error'],
      [expect.stringMatching(/^Duration: 1790\.42 ms/), 'error'],
      ['visitor from GB', 'info'],
      ['cache miss', 'warn'],
      ['Build ready to start', 'info'],
      ['WAF BLOCK GET https://shop.netlify.app/wp-login.php', 'warn'],
    ]);
    expect(stores.logs.every((l) => l.service === 'shop' && l.source === 'netlify')).toBe(true);
    expect(stores.logs[0]!.tags.version).toBe('675b8c9d0e1f2a0008a1b2c3');
    expect(stores.logs[1]!.attributes).toMatchObject({ 'netlify.waf.outcome': 'no match', 'netlify.rate_limit.rule_id': 'rl_checkout' });
    expect(stores.logs[5]!.attributes).toHaveProperty('route');
    expect(stores.logs[6]!.attributes['netlify.deploy_section']).toBe('building');
    expect(stores.logs[7]).toMatchObject({ timestamp: 1797119885000, attributes: { 'http.status_code': 403, 'netlify.log_type': 'waf', 'netlify.waf.action': 'BLOCK' } });

    expect(metrics('netlify.requests').map((m) => [m.tags.status_class, m.tags.method])).toEqual([
      ['2xx', 'GET'],
      ['5xx', 'POST'],
    ]);
    expect(metric('netlify.request.duration').observations).toEqual([12, 1830]);
    expect(metric('netlify.response.bytes').value).toBe(15520);
    expect(metric('netlify.errors', { log_type: 'traffic' }).value).toBe(1);
    expect(metric('netlify.errors', { log_type: 'functions', function: 'checkout' }).value).toBe(2);
    expect(metric('netlify.function.duration', { function: 'checkout' }).observations).toEqual([1790.42]);
    expect(metric('netlify.waf.requests', { action: 'BLOCK' }).value).toBe(1);
  });

  it('keeps logs but skips derived metrics when they are turned off, and applies URL overrides', async () => {
    const { url } = await createDrain('netlify', 'quiet', { config: { derivedMetrics: false, tags: { team: 'web' } } });
    const res = await post(`${pathOf(url)}?service=storefront&env=prod&tags=region:eu,tier:1`, body);
    expect(res.json()).toMatchObject({ logs: 8, metrics: 0 });
    expect(stores.metrics).toEqual([]);
    expect(stores.logs[0]).toMatchObject({ service: 'storefront', env: 'prod', tags: { team: 'web', region: 'eu', tier: '1' } });
  });

  it('verifies the deploy notification JWS and maps deploys to change events', async () => {
    const { url } = await createDrain('netlify', 'deploys', { secrets: { jwsSecret: 'jws-secret' } });
    const path = pathOf(url, 'webhook');
    const deploy = fixture('drains/netlify-deploy-ready.json');
    const token = jws('jws-secret', { iss: 'netlify', sha256: sha256Hex(deploy) });

    const res = await post(path, deploy, { 'x-webhook-signature': token });
    expect(res.json()).toEqual({ status: 'ok', logs: 0, metrics: 0, changes: 1, rejected: 0 });
    expect(events[0]).toEqual({
      timestamp: at('2026-12-12T23:52:08.000Z'),
      kind: 'deployment',
      title: 'Deploy of shop (production) succeeded',
      text: 'Add gift cards\n\nCommit `3e4f5a6b7c8d` on `main`',
      service: 'shop',
      env: 'production',
      version: '675b8c9d0e1f2a0008a1b2c3',
      tags: { commit: '3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f', branch: 'main', context: 'production' },
      source: 'netlify',
      url: 'https://app.netlify.com/sites/shop/deploys/675b8c9d0e1f2a0008a1b2c3',
      author: 'grace',
      alertType: 'success',
      dedupKey: 'netlify:675b8c9d0e1f2a0008a1b2c3:ready',
    });

    const tampered = Buffer.from(deploy.toString('utf8').replace('Add gift cards', 'Add gift cards!'));
    const refusals: Array<[Buffer, Record<string, string>, string]> = [
      [tampered, { 'x-webhook-signature': token }, 'The body does not match the sha256 claim of X-Webhook-Signature'],
      [deploy, { 'x-webhook-signature': jws('other-secret', { iss: 'netlify', sha256: sha256Hex(deploy) }) }, 'X-Webhook-Signature does not match the JWS secret'],
      [deploy, { 'x-webhook-signature': 'not-a-jws' }, 'X-Webhook-Signature is not a JWS'],
      [deploy, {}, 'Missing X-Webhook-Signature header'],
    ];
    for (const [payload, headers, error] of refusals) {
      const refused = await post(path, payload, headers);
      expect(refused.statusCode, error).toBe(403);
      expect(refused.json()).toEqual({ error, code: 'invalid_signature' });
    }
    expect(events).toHaveLength(1);
  });

  it('rejects expired, unsigned-algorithm and foreign JWS tokens', () => {
    const raw = Buffer.from('{"id":"d1","state":"ready"}');
    const now = at('2026-12-13T00:00:00Z');
    const claims = { iss: 'netlify', sha256: sha256Hex(raw) };
    expect(verifyNetlifyJws(jws('s', claims), 's', raw, now)).toBeNull();
    expect(verifyNetlifyJws(jws('s', { ...claims, exp: now / 1000 - 60 }), 's', raw, now)).toBeNull();
    expect(verifyNetlifyJws(jws('s', { ...claims, exp: now / 1000 - 600 }), 's', raw, now)).toBe('X-Webhook-Signature has expired');
    expect(verifyNetlifyJws(jws('s', claims, { alg: 'none' }), 's', raw, now)).toBe('X-Webhook-Signature must be signed with HS256');
    expect(verifyNetlifyJws(jws('s', { ...claims, iss: 'someone' }), 's', raw, now)).toBe('X-Webhook-Signature was not issued by Netlify');
    expect(verifyNetlifyJws(jws('s', { ...claims, sha256: sha256Hex('other') }), 's', raw, now)).toBe('The body does not match the sha256 claim of X-Webhook-Signature');
  });
});

describe('Cloudflare Logpush', () => {
  it('acknowledges the destination validation request', async () => {
    const { url } = await createDrain('cloudflare', 'validate');
    const res = await post(pathOf(url), zlib.gzipSync('{"content":"test"}'), { 'content-encoding': 'gzip' });
    expect(res.json()).toEqual({ status: 'ok', logs: 0, metrics: 0, changes: 0, rejected: 0, note: 'Cloudflare Logpush destination validated' });
    expect(stores.calls).toBe(0);
  });

  it('maps gzipped http_requests batches to logs and edge metrics', async () => {
    const { url } = await createDrain('cloudflare', 'zone', { secrets: { authorization: 'cf-secret' } });
    const gz = zlib.gzipSync(fixture('drains/cloudflare-http_requests.ndjson'));
    expect((await post(pathOf(url, 'http_requests'), gz, { 'content-encoding': 'gzip' })).statusCode).toBe(401);
    const res = await post(pathOf(url, 'http_requests'), gz, { 'content-encoding': 'gzip', authorization: 'Bearer cf-secret' });
    expect(res.json()).toEqual({ status: 'ok', logs: 3, metrics: 8, changes: 0, rejected: 0 });

    expect(stores.logs.map((l) => [l.message, l.status])).toEqual([
      ['GET shop.example.com/products?page=2 200', 'info'],
      ['POST shop.example.com/api/checkout 502', 'error'],
      ['GET shop.example.com/img/logo.png 200', 'info'],
    ]);
    expect(stores.logs[0]).toMatchObject({
      service: 'example.com',
      timestamp: at('2026-12-12T23:58:01Z'),
      attributes: { 'network.client.geoip.country.iso_code': 'GB', 'http.request_id': '8f1a2b3c4d5e6f70', 'network.client.ip': '203.0.113.7' },
    });
    expect(stores.logs[2]!.timestamp).toBe(1797119883000);

    const zone = { service: 'example.com', host: 'shop.example.com' };
    expect(metrics('cloudflare.http.requests', zone).map((m) => [m.tags.cache_status, m.tags.status_class])).toEqual([
      ['hit', '2xx'],
      ['dynamic', '5xx'],
      ['miss', '2xx'],
    ]);
    expect(metric('cloudflare.http.edge_ttfb', zone).observations).toEqual([18, 1210, 95]);
    expect(metric('cloudflare.http.origin_time', zone).observations).toEqual([1180, 61]);
    expect(metrics('cloudflare.http.bytes', zone).map((m) => [m.tags.cache_status, m.value])).toEqual([
      ['hit', 15360],
      ['dynamic', 160],
      ['miss', 48211],
    ]);
  });

  it('detects Workers trace events without a dataset in the URL', async () => {
    const { url } = await createDrain('cloudflare', 'workers');
    const res = await post(pathOf(url), zlib.gzipSync(fixture('drains/cloudflare-workers_trace_events.ndjson')));
    expect(res.json()).toEqual({ status: 'ok', logs: 5, metrics: 5, changes: 0, rejected: 0 });
    expect(stores.logs.map((l) => [l.message, l.status])).toEqual([
      ['fetch checkout-edge POST https://shop.example.com/api/checkout 500 (exception)', 'error'],
      ['cart {"items":3}', 'info'],
      ['upstream failed', 'error'],
      ["TypeError: Cannot read properties of undefined (reading 'total')", 'error'],
      ['scheduled checkout-edge cron */5 * * * * (ok)', 'info'],
    ]);
    expect(stores.logs.every((l) => l.service === 'checkout-edge' && l.tags.version === '4c5d6e7f-8091-4a2b-b3c4-d5e6f7a8b9c0')).toBe(true);
    expect(stores.logs[3]!.attributes['error.kind']).toBe('TypeError');

    const script = { service: 'checkout-edge', script: 'checkout-edge' };
    expect(metrics('cloudflare.workers.invocations', script).map((m) => [m.tags.event_type, m.tags.outcome])).toEqual([
      ['fetch', 'exception'],
      ['scheduled', 'ok'],
    ]);
    expect(metric('cloudflare.workers.cpu_time', script).observations).toEqual([7, 2]);
    expect(metric('cloudflare.workers.wall_time', script).observations).toEqual([1204, 15]);
    expect(metric('cloudflare.workers.exceptions', script).value).toBe(1);
  });

  it('maps firewall events and DNS logs, counting unreadable lines as rejected', async () => {
    const { url } = await createDrain('cloudflare', 'mixed');
    const lines = [
      { Action: 'block', Source: 'waf', ClientRequestHost: 'shop.example.com', ClientRequestPath: '/wp-login.php', ClientRequestMethod: 'GET', Datetime: '2026-12-12T23:58:05Z', ZoneName: 'example.com', Description: 'WordPress login probe' },
      { Timestamp: '2026-12-12T23:58:06Z', QueryName: 'shop.example.com', QueryType: 28, ResponseCode: 3, ResponseCached: false, SourceIP: '198.51.100.9' },
    ].map((r) => JSON.stringify(r));
    const res = await post(pathOf(url), `${lines[0]}\n{"broken\n${lines[1]}\n`);
    expect(res.json()).toMatchObject({ status: 'ok', logs: 2, rejected: 1, errors: [expect.stringMatching(/^invalid JSON line/)] });
    expect(stores.logs.map((l) => [l.message, l.status])).toEqual([
      ['Firewall block (waf): GET shop.example.com/wp-login.php — WordPress login probe', 'warn'],
      ['shop.example.com AAAA NXDOMAIN', 'info'],
    ]);
    expect(metric('cloudflare.firewall.events')).toMatchObject({ value: 1, tags: { service: 'example.com', action: 'block', source: 'waf', host: 'shop.example.com' } });
    expect(metric('cloudflare.dns.queries').tags).toMatchObject({ query_type: 'AAAA', response_code: 'NXDOMAIN', cached: 'false' });
  });

  it('guesses datasets from record fields', () => {
    expect(detectDataset({ ScriptName: 'w', Outcome: 'ok' })).toBe('workers_trace_events');
    expect(detectDataset({ QueryName: 'a.example', QueryType: 1 })).toBe('dns_logs');
    expect(detectDataset({ Action: 'block', Source: 'waf' })).toBe('firewall_events');
    expect(detectDataset({ RayID: '1', ClientRequestHost: 'a.example' })).toBe('http_requests');
    expect(detectDataset({ Message: 'audit entry' })).toBeNull();
  });
});

describe('drain lifecycle', () => {
  it('accepts but ignores deliveries to disabled drains', async () => {
    const { drain, url } = await createDrain('cloudflare', 'paused', { enabled: false });
    const res = await post(pathOf(url), zlib.gzipSync(fixture('drains/cloudflare-http_requests.ndjson')));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: 'disabled' });
    expect(stores.calls).toBe(0);
    await h.api('PATCH', `/drains/${drain.id}`, { enabled: true });
    expect((await post(pathOf(url), zlib.gzipSync(fixture('drains/cloudflare-http_requests.ndjson')))).json().logs).toBe(3);
  });

  it('refuses deliveries while the stored secrets cannot be decrypted', async () => {
    const { drain } = await createDrain('heroku', 'sealed', { secrets: { authorization: 'pw' } });
    await h.opsvorn.ctx.db.update(platformDrains).set({ secrets: 'enc:v1:AAAA' }).where(eq(platformDrains.id, drain.id));
    // Rotating drops the cached lookup, so the next delivery reads the damaged row.
    const { url } = await h.api<DrainWithToken>('POST', `/drains/${drain.id}/rotate`);
    const res = await post(pathOf(url), HELLO, { authorization: 'pw' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'secrets_unavailable', error: expect.stringContaining('could not be decrypted') });
    expect(stores.calls).toBe(0);
    expect(await getDrain(drain.id)).toMatchObject({ status: 'error', lastError: expect.stringContaining('enter them again'), secretFields: [] });

    const fixed = await h.api<Drain>('PATCH', `/drains/${drain.id}`, { secrets: { authorization: 'pw2' } });
    expect(fixed.secretFields).toEqual(['authorization']);
    expect((await post(pathOf(url), HELLO, { authorization: 'pw2' })).json()).toMatchObject({ status: 'ok', logs: 1 });
  });

  it('records drain usage under each platform', async () => {
    const sources = await h.api<Array<{ source: string; signals: string[]; lastDay: number }>>('GET', '/telemetry/sources');
    for (const platform of ['heroku', 'vercel', 'netlify', 'cloudflare']) {
      const s = sources.find((x) => x.source === platform);
      expect(s, platform).toBeDefined();
      expect(s!.lastDay, platform).toBeGreaterThan(0);
      expect(s!.signals, platform).toContain('logs');
    }
  });

  it('parses Heroku metric values with units', () => {
    expect(herokuValue('212.50MB')).toEqual({ value: 212.5 * 1024 ** 2, unit: 'byte' });
    expect(herokuValue('84ms')).toEqual({ value: 84, unit: 'millisecond' });
    expect(herokuValue('1.5s')).toEqual({ value: 1500, unit: 'millisecond' });
    expect(herokuValue('348836pages')).toEqual({ value: 348836, unit: null });
    expect(herokuValue('0.99723')).toEqual({ value: 0.99723, unit: null });
    expect(herokuValue('n/a')).toBeNull();
  });
});
