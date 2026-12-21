'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const stack = require('../lib/stack');
const { ROOT, FIXTURES } = require('./helpers');

stack.setAppRoot(ROOT);
const THROWER = path.join(FIXTURES, 'thrower.js');
const THROWER_MJS = path.join(FIXTURES, 'thrower.mjs');

test('parses V8 stack lines', () => {
  assert.deepEqual(stack.parseLine('    at Object.handler (/app/src/routes.js:10:5)'), { function: 'Object.handler', file: '/app/src/routes.js', line: 10, column: 5 });
  assert.deepEqual(stack.parseLine('    at /app/src/index.js:3:1'), { function: '<anonymous>', file: '/app/src/index.js', line: 3, column: 1 });
  assert.deepEqual(stack.parseLine('    at async loadUser (file:///app/src/users.mjs:4:9)'), { function: 'loadUser', file: '/app/src/users.mjs', line: 4, column: 9 });
  assert.deepEqual(stack.parseLine('    at new Promise (<anonymous>)'), { function: 'new Promise', file: '<anonymous>', line: 0 });
  assert.deepEqual(stack.parseLine('    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)'), {
    function: 'process.processTicksAndRejections',
    file: 'node:internal/process/task_queues',
    line: 95,
    column: 5,
  });
  assert.deepEqual(stack.parseLine('    at async Promise.all (index 0)'), { function: 'Promise.all', file: 'index 0', line: 0 });
  assert.deepEqual(stack.parseLine('    at C:\\app\\server.js:12:3'), { function: '<anonymous>', file: 'C:\\app\\server.js', line: 12, column: 3 });
  assert.deepEqual(stack.parseLine('    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)'), {
    function: 'Layer.handle [as handle_request]',
    file: '/app/node_modules/express/lib/router/layer.js',
    line: 95,
    column: 5,
  });
  assert.equal(stack.parseLine('Error: boom'), undefined);
  assert.equal(stack.parseLine(''), undefined);
});

test('in-app detection and module names', () => {
  assert.equal(stack.isInApp('/app/src/routes.js'), true);
  assert.equal(stack.isInApp('/app/node_modules/express/index.js'), false);
  assert.equal(stack.isInApp('node:internal/timers'), false);
  assert.equal(stack.isInApp('internal/process/task_queues.js'), false);
  assert.equal(stack.isInApp('<anonymous>'), false);
  assert.equal(stack.isInApp('native'), false);
  assert.equal(stack.isInApp('relative/file.js'), false);
  assert.equal(stack.isInApp(path.join(ROOT, 'lib', 'span.js')), false, 'SDK frames are not application code');
  assert.equal(stack.isInApp(path.join(ROOT, 'index.js')), false);
  assert.equal(stack.isInApp(THROWER), true);
  assert.equal(stack.moduleOf('/app/node_modules/express/lib/router/layer.js'), 'express');
  assert.equal(stack.moduleOf('/app/node_modules/@fastify/error/index.js'), '@fastify/error');
  assert.equal(stack.moduleOf('/app/node_modules/a/node_modules/b/x.js'), 'b');
  assert.equal(stack.moduleOf('node:internal/timers'), 'node:internal/timers');
  assert.equal(stack.moduleOf('/app/src/x.js'), undefined);
});

test('frames are outermost first with source context for the thrower', () => {
  let err;
  try {
    require('./fixtures/thrower').outer();
  } catch (e) {
    err = e;
  }
  const parsed = stack.parseStack(err.stack);
  assert.equal(parsed[0].function, 'inner', 'parseStack keeps the V8 order (innermost first)');
  const frames = stack.framesFromStack(err.stack);
  const innermost = frames.at(-1);
  assert.equal(innermost.function, 'inner');
  assert.equal(innermost.file, THROWER);
  assert.equal(innermost.line, 4);
  assert.equal(innermost.column, 9);
  assert.equal(innermost.in_app, true);
  assert.equal(innermost.context_line, "  throw new Error('kaboom');");
  assert.deepEqual(innermost.pre_context, ['// Stack fixture: line numbers are asserted by test/stack.test.js.', 'function inner() {']);
  assert.deepEqual(innermost.post_context, ['}', 'function outer() {']);
  const caller = frames.at(-2);
  assert.equal(caller.function, 'Object.outer');
  assert.equal(caller.line, 7);
  assert.equal(caller.context_line, '  return inner();');
  const internal = frames.find((f) => f.file.startsWith('node:'));
  assert.ok(internal, 'node internals are kept');
  assert.equal(internal.in_app, false);
  assert.equal(internal.context_line, undefined);
});

test('async frames and file:// URLs (ESM)', async () => {
  const err = await require('./fixtures/thrower')
    .handler()
    .catch((e) => e);
  assert.match(err.stack, /\n    at async Object\.handler /);
  const frames = stack.framesFromStack(err.stack);
  assert.deepEqual(
    frames.slice(-3).map((f) => [f.function, f.line]),
    [
      ['Object.handler', 14],
      ['asyncOuter', 11],
      ['inner', 4],
    ],
  );
  assert.equal(frames.at(-3).context_line, '  return await asyncOuter();');

  const { loadUser } = await import(require('node:url').pathToFileURL(THROWER_MJS).href);
  const esmErr = await loadUser(7).catch((e) => e);
  assert.match(esmErr.stack, /file:\/\//);
  const esmFrames = stack.framesFromStack(esmErr.stack);
  const top = esmFrames.at(-1);
  assert.equal(top.function, 'loadUser');
  assert.equal(top.file, THROWER_MJS);
  assert.equal(top.line, 4);
  assert.equal(top.context_line, '  throw new RangeError(`no user ${id}`);');
});

test('source context for at most five in-app frames, never outside the app root', () => {
  const lines = ['Error: deep'];
  for (let i = 0; i < 7; i++) lines.push(`    at f${i} (${THROWER}:${i + 1}:1)`);
  lines.push('    at Layer.handle (/nowhere/node_modules/express/lib/router/layer.js:95:5)');
  const frames = stack.framesFromStack(lines.join('\n'));
  assert.equal(frames.filter((f) => f.context_line !== undefined).length, 5);
  // context goes to the innermost frames (the end of the array)
  assert.deepEqual(
    frames.map((f) => f.context_line !== undefined),
    [false, false, false, true, true, true, true, true],
  );
  const outside = stack.framesFromStack(`Error: x\n    at f (${path.join(path.dirname(ROOT), 'outside.js')}:1:1)`);
  assert.equal(outside[0].context_line, undefined);
});

test('in-app frames get a path relative to the source root', () => {
  stack.setSourceRoot(ROOT);
  try {
    const [frame] = stack.framesFromStack(`Error: x\n    at f (${THROWER}:4:9)`);
    assert.equal(frame.path, 'test/fixtures/thrower.js');
    const [vendor] = stack.framesFromStack(`Error: x\n    at f (${path.join(ROOT, 'node_modules', 'pino', 'pino.js')}:1:1)`);
    assert.equal(vendor.path, undefined);
  } finally {
    stack.setSourceRoot(undefined);
  }
});

test('frames JSON shrinks to fit 24 KB, keeping the innermost frames', () => {
  assert.equal(stack.framesJson([]), undefined);
  const long = 'x'.repeat(190);
  const frames = Array.from({ length: 300 }, (_, i) => ({
    function: `handler${i}${'_'.repeat(100)}`,
    file: `/srv/app/src/very/deep/directory/structure/module${i}.js`,
    line: i + 1,
    column: 3,
    in_app: true,
    context_line: long,
    pre_context: [long, long],
    post_context: [long, long],
  }));
  const json = stack.framesJson(frames);
  assert.ok(json && json.length <= stack.MAX_FRAMES_JSON, `${json?.length} chars`);
  const out = JSON.parse(/** @type {string} */ (json));
  assert.equal(out[0].omitted, 300 - (out.length - 1));
  assert.equal(out.at(-1).line, 300, 'the throwing frame is kept');
  assert.equal(out.at(-1).file, frames.at(-1).file);

  // a few frames with big context only lose context lines
  const few = frames.slice(-40);
  const fewJson = JSON.parse(/** @type {string} */ (stack.framesJson(few)));
  assert.equal(fewJson.length, 40);
  assert.equal(fewJson[0].omitted, undefined);
  assert.equal(fewJson.at(-1).context_line !== undefined, true);

  const small = frames.slice(-3);
  assert.deepEqual(JSON.parse(/** @type {string} */ (stack.framesJson(small))), small, 'small stacks are unchanged');

  const huge = stack.framesJson([{ function: 'f', file: `/${'d/'.repeat(20_000)}x.js`, line: 1, in_app: true }]);
  assert.ok(huge && huge.length < 1000);
});

test('error type, message and cause chain', () => {
  class PaymentError extends Error {}
  assert.equal(stack.errorType(new TypeError('x')), 'TypeError');
  assert.equal(stack.errorType(new PaymentError('x')), 'PaymentError');
  const named = new Error('x');
  named.name = 'ValidationError';
  assert.equal(stack.errorType(named), 'ValidationError');
  assert.equal(stack.errorType('oops'), 'string');
  assert.equal(stack.errorType(null), 'null');
  assert.equal(stack.errorType(undefined), 'undefined');
  assert.equal(stack.errorType({ code: 1 }), 'Object');
  assert.equal(stack.errorType(Object.create(null)), 'Object');
  assert.equal(stack.errorMessage(new Error('m')), 'm');
  assert.equal(stack.errorMessage('plain'), 'plain');
  assert.equal(stack.errorMessage({ code: 1 }), '{"code":1}');
  const circular = {};
  circular.self = circular;
  assert.equal(stack.errorMessage(circular), '[object Object]');
  assert.equal(stack.errorMessage(undefined), 'undefined');

  const root = new Error('socket hang up');
  const mid = new Error('query failed', { cause: root });
  const top = new Error('checkout failed', { cause: mid });
  const s = /** @type {string} */ (stack.errorStack(top));
  assert.match(s, /^Error: checkout failed/);
  assert.match(s, /\nCaused by: Error: query failed/);
  assert.match(s, /\nCaused by: Error: socket hang up/);
  assert.equal(stack.errorStack(new Error('x', { cause: { code: 'ECONNRESET' } })).split('Caused by: ')[1], 'Object: {"code":"ECONNRESET"}');
  assert.equal(stack.ownStack(top), top.stack);
  assert.equal(stack.errorStack('nope'), undefined);
});

test('callerInApp finds the first application frame', () => {
  const caller = stack.callerInApp();
  assert.ok(caller);
  assert.equal(caller.file, __filename);
});
