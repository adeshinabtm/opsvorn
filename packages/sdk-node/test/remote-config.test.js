'use strict';

// Fleet remote configuration (GET /v1/fleet/sdk-config): the SDK polls it at startup, applies the
// assigned sampling rate, log level and toggles, and goes back to its local settings when the
// assignment is removed. In-process against a fake Opsvorn; http and fetch are not instrumented here.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const { startReceiver } = require('./helpers');
const { FleetConfig, AUTH_BACKOFF } = require('../lib/fleet-config');
const util = require('../lib/integrations/util');

const ASSIGNED = {
  samplingRate: 0,
  logLevel: 'warn',
  toggles: { capture_sql: false, checkout_v2: true },
  config: { id: 'cfg_1', name: 'payments-sdk', version: 3 },
};

/** What the fake Opsvorn assigns to the service; null for no assignment. */
let assigned = /** @type {typeof ASSIGNED | null} */ (ASSIGNED);
/** @type {Awaited<ReturnType<typeof startReceiver>>} */
let receiver;
/** @type {typeof import('..')} */
let sdk;
/** @type {any[]} */
const changes = [];

/** Answers like apps/server/src/api/fleet.ts. */
function sdkConfig(r) {
  const body = assigned
    ? { service: 'remote-test', env: 'test', ...assigned, etag: `v${assigned.config.version}` }
    : { service: 'remote-test', env: 'test', samplingRate: 1, logLevel: 'info', toggles: {}, config: null, etag: 'default' };
  const etag = `"${body.etag}"`;
  if (r.headers['if-none-match'] === etag) return { status: 304, headers: { etag } };
  return { status: 200, headers: { etag, 'cache-control': 'private, max-age=60' }, body: JSON.stringify(body) };
}

const polls = () => receiver.requests.filter((r) => r.path === '/v1/fleet/sdk-config');

/** Polls now instead of waiting for max-age (at least 15 s). */
function pollNow() {
  return /** @type {any} */ (globalThis)[Symbol.for('opsvorn.sdk-node.state')].fleet.poll();
}

test.before(async () => {
  receiver = await startReceiver({ respond: (r) => (r.path === '/v1/fleet/sdk-config' ? sdkConfig(r) : undefined) });
  sdk = require('..');
  // Registered before init(): listeners outlive a late start.
  const first = new Promise((resolve) => sdk.onRemoteConfig(resolve));
  sdk.onRemoteConfig((c) => changes.push(c));
  sdk.init({
    endpoint: receiver.url,
    ingestKey: 'vgi_test_key',
    service: 'remote-test',
    env: 'test',
    version: '1.2.3',
    hostname: 'web-1',
    instrumentations: '-http,-fetch',
    startupLogs: false,
    remoteSampling: false,
    runtimeMetrics: false,
  });
  await first;
});

test.after(async () => {
  await sdk.shutdown();
  await receiver.close();
});

test('the first poll identifies the service with the ingest key', () => {
  const [poll] = polls();
  assert.equal(poll.method, 'GET');
  assert.equal(poll.headers.authorization, 'Bearer vgi_test_key');
  assert.equal(poll.headers['if-none-match'], undefined);
  assert.deepEqual(Object.fromEntries(poll.query), {
    service: 'remote-test',
    env: 'test',
    version: '1.2.3',
    sdk: 'opsvorn',
    sdk_version: sdk.version,
    language: 'nodejs',
    host: 'web-1',
  });
});

test('remoteConfig(), toggle() and onRemoteConfig() expose the assignment', () => {
  assert.deepEqual(sdk.remoteConfig(), ASSIGNED);
  assert.deepEqual(changes, [ASSIGNED]);
  assert.ok(Object.isFrozen(sdk.remoteConfig()) && Object.isFrozen(sdk.remoteConfig()?.toggles));
  assert.equal(sdk.toggle('checkout_v2'), true);
  assert.equal(sdk.toggle('capture_sql', true), false);
  assert.equal(sdk.toggle('missing'), false);
  assert.equal(sdk.toggle('missing', true), true);
  assert.equal(sdk.toggle('constructor'), false);
});

test('the assigned sampling rate, log level and capture_sql toggle apply', async () => {
  const log = require('pino')({ name: 'remote' }, new Writable({ write: (_chunk, _enc, cb) => cb() }));
  sdk.trace('sampled out', () => undefined);
  assert.throws(() =>
    sdk.trace('failed checkout', () => {
      throw new Error('card declined');
    }),
  );
  log.info('below the assigned level');
  log.warn('at the assigned level');
  assert.equal(util.statement('SELECT 1'), undefined);
  assert.equal(await sdk.flush(), true);
  await receiver.waitFor(() => receiver.spans().some((s) => s.name === 'failed checkout'));
  await receiver.waitFor(() => receiver.logs().some((l) => l.body === 'at the assigned level'));
  // Errored traces are kept at any rate.
  assert.ok(!receiver.spans().some((s) => s.name === 'sampled out'));
  assert.ok(!receiver.logs().some((l) => l.body === 'below the assigned level'));
});

test('removing the assignment restores the local settings; unchanged settings are not polled again', async () => {
  const removed = [];
  const off = sdk.onRemoteConfig((c) => removed.push(c));
  off();
  assigned = null;
  await pollNow();
  assert.equal(polls().at(-1).headers['if-none-match'], '"v3"');
  assert.equal(sdk.remoteConfig(), undefined);
  assert.deepEqual(changes, [ASSIGNED, undefined]);
  assert.deepEqual(removed, []);
  assert.equal(sdk.toggle('checkout_v2'), false);
  assert.equal(util.statement('SELECT 1'), 'SELECT 1');

  const log = require('pino')({ name: 'remote' }, new Writable({ write: (_chunk, _enc, cb) => cb() }));
  sdk.trace('kept again', () => undefined);
  log.info('info is back');
  assert.equal(await sdk.flush(), true);
  await receiver.waitFor(() => receiver.spans().some((s) => s.name === 'kept again'));
  await receiver.waitFor(() => receiver.logs().some((l) => l.body === 'info is back'));

  await pollNow();
  assert.equal(polls().at(-1).headers['if-none-match'], '"default"');
  assert.deepEqual(changes, [ASSIGNED, undefined]);
});

test('responses: not modified, rejected keys, server errors and servers without fleet management', () => {
  const seen = [];
  const f = new FleetConfig({ endpoint: 'http://127.0.0.1:9', service: 'svc', headers: {}, exportTimeout: 1000 }, '0.1.0', (s) => seen.push(s));
  const json = { 'content-type': 'application/json; charset=utf-8' };
  const body = { samplingRate: 1.7, logLevel: 'verbose', toggles: { a: true, b: 'yes' }, config: { id: 'c1', name: 'sdk', version: 2 } };
  assert.equal(f.apply({ status: 200, headers: { ...json, etag: '"h2"', 'cache-control': 'private, max-age=120' }, body: JSON.stringify(body) }), 120_000);
  const expected = { samplingRate: 1, logLevel: 'info', toggles: { a: true }, config: { id: 'c1', name: 'sdk', version: 2 } };
  assert.deepEqual(seen, [expected]);
  assert.equal(f.etag, '"h2"');

  assert.equal(f.apply({ status: 304, headers: {}, body: '' }), 60_000);
  assert.equal(f.apply({ status: 401, headers: json, body: '{}' }), AUTH_BACKOFF);
  assert.equal(f.apply({ status: 503, headers: { ...json, 'cache-control': 'max-age=15' }, body: '{}' }), 60_000);
  assert.deepEqual(f.settings, expected);
  assert.equal(seen.length, 1);

  // The web UI's index.html: no fleet management on this server.
  f.apply({ status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html>' });
  assert.equal(f.last, 'missing');
  assert.equal(f.etag, undefined);
  assert.deepEqual(seen, [expected, undefined]);
  f.apply({ status: 404, headers: json, body: '{}' });
  assert.equal(seen.length, 2);
});
