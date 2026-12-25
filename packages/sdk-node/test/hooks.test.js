'use strict';

// Auto-instrumentation of real packages in spawned apps: CommonJS under `-r register.cjs` and
// init(), ES modules under `--import register.mjs`.

const test = require('node:test');
const assert = require('node:assert/strict');
const { REGISTER_CJS, REGISTER_MJS, startReceiver, startFakeRedis, reachablePostgres, runNode, sdkEnv, pool, spanTree, lineOf } = require('./helpers');

/** @type {string | undefined} */
let pgUrl;
/** @type {Record<string, { code: number | null, stdout: string, stderr: string, statuses: Record<string, number>, spans: any[], logs: any[], metrics: any[], requests: any[] }>} */
const runs = {};

test.before(async () => {
  pgUrl = await reachablePostgres();
  const redis = await startFakeRedis();
  /** @param {string} name @param {string[]} args @param {Record<string, string>} [extra] */
  const run = (name, args, extra = {}) => async () => {
    const receiver = await startReceiver();
    const r = await runNode(args, {
      env: sdkEnv(receiver, {
        OPSVORN_SERVICE: 'fixture-app',
        OPSVORN_ENV: 'test',
        OPSVORN_VERSION: '1.2.3',
        OPSVORN_RUNTIME_METRICS: 'false',
        REDIS_PORT: String(redis.port),
        PG_URL: pgUrl,
        ...extra,
      }),
    });
    await receiver.close();
    const line = r.stderr.split('\n').find((l) => l.startsWith('{"statuses"'));
    runs[name] = {
      code: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      statuses: line ? JSON.parse(line).statuses : {},
      spans: receiver.spans(),
      logs: receiver.logs(),
      metrics: receiver.metrics(),
      requests: receiver.requests,
    };
  };
  await pool(
    [
      run('cjs', ['-r', REGISTER_CJS, 'cjs-app.cjs']),
      run('esm', ['--import', REGISTER_MJS, 'esm-app.mjs']),
      run('init', ['cjs-app.cjs'], { FIXTURE_INIT: '1' }),
      run('noExpress', ['-r', REGISTER_CJS, 'cjs-app.cjs'], { OPSVORN_INSTRUMENTATIONS: '-express' }),
    ],
    2,
  );
  await redis.close();
});

/** The trace of the `/chain` request: fetch → GET /chain → (fetch, http) → GET /users/:id → (redis, pg). */
function chainTrace(run) {
  const tree = spanTree(run.spans);
  const root = run.spans.find((s) => s.kind === 3 && s.attrs['url.full']?.endsWith('/chain'));
  assert.ok(root, 'client span of /chain');
  assert.equal(root.parentSpanId ?? '', '');
  const [server] = tree.children(root.spanId);
  const clients = tree.children(server.spanId).sort((a, b) => a.attrs['url.full'].localeCompare(b.attrs['url.full']));
  return { tree, root, server, clients, users: clients.map((c) => tree.children(c.spanId)[0]) };
}

test('CommonJS app under -r: server and client spans across fetch and http', () => {
  const run = runs.cjs;
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.statuses, pgUrl ? { '/chain': 200, '/fail': 500, '/db-error': 500 } : { '/chain': 200, '/fail': 500 });
  const { root, server, clients, users } = chainTrace(run);
  assert.equal(root.name, 'GET');
  assert.equal(root.scope, '@opsvorn/sdk-node/fetch');
  assert.equal(root.attrs['http.response.status_code'], 200);

  assert.equal(server.name, 'GET /chain');
  assert.equal(server.kind, 2);
  assert.equal(server.traceId, root.traceId);
  assert.equal(server.scope, '@opsvorn/sdk-node/http');
  assert.equal(server.attrs['http.route'], '/chain');
  assert.equal(server.attrs['url.path'], '/chain');
  assert.equal(server.attrs['http.request.method'], 'GET');
  assert.equal(server.attrs['http.response.status_code'], 200);
  assert.equal(server.attrs['client.address'], '127.0.0.1');

  assert.deepEqual(
    clients.map((c) => [c.scope, c.kind, new URL(c.attrs['url.full']).pathname]),
    [
      ['@opsvorn/sdk-node/fetch', 3, '/users/7'],
      ['@opsvorn/sdk-node/http', 3, '/users/8'],
    ],
  );
  for (const [i, user] of users.entries()) {
    assert.equal(user.name, 'GET /users/:id');
    assert.equal(user.attrs['url.path'], `/users/${7 + i}`);
    assert.equal(user.attrs['http.route'], '/users/:id');
    assert.equal(user.traceId, root.traceId);
  }
});

test('CommonJS app: route handlers carry their code origin', () => {
  const { server, users } = chainTrace(runs.cjs);
  const user = users[0];
  assert.match(user.attrs['code.file.path'], /test[/\\]fixtures[/\\]cjs-app\.cjs$/);
  assert.equal(user.attrs['code.line.number'], lineOf('cjs-app.cjs', "app.get('/users/:id'"));
  assert.equal(user.attrs['code.function'], 'getUser');
  assert.match(user.attrs['opsvorn.code.path'], /(^|\/)test\/fixtures\/cjs-app\.cjs$/);
  assert.equal(server.attrs['code.line.number'], lineOf('cjs-app.cjs', "app.get('/chain'"));
  assert.equal(server.attrs['code.function'], undefined, 'anonymous handlers have no code.function');
});

test('CommonJS app: cache and database spans are children of the request', (t) => {
  const { tree, users } = chainTrace(runs.cjs);
  for (const [i, user] of users.entries()) {
    const kids = tree.children(user.spanId);
    const redis = kids.find((s) => s.scope === '@opsvorn/sdk-node/ioredis');
    assert.ok(redis, 'redis span');
    assert.equal(redis.name, 'GET');
    assert.equal(redis.kind, 3);
    assert.equal(redis.attrs['db.system'], 'redis');
    assert.equal(redis.attrs['db.statement'], `GET user:${7 + i}`);
    assert.equal(redis.attrs['server.address'], '127.0.0.1');
    assert.equal(typeof redis.attrs['server.port'], 'number');
    if (!pgUrl) continue;
    const pg = kids.find((s) => s.scope === '@opsvorn/sdk-node/pg');
    assert.ok(pg, 'pg span');
    assert.match(pg.name, /^SELECT /);
    assert.equal(pg.attrs['db.system'], 'postgresql');
    assert.equal(pg.attrs['db.operation'], 'SELECT');
    assert.equal(pg.attrs['db.statement'], 'SELECT $1::int AS id, current_database() AS database');
    assert.equal(pg.attrs['db.name'], pg.name.slice('SELECT '.length));
  }
  // The handshake (CLIENT SETINFO, INFO) is not traced.
  assert.ok(!runs.cjs.spans.some((s) => s.scope === '@opsvorn/sdk-node/ioredis' && !s.parentSpanId));
  if (!pgUrl) t.diagnostic('no reachable Postgres: pg spans not checked');
});

test('CommonJS app: a thrown route error becomes an exception event with frames', () => {
  const run = runs.cjs;
  const server = run.spans.find((s) => s.name === 'GET /fail');
  assert.ok(server);
  assert.deepEqual(server.status, { code: 2, message: 'inventory unavailable' });
  assert.equal(server.attrs['http.response.status_code'], 500);
  assert.equal(server.attrs['code.function'], 'failingRoute');
  const ev = server.events.find((e) => e.name === 'exception');
  assert.ok(ev);
  assert.equal(ev.attrs['exception.type'], 'Error');
  assert.equal(ev.attrs['exception.message'], 'inventory unavailable');
  assert.match(ev.attrs['exception.stacktrace'], /^Error: inventory unavailable\n\s+at failingRoute /);
  const frames = JSON.parse(ev.attrs['opsvorn.exception.frames']);
  const top = frames.at(-1);
  assert.equal(top.function, 'failingRoute');
  assert.match(top.file, /cjs-app\.cjs$/);
  assert.equal(top.line, lineOf('cjs-app.cjs', "throw new Error('inventory unavailable')"));
  assert.equal(top.in_app, true);
  assert.equal(top.context_line.trim(), "throw new Error('inventory unavailable');");
  assert.ok(frames.some((f) => f.in_app === false && f.module === 'router'), 'library frames name their package');
  // The client side sees a failed call without the server's exception.
  const client = spanTree(run.spans).parent(server);
  assert.equal(client.status.code, 2);
  assert.equal(client.events.length, 0);
});

test('CommonJS app: a failed query marks the pg span and the request', (t) => {
  if (!pgUrl) return t.skip('no reachable Postgres');
  const run = runs.cjs;
  const server = run.spans.find((s) => s.name === 'GET /db-error');
  const pg = spanTree(run.spans).children(server.spanId).find((s) => s.scope === '@opsvorn/sdk-node/pg');
  assert.equal(pg.status.code, 2);
  assert.match(pg.status.message, /opsvorn_missing_table/);
  const ev = pg.events.find((e) => e.name === 'exception');
  assert.equal(ev.attrs['exception.code'], '42P01');
  assert.equal(server.status.code, 2);
  assert.equal(server.events.find((e) => e.name === 'exception').attrs['exception.code'], '42P01');
});

test('CommonJS app: pino records are linked to the request span and stdout gets trace fields', () => {
  const run = runs.cjs;
  const { users } = chainTrace(run);
  const records = run.logs.filter((l) => l.body === 'loaded user');
  assert.equal(records.length, 2);
  for (const [i, rec] of records.sort((a, b) => a.attrs.userId - b.attrs.userId).entries()) {
    assert.equal(rec.scope, '@opsvorn/sdk-node/pino');
    assert.equal(rec.severityNumber, 9);
    assert.equal(rec.severityText, 'INFO');
    assert.equal(rec.traceId, users[i].traceId);
    assert.equal(rec.spanId, users[i].spanId);
    assert.deepEqual(rec.attrs, { userId: 7 + i });
  }
  const lines = run.stdout
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  for (const [i, line] of lines.sort((a, b) => a.userId - b.userId).entries()) {
    assert.equal(line.trace_id, users[i].traceId);
    assert.equal(line.span_id, users[i].spanId);
    assert.equal(line.service, 'fixture-app');
    assert.equal(line.env, 'test');
    assert.equal(line.version, '1.2.3');
  }
});

test('CommonJS app: the resource describes the service and the exporter does not trace itself', () => {
  const run = runs.cjs;
  const span = run.spans[0];
  assert.equal(span.resource['service.name'], 'fixture-app');
  assert.equal(span.resource['service.version'], '1.2.3');
  assert.equal(span.resource['deployment.environment.name'], 'test');
  assert.equal(span.resource['telemetry.sdk.name'], 'opsvorn');
  assert.equal(span.resource['telemetry.sdk.language'], 'nodejs');
  assert.equal(span.resource['process.runtime.version'], process.versions.node);
  assert.equal(typeof span.resource['process.pid'], 'number');
  assert.deepEqual(new Set(run.requests.map((r) => r.path)), new Set(['/v1/traces', '/v1/logs']));
  assert.ok(!run.spans.some((s) => /\/v1\/(traces|logs|metrics)/.test(s.attrs['url.full'] ?? '')));
  // Only the app's own requests were traced: /chain, /users/7, /users/8, /fail and /db-error.
  assert.equal(run.spans.filter((s) => s.kind === 2).length, pgUrl ? 5 : 4);
  assert.equal(run.spans.filter((s) => s.kind === 3 && s.attrs['http.request.method']).length, pgUrl ? 5 : 4);
});

test('programmatic init() before the requires instruments the same app', () => {
  const run = runs.init;
  assert.equal(run.code, 0, run.stderr);
  const { root, server, users, tree } = chainTrace(run);
  assert.equal(server.name, 'GET /chain');
  assert.equal(server.traceId, root.traceId);
  assert.deepEqual(
    users.map((u) => [u.name, u.attrs['code.function']]),
    [
      ['GET /users/:id', 'getUser'],
      ['GET /users/:id', 'getUser'],
    ],
  );
  assert.ok(tree.children(users[0].spanId).some((s) => s.attrs['db.system'] === 'redis'));
  assert.equal(run.logs.filter((l) => l.body === 'loaded user' && l.spanId).length, 2);
});

test('OPSVORN_INSTRUMENTATIONS=-express keeps HTTP spans without routes', () => {
  const run = runs.noExpress;
  assert.equal(run.code, 0, run.stderr);
  const { server, users, tree } = chainTrace(run);
  assert.equal(server.name, 'GET');
  assert.equal(server.attrs['http.route'], undefined);
  assert.equal(server.attrs['code.file.path'], undefined);
  assert.equal(users[0].name, 'GET');
  assert.ok(tree.children(users[0].spanId).some((s) => s.attrs['db.system'] === 'redis'), 'other integrations stay on');
  const fail = run.spans.find((s) => s.kind === 2 && s.attrs['url.path'] === '/fail');
  assert.equal(fail.status.code, 2, '5xx responses still fail the span');
});

test('ES module app under --import: fastify, ioredis named import, OpenTelemetry API and SDK spans share one trace', () => {
  const run = runs.esm;
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.statuses, { '/orders/17': 200, '/broken': 500 });
  const tree = spanTree(run.spans);
  const server = run.spans.find((s) => s.name === 'GET /orders/:id');
  assert.ok(server, 'fastify route names the server span');
  assert.equal(server.attrs['http.route'], '/orders/:id');
  assert.equal(server.attrs['code.function'], 'getOrder');
  assert.equal(server.attrs['code.line.number'], lineOf('esm-app.mjs', "app.get('/orders/:id'"));
  assert.match(server.attrs['code.file.path'], /esm-app\.mjs$/);
  assert.ok(!server.attrs['code.file.path'].startsWith('file:'));
  const client = tree.parent(server);
  assert.equal(client.scope, '@opsvorn/sdk-node/fetch');

  const kids = tree.children(server.spanId);
  const redis = kids.find((s) => s.scope === '@opsvorn/sdk-node/ioredis');
  assert.equal(redis?.attrs['db.statement'], 'GET order:17');
  const otel = kids.find((s) => s.name === 'price order');
  assert.ok(otel, 'OpenTelemetry API span is a child of the request');
  assert.equal(otel.scope, 'pricing-lib');
  assert.equal(otel.attrs['order.id'], '17');
  const [tax] = tree.children(otel.spanId);
  assert.equal(tax?.name, 'compute tax', 'an SDK span inside the OpenTelemetry span is its child');
  assert.equal(tax.traceId, server.traceId);
});

test('ES module app: winston records join the active OpenTelemetry span; metrics and errors are exported', () => {
  const run = runs.esm;
  const otel = run.spans.find((s) => s.name === 'price order');
  const rec = run.logs.find((l) => l.body === 'pricing order');
  assert.ok(rec);
  assert.equal(rec.scope, '@opsvorn/sdk-node/winston');
  assert.equal(rec.severityText, 'INFO');
  assert.equal(rec.traceId, otel.traceId);
  assert.equal(rec.spanId, otel.spanId);
  assert.deepEqual(rec.attrs, { orderId: '17' });
  const line = JSON.parse(run.stdout.split('\n').find((l) => l.includes('pricing order')));
  assert.equal(line.trace_id, otel.traceId);
  assert.equal(line.span_id, otel.spanId);
  assert.equal(line.service, 'fixture-app');

  const metric = run.metrics.find((m) => m.name === 'orders.priced');
  assert.ok(metric);
  assert.equal(metric.type, 'sum');
  assert.deepEqual(metric.points[0].attrs, { route: 'orders' });
  assert.equal(Number(metric.points[0].asInt ?? metric.points[0].asDouble), 1);

  const broken = run.spans.find((s) => s.name === 'GET /broken');
  assert.deepEqual(broken.status, { code: 2, message: 'tax table missing' });
  const ev = broken.events.find((e) => e.name === 'exception');
  assert.equal(ev.attrs['exception.type'], 'TypeError');
  const top = JSON.parse(ev.attrs['opsvorn.exception.frames']).at(-1);
  assert.match(top.function, /(^|\.)brokenRoute$/, 'fastify calls handlers as methods');
  assert.match(top.file, /esm-app\.mjs$/);
  assert.ok(!top.file.startsWith('file:'));
  assert.equal(top.line, lineOf('esm-app.mjs', "throw new TypeError('tax table missing')"));
  assert.equal(top.context_line.trim(), "throw new TypeError('tax table missing');");
});
