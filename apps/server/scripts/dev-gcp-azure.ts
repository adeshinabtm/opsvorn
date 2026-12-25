/**
 * Opsvorn with Google Cloud and Azure telemetry, for local development and screenshots.
 *
 * Starts Opsvorn in memory on PORT next to two local stand-ins for the Google Cloud and Azure APIs,
 * sends 70 minutes of history through the real intake endpoints, then keeps the traffic going:
 *
 *  - Google Cloud logs through the Pub/Sub push intake (POST /gcp/logs): Cloud Run request logs
 *    with traces, GKE container logs and Kubernetes events, Compute Engine syslog, Cloud SQL logs
 *    and Cloud Audit Logs (Cloud Run deploys, a rollback, a deleted firewall rule, a preempted
 *    Spot VM);
 *  - Cloud Build and Cloud Deploy notifications (POST /gcp/events);
 *  - Azure resource logs the way the Event Hub forwarder sends them (POST /azure/logs): App Service
 *    HTTP and console logs, Functions logs, Application Insights requests, dependencies,
 *    exceptions and traces, AKS container logs, SQL deadlocks and the Activity Log (a config
 *    change, a slot swap, a deallocated VM);
 *  - an Event Grid resource write (POST /azure/eventgrid);
 *  - Cloud Monitoring and Azure Monitor alerts through service integration keys;
 *  - a Google Cloud project and an Azure subscription under Data sources → Cloud, whose metrics
 *    and VMs the pollers read from the stand-ins every minute.
 *
 * The story: checkout's release checkout-00043-qan fails payments until sam rolls it back,
 * shop-api slows down while its Redis cache times out, and right now orders-db is out of
 * connections while api-vm-1 runs hot. Both of those have open alerts that resolve about six
 * minutes after start. With live traffic on, payment timeouts and Redis trouble come back every
 * twenty minutes, and a release ships every twelve.
 *
 *   pnpm --filter @opsvorn/server exec tsx scripts/dev-gcp-azure.ts
 *
 * Environment:
 *   PORT=4007           where Opsvorn listens
 *   GCP_AZURE_LIVE=0    no new traffic after the history (the pollers keep running)
 *   GCP_AZURE_SEED=7    seed of the random traffic
 *
 * Sign in as dev@example.com / opsvorn-dev-pass. Nothing is written to disk.
 */
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createOpsvorn } from '../src/app';
import { errorMessage } from '../src/lib/util';
import { markCloudAccount } from '../src/telemetry/cloud/accounts';
import { type FakeReply, type FakeRequest, fakeCloud } from '../test/cloud-fake';

type Json = Record<string, unknown>;

const EMAIL = 'dev@example.com';
const PASSWORD = 'opsvorn-dev-pass';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const port = Number(process.env.PORT?.trim() || 4007);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`PORT must be a number between 1 and 65535 (got "${process.env.PORT}")`);
  process.exit(1);
}
const LIVE = process.env.GCP_AZURE_LIVE?.trim() !== '0';
const baseUrl = `http://localhost:${port}`;
const localUrl = `http://127.0.0.1:${port}`;

// The cloud accounts point at the local stand-ins, and pushes arrive without a Google ID token.
process.env.OPSVORN_CLOUD_ENDPOINT_OVERRIDE = '1';
delete process.env.OPSVORN_GCP_PUSH_AUDIENCE;
delete process.env.OPSVORN_GCP_PUSH_SERVICE_ACCOUNT;

// ------------------------------------------------------------------ randomness

let seedState = Number(process.env.GCP_AZURE_SEED || 7) >>> 0 || 7;
/** mulberry32: the same seed gives the same history. */
function rand(): number {
  seedState = (seedState + 0x6d2b79f5) >>> 0;
  let t = seedState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
}
const between = (lo: number, hi: number) => lo + rand() * (hi - lo);
const int = (lo: number, hi: number) => Math.floor(between(lo, hi + 1));
const chance = (p: number) => rand() < p;
const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
function hex(bytes: number): string {
  let s = '';
  for (let i = 0; i < bytes; i++) s += Math.floor(rand() * 256).toString(16).padStart(2, '0');
  return s;
}
function guid(): string {
  const h = hex(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[Math.floor(rand() * 4)]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
/** A log-normal value around `typical`: most near it, a few far above. */
function skew(typical: number, spread = 0.35): number {
  const g = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
  return typical * Math.exp(spread * g);
}
function weighted<T extends { weight: number }>(list: readonly T[]): T {
  let r = rand() * list.reduce((sum, x) => sum + x.weight, 0);
  for (const x of list) {
    r -= x.weight;
    if (r < 0) return x;
  }
  return list[list.length - 1]!;
}

// Metric values are functions of time so every poll of a minute sees the same numbers.
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}
const minuteOf = (t: number) => Math.floor(t / MINUTE) * MINUTE;
const noise = (key: string, t: number) => hash(`${key}@${minuteOf(t)}`) / 4_294_967_296;
/** A slow 90-minute wave around `base`, plus per-minute jitter. */
const wave = (key: string, t: number, base: number, swing: number, jitter = 0) =>
  base + swing * Math.sin((2 * Math.PI * t) / (90 * MINUTE) + (hash(key) % 628) / 100) + jitter * (2 * noise(key, t) - 1);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round = (v: number, digits = 3) => Math.round(v * 10 ** digits) / 10 ** digits;
const iso = (t: number) => new Date(t).toISOString();

// ------------------------------------------------------------------ the story

const START = Date.now();
const HISTORY = 70 * MINUTE;
const ago = (minutes: number) => START - minutes * MINUTE;

interface Window {
  from: number;
  to: number;
}
const within = (w: Window, t: number) => t >= w.from && t < w.to;
const inAny = (list: Window[], t: number) => list.some((w) => within(w, t));

/** checkout-00043-qan rejects some currencies until it is rolled back. */
const BAD_RELEASE: Window = { from: ago(37), to: ago(22) };
/** shop-api's Redis cache times out. */
const REDIS_SLOW: Window = { from: ago(18), to: ago(9) };
/** api-vm-1 runs hot. */
const VM_HOT: Window = { from: ago(7), to: ago(-3) };
/** orders-db runs out of connections and cart's pods fail their probes. */
const ORDERS_DB: Window = { from: ago(6), to: ago(-3) };
const PREEMPTED_AT = ago(50);
const REPORT_VM_OFF = ago(25) + 90 * SECOND;
/** Live trouble, five minutes every twenty: payment provider timeouts, then Redis timeouts. */
const PAYMENT_TIMEOUTS: Window[] = [];
const REDIS_TROUBLE: Window[] = [REDIS_SLOW];
if (LIVE) {
  for (let k = 0; k < 72; k++) {
    PAYMENT_TIMEOUTS.push({ from: START + (10 + 20 * k) * MINUTE, to: START + (15 + 20 * k) * MINUTE });
    REDIS_TROUBLE.push({ from: START + (20 + 20 * k) * MINUTE, to: START + (25 + 20 * k) * MINUTE });
  }
}

// ------------------------------------------------------------------ scheduler

interface Stream {
  next: number;
  gap: () => number;
  emit: (t: number) => void;
}
const streams: Stream[] = [];
const oneOffs: { at: number; run: () => void }[] = [];

/** Calls `emit` about every `mean` ms (Poisson arrivals), or exactly every `mean` ms when fixed. */
function every(mean: number, emit: (t: number) => void, fixed = false): void {
  const gap = fixed ? () => mean : () => Math.max(100, -Math.log(1 - rand()) * mean);
  streams.push({ next: START - HISTORY + (fixed ? mean * rand() : gap()), gap, emit });
}
function at(t: number, run: () => void): void {
  oneOffs.push({ at: t, run });
}

/** Runs everything due by `until` in time order. Streams stop at START unless live. */
function runUntil(until: number): void {
  const streamsUntil = LIVE ? until : Math.min(until, START);
  for (;;) {
    let stream: Stream | undefined;
    for (const s of streams) if (s.next <= streamsUntil && (!stream || s.next < stream.next)) stream = s;
    let first = -1;
    for (let i = 0; i < oneOffs.length; i++) {
      if (oneOffs[i]!.at <= until && (first < 0 || oneOffs[i]!.at < oneOffs[first]!.at)) first = i;
    }
    if (first >= 0 && (!stream || oneOffs[first]!.at <= stream.next)) {
      oneOffs.splice(first, 1)[0]!.run();
      continue;
    }
    if (!stream) return;
    const t = stream.next;
    stream.next = t + stream.gap();
    stream.emit(t);
  }
}

// ------------------------------------------------------------------ per-minute stats behind the metrics

type PerMinute<T> = Map<number, Map<string, T>>;
function cell<T>(store: PerMinute<T>, t: number, key: string, init: () => T): T {
  const minute = minuteOf(t);
  let row = store.get(minute);
  if (!row) store.set(minute, (row = new Map()));
  let c = row.get(key);
  if (c === undefined) row.set(key, (c = init()));
  return c;
}

/** Cloud Run requests by minute and service|revision|code. */
interface RunCell {
  service: string;
  revision: string;
  code: number;
  count: number;
  sum: number;
  buckets: number[];
}
const RUN_BOUNDS = [0, 25, 50, 100, 200, 400, 800, 1600, 3200, 6400];
const runStats: PerMinute<RunCell> = new Map();
function recordRun(t: number, service: string, revision: string, code: number, ms: number): void {
  const c = cell(runStats, t, `${service}|${revision}|${code}`, () => ({ service, revision, code, count: 0, sum: 0, buckets: new Array<number>(RUN_BOUNDS.length + 1).fill(0) }));
  c.count++;
  c.sum += ms;
  let i = 0;
  while (i < RUN_BOUNDS.length && ms >= RUN_BOUNDS[i]!) i++;
  c.buckets[i]!++;
}

/** App Service requests by minute and site. */
interface SiteCell {
  requests: number;
  ok: number;
  client: number;
  server: number;
  sum: number;
  min: number;
  max: number;
  executions: number;
}
const siteStats: PerMinute<SiteCell> = new Map();
const newSite = (): SiteCell => ({ requests: 0, ok: 0, client: 0, server: 0, sum: 0, min: Infinity, max: 0, executions: 0 });
function recordSite(t: number, site: string, status: number, ms: number): void {
  const c = cell(siteStats, t, site, newSite);
  c.requests++;
  if (status >= 500) c.server++;
  else if (status >= 400) c.client++;
  else c.ok++;
  c.sum += ms;
  c.min = Math.min(c.min, ms);
  c.max = Math.max(c.max, ms);
}

/** Plain counters by minute: Redis hits and misses, orders, deadlocks. */
const counters: PerMinute<number> = new Map();
const bump = (t: number, key: string, n = 1) => {
  const row = counters.get(minuteOf(t)) ?? new Map<string, number>();
  counters.set(minuteOf(t), row.set(key, (row.get(key) ?? 0) + n));
};
const counted = (minute: number, key: string) => counters.get(minute)?.get(key) ?? 0;

function prune(before: number): void {
  for (const store of [runStats, siteStats, counters] as PerMinute<unknown>[]) {
    for (const minute of store.keys()) if (minute < before) store.delete(minute);
  }
}

// ------------------------------------------------------------------ Google Cloud stand-in

const PROJECT = 'shop-prod';
const PROJECT_NUMBER = '1201';
const REGION = 'us-central1';
const GCP_READER = `opsvorn-reader@${PROJECT}.iam.gserviceaccount.com`;
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const KEY_FILE = JSON.stringify({
  type: 'service_account',
  project_id: PROJECT,
  private_key_id: hex(20),
  private_key: privateKey,
  client_email: GCP_READER,
  client_id: '104928374651029384756',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token',
});

/** Cloud Run revisions by service, oldest first; live releases add catalog revisions. */
const revisions: Record<string, { at: number; name: string; image: string }[]> = {
  checkout: [
    { at: -Infinity, name: 'checkout-00042-abc', image: 'e81d3c0' },
    { at: BAD_RELEASE.from, name: 'checkout-00043-qan', image: '7b2f9a1' },
    { at: BAD_RELEASE.to, name: 'checkout-00044-wuv', image: 'e81d3c0' },
  ],
  catalog: [{ at: -Infinity, name: 'catalog-00016-hiv', image: '3c9e2d4' }],
};
function revisionAt(service: string, t: number) {
  const list = revisions[service]!;
  let found = list[0]!;
  for (const r of list) if (r.at <= t) found = r;
  return found;
}

interface GceVm {
  id: string;
  name: string;
  zone: string;
  machine: string;
  ip: string;
  nat?: string;
  labels: Record<string, string>;
  license: string;
  cpu: number;
  spot?: boolean;
}
const DEBIAN = 'https://www.googleapis.com/compute/v1/projects/debian-cloud/global/licenses/debian-12-bookworm';
const COS = 'https://www.googleapis.com/compute/v1/projects/cos-cloud/global/licenses/cos';
const GKE_NODE = 'gke-shop-default-pool-8c1f2a9e-x7kq';
const GCE_VMS: GceVm[] = [
  { id: '4790123001', name: 'web-1', zone: 'us-central1-a', machine: 'n2-standard-4', ip: '10.128.0.11', nat: '34.30.17.21', labels: { env: 'prod', team: 'storefront' }, license: DEBIAN, cpu: 0.34 },
  { id: '4790123002', name: 'web-2', zone: 'us-central1-b', machine: 'n2-standard-4', ip: '10.128.0.12', nat: '34.30.17.22', labels: { env: 'prod', team: 'storefront' }, license: DEBIAN, cpu: 0.29 },
  {
    id: '4790123010',
    name: GKE_NODE,
    zone: 'us-central1-c',
    machine: 'e2-standard-4',
    ip: '10.128.0.31',
    labels: { 'goog-gke-node': '', 'goog-k8s-cluster-name': 'shop', 'goog-k8s-node-pool-name': 'default-pool' },
    license: COS,
    cpu: 0.46,
  },
  { id: '4790123020', name: 'batch-spot-1', zone: 'us-central1-f', machine: 'e2-highmem-8', ip: '10.128.0.41', labels: { env: 'prod', team: 'data' }, license: DEBIAN, cpu: 0.82, spot: true },
];
const gceRunning = (vm: GceVm, t: number) => !vm.spot || t < PREEMPTED_AT;

function gceInstance(vm: GceVm): Json {
  const zoneUrl = `https://www.googleapis.com/compute/v1/projects/${PROJECT}/zones/${vm.zone}`;
  const running = gceRunning(vm, Date.now());
  return {
    kind: 'compute#instance',
    id: vm.id,
    creationTimestamp: iso(START - 40 * 24 * HOUR),
    name: vm.name,
    zone: zoneUrl,
    machineType: `${zoneUrl}/machineTypes/${vm.machine}`,
    status: running ? 'RUNNING' : 'TERMINATED',
    cpuPlatform: vm.machine.startsWith('n2') ? 'Intel Cascade Lake' : 'AMD Rome',
    labels: vm.labels,
    networkInterfaces: [
      {
        name: 'nic0',
        network: `https://www.googleapis.com/compute/v1/projects/${PROJECT}/global/networks/default`,
        networkIP: vm.ip,
        ...(vm.nat && { accessConfigs: [{ kind: 'compute#accessConfig', type: 'ONE_TO_ONE_NAT', name: 'External NAT', natIP: vm.nat }] }),
      },
    ],
    disks: [{ kind: 'compute#attachedDisk', boot: true, deviceName: vm.name, licenses: [vm.license] }],
    scheduling: vm.spot ? { provisioningModel: 'SPOT', preemptible: true, instanceTerminationAction: 'STOP' } : { provisioningModel: 'STANDARD', automaticRestart: true },
    lastStartTimestamp: iso(vm.spot ? START - 5 * HOUR : START - 9 * 24 * HOUR),
    ...(!running && { lastStopTimestamp: iso(PREEMPTED_AT) }),
    selfLink: `${zoneUrl}/instances/${vm.name}`,
  };
}

function gceList(): Json {
  const items: Record<string, Json> = {};
  for (const vm of GCE_VMS) ((items[`zones/${vm.zone}`] ??= { instances: [] }).instances as Json[]).push(gceInstance(vm));
  items['zones/europe-west1-b'] = { warning: { code: 'NO_RESULTS_ON_PAGE', message: "There are no results for scope 'zones/europe-west1-b' on this page." } };
  return { kind: 'compute#instanceAggregatedList', id: `projects/${PROJECT}/aggregated/instances`, items };
}

/** A series of the stand-in; `value` gets the start of the minute a point covers. */
interface GcpSeries {
  labels: Record<string, string>;
  resource: { type: string; labels: Record<string, string> };
  userLabels?: Record<string, string>;
  value: (minute: number) => Json | null;
}
interface GcpMetric {
  type: string;
  kind: 'GAUGE' | 'DELTA' | 'CUMULATIVE';
  valueType: 'DOUBLE' | 'INT64' | 'DISTRIBUTION';
  unit: string;
  display: string;
  description: string;
  /** Seconds before Cloud Monitoring has a minute's data. */
  delay: number;
  series: (from: number, to: number) => GcpSeries[];
}
const double = (v: number) => ({ doubleValue: round(v, 4) });
const int64 = (v: number) => ({ int64Value: String(Math.max(0, Math.round(v))) });

const gceResource = (vm: GceVm) => ({ type: 'gce_instance', labels: { project_id: PROJECT, instance_id: vm.id, zone: vm.zone } });
const gceSeries = (value: (vm: GceVm, minute: number) => Json): GcpSeries[] =>
  GCE_VMS.map((vm) => ({
    labels: { instance_name: vm.name },
    resource: gceResource(vm),
    userLabels: vm.labels,
    value: (m) => (gceRunning(vm, m) ? value(vm, m) : null),
  }));

const runResource = (service: string, revision: string) => ({
  type: 'cloud_run_revision',
  labels: { project_id: PROJECT, service_name: service, revision_name: revision, location: REGION, configuration_name: service },
});
/** Cloud Run series from the requests of [from, to): one per key, a point per minute with requests. */
function runSeries(from: number, to: number, keyOf: (c: RunCell) => string, labelsOf: (c: RunCell) => Record<string, string>, value: (cells: RunCell[]) => Json): GcpSeries[] {
  const seen = new Map<string, RunCell>();
  for (let m = minuteOf(from); m < to; m += MINUTE) for (const c of runStats.get(m)?.values() ?? []) if (!seen.has(keyOf(c))) seen.set(keyOf(c), c);
  return [...seen].map(([key, first]) => ({
    labels: labelsOf(first),
    resource: runResource(first.service, first.revision),
    value: (m) => {
      const cells = [...(runStats.get(m)?.values() ?? [])].filter((c) => keyOf(c) === key);
      return cells.length ? value(cells) : null;
    },
  }));
}
function distribution(cells: RunCell[]): Json {
  const count = cells.reduce((n, c) => n + c.count, 0);
  const sum = cells.reduce((n, c) => n + c.sum, 0);
  const buckets = RUN_BOUNDS.map(() => 0).concat(0);
  for (const c of cells) c.buckets.forEach((n, i) => (buckets[i]! += n));
  return { distributionValue: { count: String(count), mean: round(sum / count), bucketOptions: { explicitBuckets: { bounds: RUN_BOUNDS } }, bucketCounts: buckets.map(String) } };
}

interface Pod {
  pod: string;
  app: string;
  version: string;
  cpu: number;
  memory: number;
}
const PODS: Pod[] = [
  { pod: 'cart-7d9f8b6c5-2xkqp', app: 'cart', version: '1.14.2', cpu: 0.42, memory: 310e6 },
  { pod: 'cart-7d9f8b6c5-h8w4n', app: 'cart', version: '1.14.2', cpu: 0.38, memory: 296e6 },
  { pod: 'recommendations-5c8d7f9b4-m2r7t', app: 'recommendations', version: '0.9.0', cpu: 0.55, memory: 820e6 },
];
/** cart-…-2xkqp fails its liveness probe twice while orders-db is out of connections. */
const CART_RESTARTS = [ORDERS_DB.from + 2 * MINUTE, ORDERS_DB.from + 5 * MINUTE];
const podSeries = (value: (pod: Pod, minute: number) => Json | null, labels: Record<string, string> = {}): GcpSeries[] =>
  PODS.map((p) => ({
    labels,
    resource: {
      type: 'k8s_container',
      labels: { project_id: PROJECT, location: REGION, cluster_name: 'shop', namespace_name: 'shop', pod_name: p.pod, container_name: p.app },
    },
    value: (m) => value(p, m),
  }));
const cartTrouble = (p: Pod, m: number) => p.app === 'cart' && within(ORDERS_DB, m);

const SQL_RESOURCE = { type: 'cloudsql_database', labels: { project_id: PROJECT, database_id: `${PROJECT}:orders-db`, region: REGION } };
const SUBSCRIPTION_RESOURCE = { type: 'pubsub_subscription', labels: { project_id: PROJECT, subscription_id: 'order-events-sub' } };
const sinceIncident = (m: number) => (within(ORDERS_DB, m) ? (m - ORDERS_DB.from) / MINUTE + 1 : 0);

const GCP_METRICS: GcpMetric[] = [
  {
    type: 'compute.googleapis.com/instance/cpu/utilization',
    kind: 'GAUGE',
    valueType: 'DOUBLE',
    unit: '10^2.%',
    display: 'CPU utilization',
    description: 'Fractional utilization of allocated CPU on this instance.',
    delay: 240,
    series: () => gceSeries((vm, m) => double(clamp(wave(`${vm.name}-cpu`, m, vm.cpu, 0.08, 0.05), 0.01, 0.99))),
  },
  {
    type: 'compute.googleapis.com/instance/network/received_bytes_count',
    kind: 'DELTA',
    valueType: 'INT64',
    unit: 'By',
    display: 'Received bytes',
    description: 'Count of bytes received from the network.',
    delay: 240,
    series: () => gceSeries((vm, m) => int64(wave(`${vm.name}-rx`, m, 3.2e7, 9e6, 5e6))),
  },
  {
    type: 'compute.googleapis.com/instance/network/sent_bytes_count',
    kind: 'DELTA',
    valueType: 'INT64',
    unit: 'By',
    display: 'Sent bytes',
    description: 'Count of bytes sent over the network.',
    delay: 240,
    series: () => gceSeries((vm, m) => int64(wave(`${vm.name}-tx`, m, 5.4e7, 1.4e7, 7e6))),
  },
  {
    type: 'compute.googleapis.com/instance/disk/read_bytes_count',
    kind: 'DELTA',
    valueType: 'INT64',
    unit: 'By',
    display: 'Disk read bytes',
    description: 'Count of bytes read from disk.',
    delay: 240,
    series: () => gceSeries((vm, m) => int64(wave(`${vm.name}-disk`, m, vm.spot ? 9e7 : 2.1e6, 6e5, 4e5))),
  },
  {
    type: 'run.googleapis.com/request_count',
    kind: 'DELTA',
    valueType: 'INT64',
    unit: '1',
    display: 'Request count',
    description: 'Number of requests reaching the revision.',
    delay: 180,
    series: (from, to) =>
      runSeries(
        from,
        to,
        (c) => `${c.service}|${c.revision}|${c.code}`,
        (c) => ({ response_code: String(c.code), response_code_class: `${Math.floor(c.code / 100)}xx`, route: '' }),
        (cells) => int64(cells.reduce((n, c) => n + c.count, 0)),
      ),
  },
  {
    type: 'run.googleapis.com/request_latencies',
    kind: 'DELTA',
    valueType: 'DISTRIBUTION',
    unit: 'ms',
    display: 'Request latencies',
    description: 'Distribution of request latency in milliseconds reaching the revision.',
    delay: 180,
    series: (from, to) => runSeries(from, to, (c) => `${c.service}|${c.revision}`, () => ({}), distribution),
  },
  {
    type: 'run.googleapis.com/container/instance_count',
    kind: 'GAUGE',
    valueType: 'INT64',
    unit: '1',
    display: 'Instance count',
    description: 'Number of container instances that exist for the revision.',
    delay: 180,
    series: () =>
      Object.entries(revisions).flatMap(([service, list]) =>
        list.map((r) => ({
          labels: { state: 'active' },
          resource: runResource(service, r.name),
          value: (m: number) => {
            if (revisionAt(service, m).name !== r.name) return null;
            if (service === 'catalog') return int64(2);
            return int64(within(BAD_RELEASE, m) || inAny(PAYMENT_TIMEOUTS, m) ? 6 : 3);
          },
        })),
      ),
  },
  {
    type: 'kubernetes.io/container/cpu/limit_utilization',
    kind: 'GAUGE',
    valueType: 'DOUBLE',
    unit: '1',
    display: 'CPU limit utilization',
    description: 'The fraction of the CPU limit that is currently in use on the instance.',
    delay: 240,
    series: () => podSeries((p, m) => double(clamp(wave(`${p.pod}-cpu`, m, p.cpu, 0.07, 0.05) + (cartTrouble(p, m) ? 0.3 : 0), 0.01, 1))),
  },
  {
    type: 'kubernetes.io/container/memory/used_bytes',
    kind: 'GAUGE',
    valueType: 'INT64',
    unit: 'By',
    display: 'Memory usage',
    description: 'Memory usage in bytes.',
    delay: 240,
    series: () => podSeries((p, m) => int64(wave(`${p.pod}-mem`, m, p.memory, p.memory * 0.05, p.memory * 0.02)), { memory_type: 'non-evictable' }),
  },
  {
    type: 'kubernetes.io/container/restart_count',
    kind: 'CUMULATIVE',
    valueType: 'INT64',
    unit: '1',
    display: 'Restart count',
    description: 'Number of times the container has restarted.',
    delay: 240,
    // Aligned with ALIGN_DELTA, so each point is the restarts of its minute.
    series: () => podSeries((p, m) => int64(p.pod === PODS[0]!.pod ? CART_RESTARTS.filter((r) => minuteOf(r) === m).length : 0)),
  },
  {
    type: 'kubernetes.io/node/cpu/allocatable_utilization',
    kind: 'GAUGE',
    valueType: 'DOUBLE',
    unit: '1',
    display: 'CPU allocatable utilization',
    description: 'The fraction of the allocatable CPU that is currently in use on the instance.',
    delay: 240,
    series: () => [
      {
        labels: {},
        resource: { type: 'k8s_node', labels: { project_id: PROJECT, location: REGION, cluster_name: 'shop', node_name: GKE_NODE } },
        // The node's pods use about a quarter of its 4 allocatable vCPUs, more while cart retries.
        value: (m) => double(clamp(PODS.reduce((sum, p) => sum + wave(`${p.pod}-cpu`, m, p.cpu, 0.07, 0.05) + (cartTrouble(p, m) ? 0.3 : 0), 0) / 4 + 0.08, 0.02, 1)),
      },
    ],
  },
  {
    type: 'cloudsql.googleapis.com/database/cpu/utilization',
    kind: 'GAUGE',
    valueType: 'DOUBLE',
    unit: '10^2.%',
    display: 'CPU utilization',
    description: 'Current CPU utilization as a fraction of the reserved CPU.',
    delay: 210,
    series: () => [{ labels: {}, resource: SQL_RESOURCE, value: (m) => double(within(ORDERS_DB, m) ? clamp(0.9 + 0.06 * noise('sql-hot', m), 0, 1) : clamp(wave('sql-cpu', m, 0.35, 0.08, 0.04), 0.05, 0.8)) }],
  },
  {
    type: 'cloudsql.googleapis.com/database/memory/utilization',
    kind: 'GAUGE',
    valueType: 'DOUBLE',
    unit: '10^2.%',
    display: 'Memory utilization',
    description: 'RAM utilization as a fraction of the reserved memory.',
    delay: 210,
    series: () => [{ labels: {}, resource: SQL_RESOURCE, value: (m) => double(wave('sql-mem', m, 0.6, 0.03, 0.01) + (within(ORDERS_DB, m) ? 0.22 : 0)) }],
  },
  {
    type: 'cloudsql.googleapis.com/database/postgresql/num_backends',
    kind: 'GAUGE',
    valueType: 'INT64',
    unit: '1',
    display: 'PostgreSQL connections',
    description: 'Number of connections to the Cloud SQL PostgreSQL instance.',
    delay: 210,
    series: () => [{ labels: { database: 'orders' }, resource: SQL_RESOURCE, value: (m) => int64(within(ORDERS_DB, m) ? 190 + 7 * noise('sql-conn', m) : wave('sql-conn', m, 40, 8, 4)) }],
  },
  {
    type: 'pubsub.googleapis.com/subscription/num_undelivered_messages',
    kind: 'GAUGE',
    valueType: 'INT64',
    unit: '1',
    display: 'Unacked messages',
    description: 'Number of unacknowledged messages in a subscription.',
    delay: 120,
    series: () => [{ labels: {}, resource: SUBSCRIPTION_RESOURCE, value: (m) => int64(wave('sub-backlog', m, 20, 6, 8) + sinceIncident(m) * 350) }],
  },
  {
    type: 'pubsub.googleapis.com/subscription/oldest_unacked_message_age',
    kind: 'GAUGE',
    valueType: 'INT64',
    unit: 's',
    display: 'Oldest unacked message age',
    description: 'Age in seconds of the oldest unacknowledged message in a subscription.',
    delay: 120,
    series: () => [{ labels: {}, resource: SUBSCRIPTION_RESOURCE, value: (m) => int64(wave('sub-age', m, 4, 1, 2) + sinceIncident(m) * 60) }],
  },
];

const googleError = (code: number, status: string, message: string): FakeReply => ({ status: code, json: { error: { code, message, status } } });
let gcpTokens = 0;

function gcpTimeSeries(req: FakeRequest): FakeReply {
  const type = /^metric\.type = "(.+)"$/.exec(req.query.get('filter') ?? '')?.[1] ?? '';
  const start = Date.parse(req.query.get('interval.startTime') ?? '');
  const end = Date.parse(req.query.get('interval.endTime') ?? '');
  const metric = GCP_METRICS.find((m) => m.type === type);
  if (!metric || !Number.isFinite(start) || !Number.isFinite(end)) return { json: {} };
  // Points end at each minute in (start, end], newest first, like Cloud Monitoring.
  const ends: number[] = [];
  for (let t = minuteOf(end); t > start; t -= MINUTE) ends.push(t);
  const timeSeries = metric.series(start - MINUTE, end).flatMap((s) => {
    const points = ends.flatMap((t) => {
      const value = s.value(t - MINUTE);
      return value ? [{ interval: { startTime: iso(t - MINUTE), endTime: iso(t) }, value }] : [];
    });
    if (!points.length) return [];
    return [
      {
        metric: { type, labels: s.labels },
        resource: s.resource,
        ...(s.userLabels && { metadata: { userLabels: s.userLabels } }),
        metricKind: metric.kind,
        valueType: metric.valueType,
        points,
        unit: metric.unit,
      },
    ];
  });
  return { json: timeSeries.length ? { timeSeries, unit: metric.unit } : {} };
}

function gcpApi(req: FakeRequest): FakeReply | undefined {
  if (req.method === 'POST' && req.path === '/token') {
    const [header, claims, signature] = (new URLSearchParams(req.body).get('assertion') ?? '').split('.');
    const signed = !!header && !!claims && !!signature && createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, 'base64url'));
    if (!signed) return { status: 400, json: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } };
    return { json: { access_token: `ya29.dev-${++gcpTokens}`, expires_in: 3599, token_type: 'Bearer' } };
  }
  if (!(req.headers.authorization ?? '').startsWith('Bearer ya29.dev-')) {
    return googleError(401, 'UNAUTHENTICATED', 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.');
  }
  const monitoring = /^\/v3\/projects\/([^/]+)\/(metricDescriptors|timeSeries)$/.exec(req.path);
  if (monitoring && req.method === 'GET') {
    if (monitoring[1] !== PROJECT) return googleError(403, 'PERMISSION_DENIED', `Permission monitoring.${monitoring[2]}.list denied (or the resource may not exist).`);
    if (monitoring[2] === 'timeSeries') return gcpTimeSeries(req);
    const prefix = /^metric\.type = starts_with\("(.+)\/"\)$/.exec(req.query.get('filter') ?? '')?.[1] ?? '';
    const metricDescriptors = GCP_METRICS.filter((m) => m.type.startsWith(`${prefix}/`)).map((m) => ({
      name: `projects/${PROJECT}/metricDescriptors/${m.type}`,
      type: m.type,
      metricKind: m.kind,
      valueType: m.valueType,
      unit: m.unit,
      description: m.description,
      displayName: m.display,
      launchStage: 'GA',
      metadata: { samplePeriod: '60s', ingestDelay: `${m.delay}s` },
    }));
    return { json: metricDescriptors.length ? { metricDescriptors } : {} };
  }
  const compute = /^\/compute\/v1\/projects\/([^/]+)\/aggregated\/instances$/.exec(req.path);
  if (compute && req.method === 'GET') {
    if (compute[1] !== PROJECT) return googleError(403, 'PERMISSION_DENIED', `Required 'compute.instances.list' permission for 'projects/${compute[1]}'`);
    return { json: gceList() };
  }
  return undefined;
}

// ------------------------------------------------------------------ Azure stand-in

const SUB = '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7';
const TENANT = 'b7e3d2c1-0a9f-4e8d-9c7b-6a5f4e3d2c1b';
const CLIENT = '3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a';
const SECRET = 'dev-client-secret-gcp-azure';
/** The service principal the shop's pipeline deploys with. */
const DEPLOY_APP = '9d8c7b6a-5f4e-4d3c-8b2a-1f0e9d8c7b6a';
const rg = (group: string) => `/subscriptions/${SUB}/resourceGroups/${group}`;
const arm = (group: string, type: string, name: string) => `${rg(group)}/providers/${type}/${name}`;

interface AzResource {
  id: string;
  name: string;
  type: string;
  location: string;
  kind?: string;
  tags?: Record<string, string>;
  sku?: Json;
}
const SHOP_TAGS = { env: 'prod', team: 'shop' };
const API_VM_1 = arm('shop-prod', 'Microsoft.Compute/virtualMachines', 'api-vm-1');
const API_VM_2 = arm('shop-prod', 'Microsoft.Compute/virtualMachines', 'api-vm-2');
const REPORT_VM = arm('shop-reports', 'Microsoft.Compute/virtualMachines', 'report-vm');
const WEB_VMSS = arm('shop-prod', 'Microsoft.Compute/virtualMachineScaleSets', 'web-vmss');
const SHOP_API = arm('shop-prod', 'Microsoft.Web/sites', 'shop-api');
const SHOP_FN = arm('shop-prod', 'Microsoft.Web/sites', 'shop-fn');
const SHOP_PLAN = arm('shop-prod', 'Microsoft.Web/serverFarms', 'shop-plan');
const SQL_SERVER = arm('shop-data', 'Microsoft.Sql/servers', 'shop-sql');
const ORDERS_DB_ID = `${SQL_SERVER}/databases/orders`;
const REDIS = arm('shop-data', 'Microsoft.Cache/Redis', 'shop-cache');
const STORAGE = arm('shop-data', 'Microsoft.Storage/storageAccounts', 'shopassets');
const AKS = arm('shop-aks', 'Microsoft.ContainerService/managedClusters', 'aks-prod');

const AZ_RESOURCES: AzResource[] = [
  { id: API_VM_1, name: 'api-vm-1', type: 'Microsoft.Compute/virtualMachines', location: 'westeurope', tags: { ...SHOP_TAGS, role: 'api' } },
  { id: API_VM_2, name: 'api-vm-2', type: 'Microsoft.Compute/virtualMachines', location: 'westeurope', tags: { ...SHOP_TAGS, role: 'api' } },
  { id: REPORT_VM, name: 'report-vm', type: 'Microsoft.Compute/virtualMachines', location: 'northeurope', tags: { env: 'prod', team: 'finance' } },
  { id: WEB_VMSS, name: 'web-vmss', type: 'Microsoft.Compute/virtualMachineScaleSets', location: 'westeurope', tags: SHOP_TAGS, sku: { name: 'Standard_B2s', tier: 'Standard', capacity: 2 } },
  { id: SHOP_API, name: 'shop-api', type: 'Microsoft.Web/sites', location: 'westeurope', kind: 'app,linux', tags: SHOP_TAGS },
  { id: SHOP_FN, name: 'shop-fn', type: 'Microsoft.Web/sites', location: 'westeurope', kind: 'functionapp,linux', tags: SHOP_TAGS },
  { id: SHOP_PLAN, name: 'shop-plan', type: 'Microsoft.Web/serverFarms', location: 'westeurope', kind: 'linux', tags: SHOP_TAGS, sku: { name: 'P1v3', tier: 'PremiumV3', capacity: 2 } },
  // Not a default resource type, so the poller leaves it out.
  { id: arm('shop-prod', 'microsoft.insights/components', 'appi-shop'), name: 'appi-shop', type: 'microsoft.insights/components', location: 'westeurope', kind: 'web', tags: SHOP_TAGS },
  { id: SQL_SERVER, name: 'shop-sql', type: 'Microsoft.Sql/servers', location: 'westeurope', kind: 'v12.0', tags: SHOP_TAGS },
  {
    id: ORDERS_DB_ID,
    name: 'shop-sql/orders',
    type: 'Microsoft.Sql/servers/databases',
    location: 'westeurope',
    kind: 'v12.0,user,vcore',
    tags: SHOP_TAGS,
    sku: { name: 'GP_Gen5', tier: 'GeneralPurpose', family: 'Gen5', capacity: 2 },
  },
  { id: REDIS, name: 'shop-cache', type: 'Microsoft.Cache/Redis', location: 'westeurope', tags: SHOP_TAGS },
  { id: STORAGE, name: 'shopassets', type: 'Microsoft.Storage/storageAccounts', location: 'westeurope', kind: 'StorageV2', tags: SHOP_TAGS, sku: { name: 'Standard_ZRS', tier: 'Standard' } },
  { id: AKS, name: 'aks-prod', type: 'Microsoft.ContainerService/managedClusters', location: 'westeurope', tags: { env: 'prod', team: 'platform' }, sku: { name: 'Base', tier: 'Standard' } },
];
const AZ_BY_ID = new Map(AZ_RESOURCES.map((r) => [r.id.toLowerCase(), r]));

const GRAINS = ['PT1M', 'PT5M', 'PT15M', 'PT30M', 'PT1H', 'PT6H', 'PT12H', 'P1D'].map((timeGrain) => ({ timeGrain, retention: 'P93D' }));
const azDef = (namespace: string, name: string, unit: string, primary: string, displayDescription: string) => ({
  id: `/providers/Microsoft.Insights/metricdefinitions/${name}`,
  name: { value: name, localizedValue: name },
  displayDescription,
  unit,
  primaryAggregationType: primary,
  supportedAggregationTypes: ['None', 'Average', 'Minimum', 'Maximum', 'Total', 'Count'],
  isDimensionRequired: false,
  metricAvailabilities: GRAINS,
  namespace,
});
const VM_NS = 'Microsoft.Compute/virtualMachines';
const VMSS_NS = 'Microsoft.Compute/virtualMachineScaleSets';
const SITE_NS = 'Microsoft.Web/sites';
const AZ_DEFINITIONS: Record<string, ReturnType<typeof azDef>[]> = {
  'microsoft.compute/virtualmachines': [
    azDef(VM_NS, 'Percentage CPU', 'Percent', 'Average', 'The percentage of allocated compute units that are currently in use by the Virtual Machine(s)'),
    azDef(VM_NS, 'Available Memory Bytes', 'Bytes', 'Average', 'Amount of physical memory, in bytes, immediately available for allocation to a process or for system use in the Virtual Machine'),
    azDef(VM_NS, 'Network In Total', 'Bytes', 'Total', 'The number of bytes received on all network interfaces by the Virtual Machine(s) (Incoming Traffic)'),
    azDef(VM_NS, 'Network Out Total', 'Bytes', 'Total', 'The number of bytes out on all network interfaces by the Virtual Machine(s) (Outgoing Traffic)'),
    azDef(VM_NS, 'Disk Read Bytes', 'Bytes', 'Total', 'Bytes read from disk during monitoring period'),
  ],
  'microsoft.compute/virtualmachinescalesets': [
    azDef(VMSS_NS, 'Percentage CPU', 'Percent', 'Average', 'The percentage of allocated compute units that are currently in use by the Virtual Machine(s)'),
    azDef(VMSS_NS, 'Available Memory Bytes', 'Bytes', 'Average', 'Amount of physical memory, in bytes, immediately available for allocation to a process or for system use in the Virtual Machine'),
  ],
  'microsoft.web/sites': [
    azDef(SITE_NS, 'Requests', 'Count', 'Total', 'The total number of requests regardless of their resulting HTTP status code.'),
    azDef(SITE_NS, 'Http2xx', 'Count', 'Total', 'The count of requests resulting in an HTTP status code >= 200 but < 300.'),
    azDef(SITE_NS, 'Http4xx', 'Count', 'Total', 'The count of requests resulting in an HTTP status code >= 400 but < 500.'),
    azDef(SITE_NS, 'Http5xx', 'Count', 'Total', 'The count of requests resulting in an HTTP status code >= 500 but < 600.'),
    azDef(SITE_NS, 'HttpResponseTime', 'Seconds', 'Average', 'The time taken for the app to serve requests, in seconds.'),
    azDef(SITE_NS, 'FunctionExecutionCount', 'Count', 'Total', 'Function Execution Count. For FunctionApps only.'),
  ],
  'microsoft.web/serverfarms': [
    azDef('Microsoft.Web/serverFarms', 'CpuPercentage', 'Percent', 'Average', 'The average CPU used across all instances of the plan.'),
    azDef('Microsoft.Web/serverFarms', 'MemoryPercentage', 'Percent', 'Average', 'The average memory used across all instances of the plan.'),
  ],
  'microsoft.sql/servers/databases': [
    azDef('Microsoft.Sql/servers/databases', 'cpu_percent', 'Percent', 'Average', 'CPU percentage'),
    azDef('Microsoft.Sql/servers/databases', 'connection_successful', 'Count', 'Total', 'Successful Connections'),
    azDef('Microsoft.Sql/servers/databases', 'deadlock', 'Count', 'Total', 'Deadlocks'),
    azDef('Microsoft.Sql/servers/databases', 'storage_percent', 'Percent', 'Maximum', 'Data space used percent'),
  ],
  'microsoft.cache/redis': [
    azDef('Microsoft.Cache/redis', 'cachehits', 'Count', 'Total', 'The number of successful key lookups.'),
    azDef('Microsoft.Cache/redis', 'cachemisses', 'Count', 'Total', 'The number of failed key lookups.'),
    azDef('Microsoft.Cache/redis', 'connectedclients', 'Count', 'Maximum', 'The number of client connections to the cache.'),
    azDef('Microsoft.Cache/redis', 'serverLoad', 'Percent', 'Maximum', 'The percentage of cycles in which the Redis server is busy processing and not waiting idle for messages.'),
    azDef('Microsoft.Cache/redis', 'usedmemorypercentage', 'Percent', 'Maximum', 'The percentage of cache memory used for key/value pairs.'),
  ],
  'microsoft.storage/storageaccounts': [
    azDef('Microsoft.Storage/storageAccounts', 'Transactions', 'Count', 'Total', 'The number of requests made to a storage service or the specified API operation.'),
    azDef('Microsoft.Storage/storageAccounts', 'Ingress', 'Bytes', 'Total', 'The amount of ingress data, in bytes.'),
    azDef('Microsoft.Storage/storageAccounts', 'Egress', 'Bytes', 'Total', 'The amount of egress data.'),
  ],
  'microsoft.containerservice/managedclusters': [
    azDef('Microsoft.ContainerService/managedClusters', 'node_cpu_usage_percentage', 'Percent', 'Average', 'Aggregated average CPU utilization measured in percentage across the cluster'),
    azDef('Microsoft.ContainerService/managedClusters', 'node_memory_working_set_percentage', 'Percent', 'Average', 'Container working set memory used in percent'),
  ],
};
const AZ_UNITS = new Map(Object.values(AZ_DEFINITIONS).flatMap((list) => list.map((d) => [d.name.value, d.unit] as const)));

type Aggregates = Record<string, number>;
function averaged(v: number, spread = 0.15, cap = Infinity, n = 4): Aggregates {
  const value = clamp(v, 0, cap);
  return { average: round(value), minimum: round(value * (1 - spread)), maximum: round(Math.min(cap, value * (1 + spread))), total: round(value * n), count: n };
}
const percent = (v: number, spread = 0.15) => averaged(v, spread, 100);
// Azure fills counters with zeros for quiet minutes.
const total = (v: number): Aggregates => ({ total: Math.max(0, Math.round(v)) });

/** The aggregates of a resource's metric in the minute starting at `m`, or null for none (only a time stamp). */
function azValue(r: AzResource, metric: string, m: number): Aggregates | null {
  const k = `${r.name}:${metric}`;
  switch (r.type.toLowerCase()) {
    case 'microsoft.compute/virtualmachines': {
      if (r.id === REPORT_VM && m >= REPORT_VM_OFF) return null;
      const hot = r.id === API_VM_1 && within(VM_HOT, m);
      const small = r.id === REPORT_VM;
      if (metric === 'Percentage CPU') return percent(hot ? 92 + 4 * noise(k, m) : wave(k, m, small ? 18 : 37, 7, 5));
      if (metric === 'Available Memory Bytes') return averaged(wave(k, m, small ? 5.1e9 : 9.4e9, 4e8, 2e8) - (hot ? 3.4e9 : 0), 0.02);
      if (metric === 'Network In Total') return total(wave(k, m, 2.6e7, 7e6, 4e6));
      if (metric === 'Network Out Total') return total(wave(k, m, 3.4e7, 9e6, 5e6) * (hot ? 1.6 : 1));
      if (metric === 'Disk Read Bytes') return total(wave(k, m, small ? 6.2e7 : 1.9e6, 6e5, 4e5));
      return null;
    }
    case 'microsoft.compute/virtualmachinescalesets':
      if (metric === 'Percentage CPU') return percent(wave(k, m, 27, 6, 4));
      if (metric === 'Available Memory Bytes') return averaged(wave(k, m, 2.6e9, 2e8, 1e8), 0.03);
      return null;
    case 'microsoft.web/sites': {
      const c = siteStats.get(m)?.get(r.name) ?? newSite();
      if (metric === 'Requests') return total(c.requests);
      if (metric === 'Http2xx') return total(c.ok);
      if (metric === 'Http4xx') return total(c.client);
      if (metric === 'Http5xx') return total(c.server);
      if (metric === 'FunctionExecutionCount') return total(c.executions);
      if (metric === 'HttpResponseTime' && c.requests) {
        return { average: round(c.sum / c.requests / 1000, 4), minimum: round(c.min / 1000, 4), maximum: round(c.max / 1000, 4), total: round(c.sum / 1000, 4), count: c.requests };
      }
      return null;
    }
    case 'microsoft.web/serverfarms':
      if (metric === 'CpuPercentage') return percent(wave(k, m, 31, 7, 4) + (inAny(REDIS_TROUBLE, m) ? 24 : 0));
      if (metric === 'MemoryPercentage') return percent(wave(k, m, 58, 4, 2), 0.05);
      return null;
    case 'microsoft.sql/servers/databases':
      if (metric === 'cpu_percent') return percent(wave(k, m, 23, 6, 4) + 9 * counted(m, 'deadlock'));
      if (metric === 'connection_successful') return total(counted(m, 'orders') + wave(k, m, 12, 3, 3));
      if (metric === 'deadlock') return total(counted(m, 'deadlock'));
      if (metric === 'storage_percent') return percent(41.2 + (m - START) / (2 * HOUR) / 100, 0);
      return null;
    case 'microsoft.cache/redis': {
      const trouble = inAny(REDIS_TROUBLE, m);
      if (metric === 'cachehits') return total(counted(m, 'redis-hit'));
      if (metric === 'cachemisses') return total(counted(m, 'redis-miss'));
      if (metric === 'connectedclients') return averaged(trouble ? 180 + 30 * noise(k, m) : wave(k, m, 26, 4, 3), 0.1);
      if (metric === 'serverLoad') return percent(trouble ? 93 + 5 * noise(k, m) : wave(k, m, 13, 4, 3));
      if (metric === 'usedmemorypercentage') return percent(wave(k, m, 46, 3, 1), 0.02);
      return null;
    }
    case 'microsoft.storage/storageaccounts':
      if (metric === 'Transactions') return total(wave(k, m, 420, 90, 60));
      if (metric === 'Ingress') return total(wave(k, m, 2.2e6, 5e5, 3e5));
      if (metric === 'Egress') return total(wave(k, m, 1.4e7, 3e6, 2e6));
      return null;
    case 'microsoft.containerservice/managedclusters':
      if (metric === 'node_cpu_usage_percentage') return percent(wave(k, m, 41, 9, 5));
      if (metric === 'node_memory_working_set_percentage') return percent(wave(k, m, 63, 4, 2), 0.05);
      return null;
  }
  return null;
}

/** One-minute points in [start, end) of the named metrics of a resource. */
function azReadings(id: string, names: string[], start: number, end: number): Json[] {
  const r = AZ_BY_ID.get(id.toLowerCase());
  return names.map((name) => {
    const data: Json[] = [];
    for (let t = start; t < end; t += MINUTE) data.push({ timeStamp: iso(t), ...(r && azValue(r, name, t)) });
    return {
      id: `${id}/providers/Microsoft.Insights/metrics/${name}`,
      type: 'Microsoft.Insights/metrics',
      name: { value: name, localizedValue: name },
      unit: AZ_UNITS.get(name) ?? 'Count',
      timeseries: [{ metadatavalues: [], data }],
      errorCode: 'Success',
    };
  });
}

interface AzVm {
  id: string;
  name: string;
  location: string;
  zone?: string;
  size: string;
  vmId: string;
  linux: boolean;
  ip: string;
  publicIp?: string;
  tags: Record<string, string>;
}
const AZ_VMS: AzVm[] = [
  { id: API_VM_1, name: 'api-vm-1', location: 'westeurope', zone: '1', size: 'Standard_D4s_v5', vmId: '2b4d6f80-1a3c-4e5f-8a7b-9c0d1e2f3a4b', linux: true, ip: '10.1.0.4', publicIp: '20.61.15.10', tags: { ...SHOP_TAGS, role: 'api' } },
  { id: API_VM_2, name: 'api-vm-2', location: 'westeurope', zone: '2', size: 'Standard_D4s_v5', vmId: '3c5e7091-2b4d-4f60-9b8c-0d1e2f3a4b5c', linux: true, ip: '10.1.0.5', publicIp: '20.61.15.11', tags: { ...SHOP_TAGS, role: 'api' } },
  { id: REPORT_VM, name: 'report-vm', location: 'northeurope', size: 'Standard_D2s_v5', vmId: '4d6f8102-3c5e-4071-8c9d-1e2f3a4b5c6d', linux: false, ip: '10.2.0.4', tags: { env: 'prod', team: 'finance' } },
];
const groupOf = (id: string) => id.replace(/\/providers\/.*$/, '');
const nicOf = (vm: AzVm) => `${groupOf(vm.id)}/providers/Microsoft.Network/networkInterfaces/${vm.name}-nic`;
const pipOf = (vm: AzVm) => `${groupOf(vm.id)}/providers/Microsoft.Network/publicIPAddresses/${vm.name}-ip`;

function azVmJson(vm: AzVm): Json {
  const off = vm.id === REPORT_VM && Date.now() >= REPORT_VM_OFF;
  const image = vm.linux
    ? { publisher: 'Canonical', offer: 'ubuntu-24_04-lts', sku: 'server', version: 'latest' }
    : { publisher: 'MicrosoftWindowsServer', offer: 'WindowsServer', sku: '2022-datacenter-azure-edition', version: 'latest' };
  return {
    id: vm.id,
    name: vm.name,
    type: 'Microsoft.Compute/virtualMachines',
    location: vm.location,
    ...(vm.zone && { zones: [vm.zone] }),
    tags: vm.tags,
    properties: {
      vmId: vm.vmId,
      hardwareProfile: { vmSize: vm.size },
      storageProfile: { osDisk: { osType: vm.linux ? 'Linux' : 'Windows' }, imageReference: image },
      osProfile: { computerName: vm.name },
      networkProfile: { networkInterfaces: [{ id: nicOf(vm) }] },
      provisioningState: 'Succeeded',
      instanceView: {
        computerName: vm.name,
        statuses: off
          ? [{ code: 'ProvisioningState/succeeded', time: iso(REPORT_VM_OFF) }, { code: 'PowerState/deallocated', displayStatus: 'VM deallocated' }]
          : [{ code: 'ProvisioningState/succeeded', time: iso(START - 9 * 24 * HOUR) }, { code: 'PowerState/running', displayStatus: 'VM running' }],
      },
    },
  };
}
const vmssInstance = (n: number) => ({
  id: `${WEB_VMSS}/virtualMachines/${n}`,
  name: `web-vmss_${n}`,
  instanceId: String(n),
  location: 'westeurope',
  sku: { name: 'Standard_B2s', tier: 'Standard' },
  properties: {
    vmId: `7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e0${n}`,
    latestModelApplied: true,
    storageProfile: { osDisk: { osType: 'Linux' }, imageReference: { publisher: 'Canonical', offer: '0001-com-ubuntu-server-jammy', sku: '22_04-lts-gen2', version: 'latest' } },
    osProfile: { computerName: `web-vmss00000${n}` },
    instanceView: {
      computerName: `web-vmss00000${n}`,
      statuses: [{ code: 'ProvisioningState/succeeded', time: iso(START - 3 * 24 * HOUR) }, { code: 'PowerState/running', displayStatus: 'VM running' }],
    },
  },
});

const azureError = (status: number, code: string, message: string): FakeReply => ({ status, json: { error: { code, message } } });
let azTokens = 0;

function entraToken(req: FakeRequest, tenant: string): FakeReply {
  if (tenant !== TENANT) {
    return { status: 400, json: { error: 'invalid_request', error_description: `AADSTS90002: Tenant '${tenant}' not found. Check to make sure you have the correct tenant ID and are signing into the correct cloud.` } };
  }
  const form = new URLSearchParams(req.body);
  const scope = form.get('scope');
  const aud = scope === 'https://management.azure.com/.default' ? 'arm' : scope === 'https://metrics.monitor.azure.com/.default' ? 'metrics' : null;
  if (form.get('grant_type') !== 'client_credentials' || !aud) return { status: 400, json: { error: 'invalid_request', error_description: `AADSTS900144: unexpected token request ${req.body}` } };
  if (form.get('client_id') !== CLIENT) {
    return { status: 400, json: { error: 'unauthorized_client', error_description: `AADSTS700016: Application with identifier '${form.get('client_id')}' was not found in the directory.` } };
  }
  if (form.get('client_secret') !== SECRET) {
    return {
      status: 401,
      json: {
        error: 'invalid_client',
        error_description: `AADSTS7000215: Invalid client secret provided. Ensure the secret being sent in the request is the client secret value, not the client secret ID, for a secret added to app '${CLIENT}'.`,
      },
    };
  }
  return { json: { token_type: 'Bearer', expires_in: 3599, ext_expires_in: 3599, access_token: `tok.sp.${aud}.${++azTokens}` } };
}
const audienceOf = (req: FakeRequest) => /^Bearer tok\.\w+\.(arm|metrics)\.\d+$/.exec(req.headers.authorization ?? '')?.[1];
const WRONG_AUDIENCE = azureError(401, 'InvalidAuthenticationTokenAudience', 'The access token has been obtained for wrong audience or resource.');

function resourceManager(req: FakeRequest): FakeReply | undefined {
  const sub = req.path.split('/')[2];
  if (sub !== SUB) return azureError(404, 'SubscriptionNotFound', `The subscription '${sub}' could not be found.`);
  if (req.path === `/subscriptions/${SUB}`) {
    return { json: { id: `/subscriptions/${SUB}`, authorizationSource: 'RoleBased', subscriptionId: SUB, tenantId: TENANT, displayName: 'Shop production', state: 'Enabled' } };
  }
  if (req.path === `/subscriptions/${SUB}/resources`) {
    return { json: { value: AZ_RESOURCES.map(({ id, name, type, location, kind, tags, sku }) => ({ id, name, type, ...(sku && { sku }), ...(kind && { kind }), location, ...(tags && { tags }) })) } };
  }
  const insights = /^(\/subscriptions\/.+)\/providers\/Microsoft\.Insights\/(metricDefinitions|metrics)$/i.exec(req.path);
  if (insights) {
    const id = insights[1]!;
    if (insights[2]!.toLowerCase() === 'metricdefinitions') {
      const segments = /\/providers\/(.+)$/.exec(id)?.[1]?.split('/') ?? [];
      const type = segments.filter((_, i) => i === 0 || i % 2 === 1).join('/').toLowerCase();
      return { json: { value: AZ_DEFINITIONS[type] ?? [] } };
    }
    const [from, to] = (req.query.get('timespan') ?? '').split('/').map(Date.parse);
    const names = (req.query.get('metricnames') ?? '').split(',');
    return { json: { cost: 0, timespan: req.query.get('timespan'), interval: req.query.get('interval'), value: azReadings(id, names, from!, to!) } };
  }
  const list = /^\/subscriptions\/[^/]+\/providers\/Microsoft\.(Compute|Network)\/(\w+)$/.exec(req.path);
  if (list) {
    if (list[2] === 'virtualMachines') return { json: { value: AZ_VMS.map(azVmJson) } };
    if (list[2] === 'networkInterfaces') {
      return {
        json: {
          value: AZ_VMS.map((vm) => ({
            id: nicOf(vm),
            name: `${vm.name}-nic`,
            location: vm.location,
            properties: {
              primary: true,
              virtualMachine: { id: vm.id },
              ipConfigurations: [{ name: 'ipconfig1', properties: { primary: true, privateIPAddress: vm.ip, ...(vm.publicIp && { publicIPAddress: { id: pipOf(vm) } }) } }],
            },
          })),
        },
      };
    }
    if (list[2] === 'publicIPAddresses') {
      return { json: { value: AZ_VMS.filter((vm) => vm.publicIp).map((vm) => ({ id: pipOf(vm), name: `${vm.name}-ip`, location: vm.location, properties: { ipAddress: vm.publicIp, publicIPAllocationMethod: 'Static' } })) } };
    }
    if (list[2] === 'virtualMachineScaleSets') {
      return { json: { value: [{ id: WEB_VMSS, name: 'web-vmss', location: 'westeurope', tags: SHOP_TAGS, sku: { name: 'Standard_B2s', tier: 'Standard', capacity: 2 }, properties: { orchestrationMode: 'Uniform' } }] } };
    }
    return { json: { value: [] } };
  }
  if (req.path.toLowerCase() === `${WEB_VMSS}/virtualMachines`.toLowerCase()) return { json: { value: [vmssInstance(0), vmssInstance(1)] } };
  return undefined;
}

function azureApi(req: FakeRequest): FakeReply | undefined {
  const token = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(req.path);
  if (token && req.method === 'POST') return entraToken(req, token[1]!);
  const batch = /^\/regions\/([^/]+)\/subscriptions\/([^/]+)\/metrics:getBatch$/.exec(req.path);
  if (batch && req.method === 'POST') {
    if (audienceOf(req) !== 'metrics') return WRONG_AUDIENCE;
    const start = Date.parse(req.query.get('starttime') ?? '');
    const end = Date.parse(req.query.get('endtime') ?? '');
    const names = (req.query.get('metricnames') ?? '').split(',');
    const ids = (JSON.parse(req.body || '{}') as { resourceids?: string[] }).resourceids ?? [];
    return {
      json: {
        values: ids.map((id) => ({
          starttime: iso(start),
          endtime: iso(end),
          interval: req.query.get('interval'),
          namespace: req.query.get('metricnamespace'),
          resourceregion: batch[1],
          resourceid: id,
          value: azReadings(id, names, start, end),
        })),
      },
    };
  }
  if (req.method !== 'GET' || !req.path.startsWith('/subscriptions/')) return undefined;
  if (audienceOf(req) !== 'arm') return WRONG_AUDIENCE;
  const reply = resourceManager(req);
  return reply && { ...reply, headers: { 'x-ms-ratelimit-remaining-subscription-reads': '11990', ...reply.headers } };
}

// ------------------------------------------------------------------ Google Cloud logs and events (Pub/Sub push)

const gcpLogs: Json[] = [];
const gcpEvents: Json[] = [];
let pubsubSeq = 0;
function pubsubPush(queue: Json[], subscription: string, publishedAt: number, data: Json | null, attributes: Record<string, string>): void {
  const id = String(13_647_812_000_000 + ++pubsubSeq * 7);
  const publishTime = iso(publishedAt);
  queue.push({
    message: { ...(data && { data: Buffer.from(JSON.stringify(data)).toString('base64') }), attributes, messageId: id, message_id: id, publishTime, publish_time: publishTime },
    subscription: `projects/${PROJECT}/subscriptions/${subscription}`,
  });
}

let insertSeq = 0;
/** A LogEntry routed by the log sink to the opsvorn-logs topic. */
function logEntry(t: number, logId: string, resource: Json, rest: Json): void {
  const entry = {
    insertId: `${hex(5)}${(++insertSeq).toString(36)}`,
    ...rest,
    resource,
    timestamp: iso(t),
    logName: `projects/${PROJECT}/logs/${encodeURIComponent(logId)}`,
    receiveTimestamp: iso(t + int(300, 2500)),
  };
  pubsubPush(gcpLogs, 'opsvorn-logs-push', t + int(2, 6) * SECOND, entry, { 'logging.googleapis.com/timestamp': iso(t) });
}

const USER_AGENTS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  'shop-ios/4.12.0 CFNetwork/1568.200.51 Darwin/24.1.0',
];
const clientIp = () => `${pick(['203.0.113', '198.51.100', '192.0.2'])}.${int(2, 254)}`;
const RUN_HOST: Record<string, string> = { checkout: 'checkout-4kq7rxw2ma-uc.a.run.app', catalog: 'catalog-4kq7rxw2ma-uc.a.run.app' };
const runInstance = (revision: string) => `00${hash(`${revision}#${int(0, 2)}`).toString(16).padStart(8, '0')}f1c2a3b4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7`;

interface Outcome {
  status: number;
  ms: number;
  /** A stdout line, always written for problems and for about 30% of the rest. */
  log?: { severity: string; payload: Json; always?: boolean };
}
/** The request log of a Cloud Run request, and maybe a structured stdout line in its trace. */
function runRequest(t: number, service: string, method: string, path: string, out: Outcome): void {
  const revision = revisionAt(service, t).name;
  recordRun(t, service, revision, out.status, out.ms);
  const resource = runResource(service, revision);
  const labels = { instanceId: runInstance(revision) };
  const trace = `projects/${PROJECT}/traces/${hex(16)}`;
  logEntry(t, 'run.googleapis.com/requests', resource, {
    httpRequest: {
      requestMethod: method,
      requestUrl: `https://${RUN_HOST[service]}${path}`,
      requestSize: String(int(300, 1400)),
      status: out.status,
      responseSize: String(out.status >= 400 ? int(120, 400) : int(400, 9000)),
      userAgent: pick(USER_AGENTS),
      remoteIp: clientIp(),
      serverIp: '216.239.32.53',
      latency: `${(out.ms / 1000).toFixed(6)}s`,
      protocol: 'HTTP/1.1',
    },
    severity: out.status >= 500 ? 'ERROR' : out.status >= 400 ? 'WARNING' : 'INFO',
    labels,
    trace,
    spanId: hex(8),
    traceSampled: true,
  });
  if (out.log && (out.log.always || chance(0.3))) {
    logEntry(t + Math.round(out.ms * 0.8), 'run.googleapis.com/stdout', resource, { jsonPayload: out.log.payload, severity: out.log.severity, labels, trace, spanId: hex(8), traceSampled: true });
  }
}

const CURRENCIES = ['USD', 'EUR', 'GBP', 'CHF', 'SEK', 'JPY'];
const CHECKOUT_ROUTES = [
  { weight: 40, method: 'POST', path: '/api/pay', ms: 210 },
  { weight: 35, method: 'GET', path: '/api/checkout/session', ms: 38 },
  { weight: 25, method: 'POST', path: '/api/checkout/address', ms: 64 },
];
const INVALID_CURRENCY_STACK = [
  'InvalidCurrencyError: currency %s is not enabled for this merchant account',
  '    at assertCurrency (/app/dist/pay/currency.js:41:11)',
  '    at PaymentService.charge (/app/dist/pay/service.js:88:5)',
  '    at async /app/dist/routes/pay.js:23:20',
].join('\n');

function checkoutOutcome(t: number, path: string, typical: number): Outcome {
  const order = `ord_${hex(5)}`;
  if (path === '/api/pay') {
    const currency = pick(CURRENCIES);
    const amount = round(between(12, 340), 2);
    if (revisionAt('checkout', t).name === 'checkout-00043-qan' && chance(0.4)) {
      return {
        status: 500,
        ms: skew(120, 0.2),
        log: {
          severity: 'ERROR',
          always: true,
          payload: {
            message: `payment failed for ${order}: currency ${currency} is not enabled for this merchant account (invalid_currency)`,
            stack_trace: INVALID_CURRENCY_STACK.replace('%s', currency),
            order_id: order,
            currency,
            amount,
            provider: 'stripe',
          },
        },
      };
    }
    if (inAny(PAYMENT_TIMEOUTS, t) && chance(0.45)) {
      return {
        status: 504,
        ms: 10_000 + skew(150, 0.3),
        log: { severity: 'ERROR', always: true, payload: { message: `payment provider did not answer within 10s for ${order}, giving up`, order_id: order, provider: 'stripe', timeout_ms: 10_000 } },
      };
    }
    if (chance(0.03)) {
      return { status: 402, ms: skew(typical), log: { severity: 'WARNING', always: true, payload: { message: `card declined for ${order}: insufficient_funds`, order_id: order, decline_code: 'insufficient_funds' } } };
    }
    return { status: 200, ms: skew(typical), log: { severity: 'INFO', payload: { message: `payment captured for ${order}: ${currency} ${amount}`, order_id: order, currency, amount, provider: 'stripe' } } };
  }
  if (path === '/api/checkout/address' && chance(0.04)) {
    return { status: 422, ms: skew(typical), log: { severity: 'WARNING', always: true, payload: { message: 'address validation failed: postal code does not match city', field: 'postal_code' } } };
  }
  return { status: 200, ms: skew(typical), log: { severity: 'INFO', payload: { message: `checkout session ${hex(4)} has ${int(1, 6)} items`, items: int(1, 6) } } };
}

every(4 * SECOND, (t) => {
  const route = weighted(CHECKOUT_ROUTES);
  runRequest(t, 'checkout', route.method, route.path, checkoutOutcome(t, route.path, route.ms));
});

const CATALOG_ROUTES = [
  { weight: 50, path: '/api/products', ms: 45 },
  { weight: 35, path: '/api/products/{id}', ms: 22 },
  { weight: 15, path: '/api/search', ms: 120 },
];
every(3 * SECOND, (t) => {
  const route = weighted(CATALOG_ROUTES);
  const path = route.path === '/api/products/{id}' ? `/api/products/${int(1000, 1400)}` : route.path === '/api/search' ? `/api/search?q=${pick(['boots', 'jacket', 'socks', 'scarf'])}` : route.path;
  const missing = route.path === '/api/products/{id}' && chance(0.02);
  runRequest(t, 'catalog', 'GET', path, {
    status: missing ? 404 : 200,
    ms: skew(route.ms),
    log: missing ? { severity: 'WARNING', always: true, payload: { message: `product ${path.split('/').pop()} not found`, path } } : { severity: 'INFO', payload: { message: `served ${path}`, cache: pick(['hit', 'hit', 'miss']) } },
  });
});

// GKE: the cart and recommendations pods in the shop cluster.
const podLabels = (p: Pod) => ({
  'k8s-pod/app_kubernetes_io/name': p.app,
  'k8s-pod/app_kubernetes_io/version': p.version,
  'k8s-pod/pod-template-hash': p.pod.split('-').slice(-2, -1)[0]!,
  'compute.googleapis.com/resource_name': GKE_NODE,
});
const podResource = (p: Pod, type = 'k8s_container') => ({
  type,
  labels: { project_id: PROJECT, location: REGION, cluster_name: 'shop', namespace_name: 'shop', pod_name: p.pod, ...(type === 'k8s_container' && { container_name: p.app }) },
});
every(6 * SECOND, (t) => {
  const p = pick(PODS);
  let severity = 'INFO';
  let payload: Json;
  if (p.app === 'cart' && within(ORDERS_DB, t) && chance(0.6)) {
    severity = 'ERROR';
    payload = { message: 'timeout acquiring connection from pool after 5000ms', pool: 'orders', waiting: int(12, 40), max_connections: 20 };
  } else if (p.app === 'cart') {
    payload = pick([
      { message: `cart ${hex(4)} updated: ${int(1, 6)} items`, user: `u_${int(1000, 9999)}` },
      { message: `cart ${hex(4)} checked out`, user: `u_${int(1000, 9999)}` },
      { message: 'reserved stock for 3 items', warehouse: 'us-central' },
    ]);
  } else if (chance(0.05)) {
    severity = 'WARNING';
    payload = { message: 'embedding cache miss, loading model shard 3 from gs://shop-prod-models', shard: 3 };
  } else {
    payload = { message: `served ${int(4, 12)} recommendations in ${Math.round(skew(41))}ms`, user: `u_${int(1000, 9999)}` };
  }
  logEntry(t, 'stdout', podResource(p), { jsonPayload: payload, severity, labels: podLabels(p) });
});

function k8sEvent(t: number, p: Pod, reason: string, message: string, type: 'Warning' | 'Normal' = 'Warning'): void {
  logEntry(t, 'events', podResource(p, 'k8s_pod'), {
    jsonPayload: {
      kind: 'Event',
      apiVersion: 'v1',
      metadata: { name: `${p.pod}.${hex(8)}`, namespace: 'shop', uid: guid(), creationTimestamp: iso(t) },
      involvedObject: { kind: 'Pod', namespace: 'shop', name: p.pod, apiVersion: 'v1', fieldPath: `spec.containers{${p.app}}` },
      reason,
      message,
      source: { component: 'kubelet', host: GKE_NODE },
      firstTimestamp: iso(t),
      lastTimestamp: iso(t),
      count: 1,
      type,
      reportingComponent: 'kubelet',
      reportingInstance: GKE_NODE,
    },
    severity: type === 'Warning' ? 'WARNING' : 'INFO',
  });
}
at(ORDERS_DB.from + 40 * SECOND, () => k8sEvent(ORDERS_DB.from + 40 * SECOND, PODS[1]!, 'Unhealthy', 'Readiness probe failed: HTTP probe failed with statuscode: 503'));
for (const r of CART_RESTARTS) {
  at(r - 45 * SECOND, () => k8sEvent(r - 45 * SECOND, PODS[0]!, 'Unhealthy', 'Readiness probe failed: HTTP probe failed with statuscode: 503'));
  at(r - 15 * SECOND, () => k8sEvent(r - 15 * SECOND, PODS[0]!, 'Unhealthy', 'Liveness probe failed: Get "http://10.52.1.14:8080/healthz": context deadline exceeded (Client.Timeout exceeded while awaiting headers)'));
  at(r, () => k8sEvent(r, PODS[0]!, 'Killing', 'Container cart failed liveness probe, will be restarted', 'Normal'));
}

// Compute Engine syslog from the Ops Agent.
const SYSLOG = [
  'systemd[1]: Started session-c42.scope - Session c42 of User sam.',
  'google_guest_agent[634]: Updating keys for user sam.',
  'systemd[1]: Starting apt-daily.service - Daily apt download activities...',
  'systemd[1]: apt-daily.service: Deactivated successfully.',
  'nginx[1187]: 10.128.0.2 - - "GET /healthz HTTP/1.1" 200 2 "-" "GoogleHC/1.0"',
  'google_osconfig_agent[702]: OSConfig Agent (version 20241119.00-g1) started.',
  'CRON[30412]: (root) CMD (command -v debian-sa1 > /dev/null && debian-sa1 1 1)',
];
const syslogTime = (t: number) => {
  const d = new Date(t);
  return `${d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} ${String(d.getUTCDate()).padStart(2, ' ')} ${d.toISOString().slice(11, 19)}`;
};
every(60 * SECOND, (t) => {
  const vm = pick(GCE_VMS.filter((v) => v.name !== GKE_NODE && gceRunning(v, t)));
  const warn = chance(0.06);
  const line = warn ? 'kernel: TCP: request_sock_TCP: Possible SYN flooding on port 443. Sending cookies.  Check SNMP counters.' : pick(SYSLOG);
  logEntry(t, 'syslog', gceResource(vm), { textPayload: `${syslogTime(t)} ${vm.name} ${line}`, severity: warn ? 'WARNING' : 'INFO', labels: { 'compute.googleapis.com/resource_name': vm.name } });
});

// Cloud SQL for PostgreSQL: quiet, until orders-db runs out of connections.
every(10 * SECOND, (t) => {
  const hot = within(ORDERS_DB, t);
  if (!hot && chance(0.75)) return;
  const prefix = `${iso(t).replace('T', ' ').replace('Z', '')} UTC [${int(2000, 9000)}]: [1-1] db=orders,user=cart`;
  const [severity, line] =
    hot && chance(0.7)
      ? ['ERROR', 'FATAL:  remaining connection slots are reserved for non-replication superuser connections']
      : pick([
          ['INFO', 'LOG:  checkpoint starting: time'],
          ['INFO', `LOG:  checkpoint complete: wrote ${int(200, 900)} buffers (${round(between(1, 6), 1)}%); 0 WAL file(s) added, 0 removed, 1 recycled`],
          ['INFO', 'LOG:  automatic vacuum of table "orders.public.order_items": index scans: 1'],
          ['INFO', `LOG:  connection received: host=10.20.0.${int(10, 40)} port=${int(40000, 60000)}`],
        ] as const);
  logEntry(t, 'cloudsql.googleapis.com/postgres.log', SQL_RESOURCE, { textPayload: `${prefix} ${line}`, severity });
});

// Cloud Audit Logs.
interface AuditCall {
  log?: 'activity' | 'system_event';
  resource: Json;
  method: string;
  service: string;
  resourceName: string;
  principal: string;
  agent?: string;
  request?: Json;
  operation?: Json;
  status?: Json;
  severity?: string;
}
function audit(t: number, a: AuditCall): void {
  const system = a.log === 'system_event';
  logEntry(t, `cloudaudit.googleapis.com/${a.log ?? 'activity'}`, a.resource, {
    protoPayload: {
      '@type': 'type.googleapis.com/google.cloud.audit.AuditLog',
      status: a.status ?? {},
      authenticationInfo: { principalEmail: a.principal },
      ...(!system && { requestMetadata: { callerIp: a.principal.endsWith('gserviceaccount.com') ? 'private' : '35.199.4.17', callerSuppliedUserAgent: a.agent ?? 'google-cloud-sdk' } }),
      serviceName: a.service,
      methodName: a.method,
      resourceName: a.resourceName,
      ...(a.request && { request: a.request }),
      resourceLocation: { currentLocations: [REGION] },
    },
    severity: a.severity ?? 'NOTICE',
    ...(a.operation && { operation: a.operation }),
  });
}

const image = (service: string, tag: string) => `${REGION}-docker.pkg.dev/${PROJECT}/shop/${service}:${tag}`;
const DEPLOY_SA = `clouddeploy-runner@${PROJECT}.iam.gserviceaccount.com`;
const GCLOUD = 'google-cloud-sdk gcloud/502.0.0 command/gcloud.run.deploy environment/None client-os/MACOSX client-os-ver/24.1.0';
function runDeploy(t: number, service: string, revision: string, tag: string, principal: string, agent: string): void {
  audit(t, {
    resource: { type: 'cloud_run_revision', labels: { project_id: PROJECT, service_name: service, revision_name: '', location: REGION, configuration_name: '' } },
    method: 'google.cloud.run.v1.Services.ReplaceService',
    service: 'run.googleapis.com',
    resourceName: `namespaces/${PROJECT}/services/${service}`,
    principal,
    agent,
    request: {
      '@type': 'type.googleapis.com/google.cloud.run.v1.ReplaceServiceRequest',
      name: `namespaces/${PROJECT}/services/${service}`,
      service: {
        apiVersion: 'serving.knative.dev/v1',
        kind: 'Service',
        metadata: { name: service, namespace: PROJECT_NUMBER },
        spec: {
          template: { metadata: { name: revision }, spec: { containerConcurrency: 80, containers: [{ image: image(service, tag), ports: [{ containerPort: 8080, name: 'http1' }] }] } },
          traffic: [{ latestRevision: true, percent: 100 }],
        },
      },
    },
  });
}

/** Cloud Build's message on the cloud-builds topic when a build ends. */
function buildDone(t: number, service: string, sha: string): void {
  const id = guid();
  const started = t - int(150, 260) * SECOND;
  const img = image(service, sha);
  const commit = `${sha}${hex(17)}`.slice(0, 40);
  const step = (stepId: string, from: number, to: number, args: string[], name = 'gcr.io/cloud-builders/docker') => ({ id: stepId, name, args, status: 'SUCCESS', timing: { startTime: iso(from), endTime: iso(to) } });
  const build = {
    id,
    name: `projects/${PROJECT_NUMBER}/locations/global/builds/${id}`,
    projectId: PROJECT,
    status: 'SUCCESS',
    source: { gitSource: { url: `https://github.com/acme/${service}.git`, revision: commit } },
    steps: [
      step('build', started + 4 * SECOND, t - 70 * SECOND, ['build', '-t', img, '.']),
      step('push', t - 70 * SECOND, t - 40 * SECOND, ['push', img]),
      step('release', t - 40 * SECOND, t - 5 * SECOND, ['deploy', 'releases', 'create', `rel-${sha}`, `--delivery-pipeline=${service}`, `--region=${REGION}`, `--images=${service}=${img}`], 'gcr.io/google.com/cloudsdktool/cloud-sdk'),
    ],
    results: { images: [{ name: img, digest: `sha256:${hex(32)}` }] },
    createTime: iso(started - 3 * SECOND),
    startTime: iso(started),
    finishTime: iso(t),
    timeout: '600s',
    images: [img],
    logUrl: `https://console.cloud.google.com/cloud-build/builds/${id}?project=${PROJECT_NUMBER}`,
    buildTriggerId: '7f3e2d1c-0b9a-4876-9e5d-4c3b2a1f0e9d',
    substitutions: { REPO_NAME: service, REPO_FULL_NAME: `acme/${service}`, BRANCH_NAME: 'main', REF_NAME: 'main', COMMIT_SHA: commit, SHORT_SHA: sha, TRIGGER_NAME: `${service}-main`, _SERVICE_NAME: service },
    serviceAccount: `projects/${PROJECT}/serviceAccounts/${PROJECT_NUMBER}-compute@developer.gserviceaccount.com`,
  };
  pubsubPush(gcpEvents, 'opsvorn-cloud-builds-push', t + 2 * SECOND, build, { buildId: id, status: 'SUCCESS' });
}

/** Cloud Deploy's attribute-only message on the clouddeploy-operations topic. */
function rolloutEvent(t: number, action: 'Start' | 'Succeed', service: string, sha: string): void {
  const release = `rel-${sha}`;
  const rollout = `${release}-to-prod-0001`;
  pubsubPush(gcpEvents, 'opsvorn-clouddeploy-operations-push', t, null, {
    Action: action,
    DeliveryPipelineId: service,
    Location: REGION,
    ProjectNumber: PROJECT_NUMBER,
    ReleaseId: release,
    Resource: `projects/${PROJECT_NUMBER}/locations/${REGION}/deliveryPipelines/${service}/releases/${release}/rollouts/${rollout}`,
    ResourceType: 'Rollout',
    RolloutId: rollout,
    TargetId: 'prod',
  });
}

/** Build, Cloud Deploy rollout and the Cloud Run revision it creates; `t` is when the build ends. */
function release(t: number, service: string, sha: string, revision: string, live: number): void {
  at(t, () => buildDone(t, service, sha));
  at(t + 40 * SECOND, () => rolloutEvent(t + 40 * SECOND, 'Start', service, sha));
  at(live - 30 * SECOND, () => runDeploy(live - 30 * SECOND, service, revision, sha, DEPLOY_SA, 'Cloud Deploy'));
  at(live + 20 * SECOND, () => rolloutEvent(live + 20 * SECOND, 'Succeed', service, sha));
}

release(ago(40), 'checkout', '7b2f9a1', 'checkout-00043-qan', BAD_RELEASE.from);
at(BAD_RELEASE.to - 30 * SECOND, () => runDeploy(BAD_RELEASE.to - 30 * SECOND, 'checkout', 'checkout-00044-wuv', 'e81d3c0', 'sam@example.com', GCLOUD));

at(PREEMPTED_AT, () => {
  const vm = GCE_VMS.find((v) => v.spot)!;
  audit(PREEMPTED_AT, {
    log: 'system_event',
    resource: gceResource(vm),
    method: 'compute.instances.preempted',
    service: 'compute.googleapis.com',
    resourceName: `projects/${PROJECT}/zones/${vm.zone}/instances/${vm.name}`,
    principal: 'system@google.com',
    status: { message: 'Instance was preempted.' },
    severity: 'INFO',
    operation: { id: `systemevent-${PREEMPTED_AT}-${hex(6)}`, producer: 'compute.instances.preempted', first: true, last: true },
  });
});

{
  // A firewall rule deleted by hand: Compute Engine logs the first and the last entry of the operation.
  const op = { id: `operation-${ago(12)}-${hex(6)}-${hex(4)}`, producer: 'compute.googleapis.com' };
  const call: AuditCall = {
    resource: { type: 'gce_firewall_rule', labels: { project_id: PROJECT, firewall_rule_id: '5129384756102938475' } },
    method: 'v1.compute.firewalls.delete',
    service: 'compute.googleapis.com',
    resourceName: `projects/${PROJECT}/global/firewalls/allow-legacy-admin`,
    principal: 'ops@example.com',
    agent: 'google-cloud-sdk gcloud/502.0.0 command/gcloud.compute.firewall-rules.delete',
  };
  at(ago(12), () => audit(ago(12), { ...call, operation: { ...op, first: true } }));
  at(ago(12) + 14 * SECOND, () => audit(ago(12) + 14 * SECOND, { ...call, operation: { ...op, last: true } }));
}

// ------------------------------------------------------------------ Azure resource logs (what the Event Hub forwarder posts)

const azureRecords: Json[] = [];
const gridEvents: Json[] = [];
const APPI = arm('shop-prod', 'microsoft.insights/components', 'appi-shop');
/** Diagnostic settings write resource ids in upper case. */
const upper = (id: string) => id.toUpperCase();
/** Azure's seven-digit fractions. */
const azTime = (t: number) => `${iso(t).slice(0, -1)}${String(int(0, 9999)).padStart(4, '0')}Z`;
const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(97 + int(0, 25))).join('');

interface AzUser {
  upn?: string;
  name?: string;
  oid: string;
  appid?: string;
  ip: string;
}
const ADA: AzUser = { upn: 'ada@contoso.com', name: 'Ada Lovelace', oid: '1f2e3d4c-5b6a-4798-8a7b-6c5d4e3f2a1b', ip: '81.2.69.142' };
const GRACE: AzUser = { upn: 'grace@contoso.com', name: 'Grace Hopper', oid: '2a3b4c5d-6e7f-4809-9a8b-7c6d5e4f3a2b', ip: '81.2.69.160' };
const PIPELINE: AzUser = { oid: '3b4c5d6e-7f80-4910-8b9c-8d7e6f5a4b3c', appid: DEPLOY_APP, ip: '20.42.73.9' };
const W3C_CLAIM = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/';
const MS_CLAIM = 'http://schemas.microsoft.com/identity/claims/';
const claimsOf = (u: AzUser) => ({
  aud: 'https://management.core.windows.net/',
  iss: `https://sts.windows.net/${TENANT}/`,
  ...(u.upn && { [`${W3C_CLAIM}upn`]: u.upn, name: u.name }),
  [`${MS_CLAIM}objectidentifier`]: u.oid,
  [`${MS_CLAIM}tenantid`]: TENANT,
  appid: u.appid ?? 'c44b4083-3bb0-49c1-b47d-974e53cbdf3c',
  ...(u.appid && { idtyp: 'app' }),
  ipaddr: u.ip,
  ver: '1.0',
});

/** An Administrative record of the Activity Log. */
function activity(t: number, resourceId: string, operation: string, who: AzUser, correlationId: string, result: 'Start' | 'Success'): void {
  azureRecords.push({
    time: azTime(t),
    resourceId: upper(resourceId),
    operationName: operation.toUpperCase(),
    category: 'Administrative',
    resultType: result,
    resultSignature: result === 'Start' ? 'Started.' : 'Succeeded.OK',
    durationMs: String(result === 'Start' ? 0 : int(300, 2400)),
    callerIpAddress: who.ip,
    correlationId,
    identity: {
      authorization: { scope: resourceId, action: operation, evidence: { role: who.appid ? 'Website Contributor' : 'Contributor', principalId: who.oid.replace(/-/g, ''), principalType: who.appid ? 'ServicePrincipal' : 'User' } },
      claims: claimsOf(who),
    },
    level: 'Information',
    location: 'global',
    properties: { statusCode: result === 'Start' ? 'Accepted' : 'OK', serviceRequestId: result === 'Start' ? null : guid(), eventCategory: 'Administrative', entity: resourceId, message: operation, hierarchy: `${TENANT}/${SUB}` },
  });
}
/** An ARM operation: its Start and Success records share a correlation id. */
function armOperation(start: number, end: number, resourceId: string, operation: string, who: AzUser): string {
  const correlationId = guid();
  at(start, () => activity(start, resourceId, operation, who, correlationId, 'Start'));
  at(end, () => activity(end, resourceId, operation, who, correlationId, 'Success'));
  return correlationId;
}
/** Event Grid's ResourceWriteSuccess for the same operation (Opsvorn keeps one change for both). */
function gridWrite(t: number, resourceId: string, operation: string, who: AzUser, correlationId: string): void {
  gridEvents.push({
    subject: resourceId,
    eventType: 'Microsoft.Resources.ResourceWriteSuccess',
    eventTime: azTime(t),
    id: guid(),
    data: {
      authorization: { scope: resourceId, action: operation, evidence: { role: 'Contributor', principalType: 'User' } },
      claims: claimsOf(who),
      correlationId,
      resourceProvider: operation.split('/')[0],
      resourceUri: resourceId,
      operationName: operation,
      status: 'Succeeded',
      subscriptionId: SUB,
      tenantId: TENANT,
      httpRequest: { clientRequestId: guid(), clientIpAddress: who.ip, method: 'PATCH', url: `https://management.azure.com${resourceId}?api-version=2024-03-01` },
    },
    dataVersion: '2',
    metadataVersion: '1',
    topic: `/subscriptions/${SUB}`,
  });
}

/** shop-api's version by time: slot swaps promote the staging slot. */
const shopApiVersions = [{ at: -Infinity, version: '2.8.1' }];
function shopApiVersion(t: number): string {
  let found = shopApiVersions[0]!.version;
  for (const v of shopApiVersions) if (v.at <= t) found = v.version;
  return found;
}
function slotSwap(done: number, version: string): void {
  armOperation(done - 40 * SECOND, done, SHOP_API, 'Microsoft.Web/sites/slotsswap/action', PIPELINE);
  shopApiVersions.push({ at: done, version });
}

const SHOP_API_HOSTS = ['lw1sdlwk0004YQ', 'lw1sdlwk0004ZR'];
const SHOP_FN_HOST = 'lw1sdlwk0007KQ';
const SHOP_FN_INSTANCE = '6c1e0b9d4a2f8e7c5b3a1d0f9e8c7b6a';
const REDIS_HOST = 'shop-cache.redis.cache.windows.net:6380';
const SQL_TARGET = 'shop-sql.database.windows.net | orders';
const CITIES = [
  ['Amsterdam', 'North Holland', 'Netherlands'],
  ['Berlin', 'Land Berlin', 'Germany'],
  ['Paris', 'Ile-de-France', 'France'],
  ['Madrid', 'Madrid', 'Spain'],
  ['Dublin', 'Leinster', 'Ireland'],
] as const;

/** Columns every Application Insights row of one operation shares. */
interface AiContext {
  op: string;
  parent: string;
  role: string;
  instance: string;
  version: string;
  opName: string;
}
function aiRow(type: string, t: number, ctx: AiContext, cols: Json): void {
  azureRecords.push({
    time: azTime(t),
    resourceId: upper(APPI),
    Type: type,
    OperationId: ctx.op,
    ParentId: ctx.parent,
    OperationName: ctx.opName,
    AppRoleName: ctx.role,
    AppRoleInstance: ctx.instance,
    AppVersion: ctx.version,
    SDKVersion: ctx.role === 'shop-fn' ? 'azurefunctions-netiso: 4.1036.1.23224' : 'dotnetc:2.22.0-997',
    ItemCount: 1,
    ...cols,
  });
}
interface Dependency {
  id?: string;
  type: string;
  name: string;
  target: string;
  data: string;
  ms: number;
  ok: boolean;
  code: string;
}
function aiDependency(t: number, ctx: AiContext, d: Dependency): string {
  const id = d.id ?? hex(8);
  aiRow('AppDependencies', t, ctx, { Id: id, Name: d.name, Target: d.target, DependencyType: d.type, Data: d.data, ResultCode: d.code, Success: d.ok, DurationMs: round(d.ms, 4) });
  return id;
}

function functionLog(t: number, fn: string, invocation: string, message: string, user = false): void {
  azureRecords.push({
    time: azTime(t),
    resourceId: upper(SHOP_FN),
    category: 'FunctionAppLogs',
    operationName: 'Microsoft.Web/sites/functions/log',
    level: 'Informational',
    location: 'West Europe',
    properties: {
      appName: 'shop-fn',
      roleInstance: SHOP_FN_HOST,
      message,
      category: user ? `Function.${fn}.User` : `Function.${fn}`,
      hostVersion: '4.1036.1.23224',
      functionInvocationId: invocation,
      functionName: `Functions.${fn}`,
      hostInstanceId: SHOP_FN_INSTANCE,
      level: 'Information',
      levelId: 2,
      processId: 2132,
    },
  });
}
const executed = (t: number) => cell(siteStats, t, 'shop-fn', newSite).executions++;

/** shop-fn's ProcessOrder, called over HTTP by shop-api; returns how long it took. */
function processOrder(t: number, op: string, parent: string, order: string): number {
  const id = hex(8);
  const invocation = guid();
  const ctx: AiContext = { op, parent: id, role: 'shop-fn', instance: SHOP_FN_HOST, version: '1.6.0', opName: 'ProcessOrder' };
  const queueMs = skew(4, 0.3);
  const ms = round(queueMs + skew(9), 3);
  aiRow('AppRequests', t, ctx, {
    Id: id,
    ParentId: parent,
    Name: 'ProcessOrder',
    Url: 'https://shop-fn.azurewebsites.net/api/ProcessOrder',
    Source: '',
    ResultCode: '200',
    Success: true,
    DurationMs: ms,
    Properties: { FunctionName: 'ProcessOrder', InvocationId: invocation, TriggerReason: 'This function was programmatically called via the host APIs.', LogLevel: 'Information', Category: 'Host.Results' },
  });
  aiDependency(t + 2, ctx, { type: 'Azure queue', name: 'POST shopassets', target: 'shopassets.queue.core.windows.net', data: 'https://shopassets.queue.core.windows.net/order-events/messages', ms: queueMs, ok: true, code: '201' });
  functionLog(t + ms - 1, 'ProcessOrder', invocation, `Order ${order} queued for fulfilment`, true);
  functionLog(t + ms, 'ProcessOrder', invocation, `Executed 'Functions.ProcessOrder' (Succeeded, Id=${invocation}, Duration=${Math.round(ms)}ms)`);
  recordSite(t, 'shop-fn', 200, ms);
  executed(t);
  return ms;
}

every(
  5 * MINUTE,
  (t) => {
    const id = hex(8);
    const invocation = guid();
    const ctx: AiContext = { op: hex(16), parent: id, role: 'shop-fn', instance: SHOP_FN_HOST, version: '1.6.0', opName: 'SyncInventory' };
    functionLog(t, 'SyncInventory', invocation, `Executing 'Functions.SyncInventory' (Reason='Timer fired at ${iso(t)}', Id=${invocation})`);
    const sqlMs = skew(1800, 0.3);
    aiDependency(t + 40, ctx, { type: 'SQL', name: SQL_TARGET, target: SQL_TARGET, data: 'MERGE dbo.Inventory AS target USING @feed AS source ON target.Sku = source.Sku WHEN MATCHED THEN UPDATE SET target.OnHand = source.OnHand', ms: sqlMs, ok: true, code: '0' });
    const ms = round(sqlMs + skew(420), 3);
    functionLog(t + 50 + sqlMs, 'SyncInventory', invocation, `Synced ${int(1200, 1900)} SKUs from the warehouse feed`, true);
    aiRow('AppRequests', t, ctx, { Id: id, ParentId: ctx.op, Name: 'SyncInventory', Source: '', ResultCode: '0', Success: true, DurationMs: ms, Properties: { FunctionName: 'SyncInventory', InvocationId: invocation, TriggerReason: 'Timer fired', Category: 'Host.Results' } });
    functionLog(t + ms, 'SyncInventory', invocation, `Executed 'Functions.SyncInventory' (Succeeded, Id=${invocation}, Duration=${Math.round(ms)}ms)`);
    executed(t);
  },
  true,
);

function consoleLog(t: number, host: string, level: 'Informational' | 'Error', text: string): void {
  azureRecords.push({
    time: azTime(t),
    resourceId: upper(SHOP_API),
    category: 'AppServiceConsoleLogs',
    operationName: 'Microsoft.Web/sites/log',
    level,
    properties: { ResultDescription: text, Host: host, ContainerId: `${hash(host).toString(16)}d2c4e6f8a0b1c3d5e7f9a1b3c5d7e9f1a3b5c7d9e1f3a5b7c9d1e3f5a7b9` },
  });
}

const SHOP_API_ROUTES = [
  { weight: 60, method: 'GET', route: '/api/products/{id}', action: 'Products/Get', ms: 31 },
  { weight: 25, method: 'POST', route: '/api/orders', action: 'Orders/Create', ms: 64 },
  { weight: 15, method: 'GET', route: '/api/cart', action: 'Cart/Get', ms: 18 },
];
const ORDER_ROUTE = SHOP_API_ROUTES[1]!;
const redisTimeout = (key: string, host: string) =>
  `Timeout performing GET (5000ms), next: GET ${key}, inst: 0, qu: 0, qs: ${int(20, 60)}, aw: False, bw: SpinningDown, rs: ReadAsync, ws: Idle, in: 0, serverEndpoint: ${REDIS_HOST}, mc: 1/1/0, mgr: 10 of 10 available, clientName: ${host}, IOCP: (Busy=0,Free=1000,Min=2,Max=1000), WORKER: (Busy=${int(30, 60)},Free=32707,Min=2,Max=32767), v: 2.7.33.41805`;
const DEADLOCK = 'Transaction (Process ID 87) was deadlocked on lock resources with another process and has been chosen as the deadlock victim. Rerun the transaction.';

interface Failure {
  type: string;
  message: string;
  method: string;
  file: string;
  line: number;
}

/** One shop-api request: the HTTP log, its Application Insights request and dependencies, maybe a trace or an exception. */
function shopApiRequest(t: number, route: (typeof SHOP_API_ROUTES)[number], deadlock = false): void {
  const host = pick(SHOP_API_HOSTS);
  const requestId = hex(8);
  const ctx: AiContext = { op: hex(16), parent: requestId, role: 'shop-api', instance: host, version: shopApiVersion(t), opName: `${route.method} ${route.action}` };
  const trouble = inAny(REDIS_TROUBLE, t);
  const user = `u_${int(1000, 9999)}`;
  let cursor = t + between(0.3, 1.5);
  let status = route.method === 'POST' ? 201 : 200;
  let failure: Failure | null = null;
  let path = route.route;
  let note: string | null = null;

  const redis = (command: 'GET' | 'SET', key: string): 'hit' | 'miss' | 'timeout' => {
    let ms = skew(command === 'GET' ? 0.9 : 0.6, 0.4);
    let outcome: 'hit' | 'miss' | 'timeout' = command === 'SET' || chance(0.86) ? 'hit' : 'miss';
    if (trouble && command === 'GET') {
      if (chance(0.3)) {
        outcome = 'timeout';
        ms = 5000 + skew(12, 0.5);
      } else {
        ms = between(1000, 4000);
      }
    }
    aiDependency(cursor, ctx, { type: 'Redis', name: command, target: REDIS_HOST, data: `${command} ${key}`, ms, ok: outcome !== 'timeout', code: outcome === 'timeout' ? 'Timeout' : '0' });
    cursor += ms;
    if (command === 'GET' && outcome !== 'timeout') bump(t, outcome === 'hit' ? 'redis-hit' : 'redis-miss');
    if (outcome === 'timeout') failure = { type: 'StackExchange.Redis.RedisTimeoutException', message: redisTimeout(key, host), method: 'Shop.Api.Caching.RedisCache.GetAsync', file: 'RedisCache.cs', line: 57 };
    return outcome;
  };
  const sql = (data: string, typical: number, ok = true) => {
    const ms = skew(typical);
    aiDependency(cursor, ctx, { type: 'SQL', name: SQL_TARGET, target: SQL_TARGET, data, ms, ok, code: ok ? '0' : '1205' });
    cursor += ms;
  };

  if (route.route === '/api/products/{id}') {
    const id = int(1000, 1400);
    path = `/api/products/${id}`;
    const got = redis('GET', `product:${id}`);
    if (got === 'miss') {
      sql('SELECT p.Id, p.Name, p.PriceCents, p.Currency FROM dbo.Products p WHERE p.Id = @id', 4);
      redis('SET', `product:${id}`);
    }
    if (got !== 'timeout' && chance(0.02)) status = 404;
    note = got === 'timeout' ? null : `Product ${id} served from ${got === 'hit' ? 'cache' : 'the database'}`;
  } else if (route.route === '/api/cart') {
    const got = redis('GET', `cart:${user}`);
    note = got === 'timeout' ? null : `Cart for ${user} has ${int(0, 6)} items`;
  } else if (redis('GET', `cart:${user}`) !== 'timeout') {
    const order = `ord_${hex(5)}`;
    if (deadlock) {
      sql('INSERT INTO dbo.Orders (Id, UserId, TotalCents) VALUES (@id, @user, @total); UPDATE dbo.Inventory SET Reserved = Reserved + @qty WHERE Sku = @sku', 2100, false);
      failure = { type: 'Microsoft.Data.SqlClient.SqlException', message: DEADLOCK, method: 'Shop.Api.Orders.OrderStore.CreateAsync', file: 'OrderStore.cs', line: 112 };
    } else {
      sql('INSERT INTO dbo.Orders (Id, UserId, TotalCents) VALUES (@id, @user, @total); UPDATE dbo.Inventory SET Reserved = Reserved + @qty WHERE Sku = @sku', 6);
      const dependencyId = hex(8);
      const fnMs = processOrder(cursor + skew(1.5), ctx.op, dependencyId, order);
      const httpMs = fnMs + skew(3, 0.3);
      aiDependency(cursor, ctx, { id: dependencyId, type: 'HTTP', name: 'POST /api/ProcessOrder', target: 'shop-fn.azurewebsites.net', data: 'https://shop-fn.azurewebsites.net/api/ProcessOrder', ms: httpMs, ok: true, code: '200' });
      cursor += httpMs;
      bump(t, 'orders');
      note = `Order ${order} created for ${user}`;
      if (chance(0.15)) consoleLog(cursor, host, 'Informational', `info: Shop.Api.Orders.OrdersController[0]\n      Order ${order} created for ${user} (${int(1, 6)} items)`);
    }
  }
  if (failure) status = 500;
  const ms = round(cursor - t + skew(route.ms), 3);
  const city = pick(CITIES);
  recordSite(t, 'shop-api', status, ms);

  aiRow('AppRequests', t, ctx, {
    Id: requestId,
    ParentId: ctx.op,
    Name: `${route.method} ${route.route}`,
    Url: `https://shop-api.azurewebsites.net${path}`,
    Source: '',
    ResultCode: String(status),
    Success: status < 400,
    DurationMs: ms,
    ClientIP: '0.0.0.0',
    ClientCity: city[0],
    ClientStateOrProvince: city[1],
    ClientCountryOrRegion: city[2],
    ClientType: 'PC',
    Properties: { AspNetCoreEnvironment: 'Production', DeveloperMode: 'false' },
  });
  azureRecords.push({
    time: azTime(t + ms),
    resourceId: upper(SHOP_API),
    category: 'AppServiceHTTPLogs',
    operationName: 'Microsoft.Web/sites/log',
    properties: {
      CsHost: 'shop-api.azurewebsites.net',
      CIp: clientIp(),
      SPort: '443',
      CsUriStem: path,
      CsUriQuery: '-',
      CsMethod: route.method,
      TimeTaken: Math.round(ms),
      ScStatus: String(status),
      Result: 'Success',
      CsBytes: String(int(200, 1400)),
      ScBytes: String(status >= 400 ? int(150, 600) : int(500, 12_000)),
      UserAgent: pick(USER_AGENTS).replace(/ /g, '+'),
      Cookie: '-',
      CsUsername: '-',
      Referer: '-',
      ComputerName: host,
    },
  });
  if (failure) {
    const f: Failure = failure;
    aiRow('AppExceptions', cursor, ctx, {
      ProblemId: `${f.type} at ${f.method}`,
      ExceptionType: f.type,
      OuterType: f.type,
      OuterMessage: f.message,
      OuterMethod: f.method,
      Method: f.method,
      SeverityLevel: 3,
      Details: [
        {
          outerId: '0',
          type: f.type,
          message: f.message,
          parsedStack: [
            { level: 0, method: f.method, assembly: 'Shop.Api, Version=2.9.0.0, Culture=neutral, PublicKeyToken=null', fileName: `/src/Shop.Api/${f.file}`, line: f.line },
            { level: 1, method: `Shop.Api.Controllers.${route.action.split('/')[0]}Controller.${route.action.split('/')[1]}Async`, assembly: 'Shop.Api', fileName: `/src/Shop.Api/Controllers/${route.action.split('/')[0]}Controller.cs`, line: 41 },
            { level: 2, method: 'Microsoft.AspNetCore.Mvc.Infrastructure.ActionMethodExecutor+TaskOfIActionResultExecutor.Execute', assembly: 'Microsoft.AspNetCore.Mvc.Core', line: 0 },
          ],
        },
      ],
      Properties: { CategoryName: 'Microsoft.AspNetCore.Diagnostics.ExceptionHandlerMiddleware', RequestPath: path },
    });
    consoleLog(cursor + 1, host, 'Error', `fail: Microsoft.AspNetCore.Diagnostics.ExceptionHandlerMiddleware[1]\n      An unhandled exception has occurred while executing the request.\n      ${f.type}: ${f.message}`);
  } else if (note && chance(0.3)) {
    aiRow('AppTraces', cursor, ctx, { Message: note, SeverityLevel: 1, Properties: { CategoryName: `Shop.Api.${route.action.split('/')[0]}Controller` } });
  }
}
every(3 * SECOND, (t) => shopApiRequest(t, weighted(SHOP_API_ROUTES)));

// Azure SQL: a deadlock about every fifteen minutes, and the order that lost it.
every(15 * MINUTE, (t) => {
  bump(t, 'deadlock');
  const victim = int(60, 120);
  azureRecords.push({
    LogicalServerName: 'shop-sql',
    SubscriptionId: SUB,
    ResourceGroup: 'shop-data',
    time: azTime(t),
    resourceId: upper(ORDERS_DB_ID),
    category: 'Deadlocks',
    operationName: 'DeadlockEvent',
    properties: {
      ElasticPoolName: '',
      DatabaseName: 'orders',
      deadlock_xml: `<deadlock><victim-list><victimProcess id="process${hex(6)}" /></victim-list><process-list><process id="process${hex(6)}" spid="${victim}" waitresource="KEY: 5:72057594045071360 (8194443284a0)" lockMode="U" /><process id="process${hex(6)}" spid="${victim + 13}" waitresource="KEY: 5:72057594045136896 (a0c936a3c965)" lockMode="X" /></process-list><resource-list><keylock objectname="orders.dbo.Inventory" indexname="PK_Inventory" mode="X" /><keylock objectname="orders.dbo.Orders" indexname="PK_Orders" mode="X" /></resource-list></deadlock>`,
    },
  });
  shopApiRequest(t + 200, ORDER_ROUTE, true);
});

// AKS: Container Insights rows exported from Log Analytics.
const AKS_PODS = [
  { pod: 'inventory-6f8d9c7b5-q2m4x', container: 'inventory', node: 'aks-user-31718369-vmss000001' },
  { pod: 'inventory-6f8d9c7b5-w7k3p', container: 'inventory', node: 'aks-user-31718369-vmss000002' },
  { pod: 'notifications-7b9c8d6f4-z5h2j', container: 'notifications', node: 'aks-user-31718369-vmss000002' },
];
every(6 * SECOND, (t) => {
  const p = pick(AKS_PODS);
  let message: Json;
  if (p.container === 'inventory') {
    message = chance(0.04)
      ? { level: 'warn', ts: round(t / 1000, 3), caller: 'feed/client.go:88', msg: 'warehouse feed slow, retrying', attempt: 2, latency_ms: int(2500, 4000) }
      : { level: 'info', ts: round(t / 1000, 3), caller: 'http/server.go:142', msg: 'request served', method: 'GET', path: `/v1/stock/${int(1000, 1400)}`, status: 200, duration_ms: round(skew(6), 2) };
  } else {
    message = chance(0.03)
      ? { level: 'error', msg: 'smtp send failed: 421 4.7.0 Try again later', provider: 'sendgrid', attempt: 1 }
      : { level: 'info', msg: `email sent: ${pick(['order_confirmation', 'shipping_update', 'password_reset'])}`, provider: 'sendgrid', duration_ms: Math.round(skew(180)) };
  }
  azureRecords.push({
    TimeGenerated: azTime(t),
    Type: 'ContainerLogV2',
    _ResourceId: AKS.toLowerCase(),
    Computer: p.node,
    ContainerId: `${hash(p.pod).toString(16).padStart(8, '0')}4f1d2c3b5a6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e`,
    ContainerName: p.container,
    PodName: p.pod,
    PodNamespace: 'shop',
    LogMessage: message,
    LogSource: 'stdout',
    TenantId: '5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b',
    SourceSystem: 'Containers',
  });
});

// The Activity Log story: a config change, the 2.9.0 slot swap, a deallocated VM, a Redis change.
armOperation(ago(45), ago(45) + 1200, SHOP_API, 'Microsoft.Web/sites/config/write', ADA);
slotSwap(ago(30) + 40 * SECOND, '2.9.0');
armOperation(ago(25), REPORT_VM_OFF, REPORT_VM, 'Microsoft.Compute/virtualMachines/deallocate/action', GRACE);
{
  const done = ago(10) + 25 * SECOND;
  const correlationId = armOperation(ago(10), done, REDIS, 'Microsoft.Cache/Redis/write', ADA);
  at(done + 2 * SECOND, () => gridWrite(done, REDIS, 'Microsoft.Cache/Redis/write', ADA, correlationId));
}

// Live: a release every twelve minutes, catalog on Cloud Run and shop-api by slot swap in turn.
if (LIVE) {
  for (let k = 0; k < 120; k++) {
    const t = START + (6 + 12 * k) * MINUTE;
    if (k % 2 === 0) {
      const sha = hex(4).slice(0, 7);
      const revision = `catalog-${String(17 + k / 2).padStart(5, '0')}-${letters(3)}`;
      revisions.catalog!.push({ at: t, name: revision, image: sha });
      release(t - 150 * SECOND, 'catalog', sha, revision, t);
    } else {
      slotSwap(t, `2.9.${(k + 1) / 2}`);
    }
  }
}

// ------------------------------------------------------------------ alerts (Cloud Monitoring and Azure Monitor webhooks)

type AlertKind = 'gcp-monitoring' | 'azure-monitor';
/** Alert notifications due, by the Opsvorn service whose integration key receives them. */
const alertQueue: { kind: AlertKind; service: string; body: Json }[] = [];

interface GcpPolicy {
  service: string;
  policy: string;
  condition: string;
  severity: 'Critical' | 'Error' | 'Warning';
  metric: { type: string; displayName: string; labels?: Record<string, string> };
  resource: { type: string; labels: Record<string, string> };
  resourceName: string;
  resourceType: string;
  filter: string;
  threshold: number;
  observed: [number, number];
  team: string;
  docs: string;
}
/** A Cloud Monitoring incident that opens and closes; Opsvorn stamps alerts on arrival, so only ones still open at start are sent. */
function gcpIncident(opened: number, closed: number, p: GcpPolicy): void {
  if (closed <= START) return;
  const id = `0.${letters(5)}${int(10, 99)}${letters(5)}`;
  const base = {
    incident_id: id,
    scoping_project_id: PROJECT,
    scoping_project_number: Number(PROJECT_NUMBER),
    url: `https://console.cloud.google.com/monitoring/alerting/incidents/${id}?project=${PROJECT}`,
    severity: p.severity,
    started_at: Math.floor(opened / 1000),
    resource_name: `${PROJECT} ${p.resourceName}`,
    resource_display_name: p.resourceName,
    resource_type_display_name: p.resourceType,
    resource: p.resource,
    metric: { type: p.metric.type, displayName: p.metric.displayName, labels: p.metric.labels ?? {} },
    metadata: { system_labels: {}, user_labels: { team: p.team } },
    policy_name: p.policy,
    policy_user_labels: { team: p.team },
    condition_name: p.condition,
    threshold_value: String(p.threshold),
    condition: {
      name: `projects/${PROJECT}/alertPolicies/${hash(p.policy)}/conditions/${hash(p.condition)}`,
      displayName: p.condition,
      conditionThreshold: { filter: p.filter, comparison: 'COMPARISON_GT', thresholdValue: p.threshold, duration: '120s' },
    },
    documentation: { content: p.docs, mime_type: 'text/markdown', subject: `[ALERT - ${p.severity}] ${p.policy}` },
  };
  at(opened, () =>
    alertQueue.push({
      kind: 'gcp-monitoring',
      service: p.service,
      body: { version: '1.2', incident: { ...base, state: 'open', observed_value: String(p.observed[0]), summary: `${p.metric.displayName} for ${p.resourceName} is above the threshold of ${p.threshold} with a value of ${p.observed[0]}.` } },
    }),
  );
  at(closed, () =>
    alertQueue.push({
      kind: 'gcp-monitoring',
      service: p.service,
      body: {
        version: '1.2',
        incident: { ...base, state: 'closed', ended_at: Math.floor(closed / 1000), observed_value: String(p.observed[1]), summary: `${p.metric.displayName} for ${p.resourceName} returned to normal with a value of ${p.observed[1]}.` },
      },
    }),
  );
}

interface AzureRule {
  service: string;
  rule: string;
  severity: string;
  target: string;
  metric: string;
  namespace: string;
  threshold: number;
  aggregation: string;
  value: [number, number];
  description: string;
}
/** An Azure Monitor metric alert (common alert schema) that fires and resolves. */
function azureAlert(fired: number, resolved: number, r: AzureRule): void {
  if (resolved <= START) return;
  const alertId = `/subscriptions/${SUB}/providers/Microsoft.AlertsManagement/alerts/${guid()}`;
  const ruleId = `${groupOf(r.target)}/providers/microsoft.insights/metricAlerts/${r.rule.replace(/[^\w-]+/g, '-')}`;
  const payload = (condition: 'Fired' | 'Resolved', when: number, value: number): Json => ({
    schemaId: 'azureMonitorCommonAlertSchema',
    data: {
      essentials: {
        alertId,
        alertRule: r.rule,
        severity: r.severity,
        signalType: 'Metric',
        monitorCondition: condition,
        monitoringService: 'Platform',
        alertTargetIDs: [r.target.toLowerCase()],
        configurationItems: [r.target.split('/').pop()!],
        originAlertId: `${SUB}_${ruleId.toLowerCase()}_${hash(r.rule)}`,
        firedDateTime: azTime(fired),
        ...(condition === 'Resolved' && { resolvedDateTime: azTime(when) }),
        description: r.description,
        essentialsVersion: '1.0',
        alertContextVersion: '1.0',
      },
      alertContext: {
        properties: null,
        conditionType: 'SingleResourceMultipleMetricCriteria',
        condition: {
          windowSize: 'PT5M',
          allOf: [{ metricName: r.metric, metricNamespace: r.namespace, operator: 'GreaterThan', threshold: String(r.threshold), timeAggregation: r.aggregation, dimensions: [], metricValue: value, webTestName: null }],
          windowStartTime: iso(when - 5 * MINUTE),
          windowEndTime: iso(when),
        },
      },
      customProperties: null,
    },
  });
  at(fired, () => alertQueue.push({ kind: 'azure-monitor', service: r.service, body: payload('Fired', fired, r.value[0]) }));
  at(resolved, () => alertQueue.push({ kind: 'azure-monitor', service: r.service, body: payload('Resolved', resolved, r.value[1]) }));
}

gcpIncident(ORDERS_DB.from + 2 * MINUTE, START + 6 * MINUTE, {
  service: 'Platform',
  policy: 'orders-db CPU',
  condition: 'Cloud SQL Database - CPU utilization',
  severity: 'Critical',
  metric: { type: 'cloudsql.googleapis.com/database/cpu/utilization', displayName: 'CPU utilization' },
  resource: SQL_RESOURCE,
  resourceName: `${PROJECT}:orders-db`,
  resourceType: 'Cloud SQL Database',
  filter: `resource.type = "cloudsql_database" AND resource.labels.database_id = "${PROJECT}:orders-db" AND metric.type = "cloudsql.googleapis.com/database/cpu/utilization"`,
  threshold: 0.85,
  observed: [0.93, 0.34],
  team: 'platform',
  docs: 'orders-db is close to its CPU limit. Check the connection count and the slow query log, then follow the [orders-db runbook](https://wiki.example.com/runbooks/orders-db).',
});
azureAlert(VM_HOT.from + 2 * MINUTE, START + 6 * MINUTE, {
  service: 'Platform',
  rule: 'api-vm-1 CPU above 90%',
  severity: 'Sev2',
  target: API_VM_1,
  metric: 'Percentage CPU',
  namespace: 'Microsoft.Compute/virtualMachines',
  threshold: 90,
  aggregation: 'Average',
  value: [94.2, 38.6],
  description: 'api-vm-1 has been above 90% CPU for 5 minutes.',
});
for (const w of PAYMENT_TIMEOUTS) {
  gcpIncident(w.from + 2 * MINUTE, w.to + 3 * MINUTE, {
    service: 'Checkout',
    policy: 'checkout 5xx responses',
    condition: 'Cloud Run Revision - Request count (5xx)',
    severity: 'Error',
    metric: { type: 'run.googleapis.com/request_count', displayName: 'Request count', labels: { response_code_class: '5xx' } },
    resource: runResource('checkout', revisionAt('checkout', w.from).name),
    resourceName: 'checkout',
    resourceType: 'Cloud Run Revision',
    filter: 'resource.type = "cloud_run_revision" AND resource.labels.service_name = "checkout" AND metric.type = "run.googleapis.com/request_count" AND metric.labels.response_code_class = "5xx"',
    threshold: 5,
    observed: [int(18, 30), 0],
    team: 'payments',
    docs: 'checkout is answering with 5xx. Payment provider timeouts show up as 504s; see the [payments runbook](https://wiki.example.com/runbooks/payments).',
  });
}
for (const w of REDIS_TROUBLE) {
  azureAlert(w.from + 2 * MINUTE, w.to + 3 * MINUTE, {
    service: 'Shop API',
    rule: 'shop-api HTTP 5xx',
    severity: 'Sev1',
    target: SHOP_API,
    metric: 'Http5xx',
    namespace: 'Microsoft.Web/sites',
    threshold: 10,
    aggregation: 'Total',
    value: [int(14, 40), 0],
    description: 'shop-api returned more than 10 server errors in 5 minutes.',
  });
}

// ------------------------------------------------------------------ Opsvorn

const googleCloud = await fakeCloud(gcpApi);
const azureCloud = await fakeCloud(azureApi);

const opsvorn = await createOpsvorn({
  // Always in memory, whatever DATABASE_URL or OPSVORN_DATA_DIR say.
  databaseUrl: undefined,
  dataDir: ':memory:',
  port,
  host: '127.0.0.1',
  baseUrl,
  adminEmail: undefined,
  adminPassword: undefined,
  engine: true,
  logLevel: 'warn',
}).catch((err: unknown) => {
  console.error(`Opsvorn could not start: ${errorMessage(err)}`);
  process.exit(1);
});
const { app, ctx } = opsvorn;

try {
  await app.listen({ port, host: '127.0.0.1' });
} catch (err) {
  const busy = (err as NodeJS.ErrnoException).code === 'EADDRINUSE';
  console.error(busy ? `Port ${port} is already in use. Try another PORT.` : `Could not listen on port ${port}: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}

let cookie = '';
let ingestToken = '';

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${localUrl}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${text.slice(0, 300)}`);
  if (url === '/api/v1/auth/setup') cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
  return (text ? JSON.parse(text) : {}) as T;
}

const sent = { gcpLogs: 0, gcpEvents: 0, azureLogs: 0, spans: 0, changes: 0, grid: 0, alerts: 0, rejected: 0 };
const reported = new Set<string>();
/** Prints each distinct intake problem once. */
function problem(where: string, message: string): void {
  const line = `${where}: ${message}`;
  if (reported.has(line)) return;
  reported.add(line);
  console.warn(`  ${line}`);
}
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${localUrl}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Pub/Sub push: one message per request live, wrapped batches for the history. */
async function flushGcp(queue: Json[], path: '/gcp/logs' | '/gcp/events', batch: number): Promise<number> {
  let accepted = 0;
  while (queue.length) {
    const messages = queue.splice(0, batch);
    const res = await post(`${path}?api_key=${ingestToken}`, messages.length === 1 ? messages[0] : messages, { 'user-agent': 'APIs-Google; (+https://developers.google.com/webmasters/APIs-Google.html)' });
    if (res.status !== 204) {
      problem(path, `${res.status} ${(await res.text()).slice(0, 300)}`);
      continue;
    }
    accepted += Number(res.headers.get('x-opsvorn-records-accepted') ?? 0);
    const rejected = Number(res.headers.get('x-opsvorn-records-rejected') ?? 0);
    if (rejected) {
      sent.rejected += rejected;
      problem(path, res.headers.get('x-opsvorn-error') ?? `${rejected} records rejected`);
    }
  }
  return accepted;
}

interface AzureResult {
  accepted: number;
  rejected: number;
  errors: string[];
  logs?: number;
  spans?: number;
  changes: number;
}
async function flushAzure(): Promise<void> {
  while (azureRecords.length) {
    const records = azureRecords.splice(0, 500);
    const res = await post('/azure/logs', { records }, { authorization: `Bearer ${ingestToken}`, 'user-agent': 'opsvorn-eventhub-forwarder/1.0' });
    const text = await res.text();
    if (!res.ok) {
      problem('/azure/logs', `${res.status} ${text.slice(0, 300)}`);
      continue;
    }
    const out = JSON.parse(text) as AzureResult;
    sent.azureLogs += out.logs ?? 0;
    sent.spans += out.spans ?? 0;
    sent.changes += out.changes;
    sent.rejected += out.rejected;
    for (const e of out.errors) problem('/azure/logs', e);
  }
  if (gridEvents.length) {
    const events = gridEvents.splice(0);
    const res = await post(`/azure/eventgrid?api_key=${ingestToken}`, events, { 'aeg-event-type': 'Notification', 'aeg-subscription-name': 'OPSVORN-RESOURCE-WRITES' });
    const text = await res.text();
    if (!res.ok) return problem('/azure/eventgrid', `${res.status} ${text.slice(0, 300)}`);
    const out = JSON.parse(text) as AzureResult;
    sent.grid += out.accepted;
    sent.changes += out.changes;
    sent.rejected += out.rejected;
    for (const e of out.errors) problem('/azure/eventgrid', e);
  }
}

/** Integration key paths by `<kind>:<service>`. */
const alertPaths = new Map<string, string>();
async function flushAlerts(): Promise<void> {
  for (const a of alertQueue.splice(0)) {
    const path = alertPaths.get(`${a.kind}:${a.service}`);
    if (!path) continue;
    const res = await post(path, a.body);
    if (res.ok) sent.alerts++;
    else problem(path.replace(/integrations\/[^/]+/, 'integrations/…'), `${res.status} ${(await res.text()).slice(0, 300)}`);
  }
}

/** Sends everything generated so far; the history goes in batches, live traffic as it would arrive. */
async function flush(history: boolean): Promise<void> {
  sent.gcpLogs += await flushGcp(gcpLogs, '/gcp/logs', history ? 200 : 1);
  sent.gcpEvents += await flushGcp(gcpEvents, '/gcp/events', history ? 50 : 1);
  await flushAzure();
  await flushAlerts();
}

const GCP_CONFIG = { projectId: PROJECT, auth: 'service_account_key', intervalSeconds: 60, collectInstances: true, endpointUrl: googleCloud.base };
const AZURE_CONFIG = {
  subscriptionId: SUB,
  tenantId: TENANT,
  clientId: CLIENT,
  auth: 'client_secret',
  intervalSeconds: 60,
  backfillMinutes: 60,
  collectVirtualMachines: true,
  endpointUrl: azureCloud.base,
};
interface PollOutcome {
  result: { ok: boolean; message: string; records: number };
}

async function seed(): Promise<void> {
  await api('POST', '/api/v1/auth/setup', { name: 'Dev Owner', email: EMAIL, password: PASSWORD, orgName: 'Acme' });
  ingestToken = (await api<{ token: string }>('POST', '/api/v1/ingest-keys', { name: 'Google Cloud and Azure' })).token;
  const keys: [string, AlertKind, string][] = [
    ['Checkout', 'gcp-monitoring', 'Cloud Monitoring'],
    ['Platform', 'gcp-monitoring', 'Cloud Monitoring'],
    ['Platform', 'azure-monitor', 'Azure Monitor'],
    ['Shop API', 'azure-monitor', 'Azure Monitor'],
  ];
  const services = new Map<string, string>();
  for (const [service, type, name] of keys) {
    if (!services.has(service)) services.set(service, (await api<{ id: string }>('POST', '/api/v1/services', { name: service })).id);
    const key = await api<{ url: string }>('POST', `/api/v1/services/${services.get(service)}/integration-keys`, { name, type });
    alertPaths.set(`${type}:${service}`, new URL(key.url).pathname);
  }

  const started = Date.now();
  runUntil(START);
  await flush(true);
  console.log(
    `  Sent ${sent.gcpLogs} Google Cloud log entries, ${sent.gcpEvents} build and deploy events, ${sent.azureLogs} Azure log records, ` +
      `${sent.spans} Application Insights spans, ${sent.changes} Azure changes and ${sent.alerts} alerts in ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );

  const gcp = await api<{ id: string }>('POST', '/api/v1/cloud/accounts', { provider: 'gcp', name: 'Shop (production)', config: GCP_CONFIG, secrets: { serviceAccountKey: KEY_FILE }, tags: { env: 'prod' } });
  // As if Opsvorn had been polling for an hour: the first poll reads that hour.
  await markCloudAccount(ctx, gcp.id, { dataAt: new Date(Date.now() - HOUR) });
  const azure = await api<{ id: string }>('POST', '/api/v1/cloud/accounts', { provider: 'azure', name: 'Contoso Shop', config: AZURE_CONFIG, secrets: { clientSecret: SECRET }, tags: { env: 'prod' } });
  for (const [label, id] of [
    ['Google Cloud project shop-prod', gcp.id],
    ['Azure subscription Contoso Shop', azure.id],
  ] as const) {
    const { result } = await api<PollOutcome>('POST', `/api/v1/cloud/accounts/${id}/poll`);
    if (result.ok) console.log(`  ${label}: ${result.message}`);
    else console.warn(`  ${label} could not be polled: ${result.message}`);
  }
}

console.log(`\n  Sending ${HISTORY / MINUTE} minutes of Google Cloud and Azure telemetry to ${baseUrl} …`);
try {
  await seed();
} catch (err) {
  console.error(`Could not seed: ${errorMessage(err)}`);
  await opsvorn.close().catch(() => undefined);
  process.exit(1);
}
await opsvorn.start();

const hasUi = existsSync(path.join(ctx.config.webDist, 'index.html'));
console.log(`
  Opsvorn (Google Cloud and Azure dev) is running at ${baseUrl}/data-sources/cloud/gcp
                                          and ${baseUrl}/data-sources/cloud/azure

  Sign in:     ${EMAIL} / ${PASSWORD}
  Ingest key:  ${ingestToken}
  Pub/Sub:     POST ${baseUrl}/gcp/logs?api_key=<ingest key>  (and /gcp/events)
  Event Hubs:  POST ${baseUrl}/azure/logs  (Authorization: Bearer <ingest key>)
  Pollers:     project shop-prod at ${googleCloud.base}, subscription ${SUB} at ${azureCloud.base}
  Live:        ${LIVE ? 'new traffic every 10 s, a release every 12 minutes (GCP_AZURE_LIVE=0 disables it)' : 'off'}
${hasUi ? '' : '\n  The web UI is not built yet, so only the API is available. Run `pnpm build` first.\n'}
  Everything lives in memory and is gone when you stop it (Ctrl+C).
`);

let stopping = false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function live(): Promise<void> {
  let ticks = 0;
  while (!stopping) {
    await sleep(10 * SECOND);
    if (stopping) return;
    try {
      // Without live traffic this still delivers the alerts that resolve after start.
      runUntil(Date.now());
      await flush(false);
    } catch (err) {
      if (!stopping) console.warn(`  live traffic: ${errorMessage(err)}`);
    }
    if (++ticks % 30 === 0) {
      googleCloud.requests.length = 0;
      azureCloud.requests.length = 0;
      prune(Date.now() - 3 * HOUR);
    }
  }
}
void live();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  await opsvorn.close().catch(() => undefined);
  await Promise.all([googleCloud.close(), azureCloud.close()]).catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
