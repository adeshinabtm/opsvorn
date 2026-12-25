// The Datadog-compatible mobile intake end to end: what the iOS, Android, React Native and Flutter
// SDKs send (NDJSON or arrays; plain, gzip or deflate) authenticated by a client token, an ingest
// key or the Datadog application id alone; CORS; the proxy (ddforward) path; logs and traces; and
// symbol uploads from datadog-ci and the Datadog Gradle plugin.
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/telemetry/logs/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).logsStore }));
vi.mock('../src/telemetry/traces/store', async (orig) => ({ ...(await orig<object>()), ...(await import('./intake-stores')).tracesStore }));

import { sql } from 'drizzle-orm';
import type { MobileApp, MobileAppsResponse, MobileCrash, MobileOverview, SymbolFile } from '../src/shared/mobile';
import { buildElf } from '../src/telemetry/mobile/elf';
import { buildMultipart } from '../src/telemetry/mobile/multipart';
import { writeZip } from '../src/telemetry/mobile/zip';
import { rows } from '../src/telemetry/rum/sqlutil';
import { stores } from './intake-stores';
import {
  ACME_UUID,
  acmeDsym,
  androidCrash,
  appleCrash,
  bootMobile,
  bundleMap,
  ddSession,
  IPHONE,
  issuesOf,
  type Json,
  latestCrash,
  type MobileHarness,
  PIXEL,
  R8_MAPPING,
} from './mobile-helpers';

const SDK_APP_ID = '00000000-0000-4000-8000-000000000001';

/** A datadog-ci / Gradle plugin upload: an `event` JSON part plus the file part. */
function srcmap(h: MobileHarness, event: Json, file: { name: string; filename?: string; data: Buffer | string }, opts: { key?: string | null; gzip?: boolean } = {}) {
  const { body, contentType } = buildMultipart([
    { name: 'event', filename: 'event', contentType: 'application/json', data: JSON.stringify(event) },
    { ...file, filename: file.filename ?? file.name, contentType: 'application/octet-stream' },
  ]);
  const key = opts.key === undefined ? h.key : opts.key;
  return h.opsvorn.app.inject({
    method: 'POST',
    url: '/api/v2/srcmap',
    payload: opts.gzip ? gzipSync(body) : body,
    headers: { 'content-type': contentType, ...(key ? { 'dd-api-key': key } : {}), ...(opts.gzip ? { 'content-encoding': 'gzip' } : {}) },
  });
}

describe('client token intake', () => {
  let h: MobileHarness;
  let app: MobileApp;

  beforeAll(async () => {
    h = await bootMobile();
    app = await h.createApp({ name: 'Acme Shop iOS', service: 'acme-ios', platform: 'ios', env: 'prod', bundleId: 'com.acme.shop' });
  });
  afterAll(() => h.close());

  it('accepts SDK batches as NDJSON or JSON arrays, plain, gzipped or deflated', async () => {
    const now = Date.now();
    const s = ddSession({ ...IPHONE, service: 'acme-ios', env: 'prod', version: '4.12.0', build: '412', userId: 'u1' });
    const deflated = await h.rum(app.clientToken, [s.appStart(now - 70_000, 850), s.view(now - 60_000), s.tap(now - 55_000, 'Checkout')], { encoding: 'deflate' });
    expect(deflated.statusCode).toBe(202);
    expect(deflated.json()).toEqual({ accepted: 3, rejected: 0, dropped: 0 });

    const gzipped = await h.rum(app.clientToken, [s.resource(now - 50_000, 'https://api.acme.test/cart')], { encoding: 'gzip', array: true });
    expect(gzipped.statusCode).toBe(202);
    expect(gzipped.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });

    const crash = appleCrash({ uuid: ACME_UUID, offsets: [0x4004, 0x5009] });
    const plain = await h.rum(app.clientToken, [s.crash(now - 40_000, crash)], { query: 'ddsource=ios&ddtags=service:acme-ios,version:4.12.0' });
    expect(plain.statusCode).toBe(202);
    expect(plain.json()).toEqual({ accepted: 1, rejected: 0, dropped: 0 });

    // The RUM explorer gets the events too.
    const stored = rows<{ type: string; n: number }>(await h.opsvorn.ctx.db.execute(sql`select type, count(*)::int as n from rum_events where app_id = ${app.id} group by type order by type`));
    expect(Object.fromEntries(stored.map((r) => [r.type, Number(r.n)]))).toMatchObject({ view: 1, action: 2, resource: 1, error: 1 });

    const overview = await h.api<MobileOverview>('GET', `/mobile/apps/${app.id}/overview`);
    expect(overview.stats).toMatchObject({ sessions: 1, crashedSessions: 1, users: 1, crashedUsers: 1, crashFreeSessions: 0 });
    expect(overview.versions.map((v) => v.version)).toEqual(['4.12.0']);

    const issues = await issuesOf(h, app.id);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: 'crash', status: 'open', count: 1, users: 1, symbolication: 'missing', firstVersion: '4.12.0', isNew: true });
    expect(issues[0]!.errorType).toContain('EXC_BAD_ACCESS');

    const latest = await latestCrash(h, app.id, issues[0]!.id);
    expect(latest).toMatchObject({ platform: 'ios', version: '4.12.0', buildVersion: '412', os: 'iOS', osVersion: '17.4', deviceModel: 'iPhone15,2', userId: 'u1', sessionId: s.sessionId, symbolication: 'missing', fatal: true });
    expect(latest.missingSymbols).toEqual([expect.objectContaining({ kind: 'macho', name: 'AcmeShop', debugId: ACME_UUID.replace(/-/g, '') })]);
    expect(latest.threads).toHaveLength(2);
    expect(latest.binaryImages.map((b) => b.name)).toEqual(['AcmeShop', 'UIKitCore']);
    // Breadcrumbs: what the user did before the crash.
    expect(latest.breadcrumbs.map((b) => b.type)).toEqual(expect.arrayContaining(['view', 'action', 'resource']));
  });

  it('remembers the Datadog application id the SDK sends with the token', async () => {
    const { apps } = await h.api<MobileAppsResponse>('GET', '/mobile/apps');
    expect(apps.find((a) => a.id === app.id)?.ddApplicationIds).toEqual([SDK_APP_ID]);
  });

  it('dedupes crash reports the SDK retries, and drops stale or unsupported events', async () => {
    const now = Date.now();
    const s = ddSession({ ...IPHONE, service: 'acme-ios', version: '4.12.0' });
    const crash = s.crash(now - 1000, appleCrash({ uuid: ACME_UUID, offsets: [0x6000], type: 'SIGABRT', message: 'abort() called' }));
    expect((await h.rum(app.clientToken, [crash])).json()).toMatchObject({ accepted: 1 });
    expect((await h.rum(app.clientToken, [crash])).json()).toMatchObject({ accepted: 1 });
    const [abort] = await issuesOf(h, app.id, 'query=SIGABRT');
    expect(abort).toMatchObject({ count: 1 });

    const old = ddSession({ ...IPHONE, version: '4.11.0' });
    const res = await h.rum(app.clientToken, [
      old.view(now - 2 * 86_400_000),
      // Crash reports are sent on the next launch, which can be days later.
      old.crash(now - 3 * 86_400_000, appleCrash({ uuid: ACME_UUID, offsets: [0x4004], type: 'SIGTRAP', message: 'Swift runtime failure' })),
      { ...old.view(now), type: 'telemetry' },
    ]);
    expect(res.json()).toEqual({ accepted: 1, rejected: 0, dropped: 2 });
    expect(await issuesOf(h, app.id, 'query=SIGTRAP')).toHaveLength(0); // older than the default day
    expect(await issuesOf(h, app.id, `query=SIGTRAP&from=${now - 4 * 86_400_000}`)).toHaveLength(1);
  });

  it('rejects empty, malformed and unauthenticated payloads', async () => {
    const empty = await h.post('/api/v2/rum', app.clientToken, Buffer.alloc(0));
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error).toBe('Request body is empty');

    const bad = await h.post('/api/v2/rum', app.clientToken, 'not json\n{"broken":');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().errors.length).toBeGreaterThan(0);

    const s = ddSession(IPHONE);
    const revoked = await h.rum('vrc_0000000000000000000000000000', [s.view(Date.now())]);
    expect(revoked.statusCode).toBe(401);
    expect(revoked.json().error).toMatch(/client token/);

    const badKey = await h.rum('vgi_not-a-real-key', [s.view(Date.now())]);
    expect(badKey.statusCode).toBe(401);
  });

  it('applies the app\'s allowed origins to browsers but not to native SDKs', async () => {
    const other = await h.createApp({ name: 'Acme Web Shell', service: 'acme-shell', platform: 'react-native' });
    await h.api('PATCH', `/rum/apps/${other.id}`, { allowedOrigins: ['https://shop.acme.test'] });
    const s = ddSession({ ...IPHONE, source: 'react-native' });

    const preflight = await h.opsvorn.app.inject({ method: 'OPTIONS', url: `/api/v2/rum?dd-api-key=${other.clientToken}`, headers: { origin: 'https://shop.acme.test' } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe('https://shop.acme.test');
    expect(preflight.headers['access-control-allow-headers']).toContain('dd-api-key');

    const denied = await h.rum(other.clientToken, [s.view(Date.now())], { inQuery: true, headers: { origin: 'https://evil.test' } });
    expect(denied.statusCode).toBe(403);
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();

    const allowed = await h.rum(other.clientToken, [s.view(Date.now())], { inQuery: true, headers: { origin: 'https://shop.acme.test' } });
    expect(allowed.statusCode).toBe(202);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://shop.acme.test');

    // Native SDKs send no Origin.
    expect((await h.rum(other.clientToken, [s.view(Date.now())])).statusCode).toBe(202);
  });

  it('serves the browser SDK proxy (ddforward) and accepts replay and profiles without storing them', async () => {
    stores.reset();
    const s = ddSession(IPHONE);
    const rum = await h.rum(app.clientToken, [s.view(Date.now())], { query: `ddforward=${encodeURIComponent('/api/v2/rum?ddsource=ios')}` });
    expect(rum.json()).toMatchObject({ accepted: 1 });

    const logs = await h.post('/api/v2/rum', app.clientToken, [{ message: 'Proxied log', status: 'warn' }], { query: `ddforward=${encodeURIComponent('/api/v2/logs?ddsource=browser')}` });
    expect(logs.statusCode).toBe(202);
    expect(stores.logs).toEqual([expect.objectContaining({ message: 'Proxied log', status: 'warn', service: 'acme-ios', env: 'prod', source: 'browser' })]);

    for (const path of ['/api/v2/replay', '/api/v2/profile']) {
      const res = await h.post('/api/v2/rum', app.clientToken, 'binary-ish', { query: `ddforward=${encodeURIComponent(path)}` });
      expect(res.statusCode).toBe(202);
    }
    expect((await h.post('/api/v2/rum', app.clientToken, 'x', { query: `ddforward=${encodeURIComponent('/api/v1/users')}` })).statusCode).toBe(404);
  });

  it('takes SDK logs and traces with the client token', async () => {
    stores.reset();
    const now = Date.now();
    const logs = await h.post(
      '/api/v2/rum/logs',
      app.clientToken,
      [{ date: now, status: 'error', message: 'Checkout failed', logger: { name: 'checkout' }, usr: { id: 'u1' }, ddtags: 'version:4.12.0' }],
      { array: true, contentType: 'application/json', query: 'ddsource=ios' },
    );
    expect(logs.statusCode).toBe(202);
    expect(stores.logs).toEqual([expect.objectContaining({ message: 'Checkout failed', status: 'error', service: 'acme-ios', env: 'prod', source: 'ios' })]);
    expect(stores.logs[0]!.tags).toMatchObject({ version: '4.12.0' });

    const span = {
      trace_id: '6f1a2b3c4d5e6f70',
      span_id: '1a2b3c4d5e6f7081',
      parent_id: '0',
      name: 'urlsession.request',
      resource: 'GET https://api.acme.test/cart',
      type: 'http',
      start: now * 1e6,
      duration: 120e6,
      error: 0,
      meta: { '_dd.p.tid': '65f0a1b200000000', 'http.method': 'GET', 'http.url': 'https://api.acme.test/cart', 'http.status_code': '200' },
      metrics: { _top_level: 1 },
    };
    const traces = await h.post('/api/v2/rum/spans', app.clientToken, [{ spans: [span], env: 'prod' }]);
    expect(traces.statusCode).toBe(202);
    expect(stores.spans).toEqual([
      expect.objectContaining({ traceId: '65f0a1b2000000006f1a2b3c4d5e6f70', spanId: '1a2b3c4d5e6f7081', service: 'acme-ios', env: 'prod', kind: 'client', durationUs: 120_000 }),
    ]);

    const allBad = await h.post('/api/v2/rum/spans', app.clientToken, [{ spans: [{ name: 'no ids' }] }]);
    expect(allBad.statusCode).toBe(400);
  });

  it('takes Datadog SDK spans on /api/v2/spans with an ingest key', async () => {
    stores.reset();
    const now = Date.now();
    const res = await h.post('/api/v2/spans', h.key, [{ spans: [{ trace_id: 'a1', span_id: 'b2', parent_id: '0', name: 'checkout', service: 'acme-android', start: now * 1e6, duration: 5e6, error: 1, meta: { 'error.message': 'declined' } }], env: 'staging' }]);
    expect(res.statusCode).toBe(202);
    expect(stores.spans).toEqual([expect.objectContaining({ service: 'acme-android', env: 'staging', status: 'error', statusMessage: 'declined' })]);
  });

  it('redirects client tokens on the default Datadog log and trace paths to the per-app routes', async () => {
    const logs = await h.opsvorn.app.inject({ method: 'POST', url: '/api/v2/logs?ddsource=ios', headers: { 'dd-api-key': app.clientToken, 'content-type': 'application/json' }, payload: '[]' });
    expect(logs.statusCode).toBe(307);
    expect(logs.headers.location).toBe('/api/v2/rum/logs?ddsource=ios');
    const spans = await h.opsvorn.app.inject({ method: 'POST', url: `/api/v2/spans?dd-api-key=${app.clientToken}`, headers: { 'content-type': 'text/plain' }, payload: '{}' });
    expect(spans.statusCode).toBe(307);
    expect(spans.headers.location).toBe(`/api/v2/rum/spans?dd-api-key=${app.clientToken}`);
    // Ingest keys and other paths are unaffected.
    expect((await h.opsvorn.app.inject({ method: 'POST', url: '/v1/logs', headers: { 'dd-api-key': app.clientToken, 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(401);
  });
});

describe('ingest keys and Datadog application ids', () => {
  let h: MobileHarness;
  beforeAll(async () => {
    h = await bootMobile();
  });
  afterAll(() => h.close());

  it('creates an app for an unknown application id sent with an ingest key', async () => {
    const applicationId = 'b5a1c3e2-7d4f-4e8a-9b6c-0d1e2f3a4b5c';
    const s = ddSession({ ...PIXEL, applicationId, service: 'acme-android', env: 'prod', version: '4.12.0' });
    const first = await h.rum(h.key, [s.view(Date.now() - 1000)], { encoding: 'gzip' });
    expect(first.statusCode).toBe(202);
    const second = await h.rum(h.key, [s.crash(Date.now(), androidCrash())]);
    expect(second.json()).toMatchObject({ accepted: 1 });

    const { apps } = await h.api<MobileAppsResponse>('GET', '/mobile/apps');
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ name: 'acme-android', service: 'acme-android', env: 'prod', platform: 'android', ddApplicationIds: [applicationId] });
    expect(apps[0]!.stats).toMatchObject({ sessions: 1, crashes: 1, openIssues: 1 });

    // A second app reporting the same service gets a unique name.
    const other = ddSession({ ...PIXEL, applicationId: 'c6b2d4f3-8e5a-4f9b-8c7d-1e2f3a4b5c6d', service: 'acme-android' });
    expect((await h.rum(h.key, [other.view(Date.now())])).statusCode).toBe(202);
    const names = (await h.api<MobileAppsResponse>('GET', '/mobile/apps')).apps.map((a) => a.name).sort();
    expect(names).toEqual(['acme-android', 'acme-android (2)']);
  });

  it('refuses browser events for unknown applications under an ingest key', async () => {
    const s = ddSession({ source: 'browser', applicationId: 'd7c3e5a4-9f6b-4a0c-9d8e-2f3a4b5c6d7e' });
    const res = await h.rum(h.key, [s.view(Date.now())]);
    expect(res.statusCode).toBe(403);
  });

  it('accepts events with no Opsvorn credential only for apps that allow their application id', async () => {
    const applicationId = 'e8d4f6b5-0a7c-4b1d-8e9f-3a4b5c6d7e8f';
    const s = ddSession({ ...IPHONE, applicationId, version: '2.0.0' });
    // A Datadog client token, as an app configured for Datadog sends it.
    const unknown = await h.rum('pub0123456789abcdef0123456789abcdef', [s.view(Date.now())]);
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error).toMatch(/Unknown application/);

    const app = await h.createApp({ name: 'Acme Kiosk', service: 'acme-kiosk', platform: 'ios', ddApplicationIds: [applicationId.toUpperCase()] });
    expect(app.ddApplicationIds).toEqual([applicationId]);
    const open = await h.rum('pub0123456789abcdef0123456789abcdef', [s.view(Date.now())]);
    expect(open.statusCode).toBe(202);

    await h.api('PATCH', `/mobile/apps/${app.id}`, { requireToken: true });
    const locked = await h.rum(null, [s.view(Date.now())]);
    expect(locked.statusCode).toBe(401);
    expect(locked.json().error).toMatch(/client token/);
    expect((await h.rum(app.clientToken, [s.view(Date.now())])).statusCode).toBe(202);

    const browser = await h.rum(null, [ddSession({ source: 'browser', applicationId }).view(Date.now())]);
    expect(browser.statusCode).toBe(401);
    const noId = await h.rum(null, [{ ...s.view(Date.now()), application: {} }]);
    expect(noId.statusCode).toBe(401);
    // Logs and traces always need an Opsvorn credential.
    expect((await h.post('/api/v2/rum/logs', null, [{ message: 'hi' }])).statusCode).toBe(401);
    expect((await h.post('/api/v2/rum/spans', 'pub0123', [{ spans: [] }])).statusCode).toBe(401);
  });
});

describe('rate limiting', () => {
  let h: MobileHarness;
  beforeAll(async () => {
    h = await bootMobile({ rumRateLimit: 2 });
  });
  afterAll(() => h.close());

  it('answers 429 with Retry-After once an app exceeds its burst', async () => {
    const app = await h.createApp({ name: 'Busy', service: 'busy', platform: 'android' });
    const s = ddSession(PIXEL);
    const batch = Array.from({ length: 15 }, (_, i) => s.tap(Date.now() - i, `Button ${i}`));
    expect((await h.rum(app.clientToken, batch)).statusCode).toBe(202);
    const limited = await h.rum(app.clientToken, batch);
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});

describe('datadog-ci and Gradle plugin uploads (/api/v2/srcmap)', () => {
  let h: MobileHarness;
  let ios: MobileApp;
  beforeAll(async () => {
    h = await bootMobile();
    ios = await h.createApp({ name: 'Acme Shop iOS', service: 'acme-ios', platform: 'ios' });
  });
  afterAll(() => h.close());

  const symbolsOf = async (kind: string) => (await h.api<{ files: SymbolFile[] }>('GET', `/mobile/symbols?kind=${kind}`)).files;

  it('authenticates with an ingest key and needs a multipart body with a known type', async () => {
    expect((await srcmap(h, { type: 'jvm_mapping_file' }, { name: 'jvm_mapping_file', data: R8_MAPPING }, { key: null })).statusCode).toBe(401);
    expect((await srcmap(h, { type: 'jvm_mapping_file' }, { name: 'jvm_mapping_file', data: R8_MAPPING }, { key: 'vgi_wrong' })).statusCode).toBe(401);
    const json = await h.opsvorn.app.inject({ method: 'POST', url: '/api/v2/srcmap', payload: { type: 'x' }, headers: { 'dd-api-key': h.key } });
    expect(json.statusCode).toBe(415);
    const unknown = await srcmap(h, { type: 'proguard_v9' }, { name: 'file', data: 'x' });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toMatch(/Unsupported upload type/);
    const missingPart = await srcmap(h, { type: 'jvm_mapping_file' }, { name: 'mapping', data: R8_MAPPING });
    expect(missingPart.statusCode).toBe(400);
  });

  it('stores R8 mappings from the Gradle plugin, replacing re-uploads', async () => {
    const event = { type: 'jvm_mapping_file', service: 'acme-android', version: '4.12.0', version_code: 412, variant: 'release', build_id: 'f3c2a1b0-build' };
    const first = await srcmap(h, event, { name: 'jvm_mapping_file', filename: 'jvm_mapping', data: R8_MAPPING }, { gzip: true });
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ files: 1, replaced: 0 });
    const again = await srcmap(h, event, { name: 'jvm_mapping_file', filename: 'jvm_mapping', data: R8_MAPPING });
    expect(again.json()).toMatchObject({ files: 1, replaced: 1 });
    const files = await symbolsOf('r8');
    expect(files).toEqual([expect.objectContaining({ kind: 'r8', platform: 'android', service: 'acme-android', version: '4.12.0', build: '412', debugId: 'f3c2a1b0-build', source: 'datadog-ci' })]);
  });

  it('stores React Native bundles, NDK libraries and dSYM archives', async () => {
    const rn = await srcmap(h, { type: 'react_native_sourcemap', service: 'acme-rn', version: '2.3.0', build: '230', platform: 'android', bundle_name: 'index.android.bundle' }, { name: 'source_map', filename: 'index.android.bundle.map', data: bundleMap() });
    expect(rn.json()).toMatchObject({ files: 1 });
    expect(await symbolsOf('sourcemap')).toEqual([expect.objectContaining({ name: 'index.android.bundle', platform: 'android', service: 'acme-rn', version: '2.3.0' })]);

    const buildId = '0123456789abcdef0123456789abcdef01234567';
    const so = buildElf({ buildId, symbols: [{ name: 'crash_handler', addr: 0x1a2a0, size: 0x40 }] });
    const ndk = await srcmap(h, { type: 'ndk_symbol_file', service: 'acme-android', version: '4.12.0', arch: 'arm64', build_id: 'app-build' }, { name: 'ndk_symbol_file', filename: 'libacme.so', data: so });
    expect(ndk.json()).toMatchObject({ files: 1 });
    expect(await symbolsOf('elf')).toEqual([expect.objectContaining({ name: 'libacme.so', debugId: buildId, platform: 'ndk' })]);

    const zip = writeZip([{ name: 'AcmeShop.app.dSYM/Contents/Resources/DWARF/AcmeShop', data: acmeDsym() }]);
    const dsym = await srcmap(h, { type: 'ios_symbols', uuids: ACME_UUID }, { name: 'symbols_archive', filename: 'AcmeShop.zip', data: zip });
    expect(dsym.json()).toMatchObject({ files: 1 });
    expect(await symbolsOf('macho')).toEqual([expect.objectContaining({ name: 'AcmeShop', debugId: ACME_UUID.replace(/-/g, ''), arch: 'arm64', platform: 'ios' })]);
  });

  it('symbolicates crashes that arrived before their dSYM', async () => {
    const uuid = '0f1e2d3c-4b5a-4968-8776-655443322110';
    const s = ddSession({ ...IPHONE, service: 'acme-ios', version: '4.13.0', build: '430' });
    const now = Date.now();
    await h.rum(ios.clientToken, [s.view(now - 2000), s.crash(now - 1000, appleCrash({ uuid, offsets: [0x4004, 0x5009] }))]);
    const [before] = await issuesOf(h, ios.id);
    expect(before).toMatchObject({ symbolication: 'missing' });
    const crashId = (await latestCrash(h, ios.id, before!.id)).id;

    const zip = writeZip([{ name: 'AcmeShop.app.dSYM/Contents/Resources/DWARF/AcmeShop', data: acmeDsym(uuid) }]);
    const upload = await srcmap(h, { type: 'ios_symbols', uuids: uuid }, { name: 'symbols_archive', filename: 'AcmeShop.zip', data: zip });
    expect(upload.statusCode).toBe(202);
    expect(upload.json().resymbolication).toMatchObject({ matched: 1, updated: 1, pending: false });

    const crash = await h.api<MobileCrash>('GET', `/mobile/apps/${ios.id}/crashes/${crashId}`);
    expect(crash.symbolication).toBe('full');
    expect(crash.missingSymbols).toEqual([]);
    expect(crash.frames[0]).toMatchObject({ function: '-[CheckoutViewController submitOrder:]', file: '/src/AcmeShop/Checkout/CheckoutViewController.m', line: 42, symbolicated: true });
    expect(crash.frames[1]).toMatchObject({ function: 'cart_total', line: 120 });
    expect(crash.stack).toContain('-[CheckoutViewController submitOrder:]');
    expect(crash.rawStack).not.toContain('submitOrder');

    // The crash is regrouped by its symbolicated frames.
    const after = await issuesOf(h, ios.id);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ symbolication: 'full', count: 1 });
    expect(after[0]!.culprit).toContain('submitOrder');
  });
});
