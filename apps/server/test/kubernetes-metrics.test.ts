import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingestK8sLogs } from '../src/telemetry/kubernetes/ingest';
import { buildInventory, runK8sInventory, type ClusterInventory, type MetricRow, type TerminationMark } from '../src/telemetry/kubernetes/metrics-inventory';
import { clusterSummaries, listObjects } from '../src/telemetry/kubernetes/query';
import { query } from '../src/telemetry/metrics/db';
import { ingestMetrics, type MetricSampleInput } from '../src/telemetry/metrics/store';
import { bootIntake } from './intake-helpers';
import { k8sLogsModel, MIN, rawNode } from './kubernetes-helpers';

const MiB = 1024 * 1024;
const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const AT = NOW - 30_000;
const NODE_A = 'gke-prod-pool-1-a1b2';
const NODE_B = 'gke-prod-pool-1-c3d4';
const NODE_C = 'gke-prod-pool-1-e5f6';

type Tags = Record<string, string>;

interface OtelOpts {
  cluster?: string;
  hpaDesired?: number;
  /** Adds NODE_C. */
  newNode?: boolean;
  /** Leaves out a node's series. */
  without?: string;
}

/** What the k8s_cluster and kubeletstats receivers (plus k8sattributes) report for a small GKE cluster. */
function otelRows(ts: number, o: OtelOpts = {}): MetricRow[] {
  const rows: MetricRow[] = [];
  const base = { 'k8s.cluster.name': o.cluster ?? 'otel-prod', 'cloud.provider': 'gcp', 'cloud.platform': 'gcp_kubernetes_engine' };
  const add = (name: string, value: number, tags: Tags, host: string | null = null) => rows.push({ name, value, ts, host, tags: { ...base, ...tags } });
  const nodes = [
    { name: NODE_A, ready: 1, pressure: 0 },
    { name: NODE_B, ready: 0, pressure: 1 },
    ...(o.newNode ? [{ name: NODE_C, ready: 1, pressure: 0 }] : []),
  ].filter((n) => n.name !== o.without);
  for (const n of nodes) {
    const t = { 'k8s.node.name': n.name, 'k8s.node.uid': `uid-${n.name}`, 'k8s.kubelet.version': 'v1.30.5-gke.1014001' };
    add('k8s.node.condition_ready', n.ready, t);
    add('k8s.node.condition_memory_pressure', n.pressure, t);
    add('k8s.node.allocatable_cpu', 3.92, t);
    add('k8s.node.allocatable_memory', 13 * 1024 * MiB, t);
    add('k8s.node.allocatable_pods', 110, t);
    add('k8s.node.cpu.usage', 1.5, t, n.name);
    add('k8s.node.memory.working_set', 6 * 1024 * MiB, t, n.name);
  }
  const shop = { 'k8s.namespace.name': 'shop' };
  const pod = (name: string, extra: Tags) => ({ ...shop, 'k8s.pod.name': name, 'k8s.pod.uid': `uid-${name}`, ...extra });
  const image = { 'container.image.name': 'registry.example.com/checkout', 'container.image.tag': '2.4.1' };
  const owned = { 'k8s.node.name': NODE_A, 'k8s.replicaset.name': 'checkout-7d9f8b6c5' };

  const crash = pod('checkout-7d9f8b6c5-x1y2z', owned);
  const crashApp = { ...crash, 'k8s.container.name': 'app', ...image };
  add('k8s.pod.phase', 2, crash);
  add('k8s.container.restarts', 7, crashApp);
  add('k8s.container.ready', 0, crashApp);
  add('k8s.container.status.reason', 1, { ...crashApp, 'k8s.container.status.reason': 'CrashLoopBackOff' });
  add('k8s.container.memory_limit', 256 * MiB, crashApp);
  add('k8s.container.cpu_limit', 0.5, crashApp);

  const healthy = pod('checkout-7d9f8b6c5-p9q8r', owned);
  const healthyApp = { ...healthy, 'k8s.container.name': 'app', ...image };
  add('k8s.pod.phase', 2, healthy);
  add('k8s.container.restarts', 0, healthyApp);
  add('k8s.container.ready', 1, healthyApp);
  add('k8s.container.memory_limit', 256 * MiB, healthyApp);
  add('k8s.container.cpu_limit', 0.5, healthyApp);
  add('k8s.pod.cpu.usage', 0.2, healthy, NODE_A);
  add('k8s.pod.memory.working_set', 120 * MiB, healthy, NODE_A);
  add('container.cpu.usage', 0.2, healthyApp, NODE_A);
  add('container.memory.working_set', 120 * MiB, healthyApp, NODE_A);

  add('k8s.pod.phase', 1, pod('worker-6c8d7f9b4-zz111', { 'k8s.node.name': '', 'k8s.replicaset.name': 'worker-6c8d7f9b4' }));

  const checkout = { ...shop, 'k8s.deployment.name': 'checkout' };
  add('k8s.deployment.desired', 3, checkout);
  add('k8s.deployment.available', 1, checkout);
  const rs = { ...shop, 'k8s.replicaset.name': 'checkout-7d9f8b6c5' };
  add('k8s.replicaset.desired', 3, rs);
  add('k8s.replicaset.available', 1, rs);
  const worker = { ...shop, 'k8s.deployment.name': 'worker' };
  add('k8s.deployment.desired', 1, worker);
  add('k8s.deployment.available', 0, worker);
  const hpa = { ...shop, 'k8s.hpa.name': 'checkout' };
  add('k8s.hpa.min_replicas', 2, hpa);
  add('k8s.hpa.max_replicas', 10, hpa);
  add('k8s.hpa.current_replicas', 3, hpa);
  add('k8s.hpa.desired_replicas', o.hpaDesired ?? 3, hpa);
  const job = { ...shop, 'k8s.job.name': 'report-29400000' };
  add('k8s.job.active_pods', 0, job);
  add('k8s.job.failed_pods', 1, job);
  add('k8s.job.successful_pods', 0, job);
  add('k8s.job.desired_successful_pods', 1, job);
  add('k8s.cronjob.active_jobs', 0, { ...shop, 'k8s.cronjob.name': 'report' });
  add('k8s.namespace.phase', 1, { 'k8s.namespace.name': 'shop' });
  add('k8s.namespace.phase', 1, { 'k8s.namespace.name': 'kube-system' });
  return rows;
}

const DD_NODE_1 = 'ip-10-0-1-1.ec2.internal';
const DD_NODE_2 = 'ip-10-0-1-2.ec2.internal';
/** The Agent on DD_NODE_1 reports under its EC2 instance id, without DD_CLUSTER_NAME. */
const DD_HOST = 'i-0abc123def4567890';

/** What the Datadog Agent (kubelet check) and the Cluster Agent (kube-state-metrics core) report for a small EKS cluster. */
function ddRows(ts: number, o: { restarts?: number } = {}): MetricRow[] {
  const rows: MetricRow[] = [];
  const add = (name: string, value: number, tags: Tags, host: string | null = null) => rows.push({ name, value, ts, host, tags });
  const cluster = { kube_cluster_name: 'dd-prod' };
  for (const node of [DD_NODE_1, DD_NODE_2]) {
    const t = { ...cluster, node, kubelet_version: 'v1.29.8-eks-a737599', container_runtime_version: 'containerd://1.7.22' };
    add('kubernetes_state.node.by_condition', 1, { ...t, condition: 'Ready', status: 'true' });
    add('kubernetes_state.node.by_condition', 0, { ...t, condition: 'Ready', status: 'false' });
    add('kubernetes_state.node.status', 1, { ...t, status: node === DD_NODE_1 ? 'schedulable' : 'unschedulable' });
    add('kubernetes_state.node.cpu_allocatable', 3.92, t);
    add('kubernetes_state.node.memory_allocatable', 15 * 1024 * MiB, t);
  }
  add('kubernetes.cpu.capacity', 4, {}, DD_HOST);

  const ns = { ...cluster, kube_namespace: 'payments' };
  const owner = { kube_ownerref_kind: 'replicaset', kube_ownerref_name: 'api-6b7c8d9f5', kube_replica_set: 'api-6b7c8d9f5', node: DD_NODE_1 };
  const failing = { ...ns, ...owner, pod_name: 'api-6b7c8d9f5-k2m4n' };
  const failingApi = { ...failing, kube_container_name: 'api', image_name: 'registry.example.com/api', image_tag: '3.0.0-rc1' };
  add('kubernetes_state.pod.status_phase', 1, { ...failing, pod_phase: 'pending' });
  add('kubernetes_state.pod.ready', 1, { ...failing, condition: 'false' });
  add('kubernetes_state.container.status_report.count.waiting', 1, { ...failingApi, reason: 'imagepullbackoff' });
  add('kubernetes_state.container.ready', 0, failingApi);
  add('kubernetes_state.container.restarts', 0, failingApi);
  add('kubernetes_state.container.memory_limit', 512 * MiB, failingApi);

  const oom = { ...ns, ...owner, pod_name: 'api-6b7c8d9f5-h7j8k' };
  const oomApi = { ...oom, kube_container_name: 'api', image_name: 'registry.example.com/api', image_tag: '2.9.0' };
  add('kubernetes_state.pod.status_phase', 1, { ...oom, pod_phase: 'running' });
  add('kubernetes_state.pod.ready', 1, { ...oom, condition: 'true' });
  add('kubernetes_state.container.running', 1, oomApi);
  add('kubernetes_state.container.ready', 1, oomApi);
  add('kubernetes_state.container.restarts', o.restarts ?? 2, oomApi);
  add('kubernetes_state.container.memory_limit', 512 * MiB, oomApi);
  const kubelet = { kube_namespace: 'payments', pod_name: 'api-6b7c8d9f5-h7j8k', kube_container_name: 'api' };
  add('kubernetes.containers.last_state.terminated', 1, { ...kubelet, reason: 'oomkilled' }, DD_HOST);
  add('kubernetes.cpu.usage.total', 3e8, kubelet, DD_HOST);
  add('kubernetes.memory.working_set', 400 * MiB, kubelet, DD_HOST);

  const dep = { ...ns, kube_deployment: 'api' };
  add('kubernetes_state.deployment.replicas_desired', 2, dep);
  add('kubernetes_state.deployment.replicas', 2, dep);
  add('kubernetes_state.deployment.replicas_updated', 2, dep);
  add('kubernetes_state.deployment.replicas_available', 1, dep);
  const rs = { ...ns, kube_replica_set: 'api-6b7c8d9f5', kube_deployment: 'api' };
  add('kubernetes_state.replicaset.replicas_desired', 2, rs);
  add('kubernetes_state.replicaset.replicas_ready', 1, rs);
  return rows;
}

const find = (c: ClusterInventory | undefined, kind: string, name: string) => c?.objects.find((o) => o.input.kind === kind && o.input.name === name)?.input;
const usageOf = (c: ClusterInventory | undefined, kind: string, name: string) => c?.usage.find((u) => u.kind === kind && u.name === name);

describe('inventory from OpenTelemetry metrics', () => {
  const inv = buildInventory(otelRows(AT), { now: NOW });
  const c = inv.clusters[0];

  it('names the cluster, its provider and version', () => {
    expect(inv.clusters.map((x) => x.name)).toEqual(['otel-prod']);
    expect(c).toMatchObject({ schemes: ['otel'], provider: 'gcp', distribution: 'gke', version: 'v1.30.5-gke.1014001', freshest: AT });
    // Cluster-level metrics exist, so every kind can be detected as gone.
    expect(c!.goneKinds).toEqual(expect.arrayContaining(['Pod', 'Node', 'Deployment', 'ReplicaSet', 'Job', 'CronJob', 'HorizontalPodAutoscaler', 'Namespace']));
  });

  it('derives pod states, owners and workloads', () => {
    expect(find(c, 'Pod', 'checkout-7d9f8b6c5-x1y2z')).toMatchObject({
      namespace: 'shop',
      status: 'CrashLoopBackOff',
      health: 'critical',
      restarts: 7,
      node: NODE_A,
      uid: 'uid-checkout-7d9f8b6c5-x1y2z',
      ownerKind: 'ReplicaSet',
      ownerName: 'checkout-7d9f8b6c5',
      workloadKind: 'Deployment',
      workloadName: 'checkout',
      summary: { phase: 'Running', waitingReason: 'CrashLoopBackOff', missingLimits: 0, images: ['registry.example.com/checkout:2.4.1'] },
    });
    expect(find(c, 'Pod', 'checkout-7d9f8b6c5-p9q8r')).toMatchObject({ status: 'Running', health: 'ok', restarts: 0 });
    // An empty k8s.node.name: not scheduled.
    expect(find(c, 'Pod', 'worker-6c8d7f9b4-zz111')).toMatchObject({ status: 'Pending', health: 'warning', node: null, workloadKind: 'Deployment', workloadName: 'worker' });
  });

  it('derives nodes and workloads', () => {
    expect(find(c, 'Node', NODE_A)).toMatchObject({ status: 'Ready', health: 'ok', uid: `uid-${NODE_A}`, summary: { kubeletVersion: 'v1.30.5-gke.1014001', allocatable: { cpu: 3.92, pods: 110 } } });
    expect(find(c, 'Node', NODE_B)).toMatchObject({ status: 'NotReady', health: 'critical' });
    expect(find(c, 'Deployment', 'checkout')).toMatchObject({
      status: 'Degraded',
      health: 'warning',
      summary: { replicas: { desired: 3, available: 1 }, images: ['registry.example.com/checkout:2.4.1'] },
    });
    expect(find(c, 'Deployment', 'worker')).toMatchObject({ status: 'Unavailable', health: 'critical' });
    expect(find(c, 'ReplicaSet', 'checkout-7d9f8b6c5')).toMatchObject({ ownerKind: 'Deployment', ownerName: 'checkout' });
    expect(find(c, 'HorizontalPodAutoscaler', 'checkout')?.summary.hpa).toMatchObject({ target: { kind: 'Deployment', name: 'checkout' }, min: 2, max: 10, current: 3, desired: 3 });
    expect(find(c, 'Job', 'report-29400000')).toMatchObject({ status: 'Failed', health: 'critical', ownerKind: 'CronJob', ownerName: 'report' });
    expect(find(c, 'CronJob', 'report')).toBeTruthy();
    expect(find(c, 'Namespace', 'shop')).toMatchObject({ status: 'Active', health: 'ok' });
  });

  it('reports usage of pods and nodes', () => {
    const pod = usageOf(c, 'Pod', 'checkout-7d9f8b6c5-p9q8r');
    expect(pod).toMatchObject({ cpu: 0.2, memory: 120 * MiB, scheme: 'otel', at: AT, containers: { app: { cpu: 0.2, memory: 120 * MiB } } });
    expect(pod!.memLimitPct).toBeCloseTo(46.875, 3);
    expect(usageOf(c, 'Node', NODE_A)).toMatchObject({ cpu: 1.5, memory: 6 * 1024 * MiB });
    expect(usageOf(c, 'Pod', 'checkout-7d9f8b6c5-x1y2z')).toBeUndefined();
  });

  it('leaves out objects whose series fell behind the cluster', () => {
    const old = otelRows(AT - 3 * MIN).filter((r) => r.tags['k8s.pod.name'] === 'checkout-7d9f8b6c5-p9q8r');
    const rows = [...otelRows(AT).filter((r) => r.tags['k8s.pod.name'] !== 'checkout-7d9f8b6c5-p9q8r'), ...old];
    const again = buildInventory(rows, { now: NOW }).clusters[0];
    expect(find(again, 'Pod', 'checkout-7d9f8b6c5-p9q8r')).toBeUndefined();
    expect(find(again, 'Pod', 'checkout-7d9f8b6c5-x1y2z')).toBeTruthy();
  });

  it('only detects pods, nodes and namespaces as gone with kubelet metrics alone', () => {
    const t = { 'k8s.cluster.name': 'edge', 'k8s.namespace.name': 'iot', 'k8s.pod.name': 'agent-x7k2p', 'k8s.container.name': 'agent' };
    const rows: MetricRow[] = [
      { name: 'container.cpu.usage', host: 'edge-node-1', tags: t, ts: AT, value: 0.05 },
      { name: 'k8s.node.cpu.usage', host: 'edge-node-1', tags: { 'k8s.cluster.name': 'edge', 'k8s.node.name': 'edge-node-1' }, ts: AT, value: 0.4 },
    ];
    const edge = buildInventory(rows, { now: NOW }).clusters[0];
    expect(edge?.goneKinds).toEqual(['Pod', 'Node', 'Namespace']);
    expect(find(edge, 'Pod', 'agent-x7k2p')).toMatchObject({ status: 'Running', node: 'edge-node-1' });
    // Without a Ready condition metric, a node that reports is taken as ready.
    expect(find(edge, 'Node', 'edge-node-1')).toMatchObject({ status: 'Ready', health: 'ok' });
    expect(find(edge, 'Namespace', 'iot')).toBeTruthy();
  });
});

describe('inventory from Datadog metrics', () => {
  const inv = buildInventory(ddRows(AT), { now: NOW });
  const c = inv.clusters[0];

  it('puts kubelet metrics without a cluster name into the cluster of their node', () => {
    expect(inv.clusters.map((x) => x.name)).toEqual(['dd-prod']);
    expect(c).toMatchObject({ schemes: ['datadog'], provider: 'aws', distribution: 'eks', version: 'v1.29.8-eks-a737599' });
  });

  it('derives pods from kube-state-metrics and the kubelet check', () => {
    expect(find(c, 'Pod', 'api-6b7c8d9f5-k2m4n')).toMatchObject({
      status: 'ImagePullBackOff',
      health: 'critical',
      node: DD_NODE_1,
      workloadKind: 'Deployment',
      workloadName: 'api',
      summary: { phase: 'Pending', waitingReason: 'ImagePullBackOff' },
    });
    const oom = find(c, 'Pod', 'api-6b7c8d9f5-h7j8k');
    expect(oom).toMatchObject({ status: 'Running', health: 'ok', restarts: 2, node: DD_NODE_1, summary: { lastTermination: { reason: 'OOMKilled', exitCode: 137, container: 'api' } } });
    expect(oom!.summary.lastTermination!.finishedAt ?? null).toBeNull();
  });

  it('maps the agent host to its node and flags cordoned nodes', () => {
    expect(find(c, 'Node', DD_NODE_1)).toMatchObject({
      status: 'Ready',
      health: 'ok',
      summary: { capacity: { cpu: 4 }, allocatable: { cpu: 3.92 }, containerRuntime: 'containerd://1.7.22' },
    });
    expect(find(c, 'Node', DD_NODE_2)).toMatchObject({ status: 'Ready,SchedulingDisabled', health: 'warning' });
    expect(find(c, 'Node', DD_HOST)).toBeUndefined();
    expect(find(c, 'Deployment', 'api')).toMatchObject({ status: 'Degraded', health: 'warning' });
    expect(find(c, 'ReplicaSet', 'api-6b7c8d9f5')).toMatchObject({ ownerKind: 'Deployment', ownerName: 'api' });
  });

  it('scales nanocores and sums pod usage up to nodes without node metrics', () => {
    const pod = usageOf(c, 'Pod', 'api-6b7c8d9f5-h7j8k');
    expect(pod?.cpu).toBeCloseTo(0.3, 6);
    expect(pod).toMatchObject({ memory: 400 * MiB, scheme: 'datadog' });
    expect(pod!.memLimitPct).toBeCloseTo(78.125, 3);
    const node = usageOf(c, 'Node', DD_NODE_1);
    expect(node?.cpu).toBeCloseTo(0.3, 6);
    expect(node?.memory).toBe(400 * MiB);
  });

  it('dates a container termination once the restart count moves', () => {
    const tracker = new Map<string, TerminationMark>();
    const at = (rows: MetricRow[], now: number) => find(buildInventory(rows, { now, terminations: tracker }).clusters[0], 'Pod', 'api-6b7c8d9f5-h7j8k')!.summary.lastTermination;
    expect(at(ddRows(AT), NOW)?.finishedAt ?? null).toBeNull();
    const t2 = AT + MIN;
    expect(at(ddRows(t2, { restarts: 3 }), NOW + MIN)).toMatchObject({ reason: 'OOMKilled', finishedAt: new Date(t2).toISOString() });
    expect(at(ddRows(t2 + MIN, { restarts: 3 }), NOW + 2 * MIN)?.finishedAt).toBe(new Date(t2).toISOString());
  });
});

describe('inventory loop', () => {
  let h: Awaited<ReturnType<typeof bootIntake>>;
  const ctx = () => h.opsvorn.ctx;
  const T0 = Math.floor(Date.now() / MIN) * MIN;

  beforeAll(async () => {
    h = await bootIntake();
  });
  afterAll(async () => {
    await h?.close();
  });

  const samples = (rows: MetricRow[]): MetricSampleInput[] => rows.map((r) => ({ name: r.name, kind: 'gauge', timestamp: r.ts, value: r.value, tags: r.tags, host: r.host }));
  const step = async (ts: number, rows: MetricRow[]) => {
    const res = await ingestMetrics(ctx(), samples(rows), { now: ts + 5_000 });
    expect(res.rejected).toBe(0);
    return runK8sInventory(ctx(), ts + 30_000);
  };
  const changes = async (cluster: string) =>
    (await query<{ title: string; kind: string }>(ctx(), sql`select title, kind from change_events where source = 'kubernetes' and title like ${`%${cluster}%`} order by ts, title`)).map(
      (r) => `${r.kind}: ${r.title}`,
    );

  it('builds objects, usage, hosts and change events of a metrics-only cluster', async () => {
    const cluster = 'otel-e2e';
    const first = await step(T0, otelRows(T0, { cluster }));
    expect(first).toMatchObject({ clusters: 1, gone: 0, changes: 0, truncated: false });
    expect(first.objects).toBe(first.written);
    expect(first.usage).toBeGreaterThanOrEqual(3);
    const now = T0 + 30_000;

    const pods = await listObjects(ctx(), { cluster, kinds: ['Pod'], limit: 100 }, now);
    expect(pods.items.map((p) => p.name).sort()).toEqual(['checkout-7d9f8b6c5-p9q8r', 'checkout-7d9f8b6c5-x1y2z', 'worker-6c8d7f9b4-zz111']);
    const crash = pods.items.find((p) => p.name === 'checkout-7d9f8b6c5-x1y2z');
    expect(crash).toMatchObject({ status: 'CrashLoopBackOff', source: 'metrics', workloadKind: 'Deployment', workloadName: 'checkout' });
    const healthy = pods.items.find((p) => p.name === 'checkout-7d9f8b6c5-p9q8r');
    expect(healthy?.usage).toMatchObject({ cpu: 0.2, memory: 120 * MiB });
    // Stored percentages are rounded to one decimal.
    expect(healthy?.usage?.memoryPctOfLimit).toBe(46.9);
    const deployments = await listObjects(ctx(), { cluster, kinds: ['Deployment'], limit: 10 }, now);
    expect(deployments.items.find((d) => d.name === 'checkout')?.usage).toMatchObject({ cpu: 0.2 });

    const [summary] = (await clusterSummaries(ctx(), now)).filter((s) => s.name === cluster);
    expect(summary).toMatchObject({ sources: ['metrics'], schemes: ['otel'], provider: 'gcp', distribution: 'gke', nodes: { ready: 1, total: 2 } });
    expect(summary!.problems.total).toBeGreaterThan(0);

    const hosts = await query<{ name: string; sources: string[] | string; tags: Record<string, string> | string }>(ctx(), sql`select name, sources, tags from hosts where name = ${NODE_A}`);
    expect(String(hosts[0]?.sources)).toContain('kubernetes');
    const tags = typeof hosts[0]?.tags === 'string' ? JSON.parse(hosts[0].tags) : hosts[0]?.tags;
    expect(tags).toMatchObject({ kube_cluster_name: cluster });

    // Four minutes later the autoscaler wants 5 replicas.
    const second = await step(T0 + 4 * MIN, otelRows(T0 + 4 * MIN, { cluster, hpaDesired: 5 }));
    expect(second.changes).toBe(1);
    await step(T0 + 8 * MIN, otelRows(T0 + 8 * MIN, { cluster, hpaDesired: 5 }));
    // Past the join grace period, a node appears and another one stops reporting.
    const fourth = await step(T0 + 12 * MIN, otelRows(T0 + 12 * MIN, { cluster, hpaDesired: 5, newNode: true, without: NODE_B }));
    expect(fourth).toMatchObject({ gone: 1, changes: 2 });
    expect(await changes(cluster)).toEqual([
      `infrastructure: checkout scaled up from 3 to 5 replicas in shop (${cluster})`,
      `infrastructure: Node ${NODE_B} left ${cluster}`,
      `infrastructure: Node ${NODE_C} joined ${cluster}`,
    ]);
    const nodes = await listObjects(ctx(), { cluster, kinds: ['Node'], deleted: 'include', limit: 10 }, T0 + 12 * MIN + 30_000);
    expect(nodes.items.map((n) => [n.name, n.deletedAt !== null]).sort()).toEqual([
      [NODE_A, false],
      [NODE_B, true],
      [NODE_C, false],
    ]);
  });

  it('leaves kinds a fresh snapshot pulled to the snapshot, but still adds usage', async () => {
    const cluster = 'snap-metrics';
    const t = T0 + 20 * MIN;
    const node = rawNode({ name: NODE_A });
    await ingestK8sLogs(ctx(), k8sLogsModel(cluster, [{ body: node, resource: 'nodes', at: t }], t), { bytes: 0, now: t });
    const res = await step(t, otelRows(t, { cluster }));
    expect(res.clusters).toBe(1);
    const nodes = await listObjects(ctx(), { cluster, kinds: ['Node'], limit: 10 }, t + 30_000);
    // The snapshot says Ready; the metrics of NODE_B never create an object either.
    expect(nodes.items.map((n) => [n.name, n.source, n.status])).toEqual([[NODE_A, 'snapshot', 'Ready']]);
    expect(nodes.items[0]!.usage).toMatchObject({ cpu: 1.5, memory: 6 * 1024 * MiB });
    const pods = await listObjects(ctx(), { cluster, kinds: ['Pod'], limit: 10 }, t + 30_000);
    expect(pods.items.map((p) => p.source)).toEqual(['metrics', 'metrics', 'metrics']);
  });
});
