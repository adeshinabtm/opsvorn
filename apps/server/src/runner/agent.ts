/**
 * Private location runner.
 *
 * Runs checks from another network or region and reports results back to Opsvorn. It only makes
 * outbound HTTPS requests, so it works behind NAT and firewalls. Customers download it as one file
 * (GET /install/opsvorn-runner.tgz, built by apps/web/vite.runner.config.ts):
 *
 *   OPSVORN_URL=https://opsvorn.example.com OPSVORN_RUNNER_TOKEN=vgr_... node opsvorn-runner.mjs
 *
 * It also reports the host's CPU, memory, disk and network metrics every 15 seconds; set
 * OPSVORN_RUNNER_HOST_METRICS=false to turn that off.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { runCheck, type RunOutcome } from '../checks';
import { loadDotEnv } from '../lib/env-file';
import { errorMessage, sleep } from '../lib/util';
import { parseHostTags } from '../shared/infrastructure';
import type { MonitorType } from '../shared/types';
import { HostCollector, localHostName } from '../telemetry/hosts/collect';
import { VERSION } from '../version';
import { startAgentModules, type AgentModules } from '../agent/modules';
import type { RunnerJob } from './queue';
import { AnswerRefused, CallRunner } from './answer';
import type { RunnerCall } from './call-types';
import { TaskEventsRefused, TaskRunner } from './task-runner';
import type { RunnerTask } from './execute';

/** `install-browser [--with-deps]`: downloads the Chromium build this runner's Playwright needs. */
if (process.argv[2] === 'install-browser') {
  const playwright = path.dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'));
  const args = [path.join(playwright, 'cli.js'), 'install', '--only-shell', ...process.argv.slice(3), 'chromium'];
  process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1);
}

loadDotEnv();
const baseUrl = (process.env.OPSVORN_URL?.trim() || 'http://localhost:3000').replace(/\/+$/, '');
const token = process.env.OPSVORN_RUNNER_TOKEN?.trim() ?? '';
const concurrency = Number(process.env.OPSVORN_RUNNER_CONCURRENCY?.trim() || 10);
/** Long-running tasks (load tests, RPA bots, synthetic test suites) this runner runs at once; 0 takes none. */
const taskConcurrency = Number(process.env.OPSVORN_RUNNER_TASK_CONCURRENCY?.trim() || 2);
const browserPath = process.env.OPSVORN_BROWSER_PATH?.trim() || undefined;
const hostMetrics = process.env.OPSVORN_RUNNER_HOST_METRICS?.trim() !== 'false';
const HOST_METRICS_MS = 15_000;
const MAX_SAMPLES_PER_REQUEST = 1000;
/** About two minutes of retries at 3s, roughly when the server expires the job's lease. */
const MAX_REPORT_ATTEMPTS = 40;

const log = (msg: string) => console.log(`${new Date().toISOString()} [runner] ${msg}`);

if (!token.startsWith('vgr_')) {
  console.error('OPSVORN_RUNNER_TOKEN must be set to a runner token. Create a location on the Locations page to get one.');
  process.exit(1);
}
if (!Number.isInteger(concurrency) || concurrency < 1) {
  console.error(`OPSVORN_RUNNER_CONCURRENCY must be a whole number of at least 1 (got "${process.env.OPSVORN_RUNNER_CONCURRENCY}").`);
  process.exit(1);
}
if (!Number.isInteger(taskConcurrency) || taskConcurrency < 0 || taskConcurrency > 20) {
  console.error(`OPSVORN_RUNNER_TASK_CONCURRENCY must be a whole number from 0 to 20 (got "${process.env.OPSVORN_RUNNER_TASK_CONCURRENCY}").`);
  process.exit(1);
}

const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
let running = 0;
let stopped = false;
const pending: Array<{ jobId: string; outcome: RunOutcome }> = [];
let flushing: Promise<void> | null = null;
const poller = new AbortController();

const taskRunner = new TaskRunner({
  concurrency: taskConcurrency,
  browserPath,
  log,
  async send(events) {
    const res = await fetch(`${baseUrl}/api/v1/runner/task-events`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status === 400 || res.status === 413) throw new TaskEventsRefused(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as { cancel?: string[]; rejected?: string[] };
  },
});

const callRunner = new CallRunner({
  browserPath,
  log,
  async send(answer) {
    const res = await fetch(`${baseUrl}/api/v1/runner/calls`, { method: 'POST', headers, body: JSON.stringify(answer), signal: AbortSignal.timeout(30_000) });
    if (res.status === 400 || res.status === 413) throw new AnswerRefused(res.status === 413 ? 'it is larger than 16 MB' : (await res.text()).slice(0, 200));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  },
});

async function flush(): Promise<void> {
  let failures = 0;
  while (pending.length) {
    const batch = pending.splice(0, 20);
    try {
      const res = await fetch(`${baseUrl}/api/v1/runner/results`, { method: 'POST', headers, body: JSON.stringify({ results: batch }) });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as { rejected: string[] };
      if (body.rejected.length) log(`server ignored ${body.rejected.length} stale result(s)`);
      failures = 0;
    } catch (err) {
      // Past this point the server has expired the leases, so it would reject these results anyway.
      if (++failures >= MAX_REPORT_ATTEMPTS) {
        log(`dropping ${batch.length} result(s) after ${failures} failed attempts (${errorMessage(err)})`);
        failures = 0;
        continue;
      }
      log(`could not report results (${errorMessage(err)}); retrying`);
      pending.unshift(...batch);
      await sleep(3000);
      if (stopped) return;
    }
  }
}

function report(jobId: string, outcome: RunOutcome) {
  pending.push({ jobId, outcome });
  flushing ??= flush().finally(() => {
    flushing = null;
  });
}

/** Uploads a browser check's step screenshot while its job is leased; the result refers to it by name. */
async function uploadArtifact(jobId: string, base64: string, ext: 'jpg' | 'png'): Promise<string> {
  const res = await fetch(`${baseUrl}/api/v1/runner/artifacts`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jobId, ext, base64 }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return ((await res.json()) as { name: string }).name;
}

async function execute(job: RunnerJob) {
  running++;
  try {
    const outcome = await runCheck(job.type as MonitorType, job.config, {
      timeoutMs: job.timeoutMs,
      browserPath,
      monitorId: job.monitorId,
      locationId: job.locationId,
      saveArtifact: (base64, ext) => uploadArtifact(job.id, base64, ext),
    });
    log(`${job.name}: ${outcome.status} in ${outcome.latencyMs}ms${outcome.status === 'down' ? ` (${outcome.message})` : ''}`);
    report(job.id, outcome);
  } finally {
    running--;
  }
}

let hostTimer: NodeJS.Timeout | null = null;
let agentModules: AgentModules | null = null;

/** Collects this machine's metrics every 15 seconds and posts them to /api/v1/runner/metrics. */
function startHostMetrics() {
  const collector = new HostCollector({
    hostName: localHostName(),
    tags: parseHostTags(process.env.OPSVORN_HOST_TAGS),
    agentVersion: VERSION,
    log: (msg) => log(`host metrics: ${msg}`),
  });
  let failures = 0;
  const tick = async () => {
    try {
      const { host, samples } = await collector.collect();
      for (let i = 0; i === 0 || i < samples.length; i += MAX_SAMPLES_PER_REQUEST) {
        if (stopped) return;
        const res = await fetch(`${baseUrl}/api/v1/runner/metrics`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ host, samples: samples.slice(i, i + MAX_SAMPLES_PER_REQUEST) }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      if (failures) log('host metrics: reporting again');
      failures = 0;
    } catch (err) {
      // Log the first failure, then every 20th (about every 5 minutes) while the server is unreachable.
      if (failures++ % 20 === 0) log(`host metrics: could not report (${errorMessage(err)})`);
    } finally {
      if (!stopped) hostTimer = setTimeout(() => void tick(), HOST_METRICS_MS);
    }
  };
  hostTimer = setTimeout(() => void tick(), 1000);
  log(`reporting host metrics as "${collector.hostName}" every ${HOST_METRICS_MS / 1000}s`);
}

async function main() {
  log(`Opsvorn runner ${VERSION} connecting to ${baseUrl} (concurrency ${concurrency}, tasks ${taskConcurrency})`);
  if (hostMetrics) startHostMetrics();
  agentModules = startAgentModules({
    baseUrl,
    headers,
    hostName: localHostName(),
    tags: parseHostTags(process.env.OPSVORN_HOST_TAGS),
    version: VERSION,
    log: (msg) => log(`agent: ${msg}`),
  });
  let failures = 0;
  let announced = false;
  let onFollower = false;
  while (!stopped) {
    const free = concurrency - running;
    if (free <= 0) {
      await sleep(200);
      continue;
    }
    try {
      const res = await fetch(`${baseUrl}/api/v1/runner/poll`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ max: Math.min(free, 50), waitMs: announced ? 25_000 : 0, version: VERSION, tasks: taskRunner.free, calls: callRunner.free }),
        signal: poller.signal,
      });
      if (res.status === 401) {
        log('the server rejected the runner token; check OPSVORN_RUNNER_TOKEN');
        await sleep(30_000);
        continue;
      }
      // A follower behind a load balancer: retry promptly so the next request can reach the leader.
      if (res.status === 503) {
        if (!onFollower) log('reached a server instance that is not the leader; retrying until a request reaches the leader');
        onFollower = true;
        await sleep(1000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      onFollower = false;
      const body = (await res.json()) as { location: { id: string; name: string }; jobs: RunnerJob[]; tasks?: RunnerTask[]; cancel?: string[]; calls?: RunnerCall[] };
      if (!announced) {
        log(`connected as location "${body.location.name}" (${body.location.id})`);
        announced = true;
      }
      failures = 0;
      for (const call of body.calls ?? []) callRunner.start(call);
      for (const job of body.jobs) void execute(job);
      if (body.cancel?.length) taskRunner.cancel(body.cancel);
      for (const task of body.tasks ?? []) taskRunner.start(task);
    } catch (err) {
      if (stopped) break;
      failures++;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(failures, 5));
      log(`poll failed (${errorMessage(err)}); retrying in ${Math.round(delay / 1000)}s`);
      await sleep(delay);
    }
  }
}

async function shutdown() {
  if (stopped) return;
  stopped = true;
  poller.abort();
  if (hostTimer) clearTimeout(hostTimer);
  log('stopping: waiting for running checks and tasks');
  const deadline = Date.now() + 30_000;
  const tasksStopped = taskRunner.stop(30_000);
  while (running > 0 && Date.now() < deadline) await sleep(100);
  await flush();
  await tasksStopped;
  await callRunner.close();
  await agentModules?.stop().catch((err: unknown) => log(`agent: stop failed (${errorMessage(err)})`));
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
void main();
