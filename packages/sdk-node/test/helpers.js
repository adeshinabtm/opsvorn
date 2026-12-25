'use strict';

// Test helpers: a fake Opsvorn (OTLP/HTTP JSON receiver) and a runner for fixture apps.

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures');
const REGISTER_CJS = path.join(ROOT, 'register.cjs');
const REGISTER_MJS = path.join(ROOT, 'register.mjs');

/** OTLP AnyValue -> plain JS value. */
function value(v) {
  if (!v || typeof v !== 'object') return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('boolValue' in v) return v.boolValue;
  if ('bytesValue' in v) return v.bytesValue;
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(value);
  if ('kvlistValue' in v) return attrs(v.kvlistValue.values);
  return undefined;
}

/** OTLP KeyValue[] -> object. */
function attrs(kvs) {
  return Object.fromEntries((kvs ?? []).map((kv) => [kv.key, value(kv.value)]));
}

/**
 * Starts a fake Opsvorn. `respond(request)` may return `{ status, headers, body }`; by default OTLP
 * paths answer 200 `{}` and `/sampling` answers 404.
 * @param {{ respond?: (r: any) => any }} [options]
 */
async function startReceiver(options = {}) {
  /** @type {any[]} */
  const requests = [];
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      let body = raw;
      let gzipError;
      if (req.headers['content-encoding'] === 'gzip') {
        try {
          body = zlib.gunzipSync(raw);
        } catch (err) {
          gzipError = err;
        }
      }
      let json;
      try {
        json = body.length ? JSON.parse(body.toString('utf8')) : undefined;
      } catch {
        json = undefined;
      }
      const url = new URL(req.url ?? '/', 'http://receiver');
      const entry = { method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, raw, json, gzipError, at: Date.now() };
      requests.push(entry);
      let r = options.respond?.(entry);
      if (!r) r = url.pathname === '/sampling' ? { status: 404, body: '{"error":"not found"}' } : { status: 200, body: '{}' };
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...(r.headers ?? {}) });
      res.end(r.body ?? '{}');
      for (const fn of [...listeners]) fn();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  const url = `http://127.0.0.1:${address.port}`;

  const of = (p) => requests.filter((r) => r.path === p && r.json);

  const receiver = {
    url,
    port: address.port,
    requests,
    /** Every exported span with decoded attributes, resource and scope. */
    spans() {
      const out = [];
      for (const r of of('/v1/traces')) {
        for (const rs of r.json.resourceSpans ?? []) {
          const resource = attrs(rs.resource?.attributes);
          for (const ss of rs.scopeSpans ?? []) {
            for (const s of ss.spans ?? []) {
              out.push({
                ...s,
                attrs: attrs(s.attributes),
                resource,
                scope: ss.scope?.name,
                events: (s.events ?? []).map((e) => ({ ...e, attrs: attrs(e.attributes) })),
              });
            }
          }
        }
      }
      return out;
    },
    /** Every exported log record. */
    logs() {
      const out = [];
      for (const r of of('/v1/logs')) {
        for (const rl of r.json.resourceLogs ?? []) {
          const resource = attrs(rl.resource?.attributes);
          for (const sl of rl.scopeLogs ?? []) {
            for (const l of sl.logRecords ?? []) out.push({ ...l, attrs: attrs(l.attributes), body: value(l.body), resource, scope: sl.scope?.name });
          }
        }
      }
      return out;
    },
    /** Every exported metric, one entry per metric object. */
    metrics() {
      const out = [];
      for (const r of of('/v1/metrics')) {
        for (const rm of r.json.resourceMetrics ?? []) {
          const resource = attrs(rm.resource?.attributes);
          for (const sm of rm.scopeMetrics ?? []) {
            for (const m of sm.metrics ?? []) {
              const type = m.sum ? 'sum' : m.gauge ? 'gauge' : m.exponentialHistogram ? 'exponentialHistogram' : m.histogram ? 'histogram' : 'unknown';
              const data = m[type] ?? {};
              out.push({ name: m.name, unit: m.unit, type, data, points: (data.dataPoints ?? []).map((p) => ({ ...p, attrs: attrs(p.attributes) })), resource, scope: sm.scope?.name });
            }
          }
        }
      }
      return out;
    },
    /** Resolves when `predicate()` is truthy (checked after every request and every 25 ms), rejects after `timeout`. */
    waitFor(predicate, timeout = 20_000) {
      return new Promise((resolve, reject) => {
        const stop = () => {
          listeners.delete(check);
          clearTimeout(t);
          clearInterval(poll);
        };
        const check = () => {
          let v;
          try {
            v = predicate();
          } catch {
            v = undefined;
          }
          if (v) {
            stop();
            resolve(v);
          }
        };
        const t = setTimeout(() => {
          stop();
          reject(new Error(`timed out after ${timeout} ms waiting for the receiver (${requests.length} requests so far)`));
        }, timeout);
        const poll = setInterval(check, 25);
        listeners.add(check);
        check();
      });
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve(undefined));
      });
    },
  };
  return receiver;
}

/** process.env without Opsvorn, OpenTelemetry, Datadog and test runner settings. */
function cleanEnv() {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(OPSVORN_|OTEL_|DD_|NODE_TEST|NODE_OPTIONS$|NODE_V8_COVERAGE$)/.test(k)) continue;
    env[k] = v;
  }
  return env;
}

/**
 * Runs `node <args>` to completion.
 * @param {string[]} args
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, timeout?: number, stdin?: string, onSpawn?: (child: import('node:child_process').ChildProcessWithoutNullStreams) => void }} [options]
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string, ms: number, timedOut: boolean }>}
 */
function runNode(args, options = {}) {
  return new Promise((resolve) => {
    const env = { ...cleanEnv(), ...options.env };
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
    const started = Date.now();
    const child = spawn(process.execPath, args, { cwd: options.cwd ?? FIXTURES, env: /** @type {any} */ (env), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    const t = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeout ?? 60_000);
    child.on('close', (code, signal) => {
      clearTimeout(t);
      resolve({ code, signal, stdout, stderr, ms: Date.now() - started, timedOut });
    });
    child.stdin.end(options.stdin ?? '');
    options.onSpawn?.(child);
  });
}

/** Environment pointing an app at `receiver`. */
function sdkEnv(receiver, extra = {}) {
  return {
    OPSVORN_ENDPOINT: receiver.url,
    OPSVORN_INGEST_KEY: 'vgi_test_key',
    OPSVORN_STARTUP_LOGS: 'false',
    OPSVORN_REMOTE_SAMPLING: 'false',
    OPSVORN_REMOTE_CONFIG: 'false',
    ...extra,
  };
}

/** Runs `tasks` (functions returning promises) at most `limit` at a time. */
async function pool(tasks, limit) {
  const results = new Array(tasks.length);
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const i = next++;
      results[i] = await tasks[i]();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return results;
}

/** @param {Buffer} buf @returns {{ args: string[], used: number } | undefined} one RESP command */
function parseRespCommand(buf) {
  const eol = buf.indexOf('\r\n');
  if (eol < 0) return undefined;
  if (buf[0] !== 0x2a) return { args: buf.toString('utf8', 0, eol).trim().split(/\s+/), used: eol + 2 };
  const n = Number(buf.toString('utf8', 1, eol));
  let pos = eol + 2;
  const args = [];
  for (let k = 0; k < n; k++) {
    if (pos >= buf.length) return undefined;
    const end = buf.indexOf('\r\n', pos);
    if (end < 0) return undefined;
    const len = Number(buf.toString('utf8', pos + 1, end));
    const start = end + 2;
    if (buf.length < start + len + 2) return undefined;
    args.push(buf.toString('utf8', start, start + len));
    pos = start + len + 2;
  }
  return { args, used: pos };
}

/** @param {string[]} args */
function respReply(args) {
  const bulk = (/** @type {string} */ s) => `$${Buffer.byteLength(s)}\r\n${s}\r\n`;
  const cmd = (args[0] ?? '').toUpperCase();
  if (args.slice(1).some((a) => a.includes('boom'))) return '-ERR fake failure\r\n';
  if (cmd === 'PING') return '+PONG\r\n';
  if (cmd === 'INFO') return bulk('# Server\r\nredis_version:7.2.0\r\nloading:0\r\n');
  if (cmd === 'GET') return args[1]?.startsWith('missing') ? '$-1\r\n' : bulk(`value-of-${args[1]}`);
  if (cmd === 'INCR' || cmd === 'DEL' || cmd === 'EXPIRE') return ':1\r\n';
  if (cmd === 'HELLO') return '-ERR unknown command\r\n';
  return '+OK\r\n';
}

/**
 * A Redis stand-in speaking RESP2 on 127.0.0.1:0: GET returns `value-of-<key>` (nil for `missing*`
 * keys), any argument containing `boom` fails, other commands reply OK.
 */
async function startFakeRedis() {
  /** @type {string[][]} */
  const commands = [];
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const cmd = parseRespCommand(buf);
        if (!cmd) break;
        buf = buf.subarray(cmd.used);
        commands.push(cmd.args);
        sock.write(respReply(cmd.args));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  return {
    port: /** @type {import('node:net').AddressInfo} */ (server.address()).port,
    commands,
    close() {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}

/**
 * A Postgres connection string when a server is reachable (OPSVORN_TEST_DATABASE_URL, else the local
 * socket in /tmp), for tests that need a real database and are skipped otherwise.
 * @returns {Promise<string | undefined>}
 */
async function reachablePostgres() {
  const url = process.env.OPSVORN_TEST_DATABASE_URL || 'postgres:///postgres?host=/tmp';
  let pg;
  try {
    pg = require('pg');
  } catch {
    return undefined;
  }
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return url;
  } catch {
    return undefined;
  } finally {
    await client.end().catch(() => {});
  }
}

/** Index spans by id; children(id) lists the spans whose parent is `id`. */
function spanTree(spans) {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  return {
    byId,
    parent: (s) => (s.parentSpanId ? byId.get(s.parentSpanId) : undefined),
    children: (id) => spans.filter((s) => s.parentSpanId === id),
  };
}

/** 1-based number of the first line of `file` (in test/fixtures) containing `needle`. */
function lineOf(file, needle) {
  const i = fs.readFileSync(path.join(FIXTURES, file), 'utf8').split('\n').findIndex((l) => l.includes(needle));
  if (i < 0) throw new Error(`${needle} not in ${file}`);
  return i + 1;
}

module.exports = { ROOT, FIXTURES, REGISTER_CJS, REGISTER_MJS, startReceiver, startFakeRedis, reachablePostgres, runNode, sdkEnv, cleanEnv, pool, attrs, value, spanTree, lineOf };
