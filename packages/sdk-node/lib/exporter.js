// @ts-check
'use strict';

// OTLP/HTTP JSON exporter: bounded queues, gzip, one request in flight per signal, retries with
// exponential backoff and Retry-After, keep-alive agent and the original (unpatched) http module.
// Export requests run with tracing suppressed and are never instrumented.

const http = require('http');
const https = require('https');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');
const ctxm = require('./context');
const otlp = require('./otlp');
const { debug, info, isDebug } = require('./log');

// Captured before any integration patches the http module.
const httpRequest = http.request;
const httpsRequest = https.request;

const BATCH_SIZE = 512;
const MAX_QUEUE = 2048;
const MAX_METRIC_BATCHES = 30;
const MAX_ATTEMPTS = 5;
const MAX_BACKOFF_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** @typedef {'traces' | 'logs' | 'metrics'} Signal */
/** @typedef {{ status?: number, headers?: http.IncomingHttpHeaders, body?: string, error?: Error }} PostResult */

/** @param {number | undefined} status */
function retryable(status) {
  return status === undefined || status === 408 || status === 429 || status >= 500;
}

/** @param {string | string[] | undefined} raw @returns {number | undefined} ms */
function parseRetryAfter(raw) {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v) return undefined;
  if (/^\d+(\.\d+)?$/.test(v.trim())) return Math.min(Number(v) * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, Math.min(at - Date.now(), MAX_RETRY_AFTER_MS)) : undefined;
}

/** @param {number} attempt */
function backoff(attempt) {
  const base = Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

/** @param {(...args: any[]) => void} fn @param {number} ms */
function unrefTimeout(fn, ms) {
  const t = setTimeout(fn, ms);
  t.unref();
  return t;
}

/**
 * Resolves when `promise` settles or after `ms`, keeping the process alive meanwhile.
 * @param {Promise<unknown>} promise
 * @param {number} ms
 */
function within(promise, ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(0, ms));
    promise.then(
      () => {
        clearTimeout(t);
        resolve(undefined);
      },
      () => {
        clearTimeout(t);
        resolve(undefined);
      },
    );
  });
}

const SUPPRESSED = ctxm.suppressed(ctxm.ROOT);

/** process.execPath runs a plain Node.js only outside Electron, NW.js and single executable apps. */
function canSpawnSelf() {
  const v = /** @type {Record<string, string | undefined>} */ (process.versions);
  if (v.electron || v.nw) return false;
  try {
    const sea = require('node:sea');
    if (sea && typeof sea.isSea === 'function' && sea.isSea()) return false;
  } catch {
    // node:sea is missing before Node 20
  }
  return true;
}

class Exporter {
  /**
   * @param {import('./config').Config} config
   * @param {{ full: Record<string, unknown>, lean: Record<string, unknown> }} resource
   * @param {string} sdkVersion
   */
  constructor(config, resource, sdkVersion) {
    this.config = config;
    this.sdkVersion = sdkVersion;
    this.fullResource = otlp.keyValues(resource.full);
    this.leanResource = otlp.keyValues(resource.lean);
    /** @type {import('./span').Span[]} */
    this.spans = [];
    /** @type {import('./otlp').LogRecord[]} */
    this.logs = [];
    /** @type {any[][]} */
    this.metrics = [];
    /** @type {Record<Signal, Promise<void> | undefined>} */
    this.running = { traces: undefined, logs: undefined, metrics: undefined };
    /** JSON bodies of the requests in flight, for the synchronous flush on exit. @type {Record<Signal, string | undefined>} */
    this.inflightBody = { traces: undefined, logs: undefined, metrics: undefined };
    this.stats = { spansExported: 0, spansDropped: 0, logsExported: 0, logsDropped: 0, metricsExported: 0, metricsDropped: 0, exportErrors: 0 };
    this.flushing = 0;
    /** Flushes on the way out: an unreachable Opsvorn is not retried. */
    this.exiting = 0;
    /** Latest end of the running flushes; requests started meanwhile time out by then. @type {number | undefined} */
    this.deadline = undefined;
    this.closed = false;
    /** False after a request failed without an HTTP response (Opsvorn unreachable); true after any response. */
    this.reachable = true;
    /** Whether the one-time "ingest key rejected" notice was printed. */
    this.authNoticed = false;
    this.scheduled = false;
    /** @type {Record<Signal, URL>} */
    this.urls = { traces: new URL(config.endpoints.traces), logs: new URL(config.endpoints.logs), metrics: new URL(config.endpoints.metrics) };
    this.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    this.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 4 });
    this.timer = setInterval(() => this.tick(), config.flushInterval);
    this.timer.unref();
    /** @type {Set<() => void>} */
    this.sleepers = new Set();
  }

  /** @param {import('./span').Span[]} spans */
  addSpans(spans) {
    if (this.closed) return;
    for (const s of spans) {
      if (this.spans.length >= MAX_QUEUE) {
        this.stats.spansDropped++;
        continue;
      }
      this.spans.push(s);
    }
    if (this.spans.length >= BATCH_SIZE) this.schedule();
  }

  /** @param {import('./otlp').LogRecord} record */
  addLog(record) {
    if (this.closed) return;
    if (this.logs.length >= MAX_QUEUE) {
      this.stats.logsDropped++;
      return;
    }
    this.logs.push(record);
    if (this.logs.length >= BATCH_SIZE) this.schedule();
  }

  /** @param {any[]} metrics OTLP metric objects */
  addMetrics(metrics) {
    if (this.closed || !metrics.length) return;
    if (this.metrics.length >= MAX_METRIC_BATCHES) {
      this.stats.metricsDropped += metrics.length;
      return;
    }
    this.metrics.push(metrics);
    this.schedule();
  }

  schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.tick();
    }).unref();
  }

  pending() {
    return this.spans.length + this.logs.length + this.metrics.length > 0 || Object.values(this.running).some(Boolean);
  }

  /** Starts a request for every signal that has data and nothing in flight. */
  tick() {
    if (!this.running.traces && this.spans.length) {
      const batch = this.spans.splice(0, BATCH_SIZE);
      this.start('traces', () => otlp.tracesBody(batch, this.fullResource), batch.length);
    }
    if (!this.running.logs && this.logs.length) {
      const batch = this.logs.splice(0, BATCH_SIZE);
      this.start('logs', () => otlp.logsBody(batch, this.leanResource), batch.length);
    }
    if (!this.running.metrics && this.metrics.length) {
      const batch = this.metrics.splice(0, this.metrics.length).flat();
      this.start('metrics', () => otlp.metricsBody(batch, this.leanResource, { name: '@opsvorn/sdk-node', version: this.sdkVersion }), batch.length);
    }
  }

  /**
   * @param {Signal} signal
   * @param {() => any} build
   * @param {number} count
   */
  start(signal, build, count) {
    const p = this.send(signal, build, count)
      .catch((err) => debug(`export ${signal} failed`, err))
      .finally(() => {
        this.running[signal] = undefined;
        this.inflightBody[signal] = undefined;
        const queued = signal === 'traces' ? this.spans.length : signal === 'logs' ? this.logs.length : this.metrics.length;
        if (queued >= (signal === 'metrics' ? 1 : BATCH_SIZE) || (this.flushing && queued)) this.schedule();
      });
    this.running[signal] = p;
  }

  /**
   * @param {Signal} signal
   * @param {() => any} build
   * @param {number} count
   */
  async send(signal, build, count) {
    let json;
    try {
      json = JSON.stringify(build());
    } catch (err) {
      debug(`could not encode ${signal}`, err);
      this.count(signal, count, false);
      return;
    }
    this.inflightBody[signal] = json;
    // Level 3 is about twice as fast as the default (6) on OTLP JSON, for about 10 % larger bodies.
    const body = await new Promise((resolve, reject) => zlib.gzip(json, { level: 3 }, (err, out) => (err ? reject(err) : resolve(out))));
    for (let attempt = 0; ; attempt++) {
      const res = await this.post(this.urls[signal], /** @type {Buffer} */ (body), { 'content-encoding': 'gzip' });
      this.reachable = res.status !== undefined;
      if (res.status !== undefined && res.status >= 200 && res.status < 300) {
        this.count(signal, count, true);
        if (isDebug()) debug(`exported ${count} ${signal} (${res.status}${res.body && res.body !== '{}' ? ` ${res.body.slice(0, 300)}` : ''})`);
        return;
      }
      const why = res.error ? res.error.message : `HTTP ${res.status}${res.body ? ` ${res.body.slice(0, 200)}` : ''}`;
      if (!retryable(res.status) || attempt + 1 >= MAX_ATTEMPTS || this.closed || (this.exiting && res.status === undefined)) {
        debug(`dropping ${count} ${signal}: ${why}`);
        if ((res.status === 401 || res.status === 403) && !this.authNoticed && !isDebug()) {
          this.authNoticed = true;
          info(`Opsvorn rejected the ingest key (HTTP ${res.status}); telemetry is dropped until OPSVORN_INGEST_KEY is a valid key`);
        }
        this.stats.exportErrors++;
        this.count(signal, count, false);
        return;
      }
      this.stats.exportErrors++;
      let wait = parseRetryAfter(res.headers && res.headers['retry-after']) ?? backoff(attempt);
      if (this.flushing) wait = Math.min(wait, 250);
      debug(`export ${signal} failed (${why}), retrying in ${wait} ms`);
      await this.sleep(wait);
    }
  }

  /** @param {Signal} signal @param {number} n @param {boolean} ok */
  count(signal, n, ok) {
    const s = this.stats;
    if (signal === 'traces') ok ? (s.spansExported += n) : (s.spansDropped += n);
    else if (signal === 'logs') ok ? (s.logsExported += n) : (s.logsDropped += n);
    else ok ? (s.metricsExported += n) : (s.metricsDropped += n);
  }

  /** @param {number} ms */
  sleep(ms) {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(t);
        this.sleepers.delete(wake);
        resolve(undefined);
      };
      const t = unrefTimeout(wake, ms);
      this.sleepers.add(wake);
    });
  }

  headers() {
    /** @type {Record<string, string>} */
    const h = { ...this.config.headers, 'content-type': 'application/json', 'user-agent': `opsvorn-sdk-node/${this.sdkVersion}` };
    if (this.config.ingestKey) h.authorization = `Bearer ${this.config.ingestKey}`;
    return h;
  }

  /**
   * @param {URL} url
   * @param {Buffer} body
   * @param {Record<string, string>} extra
   * @returns {Promise<PostResult>}
   */
  post(url, body, extra) {
    return new Promise((resolve) => {
      ctxm.run(SUPPRESSED, () => {
        let done = false;
        /** @param {PostResult} r */
        const finish = (r) => {
          if (!done) {
            done = true;
            resolve(r);
          }
        };
        try {
          const secure = url.protocol === 'https:';
          const req = (secure ? httpsRequest : httpRequest)({
            protocol: url.protocol,
            hostname: url.hostname.replace(/^\[|\]$/g, ''),
            port: url.port || (secure ? 443 : 80),
            path: url.pathname + url.search,
            method: 'POST',
            agent: secure ? this.httpsAgent : this.httpAgent,
            headers: { ...this.headers(), ...extra, 'content-length': String(body.length) },
          });
          const timeout = this.requestTimeout();
          req.setTimeout(timeout, () => req.destroy(new Error(`export timed out after ${timeout} ms`)));
          req.on('socket', (socket) => {
            if (!this.flushing) socket.unref();
          });
          req.on('response', (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              if (text.length < 4096) text += chunk;
            });
            res.on('end', () => finish({ status: res.statusCode, headers: res.headers, body: text }));
            res.on('error', (error) => finish({ error }));
          });
          req.on('error', (error) => finish({ error }));
          req.end(body);
        } catch (err) {
          finish({ error: /** @type {Error} */ (err) });
        }
      });
    });
  }

  /** `exportTimeout`, or less when a flush has to be done sooner. */
  requestTimeout() {
    const t = this.config.exportTimeout;
    return this.deadline === undefined ? t : Math.max(1, Math.min(t, this.deadline - Date.now()));
  }

  /**
   * Sends everything queued, waiting at most `timeout` ms. Keeps the process alive meanwhile.
   * @param {number} [timeout]
   * @param {{ exiting?: boolean }} [options] `exiting`: the process is about to exit, so an
   *   unreachable Opsvorn is not retried
   */
  async flush(timeout = 5000, options = {}) {
    const until = Date.now() + timeout;
    this.flushing++;
    if (options.exiting) this.exiting++;
    this.deadline = Math.max(this.deadline ?? 0, until);
    try {
      for (const wake of [...this.sleepers]) wake();
      for (;;) {
        this.tick();
        const active = Object.values(this.running).filter(Boolean);
        if (!active.length) return !this.pending();
        const left = until - Date.now();
        if (left <= 0) return false;
        await within(Promise.all(active), left);
      }
    } finally {
      this.flushing--;
      if (options.exiting) this.exiting--;
      if (!this.flushing) this.deadline = undefined;
    }
  }

  /**
   * Last-resort delivery when the process is about to die: posts everything queued or in flight
   * from a short-lived child process and blocks until it is done (at most ~3 s).
   */
  flushSync() {
    /** @type {Array<{ url: string, headers: Record<string, string>, body: string }>} */
    const requests = [];
    const headers = this.headers();
    /** @param {Signal} signal @param {string} body */
    const add = (signal, body) => requests.push({ url: this.urls[signal].toString(), headers, body });
    try {
      for (const signal of /** @type {Signal[]} */ (['traces', 'logs', 'metrics'])) {
        const inflight = this.inflightBody[signal];
        if (inflight) add(signal, inflight);
        this.inflightBody[signal] = undefined;
      }
      if (this.spans.length) add('traces', JSON.stringify(otlp.tracesBody(this.spans.splice(0), this.fullResource)));
      if (this.logs.length) add('logs', JSON.stringify(otlp.logsBody(this.logs.splice(0), this.leanResource)));
      if (this.metrics.length) add('metrics', JSON.stringify(otlp.metricsBody(this.metrics.splice(0).flat(), this.leanResource, { name: '@opsvorn/sdk-node', version: this.sdkVersion })));
      if (!requests.length) return;
      if (!this.reachable) {
        debug(`Opsvorn was unreachable on the last attempt; not delaying exit to send ${requests.length} request(s)`);
        return;
      }
      if (!canSpawnSelf()) {
        debug(`cannot flush synchronously from this runtime, ${requests.length} request(s) lost`);
        return;
      }
      const started = Date.now();
      const env = { ...process.env, NODE_OPTIONS: '', OPSVORN_ENABLED: 'false' };
      const r = spawnSync(process.execPath, [path.join(__dirname, 'sync-send.js')], {
        input: JSON.stringify({ timeout: 2500, requests }),
        timeout: 3000,
        stdio: ['pipe', 'ignore', 'ignore'],
        env,
        windowsHide: true,
      });
      debug(`synchronous flush of ${requests.length} request(s) took ${Date.now() - started} ms (exit ${r.status})`);
    } catch (err) {
      debug('synchronous flush failed', err);
    }
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const wake of [...this.sleepers]) wake();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
  }
}

module.exports = { Exporter, parseRetryAfter, backoff, retryable, within, BATCH_SIZE, MAX_QUEUE, httpRequest, httpsRequest };
