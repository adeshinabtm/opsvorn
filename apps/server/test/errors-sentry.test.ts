// Sentry SDK compatibility: the store and envelope endpoints with the DSN key in X-Sentry-Auth, the
// query string or the envelope header; gzip bodies; sessions feeding crash-free rates; key rotation,
// CORS preflights and the per-project rate limit.
import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootRum, type Json, type RumHarness } from './rum-helpers';

let h: RumHarness;
let project: Json;
const savedLimit = process.env.OPSVORN_ERRORS_RATE_LIMIT;

beforeAll(async () => {
  // Read when the routes are registered: 2 events/s with a burst of 10 per project.
  process.env.OPSVORN_ERRORS_RATE_LIMIT = '2';
  h = await bootRum();
  project = await h.api<Json>('POST', '/errors/projects', { name: 'Storefront web', service: 'storefront', env: 'production', platform: 'javascript' });
});

afterAll(async () => {
  if (savedLimit === undefined) delete process.env.OPSVORN_ERRORS_RATE_LIMIT;
  else process.env.OPSVORN_ERRORS_RATE_LIMIT = savedLimit;
  await h?.close();
});

const sentryAuth = (key: string) => `Sentry sentry_version=7, sentry_client=sentry.javascript.browser/8.0.0, sentry_key=${key}`;
const newEventId = () => randomUUID().replace(/-/g, '');

function sentryEvent(p: Json = {}): Json {
  return {
    event_id: newEventId(),
    timestamp: Date.now() / 1000,
    platform: 'javascript',
    level: 'error',
    release: 'storefront@3.2.0',
    environment: 'production',
    user: { id: '42', email: 'sam@example.com' },
    tags: { feature: 'cart' },
    contexts: { browser: { name: 'Chrome', version: '120.0' }, os: { name: 'macOS', version: '14.2' } },
    request: { url: 'https://shop.example.com/cart', method: 'GET' },
    sdk: { name: 'sentry.javascript.browser', version: '8.0.0' },
    exception: {
      values: [
        {
          type: 'TypeError',
          value: "Cannot read properties of null (reading 'qty')",
          mechanism: { type: 'onerror', handled: false },
          stacktrace: {
            frames: [
              { filename: 'https://shop.example.com/assets/vendor.js', function: 'invoke', lineno: 1, colno: 100, in_app: false },
              { filename: 'https://shop.example.com/src/cart/CartRow.tsx', function: 'CartRow', lineno: 31, colno: 9, in_app: true },
            ],
          },
        },
      ],
    },
    ...p,
  };
}

const envelope = (header: Json, items: Array<[Json, Json]>) => [JSON.stringify(header), ...items.flatMap(([ih, p]) => [JSON.stringify(ih), JSON.stringify(p)])].join('\n') + '\n';

const post = (url: string, payload: string | Buffer, headers: Record<string, string> = {}) =>
  h.opsvorn.app.inject({ method: 'POST', url, payload, headers: { 'content-type': 'application/json', ...headers } });

const storefrontIssues = async () => (await h.api<Json>('GET', '/errors/issues?status=all&q=service:storefront')).issues as Json[];

describe('Sentry SDK intake', () => {
  it('creates a project with a DSN', async () => {
    expect(project).toMatchObject({ name: 'Storefront web', service: 'storefront', active: true });
    expect(project.publicKey).toMatch(/^[0-9a-f]{32}$/);
    expect(project.dsn).toBe(`http://${project.publicKey}@opsvorn.test/${project.id}`);
    const viewer = await h.addUser('Val', 'viewer');
    expect((await h.apiRaw('POST', '/errors/projects', { name: 'x', service: 'x' }, viewer.cookie)).statusCode).toBe(403);
  });

  it('takes events on the store endpoint', async () => {
    const ev = sentryEvent();
    const res = await post(`/api/${project.id}/store/`, JSON.stringify(ev), { 'x-sentry-auth': sentryAuth(project.publicKey), origin: 'https://shop.example.com' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: ev.event_id });
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.example.com');

    const [issue] = await storefrontIssues();
    expect(issue).toMatchObject({ errorType: 'TypeError', platform: 'javascript', envs: ['production'], sources: ['sdk'], lastRelease: '3.2.0', handled: false, count: 1, userCount: 1 });
    expect(issue!.culprit).toContain('CartRow');
    const d = await h.api<Json>('GET', `/errors/issues/${issue!.id}`);
    expect(d.latestEvent).toMatchObject({ eventId: ev.event_id, tags: expect.objectContaining({ browser: 'Chrome', os: 'macOS', feature: 'cart' }) });
    expect(d.latestEvent.frames[0]).toMatchObject({ function: 'CartRow', inApp: true });
  });

  it('takes gzip envelopes with the key in the query string, skipping item types it does not use', async () => {
    const ev = sentryEvent({ event_id: newEventId(), exception: { values: [{ type: 'ChunkLoadError', value: 'Loading chunk 7 failed.' }] } });
    const body = envelope({ event_id: ev.event_id, sent_at: new Date().toISOString() }, [
      [{ type: 'event' }, ev],
      [{ type: 'transaction' }, { type: 'transaction', transaction: '/cart', spans: [] }],
      [{ type: 'client_report' }, { discarded_events: [] }],
    ]);
    const res = await post(`/api/${project.id}/envelope/?sentry_key=${project.publicKey}&sentry_version=7`, gzipSync(body), {
      'content-type': 'application/x-sentry-envelope',
      'content-encoding': 'gzip',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: ev.event_id });
    const issues = await storefrontIssues();
    expect(issues.map((i) => i.errorType).sort()).toEqual(['ChunkLoadError', 'TypeError']);

    // A retried envelope is not counted twice.
    await post(`/api/${project.id}/envelope/?sentry_key=${project.publicKey}`, body, { 'content-type': 'text/plain;charset=UTF-8' });
    expect((await storefrontIssues()).find((i) => i.errorType === 'ChunkLoadError')!.count).toBe(1);
  });

  it('reads the key from the envelope header and records sessions for release health', async () => {
    const iso = new Date().toISOString();
    const attrs = { release: 'storefront@3.2.0', environment: 'production' };
    const body = envelope({ dsn: project.dsn, sent_at: iso }, [
      [{ type: 'session' }, { sid: randomUUID(), did: 'user-1', init: true, started: iso, timestamp: iso, status: 'ok', errors: 0, attrs }],
      [{ type: 'sessions' }, { aggregates: [{ started: iso, exited: 95, errored: 2, crashed: 3 }], attrs }],
    ]);
    const res = await post(`/api/${project.id}/envelope/`, body, { 'content-type': 'text/plain;charset=UTF-8' });
    expect(res.statusCode).toBe(200);

    const { releases } = await h.api<Json>('GET', '/errors/releases?service=storefront');
    expect(releases).toEqual([expect.objectContaining({ version: '3.2.0', sessions: 101, crashedSessions: 3, crashFreeSessions: 97.03 })]);

    // A DSN of another project in the header does not authenticate this one.
    const other = envelope({ dsn: `http://${project.publicKey}@opsvorn.test/999` }, [[{ type: 'event' }, sentryEvent()]]);
    expect((await post(`/api/${project.id}/envelope/`, other, { 'content-type': 'text/plain' })).statusCode).toBe(401);
  });

  it('rejects unknown and rotated keys with x-sentry-error', async () => {
    const wrong = await post(`/api/${project.id}/store/?sentry_key=${'0'.repeat(32)}`, JSON.stringify(sentryEvent()));
    expect(wrong.statusCode).toBe(401);
    expect(wrong.headers['x-sentry-error']).toMatch(/DSN/);
    expect((await post(`/api/abc/store/?sentry_key=${project.publicKey}`, JSON.stringify(sentryEvent()))).statusCode).toBe(400);

    const rotated = await h.api<Json>('POST', `/errors/projects/${project.id}/rotate`);
    expect(rotated.publicKey).not.toBe(project.publicKey);
    const old = await post(`/api/${project.id}/store/`, JSON.stringify(sentryEvent()), { 'x-sentry-auth': sentryAuth(project.publicKey) });
    expect(old.statusCode).toBe(401);
    expect(old.headers['x-sentry-error']).toBe('Invalid or revoked DSN');
    const fresh = await post(`/api/${project.id}/store/`, JSON.stringify(sentryEvent()), { 'x-sentry-auth': sentryAuth(rotated.publicKey) });
    expect(fresh.statusCode).toBe(200);
    project = rotated;
  });

  it('answers CORS preflights', async () => {
    const res = await h.opsvorn.app.inject({
      method: 'OPTIONS',
      url: `/api/${project.id}/envelope/`,
      headers: { origin: 'https://shop.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.example.com');
    expect(String(res.headers['access-control-allow-methods'])).toContain('POST');
    expect(String(res.headers['access-control-allow-headers'])).toContain('x-sentry-auth');
  });

  it('rate limits a project and says when to retry', async () => {
    const all = await Promise.all(Array.from({ length: 30 }, () => post(`/api/${project.id}/store/`, JSON.stringify(sentryEvent()), { 'x-sentry-auth': sentryAuth(project.publicKey) })));
    const statuses = all.map((r) => r.statusCode);
    expect(statuses).toContain(200);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(15);
    const limited = all.find((r) => r.statusCode === 429)!;
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.headers['x-sentry-rate-limits']).toMatch(/::project$/);
  });
});
