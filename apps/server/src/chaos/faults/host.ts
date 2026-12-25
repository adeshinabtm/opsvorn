// Host faults: CPU, memory, disk and process faults on the machine running the task (a runner, or
// the server itself only with OPSVORN_CHAOS_ALLOW_LOCAL=1). Every fault is bounded by its parameters
// and by a safety margin of the host's own resources, and is undone by revert().
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, open, rm, statfs } from 'node:fs/promises';
import { availableParallelism, freemem, hostname, tmpdir, totalmem } from 'node:os';
import { basename, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { errorMessage } from '../../lib/util';
import { type ActiveFault, type FaultEnv, FaultError, num, str } from './types';

const MB = 1024 * 1024;

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

// Each worker spins for `busyMs` of every 100 ms cycle and sleeps for the rest.
const CPU_WORKER = `
const { workerData } = require('node:worker_threads');
const flag = new Int32Array(workerData.flag);
const busyMs = workerData.busyMs;
while (Atomics.load(flag, 0) === 0) {
  const start = Date.now();
  while (Date.now() - start < busyMs) {}
  if (busyMs < 100) Atomics.wait(flag, 0, 0, 100 - busyMs);
}
`;

export async function cpuStress(env: FaultEnv, params: Record<string, unknown>): Promise<ActiveFault> {
  const available = availableParallelism();
  const requested = Math.max(1, Math.round(num(params, 'cores', 1)));
  const cores = Math.min(requested, available);
  const percent = clamp(Math.round(num(params, 'percent', 80)), 1, 100);
  if (cores < requested) env.log(`Only ${available} core(s) available; stressing ${cores}`, 'warn');
  const flag = new SharedArrayBuffer(4);
  const workers: Worker[] = [];
  for (let i = 0; i < cores; i++) {
    const w = new Worker(CPU_WORKER, { eval: true, workerData: { flag, busyMs: percent }, resourceLimits: { maxOldGenerationSizeMb: 16 } });
    w.on('error', (err) => env.log(`CPU worker failed: ${errorMessage(err)}`, 'warn'));
    w.unref();
    workers.push(w);
  }
  const id = `${env.stepId}:cpu`;
  const description = `CPU stress on ${hostname()}: ${cores} core(s) at ${percent}%`;
  env.journal({ id, kind: 'host', description, status: 'applied' });
  const started = Date.now();
  let reverted = false;
  return {
    stats: () => ({ cores, percent, seconds: Math.round((Date.now() - started) / 1000) }),
    async revert() {
      if (reverted) return;
      reverted = true;
      const view = new Int32Array(flag);
      Atomics.store(view, 0, 1);
      Atomics.notify(view, 0);
      await Promise.all(workers.map((w) => w.terminate().catch(() => 0)));
      env.journal({ id, kind: 'host', description, status: 'reverted', revertedAt: new Date().toISOString() });
    },
  };
}

/** The most memory a fault may hold: half the RAM, and on Linux also leaving 10% of it available. */
export function memoryCapMb(): number {
  const total = totalmem() / MB;
  const half = Math.floor(total / 2);
  // freemem() is MemAvailable on Linux; on macOS it leaves out reclaimable cache and is too low to use.
  if (process.platform === 'linux') return Math.max(0, Math.min(half, Math.floor(freemem() / MB - total * 0.1)));
  return half;
}

export async function memoryPressure(env: FaultEnv, params: Record<string, unknown>): Promise<ActiveFault> {
  const requested = Math.max(1, Math.round(num(params, 'mb', 256)));
  const mb = Math.min(requested, memoryCapMb());
  if (mb < requested) env.log(`Capped memory pressure at ${mb} MB to keep the host responsive`, 'warn');
  let chunks: Buffer[] = [];
  for (let i = 0; i < mb && !env.signal.aborted; i++) {
    // fill() touches every page, so the memory is really resident.
    chunks.push(Buffer.allocUnsafeSlow(MB).fill((i % 250) + 1));
    if (i % 64 === 63) await new Promise((r) => setImmediate(r));
  }
  const held = chunks.length;
  const id = `${env.stepId}:memory`;
  const description = `Memory pressure on ${hostname()}: ${held} MB held`;
  env.journal({ id, kind: 'host', description, status: 'applied' });
  let reverted = false;
  return {
    stats: () => ({ mb: held }),
    async revert() {
      if (reverted) return;
      reverted = true;
      chunks = [];
      env.journal({ id, kind: 'host', description, status: 'reverted', revertedAt: new Date().toISOString() });
    },
  };
}

/** A machine's own setting. */
const hostSetting = (name: string) => (process.env[`OPSVORN_CHAOS_${name}`] ?? '').trim();

export function diskDir(): string {
  return hostSetting('DISK_DIR') || join(tmpdir(), 'opsvorn-chaos');
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);

/** Where a run step's fill file lives (stable, so crash recovery can remove it). */
export function diskFillPath(runId: string, stepId: string, dir = diskDir()): string {
  return join(dir, `opsvorn-chaos-${safeName(runId)}-${safeName(stepId)}.fill`);
}

export async function diskFill(env: FaultEnv, params: Record<string, unknown>): Promise<ActiveFault> {
  const dir = diskDir();
  await mkdir(dir, { recursive: true });
  const file = diskFillPath(env.runId, env.stepId, dir);
  await rm(file, { force: true });
  const fs = await statfs(dir);
  const requested = Math.max(1, Math.round(num(params, 'mb', 512)));
  // Always leave 5% of the volume free.
  const cap = Math.max(0, Math.floor((fs.bavail * fs.bsize - fs.blocks * fs.bsize * 0.05) / MB));
  const mb = Math.min(requested, cap);
  if (mb < requested) env.log(`Capped the disk fill at ${mb} MB to keep 5% of the volume free`, 'warn');
  const id = `${env.stepId}:disk`;
  const description = `Disk fill on ${hostname()}: ${file}`;
  // Journal before writing so a crash part-way through still knows which file to remove.
  env.journal({ id, kind: 'host', description, undo: { file, host: hostname() }, status: 'applied' });
  const chunk = randomBytes(MB);
  let written = 0;
  const fh = await open(file, 'w');
  try {
    for (; written < mb && !env.signal.aborted; written++) await fh.write(chunk);
    await fh.sync();
  } catch (err) {
    env.log(`Disk fill stopped after ${written} MB: ${errorMessage(err)}`, 'warn');
  } finally {
    await fh.close().catch(() => undefined);
  }
  let reverted = false;
  return {
    stats: () => ({ mb: written, file }),
    async revert() {
      if (reverted) return;
      await rm(file, { force: true });
      reverted = true;
      env.journal({ id, kind: 'host', description, undo: { file, host: hostname() }, status: 'reverted', revertedAt: new Date().toISOString() });
    },
  };
}

// ---------------------------------------------------------------- processes

export interface ProcessInfo {
  pid: number;
  ppid: number;
  name: string;
}

/** Process names this host lets chaos signal (OPSVORN_CHAOS_PROCESS_ALLOWLIST, comma separated). */
export function processAllowlist(): string[] {
  return hostSetting('PROCESS_ALLOWLIST')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function listProcesses(): Promise<ProcessInfo[]> {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,comm='], { maxBuffer: 16 * MB, timeout: 10_000 }, (err, stdout) => {
      if (err) return reject(new FaultError(`Could not list processes: ${errorMessage(err)}`));
      const out: ProcessInfo[] = [];
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
        if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3]! });
      }
      resolve(out);
    });
  });
}

function nameMatches(comm: string, name: string): boolean {
  const base = basename(comm);
  // Linux reports at most 15 characters of the executable name.
  return base === name || (base.length >= 15 && name.startsWith(base));
}

function descendants(procs: ProcessInfo[], root: number): Set<number> {
  const children = new Map<number, number[]>();
  for (const p of procs) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const out = new Set<number>();
  const queue = [root];
  while (queue.length) {
    for (const c of children.get(queue.shift()!) ?? []) {
      if (!out.has(c)) {
        out.add(c);
        queue.push(c);
      }
    }
  }
  return out;
}

export interface ProcessScope {
  /** descendants: only processes started by this process (OPSVORN_CHAOS_PROCESS_SCOPE=descendants). */
  scope?: 'all' | 'descendants';
  /** Further restricts matches to these pids (tests). */
  pids?: number[];
}

/** Allowlisted processes with this name, never this process, its parent or init. */
export async function findProcesses(name: string, opts: ProcessScope = {}): Promise<ProcessInfo[]> {
  const allow = processAllowlist();
  if (!name) throw new FaultError('A process name is required');
  if (!allow.length) throw new FaultError('No process may be signalled: set OPSVORN_CHAOS_PROCESS_ALLOWLIST on this host (comma-separated names)');
  if (!allow.includes(name)) throw new FaultError(`"${name}" is not in this host's OPSVORN_CHAOS_PROCESS_ALLOWLIST (${allow.join(', ')})`);
  const procs = await listProcesses();
  const scope = opts.scope ?? (hostSetting('PROCESS_SCOPE') === 'descendants' ? 'descendants' : 'all');
  const mine = scope === 'descendants' ? descendants(procs, process.pid) : null;
  const protectedPids = new Set([0, 1, process.pid, process.ppid]);
  return procs.filter(
    (p) => !protectedPids.has(p.pid) && nameMatches(p.name, name) && (!mine || mine.has(p.pid)) && (!opts.pids || opts.pids.includes(p.pid)),
  );
}

export async function processKill(env: FaultEnv, params: Record<string, unknown>, opts: ProcessScope = {}): Promise<ActiveFault> {
  const name = str(params, 'name').trim();
  const signal = params.signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
  const maxCount = clamp(Math.round(num(params, 'maxCount', 1)), 1, 50);
  const matches = (await findProcesses(name, opts)).slice(0, maxCount);
  if (!matches.length) throw new FaultError(`No running "${name}" process was found on ${hostname()}`);
  const killed: number[] = [];
  for (const p of matches) {
    try {
      process.kill(p.pid, signal);
      killed.push(p.pid);
    } catch (err) {
      env.log(`Could not send ${signal} to pid ${p.pid}: ${errorMessage(err)}`, 'warn');
    }
  }
  if (!killed.length) throw new FaultError(`Could not signal any "${name}" process`);
  env.journal({
    id: `${env.stepId}:kill`,
    kind: 'process',
    description: `Sent ${signal} to ${killed.length} "${name}" process(es) on ${hostname()} (pid ${killed.join(', ')})`,
    status: 'irreversible',
  });
  return { stats: () => ({ killed: killed.length, pids: killed }), revert: async () => undefined };
}

export async function processPause(env: FaultEnv, params: Record<string, unknown>, opts: ProcessScope = {}): Promise<ActiveFault> {
  const name = str(params, 'name').trim();
  const maxCount = clamp(Math.round(num(params, 'maxCount', 1)), 1, 50);
  const matches = (await findProcesses(name, opts)).slice(0, maxCount);
  if (!matches.length) throw new FaultError(`No running "${name}" process was found on ${hostname()}`);
  const stopped: number[] = [];
  const id = `${env.stepId}:pause`;
  const description = () => `Paused ${stopped.length} "${name}" process(es) on ${hostname()} (pid ${stopped.join(', ')})`;
  for (const p of matches) {
    try {
      process.kill(p.pid, 'SIGSTOP');
      stopped.push(p.pid);
      env.journal({ id, kind: 'process', description: description(), undo: { pids: [...stopped], name, host: hostname() }, status: 'applied' });
    } catch (err) {
      env.log(`Could not pause pid ${p.pid}: ${errorMessage(err)}`, 'warn');
    }
  }
  if (!stopped.length) throw new FaultError(`Could not pause any "${name}" process`);
  let reverted = false;
  return {
    stats: () => ({ paused: stopped.length, pids: stopped }),
    async revert() {
      if (reverted) return;
      reverted = true;
      resumeProcesses(stopped);
      env.journal({ id, kind: 'process', description: description(), undo: { pids: [...stopped], name, host: hostname() }, status: 'reverted', revertedAt: new Date().toISOString() });
    },
  };
}

/** Sends SIGCONT; processes that exited meanwhile are skipped. */
export function resumeProcesses(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGCONT');
    } catch {
      // Gone already.
    }
  }
}
