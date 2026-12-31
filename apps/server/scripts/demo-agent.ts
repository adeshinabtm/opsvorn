// The host agent on every Acme Shop host, shaped the way a compatible Agent sends data: system metrics,
// the kubelet and kube-state-metrics checks, the Postgres, Redis, Elasticsearch and Kafka
// integrations (/api/v2/series), service checks (/api/v1/check_run), infrastructure logs
// (/api/v2/logs) and host metadata. Everything follows the same story as the shop's traces.
import type { HostReport } from '../src/shared/infrastructure';
import { VERSION } from '../src/version';
import { CLUSTER, DAY, ENV, HOSTS, HOUR, MINUTE, REGION, type Host, type Lang, type Pod, type Service, type Shop, type SimSpan, type SimTrace } from './demo-shop';
import { clamp, hash, heapBytes, ramp, seedOf, wobble } from './demo-otel';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
const SECOND = 1000;
export const AGENT_VERSION = VERSION;

const COUNT = 1;
const RATE = 2;
const GAUGE = 3;
type SeriesType = typeof COUNT | typeof RATE | typeof GAUGE;

export interface DdSeries {
  metric: string;
  type: SeriesType;
  points: Array<{ timestamp: number; value: number }>;
  resources: Array<{ name: string; type: string }>;
  tags: string[];
  unit?: string;
}

const round = (v: number) => (Math.abs(v) >= 1000 ? Math.round(v) : Math.round(v * 1000) / 1000);

/** Series points as the Agent's forwarder batches them: one series per (metric, host, tags). */
export class SeriesBatch {
  private series = new Map<string, DdSeries>();

  add(metric: string, host: string | null, tags: string[], tsMs: number, value: number, type: SeriesType = GAUGE, unit?: string): void {
    if (!Number.isFinite(value)) return;
    const key = `${metric}|${host ?? ''}|${tags.join(',')}`;
    let s = this.series.get(key);
    if (!s) {
      s = { metric, type, points: [], resources: host ? [{ name: host, type: 'host' }] : [], tags, ...(unit ? { unit } : {}) };
      this.series.set(key, s);
    }
    s.points.push({ timestamp: Math.floor(tsMs / 1000), value: round(value) });
  }

  get size(): number {
    let n = 0;
    for (const s of this.series.values()) n += s.points.length;
    return n;
  }

  body(): { series: DdSeries[] } {
    return { series: [...this.series.values()] };
  }
}

// ------------------------------------------------------------------ hosts

const TEAM: Record<string, string> = { 'k8s-node': 'platform', database: 'data', cache: 'data', search: 'search', queue: 'data' };
const byName = (name: string) => HOSTS.find((h) => h.name === name)!;

/** Host tags (as configured on the agent and discovered from EC2). */
export function hostTags(h: Host): string[] {
  return [
    `env:${ENV}`,
    `role:${h.role}`,
    `team:${TEAM[h.role] ?? 'platform'}`,
    `region:${REGION}`,
    `availability-zone:${h.zone}`,
    `instance-type:${h.instanceType}`,
    ...(h.cluster ? [`kube_cluster_name:${h.cluster}`] : []),
  ];
}

const tagMap = (tags: string[]) => Object.fromEntries(tags.map((t) => [t.slice(0, t.indexOf(':')), t.slice(t.indexOf(':') + 1)]));
const arm = (h: Host) => h.instanceType.startsWith('r6g');

/** The Agent's host metadata for every host, as recorded in the infrastructure list. */
export function hostReports(shop: Shop, t: number): HostReport[] {
  return HOSTS.map((h) => ({
    name: h.name,
    source: 'opsvorn-agent',
    tags: tagMap(hostTags(h)),
    seenAt: t,
    meta: {
      os: h.cluster ? 'Bottlerocket OS 1.26.2 (aws-k8s-1.31)' : 'Amazon Linux 2023.6.20241121',
      platform: 'linux',
      arch: arm(h) ? 'arm64' : 'x86_64',
      kernel: h.cluster ? '6.1.115' : `6.1.115-126.197.amzn2023.${arm(h) ? 'aarch64' : 'x86_64'}`,
      cpuCores: h.cores,
      cpuModel: arm(h) ? 'AWS Graviton2 (Neoverse-N1)' : 'Intel(R) Xeon(R) Platinum 8375C CPU @ 2.90GHz',
      memoryTotalBytes: h.memBytes,
      bootTime: new Date(shop.story.start - h.uptimeHours * HOUR).toISOString(),
      ips: [h.ip],
      agentVersion: AGENT_VERSION,
      cloud: { provider: 'aws', region: REGION, instanceType: h.instanceType },
    },
  }));
}

// ------------------------------------------------------------------ system metrics

interface Cpu {
  user: number;
  system: number;
  iowait: number;
  stolen: number;
}

/** Inventory row locks of checkout 2.15.0: 0 before the deploy, 1 twenty minutes after. */
const lockLoad = (shop: Shop, t: number) => ramp(t, shop.story.checkoutDeploy, 20 * MINUTE);
const load = (shop: Shop, t: number) => shop.traffic(t) / 2.2;

function cpuOf(shop: Shop, h: Host, t: number): Cpu {
  const traffic = load(shop, t);
  const seed = seedOf(h.name);
  const n = (period: number, k = 0) => wobble(seed + k, t, period);
  let user: number;
  let system: number;
  let iowait = 0.35 + 0.3 * Math.abs(n(5 * MINUTE, 3));
  switch (h.role) {
    case 'k8s-node': {
      user = 11 + 16 * traffic + 3 * n(4 * MINUTE);
      system = 3.5 + 2.5 * traffic + n(6 * MINUTE, 1);
      if (h.name === 'k8s-node-c1') {
        const leak = shop.leak(t);
        // GC thrash before each OOM kill, JVM warm-up right after it, and one of the search pods.
        user += (22 * Math.max(0, leak - 0.7)) / 0.3 + (leak < 0.012 ? 16 : 0) + 4 * (shop.searchFactor(t) - 1);
      }
      if (h.name === 'k8s-node-a2') user += 4 * (shop.searchFactor(t) - 1) + 6 * shop.stripeTimeouts(t);
      break;
    }
    case 'database': {
      const primary = h.name.startsWith('pg-primary');
      const locks = primary ? lockLoad(shop, t) : 0;
      user = (primary ? 14 : 8) + (primary ? 12 : 7) * traffic + 9 * locks * traffic + 2 * n(5 * MINUTE);
      system = 4 + 2 * traffic + 1.5 * locks + 0.5 * n(7 * MINUTE, 1);
      iowait = 1.2 + 0.8 * traffic + 2.6 * locks + 0.6 * Math.abs(n(3 * MINUTE, 2));
      break;
    }
    case 'cache':
      user = 7 + 6 * traffic + n(4 * MINUTE);
      system = 5 + 3 * traffic + 0.5 * n(6 * MINUTE, 1);
      break;
    case 'search': {
      const f = shop.searchFactor(t);
      user = (17 + 12 * traffic) * f + 3 * n(4 * MINUTE);
      system = 4 + 2 * f + 0.5 * n(6 * MINUTE, 1);
      iowait = 1.5 + 1.8 * (f - 1) + 0.4 * Math.abs(n(3 * MINUTE, 2));
      break;
    }
    default:
      user = 9 + 7 * traffic + 2 * n(5 * MINUTE);
      system = 4 + 2 * traffic + 0.5 * n(6 * MINUTE, 1);
      iowait = 0.9 + 0.5 * traffic + 0.3 * Math.abs(n(3 * MINUTE, 2));
  }
  return { user: clamp(user, 0.5, 96), system: clamp(system, 0.2, 30), iowait: clamp(iowait, 0, 25), stolen: 0.04 + 0.12 * Math.abs(n(13 * MINUTE, 4)) };
}

const MEM_USED: Record<string, number> = { 'k8s-node': 0.5, database: 0.3, cache: 0.56, search: 0.64, queue: 0.42 };
const MEM_CACHED: Record<string, number> = { 'k8s-node': 0.17, database: 0.55, cache: 0.06, search: 0.24, queue: 0.4 };

/** order-worker container memory on k8s-node-c1: JVM heap plus native memory, which grows as GC thrashes. */
const leakyWorkerBytes = (leak: number) => heapBytes(leak) + 300 * MIB + 280 * MIB * leak ** 3;

function systemMetrics(shop: Shop, h: Host, t: number, full: boolean, out: SeriesBatch): void {
  const tags = hostTags(h);
  const add = (metric: string, value: number, type: SeriesType = GAUGE, extra: string[] = [], unit?: string) => out.add(metric, h.name, extra.length ? [...tags, ...extra] : tags, t, value, type, unit);
  const seed = seedOf(h.name);
  const n = (period: number, k = 0) => wobble(seed + k, t, period);
  const traffic = load(shop, t);

  const cpu = cpuOf(shop, h, t);
  const busy = cpu.user + cpu.system + cpu.iowait + cpu.stolen;
  add('system.cpu.user', cpu.user, GAUGE, [], 'percent');
  add('system.cpu.system', cpu.system, GAUGE, [], 'percent');
  add('system.cpu.iowait', cpu.iowait, GAUGE, [], 'percent');
  add('system.cpu.idle', Math.max(0, 100 - busy), GAUGE, [], 'percent');

  const load1 = (h.cores * (busy / 100) * 1.1 * (1 + 0.12 * n(90 * SECOND, 5))) / 1;
  const load5 = h.cores * (busy / 100) * 1.08 * (1 + 0.05 * n(6 * MINUTE, 6));
  const load15 = h.cores * (busy / 100) * 1.05 * (1 + 0.03 * n(20 * MINUTE, 7));
  add('system.load.1', load1);
  add('system.load.5', load5);
  add('system.load.15', load15);
  add('system.load.norm.1', load1 / h.cores);

  let used = h.memBytes * (MEM_USED[h.role]! + 0.025 * n(20 * MINUTE, 8));
  if (h.name === 'k8s-node-c1') {
    const leak = shop.leak(t);
    if (leak >= 0.005) used += leakyWorkerBytes(leak) - 790 * MIB;
  }
  const usable = h.memBytes - used;
  add('system.mem.used', used, GAUGE, [], 'byte');
  add('system.mem.usable', usable, GAUGE, [], 'byte');
  add('system.mem.pct_usable', usable / h.memBytes, GAUGE, [], 'fraction');

  const since = (t - (shop.story.start - DAY)) / DAY;
  for (const d of h.disks) {
    const inUse = clamp(d.used + d.growth * since, 0, 0.99);
    const dtags = [`device:${d.device}`, `device_name:${d.device.slice(5)}`];
    add('system.disk.in_use', inUse, GAUGE, dtags, 'fraction');
    if (full) {
      add('system.disk.total', d.bytes / 1024, GAUGE, dtags, 'kibibyte');
      add('system.disk.used', (d.bytes * inUse) / 1024, GAUGE, dtags, 'kibibyte');
      add('system.disk.free', (d.bytes * (1 - inUse)) / 1024, GAUGE, dtags, 'kibibyte');
    }
  }

  const NET: Record<string, [number, number]> = {
    'k8s-node': [1.6e6, 1.9e6],
    database: h.name.startsWith('pg-primary') ? [1.1e6, 2.4e6] : [1.3e6, 0.9e6],
    cache: [3.1e6, 3.4e6],
    search: [0.4e6, 1.2e6 * shop.searchFactor(t)],
    queue: [1.4e6, 2.6e6],
  };
  const [rx, tx] = NET[h.role] ?? [1e6, 1e6];
  const nic = [`device:${h.cluster ? 'eth0' : 'ens5'}`];
  const rcvd = rx * traffic * (1 + 0.1 * n(2 * MINUTE, 9));
  const sent = tx * traffic * (1 + 0.1 * n(2 * MINUTE, 10));
  add('system.net.bytes_rcvd', rcvd, RATE, nic, 'byte');
  add('system.net.bytes_sent', sent, RATE, nic, 'byte');

  const locks = h.name.startsWith('pg-primary') ? lockLoad(shop, t) : 0;
  const f = h.role === 'search' ? shop.searchFactor(t) : 1;
  for (const d of h.disks) {
    const data = d.mount !== '/';
    const base = data ? { database: [800, 5200], search: [2100 * f, 1400], queue: [600, 6400] }[h.role as 'database' | 'search' | 'queue'] ?? [300, 900] : [40, h.cluster ? 450 : 120];
    const rkb = base[0]! * (data ? traffic : 1) * (1 + 0.5 * locks) * (1 + 0.2 * n(MINUTE, 11));
    const wkb = (base[1]! * (data ? traffic : 1) + (data ? 3000 * locks : 0)) * (1 + 0.2 * n(MINUTE, 12));
    const dtags = [`device:${d.device.slice(5)}`];
    add('system.io.rkb_s', Math.max(0, rkb), GAUGE, dtags, 'kibibyte');
    add('system.io.wkb_s', Math.max(0, wkb), GAUGE, dtags, 'kibibyte');
    if (full) {
      add('system.io.r_s', Math.max(0, rkb / 16), GAUGE, dtags);
      add('system.io.w_s', Math.max(0, wkb / 24), GAUGE, dtags);
      add('system.io.util', clamp((data ? 6 + 6 * traffic + 14 * locks + 9 * (f - 1) : 1.5) * (1 + 0.15 * n(MINUTE, 13)), 0, 100), GAUGE, dtags, 'percent');
    }
  }

  if (!full) return;
  add('system.cpu.stolen', cpu.stolen, GAUGE, [], 'percent');
  add('system.cpu.num_cores', h.cores);
  add('system.load.norm.5', load5 / h.cores);
  add('system.load.norm.15', load15 / h.cores);
  const cached = Math.min(usable * 0.9, h.memBytes * MEM_CACHED[h.role]!);
  add('system.mem.total', h.memBytes, GAUGE, [], 'byte');
  add('system.mem.cached', cached, GAUGE, [], 'byte');
  add('system.mem.free', Math.max(h.memBytes * 0.02, usable - cached), GAUGE, [], 'byte');
  add('system.net.packets_in.count', rcvd / 900, RATE, nic, 'packet');
  add('system.net.packets_out.count', sent / 1100, RATE, nic, 'packet');
  add('system.uptime', (t - (shop.story.start - h.uptimeHours * HOUR)) / 1000, GAUGE, [], 'second');
  add('system.processes.count', Math.round((h.cluster ? 380 : 170) + 12 * n(30 * MINUTE, 14)));
}

// ------------------------------------------------------------------ Kubernetes (kubelet and kube-state-metrics)

const POD_CPU: Record<string, number> = { 'web-frontend': 0.21, 'api-gateway': 0.09, catalog: 0.07, search: 0.16, recommendations: 0.12, checkout: 0.26, payments: 0.06, 'order-worker': 0.08 };
const POD_MEM: Record<string, number> = { 'web-frontend': 230, 'api-gateway': 96, catalog: 150, search: 330, recommendations: 270, checkout: 1010, payments: 92, 'order-worker': 790 };
const POD_LIMIT: Record<Lang, number> = { java: 2 * GIB, go: 512 * MIB, python: 768 * MIB, nodejs: 512 * MIB };

/** The replica set is the pod name without its random suffix. */
const replicaSet = (pod: Pod) => pod.name.slice(0, pod.name.lastIndexOf('-'));

export function podTags(svc: Service, pod: Pod, version: string): string[] {
  return [
    `kube_cluster_name:${CLUSTER}`,
    'kube_namespace:shop',
    `kube_deployment:${svc.name}`,
    `kube_replica_set:${replicaSet(pod)}`,
    `pod_name:${pod.name}`,
    `kube_container_name:${svc.name}`,
    `image_name:ghcr.io/acme/${svc.name}`,
    `image_tag:${version}`,
    `service:${svc.name}`,
    `version:${version}`,
    `env:${ENV}`,
  ];
}

const isLeaky = (shop: Shop, svc: Service, pod: Pod) => svc === shop.services.worker && pod === svc.pods[0];

/** OOM kills of the leaky pod since the node booted. */
const restartsAt = (shop: Shop, t: number) => shop.ooms(shop.story.start - 96 * HOUR, t + 1).length;

function kubernetesMetrics(shop: Shop, t: number, out: SeriesBatch): void {
  const traffic = load(shop, t);
  for (const svc of Object.values(shop.services)) {
    const version = shop.versionAt(svc, t);
    let available = svc.pods.length;
    for (const pod of svc.pods) {
      const tags = podTags(svc, pod, version);
      const host = pod.host.name;
      const leaky = isLeaky(shop, svc, pod);
      const leak = shop.leak(t);
      out.add('kubernetes.containers.restarts', host, tags, t, leaky ? restartsAt(shop, t) : 0);
      out.add('kubernetes.memory.limits', host, tags, t, POD_LIMIT[svc.lang], GAUGE, 'byte');
      if (leaky && leak < 0.008) available--;
      // The container is down until the kubelet's back-off ends 40 seconds after the kill.
      if (leaky && leak < 0.005) continue;
      const n = (period: number, k = 0) => wobble(seedOf(pod.name) + k, t, period);
      let cores = POD_CPU[svc.name]! * traffic * (1 + 0.15 * n(3 * MINUTE));
      if (svc === shop.services.search) cores *= shop.searchFactor(t);
      if (svc === shop.services.checkout) cores *= 1 + 0.3 * lockLoad(shop, t);
      if (svc === shop.services.payments) cores += 0.12 * shop.stripeTimeouts(t);
      if (leaky) cores += (0.9 * Math.max(0, leak - 0.7)) / 0.3 + (leak < 0.012 ? 0.8 : 0);
      const mem = leaky ? leakyWorkerBytes(leak) : POD_MEM[svc.name]! * MIB * (1 + 0.06 * n(15 * MINUTE, 1));
      out.add('kubernetes.cpu.usage.total', host, tags, t, Math.max(0.005, cores) * 1e9, GAUGE, 'nanocore');
      out.add('kubernetes.memory.usage', host, tags, t, mem, GAUGE, 'byte');
    }
    const ksm = [`kube_cluster_name:${CLUSTER}`, 'kube_namespace:shop', `kube_deployment:${svc.name}`];
    out.add('kubernetes_state.deployment.replicas_desired', null, ksm, t, svc.pods.length);
    out.add('kubernetes_state.deployment.replicas_available', null, ksm, t, available);
    out.add('kubernetes_state.deployment.replicas_unavailable', null, ksm, t, svc.pods.length - available);
  }
}

// ------------------------------------------------------------------ integrations

function postgresMetrics(shop: Shop, t: number, out: SeriesBatch): void {
  const traffic = load(shop, t);
  const since = (t - (shop.story.start - DAY)) / DAY;
  for (const name of ['pg-primary-1', 'pg-replica-1']) {
    const h = byName(name);
    const primary = name === 'pg-primary-1';
    const locks = primary ? lockLoad(shop, t) : 0;
    const base = [...hostTags(h), 'db:shop', 'port:5432', `replication_role:${primary ? 'master' : 'standby'}`];
    const n = (period: number, k = 0) => wobble(seedOf(name) + 100 + k, t, period);
    const add = (metric: string, value: number, type: SeriesType = GAUGE, extra: string[] = [], unit?: string) => out.add(metric, name, extra.length ? [...base, ...extra] : base, t, Math.max(0, value), type, unit);

    const connections = primary ? 140 + 70 * traffic + 55 * locks * traffic + 6 * n(3 * MINUTE) : 52 + 30 * traffic + 4 * n(3 * MINUTE);
    add('postgresql.connections', connections, GAUGE, [], 'connection');
    add('postgresql.max_connections', 500, GAUGE, [], 'connection');
    add('postgresql.percent_usage_connections', connections / 500, GAUGE, [], 'fraction');
    add('postgresql.commits', primary ? 95 * traffic * (1 + 0.05 * n(MINUTE, 1)) : 1.5, RATE, [], 'transaction');
    add('postgresql.rollbacks', primary ? 0.3 + 0.35 * locks * traffic * (1 + 0.3 * n(MINUTE, 2)) : 0.01, RATE, [], 'transaction');
    add('postgresql.rows_fetched', (primary ? 5200 : 3100) * traffic * (1 + 0.08 * n(MINUTE, 3)), RATE, [], 'row');
    add('postgresql.rows_returned', (primary ? 41000 : 26000) * traffic * (1 + 0.08 * n(MINUTE, 4)), RATE, [], 'row');
    add('postgresql.rows_inserted', primary ? 14 * traffic : 0, RATE, [], 'row');
    add('postgresql.rows_updated', primary ? 22 * traffic * (1 + 0.6 * locks) : 0, RATE, [], 'row');
    add('postgresql.rows_deleted', primary ? 1.2 * traffic : 0, RATE, [], 'row');
    add('postgresql.buffer_hit', (primary ? 52000 : 31000) * traffic * (1 + 0.05 * n(MINUTE, 5)), RATE, [], 'hit');
    add('postgresql.disk_read', ((primary ? 380 : 240) * traffic + 900 * locks) * (1 + 0.15 * n(MINUTE, 6)), RATE, [], 'block');
    add('postgresql.deadlocks', primary ? 0.0015 * locks * Math.max(0, n(2 * MINUTE, 7)) : 0, RATE, [], 'lock');
    add('postgresql.database_size', 1000 * GIB * 0.97 * (0.71 + 0.015 * since), GAUGE, [], 'byte');
    const lock = (mode: string, table: string, value: number) => add('postgresql.locks', value, GAUGE, [`lock_mode:${mode}`, `table:${table}`], 'lock');
    lock('AccessShareLock', 'products', (primary ? 9 : 24) * traffic * (1 + 0.2 * n(MINUTE, 8)));
    lock('AccessShareLock', 'carts', primary ? 6 * traffic * (1 + 0.2 * n(MINUTE, 9)) : 0);
    lock('RowExclusiveLock', 'orders', primary ? 3 * traffic * (1 + 0.3 * n(MINUTE, 10)) : 0);
    lock('RowExclusiveLock', 'payments', primary ? 2 * traffic * (1 + 0.3 * n(MINUTE, 11)) : 0);
    lock('RowShareLock', 'inventory', primary ? 0.4 + 26 * locks * traffic * (1 + 0.3 * n(45 * SECOND, 12)) : 0);
    if (!primary) add('postgresql.replication_delay', 0.012 + 0.01 * Math.abs(n(2 * MINUTE, 13)) + 0.35 * lockLoad(shop, t) * Math.max(0, n(4 * MINUTE, 14)) ** 4, GAUGE, [], 'second');
  }
}

function redisMetrics(shop: Shop, t: number, out: SeriesBatch): void {
  const h = byName('redis-1');
  const traffic = load(shop, t);
  const since = (t - (shop.story.start - DAY)) / DAY;
  const base = [...hostTags(h), 'redis_host:redis-cache.shop.internal', 'redis_port:6379', 'redis_role:master'];
  const n = (period: number, k = 0) => wobble(seedOf(h.name) + 200 + k, t, period);
  const add = (metric: string, value: number, type: SeriesType = GAUGE, extra: string[] = [], unit?: string) => out.add(metric, h.name, extra.length ? [...base, ...extra] : base, t, Math.max(0, value), type, unit);
  add('redis.net.clients', 160 + 12 * n(5 * MINUTE), GAUGE, [], 'connection');
  add('redis.mem.used', 2.1 * GIB + 0.15 * GIB * since + 40 * MIB * n(10 * MINUTE, 1), GAUGE, [], 'byte');
  add('redis.mem.maxmemory', 10 * GIB, GAUGE, [], 'byte');
  add('redis.mem.fragmentation_ratio', 1.08 + 0.02 * n(30 * MINUTE, 2), GAUGE, [], 'fraction');
  add('redis.keys', 1_840_000 + 60_000 * since + 4000 * n(10 * MINUTE, 3), GAUGE, ['redis_db:db0'], 'key');
  add('redis.stats.keyspace_hits', 2600 * traffic * (1 + 0.08 * n(MINUTE, 4)), RATE, [], 'hit');
  add('redis.stats.keyspace_misses', 410 * traffic * (1 + 0.1 * n(MINUTE, 5)), RATE, [], 'miss');
  add('redis.net.instantaneous_ops_per_sec', 3400 * traffic * (1 + 0.08 * n(MINUTE, 6)), GAUGE, [], 'operation');
  add('redis.info.latency_ms', 0.21 + 0.05 * Math.abs(n(2 * MINUTE, 7)), GAUGE, [], 'millisecond');
  add('redis.keys.evicted', 0, RATE, [], 'key');
  add('redis.net.rejected', 0, RATE, [], 'connection');
  add('redis.replication.master_link_down_since_seconds', 0, GAUGE, [], 'second');
}

function elasticsearchMetrics(shop: Shop, t: number, out: SeriesBatch): void {
  const h = byName('es-search-1');
  const traffic = load(shop, t);
  const f = shop.searchFactor(t);
  const since = (t - (shop.story.start - DAY)) / DAY;
  const base = [...hostTags(h), 'elastic_cluster:shop-search', `node_name:${h.name}`];
  const n = (period: number, k = 0) => wobble(seedOf(h.name) + 300 + k, t, period);
  const add = (metric: string, value: number, type: SeriesType = GAUGE, unit?: string) => out.add(metric, h.name, base, t, Math.max(0, value), type, unit);
  const qps = 38 * traffic * (1 + 0.08 * n(MINUTE));
  add('elasticsearch.search.query.total', qps, RATE, 'query');
  add('elasticsearch.search.query.time', qps * 0.19 * f, RATE, 'second');
  add('elasticsearch.thread_pool.search.queue', Math.round(Math.max(0, (f - 1) * 18 + 4 * n(40 * SECOND, 1))), GAUGE, 'task');
  add('elasticsearch.thread_pool.search.active', clamp(3 * traffic * f + n(30 * SECOND, 2), 0, 13), GAUGE, 'thread');
  add('elasticsearch.thread_pool.search.rejected', f > 1.55 ? 0.08 * (f - 1.55) * traffic * Math.max(0, n(MINUTE, 3)) : 0, RATE, 'task');
  const sawtooth = ((t / (3 * MINUTE)) % 1) * 9;
  add('elasticsearch.jvm.mem.heap_in_use', clamp(48 + (22 * (f - 1)) / 0.7 + sawtooth, 0, 99), GAUGE, 'percent');
  add('elasticsearch.jvm.gc.collectors.old.collection_time', 0.002 + 0.06 * (f - 1) * Math.max(0, 0.5 + n(2 * MINUTE, 4)), RATE, 'second');
  add('elasticsearch.docs.count', 1_243_880 + 2400 * since, GAUGE, 'document');
  add('elasticsearch.indexing.index.total', 3.2 * (1 + 0.3 * n(MINUTE, 5)), RATE, 'document');
}

const PARTITIONS = 12;
/** Messages per second on the orders topic (orders plus their item and status events) per unit of traffic. */
const ORDER_EVENTS = 40;

/** Consumer lag of one orders partition: the dead member's partitions stall until the rebalance, then drain. */
function partitionLag(shop: Shop, p: number, t: number): number {
  const rate = (ORDER_EVENTS * load(shop, t)) / PARTITIONS;
  let lag = Math.max(0, 1.5 + 1.5 * wobble(500 + p, t, 30 * SECOND));
  const oom = shop.ooms(t - 6 * MINUTE, t + 1).at(-1);
  if (oom === undefined) return lag;
  const dt = (t - oom) / SECOND;
  if (p < PARTITIONS / 2) lag += dt < 45 ? rate * dt : rate * 45 * Math.max(0, 1 - (dt - 45) / 120);
  if (dt >= 70) lag += dt < 80 ? rate * (dt - 70) : rate * 10 * Math.max(0, 1 - (dt - 80) / 30);
  return lag;
}

function kafkaMetrics(shop: Shop, t: number, out: SeriesBatch): void {
  const h = byName('kafka-1');
  const traffic = load(shop, t);
  const base = [...hostTags(h), 'kafka_cluster:shop-events'];
  const n = (period: number, k = 0) => wobble(seedOf(h.name) + 400 + k, t, period);
  for (let p = 0; p < PARTITIONS; p++) {
    out.add('kafka.consumer_lag', h.name, [...base, 'consumer_group:order-worker', 'topic:orders', `partition:${p}`], t, Math.round(partitionLag(shop, p, t)), GAUGE, 'offset');
  }
  const add = (metric: string, value: number, extra: string[] = [], unit?: string) => out.add(metric, h.name, extra.length ? [...base, ...extra] : base, t, Math.max(0, value), GAUGE, unit);
  add('kafka.messages_in.rate', ORDER_EVENTS * traffic * (1 + 0.06 * n(MINUTE)), ['topic:orders'], 'message');
  add('kafka.messages_in.rate', 72 * traffic * (1 + 0.06 * n(MINUTE, 1)), ['topic:clickstream'], 'message');
  add('kafka.net.bytes_in.rate', 61_000 * traffic * (1 + 0.08 * n(MINUTE, 2)), [], 'byte');
  add('kafka.net.bytes_out.rate', 148_000 * traffic * (1 + 0.08 * n(MINUTE, 3)), [], 'byte');
  add('kafka.request.produce.time.avg', 2.1 + 0.4 * n(2 * MINUTE, 4), [], 'millisecond');
  add('kafka.replication.under_replicated_partitions', 0, [], 'partition');
}

/** Everything the Agents send in one collection interval at `t` (`full` adds the slower system metrics). */
export function agentSeries(shop: Shop, t: number, full: boolean, out = new SeriesBatch()): SeriesBatch {
  for (const h of HOSTS) systemMetrics(shop, h, t, full, out);
  kubernetesMetrics(shop, t, out);
  postgresMetrics(shop, t, out);
  redisMetrics(shop, t, out);
  elasticsearchMetrics(shop, t, out);
  kafkaMetrics(shop, t, out);
  return out;
}

// ------------------------------------------------------------------ service checks

export interface CheckRun {
  check: string;
  host_name: string;
  status: 0 | 1 | 2 | 3;
  timestamp: number;
  tags: string[];
}

export function checkRuns(t: number): CheckRun[] {
  const ts = Math.floor(t / 1000);
  const run = (check: string, h: Host, tags: string[] = []): CheckRun => ({ check, host_name: h.name, status: 0, timestamp: ts, tags: [...hostTags(h), ...tags] });
  return [
    ...HOSTS.map((h) => run('opsvorn.agent.up', h)),
    ...HOSTS.filter((h) => h.cluster).map((h) => run('kubernetes.kubelet.check', h)),
    run('postgres.can_connect', byName('pg-primary-1'), ['db:shop', 'port:5432']),
    run('postgres.can_connect', byName('pg-replica-1'), ['db:shop', 'port:5432']),
    run('redis.can_connect', byName('redis-1'), ['redis_host:redis-cache.shop.internal', 'redis_port:6379']),
    run('elasticsearch.can_connect', byName('es-search-1'), ['elastic_cluster:shop-search']),
    run('kafka.can_connect', byName('kafka-1'), ['kafka_cluster:shop-events']),
  ];
}

// ------------------------------------------------------------------ logs

/** One log event as the Agent forwards it to /api/v2/logs. */
export type DdLog = { timestamp: number; hostname: string; service: string; ddsource: string; status: 'info' | 'warn' | 'error'; message: string; ddtags: string } & Record<string, unknown>;

function infraLog(h: Host, service: string, source: string, ms: number, status: DdLog['status'], message: string, attrs: Record<string, unknown> = {}, extraTags: string[] = []): DdLog {
  return { timestamp: Math.round(ms), hostname: h.name, service, ddsource: source, status, message, ddtags: [...hostTags(h), ...extraTags].join(','), ...attrs };
}

const pidOf = (id: string) => 1000 + (parseInt(id.slice(0, 6), 16) % 60_000);
const traceparent = (s: SimSpan) => `00-${s.traceId}-${s.spanId}-01`;
const correlation = (s: SimSpan) => ({ trace_id: s.traceId, span_id: s.spanId });

/** Database and search engine logs caused by one request (slow statements, lock waits, slowlog). */
export function traceInfraLogs(trace: SimTrace): DdLog[] {
  const out: DdLog[] = [];
  for (const s of trace.spans) {
    const a = s.attrs;
    if (a['db.system'] === 'postgresql') {
      const statement = String(a['db.statement']);
      const h = byName(a['server.address'] === 'pg-replica.shop.internal' ? 'pg-replica-1' : 'pg-primary-1');
      const pid = pidOf(s.spanId);
      const tagged = `${statement} /*traceparent='${traceparent(s)}'*/`;
      const db = { 'db.name': 'shop', 'db.user': 'shop_app', 'postgresql.pid': pid, ...correlation(s) };
      if (statement.includes('FOR UPDATE') && s.durationMs > 1000) {
        out.push(
          infraLog(h, 'postgres', 'postgresql', s.startMs + 1000.05, 'warn', `process ${pid} still waiting for ShareLock on transaction ${8_100_000 + (pid % 90_000)} after 1000.051 ms`, {
            ...db,
            detail: `Process holding the lock: ${pid - 37}. Wait queue: ${pid}.`,
            context: `while locking tuple (${412 + (pid % 30)},${pid % 9}) in relation "inventory"`,
            statement: tagged,
          }),
        );
        out.push(infraLog(h, 'postgres', 'postgresql', s.startMs + s.durationMs, 'info', `duration: ${s.durationMs.toFixed(3)} ms  statement: ${tagged}`, { ...db, duration_ms: Math.round(s.durationMs) }));
      } else if (s.durationMs > 500) {
        out.push(infraLog(h, 'postgres', 'postgresql', s.startMs + s.durationMs, 'info', `duration: ${s.durationMs.toFixed(3)} ms  statement: ${tagged}`, { ...db, duration_ms: Math.round(s.durationMs) }));
      }
    } else if (a['db.system'] === 'elasticsearch' && !s.error && s.durationMs > 500) {
      const h = byName('es-search-1');
      const shard = parseInt(s.spanId.slice(-1), 16) % 5;
      const took = s.durationMs * 0.97;
      const source = JSON.stringify({ size: 24, query: { multi_match: { query: trace.searchTerm ?? '', fields: ['name^3', 'description'] } } });
      out.push(
        infraLog(
          h,
          'elasticsearch',
          'elasticsearch',
          s.startMs + s.durationMs,
          'warn',
          `[${h.name}] [products][${shard}] took[${took.toFixed(1)}ms], took_millis[${Math.round(took)}], total_hits[${1000 + (parseInt(s.spanId.slice(0, 4), 16) % 4000)} hits], search_type[QUERY_THEN_FETCH], total_shards[5], source[${source}], id[${traceparent(s)}]`,
          { 'elasticsearch.index': 'products', 'elasticsearch.shard': shard, took_millis: Math.round(took), logger: 'index.search.slowlog.query', ...correlation(s) },
          ['elastic_cluster:shop-search'],
        ),
      );
    }
  }
  return out;
}

/** Logs that follow the clock: OOM kills and the rebalance they cause, checkpoints, snapshots, GC. */
export function timedInfraLogs(shop: Shop, from: number, to: number): DdLog[] {
  const out: DdLog[] = [];
  const push = (l: DdLog) => {
    if (l.timestamp >= from && l.timestamp < to) out.push(l);
  };
  const c1 = byName('k8s-node-c1');
  const kafka = byName('kafka-1');
  const worker = shop.services.worker;
  const pod = worker.pods[0]!;
  const period = 2 * HOUR + 10 * MINUTE;
  for (const oom of shop.ooms(from - 2 * MINUTE, to)) {
    const k = Math.round((oom - shop.story.oomPhase) / period);
    const pid = 20_000 + Math.floor(hash(11, k) * 40_000);
    const member = `consumer-order-worker-1-${Math.floor(hash(12, k) * 0xffffffff).toString(16).padStart(8, '0')}-${Math.floor(hash(13, k) * 0xffff).toString(16).padStart(4, '0')}`;
    const gen = 600 + 2 * k;
    const version = shop.versionAt(worker, oom);
    const kube = podTags(worker, pod, version).filter((t) => t.startsWith('kube_') || t.startsWith('pod_name:'));
    const restarts = restartsAt(shop, oom);
    push(infraLog(c1, 'kernel', 'kernel', oom, 'error', `Memory cgroup out of memory: Killed process ${pid} (java) total-vm:5321484kB, anon-rss:2061412kB, file-rss:21844kB, shmem-rss:0kB, UID:1000 pgtables:4560kB oom_score_adj:985`, { pid }, kube));
    push(infraLog(c1, 'kubelet', 'kubelet', oom + 1 * SECOND, 'warn', `"Container exited" containerName="order-worker" pod="shop/${pod.name}" exitCode=137 reason="OOMKilled" restartCount=${restarts}`, { exit_code: 137, reason: 'OOMKilled' }, kube));
    push(infraLog(c1, 'kubelet', 'kubelet', oom + 2 * SECOND, 'warn', `"Error syncing pod, skipping" err="failed to \\"StartContainer\\" for \\"order-worker\\" with CrashLoopBackOff: \\"back-off 40s restarting failed container=order-worker pod=${pod.name}_shop\\"" pod="shop/${pod.name}"`, { reason: 'CrashLoopBackOff' }, kube));
    push(infraLog(c1, 'kubelet', 'kubelet', oom + 40 * SECOND, 'info', `"Started container" containerName="order-worker" pod="shop/${pod.name}" image="ghcr.io/acme/order-worker:${version}"`, {}, kube));
    const group = ['consumer_group:order-worker'];
    push(infraLog(kafka, 'kafka', 'kafka', oom + 10 * SECOND, 'warn', `[GroupCoordinator 1]: Member ${member} in group order-worker has failed, removing it from the group`, { 'kafka.consumer_group': 'order-worker' }, group));
    push(infraLog(kafka, 'kafka', 'kafka', oom + 10 * SECOND + 3, 'info', `[GroupCoordinator 1]: Preparing to rebalance group order-worker in state PreparingRebalance with old generation ${gen - 1} (__consumer_offsets-17) (reason: removing member ${member} on heartbeat expiration)`, { 'kafka.consumer_group': 'order-worker' }, group));
    push(infraLog(kafka, 'kafka', 'kafka', oom + 45 * SECOND, 'info', `[GroupCoordinator 1]: Stabilized group order-worker generation ${gen} (__consumer_offsets-17) with 1 members`, { 'kafka.consumer_group': 'order-worker' }, group));
    push(infraLog(kafka, 'kafka', 'kafka', oom + 70 * SECOND, 'info', `[GroupCoordinator 1]: Stabilized group order-worker generation ${gen + 1} (__consumer_offsets-17) with 2 members`, { 'kafka.consumer_group': 'order-worker' }, group));
  }

  // New pods pulling the images of each deploy.
  for (const svc of Object.values(shop.services)) {
    for (const [at, version] of svc.versions.slice(1)) {
      svc.pods.forEach((p, i) => {
        const start = at + i * 25 * SECOND;
        const kube = podTags(svc, p, version).filter((t) => t.startsWith('kube_') || t.startsWith('pod_name:'));
        const h = p.host;
        push(infraLog(h, 'kubelet', 'kubelet', start, 'info', `"Pulling image" image="ghcr.io/acme/${svc.name}:${version}" pod="shop/${p.name}"`, {}, kube));
        push(infraLog(h, 'kubelet', 'kubelet', start + 4200, 'info', `"Successfully pulled image" image="ghcr.io/acme/${svc.name}:${version}" pod="shop/${p.name}" duration="4.2s"`, {}, kube));
        push(infraLog(h, 'kubelet', 'kubelet', start + 4500, 'info', `"Started container" containerName="${svc.name}" pod="shop/${p.name}" image="ghcr.io/acme/${svc.name}:${version}"`, {}, kube));
      });
    }
  }

  const pg = byName('pg-primary-1');
  for (let t = Math.ceil(from / (5 * MINUTE)) * 5 * MINUTE; t < to; t += 5 * MINUTE) {
    const traffic = load(shop, t);
    const buffers = Math.round((2200 + 900 * lockLoad(shop, t)) * traffic * (1 + 0.2 * wobble(77, t, 20 * MINUTE)));
    push(infraLog(pg, 'postgres', 'postgresql', t, 'info', `checkpoint complete: wrote ${buffers} buffers (${((buffers / 131072) * 100).toFixed(1)}%); 0 WAL file(s) added, 0 removed, 3 recycled; write=269.912 s, sync=0.009 s, total=269.981 s; sync files=61, longest=0.003 s, average=0.001 s; distance=${buffers * 17} kB, estimate=${buffers * 18} kB`));
  }

  const redis = byName('redis-1');
  for (let t = Math.ceil((from - MINUTE) / (5 * MINUTE)) * 5 * MINUTE + MINUTE; t < to; t += 5 * MINUTE) {
    const pid = 30_000 + Math.floor(hash(21, t / MINUTE) * 9000);
    push(infraLog(redis, 'redis', 'redis', t, 'info', `Background saving started by pid ${pid}`, { pid }));
    push(infraLog(redis, 'redis', 'redis', t + 1600, 'info', 'DB saved on disk', { pid }));
    push(infraLog(redis, 'redis', 'redis', t + 1700, 'info', 'Background saving terminated with success', { pid }));
  }

  const es = byName('es-search-1');
  for (let t = Math.ceil(from / (2 * MINUTE)) * 2 * MINUTE; t < to; t += 2 * MINUTE) {
    const f = shop.searchFactor(t);
    if (f <= 1.4) continue;
    const at = t + Math.floor(hash(31, t / MINUTE) * 90 * SECOND);
    const spent = Math.round(250 + 500 * (f - 1.4) + 120 * hash(32, t / MINUTE));
    push(infraLog(es, 'elasticsearch', 'elasticsearch', at, 'warn', `[${es.name}] [gc][${Math.floor((at - shop.story.start) / 1000) + 99_000}] overhead, spent [${spent}ms] collecting in the last [1s]`, { logger: 'o.e.m.j.JvmGcMonitorService', gc_ms: spent }, ['elastic_cluster:shop-search']));
  }
  return out.sort((a, b) => a.timestamp - b.timestamp);
}
