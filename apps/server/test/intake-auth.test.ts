import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MISSING_KEY_MESSAGE } from '../src/telemetry/intake/keys';
import { ProtoReader } from '../src/telemetry/intake/protobuf';
import { bootIntake, type Harness, type Json } from './intake-helpers';
import { stores } from './intake-stores';

vi.mock('../src/telemetry/metrics/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).metricsStore }));
vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

let h: Harness;
const previousCors = process.env.OPSVORN_INTAKE_CORS_ORIGINS;

beforeAll(async () => {
  // Read when the intake routes are registered.
  process.env.OPSVORN_INTAKE_CORS_ORIGINS = 'https://shop.example.com, http://localhost:5173/';
  h = await bootIntake();
});

afterAll(async () => {
  if (previousCors === undefined) delete process.env.OPSVORN_INTAKE_CORS_ORIGINS;
  else process.env.OPSVORN_INTAKE_CORS_ORIGINS = previousCors;
  await h?.close();
});

beforeEach(() => stores.reset());

const validate = (headers: Record<string, string>, url = '/api/v1/validate') => h.send('GET', url, undefined, { key: null, headers });
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const LOG = JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'auth test' } }] }] }] });
const sendLog = (headers: Record<string, string>) => h.send('POST', '/v1/logs', LOG, { key: null, headers: { 'content-type': 'application/json', ...headers } });

describe('ingest key authentication', () => {
  it('accepts the key in every supported place', async () => {
    const k = h.key;
    const styles: Array<[string, Record<string, string>, string?]> = [
      ['bearer', { authorization: `Bearer ${k}` }],
      ['token scheme', { authorization: `Token ${k}` }],
      ['bare authorization', { authorization: k }],
      ['DD-API-KEY', { 'dd-api-key': k }],
      ['X-Opsvorn-Key', { 'x-opsvorn-key': k }],
      ['X-Opsvorn-Key', { 'x-opsvorn-key': k }],
      ['X-API-Key', { 'x-api-key': k }],
      ['basic password (Loki/Prometheus)', { authorization: basic('tenant-1', k) }],
      ['basic username', { authorization: basic(k, '') }],
      ['Elasticsearch ApiKey id:key', { authorization: `ApiKey ${Buffer.from(`beats:${k}`).toString('base64')}` }],
      ['plain ApiKey', { authorization: `ApiKey ${k}` }],
      ['Splunk HEC scheme', { authorization: `Splunk ${k}` }],
      ['Firehose access key', { 'x-amz-firehose-access-key': k }],
      ['Honeycomb team header', { 'x-honeycomb-team': k }],
      ['api-key header', { 'api-key': k }],
      ['api-key query', {}, `/api/v1/validate?api-key=${k}`],
      ['api_key query', {}, `/api/v1/validate?api_key=${k}`],
    ];
    for (const [name, headers, url] of styles) {
      const res = await validate(headers, url);
      expect(res.statusCode, name).toBe(200);
    }
    const legacy = await h.send('POST', `/v1/input/${k}`, 'legacy', { key: null, headers: { 'content-type': 'text/plain' } });
    expect(legacy.statusCode).toBe(200);
  });

  it('answers 401 for missing and unknown keys, in the OTLP error format', async () => {
    const missing = await validate({});
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({ error: MISSING_KEY_MESSAGE });

    const unknown = await sendLog({ authorization: 'Bearer vgi_doesnotexist' });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json()).toEqual({ code: 16, message: 'Invalid or revoked ingest key', error: 'Invalid or revoked ingest key' });

    const proto = await h.send('POST', '/v1/traces', Buffer.alloc(0), { key: 'vgi_nope', headers: { 'content-type': 'application/x-protobuf' } });
    expect(proto.statusCode).toBe(401);
    expect(proto.headers['content-type']).toBe('application/x-protobuf');
    const status = new ProtoReader(proto.rawPayload);
    expect(status.tag()).toEqual([1, 0]);
    expect(status.uint32()).toBe(16);
    expect(stores.calls).toBe(0);
  });

  it('stops accepting a key as soon as it is revoked', async () => {
    const { key, token } = await h.api<{ key: Json; token: string }>('POST', '/ingest-keys', { name: 'Short-lived' });
    expect(token).toMatch(/^vgi_[A-Za-z0-9_-]{20,}$/);
    expect(key.prefix).toBe(token.slice(0, 12));
    expect((await validate({ authorization: `Bearer ${token}` })).statusCode).toBe(200);
    // Renaming keeps the key working.
    await h.api('PATCH', `/ingest-keys/${key.id}`, { name: 'Renamed' });
    expect((await validate({ authorization: `Bearer ${token}` })).statusCode).toBe(200);
    await h.api('DELETE', `/ingest-keys/${key.id}`);
    const res = await validate({ authorization: `Bearer ${token}` });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('Invalid or revoked ingest key');
  });

  it('records when a key was last used', async () => {
    const { key, token } = await h.api<{ key: Json; token: string }>('POST', '/ingest-keys', { name: 'Usage tracked' });
    expect(key.lastUsedAt).toBeNull();
    await validate({ 'x-opsvorn-key': token });
    let used: string | null = null;
    for (let i = 0; i < 50 && !used; i++) {
      const list = await h.api<Json[]>('GET', '/ingest-keys');
      used = list.find((k) => k.id === key.id)?.lastUsedAt ?? null;
      if (!used) await new Promise((r) => setTimeout(r, 20));
    }
    expect(used).not.toBeNull();
    expect(Math.abs(Date.parse(used!) - Date.now())).toBeLessThan(10_000);
  });

  it('accepts user API keys with the responder role or above', async () => {
    const viewerKey = await h.api<{ token: string }>('POST', '/api-keys', { name: 'Read only', role: 'viewer' });
    const res = await validate({ authorization: `Bearer ${viewerKey.token}` });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/responder role/);

    const responderKey = await h.api<{ token: string }>('POST', '/api-keys', { name: 'Shipper', role: 'responder' });
    expect((await sendLog({ 'dd-api-key': responderKey.token })).statusCode).toBe(200);
    expect(stores.logs).toHaveLength(1);
  });
});

describe('session authentication (UI test events)', () => {
  it('accepts same-origin sessions with the responder role', async () => {
    expect((await sendLog({ cookie: h.cookie })).statusCode).toBe(200);
    expect((await sendLog({ cookie: h.cookie, origin: 'http://localhost', 'sec-fetch-site': 'same-origin' })).statusCode).toBe(200);
    const responder = await h.addUser('Rita', 'responder');
    expect((await sendLog({ cookie: responder.cookie })).statusCode).toBe(200);
    expect(stores.logs).toHaveLength(3);
  });

  it('rejects cross-site requests, viewers and invalid sessions', async () => {
    const crossOrigin = await sendLog({ cookie: h.cookie, origin: 'https://evil.example' });
    expect(crossOrigin.statusCode).toBe(403);
    const crossSite = await sendLog({ cookie: h.cookie, 'sec-fetch-site': 'cross-site' });
    expect(crossSite.statusCode).toBe(403);

    const viewer = await h.addUser('Vera', 'viewer');
    const res = await sendLog({ cookie: viewer.cookie });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toMatch(/responder role/);

    expect((await sendLog({ cookie: 'opsvorn_session=garbage' })).statusCode).toBe(401);
    expect(stores.calls).toBe(0);
  });
});

describe('CORS for browser SDKs', () => {
  it('answers preflights for allowed origins without authentication', async () => {
    const res = await h.opsvorn.app.inject({
      method: 'OPTIONS',
      url: '/v1/traces',
      headers: { origin: 'https://shop.example.com', 'access-control-request-method': 'POST', 'access-control-request-headers': 'Content-Type, X-Custom-Header' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://shop.example.com');
    expect(res.headers['access-control-allow-methods']).toBe('POST, OPTIONS');
    expect(String(res.headers['access-control-allow-headers'])).toContain('x-custom-header');
    expect(String(res.headers['access-control-allow-headers'])).toContain('authorization');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();

    const other = await h.opsvorn.app.inject({ method: 'OPTIONS', url: '/v1/logs', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(other.statusCode).toBe(204);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('lets admins allow more sites, with subdomain wildcards', async () => {
    const ask = async (origin: string) =>
      (await h.opsvorn.app.inject({ method: 'OPTIONS', url: '/v1/traces', headers: { origin, 'access-control-request-method': 'POST' } })).headers['access-control-allow-origin'];
    expect(await ask('https://eu.app.example.org')).toBeUndefined();
    const saved = await h.api('PUT', '/telemetry/browser-origins', { origins: ['https://*.app.example.org/', 'https://www.example.org'] });
    expect(saved).toEqual({ origins: ['https://*.app.example.org', 'https://www.example.org'] });
    expect(await ask('https://eu.app.example.org')).toBe('https://eu.app.example.org');
    expect(await ask('https://www.example.org')).toBe('https://www.example.org');
    expect(await ask('https://shop.example.com')).toBe('https://shop.example.com');
    expect(await ask('https://evil.example.org')).toBeUndefined();

    const setup = await h.api('GET', '/telemetry/setup');
    expect(setup.browserOrigins).toEqual(saved.origins);
    expect(setup.corsOrigins).toEqual(['https://shop.example.com', 'http://localhost:5173', ...saved.origins]);
    expect((await h.apiRaw('PUT', '/telemetry/browser-origins', { origins: ['shop.example.com'] })).statusCode).toBe(400);
  });

  it('adds CORS headers to responses, including errors', async () => {
    const ok = await sendLog({ origin: 'http://localhost:5173', 'x-opsvorn-key': h.key });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    const denied = await sendLog({ origin: 'http://localhost:5173' });
    expect(denied.statusCode).toBe(401);
    expect(denied.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });
});
