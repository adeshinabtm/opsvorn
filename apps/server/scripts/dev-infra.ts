/**
 * `scripts/dev-infra.ts` runs Opsvorn in memory for working on the Infrastructure area:
 *
 * - the built-in host collector reports this machine as "opsvorn-server-1";
 * - a private location ("Frankfurt edge") served by a real runner process, whose Opsvorn agent
 *   reports this machine again as "edge-runner-fra-1" and runs some of the HTTP monitors;
 * - 38 simulated hosts across env (prod/staging), role (web, api, db, cache, worker) and region
 *   tags, with 24 hours of metric history and a live loop: two hot hosts, an I/O-bound one, a stale
 *   one (its agent lags 7 minutes behind), a down one, two known only from their metrics and two
 *   muted;
 * - HTTP monitors against a small local fake shop, so synthetics.check.* metrics flow.
 *
 * Nothing is written to disk. Stop it with Ctrl+C.
 *
 *   PORT             port for the UI/API (default 3997)
 *   HOST             interface to bind (default 127.0.0.1)
 *   DEV_INFRA_EMPTY  set to 1 for a fresh workspace without hosts (the setup / empty state)
 *
 * Build the web app first (`pnpm build`), then:
 *   PORT=3997 pnpm --filter @opsvorn/server exec tsx scripts/dev-infra.ts
 */
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import type { HostMeta, HostReport } from '../src/shared/infrastructure';
import { groupLabel, type Point } from '../src/shared/query';
import { recordHosts } from '../src/telemetry/hosts/store';
import { ingestMetrics } from '../src/telemetry/metrics/store';
import { queryStores, setTelemetryQueryOverride } from '../src/telemetry/query';
import type { MetricKind, MetricSample } from '../src/telemetry/types';
import { VERSION } from '../src/version';

type Json = Record<string, any>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How often simulated agents report (like the real one). */
const LIVE_MS = 15 * SECOND;
/** The stale host's agent delivers its data this late. */
const STALE_LAG_MS = 7 * MINUTE;
/** The down host stopped reporting this long before start. */
const DOWN_FOR_MS = 47 * MINUTE;
const SERVER_HOST = 'opsvorn-server-1';
const RUNNER_HOST = 'edge-runner-fra-1';
const LOCATION_ID = 'edge-fra';
const LOCATION_NAME = 'Frankfurt edge';

const empty = ['1', 'true', 'yes'].includes((process.env.DEV_INFRA_EMPTY ?? '').trim().toLowerCase());
const port = Number(process.env.PORT || 3997);
const host = process.env.HOST?.trim() || '127.0.0.1';
const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`;
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const START = Date.now();

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a port number (got "${process.env.PORT}").`);
  process.exit(1);
}

// ------------------------------------------------------------------ a fake shop to monitor

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number) => min + Math.random() * (max - min);

async function handleShop(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://shop.local');
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  switch (url.pathname) {
    case '/':
      await sleep(between(40, 140));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><title>Acme Shop</title><h1>Acme Shop</h1><p>Boots, jackets and more.</p>');
    case '/api/checkout/health':
      await sleep(between(25, 90));
      return json(200, { status: 'ok' });
    case '/api/search':
      // Often slower than the monitor's 600 ms "degraded" threshold.
      await sleep(between(380, 820));
      return json(200, { query: url.searchParams.get('q'), results: 24 });
    case '/api/inventory':
      await sleep(between(60, 220));
      return json(200, { skus: 1824 });
    case '/api/payments/health':
      await sleep(between(900, 1300));
      return json(503, { status: 'unavailable', error: 'card processor timed out' });
    default:
      return json(404, { error: 'not found' });
  }
}

const shopServer = http.createServer((req, res) => {
  handleShop(req, res).catch(() => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});
await new Promise<void>((resolve) => shopServer.listen(0, '127.0.0.1', resolve));
const shopUrl = `http://127.0.0.1:${(shopServer.address() as AddressInfo).port}`;

// ------------------------------------------------------------------ the simulated fleet

type Role = 'web' | 'api' | 'db' | 'cache' | 'worker';

interface SimHost {
  name: string;
  role: Role;
  tags: Record<string, string>;
  meta: HostMeta;
  /** null: no agent; the host is only known from its metrics (host discovery). */
  source: 'opsvorn-agent' | 'datadog-agent' | null;
  state: 'live' | 'stale' | 'down';
  hot?: 'cpu' | 'mem' | 'io';
  seed: number;
  cores: number;
  memBytes: number;
  /** CPU busy percent: base and daily swing. */
  cpu: [number, number];
  /** Memory in use, fraction. */
  mem: number;
  /** Bytes per second received at the daily peak. */
  net: number;
  /** KiB per second written at the daily peak. */
  io: number;
  mounts: Array<{ mount: string; device: string; sizeBytes: number; used: number; growthPerDay: number }>;
  nic: string;
  disk: string;
  firstSeen: number;
}

const GIB = 2 ** 30;

const PROFILES: Record<Role, { cores: number; memGiB: number; instance: string; cpu: [number, number]; mem: number; net: number; io: number; service: string; team: string }> = {
  web: { cores: 4, memGiB: 16, instance: 'c6i.xlarge', cpu: [12, 24], mem: 0.44, net: 4.2e6, io: 220, service: 'storefront', team: 'web' },
  api: { cores: 8, memGiB: 32, instance: 'm6i.2xlarge', cpu: [16, 26], mem: 0.56, net: 6.5e6, io: 320, service: 'checkout-api', team: 'payments' },
  db: { cores: 16, memGiB: 128, instance: 'r6i.4xlarge', cpu: [20, 16], mem: 0.76, net: 1.4e7, io: 6400, service: 'postgres', team: 'data' },
  cache: { cores: 4, memGiB: 64, instance: 'r6g.2xlarge', cpu: [5, 9], mem: 0.68, net: 2.6e7, io: 48, service: 'redis', team: 'platform' },
  worker: { cores: 8, memGiB: 32, instance: 'c6i.2xlarge', cpu: [18, 12], mem: 0.48, net: 1.3e6, io: 1100, service: 'jobs', team: 'platform' },
};

const LAYOUT: Array<[env: 'prod' | 'staging', region: string, counts: Record<Role, number>]> = [
  ['prod', 'us-east-1', { web: 6, api: 5, db: 2, cache: 2, worker: 4 }],
  ['prod', 'eu-west-1', { web: 3, api: 3, db: 1, cache: 1, worker: 2 }],
  ['staging', 'us-east-1', { web: 2, api: 2, db: 1, cache: 1, worker: 3 }],
];

const SPECIAL: Record<string, Partial<Pick<SimHost, 'state' | 'hot' | 'source'>>> = {
  'prod-api-use1-03': { hot: 'cpu' },
  'prod-db-use1-01': { hot: 'mem' },
  'prod-worker-use1-02': { hot: 'io' },
  'prod-worker-euw1-02': { state: 'stale' },
  'stg-worker-use1-03': { state: 'down' },
  'prod-cache-use1-02': { source: null },
  'stg-cache-use1-01': { source: null },
};

/** Deterministic hash of (seed, n) to [0, 1). */
function rand(seed: number, n: number): number {
  let x = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(n | 0, 0xc2b2ae35);
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return ((x ^ (x >>> 16)) >>> 0) / 4_294_967_296;
}

/** Smooth noise in [-1, 1] that changes over about `period`. */
function wobble(seed: number, t: number, period: number): number {
  const i = Math.floor(t / period);
  const f = t / period - i;
  const k = f * f * (3 - 2 * f);
  return (rand(seed, i) * (1 - k) + rand(seed, i + 1) * k) * 2 - 1;
}

/** Daily traffic curve: 0 around 05:00 UTC, 1 around 17:00 UTC. */
function daily(t: number): number {
  return 0.5 - 0.5 * Math.cos((((t % DAY) / HOUR - 5) / 24) * 2 * Math.PI);
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const ramp = (t: number, from: number, over: number) => clamp((t - from) / over, 0, 1);

/** "m6i.2xlarge" → "m6i.xlarge", "c6i.xlarge" → "c6i.large" (staging runs on smaller instances). */
function halfSize(instance: string): string {
  return instance.replace(/\.(\d*)xlarge$/, (_m, n: string) => (n === '' ? '.large' : n === '2' ? '.xlarge' : `.${Number(n) / 2}xlarge`));
}

function buildFleet(): SimHost[] {
  const fleet: SimHost[] = [];
  let seed = 7;
  for (const [env, region, counts] of LAYOUT) {
    const short = region === 'us-east-1' ? 'use1' : 'euw1';
    let octet = 0;
    for (const role of Object.keys(counts) as Role[]) {
      const p = PROFILES[role];
      for (let i = 1; i <= counts[role]; i++) {
        seed++;
        octet++;
        const name = `${env === 'prod' ? 'prod' : 'stg'}-${role}-${short}-${String(i).padStart(2, '0')}`;
        const special = SPECIAL[name] ?? {};
        const arm = p.instance.startsWith('r6g');
        const az = `${region}${'abc'[(i - 1) % 3]}`;
        const source = 'source' in special ? special.source! : region === 'eu-west-1' && role === 'web' ? 'datadog-agent' : 'opsvorn-agent';
        const cores = env === 'staging' ? Math.max(2, p.cores / 2) : p.cores;
        const memBytes = (env === 'staging' ? p.memGiB / 2 : p.memGiB) * GIB;
        const mounts = [{ mount: '/', device: 'nvme0n1p1', sizeBytes: 100 * GIB, used: 0.24 + rand(seed, 1) * 0.36, growthPerDay: 0.002 }];
        if (role === 'db') mounts.push({ mount: '/var/lib/postgresql', device: 'nvme1n1', sizeBytes: 2048 * GIB, used: special.hot === 'mem' ? 0.905 : 0.58 + rand(seed, 2) * 0.1, growthPerDay: 0.006 });
        fleet.push({
          name,
          role,
          tags: { env, role, region, 'availability-zone': az, service: p.service, team: p.team },
          meta: {
            os: arm ? 'Amazon Linux 2023' : env === 'staging' ? 'Ubuntu 24.04.1 LTS' : 'Ubuntu 22.04.5 LTS',
            platform: 'linux',
            arch: arm ? 'arm64' : 'x64',
            kernel: arm ? '6.1.112-122.189.amzn2023.aarch64' : env === 'staging' ? '6.8.0-1016-aws' : '6.5.0-1024-aws',
            cpuCores: cores,
            cpuModel: arm ? 'AWS Graviton2 (Neoverse-N1)' : 'Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz',
            memoryTotalBytes: memBytes,
            bootTime: new Date(START - Math.round((2 + rand(seed, 3) * 60) * DAY)).toISOString(),
            ips: [`10.${region === 'us-east-1' ? 20 : 40}.${env === 'prod' ? 1 : 9}.${10 + octet}`],
            agentVersion: source === 'datadog-agent' ? '7.59.1' : VERSION,
            cloud: { provider: 'aws', region, instanceType: env === 'staging' ? halfSize(p.instance) : p.instance },
          },
          source,
          state: special.state ?? 'live',
          hot: special.hot,
          seed,
          cores,
          memBytes,
          cpu: env === 'staging' ? [p.cpu[0] * 0.6, p.cpu[1] * 0.5] : p.cpu,
          mem: p.mem + (rand(seed, 4) - 0.5) * 0.1,
          net: p.net * (env === 'staging' ? 0.15 : 0.8 + rand(seed, 5) * 0.4),
          io: p.io * (env === 'staging' ? 0.2 : 0.8 + rand(seed, 6) * 0.4),
          mounts,
          nic: 'ens5',
          disk: 'nvme0n1',
          firstSeen: START - Math.round((3 + rand(seed, 7) * 120) * DAY),
        });
      }
    }
  }
  return fleet;
}

const fleet = buildFleet();

/** When the host's (last) data point is, for data due at `t`. */
const dataTime = (h: SimHost, t: number) => (h.state === 'stale' ? t - STALE_LAG_MS : t);

function cpuBusy(h: SimHost, t: number): number {
  let v = h.cpu[0] + h.cpu[1] * daily(t) + 5 * wobble(h.seed, t, 25 * MINUTE) + 3 * wobble(h.seed + 1, t, 3 * MINUTE) + 3 * (rand(h.seed + 2, Math.floor(t / LIVE_MS)) - 0.5);
  if (h.role === 'worker') {
    // the hourly batch run
    const m = (t % HOUR) / MINUTE;
    if (m < 14) v += 34 * Math.sin((m / 14) * Math.PI);
  }
  if (h.hot === 'cpu') v += 52 * ramp(t, START - 55 * MINUTE, 15 * MINUTE);
  if (h.hot === 'io') v += 18;
  return clamp(v, 0.8, 99.2);
}

interface Reading {
  busy: number;
  user: number;
  system: number;
  iowait: number;
  stolen: number;
  load: [number, number, number];
  memUsed: number;
  cached: number;
  disks: number[];
  rcvd: number;
  sent: number;
  rkb: number;
  wkb: number;
  util: number;
}

function read(h: SimHost, t: number): Reading {
  const busy = cpuBusy(h, t);
  const ioShare = h.hot === 'io' ? 0.42 : h.role === 'db' ? 0.14 : 0.04;
  const stolen = 0.1 + rand(h.seed + 3, Math.floor(t / LIVE_MS)) * 0.4;
  const iowait = busy * ioShare;
  const system = busy * 0.21;
  const user = Math.max(0, busy - iowait - system - stolen);
  const loadFactor = h.hot === 'io' ? 2.8 : 1.05;
  const avgBusy = (minutes: number) => {
    let sum = 0;
    for (let i = 0; i < 5; i++) sum += cpuBusy(h, t - (i * minutes * MINUTE) / 5);
    return sum / 5;
  };
  const load = (pct: number) => Math.max(0.01, (h.cores * pct * loadFactor) / 100 + 0.15 * wobble(h.seed + 4, t, 2 * MINUTE));
  let memUsed = h.mem + 0.05 * daily(t) + 0.02 * wobble(h.seed + 5, t, 40 * MINUTE);
  if (h.role === 'worker') memUsed += 0.14 * ((t % (6 * HOUR)) / (6 * HOUR)); // a slow leak, fixed by the 6-hourly restart
  if (h.hot === 'mem') memUsed = 0.86 + 0.07 * ramp(t, START - 3 * HOUR, 2.5 * HOUR) + 0.01 * wobble(h.seed + 5, t, 10 * MINUTE);
  memUsed = clamp(memUsed, 0.05, 0.985);
  const traffic = 0.3 + 0.7 * daily(t);
  const batch = h.role === 'worker' && (t % HOUR) / MINUTE < 14 ? 3 : 1;
  const rcvd = h.net * traffic * batch * (1 + 0.2 * wobble(h.seed + 6, t, 5 * MINUTE)) * (0.95 + 0.1 * rand(h.seed + 7, Math.floor(t / LIVE_MS)));
  const sent = rcvd * (h.role === 'web' ? 3.4 : h.role === 'db' ? 1.7 : h.role === 'cache' ? 1.15 : 0.85);
  const wkb = h.io * (0.35 + 0.65 * daily(t)) * batch * (h.hot === 'io' ? 7 : 1) * (1 + 0.3 * wobble(h.seed + 8, t, 4 * MINUTE));
  const rkb = wkb * (h.role === 'db' ? 0.65 : 0.3);
  return {
    busy,
    user,
    system,
    iowait,
    stolen,
    load: [load(busy), load(avgBusy(5)), load(avgBusy(15))],
    memUsed: memUsed * h.memBytes,
    cached: Math.min(1 - memUsed, h.role === 'db' ? 0.4 : 0.16) * h.memBytes * 0.85,
    disks: h.mounts.map((m) => clamp(m.used + (m.growthPerDay * (t - START)) / DAY + 0.002 * wobble(h.seed + 9, t, HOUR), 0.01, 0.995)),
    rcvd,
    sent,
    rkb,
    wkb,
    util: clamp((h.hot === 'io' ? 55 : 4) + (35 * wkb) / Math.max(1, h.io * 4), 0, 100),
  };
}

/** One round of samples; `full` adds the metrics nobody charts (left out of the history to keep startup quick). */
function samplesOf(h: SimHost, t: number, full: boolean): MetricSample[] {
  const r = read(h, t);
  const out: MetricSample[] = [];
  const add = (name: string, value: number, unit: string | null, extra?: Record<string, string>, kind: MetricKind = 'gauge') =>
    out.push({ name, kind, timestamp: t, value, tags: extra ? { ...h.tags, ...extra } : h.tags, host: h.name, unit });
  const cpu = (part: string, v: number) => add(`system.cpu.${part}`, v, 'percent');
  cpu('user', r.user);
  cpu('system', r.system);
  cpu('iowait', r.iowait);
  cpu('idle', 100 - r.busy);
  add('system.load.1', r.load[0], null);
  add('system.load.5', r.load[1], null);
  add('system.load.15', r.load[2], null);
  add('system.load.norm.1', r.load[0] / h.cores, null);
  add('system.mem.used', r.memUsed, 'byte');
  add('system.mem.usable', h.memBytes - r.memUsed, 'byte');
  add('system.mem.pct_usable', (h.memBytes - r.memUsed) / h.memBytes, 'fraction');
  h.mounts.forEach((m, i) => add('system.disk.in_use', r.disks[i]!, 'fraction', { device: m.device, mount: m.mount }));
  add('system.net.bytes_rcvd', r.rcvd, 'byte/second', { device: h.nic }, 'rate');
  add('system.net.bytes_sent', r.sent, 'byte/second', { device: h.nic }, 'rate');
  add('system.io.rkb_s', r.rkb, 'kibibyte/second', { device: h.disk });
  add('system.io.wkb_s', r.wkb, 'kibibyte/second', { device: h.disk });
  if (!full) return out;
  cpu('stolen', r.stolen);
  add('system.cpu.num_cores', h.cores, 'core');
  add('system.load.norm.5', r.load[1] / h.cores, null);
  add('system.load.norm.15', r.load[2] / h.cores, null);
  add('system.mem.total', h.memBytes, 'byte');
  add('system.mem.free', Math.max(0, h.memBytes - r.memUsed - r.cached), 'byte');
  add('system.mem.cached', r.cached, 'byte');
  h.mounts.forEach((m, i) => {
    const tags = { device: m.device, mount: m.mount };
    add('system.disk.total', m.sizeBytes, 'byte', tags);
    add('system.disk.used', m.sizeBytes * r.disks[i]!, 'byte', tags);
    add('system.disk.free', m.sizeBytes * (1 - r.disks[i]!), 'byte', tags);
  });
  add('system.net.packets_in.count', Math.round((r.rcvd / 900) * (LIVE_MS / SECOND)), 'packet', { device: h.nic }, 'count');
  add('system.net.packets_out.count', Math.round((r.sent / 1100) * (LIVE_MS / SECOND)), 'packet', { device: h.nic }, 'count');
  add('system.io.r_s', r.rkb / 24, 'operation/second', { device: h.disk });
  add('system.io.w_s', r.wkb / 16, 'operation/second', { device: h.disk });
  add('system.io.util', r.util, 'percent', { device: h.disk });
  add('system.uptime', (t - Date.parse(h.meta.bootTime!)) / SECOND, 'second');
  add('system.processes.count', Math.round(180 + 40 * rand(h.seed, 99) + r.busy), 'process');
  if (h.source === 'opsvorn-agent') add('opsvorn.agent.running', 1, null);
  return out;
}

/**
 * History timestamps on one grid for every host, so sums and averages across hosts line up: 5-minute
 * points for 24 h, 2-minute points for the last 4 h, 30-second points for the last hour and 15-second
 * points (the live cadence) for the last 10 minutes, where the stale host's delayed live data starts.
 * Each host's history stops at its own `end`.
 */
function historyTimes(end: number): number[] {
  const out: number[] = [];
  const tier = (from: number, to: number, step: number) => {
    for (let t = Math.ceil(from / step) * step; t < to && t <= end; t += step) out.push(t);
  };
  tier(START - DAY, START - 4 * HOUR, 5 * MINUTE);
  tier(START - 4 * HOUR, START - HOUR, 2 * MINUTE);
  tier(START - HOUR, START - 10 * MINUTE, 30 * SECOND);
  tier(START - 10 * MINUTE, START + 1, LIVE_MS);
  return out;
}

const report = (h: SimHost, seenAt: number): HostReport => ({ name: h.name, source: h.source!, tags: h.tags, meta: h.meta, seenAt });
const lastSeen = (h: SimHost, now: number) => (h.state === 'down' ? START - DOWN_FOR_MS : dataTime(h, now));

// ------------------------------------------------------------------ Opsvorn

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host,
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
  hostMetrics: !empty,
  hostName: SERVER_HOST,
  hostTags: { env: 'prod', role: 'monitoring', service: 'opsvorn', team: 'platform' },
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app, ctx } = opsvorn;

let cookie = '';
async function api<T = Json>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await app.inject({ method: method as 'GET', url: `/api/v1${url}`, payload: body as Json, headers: cookie ? { cookie } : {} });
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : {}) as T;
}

async function seedFleet(): Promise<number> {
  const reported = fleet.filter((h) => h.source);
  // Two passes: the first sighting sets firstSeenAt (it never moves forward), the second the latest one.
  await recordHosts(ctx, reported.map((h) => report(h, h.firstSeen)), START);
  await recordHosts(ctx, reported.map((h) => report(h, lastSeen(h, START))), START);
  let points = 0;
  for (const h of fleet) {
    const end = lastSeen(h, START);
    const samples = historyTimes(end).flatMap((t) => samplesOf(h, t, false));
    // `now` is the host's own clock, so the stale and down hosts' series look as old as their data.
    const res = await ingestMetrics(ctx, samples, { now: end, maxPastMs: DAY + HOUR });
    if (res.rejected) throw new Error(`history for ${h.name}: ${(res.errors ?? []).join('; ')}`);
    points += res.accepted;
  }
  await api('POST', '/infrastructure/hosts/stg-worker-use1-03/mute', { minutes: null, reason: 'Being decommissioned (INFRA-412)' });
  await api('POST', '/infrastructure/hosts/stg-api-use1-02/mute', { minutes: 240, reason: 'Load test in progress' });
  return points;
}

async function seedSynthetics(): Promise<string> {
  const { token } = await api<{ token: string }>('POST', '/locations', { id: LOCATION_ID, name: LOCATION_NAME, region: 'eu-central-1' });
  const monitor = (body: Json) => api('POST', '/monitors', { type: 'http', ...body });
  const both = [ctx.config.locationId, LOCATION_ID];
  await monitor({ name: 'Storefront home', intervalSeconds: 20, locations: both, tags: ['service:storefront', 'env:prod', 'team:web'], config: { url: `${shopUrl}/`, keyword: 'Acme Shop' } });
  await monitor({ name: 'Checkout API health', intervalSeconds: 15, locations: both, tags: ['service:checkout-api', 'env:prod', 'team:payments'], config: { url: `${shopUrl}/api/checkout/health`, expectedStatus: '200-299' } });
  await monitor({ name: 'Search API', intervalSeconds: 20, degradedThresholdMs: 600, locations: [LOCATION_ID], tags: ['service:search', 'env:prod', 'team:web'], config: { url: `${shopUrl}/api/search?q=boots` } });
  await monitor({ name: 'Inventory API', intervalSeconds: 30, locations: [LOCATION_ID], tags: ['service:inventory', 'env:prod', 'team:platform'], config: { url: `${shopUrl}/api/inventory` } });
  await monitor({ name: 'Payments gateway', intervalSeconds: 20, timeoutMs: 5000, failureThreshold: 2, tags: ['service:payments', 'env:prod', 'team:payments'], config: { url: `${shopUrl}/api/payments/health`, expectedStatus: '200' } });
  return token;
}

let runnerToken = '';
let points = 0;
try {
  const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Dev Admin', email: EMAIL, password: PASSWORD, orgName: 'Acme' } });
  if (setup.statusCode !== 200) throw new Error(`setup failed: ${setup.body}`);
  cookie = String(setup.headers['set-cookie'] ?? '').split(';')[0]!;
  if (!empty) {
    console.log(`  Seeding ${fleet.length} simulated hosts with 24 hours of metrics…`);
    points = await seedFleet();
    runnerToken = await seedSynthetics();
  }
} catch (err) {
  console.error(`Could not seed the dev workspace: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

// Metrics come from the real store. Logs and spans belong to other areas and are not in this
// workspace, so they get per-host counts derived from the simulated fleet.
setTelemetryQueryOverride(async (c, q, range) => {
  if (q.source === 'metrics') return queryStores(c, q, range);
  const keys = (q.groupBy ?? []).filter((k) => k === 'host' || k in fleet[0]!.tags);
  const groups = new Map<string, { group: Record<string, string>; hosts: SimHost[] }>();
  for (const h of fleet) {
    const group = Object.fromEntries(keys.map((k) => [k, k === 'host' ? h.name : (h.tags[k] ?? '')]));
    const key = JSON.stringify(group);
    const g = groups.get(key) ?? groups.set(key, { group, hosts: [] }).get(key)!;
    g.hosts.push(h);
  }
  const perSecond = (h: SimHost, t: number) => (q.source === 'logs' ? 4 : 12) * (h.role === 'db' ? 0.5 : 1) * (0.3 + 0.7 * daily(t)) * (1 + 0.3 * wobble(h.seed + 20, t, 10 * MINUTE));
  const latency = q.measure && q.measure.agg !== 'count';
  const series = [...groups.values()].slice(0, q.limit ?? 10).map(({ group, hosts }) => {
    const points: Point[] = [];
    for (let t = range.from; t < range.to; t += range.step) {
      const up = hosts.filter((h) => h.state === 'live' && t <= Date.now());
      const count = up.reduce((sum, h) => sum + perSecond(h, t) * (range.step / SECOND), 0);
      points.push([t, up.length === 0 ? null : latency ? Math.round(40 + 60 * daily(t) + 15 * wobble(up[0]!.seed + 21, t, 5 * MINUTE)) : Math.round(count)]);
    }
    return { group, label: groupLabel(group) || q.query || '*', points };
  });
  return { series, warnings: [] };
});

try {
  await app.listen({ port, host });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try PORT=${port + 1}.` : `Could not listen on ${host}:${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  process.exit(1);
}
await opsvorn.start();

// ------------------------------------------------------------------ the runner process

let stopping = false;
let runner: ChildProcess | null = null;

function startRunner(token: string): ChildProcess {
  const tsx = createRequire(import.meta.url).resolve('tsx/cli');
  const child = spawn(process.execPath, [tsx, 'src/runner/agent.ts'], {
    cwd: serverDir,
    env: {
      ...process.env,
      OPSVORN_URL: baseUrl,
      OPSVORN_RUNNER_TOKEN: token,
      OPSVORN_RUNNER_CONCURRENCY: '4',
      OPSVORN_RUNNER_HOST_METRICS: 'true',
      OPSVORN_HOSTNAME: RUNNER_HOST,
      OPSVORN_HOST_TAGS: 'env:prod,role:runner,region:eu-central-1,service:synthetics,team:platform',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout!, child.stderr!]) {
    createInterface({ input: stream }).on('line', (line) => {
      // Skip the per-check lines ("Search API: up in 512ms").
      if (!/: (up|down|degraded) in \d+ms/.test(line)) console.log(`  ${line.replace(/^\S+Z /, '')}`);
    });
  }
  child.on('exit', (code, signal) => {
    if (!stopping) console.error(`  The runner process exited (${signal ?? `code ${code}`}).`);
  });
  return child;
}

// ------------------------------------------------------------------ the live loop

let liveTimer: NodeJS.Timeout | null = null;
let liveRun: Promise<void> = Promise.resolve();
let liveFailures = 0;
/** The last live round written. The history ends on this grid point, so live data continues it without a gap. */
let lastTick = Math.floor(START / LIVE_MS) * LIVE_MS;

async function liveTick() {
  const now = Math.floor(Date.now() / LIVE_MS) * LIVE_MS;
  try {
    // Rounds missed while seeding (or while the process was busy) are filled in, up to 10 minutes back.
    for (let t = Math.max(lastTick + LIVE_MS, now - 10 * MINUTE); t <= now; t += LIVE_MS) {
      const current = fleet.filter((h) => h.state === 'live');
      await ingestMetrics(ctx, current.flatMap((h) => samplesOf(h, t, true)));
      await recordHosts(ctx, current.filter((h) => h.source).map((h) => report(h, t)));
      for (const h of fleet.filter((x) => x.state === 'stale')) {
        const at = dataTime(h, t);
        await ingestMetrics(ctx, samplesOf(h, at, true), { now: at });
        await recordHosts(ctx, [report(h, at)]);
      }
      lastTick = t;
    }
    liveFailures = 0;
  } catch (err) {
    if (liveFailures++ % 20 === 0) console.error(`  Live metrics failed: ${errorMessage(err)}`);
  }
}

if (!empty) {
  runner = startRunner(runnerToken);
  liveRun = liveTick();
  liveTimer = setInterval(() => {
    liveRun = liveRun.then(liveTick);
  }, LIVE_MS);
}

console.log(`
  Opsvorn (infrastructure dev) is running at ${baseUrl}/infrastructure

  Sign in:   ${EMAIL} / ${PASSWORD}
${
  empty
    ? '  Empty workspace (DEV_INFRA_EMPTY): no hosts, no collector, no runner.'
    : `  Hosts:     ${fleet.length} simulated (${points.toLocaleString('en-US')} history points), "${SERVER_HOST}" (this server's collector)
             and "${RUNNER_HOST}" (the runner process${runner?.pid ? `, pid ${runner.pid}` : ''}, location "${LOCATION_NAME}")
  Scenarios: hot prod-api-use1-03 (CPU), prod-db-use1-01 (memory, disk), prod-worker-use1-02 (I/O),
             stale prod-worker-euw1-02, down stg-worker-use1-03, metrics-only prod-cache-use1-02
             and stg-cache-use1-01, muted stg-worker-use1-03 and stg-api-use1-02
  Monitors:  5 HTTP checks against ${shopUrl} (from "local" and "${LOCATION_NAME}")`
}

  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  if (liveTimer) clearInterval(liveTimer);
  runner?.kill('SIGTERM');
  await liveRun.catch(() => undefined);
  setTelemetryQueryOverride(null);
  await opsvorn.close().catch(() => undefined);
  shopServer.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('exit', () => runner?.kill('SIGTERM'));
