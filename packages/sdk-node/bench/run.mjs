#!/usr/bin/env node
// Overhead benchmark for @opsvorn/sdk-node.
//
// It runs bench/app.cjs (Express 5) three ways:
// - uninstrumented
// - with the Opsvorn SDK
// - with dd-trace
//
// Each run measures maximum throughput under closed-loop load, then latency and CPU at a fixed request
// rate (load.mjs). Both SDKs export to a local stub backend (sink.mjs). The runner prints a Markdown
// table of medians over interleaved rounds. See README.md in this folder.
//
//   npm install --prefix ../bench-deps dd-trace        # anywhere outside the package
//   createdb opsvorn_sdk_node_bench                      # for the "db" app (optional)
//   DATABASE_URL=postgres:///opsvorn_sdk_node_bench node bench/run.mjs --deps ../bench-deps

import { fork } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { load } from './load.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, '..');
const require = createRequire(import.meta.url);

const USAGE = `Usage: node bench/run.mjs [options]

  --deps <dir>          folder where \`npm install dd-trace\` was run (or BENCH_DEPS); needed for the dd-trace variant
  --apps <list>         hello,db (db needs DATABASE_URL; skipped without it)
  --variants <list>     none,opsvorn,dd-trace; also opsvorn-profiling and dd-trace-profiling
  --rounds <n>          interleaved rounds per app; the table shows medians (default 3)
  --warmup <s>          unmeasured closed-loop seconds before measuring (default 5)
  --duration <s>        seconds for each measured phase (default 10)
  --connections <n>     keep-alive connections for the closed-loop throughput phase (default 32)
  --rate <n>            requests per second for the fixed-rate latency phase (default 500)
  --json <file>         also write every run's raw numbers`;

const { values: opts } = parseArgs({
  options: {
    deps: { type: 'string', default: process.env.BENCH_DEPS },
    apps: { type: 'string', default: 'hello,db' },
    variants: { type: 'string', default: 'none,opsvorn,dd-trace' },
    rounds: { type: 'string', default: '3' },
    duration: { type: 'string', default: '10' },
    warmup: { type: 'string', default: '5' },
    connections: { type: 'string', default: '32' },
    rate: { type: 'string', default: '500' },
    json: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}

const rounds = Math.max(1, Number(opts.rounds));
const duration = Math.max(1, Number(opts.duration));
const warmup = Math.max(0, Number(opts.warmup));
const connections = Math.max(1, Number(opts.connections));
const rate = Math.max(1, Number(opts.rate));
const RATE_CONNECTIONS = 16;
const FLUSH_WAIT_MS = 6000; // longer than both SDKs' flush intervals (Opsvorn 5 s, dd-trace 2 s)

/** Version from a package's package.json, found next to its resolved entry point. @param {(id: string) => string} resolve @param {string} name */
function versionOf(resolve, name) {
  let dir = path.dirname(resolve(name));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg.name === name) return pkg.version;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return '?';
    dir = parent;
  }
}

/** Seconds between profile uploads in the profiling variants, so that the measured phases include some. */
const PROFILE_PERIOD_S = 10;

/** @type {Record<string, { label: () => string, execArgv: () => string[], env: (app: string, sink: string) => Record<string, string> }>} */
const VARIANTS = {
  none: { label: () => 'Uninstrumented', execArgv: () => [], env: () => ({}) },
  opsvorn: {
    label: () => `Opsvorn SDK ${JSON.parse(readFileSync(path.join(pkgRoot, 'package.json'), 'utf8')).version}`,
    execArgv: () => ['-r', path.join(pkgRoot, 'register.cjs')],
    env: (app, sink) => ({ OPSVORN_ENDPOINT: sink, OPSVORN_INGEST_KEY: 'vgi_bench', OPSVORN_SERVICE: `bench-${app}`, OPSVORN_ENV: 'bench' }),
  },
  'dd-trace': {
    label: () => `dd-trace ${versionOf(deps.resolve, 'dd-trace')}`,
    execArgv: () => ['-r', deps.resolve('dd-trace/init')],
    env: (app, sink) => ({ DD_TRACE_AGENT_URL: sink, DD_SERVICE: `bench-${app}`, DD_ENV: 'bench' }),
  },
};
// Opt-in (--variants): the same with continuous profiling on, uploading every PROFILE_PERIOD_S.
VARIANTS['opsvorn-profiling'] = {
  label: () => `${VARIANTS.opsvorn.label()} + profiling`,
  execArgv: () => VARIANTS.opsvorn.execArgv(),
  env: (app, sink) => ({ ...VARIANTS.opsvorn.env(app, sink), OPSVORN_PROFILING: 'true', OPSVORN_PROFILING_INTERVAL: String(PROFILE_PERIOD_S * 1000) }),
};
VARIANTS['dd-trace-profiling'] = {
  label: () => `${VARIANTS['dd-trace'].label()} + profiling`,
  execArgv: () => VARIANTS['dd-trace'].execArgv(),
  env: (app, sink) => ({ ...VARIANTS['dd-trace'].env(app, sink), DD_PROFILING_ENABLED: 'true', DD_PROFILING_UPLOAD_PERIOD: String(PROFILE_PERIOD_S) }),
};

/** @type {Record<string, { label: string, path: string, db?: boolean }>} */
const APPS = {
  hello: { label: 'Hello world', path: '/hello/world' },
  db: { label: 'One PostgreSQL query per request', path: '/items/42', db: true },
};

const apps = opts.apps.split(',').map((s) => s.trim()).filter(Boolean);
const variants = opts.variants.split(',').map((s) => s.trim()).filter(Boolean);
for (const a of apps) if (!APPS[a]) throw new Error(`unknown app ${a}; expected ${Object.keys(APPS).join(', ')}`);
for (const v of variants) if (!VARIANTS[v]) throw new Error(`unknown variant ${v}; expected ${Object.keys(VARIANTS).join(', ')}`);
if (variants.some((v) => v.startsWith('dd-trace')) && !opts.deps) {
  console.error('The dd-trace variant needs --deps <dir>, a folder where `npm install dd-trace` was run.\n');
  console.error(USAGE);
  process.exit(2);
}
const deps = createRequire(path.join(path.resolve(opts.deps ?? '.'), 'noop.js'));

/** @type {Set<import('node:child_process').ChildProcess>} */
const children = new Set();
process.on('SIGINT', () => {
  for (const c of children) c.kill('SIGKILL');
  process.exit(130);
});

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {import('node:child_process').ChildProcess} child @param {string} type @param {number} [timeoutMs] @returns {Promise<any>} */
function waitFor(child, type, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error(`no "${type}" message within ${timeoutMs} ms`)), timeoutMs);
    /** @param {any} m */
    const onMessage = (m) => m && m.type === type && done(undefined, m);
    /** @param {number | null} code */
    const onExit = (code) => done(new Error(`exited with code ${code}`));
    /** @param {Error} [err] @param {any} [value] */
    function done(err, value) {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      if (err) reject(err);
      else resolve(value);
    }
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

/** @param {import('node:child_process').ChildProcess} child @param {string} msg */
function ask(child, msg) {
  const reply = waitFor(child, msg);
  child.send(msg);
  return reply;
}

/** The parent's environment without any SDK settings, plus `extra`. @param {Record<string, string>} extra */
function childEnv(extra) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^(OPSVORN_|OTEL_|DD_)/.test(k) && k !== 'NODE_OPTIONS') env[k] = v;
  return { ...env, NODE_ENV: 'production', ...extra };
}

async function startSink() {
  const child = fork(path.join(here, 'sink.mjs'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  children.add(child);
  const { port } = await waitFor(child, 'listening');
  return { child, url: `http://127.0.0.1:${port}` };
}

/** @param {string} url */
async function seed(url) {
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('CREATE TABLE IF NOT EXISTS bench_items (id integer PRIMARY KEY, name text NOT NULL, price numeric(10, 2) NOT NULL)');
    await client.query("INSERT INTO bench_items SELECT g, 'Item ' || g, (g % 100) + 0.99 FROM generate_series(1, 1000) g ON CONFLICT (id) DO NOTHING");
  } finally {
    await client.end();
  }
}

/** One run: start the app, warm up, measure, let the SDK flush, stop. @param {string} app @param {string} variant @param {{ child: import('node:child_process').ChildProcess, url: string }} sink */
async function measure(app, variant, sink) {
  await ask(sink.child, 'reset');
  const v = VARIANTS[variant];
  const started = performance.now();
  const child = fork(path.join(here, 'app.cjs'), [], {
    cwd: pkgRoot,
    execArgv: v.execArgv(),
    env: childEnv({ BENCH_APP: app, ...v.env(app, sink.url) }),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  let output = '';
  child.stdout?.on('data', (d) => (output += d));
  child.stderr?.on('data', (d) => (output += d));
  try {
    const { port } = await waitFor(child, 'listening');
    const startupMs = performance.now() - started;
    const target = { port, path: APPS[app].path };
    const warm = warmup ? await load({ ...target, connections, seconds: warmup }) : { completed: 0, errors: 0, non2xx: 0 };
    // Phase 1: closed loop. Every connection sends its next request as soon as the previous one is answered.
    const s0 = await ask(child, 'stats');
    const max = await load({ ...target, connections, seconds: duration });
    const s1 = await ask(child, 'stats');
    // Phase 2: a fixed request rate well below saturation, which is where latency overhead is visible.
    const fixed = await load({ ...target, connections: RATE_CONNECTIONS, seconds: duration, rate });
    const s2 = await ask(child, 'stats');
    if (variant !== 'none') await sleep(FLUSH_WAIT_MS);
    const sent = await ask(sink.child, 'stats');
    return {
      startupMs,
      rps: max.rps,
      cpuPerRequestUs: (s1.cpuUs - s0.cpuUs) / max.completed,
      achievedRate: fixed.rps,
      p50: fixed.p50,
      p90: fixed.p90,
      p99: fixed.p99,
      cpuPercent: ((s2.cpuUs - s1.cpuUs) / (fixed.elapsedMs * 1000)) * 100,
      fixedCpuPerRequestUs: (s2.cpuUs - s1.cpuUs) / fixed.completed,
      rss: s2.rss,
      maxRss: s2.maxRss,
      sentBytesPerRequest: sent.bytes / (warm.completed + max.completed + fixed.completed),
      sentRequests: sent.requests,
      sentPaths: sent.paths,
      failures: warm.errors + warm.non2xx + max.errors + max.non2xx + fixed.errors + fixed.non2xx,
    };
  } catch (err) {
    throw new Error(`${app} / ${variant}: ${err instanceof Error ? err.message : err}\n${output.slice(-2000)}`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    children.delete(child);
  }
}

/** @param {number[]} xs */
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const int = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const one = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const two = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** @param {number} value @param {number | undefined} base */
const delta = (value, base) => (base ? ` (${value >= base ? '+' : '-'}${int.format(Math.abs((value / base - 1) * 100))} %)` : '');

/** @param {string} app @param {Record<string, Record<string, number>>} med */
function table(app, med) {
  const base = med.none;
  const lines = [
    `**${APPS[app].label}** (\`GET ${APPS[app].path}\`)`,
    '',
    `| | Max requests/s | CPU per request | p50 at ${int.format(rate)}/s | p99 at ${int.format(rate)}/s | CPU at ${int.format(rate)}/s | Peak RSS | Startup | Sent per request |`,
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const variant of variants) {
    const m = med[variant];
    if (!m) continue;
    const b = variant === 'none' ? undefined : base;
    lines.push(
      `| ${VARIANTS[variant].label()} | ${int.format(m.rps)}${delta(m.rps, b?.rps)} | ${int.format(m.cpuPerRequestUs)} µs${delta(m.cpuPerRequestUs, b?.cpuPerRequestUs)} | ` +
        `${two.format(m.p50)} ms | ${two.format(m.p99)} ms | ${one.format(m.cpuPercent)} % | ` +
        `${int.format(m.maxRss / 1024 / 1024)} MB | ${int.format(m.startupMs)} ms | ${variant === 'none' ? '-' : `${int.format(m.sentBytesPerRequest)} B`} |`,
    );
  }
  return lines.join('\n');
}

const cpus = os.cpus();
const environment = {
  node: process.version,
  cpu: `${cpus[0]?.model?.trim() ?? 'unknown CPU'} (${cpus.length} cores)`,
  os: `${os.type()} ${os.release()}`,
  loadBefore: os.loadavg()[0],
  loadAfter: 0,
  connections,
  rate,
  rateConnections: RATE_CONNECTIONS,
  warmup,
  duration,
  rounds,
};

const sink = await startSink();
/** @type {Array<Record<string, any>>} */
const runs = [];
const out = [];
try {
  for (const app of apps) {
    if (APPS[app].db) {
      if (!process.env.DATABASE_URL) {
        console.error(`skipping "${app}": set DATABASE_URL to a PostgreSQL database the benchmark can create a table in`);
        continue;
      }
      await seed(process.env.DATABASE_URL);
    }
    for (let round = 0; round < rounds; round++) {
      // Rotate the order each round so that a slow period on a shared machine doesn't always hit the same variant.
      const order = variants.map((_, i) => variants[(i + round) % variants.length]);
      for (const variant of order) {
        const r = await measure(app, variant, sink);
        runs.push({ app, variant, round, ...r });
        console.error(
          `${app} ${variant} round ${round + 1}/${rounds}: max ${int.format(r.rps)} req/s at ${int.format(r.cpuPerRequestUs)} µs CPU/request; ` +
            `at ${int.format(r.achievedRate)} req/s p50 ${two.format(r.p50)} ms, p99 ${two.format(r.p99)} ms, CPU ${one.format(r.cpuPercent)} %` +
            `${r.failures ? `; ${r.failures} failed requests` : ''}`,
        );
      }
    }
    /** @type {Record<string, Record<string, number>>} */
    const med = {};
    for (const variant of variants) {
      const rs = runs.filter((r) => r.app === app && r.variant === variant);
      if (!rs.length) continue;
      med[variant] = {};
      for (const key of ['rps', 'cpuPerRequestUs', 'p50', 'p99', 'cpuPercent', 'maxRss', 'startupMs', 'sentBytesPerRequest']) med[variant][key] = median(rs.map((r) => r[key]));
    }
    out.push(table(app, med));
  }
} finally {
  sink.child.kill('SIGKILL');
}
environment.loadAfter = os.loadavg()[0];

console.log(
  `Node.js ${environment.node}, ${environment.cpu}, ${environment.os}; 1-minute load average ${one.format(environment.loadBefore)} at the start and ` +
    `${one.format(environment.loadAfter)} at the end. Each run: ${warmup} s warm-up, ${duration} s closed loop over ${connections} connections, ` +
    `then ${duration} s at a fixed ${int.format(rate)} requests/s over ${RATE_CONNECTIONS} connections. Median of ${rounds} interleaved rounds.\n`,
);
console.log(out.join('\n\n'));
if (opts.json) writeFileSync(opts.json, JSON.stringify({ environment, runs }, null, 2));
