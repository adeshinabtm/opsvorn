// The Opsvorn agent's host collector: CPU, load, memory, swap, disks, network, I/O and uptime, with
// Datadog-compatible metric names. Linux reads procfs; other platforms (macOS…) fall back to
// node:os and fs.statfs. It never shells out and never throws: failing parts are skipped and
// reported through a throttled log.
import fs from 'node:fs';
import os from 'node:os';
import { waitText } from '../../lib/util';
import type { HostMeta, HostReport } from '../../shared/infrastructure';
import { platformLabel } from '../../shared/infrastructure';
import type { MetricKind, MetricSample } from '../types';
import {
  cpuPercent,
  diskMounts,
  ioRates,
  memoryStats,
  netRates,
  parseDiskstats,
  parseMacVersion,
  parseMeminfo,
  parseMounts,
  parseNetDev,
  parseOsRelease,
  parseProcStat,
  type CpuTimes,
  type DiskCounters,
  type NetCounters,
} from './collect-linux';

export interface StatFsResult {
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
}

/** Everything the collector reads from the system (tests substitute their own). */
export interface SystemProbe {
  platform: string;
  readFile(path: string): Promise<string>;
  readDir(path: string): Promise<string[]>;
  statfs(path: string): Promise<StatFsResult>;
  cpus(): Array<{ model: string; times: { user: number; nice: number; sys: number; idle: number; irq: number } }>;
  loadavg(): number[];
  totalmem(): number;
  freemem(): number;
  /** Seconds since boot. */
  uptime(): number;
  networkInterfaces(): NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  release(): string;
  arch(): string;
  now(): number;
}

export const nodeProbe: SystemProbe = {
  platform: process.platform,
  readFile: (p) => fs.promises.readFile(p, 'utf8'),
  readDir: (p) => fs.promises.readdir(p),
  statfs: (p) => fs.promises.statfs(p),
  cpus: () => os.cpus(),
  loadavg: () => os.loadavg(),
  totalmem: () => os.totalmem(),
  freemem: () => os.freemem(),
  uptime: () => os.uptime(),
  networkInterfaces: () => os.networkInterfaces(),
  release: () => os.release(),
  arch: () => os.arch(),
  now: () => Date.now(),
};

export interface HostCollectorOptions {
  hostName: string;
  /** Added to every sample and reported as host tags. */
  tags?: Record<string, string>;
  agentVersion: string;
  /** Receives collection problems, at most once per minute. */
  log?: (message: string) => void;
  /** Root of procfs (default /proc). */
  procRoot?: string;
  /** The first collect() waits this long between two counter reads so it can report rates. */
  primeDelayMs?: number;
  probe?: Partial<SystemProbe>;
}

export interface HostCollection {
  host: Omit<HostReport, 'source'>;
  samples: MetricSample[];
}

/** Calls `log` at most once per interval, counting what it held back. */
export function throttledLog(log: (message: string) => void, intervalMs = 60_000, now: () => number = Date.now): (message: string) => void {
  let last = -Infinity;
  let held = 0;
  return (message) => {
    const t = now();
    if (t - last < intervalMs) {
      held++;
      return;
    }
    last = t;
    log(held ? `${message} (${held} more problem${held === 1 ? '' : 's'} since the last report)` : message);
    held = 0;
  };
}

/** Host name for the local machine: OPSVORN_HOSTNAME, else the OS host name. */
export function localHostName(): string {
  return (process.env.OPSVORN_HOSTNAME?.trim() || os.hostname()).slice(0, 255);
}

interface Counters {
  at: number;
  cpu: CpuTimes | null;
  net: NetCounters[] | null;
  disk: DiskCounters[] | null;
}

const STATFS_TIMEOUT_MS = 2000;
const SLOW_MOUNT_BACKOFF_MS = 10 * 60_000;
const MAX_IPS = 8;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${waitText(ms)}`)), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HostCollector {
  private readonly probe: SystemProbe;
  private readonly procRoot: string;
  private readonly report: (message: string) => void;
  private procfs: boolean | null = null;
  private prev: Counters | null = null;
  private osName: string | null | undefined;
  private bootTime: number | null = null;
  private slowMounts = new Map<string, number>();

  constructor(private readonly opts: HostCollectorOptions) {
    this.probe = { ...nodeProbe, ...opts.probe };
    this.procRoot = opts.procRoot ?? '/proc';
    this.report = throttledLog(opts.log ?? (() => undefined), 60_000, () => this.probe.now());
  }

  get hostName(): string {
    return this.opts.hostName;
  }

  /** Collects one round of samples. Never throws. */
  async collect(): Promise<HostCollection> {
    const samples: MetricSample[] = [];
    try {
      if (!this.prev) {
        this.prev = await this.readCounters();
        const delay = this.opts.primeDelayMs ?? 1000;
        if (delay > 0) await sleep(delay);
      }
      const cur = await this.readCounters();
      const now = cur.at;
      const tags = this.opts.tags ?? {};
      const add = (name: string, value: number | null | undefined, unit: string | null, extra?: Record<string, string>, kind: MetricKind = 'gauge') => {
        if (value === null || value === undefined || !Number.isFinite(value)) return;
        samples.push({ name, kind, timestamp: now, value, tags: extra ? { ...tags, ...extra } : tags, host: this.opts.hostName, unit });
      };
      const cores = await this.part('cpu', () => this.cpu(cur, add));
      await this.part('load', async () => this.load(add, cores ?? this.coreCount()));
      const memTotal = await this.part('memory', () => this.memory(add));
      await this.part('disk', () => this.disks(add));
      if (this.prev.net && cur.net) {
        const prevNet = this.prev.net;
        const curNet = cur.net;
        await this.part('network', async () => {
          for (const r of netRates(prevNet, curNet, now - this.prev!.at)) {
            const dev = { device: r.device };
            add('system.net.bytes_rcvd', r.bytesIn, 'byte/second', dev, 'rate');
            add('system.net.bytes_sent', r.bytesOut, 'byte/second', dev, 'rate');
            add('system.net.packets_in.count', r.packetsIn, 'packet', dev, 'count');
            add('system.net.packets_out.count', r.packetsOut, 'packet', dev, 'count');
            add('system.net.errors', r.errors, 'error', dev, 'count');
          }
        });
      }
      if (this.prev.disk && cur.disk) {
        const prevDisk = this.prev.disk;
        const curDisk = cur.disk;
        await this.part('io', async () => {
          for (const r of ioRates(prevDisk, curDisk, now - this.prev!.at)) {
            const dev = { device: r.device };
            add('system.io.r_s', r.readsPerSec, 'operation/second', dev);
            add('system.io.w_s', r.writesPerSec, 'operation/second', dev);
            add('system.io.rkb_s', r.readKbPerSec, 'kibibyte/second', dev);
            add('system.io.wkb_s', r.writeKbPerSec, 'kibibyte/second', dev);
            add('system.io.util', r.util, 'percent', dev);
          }
        });
      }
      await this.part('system', () => this.system(add, now));
      add('opsvorn.agent.running', 1, null);
      this.prev = cur;
      const meta = await this.meta(cores ?? this.coreCount(), memTotal ?? null, now);
      return { host: { name: this.opts.hostName, tags: { ...tags }, meta }, samples };
    } catch (err) {
      this.report(`host metrics collection failed: ${errMsg(err)}`);
      return { host: { name: this.opts.hostName, tags: { ...(this.opts.tags ?? {}) } }, samples };
    }
  }

  private async part<T>(name: string, fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err) {
      this.report(`could not collect ${name} metrics: ${errMsg(err)}`);
      return undefined;
    }
  }

  private async useProcfs(): Promise<boolean> {
    if (this.procfs === null) {
      this.procfs = this.probe.platform === 'linux' && (await this.probe.readFile(`${this.procRoot}/stat`).then(
        () => true,
        () => false,
      ));
    }
    return this.procfs;
  }

  private coreCount(): number {
    return Math.max(1, safe(() => this.probe.cpus().length) ?? 1);
  }

  private async readCounters(): Promise<Counters> {
    const at = this.probe.now();
    if (await this.useProcfs()) {
      const [stat, net, disk] = await Promise.all([
        this.probe.readFile(`${this.procRoot}/stat`).catch(() => null),
        this.probe.readFile(`${this.procRoot}/net/dev`).catch(() => null),
        this.probe.readFile(`${this.procRoot}/diskstats`).catch(() => null),
      ]);
      const parsed = stat ? parseProcStat(stat) : null;
      if (parsed?.bootTime) this.bootTime = parsed.bootTime * 1000;
      return { at, cpu: parsed?.cpu ?? null, net: net ? parseNetDev(net) : null, disk: disk ? parseDiskstats(disk) : null };
    }
    let cpu: CpuTimes | null = null;
    const cpus = this.probe.cpus();
    if (cpus.length) {
      cpu = { user: 0, nice: 0, system: 0, idle: 0, iowait: 0, irq: 0, softirq: 0, steal: 0 };
      for (const c of cpus) {
        cpu.user += c.times.user;
        cpu.nice += c.times.nice;
        cpu.system += c.times.sys;
        cpu.idle += c.times.idle;
        cpu.irq += c.times.irq;
      }
    }
    return { at, cpu, net: null, disk: null };
  }

  private async cpu(cur: Counters, add: AddFn): Promise<number> {
    const cores = this.coreCount();
    add('system.cpu.num_cores', cores, 'core');
    if (!this.prev?.cpu || !cur.cpu) return cores;
    const pct = cpuPercent(this.prev.cpu, cur.cpu);
    if (!pct) return cores;
    add('system.cpu.user', pct.user, 'percent');
    add('system.cpu.system', pct.system, 'percent');
    add('system.cpu.idle', pct.idle, 'percent');
    if (await this.useProcfs()) {
      add('system.cpu.iowait', pct.iowait, 'percent');
      add('system.cpu.stolen', pct.stolen, 'percent');
    }
    return cores;
  }

  private async load(add: AddFn, cores: number): Promise<void> {
    if (this.probe.platform === 'win32') return;
    const [l1, l5, l15] = this.probe.loadavg();
    add('system.load.1', l1, null);
    add('system.load.5', l5, null);
    add('system.load.15', l15, null);
    add('system.load.norm.1', l1 === undefined ? null : l1 / cores, null);
    add('system.load.norm.5', l5 === undefined ? null : l5 / cores, null);
    add('system.load.norm.15', l15 === undefined ? null : l15 / cores, null);
  }

  private async memory(add: AddFn): Promise<number | null> {
    let total: number;
    let free: number;
    let usable: number;
    let cached: number | null = null;
    let swap: { total: number; free: number } | null = null;
    const stats = (await this.useProcfs()) ? memoryStats(parseMeminfo(await this.probe.readFile(`${this.procRoot}/meminfo`))) : null;
    if (stats) {
      ({ total, free, usable, cached } = stats);
      if (stats.swapTotal !== null && stats.swapFree !== null) swap = { total: stats.swapTotal, free: stats.swapFree };
    } else {
      total = this.probe.totalmem();
      free = this.probe.freemem();
      usable = free;
    }
    if (!(total > 0)) return null;
    add('system.mem.total', total, 'byte');
    add('system.mem.free', free, 'byte');
    add('system.mem.usable', usable, 'byte');
    add('system.mem.used', Math.max(0, total - usable), 'byte');
    add('system.mem.cached', cached, 'byte');
    add('system.mem.pct_usable', usable / total, 'fraction');
    if (swap) {
      add('system.swap.total', swap.total, 'byte');
      add('system.swap.free', swap.free, 'byte');
      add('system.swap.used', Math.max(0, swap.total - swap.free), 'byte');
    }
    return total;
  }

  private async disks(add: AddFn): Promise<void> {
    const mounts = (await this.useProcfs())
      ? diskMounts(parseMounts(await this.probe.readFile(`${this.procRoot}/mounts`))).map((m) => ({ device: m.device, mount: m.mount }))
      : [{ device: '/', mount: '/' }];
    const now = this.probe.now();
    await Promise.all(
      mounts.map(async ({ device, mount }) => {
        const skipUntil = this.slowMounts.get(mount);
        if (skipUntil && skipUntil > now) return;
        try {
          const s = await withTimeout(this.probe.statfs(mount), STATFS_TIMEOUT_MS);
          this.slowMounts.delete(mount);
          const total = s.blocks * s.bsize;
          if (!(total > 0)) return;
          const free = s.bavail * s.bsize;
          const used = Math.max(0, (s.blocks - s.bfree) * s.bsize);
          const tags = { device, mount };
          add('system.disk.total', total, 'byte', tags);
          add('system.disk.used', used, 'byte', tags);
          add('system.disk.free', free, 'byte', tags);
          add('system.disk.in_use', used + free > 0 ? used / (used + free) : null, 'fraction', tags);
        } catch (err) {
          this.slowMounts.set(mount, now + SLOW_MOUNT_BACKOFF_MS);
          this.report(`could not read disk usage of ${mount}: ${errMsg(err)}`);
        }
      }),
    );
  }

  private async system(add: AddFn, now: number): Promise<void> {
    const uptime = this.probe.uptime();
    add('system.uptime', uptime, 'second');
    if (await this.useProcfs()) {
      const entries = await this.probe.readDir(this.procRoot);
      add('system.processes.count', entries.filter((e) => /^\d+$/.test(e)).length, 'process');
    } else if (uptime > 0) {
      // Keep the first estimate unless the machine rebooted, so the boot time does not jitter.
      const estimate = Math.round((now - uptime * 1000) / 1000) * 1000;
      if (this.bootTime === null || Math.abs(this.bootTime - estimate) > 60_000) this.bootTime = estimate;
    }
  }

  private async meta(cores: number, memTotal: number | null, now: number): Promise<HostMeta> {
    if (this.osName === undefined) this.osName = await this.readOsName();
    const platform = this.probe.platform;
    const model = safe(() => this.probe.cpus()[0]?.model?.replace(/\s+/g, ' ').trim());
    const meta: HostMeta = {
      os: this.osName ?? platformLabel(platform) ?? platform,
      platform,
      arch: safe(() => this.probe.arch()),
      kernel: safe(() => this.probe.release()),
      cpuCores: cores,
      memoryTotalBytes: memTotal ?? safe(() => this.probe.totalmem()),
      ips: safe(() => this.ips()) ?? [],
      agentVersion: this.opts.agentVersion,
    };
    if (model) meta.cpuModel = model;
    if (this.bootTime !== null && this.bootTime <= now) meta.bootTime = new Date(this.bootTime).toISOString();
    for (const k of Object.keys(meta) as Array<keyof HostMeta>) if (meta[k] === undefined) delete meta[k];
    return meta;
  }

  private async readOsName(): Promise<string | null> {
    try {
      if (this.probe.platform === 'linux') return parseOsRelease(await this.probe.readFile('/etc/os-release'));
      if (this.probe.platform === 'darwin') return parseMacVersion(await this.probe.readFile('/System/Library/CoreServices/SystemVersion.plist'));
    } catch {
      // Unknown distribution: the platform label is used instead.
    }
    return null;
  }

  private ips(): string[] {
    const v4: string[] = [];
    const v6: string[] = [];
    for (const list of Object.values(this.probe.networkInterfaces())) {
      for (const i of list ?? []) {
        if (i.internal) continue;
        if (i.family === 'IPv4') v4.push(i.address);
        else if (!i.address.toLowerCase().startsWith('fe80')) v6.push(i.address);
      }
    }
    return [...new Set([...v4, ...v6])].slice(0, MAX_IPS);
  }
}

type AddFn = (name: string, value: number | null | undefined, unit: string | null, extra?: Record<string, string>, kind?: MetricKind) => void;

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function safe<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}
