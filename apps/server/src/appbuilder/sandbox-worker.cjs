// Worker thread of the app transform sandbox. sandbox.ts starts it from this file's text with
// eval: true, so stack traces show "[worker eval]" rather than a server path. Every job runs in a
// fresh vm context holding ECMAScript built-ins only: no require, process, timers, network or file
// access, no string code generation (eval, Function and their async and generator variants throw),
// no dynamic import, and no WebAssembly, SharedArrayBuffer or Atomics. Data enters as JSON text and
// leaves as JSON text, so no object of this realm is ever reachable from the transform. The vm
// timeout stops runaway code; the pool terminates the whole thread when that is not enough.
'use strict';
const vm = require('node:vm');
const { parentPort } = require('node:worker_threads');

const MAX_LOGS = 50;
const MAX_LOG_CHARS = 1000;
const FILENAME = 'transform.js';

// Runs first in every context, before any transform code.
const PRELUDE = new vm.Script(
  `'use strict';
(() => {
  const lock = (o, k, v, writable = false) => Object.defineProperty(o, k, { value: v, writable, enumerable: false, configurable: false });
  // The V8 stack trace API hands CallSite objects to Error.prepareStackTrace; keep it unusable.
  lock(Error, 'prepareStackTrace', undefined);
  lock(globalThis, 'Error', Error);
  // Node sets "code" on the timeout error it creates in this realm after stopping the script; a
  // setter on Error.prototype would otherwise run there without a time limit.
  lock(Error.prototype, 'code', undefined, true);
  // No shared memory, no compiled code, and no callbacks that could run after the job finished.
  for (const k of ['SharedArrayBuffer', 'Atomics', 'WebAssembly', 'FinalizationRegistry', 'WeakRef']) delete globalThis[k];
})();`,
  { filename: 'prelude.js' },
);

// The transform is the body of a function; everything around it stays inside the context, so a
// value with hostile getters or toJSON methods is only ever touched by code of the sandbox realm.
const HEAD = `'use strict';
(() => {
  const parse = JSON.parse, stringify = JSON.stringify, toStr = String, isError = (e) => e instanceof Error;
  const logs = [];
  const show = (v) => {
    if (typeof v === 'string') return v;
    try { const s = stringify(v); return s === undefined ? toStr(v) : s; } catch { try { return toStr(v); } catch { return '[value]'; } }
  };
  const writer = (prefix) => (...args) => {
    if (logs.length < ${MAX_LOGS}) logs.push((prefix + args.map(show).join(' ')).slice(0, ${MAX_LOG_CHARS}));
  };
  const console = Object.freeze({ log: writer(''), info: writer(''), debug: writer(''), warn: writer('warn: '), error: writer('error: ') });
  const lineOf = (e) => {
    try {
      const m = /transform\\.js:(\\d+)/.exec(toStr(e.stack));
      const line = m ? Number(m[1]) - __OFFSET__ : 0;
      return line >= 1 && line <= __LINES__ ? line : 0;
    } catch { return 0; }
  };
  const describe = (e) => {
    try { return isError(e) ? toStr(e.name) + ': ' + toStr(e.message) : 'Threw ' + show(e); } catch { return 'The transform threw an error'; }
  };
  const dataText = globalThis.__data, scopeText = globalThis.__scope;
  delete globalThis.__data;
  delete globalThis.__scope;
  const scope = parse(scopeText);
  try {
    const value = (function (data, inputs, currentUser, app, context, console) {
`;
const OFFSET = HEAD.split('\n').length - 1;
const HEAD_SOURCE = HEAD.replace('__OFFSET__', String(OFFSET));
const TAIL = `
    })(parse(dataText), scope.inputs, scope.currentUser, scope.app, scope.context, console);
    if (value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function') {
      return stringify({ ok: false, error: 'Transforms are synchronous: return a value, not a promise', logs });
    }
    try {
      return stringify({ ok: true, value: value === undefined ? null : value, logs });
    } catch (e) {
      return stringify({ ok: false, error: ('The returned value is not JSON: ' + describe(e)).slice(0, 2000), logs });
    }
  } catch (e) {
    const line = lineOf(e);
    return stringify({ ok: false, error: describe(e).slice(0, 2000) + (line > 0 ? ' (line ' + line + ')' : ''), logs });
  }
})()`;

// Compiled transforms, reused across contexts (a script is not bound to one).
const compiled = new Map();
const CACHE_MAX = 64;

// import() is syntax that no context option disables: it rejects with an error object of the worker
// realm, whose constructor chain leads to a working Function. Keywords cannot be written with
// escapes, so refusing the word anywhere in the source (strings and comments included) is sound.
const IMPORT_RE = /(^|[^A-Za-z0-9_$])import(?![A-Za-z0-9_$])/;

class RefusedSource extends Error {}

function compile(code) {
  const hit = compiled.get(code);
  if (hit) return hit;
  const banned = IMPORT_RE.exec(code);
  if (banned) {
    const line = code.slice(0, banned.index + banned[1].length).split('\n').length;
    throw new RefusedSource(`SyntaxError: "import" is not available in transforms (write 'imp' + 'ort' in strings) (line ${line})`);
  }
  const lines = code.split('\n').length;
  const script = new vm.Script(HEAD_SOURCE.replace('__LINES__', String(lines)) + code + TAIL, { filename: FILENAME });
  if (compiled.size >= CACHE_MAX) compiled.delete(compiled.keys().next().value);
  compiled.set(code, script);
  return script;
}

function syntaxMessage(err) {
  if (err instanceof RefusedSource) return err.message;
  const stack = err instanceof Error && typeof err.stack === 'string' ? err.stack : '';
  const m = /transform\.js:(\d+)/.exec(stack);
  const line = m ? Number(m[1]) - OFFSET : 0;
  const message = err instanceof Error ? `${err.name}: ${err.message}` : 'SyntaxError';
  return line > 0 ? `${message} (line ${line})` : message;
}

function run(job) {
  let script;
  try {
    script = compile(job.code);
  } catch (err) {
    return { fail: 'syntax', message: syntaxMessage(err) };
  }
  const sandbox = Object.create(null);
  sandbox.__data = job.data;
  sandbox.__scope = job.scope;
  const context = vm.createContext(sandbox, {
    name: 'app transform',
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: 'afterEvaluate',
  });
  let out;
  const started = performance.now();
  try {
    PRELUDE.runInContext(context, { timeout: 1000 });
    out = script.runInContext(context, { timeout: job.timeoutMs, breakOnSigint: false });
  } catch {
    // The wrapper catches everything the transform throws, so only a stopped script (or a failure
    // inside that handler) gets here. The thrown value belongs to the sandbox realm and may be a
    // proxy: it is never inspected.
    // The timer behind `timeout` runs on a coarser clock and can fire up to 2 ms early.
    if (performance.now() - started >= job.timeoutMs - 5) return { fail: 'timeout', message: `The transform ran for more than ${job.timeoutMs} ms` };
    return { fail: 'error', message: 'The transform failed' };
  }
  if (typeof out !== 'string') return { fail: 'error', message: 'The transform did not finish normally' };
  if (Buffer.byteLength(out) > job.maxBytes) return { fail: 'output', message: `The transform returned more than ${Math.round(job.maxBytes / 1000)} kB` };
  return { out };
}

// Node's default handlers would format these values (util.inspect hands host objects to custom
// inspectors), and a rejected sandbox promise nobody handled must not end the thread.
process.on('unhandledRejection', () => {});
process.on('uncaughtException', () => process.exit(70));

parentPort.on('message', (job) => {
  const started = performance.now();
  let reply;
  try {
    reply = run(job);
  } catch {
    reply = { fail: 'error', message: 'The sandbox failed' };
  }
  parentPort.postMessage({ id: job.id, ms: Math.round(performance.now() - started), ...reply });
});
