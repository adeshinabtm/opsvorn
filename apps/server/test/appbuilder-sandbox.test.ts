// JavaScript transform sandbox: escape attempts, resource limits and failure reporting.
import { afterAll, describe, expect, it } from 'vitest';
import { runInSandbox, sandboxStats, SandboxError, stopSandbox, type SandboxFailure } from '../src/appbuilder/sandbox';

const scope = { inputs: { a: 1 }, currentUser: { id: 'u1', email: 'rita@example.com' }, app: { id: 'app1', name: 'Ops' }, context: { params: {} } };

const run = (code: string, data: unknown = null, timeoutMs?: number) => runInSandbox(code, data, { scope, timeoutMs });

async function failure(code: string, data: unknown = null, timeoutMs?: number): Promise<{ kind: SandboxFailure; message: string; logs: string[] }> {
  try {
    const out = await run(code, data, timeoutMs);
    throw new Error(`expected the transform to fail, got ${JSON.stringify(out.value)}`);
  } catch (err) {
    if (!(err instanceof SandboxError)) throw err;
    return { kind: err.kind, message: err.message, logs: err.logs };
  }
}

afterAll(async () => {
  await stopSandbox();
  // A transform that escaped could have changed the host; make sure it did not.
  expect((globalThis as Record<string, unknown>).__escaped).toBeUndefined();
  expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
});

describe('transforms', () => {
  it('maps data, sees its scope and captures console output', async () => {
    const out = await run('console.log("rows", data.length, { ok: true }); console.warn("careful"); return data.map((r) => r * 2);', [1, 2, 3]);
    expect(out.value).toEqual([2, 4, 6]);
    expect(out.logs).toEqual(['rows 3 {"ok":true}', 'warn: careful']);
    const seen = await run('return { inputs, user: currentUser, app, context, self: typeof this, undef: undefined };');
    expect(seen.value).toEqual({ inputs: { a: 1 }, user: scope.currentUser, app: scope.app, context: scope.context, self: 'undefined' });
    expect((await run('return undefined;')).value).toBeNull();
    // A property named like the keyword is fine; only the keyword itself is refused.
    expect((await run('return data.reimport + 1;', { reimport: 1 })).value).toBe(2);
  });

  it('only offers ECMAScript built-ins', async () => {
    const names = ['process', 'require', 'module', 'exports', 'Buffer', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'fetch', 'SharedArrayBuffer', 'Atomics', 'WebAssembly', 'FinalizationRegistry', 'WeakRef', '__data', '__scope'];
    const out = await run(`return [${names.map((n) => `typeof ${n}`).join(', ')}, typeof globalThis.process, typeof JSON, typeof Math, typeof Intl];`);
    expect(out.value).toEqual([...names.map(() => 'undefined'), 'undefined', 'object', 'object', 'object']);
  });
});

describe('escape attempts', () => {
  it('cannot build functions from strings through any constructor chain', async () => {
    for (const code of [
      'return ({}).constructor.constructor("return process")();',
      'return (() => {}).constructor("return process")();',
      'return Function("return process")();',
      'return eval("1 + 1");',
      'return (async function () {}).constructor("return 1")();',
      'return (function* () {}).constructor("yield 1")().next();',
      'return [].map.constructor("return this")();',
      'return data.constructor.constructor("return globalThis.process")();',
      'return Reflect.construct(Function, ["return 1"])();',
      'return new (Object.getPrototypeOf(async () => {}).constructor)("return 1")();',
    ]) {
      const f = await failure(code, {});
      expect(f.kind, code).toBe('transform');
      expect(f.message, code).toMatch(/EvalError: Code generation from strings disallowed/);
    }
    // Transforms run in strict mode: there is no `this` to climb from.
    expect((await run('return typeof this;')).value).toBe('undefined');
    expect((await failure('return this.constructor.constructor("return process")();', {})).message).toMatch(/^TypeError: Cannot read properties of undefined/);
  });

  it('refuses dynamic import anywhere in the source', async () => {
    for (const code of ['return import("fs");', 'const p = import /* x */ ("child_process"); return 1;', 'return "import";', '// import\nreturn 1;']) {
      const f = await failure(code);
      expect(f.kind, code).toBe('syntax');
      expect(f.message).toMatch(/"import" is not available in transforms/);
    }
  });

  it('cannot reach the host through errors, promises or the stack trace API', async () => {
    const proto = await failure('Error.prepareStackTrace = (e, frames) => frames[0].getThis(); return typeof new Error().stack;');
    expect(proto.message).toMatch(/Cannot assign to read only property 'prepareStackTrace'/);
    const viaError = await failure('try { null.x } catch (e) { return e.constructor.constructor("return process")(); }');
    expect(viaError.message).toMatch(/Code generation from strings disallowed/);
    // Rejections without a handler are ignored; a returned promise is refused.
    expect((await run('Promise.reject(new Error("x")); return 2;')).value).toBe(2);
    expect((await failure('return Promise.resolve(1);')).message).toMatch(/Transforms are synchronous/);
    expect((await failure('return (async () => 1)();')).message).toMatch(/Transforms are synchronous/);
  });

  it('keeps prototype pollution inside the job', async () => {
    expect((await run('Object.prototype.polluted = true; Array.prototype.map = null; return 1;')).value).toBe(1);
    expect((await run('return [({}).polluted === undefined, typeof [].map];')).value).toEqual([true, 'function']);
    // A hostile toJSON or getter is only ever run by sandbox code, under the time limit.
    expect((await failure('return { toJSON() { throw new Error("nope") } };')).message).toMatch(/not JSON: Error: nope/);
    const pollute = await failure('Object.prototype.toJSON = function () { while (true) {} }; return {};', null, 200);
    expect(pollute.kind).toBe('timeout');
    const setter = await failure('Object.defineProperty(Error.prototype, "code", { set() { while (true) {} } }); while (true) {}', null, 200);
    expect(['transform', 'timeout']).toContain(setter.kind);
  });

  it('stops unbounded loops, microtask loops and deep recursion', async () => {
    const started = Date.now();
    expect((await failure('while (true) {}', null, 200)).kind).toBe('timeout');
    expect((await failure('for (;;) { try { while (true) {} } catch (e) {} }', null, 200)).kind).toBe('timeout');
    expect((await failure('Promise.resolve().then(function f() { return Promise.resolve().then(f); }); return 1;', null, 200)).kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(8000);
    expect((await failure('const f = (n) => f(n + 1) + 1; return f(0);')).message).toMatch(/RangeError: Maximum call stack size exceeded/);
  }, 60_000);

  it('caps memory, output size and input size', async () => {
    const oom = await failure('const a = []; for (;;) a.push(new Array(1e6).fill(Math.random()));', null, 8000);
    expect(oom.kind).toBe('memory');
    expect((await failure('return "x".repeat(3_000_000);')).kind).toBe('output');
    await expect(runInSandbox('return 1', 'x'.repeat(5_100_000))).rejects.toMatchObject({ kind: 'input' });
    await expect(runInSandbox('return 1;'.padEnd(20_001, ' '), null)).rejects.toMatchObject({ kind: 'syntax' });
    // The pool replaces killed workers and keeps working.
    expect((await run('return 42;')).value).toBe(42);
  }, 60_000);

  it('reports errors with their line and keeps what was logged', async () => {
    expect(await failure('return (1 + ;')).toMatchObject({ kind: 'syntax', message: "SyntaxError: Unexpected token ';' (line 1)" });
    const thrown = await failure('console.log("before");\nconst x = null;\nreturn x.y;');
    expect(thrown).toMatchObject({ kind: 'transform', message: "TypeError: Cannot read properties of null (reading 'y') (line 3)", logs: ['before'] });
    expect((await failure('throw "boom";')).message).toBe('Threw boom');
    expect((await failure('return 10n;')).message).toMatch(/not JSON: TypeError: Do not know how to serialize a BigInt/);
    expect((await failure('const a = {}; a.a = a; return a;')).message).toMatch(/not JSON: TypeError: Converting circular structure/);
  });

  it('cancels jobs and refuses work beyond the queue', async () => {
    const ac = new AbortController();
    const pending = runInSandbox('while (true) {}', null, { timeoutMs: 5000, signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(pending).rejects.toMatchObject({ kind: 'aborted' });
    const burst = await Promise.allSettled(Array.from({ length: 70 }, (_, i) => runInSandbox('return inputs.i * 2;', null, { scope: { inputs: { i } } })));
    const done = burst.filter((r): r is PromiseFulfilledResult<{ value: unknown; logs: string[]; durationMs: number }> => r.status === 'fulfilled');
    const refused = burst.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(done.length).toBeGreaterThanOrEqual(50);
    expect(refused.every((r) => r.reason instanceof SandboxError && r.reason.kind === 'busy')).toBe(true);
    expect(done.map((r) => r.value.value)).toContain(0);
    await stopSandbox();
    expect(sandboxStats()).toEqual({ workers: 0, busy: 0, queued: 0 });
    expect((await run('return "again";')).value).toBe('again');
  }, 60_000);
});
