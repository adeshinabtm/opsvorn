'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { Exporter, parseRetryAfter, backoff, BATCH_SIZE, MAX_QUEUE } = require('../lib/exporter');
const { TracerCore } = require('../lib/tracer');
const { Sampler } = require('../lib/sampler');
const { loadConfig } = require('../lib/config');
const { buildResource } = require('../lib/resource');
const { startReceiver, runNode, sdkEnv } = require('./helpers');

const appRoot = path.join(__dirname, 'fixtures', 'app-root');
const VERSION = require('../package.json').version;

function make(endpoint, options = {}) {
  const config = loadConfig({ appRoot, endpoint, ingestKey: 'vgi_test', flushInterval: 600_000, exportTimeout: 2000, headers: { 'x-extra': 'yes' }, env: 'test', ...options }, {});
  const resource = buildResource(config, undefined, VERSION);
  const exporter = new Exporter(config, resource, VERSION);
  const core = new TracerCore(new Sampler(1), exporter);
  /** Ends `n` single-span traces. */
  const spans = (n, name = 'op') => {
    for (let i = 0; i < n; i++) core.startSpan(`${name} ${i}`).end();
  };
  const close = () => {
    exporter.close();
    core.stop();
  };
  return { exporter, core, spans, close };
}

/** A TCP server that drops every connection without answering: an unreachable Opsvorn. */
async function startBlackhole() {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {net.AddressInfo} */ (server.address()).port;
  return { url: `http://127.0.0.1:${port}`, connections: () => connections, close: () => new Promise((r) => server.close(r)) };
}

test('batches of 512 spans, gzip, auth and identification headers, full resource', async () => {
  const receiver = await startReceiver();
  const { exporter, spans, close } = make(receiver.url);
  try {
    spans(1100);
    assert.equal(await exporter.flush(10_000), true);
    const posts = receiver.requests.filter((r) => r.path === '/v1/traces');
    assert.deepEqual(
      posts.map((r) => r.json.resourceSpans[0].scopeSpans[0].spans.length),
      [512, 512, 76],
    );
    const first = posts[0];
    assert.equal(first.gzipError, undefined);
    assert.equal(first.headers['content-encoding'], 'gzip');
    assert.equal(first.headers['content-type'], 'application/json');
    assert.equal(first.headers.authorization, 'Bearer vgi_test');
    assert.equal(first.headers['user-agent'], `opsvorn-sdk-node/${VERSION}`);
    assert.equal(first.headers['x-extra'], 'yes');
    assert.equal(Number(first.headers['content-length']), first.raw.length);
    const resource = receiver.spans()[0].resource;
    assert.equal(resource['service.name'], 'acme-checkout');
    assert.equal(resource['service.version'], '3.4.5');
    assert.equal(resource['deployment.environment.name'], 'test');
    assert.equal(resource['telemetry.sdk.name'], 'opsvorn');
    assert.equal(resource['telemetry.sdk.version'], VERSION);
    assert.equal(resource['telemetry.sdk.language'], 'nodejs');
    assert.equal(resource['process.pid'], process.pid);
    assert.equal(receiver.spans()[0].scope, '@opsvorn/sdk-node');
    assert.equal(receiver.spans().length, 1100);
    assert.deepEqual(
      { exported: exporter.stats.spansExported, dropped: exporter.stats.spansDropped, errors: exporter.stats.exportErrors },
      { exported: 1100, dropped: 0, errors: 0 },
    );
  } finally {
    close();
    await receiver.close();
  }
});

test('the queue holds at most 2048 spans; the overflow is counted as dropped', async () => {
  const receiver = await startReceiver();
  const { exporter, spans, close } = make(receiver.url);
  try {
    spans(MAX_QUEUE + 952);
    assert.equal(exporter.stats.spansDropped, 952);
    await exporter.flush(10_000);
    assert.equal(exporter.stats.spansExported, MAX_QUEUE);
    assert.equal(receiver.spans().length, MAX_QUEUE);
  } finally {
    close();
    await receiver.close();
  }
});

test('503 is retried after Retry-After, then delivered', async () => {
  let calls = 0;
  const receiver = await startReceiver({ respond: () => (calls++ === 0 ? { status: 503, headers: { 'retry-after': '1' }, body: 'busy' } : undefined) });
  const { exporter, spans, close } = make(receiver.url);
  try {
    spans(BATCH_SIZE); // a full batch is sent in the background, without flush()
    await receiver.waitFor(() => receiver.requests.length >= 2, 10_000);
    const [a, b] = receiver.requests;
    const gap = b.at - a.at;
    assert.ok(gap >= 900 && gap < 3000, `retried after ${gap} ms`);
    await receiver.waitFor(() => exporter.stats.spansExported === BATCH_SIZE, 5000);
    assert.equal(exporter.stats.exportErrors, 1);
    assert.equal(receiver.requests.length, 2);
    assert.deepEqual(b.json, a.json, 'the same batch is sent again');
    assert.equal(b.json.resourceSpans[0].scopeSpans[0].spans.length, BATCH_SIZE);
  } finally {
    close();
    await receiver.close();
  }
});

test('429 is retried; flush() caps retry waits; 400 is dropped without retrying', async () => {
  let calls = 0;
  const receiver = await startReceiver({
    respond: (r) => {
      if (r.path === '/v1/logs') return { status: 400, body: '{"error":"bad"}' };
      return calls++ < 2 ? { status: 429, headers: { 'retry-after': '30' } } : undefined;
    },
  });
  const { exporter, spans, close } = make(receiver.url);
  try {
    spans(10);
    exporter.addLog({ timeMs: Date.now(), observedMs: Date.now(), severityNumber: 9, severityText: 'INFO', body: 'hello', attributes: {}, scope: { name: 'test' } });
    const started = Date.now();
    assert.equal(await exporter.flush(10_000), true);
    assert.ok(Date.now() - started < 3000, 'Retry-After: 30 is capped while flushing');
    assert.equal(receiver.requests.filter((r) => r.path === '/v1/traces').length, 3);
    assert.equal(receiver.requests.filter((r) => r.path === '/v1/logs').length, 1);
    assert.equal(exporter.stats.spansExported, 10);
    assert.equal(exporter.stats.logsDropped, 1);
    assert.equal(exporter.stats.exportErrors, 3);
  } finally {
    close();
    await receiver.close();
  }
});

test('a rejected ingest key is reported once on stderr without debug; other errors stay quiet', async () => {
  const receiver = await startReceiver({ respond: (r) => (r.path === '/v1/logs' ? { status: 400 } : { status: 401, body: '{"error":"invalid ingest key"}' }) });
  try {
    const index = JSON.stringify(path.join(__dirname, '..', 'index.js'));
    const script = `const v = require(${index}); v.init(); for (let i = 0; i < 3; i++) { v.startSpan('op').end(); v.metrics.increment('jobs'); }
      v.flush().then(() => { v.startSpan('again').end(); return v.flush(); }).then(() => console.log('flushed'));`;
    const r = await runNode(['-e', script], { env: sdkEnv(receiver, { OPSVORN_INGEST_KEY: 'vgi_revoked' }) });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'flushed');
    assert.ok(receiver.requests.filter((q) => q.path === '/v1/traces').length >= 2);
    const lines = r.stderr.split('\n').filter(Boolean);
    assert.deepEqual(lines, ['[opsvorn] Opsvorn rejected the ingest key (HTTP 401); telemetry is dropped until OPSVORN_INGEST_KEY is a valid key']);
  } finally {
    await receiver.close();
  }
});

test('gives up after 5 attempts', async () => {
  const receiver = await startReceiver({ respond: () => ({ status: 500 }) });
  const { exporter, spans, close } = make(receiver.url);
  try {
    spans(3);
    await exporter.flush(10_000);
    assert.equal(receiver.requests.length, 5);
    assert.equal(exporter.stats.spansDropped, 3);
    assert.equal(exporter.stats.exportErrors, 5);
  } finally {
    close();
    await receiver.close();
  }
});

test('an unreachable Opsvorn is retried normally but not while the process exits', async () => {
  const hole = await startBlackhole();
  const normal = make(hole.url);
  const exiting = make(hole.url);
  try {
    normal.spans(2);
    await normal.exporter.flush(10_000);
    assert.equal(hole.connections(), 5);
    assert.equal(normal.exporter.reachable, false);

    exiting.spans(2);
    const started = Date.now();
    await exiting.exporter.flush(10_000, { exiting: true });
    assert.equal(hole.connections(), 6, 'one attempt only');
    assert.ok(Date.now() - started < 1000);
    assert.equal(exiting.exporter.stats.spansDropped, 2);

    // flushSync does not delay the exit for an endpoint that just failed
    exiting.spans(2);
    const t = Date.now();
    exiting.exporter.flushSync();
    assert.ok(Date.now() - t < 200);
    assert.equal(hole.connections(), 6);
  } finally {
    normal.close();
    exiting.close();
    await hole.close();
  }
});

test('flush() honours its timeout against a server that never answers', async () => {
  const sockets = new Set();
  const server = net.createServer((s) => sockets.add(s));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { exporter, spans, close } = make(`http://127.0.0.1:${/** @type {net.AddressInfo} */ (server.address()).port}`);
  try {
    spans(1);
    const started = Date.now();
    assert.equal(await exporter.flush(400), false);
    const took = Date.now() - started;
    assert.ok(took >= 350 && took < 1500, `flush took ${took} ms`);
  } finally {
    close();
    for (const s of sockets) s.destroy();
    await new Promise((r) => server.close(r));
  }
});

test('logs and metrics go to their own endpoints with the lean resource', async () => {
  const receiver = await startReceiver();
  const { exporter, close } = make(receiver.url, { tags: { team: 'core' } });
  try {
    exporter.addLog({ timeMs: 1_700_000_000_000, observedMs: 1_700_000_000_001, severityNumber: 13, severityText: 'WARN', body: 'disk low', attributes: { disk: '/dev/sda' }, traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), scope: { name: 'pino', version: '10.0.0' } });
    exporter.addMetrics([{ name: 'm1', unit: '1', gauge: { dataPoints: [{ timeUnixNano: '1', asDouble: 1, attributes: [] }] } }]);
    exporter.addMetrics([{ name: 'm2', unit: '1', gauge: { dataPoints: [{ timeUnixNano: '1', asDouble: 2, attributes: [] }] } }]);
    await exporter.flush(5000);
    const [log] = receiver.logs();
    assert.equal(log.body, 'disk low');
    assert.equal(log.severityNumber, 13);
    assert.equal(log.severityText, 'WARN');
    assert.equal(log.timeUnixNano, '1700000000000000000');
    assert.equal(log.traceId, 'a'.repeat(32));
    assert.equal(log.spanId, 'b'.repeat(16));
    assert.equal(log.attrs.disk, '/dev/sda');
    assert.equal(log.scope, 'pino');
    assert.deepEqual(Object.keys(log.resource).sort(), ['deployment.environment.name', 'host.name', 'service.name', 'service.version', 'team']);
    const names = receiver.metrics().map((m) => m.name);
    assert.deepEqual(names.sort(), ['m1', 'm2']);
    assert.equal(receiver.requests.filter((r) => r.path === '/v1/metrics').length, 1, 'metric batches are sent together');
    assert.equal(receiver.metrics()[0].scope, '@opsvorn/sdk-node');
  } finally {
    close();
    await receiver.close();
  }
});

test('a closed exporter ignores new data', async () => {
  const receiver = await startReceiver();
  const { exporter, spans, close } = make(receiver.url);
  close();
  spans(5);
  exporter.addLog({ timeMs: 0, observedMs: 0, severityNumber: 9, severityText: 'INFO', body: 'x', attributes: {}, scope: { name: 't' } });
  assert.equal(exporter.spans.length + exporter.logs.length, 0);
  await receiver.close();
});

test('Retry-After parsing and backoff', () => {
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter(['0.5']), 500);
  assert.equal(parseRetryAfter('3600'), 60_000);
  const inFive = parseRetryAfter(new Date(Date.now() + 5000).toUTCString());
  assert.ok(inFive !== undefined && inFive > 3000 && inFive <= 5000, String(inFive));
  assert.equal(parseRetryAfter(new Date(Date.now() - 5000).toUTCString()), 0);
  assert.equal(parseRetryAfter('soon'), undefined);
  assert.equal(parseRetryAfter(undefined), undefined);
  for (let i = 0; i < 50; i++) {
    const first = backoff(0);
    assert.ok(first >= 800 && first <= 1200, String(first));
    assert.ok(backoff(12) <= 36_000);
  }
});
