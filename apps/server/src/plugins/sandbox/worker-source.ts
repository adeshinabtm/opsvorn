// The worker-thread host for one plugin. It creates the plugin's vm context (no Node globals, no
// string code generation), runs the trusted prelude, then the plugin's entry. It relays calls from
// the main thread to the prelude and the prelude's requests back, as primitive strings only.
// Everything here is strict mode, so stack-trace APIs cannot hand plugin code a host function or
// receiver. (No backticks or dollar-brace sequences below: this is a template literal.)
export const WORKER_SOURCE = String.raw`'use strict';
const vm = require('node:vm');
const nodeCrypto = require('node:crypto');
const { parentPort, workerData } = require('node:worker_threads');

const MAX_HOST_PAYLOAD = 2 * 1024 * 1024;
const MAX_CRYPTO_INPUT = 5 * 1024 * 1024;
const post = (msg) => {
  try {
    parentPort.postMessage(msg);
  } catch {}
};

const context = vm.createContext(Object.create(null), {
  name: 'opsvorn-plugin:' + workerData.pluginId,
  codeGeneration: { strings: false, wasm: false },
});

// Log lines: a token bucket (burst 200, 50 per second); drops are reported once tokens return.
let tokens = 200;
let dropped = 0;
let lastRefill = Date.now();
const log = (payload) => {
  const now = Date.now();
  tokens = Math.min(200, tokens + ((now - lastRefill) / 1000) * 50);
  lastRefill = now;
  if (tokens < 1) {
    dropped++;
    return;
  }
  tokens--;
  if (dropped) {
    post({ type: 'log', payload: JSON.stringify(['warn', dropped + ' log lines were dropped (rate limit)', '']) });
    dropped = 0;
  }
  post({ type: 'log', payload });
};

const ENCODINGS = new Set(['hex', 'base64', 'base64url']);
const HASHES = new Set(['md5', 'sha1', 'sha256', 'sha384', 'sha512']);
const cryptoOp = (payload) => {
  const args = JSON.parse(payload);
  const op = args[0];
  const enc = (e) => {
    if (!ENCODINGS.has(e)) throw new Error('Encoding must be hex, base64 or base64url');
    return e;
  };
  const text = (v) => {
    if (typeof v !== 'string') throw new Error('Expected a string');
    if (v.length > MAX_CRYPTO_INPUT) throw new Error('Input is too large');
    return v;
  };
  const alg = (a) => {
    if (!HASHES.has(a)) throw new Error('Algorithm must be one of md5, sha1, sha256, sha384, sha512');
    return a;
  };
  switch (op) {
    case 'hash':
      return nodeCrypto.createHash(alg(args[1])).update(text(args[2]), 'utf8').digest(enc(args[3]));
    case 'hmac':
      return nodeCrypto.createHmac(alg(args[1]), text(args[2])).update(text(args[3]), 'utf8').digest(enc(args[4]));
    case 'uuid':
      return nodeCrypto.randomUUID();
    case 'random': {
      const n = Number(args[1]);
      if (!Number.isInteger(n) || n < 1 || n > 1024) throw new Error('randomHex takes 1 to 1024 bytes');
      return nodeCrypto.randomBytes(n).toString(enc(args[2]));
    }
    case 'b64enc': {
      const value = text(args[1]);
      if (args[2] === 'latin1' && /[^\u0000-\u00ff]/.test(value)) throw new Error('btoa: the string contains characters outside of Latin1');
      return Buffer.from(value, args[2] === 'latin1' ? 'latin1' : 'utf8').toString(args[3] === 'base64url' ? 'base64url' : 'base64');
    }
    case 'b64dec':
      return Buffer.from(text(args[1]), 'base64').toString(args[2] === 'latin1' ? 'latin1' : 'utf8');
    case 'tse': {
      const a = nodeCrypto.createHash('sha256').update(text(args[1])).digest();
      const b = nodeCrypto.createHash('sha256').update(text(args[2])).digest();
      return nodeCrypto.timingSafeEqual(a, b) && args[1] === args[2];
    }
    default:
      throw new Error('Unknown crypto operation');
  }
};

const urlOp = (payload) => {
  const args = JSON.parse(payload);
  const u = args.length > 1 ? new URL(String(args[0]), String(args[1])) : new URL(String(args[0]));
  const href = u.href;
  const prefix = href.slice(0, href.length - u.search.length - u.hash.length);
  return { prefix, origin: u.origin, protocol: u.protocol, username: u.username, password: u.password, host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash };
};

const timers = new Map();
let api = null;

// The only function plugin code can (indirectly) reach. It takes and returns primitive strings,
// never throws and never touches a plugin object.
function hostCall(op, payload) {
  try {
    if (typeof op !== 'string' || typeof payload !== 'string') return '';
    switch (op) {
      case 'result':
        if (payload.length > workerData.maxResultBytes) {
          const m = /^\{"id":(\d+)/.exec(payload);
          if (m) post({ type: 'result', payload: JSON.stringify({ id: Number(m[1]), ok: false, value: { message: 'The plugin result is larger than ' + Math.round(workerData.maxResultBytes / 1024 / 1024) + ' MB' } }) });
          return '';
        }
        post({ type: 'result', payload });
        return '';
      case 'ready':
        post({ type: 'ready', payload: payload.slice(0, 100000) });
        return '';
      case 'host': {
        if (payload.length > MAX_HOST_PAYLOAD) {
          const m = /^\[(\d+),/.exec(payload);
          if (m) {
            const id = Number(m[1]);
            setImmediate(() => {
              try {
                api.settle(id, false, JSON.stringify({ message: 'The request is larger than 2 MB' }));
              } catch {}
            });
          }
          return '';
        }
        post({ type: 'host', payload });
        return '';
      }
      case 'log':
        log(payload.slice(0, 16000));
        return '';
      case 'timer': {
        const t = JSON.parse(payload);
        const id = Number(t[0]);
        const ms = Math.max(0, Math.min(300000, Number(t[1]) || 0));
        const repeat = t[2] === true;
        const run = () => {
          if (!repeat) timers.delete(id);
          try {
            api.fire(id);
          } catch {}
        };
        timers.set(id, repeat ? setInterval(run, Math.max(10, ms)) : setTimeout(run, ms));
        return '';
      }
      case 'clearTimer': {
        const id = Number(payload);
        const handle = timers.get(id);
        if (handle) {
          clearTimeout(handle);
          clearInterval(handle);
          timers.delete(id);
        }
        return '';
      }
      case 'crypto':
        try {
          return JSON.stringify([true, cryptoOp(payload)]);
        } catch (err) {
          return JSON.stringify([false, String(err && err.message ? err.message : 'crypto failed')]);
        }
      case 'url':
        try {
          return JSON.stringify([true, urlOp(payload)]);
        } catch {
          return JSON.stringify([false, 'Invalid URL']);
        }
      default:
        return '';
    }
  } catch {
    return '';
  }
}

try {
  const prelude = new vm.Script(workerData.prelude, { filename: 'opsvorn:prelude.js' });
  api = prelude.runInContext(context)(hostCall);
  // Read once, before any plugin code runs (afterwards the plugin realm is untrusted).
  api = { dispatch: api.dispatch, settle: api.settle, fire: api.fire, load: api.load, describe: api.describe, makeError: api.makeError };
} catch {
  post({ type: 'ready', payload: JSON.stringify({ ok: false, error: { message: 'The plugin sandbox failed to start' } }) });
  api = null;
}

// Defence in depth: even if a host object leaked, its constructor chain must not lead to a
// working Function constructor.
for (const fn of [function () {}, async function () {}, function* () {}, async function* () {}]) {
  try {
    Object.defineProperty(Object.getPrototypeOf(fn), 'constructor', { value: undefined, writable: false, configurable: false });
  } catch {}
}

// Plugin values that reach Node's own error handling would be inspected (and their stacks
// formatted) by host code, so both handlers only describe them from inside the plugin realm.
const describe = (prefix, value) => {
  let text = prefix;
  try {
    const d = api ? api.describe(value) : '';
    if (typeof d === 'string' && d) text += ': ' + d.slice(0, 2000);
  } catch {}
  log(JSON.stringify(['error', text, '']));
};
process.on('unhandledRejection', (reason) => describe('Unhandled promise rejection in plugin code', reason));
process.on('uncaughtException', (err) => describe('Uncaught exception in plugin code', err));

parentPort.on('message', (msg) => {
  if (!api || !msg || typeof msg !== 'object') return;
  try {
    if (msg.type === 'call') api.dispatch(Number(msg.id), String(msg.kind), String(msg.name), String(msg.args));
    else if (msg.type === 'settle') api.settle(Number(msg.id), msg.ok === true, String(msg.payload));
    else if (msg.type === 'ping') post({ type: 'pong', n: Number(msg.n) });
  } catch {}
});

if (api) {
  let wrapper;
  let compileError = null;
  try {
    const importBlocked = () => {
      throw api.makeError('import() is not available to plugins; bundle dependencies into the entry file');
    };
    // compileFunction parses the entry as a function body, so plugin code cannot close the wrapper
    // and run at the top level of a host-run script (where Node would format its errors' stacks).
    wrapper = vm.compileFunction(workerData.code, ['exports', 'require', 'module', 'opsvorn'], {
      filename: workerData.filename,
      parsingContext: context,
      importModuleDynamically: importBlocked,
    });
  } catch (err) {
    // A SyntaxError raised while compiling, before any plugin code has run: safe to read.
    compileError = err && typeof err.message === 'string' ? err.message : 'The plugin entry could not be compiled';
  }
  if (compileError !== null) post({ type: 'ready', payload: JSON.stringify({ ok: false, error: { message: 'The plugin entry could not be compiled: ' + compileError } }) });
  else {
    try {
      api.load(wrapper, JSON.stringify(workerData.meta));
    } catch {
      post({ type: 'ready', payload: JSON.stringify({ ok: false, error: { message: 'The plugin failed to load' } }) });
    }
  }
}
`;
