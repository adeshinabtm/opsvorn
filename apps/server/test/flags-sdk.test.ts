// The public SDK surface of feature flags: OFREP single and bulk evaluation, the config document for
// local evaluation, key handling and browser rules (CORS, origins), the exposure and event intake,
// the served SDK bundle, the server-sent event stream, and the JS SDK itself against a live server.
import type { AddressInfo } from 'node:net';
import vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { flagsSdk } from '../src/flags/sdk';
import { bootFlags, type FlagsHarness, type Json } from './flags-helpers';

let h: FlagsHarness;
let serverKey: { id: string; key: string };
let clientKey: { id: string; key: string };
let browserKey: { id: string; key: string };
let base = '';

const APP = 'https://app.acme.test';
const PRO = { targetingKey: 'u-pro', plan: 'pro' };
const FREE = { targetingKey: 'u-free', plan: 'free' };

const ofrep = (key: string | null, flag: string | null, body: unknown = { context: PRO }, headers?: Record<string, string>) =>
  h.sdk('POST', flag ? `/ofrep/v1/evaluate/flags/${flag}` : '/ofrep/v1/evaluate/flags', key, body, headers);

const toggle = (flag: string, enabled: boolean) => h.api('POST', `/flags/${flag}/envs/production/toggle`, { enabled });

async function exposureTotal(flag: string): Promise<number> {
  return (await h.api<Json>('GET', `/flags/${flag}/exposures?env=production`)).total;
}

/** Resolves when `check` passes, polling every 20 ms; fails after `ms`. */
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface SseEvent {
  event: string;
  id: string | null;
  data: string;
}

/** Opens an event stream with fetch and reads it one event at a time. */
async function openStream(path: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const res = await fetch(base + path, { headers: { accept: 'text/event-stream', ...headers }, signal: controller.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let ended = false;
  return {
    res,
    /** The next event, or null once the server ends the stream. Comments and the retry hint are skipped. */
    async next(ms = 3000): Promise<SseEvent | null> {
      const deadline = Date.now() + ms;
      for (;;) {
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev: SseEvent = { event: 'message', id: null, data: '' };
          let fields = 0;
          for (const line of block.split('\n')) {
            const colon = line.indexOf(':');
            if (colon === 0) continue;
            const field = line.slice(0, colon);
            const value = line.slice(colon + 1).replace(/^ /, '');
            if (field === 'event') ev.event = value;
            else if (field === 'id') ev.id = value;
            else if (field === 'data') ev.data += value;
            else continue;
            fields++;
          }
          if (fields) return ev;
          idx = buf.indexOf('\n\n');
        }
        if (ended) return null;
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('no event within the time limit');
        let timer: NodeJS.Timeout | undefined;
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('no event within the time limit')), left);
          }),
        ]).finally(() => clearTimeout(timer));
        if (chunk.done) ended = true;
        else buf += decoder.decode(chunk.value, { stream: true });
      }
    },
    close: () => controller.abort(),
  };
}

/** Runs the served (minified) SDK the way a browser would: a fresh global scope with fetch. */
function loadSdk(): any {
  const sandbox: Record<string, unknown> = { fetch, TextDecoder, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, console };
  vm.createContext(sandbox);
  vm.runInContext(flagsSdk().js, sandbox, { filename: 'sdk.js' });
  return sandbox.OpsvornFlags;
}

/** A fetch that records what the SDK sends. */
function spyFetch() {
  const calls: Array<{ path: string; method: string; body: any }> = [];
  const fn = (url: string, init?: RequestInit) => {
    const path = String(url).slice(base.length);
    calls.push({ path, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    return fetch(url, init);
  };
  return { calls, fn };
}

beforeAll(async () => {
  h = await bootFlags();
  await h.createFlag({ key: 'checkout-v2', name: 'New checkout', clientSide: true });
  await h.configure('checkout-v2', 'production', {
    enabled: true,
    rules: [{ id: 'pro', name: 'Pro plan', conditions: [{ attribute: 'plan', op: 'in', values: ['pro'] }], serve: { variation: 'on' } }],
    fallthrough: { variation: 'off' },
  });
  await h.createFlag({
    key: 'banner-text',
    type: 'string',
    variations: [
      { key: 'hello', value: 'Hello' },
      { key: 'welcome', value: 'Welcome back' },
    ],
  });
  await h.configure('banner-text', 'production', { enabled: true, fallthrough: { variation: 'welcome' } });
  await h.createFlag({ key: 'gradual', clientSide: true });
  await h.configure('gradual', 'production', {
    enabled: true,
    fallthrough: {
      rollout: {
        weights: [
          { variation: 'on', weight: 50_000 },
          { variation: 'off', weight: 50_000 },
        ],
      },
    },
  });
  // Client-side, but gated on a server-only flag that serves the wrong variation.
  await h.createFlag({ key: 'gated', clientSide: true });
  await h.configure('gated', 'production', { enabled: true, prerequisites: [{ flagKey: 'banner-text', variations: ['hello'] }] });
  await h.createFlag({ key: 'dormant', clientSide: true });

  serverKey = await h.sdkKey('production', 'server');
  clientKey = await h.sdkKey('production', 'client');
  browserKey = await h.sdkKey('production', 'client', [APP, 'https://*.acme.test']);

  await h.opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(h.opsvorn.app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  // Streams the SDK aborts while still connecting leave sockets that never send a byte. The server does
  // not count those as idle, so close would wait for the client's keep-alive timeout without this.
  h?.opsvorn.app.server.closeAllConnections();
  await h?.close();
});

describe('flags SDK surface', () => {
  it('evaluates one flag over OFREP', async () => {
    const pro = await ofrep(serverKey.key, 'checkout-v2');
    expect(pro.statusCode).toBe(200);
    expect(pro.json()).toEqual({ key: 'checkout-v2', value: true, reason: 'TARGETING_MATCH', variant: 'on', metadata: { version: expect.any(Number), ruleId: 'pro' } });
    expect((await ofrep(serverKey.key, 'checkout-v2', { context: FREE })).json()).toMatchObject({ value: false, variant: 'off', reason: 'DEFAULT' });
    expect((await ofrep(serverKey.key, 'banner-text')).json()).toMatchObject({ value: 'Welcome back', variant: 'welcome' });
    expect((await ofrep(serverKey.key, 'dormant')).json()).toMatchObject({ value: false, reason: 'DISABLED' });
    expect((await ofrep(serverKey.key, 'gated')).json()).toMatchObject({ value: false, variant: 'off', reason: 'PREREQUISITE_FAILED' });
    // No body at all is an empty context.
    expect((await h.sdk('POST', '/ofrep/v1/evaluate/flags/checkout-v2', serverKey.key)).json()).toMatchObject({ value: false, reason: 'DEFAULT' });
    const split = (await ofrep(serverKey.key, 'gradual', { context: { targetingKey: 'u-1' } })).json();
    expect(split.reason).toBe('SPLIT');
    // Sticky: the same unit gets the same variation every time.
    expect((await ofrep(serverKey.key, 'gradual', { context: { targetingKey: 'u-1' } })).json().variant).toBe(split.variant);

    const missing = await ofrep(serverKey.key, 'nope');
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ key: 'nope', errorCode: 'FLAG_NOT_FOUND', errorDetails: 'Flag "nope" was not found' });
    const noUnit = await ofrep(serverKey.key, 'gradual', { context: { plan: 'pro' } });
    expect(noUnit.statusCode).toBe(400);
    expect(noUnit.json()).toMatchObject({ key: 'gradual', errorCode: 'TARGETING_KEY_MISSING' });
    const badJson = await ofrep(serverKey.key, 'checkout-v2', '{"context":', { 'content-type': 'application/json' });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toMatchObject({ key: 'checkout-v2', errorCode: 'PARSE_ERROR' });
    const badContext = await ofrep(serverKey.key, 'checkout-v2', { context: ['pro'] });
    expect(badContext.statusCode).toBe(400);
    expect(badContext.json()).toMatchObject({ errorCode: 'INVALID_CONTEXT', errorDetails: '"context" must be an object' });

    // Client keys only see client-side flags, but server-only prerequisites still apply.
    expect((await ofrep(clientKey.key, 'checkout-v2')).json()).toMatchObject({ value: true });
    expect((await ofrep(clientKey.key, 'banner-text')).statusCode).toBe(404);
    expect((await ofrep(clientKey.key, 'gated')).json()).toMatchObject({ reason: 'PREREQUISITE_FAILED' });

    // Single evaluations count as exposures of the variant served.
    expect(await exposureTotal('banner-text')).toBe(1);
  });

  it('evaluates every flag over OFREP with a conditional ETag', async () => {
    const dormantExposures = await exposureTotal('dormant');
    const res = await ofrep(serverKey.key, null);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-cache');
    const body = res.json();
    expect(body.metadata).toEqual({ environment: 'production', revision: expect.any(Number) });
    expect(body.flags.map((f: Json) => f.key)).toEqual(['banner-text', 'checkout-v2', 'dormant', 'gated', 'gradual']);
    expect(body.flags.find((f: Json) => f.key === 'checkout-v2')).toMatchObject({ value: true, variant: 'on' });

    const etag = String(res.headers.etag);
    expect(etag).toMatch(/^"b-[\w-]+"$/);
    const same = await ofrep(serverKey.key, null, { context: PRO }, { 'if-none-match': `W/${etag}` });
    expect(same.statusCode).toBe(304);
    expect(same.body).toBe('');
    // The answer depends on the context and on what the key may see.
    expect((await ofrep(serverKey.key, null, { context: FREE })).headers.etag).not.toBe(etag);
    const client = await ofrep(clientKey.key, null, { context: PRO }, { 'if-none-match': etag });
    expect(client.statusCode).toBe(200);
    expect(client.json().flags.map((f: Json) => f.key)).toEqual(['checkout-v2', 'dormant', 'gated', 'gradual']);

    // A flag that cannot be evaluated for this context is reported in place.
    const noUnit = await ofrep(clientKey.key, null, { context: { plan: 'pro' } });
    expect(noUnit.json().flags.find((f: Json) => f.key === 'gradual')).toMatchObject({ errorCode: 'TARGETING_KEY_MISSING' });

    await toggle('dormant', true);
    const after = await ofrep(serverKey.key, null, { context: PRO }, { 'if-none-match': etag });
    expect(after.statusCode).toBe(200);
    expect(after.json().metadata.revision).toBeGreaterThan(body.metadata.revision);
    await toggle('dormant', false);

    // Bulk evaluations mark flags as used without counting exposures.
    expect(await exposureTotal('dormant')).toBe(dormantExposures);
    await h.createFlag({ key: 'bulk-only' });
    expect((await h.api<Json>('GET', '/flags/bulk-only')).envs.production.lastEvaluatedAt).toBeNull();
    await ofrep(serverKey.key, null);
    expect(await exposureTotal('bulk-only')).toBe(0);
    expect((await h.api<Json>('GET', '/flags/bulk-only')).envs.production.lastEvaluatedAt).toEqual(expect.any(String));
    await h.api('POST', '/flags/bulk-only/archive');

    const conf = await h.sdk('GET', '/ofrep/v1/configuration', clientKey.key);
    expect(conf.json()).toMatchObject({ name: 'Opsvorn', capabilities: { cacheInvalidation: { polling: { enabled: true } } } });
  });

  it('serves the config document to server keys only', async () => {
    await h.createFlag({ key: 'retired', clientSide: true });
    await h.api('POST', '/flags/retired/archive');
    const res = await h.sdk('GET', '/flags/v1/config', serverKey.key);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    const doc = res.json();
    expect(doc).toMatchObject({ environment: 'production', revision: expect.any(Number), generatedAt: expect.any(String) });
    expect(Object.keys(doc.flags)).toEqual(['banner-text', 'checkout-v2', 'dormant', 'gated', 'gradual']);
    expect(doc.flags['checkout-v2']).toMatchObject({ enabled: true, clientSide: true, salt: expect.any(String), fallthrough: { variation: 'off' } });

    const etag = String(res.headers.etag);
    expect(etag).toMatch(new RegExp(`^"production-${doc.revision}-`));
    for (const header of [etag, `W/${etag}`, `"stale", ${etag}`, '*']) {
      expect((await h.sdk('GET', '/flags/v1/config', serverKey.key, undefined, { 'if-none-match': header })).statusCode).toBe(304);
    }
    await h.api('POST', '/flags/segments', { key: 'staff', name: 'Staff', included: ['u-staff'] });
    const next = await h.sdk('GET', '/flags/v1/config', serverKey.key, undefined, { 'if-none-match': etag });
    expect(next.statusCode).toBe(200);
    expect(next.json().segments.staff).toMatchObject({ included: ['u-staff'] });
    expect(next.json().revision).toBeGreaterThan(doc.revision);

    const client = await h.sdk('GET', '/flags/v1/config', clientKey.key);
    expect(client.statusCode).toBe(403);
    expect(client.json().error).toMatch(/needs a server key/);
  });

  it('accepts keys in a header or the query string and rejects bad ones', async () => {
    const missing = await h.sdk('GET', '/flags/v1/config', null);
    expect(missing.statusCode).toBe(401);
    expect(missing.json()).toEqual({ error: 'Missing SDK key: send it as "Authorization: Bearer <key>"' });
    const ofrepMissing = await ofrep(null, 'checkout-v2');
    expect(ofrepMissing.statusCode).toBe(401);
    expect(ofrepMissing.json()).toMatchObject({ key: 'checkout-v2', errorDetails: expect.stringMatching(/Missing SDK key/) });
    expect((await h.sdk('GET', '/flags/v1/config', 'vgf_srv_not-a-real-key')).json()).toEqual({ error: 'Invalid or revoked SDK key' });
    expect((await h.sdk('GET', '/flags/v1/config', null, undefined, { 'x-api-key': serverKey.key })).statusCode).toBe(200);
    expect((await h.sdk('GET', `/flags/v1/config?key=${serverKey.key}`, null)).statusCode).toBe(200);

    const spare = await h.sdkKey('production', 'server');
    expect((await h.sdk('GET', '/flags/v1/config', spare.key)).statusCode).toBe(200);
    await h.api('POST', `/flags/sdk-keys/${spare.id}/revoke`);
    expect((await h.sdk('GET', '/flags/v1/config', spare.key)).statusCode).toBe(401);
    const listed = await h.api<Json[]>('GET', '/flags/sdk-keys');
    expect(listed.find((k) => k.id === serverKey.id)?.lastUsedAt).toEqual(expect.any(String));
  });

  it('keeps server keys out of browsers and client keys on their origins', async () => {
    const leaked = await ofrep(serverKey.key, 'checkout-v2', { context: PRO }, { origin: APP });
    expect(leaked.statusCode).toBe(403);
    expect(leaked.json().errorDetails).toMatch(/Server SDK keys must not be used in browsers/);
    // The browser may read the error.
    expect(leaked.headers['access-control-allow-origin']).toBe(APP);

    const ok = await ofrep(browserKey.key, null, { context: PRO }, { origin: APP });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['access-control-allow-origin']).toBe(APP);
    expect(ok.headers['access-control-expose-headers']).toBe('etag, retry-after');
    expect(ok.headers.vary).toMatch(/Origin/);
    expect((await ofrep(browserKey.key, null, { context: PRO }, { origin: 'https://shop.acme.test' })).statusCode).toBe(200);

    const foreign = await ofrep(browserKey.key, null, { context: PRO }, { origin: 'https://evil.test' });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().errorDetails).toBe('Origin https://evil.test is not allowed for this SDK key');
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();
    expect((await ofrep(browserKey.key, null)).json().errorDetails).toBe('Origin (none) is not allowed for this SDK key');
    // A client key without origins works anywhere, apps and scripts included.
    expect((await ofrep(clientKey.key, null, { context: PRO }, { origin: 'https://evil.test' })).statusCode).toBe(200);

    const pre = await h.opsvorn.app.inject({
      method: 'OPTIONS',
      url: '/ofrep/v1/evaluate/flags',
      headers: { origin: APP, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' },
    });
    expect(pre.statusCode).toBe(204);
    expect(pre.headers).toMatchObject({
      'access-control-allow-origin': APP,
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-max-age': '86400',
    });
    const odd = await h.opsvorn.app.inject({ method: 'OPTIONS', url: '/flags/v1/stream', headers: { origin: APP, 'access-control-request-headers': 'authorization, <script>' } });
    expect(odd.headers['access-control-allow-headers']).toBe('authorization, content-type, if-none-match, last-event-id, x-api-key');
  });

  it('takes exposures and events, beacons included', async () => {
    const before = await exposureTotal('checkout-v2');
    const res = await h.sdk('POST', '/flags/v1/exposures', clientKey.key, {
      exposures: [
        { flagKey: 'checkout-v2', variant: 'on', count: 3, units: ['u-1'] },
        { flagKey: 'checkout-v2', variant: 'bogus' },
        { flagKey: 'banner-text', variant: 'hello' },
        { flagKey: 'ghost', variant: 'on' },
      ],
    });
    expect(res.statusCode).toBe(202);
    // A client key cannot report server-only flags; unknown variants only count as usage.
    expect(res.json()).toEqual({ accepted: 2 });
    expect(await exposureTotal('checkout-v2')).toBe(before + 3);

    const beacon = await h.sdk('POST', '/flags/v1/exposures', clientKey.key, JSON.stringify({ exposures: [{ flagKey: 'checkout-v2', variant: 'off' }] }), { 'content-type': 'text/plain' });
    expect(beacon.statusCode).toBe(202);
    expect(await exposureTotal('checkout-v2')).toBe(before + 4);
    const garbled = await h.sdk('POST', '/flags/v1/exposures', clientKey.key, '{oops', { 'content-type': 'text/plain' });
    expect(garbled.statusCode).toBe(400);
    expect(garbled.json()).toEqual({ error: 'The request body is not valid JSON' });

    const track = await h.sdk('POST', '/flags/v1/track', clientKey.key, { events: [{ name: 'purchase', unit: 'u-1', value: 12.5 }, { name: 'signup', unit: 'u-2' }] });
    expect(track.statusCode).toBe(202);
    // Nothing measures these events yet, so none is kept.
    expect(track.json()).toEqual({ accepted: 2, stored: 0 });
    expect((await h.sdk('POST', '/flags/v1/track', clientKey.key, { events: [{ name: 'purchase' }] })).statusCode).toBe(400);
  });

  it('serves the SDK bundle with long caching', async () => {
    const res = await h.opsvorn.app.inject({ method: 'GET', url: '/flags/v1/sdk.js' });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'public, max-age=3600, stale-while-revalidate=86400',
      'access-control-allow-origin': '*',
      'cross-origin-resource-policy': 'cross-origin',
    });
    expect(res.body).toContain('OpsvornFlags');
    // Minified: the source's comments are gone.
    expect(res.body).not.toContain('Source conventions');
    const etag = String(res.headers.etag);
    expect((await h.opsvorn.app.inject({ method: 'GET', url: '/flags/v1/sdk.js', headers: { 'if-none-match': etag } })).statusCode).toBe(304);

    const mjs = await h.opsvorn.app.inject({ method: 'GET', url: '/flags/v1/sdk.mjs' });
    expect(mjs.headers.etag).not.toBe(etag);
    expect(mjs.body.trimEnd().endsWith('export default globalThis.OpsvornFlags;')).toBe(true);
    expect(loadSdk().VERSION).toBe(flagsSdk().version);
  });

  it('streams config changes to server keys and change notices to client keys', async () => {
    const server = await openStream('/flags/v1/stream', { authorization: `Bearer ${serverKey.key}` });
    expect(server.res.status).toBe(200);
    expect(server.res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const first = (await server.next())!;
    expect(first.event).toBe('config');
    const doc = JSON.parse(first.data);
    expect(first.id).toBe(String(doc.revision));
    expect(doc.flags['checkout-v2'].enabled).toBe(true);

    // EventSource cannot send headers, so client keys may come in the query string.
    const client = await openStream(`/flags/v1/stream?key=${browserKey.key}`, { origin: APP });
    expect(client.res.headers.get('access-control-allow-origin')).toBe(APP);
    expect(JSON.parse((await client.next())!.data)).toEqual({ environment: 'production', revision: doc.revision });

    await toggle('checkout-v2', false);
    const pushed = (await server.next())!;
    expect(pushed.event).toBe('config');
    expect(JSON.parse(pushed.data)).toMatchObject({ revision: doc.revision + 1, flags: { 'checkout-v2': { enabled: false } } });
    expect(await client.next()).toEqual({ event: 'change', id: String(doc.revision + 1), data: JSON.stringify({ environment: 'production', revision: doc.revision + 1 }) });
    await toggle('checkout-v2', true);
    await server.next();
    await client.next();

    // Revoking a key ends its streams at once; others stay open.
    const spare = await h.sdkKey('production', 'server');
    const doomed = await openStream('/flags/v1/stream', { 'x-api-key': spare.key });
    await doomed.next();
    await h.api('POST', `/flags/sdk-keys/${spare.id}/revoke`);
    expect(await doomed.next()).toBeNull();

    // So does deleting the environment.
    await h.api('POST', '/flags/environments', { key: 'edge', name: 'Edge', copyFrom: 'production' });
    const edgeKey = await h.sdkKey('edge', 'server');
    const edge = await openStream('/flags/v1/stream', { authorization: `Bearer ${edgeKey.key}` });
    expect(JSON.parse((await edge.next())!.data).environment).toBe('edge');
    await h.api('DELETE', '/flags/environments/edge');
    expect(await edge.next()).toBeNull();
    expect((await h.sdk('GET', '/flags/v1/config', edgeKey.key)).statusCode).toBe(401);

    // The server key's stream outlived all of that.
    await toggle('dormant', true);
    let ev = await server.next();
    while (ev && !JSON.parse(ev.data).flags.dormant.enabled) ev = await server.next();
    expect(ev?.event).toBe('config');
    await toggle('dormant', false);
    server.close();
    client.close();
  });

  it('evaluates locally with a server key, follows the stream and reports exposures', async () => {
    const OpsvornFlags = loadSdk();
    const spy = spyFetch();
    const client = OpsvornFlags.createClient({ url: `${base}/`, sdkKey: serverKey.key, fetch: spy.fn, logger: null, flushIntervalMs: 60_000 });
    expect(client.mode).toBe('local');
    expect(client.isReady()).toBe(false);
    expect(client.getBooleanDetails('checkout-v2', true)).toMatchObject({ value: true, reason: 'ERROR', errorCode: 'PROVIDER_NOT_READY' });
    await client.ready();
    expect(client.isReady()).toBe(true);

    expect(client.getBooleanValue('checkout-v2', false, PRO)).toBe(true);
    expect(client.getBooleanDetails('checkout-v2', true, FREE)).toMatchObject({ value: false, variant: 'off', reason: 'DEFAULT', flagMetadata: { version: expect.any(Number) } });
    expect(client.getStringValue('banner-text', 'Hi')).toBe('Welcome back');
    // Type mismatches and unknown flags fall back to the default and are not exposures.
    expect(client.getStringDetails('checkout-v2', 'x', PRO)).toMatchObject({ value: 'x', reason: 'ERROR', errorCode: 'TYPE_MISMATCH' });
    expect(client.getBooleanDetails('nope', true)).toMatchObject({ value: true, errorCode: 'FLAG_NOT_FOUND' });
    expect(client.getBooleanDetails('gradual', true, { plan: 'pro' })).toMatchObject({ value: true, errorCode: 'TARGETING_KEY_MISSING' });
    expect(client.allFlags(PRO)).toEqual({ 'banner-text': 'Welcome back', 'checkout-v2': true, dormant: false, gated: false, gradual: expect.any(Boolean) });

    // The stream pushes the new config: no polling needed.
    const changed: string[][] = [];
    client.on('change', (e: { flagKeys: string[] }) => changed.push(e.flagKeys));
    await until(() => spy.calls.some((c) => c.path === '/flags/v1/stream'));
    await toggle('checkout-v2', false);
    await until(() => changed.length > 0);
    expect(changed[0]).toEqual(['checkout-v2']);
    expect(client.getBooleanValue('checkout-v2', true, PRO)).toBe(false);
    await toggle('checkout-v2', true);
    // allFlags() reads without counting exposures.
    await until(() => client.allFlags(PRO)['checkout-v2'] === true);

    client.track('purchase', { context: PRO, value: 42 });
    client.track('no-unit');
    const before = await exposureTotal('checkout-v2');
    await client.close();
    const sent = spy.calls.find((c) => c.path === '/flags/v1/exposures')!.body.exposures;
    expect(sent).toEqual(
      expect.arrayContaining([
        { flagKey: 'checkout-v2', variant: 'on', count: 1, units: ['u-pro'] },
        { flagKey: 'checkout-v2', variant: 'off', count: 2, units: ['u-free', 'u-pro'] },
        { flagKey: 'banner-text', variant: 'welcome', count: 1, units: [] },
      ]),
    );
    expect(spy.calls.find((c) => c.path === '/flags/v1/track')!.body.events).toEqual([{ name: 'purchase', unit: 'u-pro', value: 42, ts: expect.any(Number) }]);
    expect(await exposureTotal('checkout-v2')).toBe(before + 3);
    // Closed clients serve defaults and make no more requests.
    const made = spy.calls.length;
    expect(client.getBooleanValue('checkout-v2', false, PRO)).toBe(false);
    await new Promise((r) => setTimeout(r, 50));
    expect(spy.calls.length).toBe(made);
  });

  it('evaluates remotely with a client key for one context at a time', async () => {
    const OpsvornFlags = loadSdk();
    const client = OpsvornFlags.createClient({ url: base, sdkKey: clientKey.key, context: PRO, logger: null, exposures: false });
    expect(client.mode).toBe('remote');
    await client.ready();
    expect(client.allFlags()).toEqual({ 'checkout-v2': true, dormant: false, gated: false, gradual: expect.any(Boolean) });
    expect(client.getStringDetails('banner-text', 'Hi')).toMatchObject({ value: 'Hi', errorCode: 'FLAG_NOT_FOUND' });
    await client.setContext(FREE);
    expect(client.getBooleanValue('checkout-v2', true)).toBe(false);

    // Change notices make the client fetch its evaluations again.
    await new Promise((r) => setTimeout(r, 100));
    await toggle('dormant', true);
    await until(() => client.allFlags().dormant === true);
    await toggle('dormant', false);
    await client.close();

    // A failed first load rejects ready() and keeps the client usable with defaults.
    const broken = OpsvornFlags.createClient({ url: base, sdkKey: 'vgf_cli_nope', logger: null, stream: false });
    await expect(broken.ready()).rejects.toThrow(/HTTP 401/);
    expect(broken.getBooleanValue('checkout-v2', true)).toBe(true);
    await broken.close();
  });

  it('works as an OpenFeature provider', async () => {
    const OpsvornFlags = loadSdk();
    const provider = new OpsvornFlags.OpenFeatureProvider({ url: base, sdkKey: serverKey.key, logger: null, exposures: false });
    expect(provider.metadata).toEqual({ name: 'Opsvorn' });
    await provider.initialize();
    expect(provider.resolveBooleanEvaluation('checkout-v2', false, PRO)).toEqual({ value: true, variant: 'on', reason: 'TARGETING_MATCH', flagMetadata: { version: expect.any(Number) } });
    expect(provider.resolveNumberEvaluation('checkout-v2', 7, PRO)).toMatchObject({ value: 7, reason: 'ERROR', errorCode: 'TYPE_MISMATCH' });
    expect(OpsvornFlags.spanAttributes({ flagKey: 'checkout-v2', variant: 'on' })).toEqual({ 'feature_flag.checkout-v2': 'on' });

    const events: Json[] = [];
    provider.events.addHandler('PROVIDER_CONFIGURATION_CHANGED', (e: Json) => events.push(e));
    await new Promise((r) => setTimeout(r, 100));
    await toggle('dormant', true);
    await until(() => events.length > 0);
    expect(events[0]).toEqual({ flagsChanged: ['dormant'] });
    await toggle('dormant', false);
    await provider.onClose();
  });
});
