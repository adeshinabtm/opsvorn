// Replays the requests a real OpenTelemetry Collector (otelcol-contrib, configured by the opsvorn-k8s
// chart) sent while watching the fake cluster of fixtures/kubernetes/record, and checks what Opsvorn
// makes of them: both OTLP encodings decode to the same data, and the cluster, its objects,
// problems, events, container logs, traces and usage come out as the fake cluster describes them.
// See fixtures/kubernetes/README.md for what was recorded and how to re-record.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SpanSearchResponse } from '../src/shared/apm';
import type { HostListResponse } from '../src/shared/infrastructure';
import type { K8sClusterSummary, K8sClustersResponse, K8sListResponse, K8sObject, K8sObjectDetail, K8sProblem, K8sProblemsResponse } from '../src/shared/kubernetes';
import type { LogEntry, LogSearchResponse } from '../src/shared/logs';
import { countDataPoints, countItems, type OtlpLogs, type OtlpMetrics, type OtlpResourceGroup } from '../src/telemetry/intake/otlp-model';
import { decodeLogsJson, decodeMetricsJson, decodeTracesJson } from '../src/telemetry/intake/otlp-json';
import { decodeLogsProto, decodeMetricsProto, decodeTracesProto } from '../src/telemetry/intake/otlp-proto';
import { decodeK8sRecords } from '../src/telemetry/kubernetes/ingest';
import { runK8sInventory, type InventoryRunResult } from '../src/telemetry/kubernetes/metrics-inventory';
import { bootIntake, type Harness } from './intake-helpers';

interface Recorded {
  file: string;
  path: string;
  encoding: 'json' | 'protobuf';
  contentType: string;
  contentEncoding: string;
  at: string;
  bytes: number;
  decompressedBytes?: number;
}

interface Manifest {
  collector: { name: string; version: string; userAgent: string };
  cluster: string;
  startedAt: string;
  requests: Recorded[];
}

const DIR = fileURLToPath(new URL('./fixtures/kubernetes/otelcol-contrib-0.167.0/', import.meta.url));
const OUT = fileURLToPath(new URL('../test-results/kubernetes-fixtures/', import.meta.url));
const manifest = JSON.parse(readFileSync(`${DIR}requests.json`, 'utf8')) as Manifest;
const { requests } = manifest;

const MIN = 60_000;
const CLUSTER = manifest.cluster;
/** The JSON copies of the object and event requests, addressed to a second cluster. */
const JSON_CLUSTER = `${CLUSTER}-json`;
/** The JSON copies of the metric requests alone: a cluster known only from metrics. */
const METRICS_CLUSTER = `${CLUSTER}-metrics`;
const N1 = 'ip-10-0-1-23.ec2.internal';
const N2 = 'ip-10-0-2-41.ec2.internal';
const CRASH_POD = 'checkout-7d9f8b6c5-zz9qp';

const at = (r: Recorded) => Date.parse(r.at);
const START = Date.parse(manifest.startedAt);
const LAST = Math.max(...requests.map(at));
const NOW = LAST + 30_000;
const WINDOW = { from: START - 30 * MIN, to: NOW + 10 * MIN };

/** What a request carries: "k8s-objects", "container-logs", "kubelet-stats-metrics"… */
const stream = (r: Recorded) => r.file.replace(/^\d+-/, '').replace(/\.(pb|json)\.gz$/, '');
const raw = (r: Recorded) => readFileSync(DIR + r.file);
const signalOf = (r: Recorded) => (r.path.endsWith('/metrics') ? 'metrics' : r.path.endsWith('/traces') ? 'traces' : 'logs');

type Groups = Array<OtlpResourceGroup<unknown>>;

function decode(r: Recorded, buf = gunzipSync(raw(r))): Groups {
  const signal = signalOf(r);
  if (r.encoding === 'protobuf') return signal === 'metrics' ? decodeMetricsProto(buf) : signal === 'traces' ? decodeTracesProto(buf) : decodeLogsProto(buf);
  const body: unknown = JSON.parse(buf.toString('utf8'));
  return signal === 'metrics' ? decodeMetricsJson(body) : signal === 'traces' ? decodeTracesJson(body) : decodeLogsJson(body);
}

function recordCount(r: Recorded, groups: Groups): number {
  return signalOf(r) === 'metrics' ? countDataPoints(groups as OtlpMetrics) : countItems(groups);
}

/** Every exporter of the recorder is doubled with an `encoding: json` copy, so requests come in pairs. */
function pairs(): Array<{ proto: Recorded; json: Recorded }> {
  const out: Array<{ proto: Recorded; json: Recorded }> = [];
  const open = new Map<string, Recorded>();
  for (const r of requests) {
    const key = `${r.path} ${stream(r)}`;
    const other = open.get(key);
    if (other && other.encoding !== r.encoding) {
      open.delete(key);
      out.push(r.encoding === 'protobuf' ? { proto: r, json: other } : { proto: other, json: r });
    } else open.set(key, r);
  }
  expect([...open.values()].map((r) => r.file)).toEqual([]);
  return out;
}

const clusterAttr = (name: string) => `{"key":"k8s.cluster.name","value":{"stringValue":"${name}"}}`;

/** A recorded JSON request moved to another cluster, with node names under another domain so hosts don't collide. */
function retarget(r: Recorded, cluster: string, domain: string): Buffer {
  const text = gunzipSync(raw(r)).toString('utf8');
  expect(text, r.file).toContain(clusterAttr(CLUSTER));
  return gzipSync(text.replaceAll(clusterAttr(CLUSTER), clusterAttr(cluster)).replaceAll('.ec2.internal', `.${domain}`));
}

/** Names that change with every recording (the CronJob's Job and pod carry the minute they ran). */
const stable = (name: string) => name.replace(/^report-\d+/, 'report-*');

function dump(name: string, value: unknown): void {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(`${OUT}${name}.json`, JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v), 2));
}

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;

let h: Harness;
let inventory: InventoryRunResult;
const failures: string[] = [];
const replayed: Array<{ file: string; ms: number; records: number; bytes: number }> = [];

async function post(r: Recorded, payload: Buffer, cluster: string): Promise<void> {
  const t0 = performance.now();
  const res = await h.send('POST', r.path, payload, {
    headers: { 'content-type': r.contentType, 'content-encoding': r.contentEncoding, 'user-agent': manifest.collector.userAgent },
  });
  const ms = performance.now() - t0;
  if (cluster === CLUSTER) replayed.push({ file: r.file, ms, records: recordCount(r, decode(r)), bytes: payload.length });
  // Everything accepted: an empty protobuf response, `{}` in JSON.
  const accepted = res.statusCode === 200 && (r.encoding === 'protobuf' ? res.rawPayload.length === 0 : res.body === '{}');
  if (!accepted) failures.push(`${cluster} ${r.file} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
}

const get = <T>(path: string) => h.api<T>('GET', path);
const qs = (params: Record<string, string>) => new URLSearchParams(params).toString();

async function clusterSummary(name: string): Promise<K8sClusterSummary> {
  const found = (await get<K8sClustersResponse>('/kubernetes/clusters')).clusters.find((c) => c.name === name);
  expect(found, `cluster ${name}`).toBeDefined();
  return found!;
}

async function list(cluster: string, kind: string): Promise<K8sObject[]> {
  return (await get<K8sListResponse>(`/kubernetes/objects?${qs({ cluster, kind, limit: '500' })}`)).items;
}

async function problems(cluster: string): Promise<K8sProblem[]> {
  return (await get<K8sProblemsResponse>(`/kubernetes/problems?${qs({ cluster })}`)).problems;
}

const detail = (cluster: string, kind: string, namespace: string, name: string) =>
  get<K8sObjectDetail>(`/kubernetes/object?${qs({ cluster, kind, namespace, name })}`);

async function searchLogs(query: string): Promise<LogEntry[]> {
  return (await h.api<LogSearchResponse>('POST', '/logs/search', { ...WINDOW, query, limit: 500 })).logs;
}

async function searchSpans(query: string) {
  return (await h.api<SpanSearchResponse>('POST', '/apm/spans/search', { ...WINDOW, query, limit: 100 })).spans;
}

/** The search behind one of an object's links (`/logs?q=…`). */
const linkQuery = (url: string) => new URL(url, 'http://opsvorn.test').searchParams.get('q') ?? '';

const problemKey = (p: K8sProblem) => `${p.type} ${p.severity} ${p.object.kind} ${p.object.namespace ? `${p.object.namespace}/` : ''}${stable(p.object.name)}${p.container ? `:${p.container}` : ''}`;

beforeAll(async () => {
  // Replay on the recording's own clock: object conditions, restarts and log timestamps are relative to it.
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true, now: START - 5 * MIN });
  h = await bootIntake();
  for (const r of requests) {
    vi.setSystemTime(at(r));
    if (r.encoding === 'protobuf') await post(r, raw(r), CLUSTER);
    else if (r.path === '/k8s/otlp/v1/logs') await post(r, retarget(r, JSON_CLUSTER, 'json.internal'), JSON_CLUSTER);
    else if (r.path === '/v1/metrics') await post(r, retarget(r, METRICS_CLUSTER, 'metrics.internal'), METRICS_CLUSTER);
  }
  vi.setSystemTime(NOW);
  inventory = await runK8sInventory(h.opsvorn.ctx, Date.now());
}, 120_000);

afterAll(async () => {
  await h?.close();
  vi.useRealTimers();
});

describe(`kubernetes: ${manifest.collector.name} ${manifest.collector.version} recording`, () => {
  it('holds every stream in both encodings', () => {
    expect(manifest.collector.version).toMatch(/^\d+\.\d+\.\d+$/);
    const streams = new Set(pairs().map((p) => `${p.proto.path} ${stream(p.proto)}`));
    expect([...streams].sort()).toEqual([
      '/k8s/otlp/v1/logs k8s-events',
      '/k8s/otlp/v1/logs k8s-objects',
      '/v1/logs container-logs',
      '/v1/metrics k8s-cluster-metrics',
      '/v1/metrics kubelet-stats-metrics',
      '/v1/traces traces',
    ]);
    for (const r of requests) expect(r.contentEncoding, r.file).toBe('gzip');
  });

  it('decodes protobuf and JSON to the same records', () => {
    const lines: string[] = [];
    for (const { proto, json } of pairs()) {
      const p = decode(proto);
      const j = decode(json);
      const flat = (groups: Groups) => groups.flatMap((g) => g.scopes.flatMap((s) => s.items.map((item) => ({ resource: g.resource, scope: s.scope, item }))));
      const fp = flat(p);
      const fj = flat(j);
      expect(fp.length, proto.file).toBe(fj.length);
      fp.forEach((rec, i) => expect(rec, `${proto.file} record ${i}`).toEqual(fj[i]));

      const time = (r: Recorded) => {
        const buf = raw(r);
        for (let i = 0; i < 3; i++) decode(r, gunzipSync(buf));
        const runs = 20;
        const t0 = performance.now();
        for (let i = 0; i < runs; i++) decode(r, gunzipSync(buf));
        return (performance.now() - t0) / runs;
      };
      lines.push(
        `${stream(proto)} (${recordCount(proto, p)} records): protobuf ${kb(proto.bytes)} gzip ${time(proto).toFixed(2)} ms, JSON ${kb(json.bytes)} gzip ${time(json).toFixed(2)} ms`,
      );
    }
    console.log(`[kubernetes] gunzip + decode per request (mean of 20):\n  ${lines.join('\n  ')}`);
  });

  it('splits object pulls and watched events by cluster without rejecting any', () => {
    const k8s = pairs().filter((p) => p.proto.path === '/k8s/otlp/v1/logs');
    const pulled = k8s.filter((p) => stream(p.proto) === 'k8s-objects');
    expect(pulled).toHaveLength(1);
    for (const { proto, json } of k8s) {
      const a = decodeK8sRecords(decode(proto) as OtlpLogs, null, NOW);
      const b = decodeK8sRecords(decode(json) as OtlpLogs, null, NOW);
      expect(a.invalid, proto.file).toBe(0);
      expect([...a.clusters.keys()]).toEqual([CLUSTER]);
      expect(a.clusters.get(CLUSTER)!.collectorVersion).toBe(manifest.collector.version);
      expect(a).toEqual(b);
    }
    const snapshot = decodeK8sRecords(decode(pulled[0]!.proto) as OtlpLogs, null, NOW).clusters.get(CLUSTER)!.snapshot;
    const kinds: Record<string, number> = {};
    for (const s of snapshot) kinds[s.input.kind] = (kinds[s.input.kind] ?? 0) + 1;
    expect(kinds).toEqual({
      CronJob: 1,
      DaemonSet: 1,
      Deployment: 3,
      HorizontalPodAutoscaler: 1,
      Ingress: 1,
      Job: 1,
      Namespace: 3,
      Node: 2,
      PersistentVolumeClaim: 1,
      Pod: 10,
      ReplicaSet: 4,
      Service: 3,
      StatefulSet: 1,
    });
    const events = k8s.filter((p) => stream(p.proto) === 'k8s-events').map((p) => decodeK8sRecords(decode(p.proto) as OtlpLogs, null, NOW).clusters.get(CLUSTER)!.events);
    expect(events.map((e) => e.map((x) => x.reason).sort())).toEqual([
      ['BackOff', 'BackoffLimitExceeded', 'Failed', 'FailedScheduling', 'Killing', 'NodeNotSchedulable', 'ScalingReplicaSet'],
      ['BackOff'],
    ]);
  });

  it('accepts every request in full', () => {
    expect(failures).toEqual([]);
    const total = replayed.reduce((n, r) => n + r.ms, 0);
    const records = replayed.reduce((n, r) => n + r.records, 0);
    console.log(
      `[kubernetes] replay of ${replayed.length} protobuf requests, ${records} records in ${total.toFixed(0)} ms (${Math.round((records / total) * 1000)} records/s):\n  ${replayed
        .map((r) => `${r.file} ${r.records} records, ${kb(r.bytes)}: ${r.ms.toFixed(1)} ms`)
        .join('\n  ')}`,
    );
    // Clusters with Kubernetes metric series: the main one and the metrics-only twin (the JSON twin sent objects only).
    expect(inventory.clusters).toBe(2);
  });

  it('summarizes the cluster', async () => {
    const c = await clusterSummary(CLUSTER);
    dump('cluster', c);
    expect(c).toMatchObject({
      provider: 'aws',
      distribution: 'eks',
      version: 'v1.31.4-eks-2d5f260',
      collectorVersion: manifest.collector.version,
      schemes: ['otel'],
      stale: false,
      nodes: { ready: 2, total: 2, cordoned: 1 },
      pods: { running: 7, unready: 1, pending: 2, succeeded: 0, failed: 1, unknown: 0, total: 10 },
      workloads: { deployments: 3, statefulsets: 1, daemonsets: 1, jobs: 1, cronjobs: 1 },
      namespaces: 3,
      dropped: 0,
    });
    expect(c.sources).toEqual(expect.arrayContaining(['snapshot', 'watch']));
    expect(c.cpu.allocatable).toBeCloseTo(2 * 3.92, 5);
    expect(c.memory.allocatable).toBe(2 * 15052224 * 1024);
    expect(c.cpu.usage).toBeGreaterThan(0);
    expect(c.memory.usage).toBeGreaterThan(0);
  });

  it('lists objects with kubectl-like status', async () => {
    const pods = await list(CLUSTER, 'pods');
    const nodes = await list(CLUSTER, 'nodes');
    const workloads = [...(await list(CLUSTER, 'deployments')), ...(await list(CLUSTER, 'statefulsets')), ...(await list(CLUSTER, 'daemonsets')), ...(await list(CLUSTER, 'jobs'))];
    dump('objects', { pods, nodes, workloads });
    const row = (o: K8sObject) => [`${o.kind} ${o.namespace}/${stable(o.name)}`, o.status, o.health, o.node, o.restarts];
    expect(pods.map(row).sort()).toEqual(
      [
        ['Pod shop/checkout-7d9f8b6c5-k2x8p', 'Running', 'ok', N1, 0],
        ['Pod shop/checkout-7d9f8b6c5-r7m4w', 'Running', 'ok', N2, 0],
        ['Pod shop/checkout-7d9f8b6c5-zz9qp', 'CrashLoopBackOff', 'critical', N1, 7],
        ['Pod shop/web-5b7c9d8f6-q9t2n', 'ImagePullBackOff', 'critical', N1, 0],
        ['Pod shop/ml-train-0', 'Pending', 'warning', null, 0],
        // A failed Job pod is retried by its Job, which carries the critical verdict.
        ['Pod shop/report-*-x7k2d', 'Error', 'warning', N1, 0],
        ['Pod kube-system/coredns-787d4945fb-4xk9s', 'Running', 'ok', N1, 0],
        ['Pod kube-system/coredns-787d4945fb-8jq2m', 'Running', 'ok', N2, 0],
        ['Pod kube-system/kube-proxy-p4w2c', 'Running', 'ok', N1, 0],
        ['Pod kube-system/kube-proxy-tz8kq', 'Running', 'ok', N2, 0],
      ].sort(),
    );
    const crash = pods.find((p) => p.name === CRASH_POD)!;
    expect(crash).toMatchObject({ ownerKind: 'ReplicaSet', ownerName: 'checkout-7d9f8b6c5', workloadKind: 'Deployment', workloadName: 'checkout', source: 'snapshot' });
    expect(nodes.map((n) => [n.name, n.status, n.health])).toEqual(
      expect.arrayContaining([
        [N1, 'Ready', 'ok'],
        [N2, 'Ready,SchedulingDisabled', 'warning'],
      ]),
    );
    expect(nodes.find((n) => n.name === N1)!.usage).toMatchObject({ cpu: expect.any(Number), memory: expect.any(Number) });
    const counts = (o: K8sObject) => {
      const r = o.summary.replicas;
      const j = o.summary.job;
      return r ? `${r.available}/${r.desired} available` : j ? `${j.failed} failed of ${j.completions}` : null;
    };
    expect(workloads.map((o) => [`${o.kind} ${o.namespace}/${stable(o.name)}`, o.status, o.health, counts(o)]).sort()).toEqual(
      [
        ['Deployment shop/checkout', 'Degraded', 'warning', '2/3 available'],
        ['Deployment shop/web', 'Unavailable', 'critical', '0/1 available'],
        ['Deployment kube-system/coredns', 'Available', 'ok', '2/2 available'],
        ['StatefulSet shop/ml-train', 'Unavailable', 'critical', '0/1 available'],
        ['DaemonSet kube-system/kube-proxy', 'Available', 'ok', '2/2 available'],
        ['Job shop/report-*', 'Failed', 'critical', '1 failed of 1'],
      ].sort(),
    );
  });

  it('explains the crash-looping pod', async () => {
    const d = await detail(CLUSTER, 'pod', 'shop', CRASH_POD);
    dump('crash-pod', d);
    expect(d.ownerChain.map((o) => `${o.kind}/${o.name}`)).toEqual(['Deployment/checkout', 'ReplicaSet/checkout-7d9f8b6c5']);
    expect(d.services.map((s) => `${s.kind}/${s.name}`)).toEqual(['Service/checkout']);
    expect(d.apmServices).toEqual(['checkout']);
    expect(d.hosts).toEqual([N1]);
    expect(d.scheme).toBe('otel');
    // The BackOff event changed in place (count 41 → 42): one entry, the newest count.
    expect(d.events.map((e) => [e.type, e.reason, e.count])).toEqual(
      expect.arrayContaining([
        ['Warning', 'BackOff', 42],
        ['Normal', 'Killing', expect.any(Number)],
      ]),
    );
    expect(d.events.filter((e) => e.reason === 'BackOff')).toHaveLength(1);
    const crashloop = d.problems.find((p) => p.type === 'crashloop')!;
    expect(crashloop).toMatchObject({ severity: 'critical', container: 'checkout' });
    expect(crashloop.detail).toContain('OOMKilled');
    const events = await searchLogs(linkQuery(d.links.events));
    expect(new Set(events.map((e) => e.attributes['k8s.event.reason']))).toEqual(new Set(['BackOff', 'Killing']));
  });

  it('finds the problems', async () => {
    const found = await problems(CLUSTER);
    dump('problems', found);
    expect(found.map(problemKey).sort()).toEqual(
      [
        `crashloop critical Pod shop/${CRASH_POD}:checkout`,
        'image_pull critical Pod shop/web-5b7c9d8f6-q9t2n:web',
        'pending high Pod shop/ml-train-0',
        // Its Available condition has been False since before the recording.
        'unavailable critical Deployment shop/web',
        'job_failed high Job shop/report-*',
        `node_pressure high Node ${N2}`,
        `node_cordoned warning Node ${N2}`,
        'hpa_maxed warning HorizontalPodAutoscaler shop/checkout',
        'pvc_pending warning PersistentVolumeClaim shop/data-ml-train-0',
        // The kubelet reports 495 MiB of its 512 MiB limit.
        'memory_near_limit warning Pod shop/checkout-7d9f8b6c5-k2x8p',
        'no_limits info CronJob shop/report',
        'no_limits info DaemonSet kube-system/kube-proxy',
      ].sort(),
    );
    const pending = found.find((p) => p.type === 'pending')!;
    expect(pending.detail).toContain('nvidia.com/gpu');
    const memory = found.find((p) => p.type === 'memory_near_limit')!;
    expect(memory.title).toBe('Using 96% of its memory limit');
  });

  it('flags missing replicas once they stay missing past the grace period', async () => {
    // checkout (2/3, Available condition still True) and ml-train (0/1, no conditions) carry no
    // unhealthy time of their own, so the grace period counts from when Opsvorn first saw them.
    const keys = async () => (await problems(CLUSTER)).map(problemKey).filter((k) => k.startsWith('unavailable '));
    expect(await keys()).toEqual(['unavailable critical Deployment shop/web']);
    try {
      vi.setSystemTime(START + 6 * MIN);
      expect((await keys()).sort()).toEqual(['unavailable critical Deployment shop/web', 'unavailable critical StatefulSet shop/ml-train', 'unavailable high Deployment shop/checkout']);
    } finally {
      vi.setSystemTime(NOW);
    }
  });

  it('stores each event change once, as a log', async () => {
    const events = (await searchLogs('source:kubernetes')).filter((l) => l.tags['k8s.cluster.name'] === CLUSTER);
    dump('event-logs', events);
    expect(events.map((e) => e.attributes['k8s.event.reason']).sort()).toEqual(
      ['BackOff', 'BackOff', 'BackoffLimitExceeded', 'Failed', 'FailedScheduling', 'Killing', 'NodeNotSchedulable', 'ScalingReplicaSet'].sort(),
    );
    const backoff = events.find((e) => e.attributes['k8s.event.reason'] === 'BackOff')!;
    expect(backoff).toMatchObject({ status: 'warn', service: 'checkout', env: 'prod', host: N1, source: 'kubernetes' });
    expect(backoff.attributes).toMatchObject({ 'k8s.object.kind': 'Pod', 'k8s.object.name': CRASH_POD, 'k8s.workload.kind': 'Deployment', 'k8s.workload.name': 'checkout' });
    const cordon = events.find((e) => e.attributes['k8s.event.reason'] === 'NodeNotSchedulable')!;
    expect(cordon.host).toBe(N2);
  });

  it('parses container logs the chart collects', async () => {
    const logs = (await searchLogs('')).filter((l) => l.tags['k8s.cluster.name'] === CLUSTER && l.source !== 'kubernetes');
    dump('container-logs', logs);
    const line = (start: string) => {
      const found = logs.find((l) => l.message.startsWith(start));
      expect(found, start).toBeDefined();
      return found!;
    };
    expect(line('payment provider slow')).toMatchObject({ status: 'warn', service: 'checkout', env: 'prod', host: N1 });
    expect(line('payment provider slow').attributes).toMatchObject({ provider: 'stripe', latency_ms: 2380 });
    expect(line('payment provider slow').tags).toMatchObject({ 'k8s.pod.name': 'checkout-7d9f8b6c5-k2x8p', 'k8s.deployment.name': 'checkout', version: '1.8.2' });
    // The runtime split this line into partial CRI chunks; the chart joins them.
    expect(line('cart snapshot').attributes.items).toEqual(expect.any(Array));
    expect(line('[ERROR] plugin/errors').status).toBe('error');
    expect(line('I1213').status).toBe('info');
    expect(line('E1213').status).toBe('error');
    expect(line('WARN heap usage').status).toBe('warn');
    expect(line('2026-12-13 15:13:12,415 ERROR').status).toBe('error');
    for (const l of logs) {
      expect(Object.keys(l.attributes).filter((k) => k === 'logtag' || k === 'log.file.path' || k.startsWith('otel.scope')), l.message).toEqual([]);
    }
  });

  it("finds a pod's traces and logs through its links", async () => {
    const spans = await searchSpans('service:checkout');
    dump('spans', spans);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ name: 'POST /api/checkout', service: 'checkout', env: 'prod', version: '1.8.2', host: N1, httpStatus: 201 });
    const d = await detail(CLUSTER, 'pod', 'shop', 'checkout-7d9f8b6c5-k2x8p');
    expect((await searchSpans(linkQuery(d.links.traces))).map((s) => s.name)).toEqual(['POST /api/checkout']);
    expect((await searchLogs(linkQuery(d.links.logs))).map((l) => l.message)).toEqual(expect.arrayContaining(['order placed', 'payment provider slow', 'cart snapshot']));
    expect(d.links.apmService).toBe('/apm/services/checkout?env=prod');
  });

  it('reports nodes as hosts', async () => {
    const hosts = (await get<HostListResponse>(`/infrastructure/hosts?${qs({ q: N1 })}`)).hosts;
    dump('hosts', hosts);
    expect(hosts).toHaveLength(1);
    expect(hosts[0]!.sources).toContain('kubernetes');
    expect(hosts[0]!.tags).toMatchObject({ kube_cluster_name: CLUSTER, 'instance-type': 'm6i.xlarge', 'availability-zone': 'us-east-1a' });
  });

  it('builds the same objects from OTLP/JSON', async () => {
    const view = async (cluster: string, domain: string) => {
      const out: string[] = [];
      for (const kind of ['nodes', 'namespaces', 'pods', 'deployments', 'replicasets', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs', 'services', 'ingresses', 'persistentvolumeclaims', 'horizontalpodautoscalers']) {
        for (const o of await list(cluster, kind)) {
          const name = o.name.replace(`.${domain}`, '');
          out.push(JSON.stringify([o.kind, o.namespace, name, o.status, o.health, o.restarts, o.ownerKind, o.workloadName, o.node?.replace(`.${domain}`, '') ?? null]));
        }
      }
      const found = (await problems(cluster)).filter((p) => p.type !== 'memory_near_limit').map((p) => problemKey(p).replace(`.${domain}`, ''));
      return { objects: out.sort(), problems: found.sort() };
    };
    const a = await view(CLUSTER, 'ec2.internal');
    const b = await view(JSON_CLUSTER, 'json.internal');
    expect(b.objects.length).toBe(32);
    expect(b).toEqual(a);
  });

  it('builds a cluster known only from metrics', async () => {
    const c = await clusterSummary(METRICS_CLUSTER);
    const pods = await list(METRICS_CLUSTER, 'pods');
    const found = await problems(METRICS_CLUSTER);
    dump('metrics-only', { cluster: c, pods, problems: found });
    expect(c.sources).toEqual(['metrics']);
    expect(c.schemes).toEqual(['otel']);
    expect(c.nodes.total).toBe(2);
    expect(pods.find((p) => p.name === CRASH_POD)).toMatchObject({ status: 'CrashLoopBackOff', health: 'critical', source: 'metrics' });
    expect(found.map(problemKey)).toEqual(expect.arrayContaining([`crashloop critical Pod shop/${CRASH_POD}:checkout`]));
  });
});
