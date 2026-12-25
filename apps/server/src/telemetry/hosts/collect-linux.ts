// Pure parsers for the Linux procfs files read by the Opsvorn agent, plus the delta maths turning
// cumulative kernel counters into percentages and rates. No I/O here, so it is easy to test.

export interface CpuTimes {
  user: number;
  nice: number;
  system: number;
  idle: number;
  iowait: number;
  irq: number;
  softirq: number;
  steal: number;
}

export interface ProcStat {
  /** Aggregate of all cores (USER_HZ ticks since boot). */
  cpu: CpuTimes | null;
  /** Number of per-core "cpuN" lines. */
  cores: number;
  /** Boot time, epoch seconds. */
  bootTime: number | null;
  procsRunning: number | null;
  procsBlocked: number | null;
}

const num = (s: string | undefined) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

/** Parses /proc/stat. */
export function parseProcStat(text: string): ProcStat {
  const out: ProcStat = { cpu: null, cores: 0, bootTime: null, procsRunning: null, procsBlocked: null };
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    const key = f[0];
    if (!key) continue;
    if (key === 'cpu') {
      out.cpu = {
        user: num(f[1]),
        nice: num(f[2]),
        system: num(f[3]),
        idle: num(f[4]),
        iowait: num(f[5]),
        irq: num(f[6]),
        softirq: num(f[7]),
        steal: num(f[8]),
      };
    } else if (/^cpu\d+$/.test(key)) out.cores++;
    else if (key === 'btime') out.bootTime = num(f[1]) || null;
    else if (key === 'procs_running') out.procsRunning = num(f[1]);
    else if (key === 'procs_blocked') out.procsBlocked = num(f[1]);
  }
  return out;
}

export interface CpuPercent {
  /** user + nice (guest time is already part of user). */
  user: number;
  /** system + irq + softirq. */
  system: number;
  idle: number;
  iowait: number;
  stolen: number;
}

/** CPU usage between two samples of cumulative times, as percentages of the elapsed CPU time. */
export function cpuPercent(prev: CpuTimes, cur: CpuTimes): CpuPercent | null {
  // Some kernels let iowait go backwards; a negative delta is treated as zero.
  const d = (k: keyof CpuTimes) => Math.max(0, cur[k] - prev[k]);
  const user = d('user') + d('nice');
  const system = d('system') + d('irq') + d('softirq');
  const idle = d('idle');
  const iowait = d('iowait');
  const stolen = d('steal');
  const total = user + system + idle + iowait + stolen;
  if (!(total > 0)) return null;
  const pct = (v: number) => (v / total) * 100;
  return { user: pct(user), system: pct(system), idle: pct(idle), iowait: pct(iowait), stolen: pct(stolen) };
}

/** Parses /proc/meminfo into bytes per field ("MemTotal: 16314660 kB" → MemTotal: 16706211840). */
export function parseMeminfo(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const m = /^([\w()]+):\s+(\d+)(?:\s+(kB))?/.exec(line.trim());
    if (m) out[m[1]!] = Number(m[2]) * (m[3] ? 1024 : 1);
  }
  return out;
}

export interface MemoryStats {
  total: number;
  free: number;
  /** Memory available to start new applications without swapping (MemAvailable). */
  usable: number;
  /** total - usable. */
  used: number;
  cached: number;
  swapTotal: number | null;
  swapFree: number | null;
}

export function memoryStats(info: Record<string, number>): MemoryStats | null {
  const total = info.MemTotal;
  if (!total) return null;
  const free = info.MemFree ?? 0;
  const cached = (info.Cached ?? 0) + (info.SReclaimable ?? 0);
  // MemAvailable exists since Linux 3.14; older kernels get the classic estimate.
  const usable = Math.min(total, info.MemAvailable ?? free + (info.Buffers ?? 0) + cached);
  return {
    total,
    free,
    usable,
    used: Math.max(0, total - usable),
    cached,
    swapTotal: info.SwapTotal ?? null,
    swapFree: info.SwapFree ?? null,
  };
}

export interface NetCounters {
  device: string;
  rxBytes: number;
  rxPackets: number;
  rxErrors: number;
  txBytes: number;
  txPackets: number;
  txErrors: number;
}

/** Parses /proc/net/dev. */
export function parseNetDev(text: string): NetCounters[] {
  const out: NetCounters[] = [];
  for (const line of text.split('\n')) {
    const colon = line.indexOf(':');
    if (colon < 0 || line.includes('|')) continue;
    const device = line.slice(0, colon).trim();
    const f = line.slice(colon + 1).trim().split(/\s+/);
    if (!device || f.length < 16) continue;
    out.push({
      device,
      rxBytes: num(f[0]),
      rxPackets: num(f[1]),
      rxErrors: num(f[2]),
      txBytes: num(f[8]),
      txPackets: num(f[9]),
      txErrors: num(f[10]),
    });
  }
  return out;
}

/** Loopback and the host side of container veth pairs (their traffic is counted elsewhere). */
export function isVirtualInterface(device: string): boolean {
  return /^lo\d*$/.test(device) || device.startsWith('veth');
}

export interface NetRates {
  device: string;
  bytesIn: number;
  bytesOut: number;
  packetsIn: number;
  packetsOut: number;
  errors: number;
}

/**
 * Per-interface rates (bytes per second) and counts (packets and errors since the previous sample).
 * Interfaces whose counters went backwards (reset or wrapped) are skipped.
 */
export function netRates(prev: NetCounters[], cur: NetCounters[], elapsedMs: number): NetRates[] {
  if (!(elapsedMs > 0)) return [];
  const before = new Map(prev.map((c) => [c.device, c]));
  const out: NetRates[] = [];
  const s = elapsedMs / 1000;
  for (const c of cur) {
    const p = before.get(c.device);
    if (!p || isVirtualInterface(c.device)) continue;
    const d = {
      rxBytes: c.rxBytes - p.rxBytes,
      txBytes: c.txBytes - p.txBytes,
      rxPackets: c.rxPackets - p.rxPackets,
      txPackets: c.txPackets - p.txPackets,
      errors: c.rxErrors + c.txErrors - p.rxErrors - p.txErrors,
    };
    if (Object.values(d).some((v) => v < 0)) continue;
    out.push({ device: c.device, bytesIn: d.rxBytes / s, bytesOut: d.txBytes / s, packetsIn: d.rxPackets, packetsOut: d.txPackets, errors: d.errors });
  }
  return out;
}

export interface MountEntry {
  device: string;
  mount: string;
  fstype: string;
  options: string[];
}

const unescapeMount = (s: string) => s.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));

/** Parses /proc/mounts (octal escapes such as "\040" for spaces are decoded). */
export function parseMounts(text: string): MountEntry[] {
  const out: MountEntry[] = [];
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4) continue;
    out.push({ device: unescapeMount(f[0]!), mount: unescapeMount(f[1]!), fstype: f[2]!, options: f[3]!.split(',') });
  }
  return out;
}

/** Local disk filesystems. Network filesystems are left out: statfs on a dead server can hang. */
const DISK_FILESYSTEMS = new Set([
  'ext2',
  'ext3',
  'ext4',
  'xfs',
  'btrfs',
  'zfs',
  'f2fs',
  'jfs',
  'reiserfs',
  'vfat',
  'exfat',
  'ntfs',
  'ntfs3',
  'fuseblk',
  'apfs',
  'hfs',
  'hfsplus',
  'ufs',
  'bcachefs',
]);

const SKIPPED_MOUNT_ROOTS = ['/proc', '/sys', '/dev', '/run', '/snap', '/etc'];

/**
 * The real, local filesystems worth reporting: disk filesystem types (plus an overlay root inside
 * containers), without pseudo mounts, and each device once (its shortest mount point).
 */
export function diskMounts(mounts: MountEntry[]): MountEntry[] {
  const byDevice = new Map<string, MountEntry>();
  for (const m of mounts) {
    const overlayRoot = m.fstype === 'overlay' && m.mount === '/';
    if (!overlayRoot && !DISK_FILESYSTEMS.has(m.fstype)) continue;
    if (SKIPPED_MOUNT_ROOTS.some((root) => m.mount === root || m.mount.startsWith(`${root}/`))) continue;
    const seen = byDevice.get(m.device);
    if (!seen || m.mount.length < seen.mount.length) byDevice.set(m.device, m);
  }
  return [...byDevice.values()].sort((a, b) => a.mount.localeCompare(b.mount));
}

export interface DiskCounters {
  device: string;
  reads: number;
  sectorsRead: number;
  writes: number;
  sectorsWritten: number;
  /** Milliseconds spent doing I/O. */
  ioMs: number;
}

/** Parses /proc/diskstats. */
export function parseDiskstats(text: string): DiskCounters[] {
  const out: DiskCounters[] = [];
  for (const line of text.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 14) continue;
    out.push({ device: f[2]!, reads: num(f[3]), sectorsRead: num(f[5]), writes: num(f[7]), sectorsWritten: num(f[9]), ioMs: num(f[12]) });
  }
  return out;
}

/** Whole block devices (sda, nvme0n1, vda, xvdf, mmcblk0, dm-0, md0): no partitions, loops or ramdisks. */
export function isWholeDisk(device: string): boolean {
  return /^(?:[shv]d[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+|dm-\d+|md\d+)$/.test(device);
}

export interface IoRates {
  device: string;
  /** Reads and writes completed per second. */
  readsPerSec: number;
  writesPerSec: number;
  /** KiB read and written per second. */
  readKbPerSec: number;
  writeKbPerSec: number;
  /** Percentage of the elapsed time the device was busy. */
  util: number;
}

export function ioRates(prev: DiskCounters[], cur: DiskCounters[], elapsedMs: number): IoRates[] {
  if (!(elapsedMs > 0)) return [];
  const before = new Map(prev.map((c) => [c.device, c]));
  const out: IoRates[] = [];
  const s = elapsedMs / 1000;
  for (const c of cur) {
    const p = before.get(c.device);
    if (!p || !isWholeDisk(c.device)) continue;
    const d = {
      reads: c.reads - p.reads,
      writes: c.writes - p.writes,
      read: c.sectorsRead - p.sectorsRead,
      written: c.sectorsWritten - p.sectorsWritten,
      io: c.ioMs - p.ioMs,
    };
    if (Object.values(d).some((v) => v < 0)) continue;
    out.push({
      device: c.device,
      readsPerSec: d.reads / s,
      writesPerSec: d.writes / s,
      // /proc/diskstats always counts 512-byte sectors.
      readKbPerSec: (d.read * 512) / 1024 / s,
      writeKbPerSec: (d.written * 512) / 1024 / s,
      util: Math.min(100, (d.io / elapsedMs) * 100),
    });
  }
  return out;
}

/** PRETTY_NAME from /etc/os-release ("Ubuntu 24.04.1 LTS"). */
export function parseOsRelease(text: string): string | null {
  const values: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) values[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, '$2');
  }
  return values.PRETTY_NAME || [values.NAME, values.VERSION].filter(Boolean).join(' ') || null;
}

/** "macOS 15.1" from /System/Library/CoreServices/SystemVersion.plist. */
export function parseMacVersion(plist: string): string | null {
  const m = /<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
  return m ? `macOS ${m[1]!.trim()}` : null;
}
