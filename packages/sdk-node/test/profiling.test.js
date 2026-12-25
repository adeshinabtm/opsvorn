'use strict';

// Continuous CPU profiling: folded stacks of the main thread uploaded to Opsvorn's Pyroscope-style
// /ingest endpoint per window, the last window at exit, and the converter from V8 profiles.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');
const { REGISTER_CJS, startReceiver, runNode, sdkEnv, pool, lineOf } = require('./helpers');
const { Folder } = require('../lib/folded');

const SPIN_LINE = lineOf('profiled.cjs', 'function spinHot');
const SPIN_FRAME = new RegExp(`spinHot \\((?!/)(?:.*/)?test/fixtures/profiled\\.cjs:${SPIN_LINE}\\)`);
const TICK_FRAME = new RegExp(`tick \\((?!/)(?:.*/)?test/fixtures/profiled\\.cjs:${lineOf('profiled.cjs', '(function tick()')}\\)`);

// V8 doesn't tell a profiler about loops it optimized while they were running before the profiler
// started, and the fixture is busy from its first millisecond.
const V8_FLAGS = ['--no-use-osr'];

/**
 * Runs test/fixtures/profiled.cjs with profiling on against its own receiver.
 * @param {Record<string, string>} env
 * @param {{ respond?: (r: any) => any }} [options]
 */
async function profiled(env, options = {}) {
  const receiver = await startReceiver(options);
  const run = await runNode([...V8_FLAGS, '-r', REGISTER_CJS, 'profiled.cjs'], {
    env: sdkEnv(receiver, { OPSVORN_PROFILING: 'true', OPSVORN_SERVICE: 'checkout', OPSVORN_ENV: 'prod', OPSVORN_VERSION: '1.2.3', OPSVORN_HOSTNAME: 'web-1', OPSVORN_RUNTIME_METRICS: 'false', ...env }),
  });
  await receiver.close();
  const uploads = receiver.requests.filter((r) => r.path === '/ingest');
  return { run, uploads, receiver };
}

/** "a;b;c 12" lines of an upload -> [{ frames, count }]. */
function stacks(upload) {
  const text = zlib.gunzipSync(upload.raw).toString('utf8');
  assert.ok(text.endsWith('\n'), 'one stack per line');
  return text
    .slice(0, -1)
    .split('\n')
    .map((line) => {
      const m = /^(.+) (\d+)$/.exec(line);
      assert.ok(m, `not a folded stack: ${line}`);
      return { frames: m[1].split(';'), count: Number(m[2]) };
    });
}

test('uploads a folded CPU profile of the main thread every window and the last one at exit', async () => {
  const started = Math.floor(Date.now() / 1000);
  const { run, uploads } = await profiled({ OPSVORN_PROFILING_INTERVAL: '1000', RUN_MS: '2500' });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, 'done\n');
  assert.ok(uploads.length >= 2, `${uploads.length} uploads`);

  let total = 0;
  let spin = 0;
  let last = 0;
  // Uploads run concurrently, so they can arrive out of order.
  const byStart = uploads.slice().sort((a, b) => Number(a.query.get('from')) - Number(b.query.get('from')));
  for (const u of byStart) {
    assert.equal(u.method, 'POST');
    const q = Object.fromEntries(u.query);
    assert.deepEqual(
      { ...q, from: undefined, until: undefined },
      {
        name: 'checkout.cpu{service=checkout,env=prod,version=1.2.3,host=web-1}',
        from: undefined,
        until: undefined,
        format: 'folded',
        sampleRate: '100',
        spyName: 'opsvorn-node',
        units: 'samples',
        aggregationType: 'sum',
      },
    );
    const from = Number(q.from);
    const until = Number(q.until);
    assert.ok(Number.isInteger(from) && Number.isInteger(until) && until > from, `${q.from}..${q.until}`);
    assert.ok(from >= started - 1 && until <= Math.ceil(Date.now() / 1000), `${from} is not during the run`);
    assert.ok(from >= last - 1, 'windows follow each other');
    last = until;
    assert.equal(u.headers.authorization, `Basic ${Buffer.from('opsvorn:vgi_test_key').toString('base64')}`);
    assert.equal(u.headers['content-type'], 'text/plain');
    assert.equal(u.headers['content-encoding'], 'gzip');
    assert.equal(u.gzipError, undefined);
    for (const s of stacks(u)) {
      total += s.count;
      assert.ok(!s.frames.includes('(idle)') && !s.frames.includes('(root)'), s.frames.join(';'));
      const i = s.frames.findIndex((f) => SPIN_FRAME.test(f));
      if (i === -1) continue;
      spin += s.count;
      // Root first: the caller comes before spinHot.
      assert.ok(s.frames.slice(0, i).some((f) => TICK_FRAME.test(f)), s.frames.join(';'));
    }
  }
  assert.ok(spin > total / 2, `spinHot has ${spin} of ${total} samples`);
});

test('a server without /ingest turns profiling off after one upload, with one notice', async () => {
  const { run, uploads } = await profiled({ OPSVORN_PROFILING_INTERVAL: '1000', RUN_MS: '2500' }, { respond: (r) => (r.path === '/ingest' ? { status: 404, body: '{"error":"not found"}' } : undefined) });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, 'done\n');
  assert.equal(uploads.length, 1);
  assert.equal(run.stderr.split('does not accept profiles').length - 1, 1, run.stderr);
});

test('the last window is uploaded by shutdown() and at a natural exit; nothing without OPSVORN_PROFILING', async () => {
  const runs = await pool(
    [
      () => profiled({ RUN_MS: '1500', EXIT: 'shutdown' }),
      () => profiled({ RUN_MS: '1500' }),
      () => profiled({ RUN_MS: '1500', OPSVORN_PROFILING: 'false' }),
    ],
    3,
  );
  for (const { run } of runs) {
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, 'done\n');
  }
  const [shutdown, natural, off] = runs;
  for (const { uploads } of [shutdown, natural]) {
    assert.equal(uploads.length, 1);
    assert.ok(
      stacks(uploads[0]).some((s) => s.frames.some((f) => SPIN_FRAME.test(f))),
      'the profile has the fixture',
    );
  }
  assert.equal(off.uploads.length, 0);
});

test('the profiling toggle of the fleet remote configuration overrides OPSVORN_PROFILING', async () => {
  /** @param {boolean} on */
  const fleet = (on) => (/** @type {any} */ r) =>
    r.path === '/v1/fleet/sdk-config'
      ? { status: 200, headers: { etag: `"p${+on}"` }, body: JSON.stringify({ samplingRate: 1, logLevel: 'info', toggles: { profiling: on }, config: { id: 'cfg_p', name: 'sdk', version: 1 }, etag: `p${+on}` }) }
      : undefined;
  const [on, off] = await pool(
    [
      () => profiled({ RUN_MS: '1500', OPSVORN_PROFILING: 'false', OPSVORN_REMOTE_CONFIG: 'true' }, { respond: fleet(true) }),
      // About 5 windows without the toggle.
      () => profiled({ RUN_MS: '2500', OPSVORN_PROFILING_INTERVAL: '500', OPSVORN_REMOTE_CONFIG: 'true' }, { respond: fleet(false) }),
    ],
    2,
  );
  for (const { run } of [on, off]) {
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stdout, 'done\n');
  }
  assert.equal(on.uploads.length, 1);
  assert.ok(stacks(on.uploads[0]).some((s) => s.frames.some((f) => SPIN_FRAME.test(f))));
  assert.ok(on.receiver.requests.some((r) => r.path === '/v1/fleet/sdk-config'));
  // The SDK's own poll is not traced.
  assert.deepEqual(on.receiver.spans(), []);
  // Stopped by the first poll: at most the window recorded before it.
  assert.ok(off.uploads.length <= 1, `${off.uploads.length} uploads`);
});

test('process.exit() and crashes do not make Node wait for a debugger to disconnect', async () => {
  const [exited, crashed] = await pool([() => profiled({ RUN_MS: '1000', EXIT: 'exit' }), () => profiled({ RUN_MS: '1000', EXIT: 'throw' })], 2);
  assert.equal(exited.run.code, 0, exited.run.stderr);
  assert.equal(exited.run.stdout, 'done\n');
  assert.equal(crashed.run.code, 1, crashed.run.stderr);
  assert.match(crashed.run.stderr, /Error: boom/);
  for (const { run } of [exited, crashed]) assert.doesNotMatch(run.stderr, /Waiting for the debugger/);
});

test('only the main thread profiles; the profiler worker does not start the SDK', async () => {
  const { run, uploads } = await profiled({ WORKER: '1', RUN_MS: '1500', OPSVORN_STARTUP_LOGS: 'true' });
  assert.equal(run.code, 0, run.stderr);
  const started = run.stderr.split('\n').filter((l) => l.includes('Opsvorn SDK for Node.js') && l.includes(' started: '));
  // The main thread and the WORKER=1 thread; none from the profiler's own worker.
  assert.equal(started.length, 2, run.stderr);
  assert.equal(started.filter((l) => l.includes('profiling=on')).length, 1, run.stderr);
  assert.equal(uploads.length, 1);
});

test('folds V8 profiles into stacks with sample counts', () => {
  const root = '/srv/app';
  const folder = new Folder(root);
  const file = (p) => pathToFileURL(path.join(root, p)).href;
  const node = (id, functionName, url, lineNumber, children, hitCount) => ({ id, callFrame: { functionName, url, lineNumber, columnNumber: 0, scriptId: '0' }, children, hitCount });
  const profile = {
    nodes: [
      node(1, '(root)', '', -1, [2, 3, 4, 5]),
      node(2, '(idle)', '', -1),
      node(3, '(program)', '', -1),
      node(4, '(garbage collector)', '', -1),
      node(5, 'main', file('src/server.js'), 9, [6, 8]),
      node(6, '', path.join(root, 'node_modules/@scope/pkg/lib/index.js'), 0, [7]),
      node(7, 'parse;json\nnow', 'node:internal/deps/cjs-module-lexer/lexer', 41),
      node(8, 'handler', '/opt/elsewhere/x.js', 4),
    ],
    samples: [2, 2, 3, 4, 5, 7, 7, 7, 8, 1, 5],
  };
  const { text, samples } = folder.fold(profile);
  const lines = text.trim().split('\n').sort();
  assert.deepEqual(lines, [
    '(garbage collector) 1',
    '(program) 1',
    'main (src/server.js:10) 2',
    'main (src/server.js:10);(anonymous) (@scope/pkg/lib/index.js:1);parse,json now (node:internal/deps/cjs-module-lexer/lexer:42) 3',
    'main (src/server.js:10);handler (/opt/elsewhere/x.js:5) 1',
  ]);
  // Idle samples and samples of the root itself are not CPU samples.
  assert.equal(samples, 8);

  // Profiles without a samples array (hitCount only), frames without a line, no source root.
  const counted = new Folder(undefined).fold({
    nodes: [node(1, '(root)', '', -1, [2]), node(2, 'eval', 'evalmachine.<anonymous>', -1, [3], 2), node(3, 'run', file('a.js'), 0, [], 3)],
  });
  assert.deepEqual(counted.text.trim().split('\n').sort(), ['eval (evalmachine.<anonymous>) 2', `eval (evalmachine.<anonymous>);run (${path.join(root, 'a.js')}:1) 3`]);
  assert.equal(counted.samples, 5);
});
