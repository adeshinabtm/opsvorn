'use strict';

// Uncaught exceptions and unhandled rejections are recorded without changing what Node prints or how
// the process exits, under every --unhandled-rejections mode; data is delivered on crashes,
// process.exit(), natural exit and a SIGTERM handler calling shutdown().

const test = require('node:test');
const assert = require('node:assert/strict');
const { REGISTER_CJS, startReceiver, runNode, sdkEnv, pool, spanTree, lineOf } = require('./helpers');

/** stderr without stack lines (the SDK's hooks add frames to module-level stacks) and PIDs. */
function normalize(stderr) {
  return stderr
    .split('\n')
    .filter((l) => !/^\s+at /.test(l))
    .join('\n')
    .replace(/\(node:\d+\)/g, '(node:PID)');
}

/**
 * Runs a fixture without the SDK (BASELINE=1) and with `-r register.cjs` against its own receiver.
 * @param {string[]} args node arguments before the fixture
 * @param {string} fixture
 * @param {Record<string, string>} env
 * @param {{ endpoint?: string, onSpawn?: (child: any) => void }} [options]
 */
async function compare(args, fixture, env, options = {}) {
  const receiver = await startReceiver();
  const base = await runNode([...args, fixture], { env: { ...env, BASELINE: '1' }, onSpawn: options.onSpawn });
  const sdk = await runNode(['-r', REGISTER_CJS, ...args, fixture], {
    env: sdkEnv(receiver, { OPSVORN_SERVICE: 'jobs', OPSVORN_RUNTIME_METRICS: 'false', ...(options.endpoint ? { OPSVORN_ENDPOINT: options.endpoint } : {}), ...env }),
    onSpawn: options.onSpawn,
  });
  await receiver.close();
  return { base, sdk, spans: receiver.spans(), logs: receiver.logs(), metrics: receiver.metrics() };
}

/** @param {Awaited<ReturnType<typeof compare>>} r */
function assertSameBehavior(r) {
  assert.equal(r.sdk.timedOut, false);
  assert.equal(r.sdk.code, r.base.code, r.sdk.stderr);
  assert.equal(r.sdk.signal, r.base.signal);
  assert.equal(r.sdk.stdout, r.base.stdout);
  assert.equal(normalize(r.sdk.stderr), normalize(r.base.stderr));
}

const MODES = [
  { mode: 'throw', reason: 'error', code: 1, fatal: true },
  { mode: 'throw', reason: 'string', code: 1, fatal: true },
  { mode: 'strict', reason: 'error', code: 1, fatal: true },
  { mode: 'strict', reason: 'string', code: 1, fatal: true },
  { mode: 'warn', reason: 'error', code: 0, fatal: false },
  { mode: 'none', reason: 'error', code: 0, fatal: false },
  { mode: 'warn-with-error-code', reason: 'error', code: 1, fatal: false },
];

test('unhandled rejections: same output and exit code under every --unhandled-rejections mode, recorded once', async () => {
  const results = await pool(
    MODES.map((m) => () => compare([`--unhandled-rejections=${m.mode}`], 'rejection.cjs', { REASON: m.reason })),
    2,
  );
  for (const [i, r] of results.entries()) {
    const m = MODES[i];
    const what = `${m.mode}/${m.reason}`;
    assertSameBehavior(r);
    assert.equal(r.sdk.code, m.code, what);
    assert.equal(r.sdk.stdout, m.code === 1 && m.fatal ? '' : 'still running\n', what);
    assert.equal(r.spans.length, 1, what);
    const [span] = r.spans;
    assert.equal(span.name, 'process.unhandled_rejection', what);
    assert.equal(span.attrs['opsvorn.error.origin'], 'unhandledRejection');
    assert.equal(span.attrs['opsvorn.error.fatal'], m.fatal, what);
    assert.equal(span.status.code, 2);
    const ev = span.events.find((e) => e.name === 'exception');
    if (m.reason === 'error') {
      assert.equal(ev.attrs['exception.type'], 'Error', what);
      assert.equal(ev.attrs['exception.message'], 'payment provider timeout');
      const top = JSON.parse(ev.attrs['opsvorn.exception.frames']).at(-1);
      assert.match(top.file, /rejection\.cjs$/);
      assert.equal(top.line, lineOf('rejection.cjs', "new Error('payment provider timeout')"));
    } else {
      assert.match(ev.attrs['exception.message'], /plain string reason/, what);
    }
    assert.equal(r.logs.length, 1, what);
    const [log] = r.logs;
    assert.equal(log.severityText, m.fatal ? 'FATAL' : 'ERROR', what);
    assert.match(log.body, /^Unhandled promise rejection: .*(payment provider timeout|plain string reason)/);
    assert.equal(log.spanId, span.spanId);
    assert.equal(log.attrs['logger.name'], 'process');
  }
});

test("an 'unhandledRejection' listener calling process.exit() or rethrowing: the rejection is still recorded once", async () => {
  const [exit, rethrow] = await pool(
    [() => compare([], 'rejection.cjs', { LISTENER: 'exit' }), () => compare([], 'rejection.cjs', { LISTENER: 'rethrow' })],
    2,
  );
  assertSameBehavior(exit);
  assert.equal(exit.sdk.code, 2);
  assert.equal(exit.sdk.stderr, 'fatal: payment provider timeout\n');
  assertSameBehavior(rethrow);
  assert.equal(rethrow.sdk.code, 1);
  assert.match(rethrow.sdk.stderr, /throw err;\n\s+\^/);
  for (const [r, fatal] of [
    [exit, false],
    [rethrow, true],
  ]) {
    assert.deepEqual(
      r.spans.map((s) => s.name),
      ['process.unhandled_rejection'],
    );
    assert.equal(r.spans[0].attrs['opsvorn.error.fatal'], fatal);
    assert.equal(r.spans[0].events.find((e) => e.name === 'exception').attrs['exception.message'], 'payment provider timeout');
    assert.equal(r.logs.length, 1);
    assert.equal(r.logs[0].severityText, fatal ? 'FATAL' : 'ERROR');
  }
});

test('a crash inside an open span: same output, the span is ended and parents the error', async () => {
  const r = await compare([], 'crash.cjs', { SCENARIO: 'uncaught' });
  assertSameBehavior(r);
  assert.equal(r.sdk.code, 1);
  assert.match(r.sdk.stderr, /Error: corrupt batch/);
  const tree = spanTree(r.spans);
  const job = r.spans.find((s) => s.name === 'nightly import');
  assert.ok(job, 'the open span is delivered');
  assert.equal(job.attrs['opsvorn.process.crashed'], true);
  assert.equal(job.attrs['import.batch'], 7);
  const [crash] = tree.children(job.spanId);
  assert.equal(crash.name, 'process.uncaught_exception');
  assert.equal(crash.attrs['opsvorn.error.fatal'], true);
  assert.equal(crash.attrs['opsvorn.error.origin'], 'uncaughtException');
  const ev = crash.events.find((e) => e.name === 'exception');
  const top = JSON.parse(ev.attrs['opsvorn.exception.frames']).at(-1);
  assert.match(top.function, /parseBatch/);
  assert.equal(top.context_line.trim(), "throw new Error('corrupt batch');");
  const [log] = r.logs;
  assert.equal(log.severityText, 'FATAL');
  assert.equal(log.body, 'Uncaught exception: Error: corrupt batch');
  assert.equal(log.spanId, crash.spanId);
});

test('an unhandled rejection inside a span: Node still points at the line that created the error', async () => {
  const r = await compare([], 'crash.cjs', { SCENARIO: 'rejection' });
  assertSameBehavior(r);
  assert.match(r.sdk.stderr, /crash\.cjs:\d+\n\s+Promise\.reject\(new Error\('gateway down'\)\);\n\s+\^/);
  const card = r.spans.find((s) => s.name === 'charge card');
  const rejection = r.spans.find((s) => s.name === 'process.unhandled_rejection');
  assert.equal(rejection.parentSpanId, card.spanId, 'recorded in the context of the rejected promise');
  assert.equal(rejection.traceId, card.traceId);
  assert.equal(rejection.attrs['opsvorn.error.fatal'], true);
});

test('an uncaughtException listener makes the error non-fatal and the SDK keeps working', async () => {
  const r = await compare([], 'crash.cjs', { SCENARIO: 'handled' });
  assertSameBehavior(r);
  assert.equal(r.sdk.code, 0);
  assert.equal(r.sdk.stderr, 'handled: corrupt batch\n');
  const crash = r.spans.find((s) => s.name === 'process.uncaught_exception');
  assert.equal(crash.attrs['opsvorn.error.fatal'], false);
  assert.ok(r.spans.some((s) => s.name === 'after the error'));
  assert.equal(r.logs[0].severityText, 'ERROR');
});

test('process.exit() delivers spans and final metrics synchronously', async () => {
  const r = await compare([], 'crash.cjs', { SCENARIO: 'exit', OPSVORN_RUNTIME_METRICS: 'true' });
  assertSameBehavior(r);
  assert.equal(r.sdk.code, 3);
  assert.deepEqual(
    r.spans.map((s) => s.name),
    ['migrate'],
  );
  const runs = r.metrics.find((m) => m.name === 'migrations.run');
  assert.ok(runs, 'custom metric flushed');
  assert.equal(Number(runs.points[0].asInt ?? runs.points[0].asDouble), 1);
  assert.ok(r.metrics.some((m) => m.name.startsWith('runtime.node.')), 'final runtime metrics flushed');
});

test('a natural exit delivers everything without holding the process open', async () => {
  const r = await compare([], 'crash.cjs', { SCENARIO: 'natural' });
  assertSameBehavior(r);
  assert.deepEqual(
    r.spans.map((s) => s.name),
    ['one-off task'],
  );
  assert.ok(r.sdk.ms - r.base.ms < 2500, `took ${r.sdk.ms} ms vs ${r.base.ms} ms without the SDK`);
});

test('a SIGTERM handler calling shutdown() delivers buffered data', async () => {
  const onSpawn = (child) => {
    child.stdout.on('data', (d) => {
      if (String(d).includes('ready')) child.kill('SIGTERM');
    });
  };
  const r = await compare([], 'crash.cjs', { SCENARIO: 'sigterm' }, { onSpawn });
  assertSameBehavior(r);
  assert.equal(r.sdk.code, 0);
  assert.deepEqual(
    r.spans.map((s) => s.name),
    ['startup'],
  );
});

test('an unreachable endpoint delays neither crashes nor exits', async () => {
  const endpoint = 'http://127.0.0.1:1';
  const [crash, natural] = await pool(
    [() => compare([], 'crash.cjs', { SCENARIO: 'uncaught' }, { endpoint }), () => compare([], 'crash.cjs', { SCENARIO: 'natural' }, { endpoint })],
    2,
  );
  for (const r of [crash, natural]) {
    assertSameBehavior(r);
    assert.ok(r.sdk.ms - r.base.ms < 2500, `took ${r.sdk.ms} ms vs ${r.base.ms} ms without the SDK`);
  }
});
