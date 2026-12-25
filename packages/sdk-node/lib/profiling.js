// @ts-check
'use strict';

// Continuous CPU profiling (OPSVORN_PROFILING=true) of the main thread at 100 Hz.
//
// A worker thread connects an inspector session to the main thread and enables V8's CPU profiler.
// This module splits time into windows (60 s by default) with console profiles. It starts the next
// window's profile before ending the current one, so V8 keeps one profiler and its code map for the
// life of the process, and a rotation costs well under a millisecond. Stopping and restarting the
// profiler instead walks the heap to log every compiled function, which paused the event loop for
// 10-70 ms per window in measurements. Ended profiles go to the worker, which folds and gzips them.
// This module then uploads them to Opsvorn's Pyroscope-compatible endpoint, with the ingest key as
// the HTTP Basic password:
//   POST /ingest?name=<service>.cpu{service=..,env=..,version=..,host=..}&from=&until=&format=folded
//        &sampleRate=100&spyName=opsvorn-node&units=samples&aggregationType=sum

const path = require('path');
const log = require('./log');
const { retryable, backoff, within } = require('./exporter');

const SAMPLING_INTERVAL_US = 10_000;
const SAMPLE_RATE_HZ = 1_000_000 / SAMPLING_INTERVAL_US;
const TITLE_PREFIX = 'opsvorn-sdk-node:';
const MAX_ATTEMPTS = 3;
const WORKER_HEAP_MB = 128;
/** Windows whose profile may still come from the worker; older ones are forgotten. */
const MAX_OPEN_WINDOWS = 8;
const WORKER_STOP_MS = 1000;
/** Longest the main thread waits at exit for the worker to disconnect its session (normally 1-2 ms). */
const DETACH_MS = 250;
/** Indexes into the Int32Array shared with the worker. */
const CONNECTED = 0;
const DETACHED = 1;

/** Characters that would break the `name{k=v,...}` syntax of a Pyroscope series name. @param {string} s */
function label(s) {
  return s.replace(/[{}=,\s]/g, '_');
}

/** @typedef {{ from: number, until?: number }} Window */

class Profiling {
  /**
   * @param {import('./config').Config} config
   * @param {import('./exporter').Exporter} exporter
   * @param {string | undefined} sourceRoot application frames are shown relative to it
   */
  constructor(config, exporter, sourceRoot) {
    this.config = config;
    this.exporter = exporter;
    this.sourceRoot = sourceRoot;
    /** @type {import('worker_threads').Worker | undefined} */
    this.worker = undefined;
    /** @type {{ profile(title?: string): void, profileEnd(title?: string): void } | undefined} */
    this.console = undefined;
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined;
    this.seq = 0;
    /** @type {string | undefined} the window being recorded */
    this.current = undefined;
    /** @type {Map<string, Window>} */
    this.windows = new Map();
    /** @type {Map<string, () => void>} */
    this.waiters = new Map();
    /** @type {Set<Promise<void>>} */
    this.uploads = new Set();
    /** @type {Promise<void> | undefined} */
    this.stopping = undefined;
    this.sync = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
    this.onExit = () => this.detach();
    /** @type {Record<string, string>} */
    this.auth = config.ingestKey ? { authorization: `Basic ${Buffer.from(`opsvorn:${config.ingestKey}`).toString('base64')}` } : {};
    const tags = [`service=${label(config.service)}`];
    if (config.env) tags.push(`env=${label(config.env)}`);
    if (config.version) tags.push(`version=${label(config.version)}`);
    if (config.hostname) tags.push(`host=${label(config.hostname)}`);
    this.name = `${label(config.service)}.cpu{${tags.join(',')}}`;
  }

  /** Starts the worker; the first window begins when it is ready. False when this runtime cannot profile. */
  start() {
    try {
      const inspector = require('inspector');
      const { Worker } = require('worker_threads');
      if (typeof inspector.console?.profile !== 'function') throw new Error('inspector.console.profile() is missing');
      this.console = inspector.console;
      // The SDK must not start again inside the worker (NODE_OPTIONS=--require/--import would load it).
      const worker = new Worker(path.join(__dirname, 'profiler-worker.js'), {
        execArgv: [],
        env: { ...process.env, NODE_OPTIONS: '', OPSVORN_ENABLED: 'false' },
        workerData: { samplingIntervalUs: SAMPLING_INTERVAL_US, titlePrefix: TITLE_PREFIX, sourceRoot: this.sourceRoot, sync: this.sync },
        resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
      });
      worker.on('message', (/** @type {any} */ m) => this.onMessage(m));
      worker.on('error', (err) => {
        log.debug('the profiler worker failed; profiling is off', err);
        this.terminate();
      });
      worker.on('exit', () => {
        if (this.worker === worker) this.terminate();
      });
      // After adding the 'message' listener, which refs the worker's port again.
      worker.unref();
      this.worker = worker;
      process.on('exit', this.onExit);
      return true;
    } catch (err) {
      log.debug('profiling is not available in this runtime', err);
      return false;
    }
  }

  /** @param {any} m */
  onMessage(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'ready') this.begin();
    else if (m.type === 'profile' || m.type === 'empty') this.finished(m);
    else if (m.type === 'error') {
      log.debug(`profiling is off: ${m.message}`);
      this.terminate();
    }
  }

  begin() {
    if (!this.worker || this.stopping || this.current) return;
    this.open(Date.now());
    this.timer = setInterval(() => this.rotate(), this.config.profilingInterval);
    this.timer.unref();
    log.debug(`profiling the main thread at ${SAMPLE_RATE_HZ} Hz, uploading every ${this.config.profilingInterval / 1000} s`);
  }

  /** Starts recording a window. @param {number} now */
  open(now) {
    const title = `${TITLE_PREFIX}${++this.seq}`;
    this.windows.set(title, { from: now });
    if (this.windows.size > MAX_OPEN_WINDOWS) this.windows.delete(/** @type {string} */ (this.windows.keys().next().value));
    this.console?.profile(title);
    this.current = title;
  }

  /** Ends a window; the worker sends its profile back. @param {string} title @param {number} now */
  close(title, now) {
    const w = this.windows.get(title);
    if (w) w.until = now;
    this.console?.profileEnd(title);
  }

  rotate() {
    const prev = this.current;
    if (!prev) return;
    const now = Date.now();
    this.open(now);
    this.close(prev, now);
  }

  /** @param {{ type: string, title: string, samples?: number, body?: Uint8Array, error?: string }} m */
  finished(m) {
    const w = this.windows.get(m.title);
    this.windows.delete(m.title);
    if (m.error) log.debug(`could not convert a CPU profile: ${m.error}`);
    // A window without samples (the process was idle throughout) has nothing to show.
    if (m.type === 'profile' && m.body && m.samples && w) this.upload(w.from, w.until ?? Date.now(), m.samples, m.body);
    const wake = this.waiters.get(m.title);
    this.waiters.delete(m.title);
    wake?.();
    // Something else ended the window being recorded (console.profileEnd() without a title).
    if (m.title === this.current) {
      this.current = undefined;
      if (this.worker && !this.stopping) this.open(Date.now());
    }
  }

  /** @param {number} from @param {number} until @param {number} samples @param {Uint8Array} bytes */
  upload(from, until, samples, bytes) {
    const p = this.send(from, until, samples, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
      .catch((err) => log.debug('profile upload failed', err))
      .finally(() => this.uploads.delete(p));
    this.uploads.add(p);
  }

  /** @param {number} from ms @param {number} until ms */
  url(from, until) {
    const start = Math.floor(from / 1000);
    const q = new URLSearchParams({
      name: this.name,
      from: String(start),
      until: String(Math.max(Math.ceil(until / 1000), start + 1)),
      format: 'folded',
      sampleRate: String(SAMPLE_RATE_HZ),
      spyName: 'opsvorn-node',
      units: 'samples',
      aggregationType: 'sum',
    });
    return new URL(`${this.config.endpoint}/ingest?${q}`);
  }

  /** @param {number} from @param {number} until @param {number} samples @param {Buffer} body */
  async send(from, until, samples, body) {
    const url = this.url(from, until);
    for (let attempt = 0; ; attempt++) {
      const res = await this.exporter.post(url, body, { ...this.auth, 'content-type': 'text/plain', 'content-encoding': 'gzip' });
      if (res.status !== undefined && res.status >= 200 && res.status < 300) {
        log.debug(`uploaded a CPU profile (${samples} samples, ${body.length} bytes)`);
        return;
      }
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        log.info(`this Opsvorn server does not accept profiles (HTTP ${res.status} from ${url.pathname}); profiling is off`);
        this.terminate();
        return;
      }
      const why = res.error ? res.error.message : `HTTP ${res.status}${res.body ? ` ${res.body.slice(0, 200)}` : ''}`;
      if (!retryable(res.status) || attempt + 1 >= MAX_ATTEMPTS || this.exporter.closed || this.stopping) {
        log.debug(`dropping a CPU profile: ${why}`);
        return;
      }
      await this.exporter.sleep(backoff(attempt));
    }
  }

  /**
   * On process.exit() and fatal exceptions. While a session from another thread is connected, Node
   * prints "Waiting for the debugger to disconnect..." as the process exits, so the worker
   * disconnects it first and the main thread waits for that.
   */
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

  /** Stops recording and the worker at once; windows not uploaded yet are discarded. */
  terminate() {
    process.removeListener('exit', this.onExit);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const current = this.current;
    this.current = undefined;
    this.windows.clear();
    // Ending it explicitly guarantees V8 stops sampling even if the session outlived the worker.
    if (current) this.console?.profileEnd(current);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) worker.terminate().catch(() => {});
    for (const wake of this.waiters.values()) wake();
    this.waiters.clear();
  }

  /**
   * Ends the window being recorded, uploads it and stops the worker, all within `timeoutMs`
   * (keeping the process alive until then). Used by shutdown() and before a natural exit.
   * @param {number} timeoutMs
   */
  stop(timeoutMs) {
    if (this.stopping) return this.stopping;
    const deadline = Date.now() + timeoutMs;
    const left = () => Math.max(0, deadline - Date.now());
    this.stopping = (async () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      const last = this.current;
      this.current = undefined;
      const worker = this.worker;
      if (last && worker && this.windows.has(last)) {
        const done = within(new Promise((resolve) => this.waiters.set(last, () => resolve(undefined))), left());
        this.close(last, Date.now());
        await done;
      }
      if (worker && this.worker === worker) {
        const stopped = new Promise((resolve) => {
          worker.on('message', (/** @type {any} */ m) => m && m.type === 'stopped' && resolve(undefined));
          worker.once('exit', () => resolve(undefined));
          worker.postMessage({ type: 'stop' });
        });
        await within(stopped, Math.min(left(), WORKER_STOP_MS));
      }
      this.terminate();
      if (this.uploads.size) await within(Promise.allSettled([...this.uploads]), left());
    })();
    return this.stopping;
  }
}

module.exports = { Profiling, SAMPLE_RATE_HZ, TITLE_PREFIX };
