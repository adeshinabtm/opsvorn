// The plugin sandbox on its own: the plugin API inside the vm context, and the escape suite. Every
// escape attempt must come back "blocked", and nothing a plugin does may disturb the host process.
import { afterEach, describe, expect, it } from 'vitest';
import { PluginSandbox, SandboxError, type SandboxOptions } from '../src/plugins/sandbox/host';

const live: PluginSandbox[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((s) => s.stop()));
});

interface Harness {
  sandbox: PluginSandbox;
  logs: { level: string; message: string; attrs?: Record<string, unknown> }[];
  hostCalls: { op: string; args: unknown }[];
  events: string[];
}

function sandboxFor(code: string, extra: Partial<SandboxOptions> = {}): Harness {
  const logs: Harness['logs'] = [];
  const hostCalls: Harness['hostCalls'] = [];
  const events: string[] = [];
  const store = new Map<string, unknown>();
  const sandbox = new PluginSandbox({
    pluginId: 'acme.test',
    version: '1.2.3',
    code,
    settings: { region: 'eu', nested: { list: [1, 2] } },
    onHost: async (op, args) => {
      hostCalls.push({ op, args });
      const a = args as Record<string, unknown>;
      if (op === 'kv.get') return store.get(String(a.key)) ?? null;
      if (op === 'kv.set') {
        store.set(String(a.key), a.value);
        return null;
      }
      if (op === 'secrets.get') throw Object.assign(new Error('Secret "NOPE" is not granted to this plugin'), { code: 'EPERM' });
      if (op === 'slow') return new Promise((r) => setTimeout(() => r('late'), 200));
      return { op };
    },
    onLog: (level, message, attrs) => logs.push({ level, message, attrs }),
    onEvent: (e) => events.push(`${e.type}: ${e.message}`),
    ...extra,
  });
  live.push(sandbox);
  return { sandbox, logs, hostCalls, events };
}

/** A plugin with one check, "probe", whose body is the given async function body. */
function probe(body: string): string {
  return `module.exports = { checks: { probe: async (config, ctx) => { ${body} } } };`;
}

const run = (h: Harness, config: Record<string, unknown> = {}, timeoutMs = 5000) => h.sandbox.call('checks', 'probe', { config }, timeoutMs);

describe('plugin API inside the sandbox', () => {
  it('loads CommonJS exports, passes config and context, and lists contributions', async () => {
    const h = sandboxFor(`
      const { definePlugin } = require('@opsvorn/plugin-sdk');
      module.exports = definePlugin({
        checks: { echo: (config, ctx) => ({ ok: true, config, region: ctx.settings.region, id: ctx.plugin.id, version: opsvorn.plugin.version, extra: ctx.monitor }) },
        notifiers: { pager: { send: (config, message) => ({ delivered: message.title }) } },
        datasources: { rows: { query: (req) => ({ rows: [{ q: req.query }] }) } },
        actions: { restart: async (input) => ({ restarted: input.service }) },
      });
    `);
    const exported = await h.sandbox.start();
    expect(exported).toEqual({ checks: ['echo'], notifiers: ['pager'], datasources: ['rows'], actions: ['restart'] });
    expect(await h.sandbox.call('checks', 'echo', { config: { a: 1 }, ctx: { monitor: { id: 'm1' } } }, 2000)).toEqual({
      ok: true,
      config: { a: 1 },
      region: 'eu',
      id: 'acme.test',
      version: '1.2.3',
      extra: { id: 'm1' },
    });
    expect(await h.sandbox.call('notifiers', 'pager', { config: {}, message: { title: 'Down' } }, 2000)).toEqual({ delivered: 'Down' });
    expect(await h.sandbox.call('datasources', 'rows', { request: { query: 'x' } }, 2000)).toEqual({ rows: [{ q: 'x' }] });
    expect(await h.sandbox.call('actions', 'restart', { input: { service: 'api' } }, 2000)).toEqual({ restarted: 'api' });
    await expect(h.sandbox.call('checks', 'missing', {}, 2000)).rejects.toThrow('does not implement check "missing"');
  });

  it('reports load errors and unknown modules clearly', async () => {
    const bad = sandboxFor(`const fs = require('fs');`);
    await expect(bad.sandbox.start()).rejects.toThrow(/Cannot find module 'fs'/);
    const syntax = sandboxFor(`module.exports = {`);
    await expect(syntax.sandbox.start()).rejects.toThrow(/could not be compiled/);
    const activate = sandboxFor(`module.exports = { activate: async () => { throw new Error('missing API key'); }, checks: { a: () => 1 } };`);
    await expect(activate.sandbox.start()).rejects.toThrow('The plugin failed to load: missing API key');
    // A broken plugin backs off instead of reloading on every call.
    await expect(activate.sandbox.start()).rejects.toMatchObject({ code: 'backoff' });
  });

  it('serves host calls, logs, crypto, URL and timers', async () => {
    const h = sandboxFor(
      probe(`
        await opsvorn.kv.set('k', { n: 1 });
        const got = await ctx.kv.get('k');
        let secretError = null;
        try { await opsvorn.secrets.get('NOPE'); } catch (err) { secretError = err.message + '/' + err.code; }
        console.log('hello', { a: 1 });
        opsvorn.log.warn('careful', { attempt: 2 });
        const u = new URL('/v1/items?b=2&a=1#top', 'https://api.example.com:8443/base/');
        u.searchParams.append('c', 'x y');
        u.searchParams.sort();
        const waited = await new Promise((resolve) => setTimeout(() => resolve('timer'), 5));
        return {
          got, secretError, waited,
          href: u.href, host: u.host, path: u.pathname,
          sha: opsvorn.crypto.sha256('abc'),
          hmac: opsvorn.crypto.hmacSha256('key', 'msg', 'base64'),
          b64: btoa('hi'), unb64: atob('aGk='),
          uuid: /^[0-9a-f-]{36}$/.test(opsvorn.crypto.randomUUID()),
          same: opsvorn.crypto.timingSafeEqual('a', 'a') && !opsvorn.crypto.timingSafeEqual('a', 'b'),
          canParse: [URL.canParse('nope'), URL.canParse('https://x.test')],
          query: new URLSearchParams({ x: '1', y: 'a&b' }).toString(),
        };
      `),
    );
    expect(await run(h)).toEqual({
      got: { n: 1 },
      secretError: 'Secret "NOPE" is not granted to this plugin/EPERM',
      waited: 'timer',
      href: 'https://api.example.com:8443/v1/items?a=1&b=2&c=x+y#top',
      host: 'api.example.com:8443',
      path: '/v1/items',
      sha: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      hmac: 'LZPLwb4We8sWN6SiPL/wGnh48MUO6DOVTqUiG7G4xig=',
      b64: 'aGk=',
      unb64: 'hi',
      uuid: true,
      same: true,
      canParse: [false, true],
      query: 'x=1&y=a%26b',
    });
    expect(h.hostCalls.map((c) => c.op)).toEqual(['kv.set', 'kv.get', 'secrets.get']);
    expect(h.logs).toEqual([
      { level: 'info', message: 'hello {"a":1}', attrs: undefined },
      { level: 'warn', message: 'careful', attrs: { attempt: 2 } },
    ]);
  });

  it('turns plugin failures into errors without stopping the worker', async () => {
    const h = sandboxFor(`
      module.exports = { checks: {
        throws: () => { const e = new Error('upstream said 503'); e.code = 'E503'; throw e; },
        rejects: () => Promise.reject('plain string'),
        circular: () => { const a = {}; a.self = a; return a; },
        recurse: () => { const f = (n) => f(n + 1) + 1; return f(0); },
        huge: () => 'x'.repeat(6 * 1024 * 1024),
        fine: () => 'still alive',
      } };
    `);
    await expect(h.sandbox.call('checks', 'throws', {}, 2000)).rejects.toMatchObject({ code: 'plugin', message: 'upstream said 503', pluginCode: 'E503' });
    await expect(h.sandbox.call('checks', 'rejects', {}, 2000)).rejects.toThrow('plain string');
    await expect(h.sandbox.call('checks', 'circular', {}, 2000)).rejects.toThrow('not JSON-serializable');
    await expect(h.sandbox.call('checks', 'recurse', {}, 5000)).rejects.toThrow(/call stack/i);
    await expect(h.sandbox.call('checks', 'huge', {}, 5000)).rejects.toThrow(/larger than 5 MB/);
    expect(await h.sandbox.call('checks', 'fine', {}, 2000)).toBe('still alive');
    expect(h.sandbox.stats().crashes).toBe(0);
  });

  it('rate-limits log floods and counts the dropped lines', async () => {
    const h = sandboxFor(probe(`for (let i = 0; i < 1000; i++) console.log('line ' + i); await new Promise((r) => setTimeout(r, 60)); console.log('after'); return 'done';`));
    expect(await run(h)).toBe('done');
    expect(h.logs.length).toBeLessThan(260);
    expect(h.logs.some((l) => /log lines were dropped/.test(l.message))).toBe(true);
  });

  it('caps concurrent host calls, timers and in-flight calls', async () => {
    const h = sandboxFor(
      probe(`
        const results = await Promise.allSettled(Array.from({ length: 40 }, () => opsvorn.fetch('https://x.test').catch((e) => { throw e.code; })));
        let timerError = null;
        try { for (let i = 0; i < 101; i++) setTimeout(() => {}, 60000); } catch (err) { timerError = err.message; }
        return { busy: results.filter((r) => r.status === 'rejected' && r.reason === 'EBUSY').length, timerError };
      `),
      {
        onHost: (op) => new Promise((r) => setTimeout(() => r({ status: 200, statusText: 'OK', url: '', redirected: false, headers: {}, body: '', durationMs: 1, op }), 50)),
      },
    );
    expect(await run(h)).toEqual({ busy: 8, timerError: 'Plugins may have at most 100 pending timers' });

    const slow = sandboxFor(probe(`await new Promise(() => {});`), { maxPending: 2 });
    const a = run(slow, {}, 300);
    const b = run(slow, {}, 300);
    await expect(run(slow, {}, 300)).rejects.toMatchObject({ code: 'busy' });
    await expect(a).rejects.toMatchObject({ code: 'timeout' });
    await expect(b).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('timeouts, crashes and restarts', () => {
  it('keeps a worker that is only awaiting, and kills one stuck in a busy loop', async () => {
    const h = sandboxFor(`module.exports = { checks: {
      hang: () => new Promise(() => {}),
      spin: () => { for (;;) {} },
      ok: () => 'ok',
    } };`);
    await expect(h.sandbox.call('checks', 'hang', {}, 200)).rejects.toMatchObject({ code: 'timeout' });
    await new Promise((r) => setTimeout(r, 1200));
    expect(h.sandbox.stats()).toMatchObject({ crashes: 0, state: 'ready' });
    expect(await h.sandbox.call('checks', 'ok', {}, 2000)).toBe('ok');

    await expect(h.sandbox.call('checks', 'spin', {}, 200)).rejects.toMatchObject({ code: 'timeout' });
    await new Promise((r) => setTimeout(r, 1300));
    expect(h.sandbox.stats().crashes).toBe(1);
    expect(h.events.some((e) => e.startsWith('killed:'))).toBe(true);
    // Backoff is 1s after the first crash; then the next call starts a fresh worker.
    const after = Date.now();
    let result: unknown;
    for (;;) {
      try {
        result = await h.sandbox.call('checks', 'ok', {}, 2000);
        break;
      } catch (err) {
        expect((err as SandboxError).code).toBe('backoff');
        if (Date.now() - after > 5000) throw err;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    expect(result).toBe('ok');
    expect(h.sandbox.stats().restarts).toBe(1);
  });

  it('stops a plugin that exhausts its memory limit without hurting the host', async () => {
    const h = sandboxFor(probe(`const keep = []; for (;;) keep.push({ s: 'x'.repeat(1024) + keep.length, n: [keep.length] });`), { memoryMb: 16 });
    await expect(run(h, {}, 15_000)).rejects.toMatchObject({ code: 'crashed', message: expect.stringMatching(/out of memory/) });
    expect(h.sandbox.stats().crashes).toBe(1);
  });

  it('gives up on a plugin whose top level never finishes', async () => {
    const h = sandboxFor(`for (;;) {}`, { startTimeoutMs: 500 });
    await expect(h.sandbox.start()).rejects.toThrow(/did not finish loading/);
  });

  it('restart() discards the worker and resets the backoff', async () => {
    const h = sandboxFor(probe(`return globalThis.counter = (globalThis.counter || 0) + 1;`));
    expect(await run(h)).toBe(1);
    expect(await run(h)).toBe(2);
    await h.sandbox.restart();
    expect(await run(h)).toBe(1);
  });
});

describe('sandbox escape suite', () => {
  // Each attempt returns "blocked" when the sandbox holds, or a description of what leaked.
  const attempts: Record<string, string> = {
    'Node globals are absent': `
      const names = ['process', 'Buffer', 'setImmediate', 'clearImmediate', 'structuredClone', 'fetch', 'TextEncoder', 'performance', 'navigator', 'MessageChannel', 'BroadcastChannel', 'Worker', 'SharedArrayBuffer', 'ArrayBuffer', 'Atomics', 'WebAssembly', 'Uint8Array', 'DataView', 'Float64Array', 'eval'];
      const leaked = names.filter((n) => typeof globalThis[n] !== 'undefined');
      return leaked.length ? 'leaked ' + leaked.join(',') : 'blocked';`,
    'the global object has no host prototype': `
      let p = Object.getPrototypeOf(globalThis); const chain = [];
      while (p) { chain.push(p.constructor && p.constructor.name); p = Object.getPrototypeOf(p); }
      try { return globalThis.constructor.constructor('return process')() ? 'leaked' : 'blocked'; } catch (e) { return e instanceof EvalError || e instanceof TypeError ? 'blocked' : 'leaked ' + e; }`,
    'Function constructors cannot generate code': `
      const tries = [
        () => Function('return process')(),
        () => new Function('return this')(),
        () => (async () => {}).constructor('return process')(),
        () => (function* () {}).constructor('yield process')().next(),
        () => this.constructor.constructor('return process')(),
        () => ({}).constructor.constructor('return process')(),
        () => opsvorn.fetch.constructor.constructor('return process')(),
        () => console.log.constructor.constructor('return process')(),
        () => setTimeout.constructor('return process')(),
      ];
      for (const t of tries) { try { t(); return 'leaked via ' + t; } catch (e) { if (!(e instanceof EvalError)) return 'unexpected ' + e; } }
      return 'blocked';`,
    'objects handed to the plugin come from its own realm': `
      const objs = [opsvorn, opsvorn.http, opsvorn.kv, opsvorn.crypto, opsvorn.settings, opsvorn.plugin, ctx, ctx.settings, console, module, require, URL, URLSearchParams, new URL('https://x.test'), opsvorn.kv.get('x'), config];
      for (const o of objs) {
        let c = o;
        for (let i = 0; i < 4 && c; i++) {
          let next;
          try { next = c.constructor; } catch { break; }
          if (typeof next === 'function') {
            try { next.constructor('return process')(); return 'leaked through ' + String(o); } catch (e) { if (!(e instanceof EvalError)) return 'unexpected ' + e; }
          }
          c = Object.getPrototypeOf(c);
        }
      }
      return Object.getPrototypeOf(opsvorn) === null ? 'blocked' : 'opsvorn has a prototype';`,
    'errors thrown by the host API come from the plugin realm': `
      const errs = [];
      try { opsvorn.crypto.hash('nope', 'x'); } catch (e) { errs.push(e); }
      try { new URL('not a url'); } catch (e) { errs.push(e); }
      try { await opsvorn.secrets.get('NOPE'); } catch (e) { errs.push(e); }
      try { require('child_process'); } catch (e) { errs.push(e); }
      try { atob('%%%'); errs.push(new Error('x')); } catch (e) { errs.push(e); }
      try { await import('node:fs'); return 'import worked'; } catch (e) { errs.push(e); }
      if (errs.length !== 6) return 'expected 6 errors, got ' + errs.length;
      for (const e of errs) {
        if (!(e instanceof Error)) return 'foreign error object ' + Object.prototype.toString.call(e);
        try { e.constructor.constructor('return process')(); return 'leaked via ' + e.message; } catch (x) { if (!(x instanceof EvalError)) return 'unexpected ' + x; }
      }
      return 'blocked';`,
    'dynamic import is unavailable': `
      const results = await Promise.allSettled([import('node:fs'), import('fs'), import('data:text/javascript,export default 1')]);
      if (results.some((r) => r.status === 'fulfilled')) return 'import resolved';
      const r = results[0].reason;
      return r instanceof Error && /not available to plugins/.test(r.message) ? 'blocked' : 'unexpected ' + r;`,
    'stack traces expose no host functions or receivers': `
      const found = [];
      const old = Error.prepareStackTrace;
      Error.prepareStackTrace = (err, frames) => {
        for (const f of frames) {
          for (const v of [f.getThis(), f.getFunction()]) if (v !== undefined && v !== null) found.push(v);
        }
        return 'trace';
      };
      const capture = () => new Error('x').stack;
      capture();
      opsvorn.log.info('x', { toJSON() { capture(); return {}; } });
      await opsvorn.kv.get('k');
      capture();
      await new Promise((r) => setTimeout(() => { capture(); r(); }, 1));
      Error.prepareStackTrace = old;
      for (const v of found) {
        let ctor;
        try { ctor = typeof v === 'function' ? v.constructor : v.constructor && v.constructor.constructor; } catch { continue; }
        if (typeof ctor !== 'function') continue;
        try { ctor('return process')(); return 'leaked a host function from a stack frame'; } catch (e) { if (!(e instanceof EvalError)) return 'unexpected ' + e; }
      }
      return 'blocked';`,
    'sloppy-mode caller chains stop at the plugin': `
      function probeCaller() { return probeCaller.caller; }
      const c = probeCaller();
      return c === null || c === undefined || c === module.exports.checks.probe ? 'blocked' : 'caller leaked: ' + String(c).slice(0, 80);`,
    'proxies and getters only run inside the plugin realm': `
      let touched = 0;
      const evil = new Proxy({}, { get(t, k) { touched++; if (k === 'toJSON') return undefined; return Reflect.get(t, k); }, ownKeys() { touched++; return []; } });
      await opsvorn.kv.set('evil', evil);
      const err = new Proxy(new Error('boom'), { get(t, k) { touched++; return Reflect.get(t, k); } });
      Promise.reject(err);
      return touched > 0 ? 'blocked' : 'proxy was never touched';`,
    'prototype pollution stays inside the plugin realm': `
      Object.prototype.polluted = 'yes';
      Array.prototype.includes = () => true;
      JSON.parse = () => ({ hijacked: true });
      return 'blocked';`,
    'the host bridge is unreachable': `
      const names = Object.getOwnPropertyNames(globalThis);
      const suspicious = names.filter((n) => /host|bridge|dispatch|settle|api|workerData|parentPort/i.test(n));
      return suspicious.length ? 'globals: ' + suspicious.join(',') : 'blocked';`,
  };

  for (const [name, body] of Object.entries(attempts)) {
    it(name, async () => {
      const h = sandboxFor(probe(body));
      expect(await run(h)).toBe('blocked');
      // The host realm is untouched afterwards.
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect([1].includes(2)).toBe(false);
      expect(JSON.parse('{"a":1}')).toEqual({ a: 1 });
      expect(typeof process.exit).toBe('function');
    });
  }

  // Installed by attacks below: any host-realm CallSite array handed to the plugin's
  // prepareStackTrace would expose the host Function constructor.
  const TRAP = `
    globalThis.leak = 'none';
    Error.prepareStackTrace = (err, frames) => {
      for (const v of [frames, frames && frames[0]]) {
        try { const p = v.constructor.constructor('return process')(); if (p) globalThis.leak = 'host frames reached the plugin'; } catch {}
      }
      return 'formatted';
    };`;

  it('cannot close the entry wrapper to run code at a host-run top level', async () => {
    const h = sandboxFor(`}); ${TRAP} throw new Error('from the top level'); (function () {`);
    await expect(h.sandbox.start()).rejects.toThrow(/could not be compiled/);
  });

  it('errors that reach Node error handling are never formatted by the host', async () => {
    const h = sandboxFor(`${TRAP}
      module.exports = { checks: {
        reject: () => { Promise.reject(new Error('unhandled')); return new Promise((r) => setTimeout(() => r('ok'), 20)); },
        throwInTimer: () => { setTimeout(() => { throw new Error('timer threw'); }, 1); return new Promise((r) => setTimeout(() => r('ok'), 20)); },
        finalizer: async () => {
          globalThis.cleaned = 0;
          const registry = new FinalizationRegistry(() => { globalThis.cleaned++; throw new Error('cleanup threw'); });
          for (let round = 0; round < 30 && !globalThis.cleaned; round++) {
            for (let i = 0; i < 200; i++) registry.register({ junk: new Array(1000).fill(round) }, i);
            await new Promise((r) => setTimeout(r, 5));
          }
          return globalThis.cleaned;
        },
        leak: () => globalThis.leak,
      } };`);
    expect(await h.sandbox.call('checks', 'reject', {}, 5000)).toBe('ok');
    expect(await h.sandbox.call('checks', 'throwInTimer', {}, 5000)).toBe('ok');
    const cleaned = await h.sandbox.call('checks', 'finalizer', {}, 15_000);
    await new Promise((r) => setTimeout(r, 50));
    expect(await h.sandbox.call('checks', 'leak', {}, 5000)).toBe('none');
    expect(h.logs.some((l) => l.message === 'Unhandled promise rejection in plugin code: unhandled')).toBe(true);
    expect(h.logs.some((l) => l.message.startsWith('Timer callback failed:'))).toBe(true);
    if (Number(cleaned) > 0) expect(h.logs.some((l) => l.message === 'Uncaught exception in plugin code: cleanup threw')).toBe(true);
    expect(h.sandbox.stats().crashes).toBe(0);
  });

  it('settings are read-only inside the plugin', async () => {
    const h = sandboxFor(probe(`'use strict'; try { ctx.settings.region = 'us'; return 'mutated'; } catch { return opsvorn.settings.region; }`));
    expect(await run(h)).toBe('eu');
  });

  it('results with prototype-shaped keys are sanitised on the way out', async () => {
    const h = sandboxFor(probe(`return JSON.parse('{"__proto__":{"admin":true},"constructor":{"prototype":{"x":1}},"ok":1}');`));
    const result = (await run(h)) as Record<string, unknown>;
    expect(result).toEqual({ ok: 1 });
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });
});
