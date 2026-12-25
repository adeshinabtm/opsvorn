'use strict';
// Opsvorn forwarder for Azure Event Hubs: an Azure Function (Node.js, "function.json" programming
// model, no npm dependencies) that reads the records Azure diagnostic settings stream to an Event
// Hub and posts them to Opsvorn's POST /azure/logs, gzipped, in requests of at most 4 MB, retrying
// with backoff when Opsvorn is unreachable or busy.
//
// App settings: OPSVORN_ENDPOINT (Opsvorn's base URL, e.g. https://opsvorn.example.com) and
// OPSVORN_INGEST_KEY (an ingest key). The trigger (function.json) reads EVENT_HUB_NAME and the
// EventHubConnection connection.

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { promisify } = require('node:util');

const gzip = promisify(zlib.gzip);

const DEFAULTS = {
  /** Uncompressed bytes per request (Opsvorn accepts 64 MB decompressed and 20,000 records). */
  maxRequestBytes: 4 * 1024 * 1024,
  /** Attempts per request before the invocation fails (the trigger's retry policy takes over). */
  maxAttempts: 5,
  baseDelayMs: 1000,
  maxDelayMs: 30_000,
  timeoutMs: 30_000,
  /** Time an invocation may spend retrying, well below host.json's 10-minute function timeout. */
  budgetMs: 4 * 60_000,
};
const MAX_RETRY_AFTER_MS = 60_000;
/** How long a delivered request is remembered, so a retried invocation doesn't send it again. */
const DELIVERED_TTL_MS = 60 * 60_000;
const MAX_DELIVERED = 5000;
const USER_AGENT = `opsvorn-azure-forwarder/1.0 node/${process.versions.node}`;

/** The POST /azure/logs URL for an OPSVORN_ENDPOINT (a base URL, or the full intake URL). */
function logsUrl(endpoint) {
  let url;
  try {
    url = new URL(String(endpoint).trim());
  } catch {
    throw new Error(`OPSVORN_ENDPOINT is not a URL: "${endpoint}". Use Opsvorn's base URL, e.g. https://opsvorn.example.com`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`OPSVORN_ENDPOINT must be an http(s) URL, not ${url.protocol}`);
  if (!/\/azure\/logs\/?$/.test(url.pathname)) url.pathname = `${url.pathname.replace(/\/+$/, '')}/azure/logs`;
  return url.toString();
}

/**
 * One Event Hub event as text: a `{"records": [...]}` envelope from diagnostic settings, or any
 * JSON Opsvorn accepts. The host passes strings (dataType "string"), but Buffers and parsed JSON
 * are handled too. Empty events give "".
 */
function eventText(event) {
  if (event === null || event === undefined) return '';
  if (typeof event === 'string') return event.trim();
  if (event instanceof Uint8Array) return Buffer.from(event.buffer, event.byteOffset, event.byteLength).toString('utf8').trim();
  if (event instanceof ArrayBuffer) return Buffer.from(event).toString('utf8').trim();
  if (typeof event === 'object') return JSON.stringify(event);
  return '';
}

/** Groups lines into requests of at most `maxBytes` (a longer line goes alone). */
function packLines(lines, maxBytes) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const line of lines) {
    const bytes = Buffer.byteLength(line) + 1;
    if (current.length && size + bytes > maxBytes) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(line);
    size += bytes;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function retryAfterMs(value, now) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** Opsvorn's `{"error": "..."}`, or the start of any other answer. */
function answerDetail(text) {
  try {
    const json = JSON.parse(text);
    if (json && typeof json.error === 'string') return json.error;
  } catch {
    // not JSON
  }
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function settingHint(status) {
  if (status === 401 || status === 403) return 'check OPSVORN_INGEST_KEY: it must be an active Opsvorn ingest key';
  if (status === 404 || status === 405) return "check OPSVORN_ENDPOINT: it should be Opsvorn's base URL";
  return 'check the OPSVORN_ENDPOINT and OPSVORN_INGEST_KEY app settings';
}

/** `context.log` of the v3 model (with .warn/.error), the v4 context, or the console. */
function logger(context) {
  const log = context && typeof context.log === 'function' ? context.log : console.log;
  const level = (name) => {
    if (typeof log[name] === 'function') return (msg) => log[name](msg);
    if (context && typeof context[name] === 'function') return (msg) => context[name](msg);
    return (msg) => log(msg);
  };
  return { info: (msg) => log(msg), warn: level('warn'), error: level('error') };
}

/**
 * Creates the forwarding function. Options override the defaults above and, for tests, `fetch`,
 * `sleep`, `now`, `random` and `env`.
 */
function createForwarder(options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const fetchImpl = opts.fetch || globalThis.fetch;
  const sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = opts.now || Date.now;
  const random = opts.random || Math.random;
  // Requests Opsvorn accepted, by content hash. The trigger retries a failed invocation with the
  // same events, so the requests that got through before the failure are skipped then.
  const delivered = new Map();

  const remembered = (hash) => {
    const t = now();
    for (const [h, expires] of delivered) {
      if (expires > t && delivered.size <= MAX_DELIVERED) break;
      delivered.delete(h);
    }
    return delivered.has(hash);
  };

  const backoff = (attempt) => {
    const delay = Math.min(opts.maxDelayMs, opts.baseDelayMs * 2 ** (attempt - 1));
    return Math.round(delay * (0.5 + random() / 2));
  };

  /** Posts one request: 'ok', 'too-large' or 'rejected', or throws when retrying can't help. */
  async function post(url, key, body, deadline, log) {
    const payload = await gzip(Buffer.from(body, 'utf8'));
    for (let attempt = 1; ; attempt++) {
      let status = 0;
      let detail = '';
      let wait = null;
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key}`,
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'user-agent': USER_AGENT,
          },
          body: payload,
          signal: AbortSignal.timeout(Math.max(1000, Math.min(opts.timeoutMs, deadline - now()))),
        });
        status = res.status;
        const text = await res.text().catch(() => '');
        if (status >= 200 && status < 300) return { kind: 'ok', text };
        detail = answerDetail(text);
        wait = retryAfterMs(res.headers && res.headers.get ? res.headers.get('retry-after') : null, now());
      } catch (err) {
        const name = err && err.name;
        detail =
          name === 'TimeoutError' || name === 'AbortError'
            ? 'no answer in time'
            : String((err && err.cause && err.cause.message) || (err && err.message) || err);
      }
      const what = status ? `Opsvorn answered ${status}${detail ? ` (${detail})` : ''}` : `Opsvorn is unreachable (${detail})`;
      if (status === 413) return { kind: 'too-large', what };
      if (status === 400 || status === 415 || status === 422) return { kind: 'rejected', what };
      const retryable = status === 0 || status === 408 || status === 429 || status >= 500;
      if (!retryable) throw new Error(`${what}: ${settingHint(status)}`);
      const delay = wait === null ? backoff(attempt) : Math.min(wait, MAX_RETRY_AFTER_MS);
      if (attempt >= opts.maxAttempts || now() + delay >= deadline) {
        throw new Error(`${what}; gave up after ${attempt} attempt${attempt === 1 ? '' : 's'} (the trigger retries the batch later)`);
      }
      log.warn(`Opsvorn forwarder: ${what}; retrying in ${(delay / 1000).toFixed(1)} s`);
      await sleep(delay);
    }
  }

  return async function forward(context, events) {
    const log = logger(context);
    const env = opts.env || process.env;
    const endpoint = String(env.OPSVORN_ENDPOINT || '').trim();
    const key = String(env.OPSVORN_INGEST_KEY || '').trim();
    if (!endpoint) throw new Error("OPSVORN_ENDPOINT is not set: add the app setting with Opsvorn's base URL (e.g. https://opsvorn.example.com)");
    if (!key) throw new Error('OPSVORN_INGEST_KEY is not set: add the app setting with an Opsvorn ingest key');
    const url = logsUrl(endpoint);

    const lines = [];
    let empty = 0;
    for (const event of Array.isArray(events) ? events : [events]) {
      const text = eventText(event);
      if (text) lines.push(text);
      else empty++;
    }
    const totals = { events: lines.length, empty, requests: 0, accepted: 0, rejected: 0, dropped: 0, skipped: 0 };
    const deadline = now() + opts.budgetMs;
    const queue = packLines(lines, opts.maxRequestBytes);
    while (queue.length) {
      const chunk = queue.shift();
      const body = chunk.join('\n');
      const hash = crypto.createHash('sha256').update(body).digest('base64');
      if (remembered(hash)) {
        totals.skipped += chunk.length;
        continue;
      }
      const result = await post(url, key, body, deadline, log);
      if (result.kind === 'too-large') {
        if (chunk.length > 1) {
          const half = Math.ceil(chunk.length / 2);
          queue.unshift(chunk.slice(0, half), chunk.slice(half));
        } else {
          totals.dropped++;
          log.error(`Opsvorn forwarder: dropped an event of ${Buffer.byteLength(body)} bytes: ${result.what}`);
        }
        continue;
      }
      if (result.kind === 'rejected') {
        totals.dropped += chunk.length;
        log.error(`Opsvorn forwarder: dropped ${chunk.length} event${chunk.length === 1 ? '' : 's'}: ${result.what}`);
        continue;
      }
      delivered.set(hash, now() + DELIVERED_TTL_MS);
      totals.requests++;
      let answer = null;
      try {
        answer = JSON.parse(result.text);
      } catch {
        // an empty or non-JSON 2xx answer
      }
      if (answer && typeof answer === 'object') {
        totals.accepted += Number(answer.accepted) || 0;
        totals.rejected += Number(answer.rejected) || 0;
        if (answer.rejected > 0) {
          const why = Array.isArray(answer.errors) && answer.errors.length ? `: ${answer.errors.slice(0, 3).join('; ')}` : '';
          log.warn(`Opsvorn forwarder: Opsvorn rejected ${answer.rejected} record${answer.rejected === 1 ? '' : 's'}${why}`);
        }
      }
    }
    log.info(
      `Opsvorn forwarder: ${totals.events} event${totals.events === 1 ? '' : 's'} in ${totals.requests} request${totals.requests === 1 ? '' : 's'}, ` +
        `${totals.accepted} records accepted, ${totals.rejected} rejected` +
        (totals.dropped ? `, ${totals.dropped} events dropped` : '') +
        (totals.skipped ? `, ${totals.skipped} events already delivered` : ''),
    );
    return totals;
  };
}

const forward = createForwarder();

/** The Event Hub trigger (function.json `entryPoint`). */
async function run(context, events) {
  await forward(context, events);
}

module.exports = { run, createForwarder, eventText, packLines, logsUrl };
