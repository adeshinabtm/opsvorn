// Runs one fault of a chaos experiment step against one target, on the server (the built-in location)
// or on a private location's runner. Every fault is bounded: it holds a lease with the server, stops
// when the step's duration ends, the task is cancelled or the lease is lost, and always reverts.
// Runners load this module too, so it must not import database or engine code (types only).
import { errorMessage } from '../lib/util';
import type { RunnerTask, TaskHandler, TaskIO } from '../runner/tasks';
import { FAULT_TYPES, faultSpec, type FaultType } from '../shared/chaos';
import { awsFault, type AwsSpec, k8sFault, type K8sSpec } from './faults/cloud';
import { cpuStress, diskFill, memoryPressure, processKill, processPause } from './faults/host';
import { proxyFault, type RouteSpec } from './faults/proxy';
import { type ActiveFault, delay, type FaultEnv, FaultError } from './faults/types';
import { httpLeaseClient, type LeaseClient, LeaseWatchdog } from './lease';
import { type ChaosTaskUpdate, clearServerBridge, type ServerBridge, serverBridge, type StepTaskState, trackLocalHandler } from './local';
import type { ProxyFaultType } from './proxy-core';

export interface ChaosTaskPayload {
  v: 1;
  runId: string;
  stepId: string;
  fault: FaultType;
  params: Record<string, unknown>;
  durationMs: number;
  target: { id: string; label: string };
  lease: { token: string; renewMs: number; ttlMs: number };
  route?: RouteSpec;
  k8s?: K8sSpec;
  aws?: AwsSpec;
}

export interface ChaosTaskResult {
  fault: FaultType;
  target: string;
  injectedAt: string | null;
  revertedAt: string | null;
  /** Why the fault ended before its duration (lease lost, cancelled …). */
  stoppedEarly: string | null;
  stats: Record<string, unknown>;
}

/** How often running faults send fresh statistics and poll (FIS state). */
const STATS_MS = 2000;
const POLL_MS = 5000;
const REVERT_ATTEMPTS = 3;

const truthy = (v: string | undefined) => ['1', 'true', 'yes'].includes((v ?? '').trim().toLowerCase());

/** Host faults stress the machine they run on, so inside the server they need OPSVORN_CHAOS_ALLOW_LOCAL=1. */
export function localHostFaultsAllowed(): boolean {
  return truthy(process.env.OPSVORN_CHAOS_ALLOW_LOCAL);
}

function parsePayload(raw: Record<string, unknown>): ChaosTaskPayload {
  const p = raw as Partial<ChaosTaskPayload>;
  if (p.v !== 1 || typeof p.runId !== 'string' || typeof p.stepId !== 'string') throw new FaultError('Malformed chaos task payload');
  if (!FAULT_TYPES.includes(p.fault as FaultType)) throw new FaultError(`Unknown fault "${String(p.fault)}"`);
  if (!p.lease || typeof p.lease.token !== 'string') throw new FaultError('The chaos task carries no lease');
  const durationMs = Number(p.durationMs);
  if (!Number.isFinite(durationMs) || durationMs < 0) throw new FaultError('Invalid fault duration');
  return {
    ...(p as ChaosTaskPayload),
    durationMs,
    params: p.params && typeof p.params === 'object' ? p.params : {},
    target: p.target ?? { id: '', label: '' },
  };
}

async function inject(env: FaultEnv, payload: ChaosTaskPayload): Promise<ActiveFault> {
  const { fault, params } = payload;
  switch (fault) {
    case 'cpu_stress':
      return cpuStress(env, params);
    case 'memory_pressure':
      return memoryPressure(env, params);
    case 'disk_fill':
      return diskFill(env, params);
    case 'process_kill':
      return processKill(env, params);
    case 'process_pause':
      return processPause(env, params);
    case 'http_latency':
    case 'http_error':
    case 'http_abort':
    case 'http_throttle':
    case 'tcp_latency':
    case 'tcp_blackhole':
    case 'tcp_reset':
      if (!payload.route) throw new FaultError('A proxy fault needs a proxy route');
      return proxyFault(env, fault as ProxyFaultType, params, payload.route);
    case 'k8s_pod_delete':
    case 'k8s_scale':
    case 'k8s_rollout_restart':
      if (!payload.k8s) throw new FaultError('A Kubernetes fault needs a cluster target');
      return k8sFault(env, fault, params, payload.k8s);
    case 'aws_ec2_stop':
    case 'aws_ec2_reboot':
    case 'aws_ec2_terminate':
    case 'aws_fis_experiment':
      if (!payload.aws) throw new FaultError('An AWS fault needs an account target');
      return awsFault(env, fault, payload.aws);
  }
}

function leaseClient(payload: ChaosTaskPayload, bridge: ServerBridge | undefined): LeaseClient {
  if (bridge) return { renew: () => bridge.checkLease(payload.lease.token) };
  const url = process.env.OPSVORN_URL?.trim() || 'http://localhost:3000';
  const token = process.env.OPSVORN_RUNNER_TOKEN?.trim() ?? '';
  return httpLeaseClient(url, token, payload.lease.token);
}

async function execute(task: RunnerTask, io: TaskIO, payload: ChaosTaskPayload, bridge: ServerBridge | undefined): Promise<ChaosTaskResult> {
  const spec = faultSpec(payload.fault)!;
  const send = (u: ChaosTaskUpdate) => {
    if (bridge) bridge.report(task.key, u);
    else io.progress(u);
  };
  const state = (s: StepTaskState, message?: string) => send({ t: 'state', state: s, at: new Date().toISOString(), ...(message ? { message } : {}) });
  const result: ChaosTaskResult = { fault: payload.fault, target: payload.target.label, injectedAt: null, revertedAt: null, stoppedEarly: null, stats: {} };

  if (spec.runsOn === 'server' && !bridge) throw new FaultError(`${spec.name} needs server-side credentials and only runs inside the Opsvorn server`);
  if (spec.target === 'host' && io.where === 'server' && !localHostFaultsAllowed()) {
    throw new FaultError(`${spec.name} would stress the Opsvorn server itself; run it on a private location's runner or set OPSVORN_CHAOS_ALLOW_LOCAL=1`);
  }

  // Refuse to start without a valid lease: the run may have been halted while this task waited in line.
  const client = leaseClient(payload, bridge);
  const first = await client.renew().catch((err: unknown) => ({ ok: false, halt: false, reason: errorMessage(err) }));
  if (!first.ok || first.halt) throw new FaultError(`The server refused the fault lease: ${first.reason ?? 'unknown reason'}`);

  const stop = new AbortController();
  const onAbort = () => {
    result.stoppedEarly ??= errorMessage(io.signal.reason ?? 'Cancelled');
    stop.abort();
  };
  if (io.signal.aborted) onAbort();
  else io.signal.addEventListener('abort', onAbort, { once: true });
  const watchdog = new LeaseWatchdog({
    client,
    renewMs: Math.max(200, payload.lease.renewMs),
    ttlMs: Math.max(500, payload.lease.ttlMs),
    log: (m, level) => io.log(m, level),
    onExpire: (reason) => {
      result.stoppedEarly ??= reason;
      io.log(`Stopping the fault: ${reason}`, 'warn');
      stop.abort();
    },
  });
  watchdog.start();

  const env: FaultEnv = {
    runId: payload.runId,
    stepId: payload.stepId,
    durationMs: payload.durationMs,
    signal: stop.signal,
    where: io.where,
    bridge,
    log: (m, level) => io.log(m, level),
    journal: (entry) => send({ t: 'journal', entry: { ...entry, stepId: payload.stepId, at: entry.at ?? new Date().toISOString() } }),
  };

  let active: ActiveFault | null = null;
  let failure: unknown = null;
  const pushStats = () => {
    if (!active?.stats) return;
    try {
      result.stats = active.stats();
      send({ t: 'stats', at: new Date().toISOString(), stats: result.stats });
    } catch {
      // statistics are best effort
    }
  };
  try {
    state('injecting');
    io.log(`Injecting ${spec.name} into ${payload.target.label || 'the target'} for ${Math.round(payload.durationMs / 1000)}s`);
    active = await inject(env, payload);
    result.injectedAt = new Date().toISOString();
    state('active');
    pushStats();
    const endAt = Date.now() + (spec.oneShot ? 0 : payload.durationMs);
    let nextPoll = Date.now() + POLL_MS;
    while (!stop.signal.aborted && Date.now() < endAt) {
      await delay(Math.min(STATS_MS, endAt - Date.now()), stop.signal);
      pushStats();
      if (active.poll && Date.now() >= nextPoll && !stop.signal.aborted) {
        nextPoll = Date.now() + POLL_MS;
        await active.poll();
      }
    }
  } catch (err) {
    failure = err;
    io.log(`Fault failed: ${errorMessage(err)}`, 'error');
  } finally {
    watchdog.stop();
    io.signal.removeEventListener('abort', onAbort);
  }

  if (active) {
    pushStats();
    state('reverting');
    let revertError: unknown = null;
    for (let attempt = 1; attempt <= REVERT_ATTEMPTS; attempt++) {
      try {
        await active.revert();
        revertError = null;
        break;
      } catch (err) {
        revertError = err;
        io.log(`Revert attempt ${attempt} failed: ${errorMessage(err)}`, 'error');
        if (attempt < REVERT_ATTEMPTS) await delay(500 * attempt);
      }
    }
    if (revertError) {
      state('revert_failed', errorMessage(revertError));
      throw new Error(`Could not revert ${spec.name}: ${errorMessage(revertError)}`);
    }
    result.revertedAt = new Date().toISOString();
    state('reverted', result.stoppedEarly ?? undefined);
    if (!spec.oneShot) io.log(`Reverted ${spec.name}${result.stoppedEarly ? ` early (${result.stoppedEarly})` : ''}`);
  }
  if (failure) {
    state('failed', errorMessage(failure));
    throw failure instanceof Error ? failure : new Error(errorMessage(failure));
  }
  return result;
}

/** Runs one chaos experiment step on the server or a private location's runner (see runner/tasks.ts). */
export const handleTask: TaskHandler = async (task, io) => {
  const bridge = io.where === 'server' ? serverBridge(task.key) : undefined;
  if (io.where === 'server' && !bridge) throw new FaultError('This chaos task was not started by the chaos orchestrator of this server');
  const run = (async () => execute(task, io, parsePayload(task.payload), bridge))();
  if (bridge) trackLocalHandler(task.key, bridge.ctx, run);
  try {
    return await run;
  } finally {
    if (bridge) clearServerBridge(task.key);
  }
};
