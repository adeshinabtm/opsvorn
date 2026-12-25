#!/usr/bin/env node
// opsvorn-gpu: reports NVIDIA GPUs to Opsvorn from hosts without the Opsvorn agent or DCGM.
//
// Every interval it posts the output of two nvidia-smi queries to Opsvorn's GPU intake (the same
// contract the Opsvorn agent uses). With --kernel-log it also forwards "NVRM: Xid" kernel lines, so
// every XID reaches the GPU health events. Zero dependencies: Node.js 18 or later.
//
//   OPSVORN_URL=https://opsvorn.example.com OPSVORN_INGEST_KEY=vgi_… node opsvorn-gpu.mjs --kernel-log
//
// See docs/gpu-monitoring.md for the systemd unit and the Kubernetes DaemonSet alternative (DCGM).

import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import readline from 'node:readline';
import { parseArgs } from 'node:util';

// These settings were called VIGIL_* before; the old names still work.
for (const [name, value] of Object.entries(process.env)) if (name.startsWith('VIGIL_')) process.env[`OPSVORN_${name.slice(6)}`] ??= value;

const GPU_FIELDS = [
  'timestamp',
  'uuid',
  'index',
  'name',
  'pci.bus_id',
  'driver_version',
  'utilization.gpu',
  'utilization.memory',
  'memory.total',
  'memory.used',
  'temperature.gpu',
  'power.draw',
  'power.limit',
  'clocks.sm',
  'clocks.mem',
  'pstate',
  'clocks_throttle_reasons.active',
  'ecc.errors.uncorrected.volatile.total',
];
const GPU_ARGS = [`--query-gpu=${GPU_FIELDS.join(',')}`, '--format=csv,noheader,nounits'];
const APPS_ARGS = ['--query-compute-apps=gpu_uuid,pid,process_name,used_memory', '--format=csv,noheader,nounits'];

/** Kernel log readers in order of preference. Opsvorn ignores lines older than 2 hours. */
const KERNEL_SOURCES = [
  {
    cmd: 'journalctl',
    follow: ['-k', '-f', '-n', '200', '-o', 'short-iso-precise', '--no-pager'],
    once: ['-k', '--since', '-2h', '-o', 'short-iso-precise', '--no-pager'],
  },
  { cmd: 'dmesg', follow: ['-w', '--time-format', 'iso'], once: ['--time-format', 'iso'] },
];
const XID_MARK = 'NVRM: Xid';
const MAX_QUEUED_LINES = 2000;

const HELP = `Usage: opsvorn-gpu [options]

Posts nvidia-smi output, and optionally kernel XIDs, to Opsvorn's GPU intake.

Options:
  --url <url>           Opsvorn base URL                             (OPSVORN_URL)
  --key <token>         Ingest key or Opsvorn agent runner token     (OPSVORN_INGEST_KEY, OPSVORN_TOKEN)
  --host <name>         Host name to report                          (OPSVORN_HOST, default: this host)
  --tags <k=v,...>      Tags for this host's GPUs, e.g. team=ml,job=ft-llama,cluster=a100-east
                                                                     (OPSVORN_TAGS)
  --interval <seconds>  Sampling interval, at least 5                (OPSVORN_INTERVAL, default: 30)
  --kernel-log          Forward NVRM Xid lines from journalctl -k, or dmesg; needs root or the
                        systemd-journal group
  --nvidia-smi <path>   nvidia-smi executable                        (default: nvidia-smi on PATH)
  --once                Post one sample and exit; exits 1 if anything failed
  --dry-run             Print the requests instead of sending them
  -h, --help            Show this help
`;

const stamp = () => new Date().toISOString();
const log = (msg) => console.log(`${stamp()} opsvorn-gpu: ${msg}`);
const warn = (msg) => console.error(`${stamp()} opsvorn-gpu: ${msg}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function usage(message) {
  console.error(`opsvorn-gpu: ${message}\n\n${HELP}`);
  process.exit(2);
}

function options() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        url: { type: 'string' },
        key: { type: 'string' },
        host: { type: 'string' },
        tags: { type: 'string' },
        interval: { type: 'string' },
        'kernel-log': { type: 'boolean' },
        'nvidia-smi': { type: 'string' },
        once: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values;
  } catch (err) {
    usage(err.message);
  }
  if (parsed.help) {
    console.log(HELP);
    process.exit(0);
  }
  const env = process.env;
  const url = (parsed.url ?? env.OPSVORN_URL ?? '').trim().replace(/\/+$/, '');
  const key = (parsed.key ?? env.OPSVORN_INGEST_KEY ?? env.OPSVORN_TOKEN ?? '').trim();
  const host = (parsed.host ?? env.OPSVORN_HOST ?? os.hostname()).trim();
  const interval = Number(parsed.interval ?? env.OPSVORN_INTERVAL ?? 30);
  const dryRun = Boolean(parsed['dry-run']);
  if (!/^https?:\/\/[^/]/.test(url)) usage('set --url or OPSVORN_URL to the Opsvorn base URL, starting with http:// or https://');
  if (!key && !dryRun) usage('set --key, OPSVORN_INGEST_KEY or OPSVORN_TOKEN');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$/.test(host)) usage(`"${host}" is not a valid host name; set --host`);
  if (!Number.isFinite(interval) || interval < 5) usage('--interval must be at least 5 seconds');
  return {
    url,
    key,
    host,
    tags: (parsed.tags ?? env.OPSVORN_TAGS ?? '').trim(),
    intervalMs: Math.round(interval * 1000),
    kernelLog: Boolean(parsed['kernel-log']),
    smi: parsed['nvidia-smi'] ?? 'nvidia-smi',
    once: Boolean(parsed.once),
    dryRun,
  };
}

/** Runs a command and resolves with its output even when it fails, so callers can say why. */
function run(cmd, args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const missing = err?.code === 'ENOENT';
      let why = '';
      if (err) why = missing ? `${cmd} not found` : (stderr || stdout || err.message).trim().split('\n')[0];
      resolve({ ok: !err, stdout: stdout ?? '', why, missing });
    });
  });
}

function errorMessage(text) {
  try {
    const body = JSON.parse(text);
    return body.error ?? body.message ?? text;
  } catch {
    return text;
  }
}

/** Returns post(kind, body): sends text to an intake path and resolves with an error message or null. */
function client(opt) {
  const headers = {
    'content-type': 'text/plain; charset=utf-8',
    'x-opsvorn-host': opt.host,
    'user-agent': `opsvorn-gpu/1 node/${process.versions.node}`,
  };
  if (opt.key) headers.authorization = `Bearer ${opt.key}`;
  if (opt.tags) headers['x-opsvorn-tags'] = opt.tags;

  return async function post(kind, body) {
    const url = `${opt.url}/api/v1/gpu/intake/${kind}`;
    if (opt.dryRun) {
      const shown = Object.entries(headers).map(([k, v]) => `${k}: ${k === 'authorization' ? 'Bearer ***' : v}`);
      console.log(`POST ${url}\n${shown.join('\n')}\n\n${body}`);
      return null;
    }
    let last = '';
    // Network errors, 429 and 5xx are retried twice; other errors will not fix themselves.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await sleep(attempt * 2000);
      try {
        const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) });
        const text = await res.text();
        if (res.ok) {
          try {
            for (const w of JSON.parse(text).warnings ?? []) warn(`${kind}: ${w}`);
          } catch {
            // A success without a JSON body is still a success.
          }
          return null;
        }
        const message = String(errorMessage(text)).slice(0, 300);
        last = `HTTP ${res.status}${message ? `: ${message}` : ''}`;
        if (res.status === 401 || res.status === 403) return `${last} (check the ingest key or runner token)`;
        if (res.status !== 429 && res.status < 500) return last;
      } catch (err) {
        last = err.name === 'TimeoutError' ? 'timed out after 15 s' : (err.cause?.code ?? err.message);
      }
    }
    return last;
  };
}

/** One sample: the GPUs, then the processes using them. Resolves with the errors. */
async function sample(opt, post, state) {
  const errors = [];
  const gpus = await run(opt.smi, GPU_ARGS);
  if (!gpus.stdout.trim()) {
    errors.push(`nvidia-smi: ${gpus.why || 'no GPUs listed'}`);
    return errors;
  }
  const gpuErr = await post('nvidia-smi', gpus.stdout);
  if (gpuErr) errors.push(`nvidia-smi intake: ${gpuErr}`);
  else state.gpus = gpus.stdout.trim().split('\n').length;
  // Empty output is how nvidia-smi says no compute processes are running, so it is sent as well.
  const apps = await run(opt.smi, APPS_ARGS);
  if (apps.ok) {
    const appsErr = await post('nvidia-smi-apps', apps.stdout);
    if (appsErr) errors.push(`processes intake: ${appsErr}`);
  } else errors.push(`nvidia-smi processes: ${apps.why}`);
  return errors;
}

/** Queues XID lines and posts them in batches. Opsvorn counts a re-sent line once. */
function kernelForwarder(post) {
  let queue = [];
  let flushing = false;
  return {
    push(line) {
      if (!line.includes(XID_MARK)) return;
      queue.push(line);
      if (queue.length > MAX_QUEUED_LINES) queue = queue.slice(-MAX_QUEUED_LINES);
    },
    async flush() {
      if (flushing || !queue.length) return null;
      flushing = true;
      const batch = queue;
      queue = [];
      const err = await post('kernel-log', `${batch.join('\n')}\n`);
      if (err) queue = [...batch, ...queue].slice(-MAX_QUEUED_LINES);
      flushing = false;
      return err;
    },
    pending: () => queue.length,
  };
}

/** Reads recent kernel messages once, for --once. Resolves with an error message or null. */
async function readKernelOnce(fwd) {
  for (const src of KERNEL_SOURCES) {
    const out = await run(src.cmd, src.once);
    if (out.missing) continue;
    if (!out.ok && !out.stdout) return `${src.cmd}: ${out.why}`;
    for (const line of out.stdout.split('\n')) fwd.push(line);
    return null;
  }
  return 'neither journalctl nor dmesg is available';
}

/** Follows the kernel log, falling back from journalctl to dmesg, and restarts the reader if it stops. */
function followKernel(fwd) {
  let idx = 0;
  let child = null;
  let stopped = false;
  const start = () => {
    const src = KERNEL_SOURCES[idx];
    const startedAt = Date.now();
    let lines = 0;
    let stderr = '';
    let ended = false;
    child = spawn(src.cmd, src.follow, { stdio: ['ignore', 'pipe', 'pipe'] });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      lines++;
      fwd.push(line);
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-500);
    });
    const end = (why) => {
      if (ended || stopped) return;
      ended = true;
      if (!lines && Date.now() - startedAt < 5000 && idx < KERNEL_SOURCES.length - 1) {
        idx++;
        warn(`kernel log: ${src.cmd} failed (${why}); trying ${KERNEL_SOURCES[idx].cmd}`);
        start();
        return;
      }
      warn(`kernel log: ${src.cmd} stopped (${why}); restarting in 30 s`);
      setTimeout(() => {
        if (!stopped) start();
      }, 30_000).unref();
    };
    child.on('error', (err) => end(err.code === 'ENOENT' ? 'not installed' : err.message));
    child.on('close', (code) => end(stderr.trim().split('\n')[0] || `exit code ${code}`));
  };
  start();
  return () => {
    stopped = true;
    child?.kill();
  };
}

async function once(opt, post, fwd) {
  const state = { gpus: 0 };
  const errors = await sample(opt, post, state);
  if (fwd) {
    const readErr = await readKernelOnce(fwd);
    if (readErr) errors.push(`kernel log: ${readErr}`);
    const sendErr = await fwd.flush();
    if (sendErr) errors.push(`kernel log intake: ${sendErr}`);
  }
  for (const e of errors) warn(e);
  if (!errors.length && !opt.dryRun) log(`sent ${plural(state.gpus, 'GPU')} from ${opt.host}`);
  return errors.length ? 1 : 0;
}

async function loop(opt, post, fwd) {
  log(`reporting ${opt.host} to ${opt.url} every ${opt.intervalMs / 1000} s${fwd ? ', with kernel XIDs' : ''}`);
  const stopKernel = fwd ? followKernel(fwd) : () => {};
  const kernelTimer = fwd
    ? setInterval(() => {
        void fwd.flush().then((err) => {
          if (err) warn(`kernel log intake: ${err} (${plural(fwd.pending(), 'line')} queued)`);
        });
      }, 2000)
    : null;
  let running = true;
  const stop = () => {
    running = false;
    stopKernel();
    if (kernelTimer) clearInterval(kernelTimer);
    void (fwd ? fwd.flush() : Promise.resolve()).finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  // Errors are logged when they change, so an unreachable server does not flood the journal.
  const state = { gpus: 0 };
  let lastErrors = '';
  let announced = false;
  while (running) {
    const started = Date.now();
    const errors = await sample(opt, post, state);
    const key = errors.join('\n');
    if (key !== lastErrors) {
      for (const e of errors) warn(e);
      if (!errors.length && lastErrors) log('recovered');
      lastErrors = key;
    }
    if (!errors.length && !announced) {
      log(`sending ${plural(state.gpus, 'GPU')}`);
      announced = true;
    }
    await sleep(Math.max(1000, opt.intervalMs - (Date.now() - started)));
  }
}

async function main() {
  const opt = options();
  const post = client(opt);
  const fwd = opt.kernelLog ? kernelForwarder(post) : null;
  if (opt.once) process.exitCode = await once(opt, post, fwd);
  else await loop(opt, post, fwd);
}

main().catch((err) => {
  warn(err?.stack ?? String(err));
  process.exit(1);
});
