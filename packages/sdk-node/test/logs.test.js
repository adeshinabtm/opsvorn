'use strict';

// Log capture (records sent to /v1/logs) and injection (trace fields in printed lines) for pino,
// winston and console, in a spawned app.

const test = require('node:test');
const assert = require('node:assert/strict');
const { REGISTER_CJS, startReceiver, runNode, sdkEnv, pool } = require('./helpers');

/** @type {Record<string, { code: number | null, stdout: string, stderr: string, lines: any[], spans: any[], logs: any[], paths: string[] }>} */
const runs = {};

test.before(async () => {
  /** @param {string} name @param {Record<string, string>} extra */
  const run = (name, extra) => async () => {
    const receiver = await startReceiver();
    const r = await runNode(['-r', REGISTER_CJS, 'logs-app.cjs'], {
      env: sdkEnv(receiver, { OPSVORN_SERVICE: 'logs-app', OPSVORN_ENV: 'test', OPSVORN_VERSION: '2.0.0', OPSVORN_RUNTIME_METRICS: 'false', ...extra }),
    });
    await receiver.close();
    runs[name] = {
      code: r.code,
      stdout: r.stdout,
      stderr: r.stderr,
      lines: r.stdout
        .split('\n')
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l)),
      spans: receiver.spans(),
      logs: receiver.logs(),
      paths: receiver.requests.map((q) => q.path),
    };
  };
  await pool(
    [
      run('default', {}),
      run('console', { OPSVORN_CONSOLE_CAPTURE: 'true' }),
      run('noInjection', { OPSVORN_LOGS_INJECTION: 'false' }),
      run('noCapture', { OPSVORN_LOGS_CAPTURE: 'false' }),
    ],
    2,
  );
});

/** @param {any[]} records @param {string} body */
function record(records, body) {
  const r = records.find((l) => l.body === body);
  assert.ok(r, `record ${body}`);
  return r;
}

test('pino and winston records are exported with severity, fields and the active span', () => {
  const run = runs.default;
  assert.equal(run.code, 0, run.stderr);
  const [span] = run.spans;
  assert.equal(span.name, 'checkout');
  assert.deepEqual(run.logs.map((l) => l.body).sort(), [
    'cart priced',
    'invoice inv_1 created',
    'ledger offline',
    'outside any span',
    'payment failed',
    'request served',
    'slow inventory',
  ]);

  const outside = record(run.logs, 'outside any span');
  assert.equal(outside.traceId, undefined);
  assert.equal(outside.spanId, undefined);
  assert.equal(outside.scope, '@opsvorn/sdk-node/pino');
  assert.deepEqual(outside.attrs, { requestId: 'r-1', 'logger.name': 'api' });
  for (const l of run.logs.filter((x) => x !== outside)) {
    assert.equal(l.traceId, span.traceId, l.body);
    assert.equal(l.spanId, span.spanId, l.body);
  }

  const priced = record(run.logs, 'cart priced');
  assert.equal(priced.severityNumber, 9);
  assert.equal(priced.severityText, 'INFO');
  assert.deepEqual(priced.attrs.cart, { items: 3, total: 9.5 });
  assert.equal(record(run.logs, 'slow inventory').severityNumber, 13);

  const failed = record(run.logs, 'payment failed');
  assert.equal(failed.severityNumber, 17);
  assert.equal(failed.severityText, 'ERROR');
  assert.equal(failed.attrs['exception.type'], 'Error');
  assert.equal(failed.attrs['exception.message'], 'card declined');
  assert.match(failed.attrs['exception.stacktrace'], /^Error: card declined\n\s+at .*logs-app\.cjs:/);
  assert.equal(failed.attrs.err, undefined, 'the error becomes exception.* attributes');

  // Fields are exported the way pino prints them: serialized and redacted.
  assert.deepEqual(record(run.logs, 'request served').attrs, {
    req: { method: 'GET', url: '/cart' },
    secret: '[Redacted]',
    user: { id: 7, password: '[Redacted]' },
    'logger.name': 'http',
  });
  const served = run.lines.find((l) => l.msg === 'request served');
  assert.equal(served.secret, '[Redacted]');

  const invoice = record(run.logs, 'invoice inv_1 created');
  assert.equal(invoice.scope, '@opsvorn/sdk-node/winston');
  assert.equal(invoice.severityNumber, 9);
  assert.deepEqual(invoice.attrs, { component: 'billing', amount: 42 });
  const ledger = record(run.logs, 'ledger offline');
  assert.equal(ledger.severityNumber, 17);
  assert.equal(ledger.attrs['exception.message'], 'ledger offline');
  assert.match(ledger.attrs['exception.stacktrace'], /^Error: ledger offline\n/);
  assert.equal(ledger.attrs.component, 'billing');

  // Logs carry the lean resource: Opsvorn turns other resource attributes into log tags.
  assert.equal(outside.resource['service.name'], 'logs-app');
  assert.equal(outside.resource['deployment.environment.name'], 'test');
  assert.equal(outside.resource['service.version'], '2.0.0');
  assert.equal(outside.resource['telemetry.sdk.name'], undefined);
});

test('printed lines get trace_id, span_id, service, env and version', () => {
  const run = runs.default;
  const [span] = run.spans;
  assert.equal(run.lines.length, 7, run.stdout);
  for (const line of run.lines) {
    const msg = line.msg ?? line.message;
    assert.equal(line.service, 'logs-app', msg);
    assert.equal(line.env, 'test');
    assert.equal(line.version, '2.0.0');
    if (msg === 'outside any span') {
      assert.equal(line.trace_id, undefined);
      assert.equal(line.span_id, undefined);
    } else {
      assert.equal(line.trace_id, span.traceId, msg);
      assert.equal(line.span_id, span.spanId, msg);
    }
  }
  assert.match(run.stdout, /^console line 42$/m, 'console output is left alone');
  assert.ok(!run.logs.some((l) => l.scope === '@opsvorn/sdk-node/console'), 'console capture is opt-in');
});

test('OPSVORN_CONSOLE_CAPTURE=true exports console calls without changing the output', () => {
  const run = runs.console;
  assert.equal(run.code, 0, run.stderr);
  const [span] = run.spans;
  const consoleLogs = run.logs.filter((l) => l.scope === '@opsvorn/sdk-node/console');
  assert.equal(consoleLogs.length, 2);
  const line = record(consoleLogs, 'console line 42');
  assert.equal(line.severityNumber, 9);
  assert.deepEqual(line.attrs, { 'logger.name': 'console' });
  assert.equal(line.spanId, span.spanId);
  const failure = consoleLogs.find((l) => l.body.startsWith('console failure Error: console boom'));
  assert.ok(failure);
  assert.equal(failure.severityNumber, 17);
  assert.equal(failure.attrs['exception.type'], 'Error');
  assert.equal(failure.attrs['exception.message'], 'console boom');
  assert.match(run.stdout, /^console line 42$/m);
  assert.match(run.stderr, /^console failure Error: console boom\n\s+at /);
  assert.equal(run.logs.length, 9, 'pino and winston records still exported once');
});

test('OPSVORN_LOGS_INJECTION=false leaves printed lines alone but still exports linked records', () => {
  const run = runs.noInjection;
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.lines.length, 7);
  for (const line of run.lines) {
    for (const k of ['trace_id', 'span_id', 'service', 'env', 'version']) assert.equal(line[k], undefined, k);
  }
  assert.equal(run.logs.length, 7);
  assert.equal(record(run.logs, 'cart priced').spanId, run.spans[0].spanId);
});

test('OPSVORN_LOGS_CAPTURE=false sends no log records but keeps injection', () => {
  const run = runs.noCapture;
  assert.equal(run.code, 0, run.stderr);
  assert.ok(!run.paths.includes('/v1/logs'));
  assert.ok(run.paths.includes('/v1/traces'));
  const priced = run.lines.find((l) => l.msg === 'cart priced');
  assert.equal(priced.trace_id, run.spans[0].traceId);
});
