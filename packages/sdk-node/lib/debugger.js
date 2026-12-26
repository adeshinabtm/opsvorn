// @ts-check
'use strict';

// Live debugger (OPSVORN_DEBUGGER=true): log points and metric points that are created in Opsvorn while
// the application runs. The active probes of this service are polled from GET /v1/debugger/probes. A
// worker thread (debugger-worker.js) sets breakpoints for them, whose conditions call hit() below: it
// reads the variables a probe needs, writes the message or metric and lets the application go on.

const path = require('path');
const { randomBytes } = require('crypto');
const { getJson, isJson } = require('./poll');
const { ProbeError, Recorder, evaluate, variables, display } = require('./probe-values');
const ctxm = require('./context');
const log = require('./log');

/** @type {typeof import('inspector') | undefined} */
let inspector;
try {
  inspector = require('inspector');
} catch {
  // a Node.js without V8's inspector; the worker then says so
}

const HOOK = Symbol.for('opsvorn.debugger');
const POLL_MS = 5_000;
const AUTH_BACKOFF_MS = 300_000;
const ERROR_BACKOFF_MS = 30_000;
const STATUS_MS = 5_000;
const FLUSH_MS = 1_000;
const WINDOW_MS = 1_000;
/** Runs of a line looked at per second; one costs about 60 µs. Beyond, the breakpoint rests for a while. */
const MAX_RUNS = 300;
const MAX_REST_MS = 15_000;
const MAX_MESSAGES = 50;
const MAX_QUEUE = 500;
const CAPTURE_EVERY_MS = 1_000;
const CAPTURE_WAIT_MS = 1_000;
const MAX_VARIABLES = 60;
/** A limit for reading source maps of large bundles, not what it uses. */
const WORKER_HEAP_MB = 512;
const CONNECTED = 0;
const DETACHED = 1;
const DETACH_MS = 250;
const WRAPPER = new Set(['exports', 'require', 'module', '__filename', '__dirname']);
const NAME = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u;
const RESERVED = new Set(
  'await break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof let new null return static super switch throw true try typeof var void while with yield'.split(' '),
);

/**
 * @typedef {object} AgentProbe
 * @property {string} id
 * @property {number} revision
 * @property {'log' | 'metric'} kind
 * @property {string} file
 * @property {number} line
 * @property {any} [condition]
 * @property {any[]} [message]
 * @property {boolean} [capture]
 * @property {{ name: string, type: 'count' | 'gauge' | 'distribution', value?: any }} [metric]
 * @property {number} expiresAt
 *
 * @typedef {object} Active
 * @property {AgentProbe} probe
 * @property {string} key
 * @property {string[]} names variables the condition passes to hit(), in order
 * @property {{ state: string, message?: string, file?: string, line?: number, source?: any[] }} placed
 * @property {string | undefined} problem of an expression, until it works again
 * @property {number} hits
 * @property {number} dropped
 * @property {number} windowStart
 * @property {number} runs
 * @property {number} messages
 * @property {number} rest ms the breakpoint rests next time
 * @property {boolean} resting
 * @property {number} captureAt
 * @property {Snapshot | undefined} open waits for its variables and stack
 * @property {boolean} late whether `open` has waited long already
 *
 * @typedef {{ probe: string, at: number, message: string, trace?: string, span?: string, variables?: Record<string, any>, stack?: any[] }} Snapshot
 */

class LiveDebugger {
  /**
   * @param {import('./config').Config} config
   * @param {string} sdkVersion
   * @param {{ exporter: import('./exporter').Exporter, aggregator: () => import('./metrics').Aggregator | undefined, root: string }} deps
   */
  constructor(config, sdkVersion, deps) {
    this.config = config;
    this.sdkVersion = sdkVersion;
    this.deps = deps;
    this.secrets = new Set(config.debuggerRedactedNames.map((n) => n.toLowerCase().replace(/[^a-z0-9]/g, '')));
    this.instance = `${process.pid}-${randomBytes(4).toString('hex')}`;
    this.identity = {
      service: config.service,
      ...(config.env ? { env: config.env } : {}),
      ...(config.version ? { version: config.version } : {}),
      ...(config.hostname ? { host: config.hostname } : {}),
      language: 'nodejs',
      instance: this.instance,
    };
    this.url = new URL(`${config.endpoint}/v1/debugger/probes`);
    for (const [k, v] of Object.entries({ ...this.identity, sdk_version: sdkVersion })) this.url.searchParams.set(k, v);
    /** @type {Map<string, Active>} */
    this.active = new Map();
    /** @type {string | undefined} */
    this.etag = undefined;
    /** @type {string | undefined} why this process can't have probes */
    this.unavailable = undefined;
    /** @type {import('worker_threads').Worker | undefined} */
    this.worker = undefined;
    /** @type {Snapshot[]} */
    this.queue = [];
    /** @type {NodeJS.Timeout | undefined} */
    this.pollTimer = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.flushTimer = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.statusTimer = undefined;
    this.told = '';
    this.stopped = false;
    this.attended = false;
    /** Outcome of the last poll, for tests and debug logging. */
    this.last = '';
    this.sync = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    this.onExit = () => this.detach();
  }

  start() {
    /** @type {any} */ (globalThis)[HOOK] = {
      hit: (/** @type {string} */ key, /** @type {Array<() => unknown>} */ readers) => this.hit(key, readers),
      capture: (/** @type {string[]} */ keys, /** @type {unknown} */ self, /** @type {any[]} */ scopes) => this.capture(keys, self, scopes),
    };
    void this.poll();
  }

  poll() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const attended = inspector?.url() !== undefined;
    if (attended !== this.attended) {
      this.attended = attended;
      this.push();
      this.report();
    }
    return getJson(this.url, this.config, this.sdkVersion, this.etag)
      .then((r) => this.apply(r))
      .catch((err) => {
        this.last = `error: ${err && err.message}`;
        log.debug('polling the probes of the live debugger failed', err);
        return ERROR_BACKOFF_MS;
      })
      .then((next) => {
        if (this.stopped) return;
        this.expire();
        this.pollTimer = setTimeout(() => void this.poll(), next);
        this.pollTimer.unref();
      });
  }

  /** @param {import('./poll').PollResponse} r @returns {number} ms until the next poll */
  apply(r) {
    if (this.stopped) return POLL_MS;
    this.last = `status ${r.status}`;
    if (r.status === 304) return POLL_MS;
    if (r.status === 200 && isJson(r)) {
      const body = JSON.parse(r.body);
      this.etag = typeof r.headers.etag === 'string' ? r.headers.etag : undefined;
      this.set(Array.isArray(body?.probes) ? body.probes : []);
      return POLL_MS;
    }
    this.etag = undefined;
    if (r.status === 401 || r.status === 403) return AUTH_BACKOFF_MS;
    // A server without the debugger answers 404, or the web interface with a page.
    if (r.status === 404 || r.status === 200) {
      this.set([]);
      return AUTH_BACKOFF_MS;
    }
    return ERROR_BACKOFF_MS;
  }

  /** @param {AgentProbe[]} probes */
  set(probes) {
    const now = Date.now();
    const next = new Map(probes.filter((p) => p.expiresAt > now).map((p) => [`${p.id}:${p.revision}`, p]));
    for (const [key, a] of this.active) {
      if (next.has(key)) continue;
      this.settle(a);
      this.active.delete(key);
    }
    for (const [key, probe] of next) {
      if (this.active.has(key)) continue;
      const names = new Set();
      for (const ast of [probe.condition, probe.metric?.value, ...(probe.message ?? []).filter((m) => typeof m !== 'string')]) if (ast) variables(ast, names);
      this.active.set(key, {
        probe,
        key,
        names: [...names],
        placed: { state: 'waiting' },
        problem: undefined,
        hits: 0,
        dropped: 0,
        windowStart: 0,
        runs: 0,
        messages: 0,
        rest: 0,
        resting: false,
        captureAt: 0,
        open: undefined,
        late: false,
      });
    }
    this.push();
    this.report();
  }

  /** Removes probes whose time is over, also while Opsvorn can't be reached. */
  expire() {
    const now = Date.now();
    const gone = [...this.active.values()].filter((a) => a.probe.expiresAt <= now);
    if (!gone.length) return;
    for (const a of gone) {
      this.settle(a);
      this.active.delete(a.key);
    }
    this.push();
  }

  /** Hands the probes to the worker, which starts with the first one. */
  push() {
    const why = this.unavailable ?? (this.attended ? 'Probes rest while this process is open to another debugger (--inspect), whose pauses they would end' : undefined);
    if (why) {
      for (const a of this.active.values()) {
        this.settle(a);
        a.placed = { state: 'error', message: why };
      }
      this.worker?.postMessage({ type: 'set', probes: [] });
      return;
    }
    const wanted = [];
    for (const a of this.active.values()) {
      const bad = a.names.find((n) => n !== 'this' && (!NAME.test(n) || RESERVED.has(n)));
      if (bad) {
        a.placed = { state: 'error', message: `“${bad}” isn’t a variable` };
        continue;
      }
      const readers = a.names.map((n) => `()=>${n}`).join(',');
      wanted.push({ key: a.key, file: a.probe.file, line: a.probe.line, condition: `globalThis[Symbol.for("opsvorn.debugger")]?.hit(${JSON.stringify(a.key)},[${readers}])===true` });
    }
    if (!wanted.length && !this.worker) return;
    if (!this.worker) this.spawn();
    this.worker?.postMessage({ type: 'set', probes: wanted });
  }

  spawn() {
    try {
      const { Worker } = require('worker_threads');
      Atomics.store(this.sync, DETACHED, 0);
      // The SDK must not start again inside the worker (NODE_OPTIONS=--require/--import would load it).
      const worker = new Worker(path.join(__dirname, 'debugger-worker.js'), {
        execArgv: [],
        env: { ...process.env, NODE_OPTIONS: '', OPSVORN_ENABLED: 'false' },
        workerData: { root: this.deps.root, sync: this.sync },
        resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
      });
      worker.on('message', (/** @type {any} */ m) => this.onMessage(m));
      worker.on('error', (err) => this.fail(err.message));
      worker.on('exit', () => {
        if (this.worker === worker) this.fail('the debugger’s thread ended');
      });
      // After adding the 'message' listener, which refs the worker's port again.
      worker.unref();
      this.worker = worker;
      process.on('exit', this.onExit);
    } catch (err) {
      this.fail(/** @type {Error} */ (err).message);
    }
  }

  /** @param {string} why */
  fail(why) {
    log.debug(`the live debugger is off: ${why}`);
    this.unavailable = `Probes don’t work in this process: ${why}`;
    this.terminate();
    this.push();
    this.report();
  }

  /** @param {any} m */
  onMessage(m) {
    if (m?.type === 'debug') log.debug(m.message);
    else if (m?.type === 'stack') {
      for (const key of m.keys) {
        const a = this.active.get(key);
        if (!a?.open?.variables) continue;
        a.open.stack = m.frames;
        this.settle(a);
      }
    }
    else if (m?.type === 'error') this.fail(m.message);
    else if (m?.type === 'state') {
      const a = this.active.get(m.key);
      if (!a) return;
      a.placed = { state: m.state, message: m.message, file: m.file, line: m.line, source: m.source };
      this.report();
    }
  }

  /**
   * Called by the condition of a breakpoint whenever its line runs. True pauses the main thread, for
   * the worker to hand over all variables.
   * @param {string} key
   * @param {Array<() => unknown>} readers one per variable the probe uses
   */
  hit(key, readers) {
    const a = this.active.get(key);
    if (!a || a.resting) return false;
    try {
      return this.run(a, readers);
    } catch (err) {
      log.debug('a probe failed', err);
      return false;
    }
  }

  /** @param {Active} a @param {Array<() => unknown>} readers */
  run(a, readers) {
    const now = Date.now();
    if (now - a.windowStart >= WINDOW_MS) {
      if (a.runs < MAX_RUNS) a.rest = 0;
      a.windowStart = now;
      a.runs = a.messages = 0;
    }
    if (++a.runs === MAX_RUNS) this.rest(a);
    const { probe } = a;
    if (now >= probe.expiresAt) return false;
    /** @param {string} name */
    const read = (name) => {
      try {
        return readers[a.names.indexOf(name)]();
      } catch (err) {
        const early = /before initialization/.test(/** @type {Error} */ (err).message);
        throw new ProbeError(early ? `“${name}” has no value yet in this line` : `there is no variable “${name}” in this line`);
      }
    };
    /** @type {string | undefined} */
    let problem;
    /** @param {any} ast @param {(v: unknown) => string} use @returns {string} */
    const attempt = (ast, use) => {
      try {
        return use(evaluate(ast, read, this.secrets));
      } catch (err) {
        if (!(err instanceof ProbeError)) throw err;
        problem ??= err.message;
        return '‹?›';
      }
    };
    let applies = true;
    if (probe.condition) {
      applies = false;
      attempt(probe.condition, (v) => ((applies = !!v), ''));
    }
    if (applies) {
      a.hits++;
      this.count();
      if (probe.kind === 'metric') this.measure(probe, attempt);
      else if (a.messages >= MAX_MESSAGES) a.dropped++;
      else {
        a.messages++;
        const message = (probe.message ?? []).map((m) => (typeof m === 'string' ? m : attempt(m, (v) => display(v, this.secrets)))).join('');
        const span = ctxm.getSpan(ctxm.active())?.spanContext?.();
        /** @type {Snapshot} */
        const snapshot = { probe: probe.id, at: now, message, ...(span ? { trace: span.traceId, span: span.spanId } : {}) };
        if (probe.capture && !a.open && now - a.captureAt >= CAPTURE_EVERY_MS) {
          a.captureAt = now;
          a.open = snapshot;
          a.late = false;
          this.wake();
        } else this.add(snapshot, a);
      }
    }
    if (problem !== a.problem && (applies || problem)) {
      a.problem = problem;
      this.wake();
    }
    return a.open !== undefined && a.captureAt === now;
  }

  /** @param {AgentProbe} probe @param {(ast: any, use: (v: unknown) => string) => string} attempt */
  measure({ metric }, attempt) {
    const aggregator = this.deps.aggregator();
    if (!metric || !aggregator) return;
    if (!metric.value) return aggregator.count(metric.name, 1, undefined);
    attempt(metric.value, (v) => {
      const n = typeof v === 'bigint' ? Number(v) : v;
      if (n === null || n === undefined) return '';
      if (typeof n !== 'number' || !Number.isFinite(n)) throw new ProbeError('the value of the metric isn’t a number');
      if (metric.type === 'count') aggregator.count(metric.name, n, undefined);
      else if (metric.type === 'gauge') aggregator.gauge(metric.name, n, undefined);
      else aggregator.histogram(metric.name, n, undefined);
      return '';
    });
  }

  /** Gives a line that runs all the time a break, so that the probe costs the application little. @param {Active} a */
  rest(a) {
    a.resting = true;
    a.rest = Math.min(a.rest ? a.rest * 2 : WINDOW_MS, MAX_REST_MS);
    this.worker?.postMessage({ type: 'rest', key: a.key });
    const timer = setTimeout(() => {
      a.resting = false;
      if (this.active.get(a.key) === a) this.worker?.postMessage({ type: 'wake', key: a.key });
    }, a.rest);
    timer.unref();
  }

  /**
   * Called while the main thread is paused at a line with probes.
   * @param {string[]} keys
   * @param {unknown} self the function's `this`
   * @param {any[]} scopes objects with the variables, innermost first
   */
  capture(keys, self, scopes) {
    const open = keys.map((key) => this.active.get(key)?.open).filter((snapshot) => snapshot && !snapshot.variables);
    if (!open.length) return;
    const recorder = new Recorder(this.secrets);
    /** @type {Record<string, any>} */
    const found = {};
    let count = 0;
    if (self) {
      found.this = recorder.value(self);
      count++;
    }
    scopes.forEach((scope, i) => {
      for (const name of Object.getOwnPropertyNames(scope)) {
        if (count >= MAX_VARIABLES) return;
        if (name === 'this' || Object.hasOwn(found, name) || WRAPPER.has(name)) continue;
        const d = Object.getOwnPropertyDescriptor(scope, name);
        // Functions around the current one are part of the code rather than of its state.
        if (!d || !('value' in d) || (i > 0 && typeof d.value === 'function')) continue;
        found[name] = recorder.property(name, d, recorder.depth);
        count++;
      }
    });
    for (const snapshot of open) if (snapshot) snapshot.variables = found;
  }

  /** Sends a message that waited for its variables and stack. @param {Active} a */
  settle(a) {
    if (!a.open) return;
    const snapshot = a.open;
    a.open = undefined;
    this.add(snapshot, a);
  }

  /** @param {Snapshot} snapshot @param {Active} a */
  add(snapshot, a) {
    if (this.queue.length >= MAX_QUEUE) a.dropped++;
    else this.queue.push(snapshot);
    this.wake();
  }

  wake() {
    if (this.flushTimer || this.stopped) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      void this.flush();
    }, FLUSH_MS);
    this.flushTimer.unref();
  }

  /** Sends what is waiting. @returns {Promise<void>} */
  async flush() {
    const now = Date.now();
    for (const a of this.active.values()) {
      if (!a.open || now - a.captureAt < CAPTURE_WAIT_MS) continue;
      // After a long loop this comes before the worker's message with the stack.
      if (a.late) this.settle(a);
      else a.late = true;
    }
    if ([...this.active.values()].some((a) => a.open)) this.wake();
    while (this.queue.length) {
      const snapshots = this.queue.splice(0, 50);
      if (!(await this.send('snapshots', { ...this.identity, snapshots }))) break;
    }
    this.report();
  }

  /** Reports how the probes do: at once when a state changes, see count() for the rest. */
  report() {
    if (this.stopped) return;
    const probes = [...this.active.values()].map((a) => {
      const { state, message, file, line, source } = a.placed;
      const sampled = state === 'installed' && a.rest > 0;
      const wrong = state === 'installed' && a.problem !== undefined;
      return {
        id: a.probe.id,
        revision: a.probe.revision,
        state: wrong ? 'error' : sampled ? 'sampled' : state,
        message: wrong ? a.problem : message,
        file,
        line,
        source,
        hits: a.hits,
        dropped: a.dropped,
      };
    });
    const states = JSON.stringify(probes.map((p) => [p.id, p.revision, p.state, p.message, p.file, p.line]));
    if (states !== this.told) {
      this.told = states;
      if (this.statusTimer) clearTimeout(this.statusTimer);
      this.statusTimer = undefined;
      if (probes.length) void this.send('status', { ...this.identity, probes });
    }
  }

  /** Has the new counters reported in a moment. */
  count() {
    if (this.statusTimer || this.stopped) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = undefined;
      this.told = '';
      this.report();
    }, STATUS_MS);
    this.statusTimer.unref();
  }

  /** @param {'snapshots' | 'status'} what @param {object} body @returns {Promise<boolean>} */
  async send(what, body) {
    const res = await this.deps.exporter.post(new URL(`${this.config.endpoint}/v1/debugger/${what}`), Buffer.from(JSON.stringify(body)), {});
    const ok = res.status !== undefined && res.status < 300;
    if (!ok) log.debug(`live debugger: sending ${what} failed: ${res.error ? res.error.message : `HTTP ${res.status}`}`);
    return ok;
  }

  /** See Profiling.detach(): the session has to be gone before the process exits. */
  detach() {
    const worker = this.worker;
    if (!worker || Atomics.load(this.sync, CONNECTED) !== 1) return;
    try {
      worker.postMessage({ type: 'detach' });
      Atomics.wait(this.sync, DETACHED, 0, DETACH_MS);
    } catch {
      // Atomics.wait() is not allowed on this thread
    }
  }

  terminate() {
    process.removeListener('exit', this.onExit);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) worker.terminate().catch(() => {});
  }

  /** Removes all probes and sends what is left, within `timeoutMs`. @param {number} timeoutMs */
  async stop(timeoutMs) {
    if (this.stopped) return;
    for (const a of this.active.values()) this.settle(a);
    this.active.clear();
    this.stopped = true;
    for (const t of [this.pollTimer, this.flushTimer, this.statusTimer]) if (t) clearTimeout(t);
    delete (/** @type {any} */ (globalThis)[HOOK]);
    this.terminate();
    if (!this.queue.length) return;
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    await Promise.race([this.flush(), new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
  }
}

module.exports = { LiveDebugger };
