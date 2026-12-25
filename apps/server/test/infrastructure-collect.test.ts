import { describe, expect, it, vi } from 'vitest';
import { parseHostTags } from '../src/shared/infrastructure';
import { HostCollector, throttledLog, type SystemProbe } from '../src/telemetry/hosts/collect';
import {
  cpuPercent,
  diskMounts,
  ioRates,
  isWholeDisk,
  memoryStats,
  netRates,
  parseDiskstats,
  parseMacVersion,
  parseMeminfo,
  parseMounts,
  parseNetDev,
  parseOsRelease,
  parseProcStat,
} from '../src/telemetry/hosts/collect-linux';
import type { MetricSample } from '../src/telemetry/types';

const STAT_A = `cpu  10000 500 3000 80000 1000 100 200 50 0 0
cpu0 5000 250 1500 40000 500 50 100 25 0 0
cpu1 5000 250 1500 40000 500 50 100 25 0 0
intr 123456 0 0
ctxt 987654
btime 1700000000
processes 4242
procs_running 3
procs_blocked 1
`;
// 10 s later: +600 user, +300 system, +50 irq, +50 softirq, +900 idle, +100 iowait = 2000 ticks.
const STAT_B = STAT_A.replace('cpu  10000 500 3000 80000 1000 100 200 50', 'cpu  10600 500 3300 80900 1100 150 250 50');

const MEMINFO = `MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:    8192000 kB
Buffers:          512000 kB
Cached:          4096000 kB
SwapCached:            0 kB
Active(anon):    1024000 kB
SReclaimable:     256000 kB
SwapTotal:       2097152 kB
SwapFree:        1048576 kB
HugePages_Total:       0
`;

const NET_A = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000000    5000    0    0    0     0          0         0  1000000    5000    0    0    0     0       0          0
  eth0: 50000000   40000    1    0    0     0          0         0 20000000   30000    2    0    0     0       0          0
vethab12: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0
`;
const NET_B = NET_A.replace(
  '  eth0: 50000000   40000    1    0    0     0          0         0 20000000   30000    2',
  '  eth0: 60000000   48000    2    0    0     0          0         0 25000000   36000    2',
);

const MOUNTS = `/dev/nvme0n1p1 / ext4 rw,relatime 0 0
proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0
sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0
tmpfs /run tmpfs rw,nosuid,nodev 0 0
/dev/nvme0n1p2 /mnt/data\\040disk xfs rw,relatime 0 0
/dev/nvme0n1p1 /var/lib/docker ext4 rw,relatime 0 0
server:/export /mnt/nfs nfs4 rw,relatime 0 0
/dev/loop0 /snap/core22/1380 squashfs ro,nodev,relatime 0 0
/dev/nvme0n1p3 /boot/efi vfat rw,relatime 0 0
`;

const DISKSTATS_A = ` 259       0 nvme0n1 1000 0 80000 500 2000 0 160000 1000 0 3000 1500 0 0 0 0
 259       1 nvme0n1p1 900 0 70000 400 1800 0 150000 900 0 2800 1300 0 0 0 0
   7       0 loop0 10 0 20 0 0 0 0 0 0 5 0 0 0 0 0
`;
// 10 s later: +500 reads, +20480 sectors read, +1000 writes, +40960 sectors written, +2500 ms busy.
const DISKSTATS_B = DISKSTATS_A.replace(
  ' 259       0 nvme0n1 1000 0 80000 500 2000 0 160000 1000 0 3000',
  ' 259       0 nvme0n1 1500 0 100480 500 3000 0 200960 1000 0 5500',
);

const OS_RELEASE = `NAME="Ubuntu"
VERSION="24.04.1 LTS (Noble Numbat)"
ID=ubuntu
PRETTY_NAME="Ubuntu 24.04.1 LTS"
`;

const MAC_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
	<key>ProductName</key>
	<string>macOS</string>
	<key>ProductVersion</key>
	<string>15.1</string>
</dict>
</plist>`;

const GiB = 1024 ** 3;

describe('procfs parsers', () => {
  it('parses /proc/stat and turns CPU tick deltas into percentages', () => {
    const a = parseProcStat(STAT_A);
    expect(a.cores).toBe(2);
    expect(a.bootTime).toBe(1_700_000_000);
    expect(a.procsRunning).toBe(3);
    expect(a.procsBlocked).toBe(1);
    expect(a.cpu).toEqual({ user: 10000, nice: 500, system: 3000, idle: 80000, iowait: 1000, irq: 100, softirq: 200, steal: 50 });

    const pct = cpuPercent(a.cpu!, parseProcStat(STAT_B).cpu!)!;
    expect(pct.user).toBeCloseTo(30);
    expect(pct.system).toBeCloseTo(20);
    expect(pct.idle).toBeCloseTo(45);
    expect(pct.iowait).toBeCloseTo(5);
    expect(pct.stolen).toBe(0);
    expect(pct.user + pct.system + pct.idle + pct.iowait + pct.stolen).toBeCloseTo(100);
  });

  it('handles identical samples and counters going backwards', () => {
    const a = parseProcStat(STAT_A).cpu!;
    expect(cpuPercent(a, a)).toBeNull();
    // iowait can decrease on some kernels: it counts as zero instead of producing a negative share.
    const pct = cpuPercent(a, { ...a, user: a.user + 100, idle: a.idle + 100, iowait: a.iowait - 50 })!;
    expect(pct.iowait).toBe(0);
    expect(pct.user).toBeCloseTo(50);
    expect(pct.idle).toBeCloseTo(50);
  });

  it('parses /proc/meminfo into bytes and derives usable memory', () => {
    const info = parseMeminfo(MEMINFO);
    expect(info.MemTotal).toBe(16_384_000 * 1024);
    expect(info['Active(anon)']).toBe(1_024_000 * 1024);
    expect(info.HugePages_Total).toBe(0);
    const mem = memoryStats(info)!;
    expect(mem.usable).toBe(8_192_000 * 1024);
    expect(mem.used).toBe(mem.total - mem.usable);
    expect(mem.cached).toBe((4_096_000 + 256_000) * 1024);
    expect(mem.swapTotal).toBe(2_097_152 * 1024);
    expect(mem.swapFree).toBe(1_048_576 * 1024);

    // Kernels before 3.14 have no MemAvailable: free + buffers + cache.
    const old = memoryStats(parseMeminfo(MEMINFO.replace(/MemAvailable:.*\n/, '')))!;
    expect(old.usable).toBe((2_048_000 + 512_000 + 4_096_000 + 256_000) * 1024);
    expect(memoryStats({})).toBeNull();
  });

  it('parses /proc/net/dev and computes rates without loopback or veth interfaces', () => {
    const a = parseNetDev(NET_A);
    expect(a.map((n) => n.device)).toEqual(['lo', 'eth0', 'vethab12']);
    expect(a[1]).toEqual({ device: 'eth0', rxBytes: 50_000_000, rxPackets: 40_000, rxErrors: 1, txBytes: 20_000_000, txPackets: 30_000, txErrors: 2 });
    const rates = netRates(a, parseNetDev(NET_B), 10_000);
    expect(rates).toEqual([{ device: 'eth0', bytesIn: 1_000_000, bytesOut: 500_000, packetsIn: 8000, packetsOut: 6000, errors: 1 }]);
    // A counter reset (e.g. the interface was recreated) skips the interface for one round.
    expect(netRates(parseNetDev(NET_B), a, 10_000)).toEqual([]);
    expect(netRates(a, a, 0)).toEqual([]);
  });

  it('keeps real local filesystems, once per device', () => {
    const mounts = parseMounts(MOUNTS);
    expect(mounts.find((m) => m.fstype === 'xfs')?.mount).toBe('/mnt/data disk');
    expect(diskMounts(mounts).map((m) => `${m.device} ${m.mount}`)).toEqual(['/dev/nvme0n1p1 /', '/dev/nvme0n1p3 /boot/efi', '/dev/nvme0n1p2 /mnt/data disk']);
    // Inside a container the root is an overlay filesystem.
    expect(diskMounts(parseMounts('overlay / overlay rw 0 0\nshm /dev/shm tmpfs rw 0 0\n')).map((m) => m.mount)).toEqual(['/']);
  });

  it('parses /proc/diskstats and computes I/O rates for whole disks', () => {
    const a = parseDiskstats(DISKSTATS_A);
    expect(a).toHaveLength(3);
    expect(a[0]).toEqual({ device: 'nvme0n1', reads: 1000, sectorsRead: 80000, writes: 2000, sectorsWritten: 160000, ioMs: 3000 });
    expect(['sda', 'vdb', 'xvdf', 'nvme0n1', 'mmcblk0', 'dm-0', 'md127'].every(isWholeDisk)).toBe(true);
    expect(['sda1', 'nvme0n1p1', 'loop0', 'ram0', 'mmcblk0p1'].some(isWholeDisk)).toBe(false);
    expect(ioRates(a, parseDiskstats(DISKSTATS_B), 10_000)).toEqual([
      { device: 'nvme0n1', readsPerSec: 50, writesPerSec: 100, readKbPerSec: 1024, writeKbPerSec: 2048, util: 25 },
    ]);
  });

  it('reads the OS name', () => {
    expect(parseOsRelease(OS_RELEASE)).toBe('Ubuntu 24.04.1 LTS');
    expect(parseOsRelease('NAME=Alpine\nVERSION=3.20\n')).toBe('Alpine 3.20');
    expect(parseOsRelease('')).toBeNull();
    expect(parseMacVersion(MAC_PLIST)).toBe('macOS 15.1');
  });

  it('parses host tags from the environment', () => {
    expect(parseHostTags('env:prod, role:web team:core canary')).toEqual({ env: 'prod', role: 'web', team: 'core', canary: '' });
    expect(parseHostTags(undefined)).toEqual({});
  });
});

/** An in-memory Linux machine whose counters move forward when `advance()` is called. */
function fakeLinux() {
  let clock = 1_700_000_100_000;
  let later = false;
  const files = (): Record<string, string> => ({
    '/fake/stat': later ? STAT_B : STAT_A,
    '/fake/meminfo': MEMINFO,
    '/fake/net/dev': later ? NET_B : NET_A,
    '/fake/mounts': MOUNTS,
    '/fake/diskstats': later ? DISKSTATS_B : DISKSTATS_A,
    '/etc/os-release': OS_RELEASE,
  });
  const statfs = vi.fn(async (path: string) => {
    if (path === '/') return { bsize: 4096, blocks: 25 * 262_144, bfree: 10 * 262_144, bavail: 5 * 262_144 };
    if (path === '/boot/efi') return { bsize: 4096, blocks: 0, bfree: 0, bavail: 0 };
    throw new Error('EIO');
  });
  const probe: Partial<SystemProbe> = {
    platform: 'linux',
    now: () => clock,
    readFile: async (path) => {
      const text = files()[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    readDir: async () => ['1', '2', '314', 'self', 'net', 'stat', '9999'],
    statfs,
    cpus: () => [
      { model: 'AMD EPYC  7R13   Processor', times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } },
      { model: 'AMD EPYC  7R13   Processor', times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } },
    ],
    loadavg: () => [1.5, 1, 0.5],
    uptime: () => 3600,
    release: () => '6.8.0-1015-aws',
    arch: () => 'x64',
    networkInterfaces: () => ({
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: '00:00:00:00:00:00', cidr: null }],
      eth0: [
        { address: '10.0.1.12', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '02:00:00:00:00:01', cidr: null },
        { address: 'fe80::1', family: 'IPv6', internal: false, netmask: 'ffff::', mac: '02:00:00:00:00:01', cidr: null, scopeid: 2 },
      ],
    }),
  };
  return {
    probe,
    statfs,
    advance(ms: number) {
      clock += ms;
      later = true;
    },
  };
}

const byName = (samples: MetricSample[], name: string) => samples.filter((s) => s.name === name);
const one = (samples: MetricSample[], name: string) => {
  const found = byName(samples, name);
  expect(found, name).toHaveLength(1);
  return found[0]!;
};

describe('HostCollector', () => {
  it('collects Datadog-compatible system metrics from procfs', async () => {
    const machine = fakeLinux();
    const logs: string[] = [];
    const collector = new HostCollector({
      hostName: 'web-1',
      tags: { env: 'prod' },
      agentVersion: '1.2.3',
      procRoot: '/fake',
      primeDelayMs: 0,
      probe: machine.probe,
      log: (m) => logs.push(m),
    });

    // The first round has nothing to compare counters with: gauges only.
    const first = await collector.collect();
    expect(byName(first.samples, 'system.cpu.user')).toHaveLength(0);
    expect(byName(first.samples, 'system.net.bytes_rcvd')).toHaveLength(0);
    expect(one(first.samples, 'system.mem.total').value).toBe(16_384_000 * 1024);

    machine.advance(10_000);
    const { host, samples } = await collector.collect();
    for (const s of samples) {
      expect(s.host).toBe('web-1');
      expect(s.tags.env).toBe('prod');
      expect(s.timestamp).toBe(1_700_000_110_000);
    }
    expect(one(samples, 'system.cpu.user').value).toBeCloseTo(30);
    expect(one(samples, 'system.cpu.system').value).toBeCloseTo(20);
    expect(one(samples, 'system.cpu.idle').value).toBeCloseTo(45);
    expect(one(samples, 'system.cpu.iowait').value).toBeCloseTo(5);
    expect(one(samples, 'system.cpu.stolen').value).toBe(0);
    expect(one(samples, 'system.cpu.user').unit).toBe('percent');
    expect(one(samples, 'system.cpu.num_cores').value).toBe(2);
    expect(one(samples, 'system.load.1').value).toBe(1.5);
    expect(one(samples, 'system.load.norm.1').value).toBe(0.75);
    expect(one(samples, 'system.mem.pct_usable').value).toBeCloseTo(0.5);
    expect(one(samples, 'system.mem.used').value).toBe(8_192_000 * 1024);
    expect(one(samples, 'system.swap.used').value).toBe(1_048_576 * 1024);

    const inUse = byName(samples, 'system.disk.in_use');
    expect(inUse.map((s) => s.tags.mount)).toEqual(['/']);
    expect(inUse[0]!.tags.device).toBe('/dev/nvme0n1p1');
    // used / (used + available): 15 GiB used, 5 GiB available to unprivileged users.
    expect(inUse[0]!.value).toBeCloseTo(0.75);
    expect(byName(samples, 'system.disk.total')[0]!.value).toBe(25 * GiB);
    expect(machine.statfs).not.toHaveBeenCalledWith('/var/lib/docker');
    expect(machine.statfs).not.toHaveBeenCalledWith('/mnt/nfs');

    const rcvd = one(samples, 'system.net.bytes_rcvd');
    expect(rcvd).toMatchObject({ kind: 'rate', value: 1_000_000, unit: 'byte/second', tags: { env: 'prod', device: 'eth0' } });
    expect(one(samples, 'system.net.bytes_sent').value).toBe(500_000);
    expect(one(samples, 'system.net.packets_in.count')).toMatchObject({ kind: 'count', value: 8000 });
    expect(one(samples, 'system.net.errors').value).toBe(1);
    expect(one(samples, 'system.io.r_s').value).toBe(50);
    expect(one(samples, 'system.io.wkb_s').value).toBe(2048);
    expect(one(samples, 'system.io.util').value).toBe(25);
    expect(one(samples, 'system.uptime').value).toBe(3600);
    expect(one(samples, 'system.processes.count').value).toBe(4);
    expect(one(samples, 'opsvorn.agent.running').value).toBe(1);

    expect(host).toEqual({
      name: 'web-1',
      tags: { env: 'prod' },
      meta: {
        os: 'Ubuntu 24.04.1 LTS',
        platform: 'linux',
        arch: 'x64',
        kernel: '6.8.0-1015-aws',
        cpuCores: 2,
        cpuModel: 'AMD EPYC 7R13 Processor',
        memoryTotalBytes: 16_384_000 * 1024,
        bootTime: new Date(1_700_000_000_000).toISOString(),
        ips: ['10.0.1.12'],
        agentVersion: '1.2.3',
      },
    });
    // The unreadable mount was reported once and is then skipped for a while.
    expect(logs).toEqual(['could not read disk usage of /mnt/data disk: EIO']);
    const calls = machine.statfs.mock.calls.length;
    machine.advance(15_000);
    await collector.collect();
    expect(machine.statfs.mock.calls.length).toBe(calls + 2);
  });

  it('falls back to node:os where there is no procfs', async () => {
    let busy = 0;
    const collector = new HostCollector({
      hostName: 'laptop',
      agentVersion: '1.2.3',
      primeDelayMs: 0,
      probe: {
        platform: 'darwin',
        now: () => 1_700_000_000_000 + busy * 10_000,
        readFile: async (path) => {
          if (path.endsWith('SystemVersion.plist')) return MAC_PLIST;
          throw new Error('ENOENT');
        },
        cpus: () =>
          [0, 1, 2, 3].map(() => ({ model: 'Apple M2', times: { user: 1000 + busy * 300, nice: 0, sys: 500 + busy * 100, idle: 8000 + busy * 600, irq: 0 } })),
        loadavg: () => [2, 1.5, 1],
        totalmem: () => 16 * GiB,
        freemem: () => 4 * GiB,
        uptime: () => 7200,
        statfs: async () => ({ bsize: 4096, blocks: 100 * 262_144, bfree: 40 * 262_144, bavail: 40 * 262_144 }),
        networkInterfaces: () => ({}),
        release: () => '24.1.0',
        arch: () => 'arm64',
      },
    });
    await collector.collect();
    busy = 1;
    const { host, samples } = await collector.collect();
    expect(one(samples, 'system.cpu.user').value).toBeCloseTo(30);
    expect(one(samples, 'system.cpu.system').value).toBeCloseTo(10);
    expect(one(samples, 'system.cpu.idle').value).toBeCloseTo(60);
    expect(byName(samples, 'system.cpu.iowait')).toHaveLength(0);
    expect(byName(samples, 'system.processes.count')).toHaveLength(0);
    expect(byName(samples, 'system.net.bytes_rcvd')).toHaveLength(0);
    expect(one(samples, 'system.load.norm.1').value).toBe(0.5);
    expect(one(samples, 'system.mem.pct_usable').value).toBe(0.25);
    expect(one(samples, 'system.disk.in_use')).toMatchObject({ value: 0.6, tags: { device: '/', mount: '/' } });
    // Estimated from the uptime once, so it does not jitter between rounds.
    expect(host.meta).toMatchObject({ os: 'macOS 15.1', platform: 'darwin', cpuCores: 4, cpuModel: 'Apple M2', bootTime: new Date(1_700_000_000_000 - 7_200_000).toISOString() });
  });

  it('never throws and logs problems at most once a minute', async () => {
    let t = 0;
    const logs: string[] = [];
    const broken = () => {
      throw new Error('boom');
    };
    const collector = new HostCollector({
      hostName: 'odd',
      agentVersion: '1',
      primeDelayMs: 0,
      log: (m) => logs.push(m),
      probe: {
        platform: 'freebsd',
        now: () => t,
        cpus: () => [],
        loadavg: broken,
        totalmem: broken,
        freemem: broken,
        uptime: broken,
        arch: broken,
        networkInterfaces: broken,
        statfs: async () => broken(),
        readFile: async () => broken(),
      },
    });
    const res = await collector.collect();
    expect(res.samples.map((s) => s.name).sort()).toEqual(['opsvorn.agent.running', 'system.cpu.num_cores']);
    expect(res.host).toMatchObject({ name: 'odd', meta: { os: 'FreeBSD', platform: 'freebsd', cpuCores: 1, ips: [] } });
    expect(logs).toEqual(['could not collect load metrics: boom']);
    t += 30_000;
    await collector.collect();
    expect(logs).toHaveLength(1);
    t += 60_000;
    await collector.collect();
    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatch(/^could not collect load metrics: boom \(\d+ more problems since the last report\)$/);

    // Even a probe failing before the first sample only produces a log line.
    const dead = new HostCollector({ hostName: 'dead', agentVersion: '1', primeDelayMs: 0, log: (m) => logs.push(m), probe: { platform: 'aix', now: () => t, cpus: broken } });
    expect(await dead.collect()).toEqual({ host: { name: 'dead', tags: {} }, samples: [] });
    expect(logs.at(-1)).toBe('host metrics collection failed: boom');
  });

  it('throttles repeated messages', () => {
    let t = 0;
    const out: string[] = [];
    const log = throttledLog((m) => out.push(m), 60_000, () => t);
    log('a');
    log('b');
    t = 59_999;
    log('c');
    t = 60_000;
    log('d');
    expect(out).toEqual(['a', 'd (2 more problems since the last report)']);
  });
});
