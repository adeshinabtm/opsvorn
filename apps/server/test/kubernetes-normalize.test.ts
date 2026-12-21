import { describe, expect, it } from 'vitest';
import { K8S_METRICS, K8S_TAG_KEYS, k8sMetricScheme, k8sObjectUrl, parseK8sKind, splitK8sStatuses } from '../src/shared/kubernetes';
import { cleanClusterName, decodeK8sRecords, detectCluster } from '../src/telemetry/kubernetes/ingest';
import { normalizeEvent, normalizeObject, parseQuantity, resolveWorkload, type K8sObjectInput } from '../src/telemetry/kubernetes/normalize';
import { HOUR, iso, k8sLogsModel, MIN, rawDeployment, rawEvent, rawEventV1, rawHpa, rawJob, rawNode, rawPod, rawPvc, rawService, watch } from './kubernetes-helpers';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const norm = (raw: unknown): K8sObjectInput => {
  const out = normalizeObject(raw);
  if (!out) throw new Error('not normalized');
  return out;
};

describe('pods', () => {
  it('reads a crash-looping container that was OOMKilled', () => {
    const readyFalse = NOW - 20 * MIN;
    const pod = norm(
      rawPod({
        name: 'worker-7d9f8b6c5-x2x9z',
        namespace: 'shop',
        labels: { app: 'worker', 'pod-template-hash': '7d9f8b6c5', 'tags.datadoghq.com/env': 'prod' },
        owner: { kind: 'ReplicaSet', name: 'worker-7d9f8b6c5' },
        node: 'ip-10-0-1-11',
        containers: [
          {
            name: 'worker',
            image: 'registry.example.com/shop/worker:2.4.1',
            limits: { memory: '512Mi' },
            restarts: 14,
            state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s restarting failed container=worker' } },
            last: { reason: 'OOMKilled', exitCode: 137, startedAt: iso(NOW - 3 * MIN), finishedAt: iso(NOW - 2 * MIN) },
          },
        ],
        conditions: [
          { type: 'PodScheduled', status: 'True', lastTransitionTime: iso(NOW - HOUR) },
          { type: 'Ready', status: 'False', reason: 'ContainersNotReady', lastTransitionTime: iso(readyFalse) },
        ],
      }),
    );
    expect(pod).toMatchObject({
      kind: 'Pod',
      namespace: 'shop',
      status: 'CrashLoopBackOff',
      health: 'critical',
      restarts: 14,
      node: 'ip-10-0-1-11',
      ownerKind: 'ReplicaSet',
      ownerName: 'worker-7d9f8b6c5',
      workloadKind: 'Deployment',
      workloadName: 'worker',
      unhealthySince: readyFalse,
    });
    expect(pod.summary).toMatchObject({
      waitingReason: 'CrashLoopBackOff',
      readyContainers: 0,
      totalContainers: 1,
      limits: { memory: 512 * 2 ** 20 },
      missingLimits: 0,
      apmService: 'worker',
      env: 'prod',
      version: '2.4.1',
      lastTermination: { container: 'worker', reason: 'OOMKilled', exitCode: 137, finishedAt: iso(NOW - 2 * MIN) },
    });
    expect(pod.summary.containers?.[0]).toMatchObject({ name: 'worker', state: 'waiting', reason: 'CrashLoopBackOff', ready: false });
  });

  it('reports image pull failures, init containers, readiness and termination like kubectl', () => {
    const pull = norm(rawPod({ name: 'api-1', containers: [{ name: 'api', state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image' } } }] }));
    expect([pull.status, pull.health, pull.summary.waitingReason]).toEqual(['ImagePullBackOff', 'critical', 'ImagePullBackOff']);

    const init = norm(
      rawPod({
        name: 'api-2',
        phase: 'Pending',
        initContainers: [{ name: 'migrate', state: { running: { startedAt: iso(NOW) } } }],
        containers: [{ name: 'api', state: { waiting: { reason: 'PodInitializing' } } }],
      }),
    );
    expect([init.status, init.health, init.summary.waitingReason]).toEqual(['Init:0/1', 'warning', null]);

    const initCrash = norm(
      rawPod({
        name: 'api-3',
        phase: 'Pending',
        initContainers: [{ name: 'migrate', restarts: 4, state: { waiting: { reason: 'CrashLoopBackOff' } } }],
        containers: [{ name: 'api', state: { waiting: { reason: 'PodInitializing' } } }],
      }),
    );
    expect([initCrash.status, initCrash.health, initCrash.restarts]).toEqual(['Init:CrashLoopBackOff', 'critical', 4]);

    const notReady = norm(rawPod({ name: 'api-4', containers: [{ name: 'api', ready: false }] }));
    expect([notReady.status, notReady.health]).toEqual(['NotReady', 'warning']);

    const terminating = norm(rawPod({ name: 'api-5', deletionTimestamp: NOW }));
    expect([terminating.status, terminating.summary.terminating]).toEqual(['Terminating', true]);

    const sidecar = norm(
      rawPod({
        name: 'api-6',
        initContainers: [{ name: 'proxy', restartPolicy: 'Always', limits: { memory: '64Mi' } }],
        containers: [{ name: 'api' }],
      }),
    );
    expect([sidecar.status, sidecar.health, sidecar.summary.readyContainers, sidecar.summary.totalContainers, sidecar.summary.missingLimits]).toEqual(['Running', 'ok', 2, 2, 1]);
  });

  it('keeps the scheduler message of a pending pod', () => {
    const since = NOW - 9 * MIN;
    const pod = norm(
      rawPod({
        name: 'search-0',
        node: null,
        phase: 'Pending',
        conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: '0/6 nodes are available: 6 Insufficient cpu.', lastTransitionTime: iso(since) }],
      }),
    );
    expect(pod).toMatchObject({ status: 'Pending', health: 'warning', node: null, unhealthySince: since });
    expect(pod.summary.schedulerMessage).toBe('0/6 nodes are available: 6 Insufficient cpu.');
  });

  it('treats completed job pods as finished and resolves their cron job', () => {
    const pod = norm(
      rawPod({
        name: 'report-28934520-abcde',
        phase: 'Succeeded',
        owner: { kind: 'Job', name: 'report-28934520' },
        containers: [{ name: 'report', state: { terminated: { reason: 'Completed', exitCode: 0, finishedAt: iso(NOW) } } }],
      }),
    );
    expect(pod).toMatchObject({ status: 'Completed', health: 'neutral', workloadKind: 'CronJob', workloadName: 'report' });
    expect(pod.summary.lastTermination).toBeNull();
  });
});

describe('nodes', () => {
  it('reads conditions, capacity and placement', () => {
    const node = norm(rawNode({ name: 'ip-10-0-1-11.ec2.internal', instanceType: 'm6i.2xlarge' }));
    expect(node).toMatchObject({ kind: 'Node', namespace: '', node: 'ip-10-0-1-11.ec2.internal', status: 'Ready', health: 'ok', unhealthySince: null });
    expect(node.summary).toMatchObject({
      roles: ['worker'],
      zone: 'us-east-1a',
      region: 'us-east-1',
      instanceType: 'm6i.2xlarge',
      kubeletVersion: 'v1.31.4-eks-aeac579',
      capacity: { cpu: 4, memory: 16 * 2 ** 30, pods: 110 },
      allocatable: { cpu: 3.92 },
      unschedulable: false,
      internalIP: '10.0.0.11',
    });
  });

  it('flags not-ready, cordoned and pressured nodes', () => {
    const since = NOW - 7 * MIN;
    const down = norm(rawNode({ name: 'n1', ready: 'False', readySince: since }));
    expect([down.status, down.health, down.unhealthySince]).toEqual(['NotReady', 'critical', since]);
    const cordoned = norm(rawNode({ name: 'n2', unschedulable: true }));
    expect([cordoned.status, cordoned.health, cordoned.summary.unschedulable]).toEqual(['Ready,SchedulingDisabled', 'warning', true]);
    expect(cordoned.summary.taints).toEqual([{ key: 'node.kubernetes.io/unschedulable', value: null, effect: 'NoSchedule' }]);
    const pressured = norm(rawNode({ name: 'n3', pressure: ['MemoryPressure'] }));
    expect([pressured.status, pressured.health]).toEqual(['Ready', 'warning']);
    const unknown = norm(rawNode({ name: 'n4', ready: 'Unknown' }));
    expect([unknown.status, unknown.health]).toEqual(['Unknown', 'critical']);
  });

  it('detects the provider and distribution of a cluster from its nodes', () => {
    expect(detectCluster([norm(rawNode({ name: 'a' }))])).toEqual({ provider: 'aws', distribution: 'eks', version: 'v1.31.4-eks-aeac579' });
    const gke = norm(rawNode({ name: 'b', providerId: 'gce://proj/europe-west1-b/gke-pool-1', kubeletVersion: 'v1.30.5-gke.1014001' }));
    expect(detectCluster([gke])).toMatchObject({ provider: 'gcp', distribution: 'gke' });
    const k3s = norm(rawNode({ name: 'c', providerId: 'k3s://c', kubeletVersion: 'v1.29.3+k3s1' }));
    expect(detectCluster([k3s]).distribution).toBe('k3s');
  });
});

describe('workloads', () => {
  it('derives the deployment status from replicas and conditions', () => {
    const ok = norm(rawDeployment({ name: 'checkout', namespace: 'shop', replicas: 3, revision: '12' }));
    expect(ok).toMatchObject({ status: 'Available', health: 'ok', workloadKind: 'Deployment', workloadName: 'checkout' });
    expect(ok.summary).toMatchObject({ revision: '12', apmService: 'checkout', version: '1.0.0', replicas: { desired: 3, available: 3, updated: 3 }, missingLimits: 0 });

    const since = NOW - 12 * MIN;
    const down = norm(
      rawDeployment({
        name: 'checkout',
        available: 0,
        conditions: [{ type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', lastTransitionTime: iso(since) }],
      }),
    );
    expect([down.status, down.health, down.unhealthySince]).toEqual(['Unavailable', 'critical', since]);
    expect(norm(rawDeployment({ name: 'd', replicas: 3, available: 1 })).status).toBe('Degraded');
    const rolling = norm(rawDeployment({ name: 'd', replicas: 3, available: 3, updated: 1, current: 4 }));
    expect([rolling.status, rolling.health]).toEqual(['Progressing', 'ok']);
    const stalled = norm(
      rawDeployment({
        name: 'd',
        available: 2,
        conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', lastTransitionTime: iso(since) }],
      }),
    );
    expect([stalled.status, stalled.health]).toEqual(['Stalled', 'critical']);
    expect(norm(rawDeployment({ name: 'd', replicas: 0 })).health).toBe('neutral');
    expect(norm(rawDeployment({ name: 'd', memoryLimit: null })).summary.missingLimits).toBe(1);
  });

  it('hashes the pod template stably', () => {
    const a = norm(rawDeployment({ name: 'checkout', image: 'registry.example.com/checkout:1.0.0' }));
    const scaled = norm(rawDeployment({ name: 'checkout', image: 'registry.example.com/checkout:1.0.0', replicas: 5, available: 2, rv: 99 }));
    const reordered = rawDeployment({ name: 'checkout', image: 'registry.example.com/checkout:1.0.0' });
    const spec = reordered.spec.template.spec.containers[0];
    reordered.spec.template.spec.containers[0] = Object.fromEntries(Object.entries(spec).reverse());
    const bumped = norm(rawDeployment({ name: 'checkout', image: 'registry.example.com/checkout:1.1.0' }));
    expect(a.specHash).toMatch(/^[0-9a-f]{8}$/);
    expect(scaled.specHash).toBe(a.specHash);
    expect(norm(reordered).specHash).toBe(a.specHash);
    expect(bumped.specHash).not.toBe(a.specHash);
    expect(bumped.summary.version).toBe('1.1.0');
  });

  it('reads jobs, volume claims, autoscalers and services', () => {
    const failed = norm(rawJob({ name: 'backfill', failed: true }));
    expect([failed.status, failed.health, failed.summary.reason]).toEqual(['Failed', 'critical', 'BackoffLimitExceeded']);
    expect(failed.summary.job).toMatchObject({ failed: 7, backoffLimit: 6 });
    expect(norm(rawJob({ name: 'nightly-28934520', complete: true }))).toMatchObject({ status: 'Complete', health: 'neutral', workloadKind: 'Job' });
    expect(norm(rawJob({ name: 'nightly-28934520', owner: { kind: 'CronJob', name: 'nightly' } }))).toMatchObject({ workloadKind: 'CronJob', workloadName: 'nightly' });

    const created = NOW - 30 * MIN;
    const pending = norm(rawPvc({ name: 'data-search-0', phase: 'Pending', createdAt: created }));
    expect([pending.status, pending.health, pending.unhealthySince]).toEqual(['Pending', 'warning', created]);
    expect(norm(rawPvc({ name: 'data-db-0' })).summary.pvc).toMatchObject({ phase: 'Bound', capacity: 20 * 2 ** 30, storageClass: 'gp3' });

    const hpa = norm(rawHpa({ name: 'checkout', target: 'checkout', max: 10, current: 10 }));
    expect([hpa.status, hpa.health]).toEqual(['AtMax', 'warning']);
    expect(hpa.summary.hpa).toMatchObject({ target: { kind: 'Deployment', name: 'checkout' }, min: 2, max: 10, current: 10, metrics: ['cpu 91%/70%'] });
    expect(norm(rawHpa({ name: 'checkout', target: 'checkout', max: 10, current: 10, desired: 6 })).status).toBe('Active');

    const svc = norm(rawService({ name: 'checkout', type: 'LoadBalancer' }));
    expect([svc.status, svc.summary.selector, svc.summary.service?.ports]).toEqual(['Pending', { app: 'checkout' }, ['80/TCP']]);
  });

  it('rejects unknown kinds and invalid names', () => {
    expect(normalizeObject({ kind: 'ConfigMap', metadata: { name: 'x' } })).toBeNull();
    expect(normalizeObject({ kind: 'Pod', metadata: {} })).toBeNull();
    expect(normalizeObject({ kind: 'Pod', metadata: { name: 'x'.repeat(254) } })).toBeNull();
    expect(normalizeObject({ metadata: { name: 'web' }, spec: {}, status: {} }, 'deployments')?.kind).toBe('Deployment');
  });
});

describe('helpers', () => {
  it('parses quantities', () => {
    expect(parseQuantity('250m')).toBe(0.25);
    expect(parseQuantity('1.5')).toBe(1.5);
    expect(parseQuantity('512Mi')).toBe(536_870_912);
    expect(parseQuantity('2G')).toBe(2e9);
    expect(parseQuantity('1e3')).toBe(1000);
    expect(parseQuantity('100n')).toBeCloseTo(1e-7);
    expect(parseQuantity(8)).toBe(8);
    expect(parseQuantity('lots')).toBeNull();
    expect(parseQuantity(undefined)).toBeNull();
  });

  it('resolves workloads through their owners', () => {
    expect(resolveWorkload('Pod', 'web-5d8f-x', { kind: 'ReplicaSet', name: 'web-5d8f7c9b4d' }, { 'pod-template-hash': '5d8f7c9b4d' })).toEqual({ kind: 'Deployment', name: 'web' });
    expect(resolveWorkload('Pod', 'web-x', { kind: 'ReplicaSet', name: 'web-legacy' }, {})).toEqual({ kind: 'ReplicaSet', name: 'web-legacy' });
    expect(resolveWorkload('Pod', 'db-0', { kind: 'StatefulSet', name: 'db' }, {})).toEqual({ kind: 'StatefulSet', name: 'db' });
    expect(resolveWorkload('Pod', 'once-abc', { kind: 'Job', name: 'once' }, {})).toEqual({ kind: 'Job', name: 'once' });
    expect(resolveWorkload('Pod', 'static', null, {})).toBeNull();
    expect(resolveWorkload('ReplicaSet', 'web-5d8f7c9b4d', { kind: 'Deployment', name: 'web' }, {})).toEqual({ kind: 'Deployment', name: 'web' });
  });

  it('splits status filters without breaking node statuses', () => {
    expect(splitK8sStatuses('Running, CrashLoopBackOff')).toEqual(['Running', 'CrashLoopBackOff']);
    expect(splitK8sStatuses('Ready,SchedulingDisabled,NotReady')).toEqual(['Ready,SchedulingDisabled', 'NotReady']);
    expect(splitK8sStatuses('Running,,Running')).toEqual(['Running']);
  });

  it('accepts kind aliases', () => {
    expect(['pods', 'pod', 'Pod', 'PODS'].map(parseK8sKind)).toEqual(['Pod', 'Pod', 'Pod', 'Pod']);
    expect(parseK8sKind('deploy')).toBe('Deployment');
    expect(parseK8sKind('hpa')).toBe('HorizontalPodAutoscaler');
    expect(parseK8sKind('configmaps')).toBeNull();
  });

  it('builds object routes whose last segment never looks like a file name', () => {
    expect(k8sObjectUrl({ cluster: 'prod', kind: 'Pod', namespace: 'shop', name: 'checkout-7d9f8b6c5-zz9qp' })).toBe('/infrastructure/kubernetes/prod/pods/shop/checkout-7d9f8b6c5-zz9qp');
    expect(k8sObjectUrl({ cluster: 'prod', kind: 'Node', namespace: '', name: 'ip-10-0-1-23.ec2.internal' })).toBe('/infrastructure/kubernetes/prod/nodes/_/ip-10-0-1-23.ec2.internal/-');
    expect(k8sObjectUrl({ cluster: 'eu west', kind: 'ConfigMap', namespace: 'kube-system', name: 'kube-root-ca.crt' })).toBe('/infrastructure/kubernetes/eu%20west/configmap/kube-system/kube-root-ca.crt/-');
  });

  it('maps every metric once, in both schemes', () => {
    const names = K8S_METRICS.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(k8sMetricScheme('k8s.pod.phase')).toBe('otel');
    expect(k8sMetricScheme('kubernetes_state.pod.status_phase')).toBe('datadog');
    expect(k8sMetricScheme('system.cpu.user')).toBeNull();
    for (const d of K8S_METRICS) expect(d.name.startsWith(d.scheme === 'datadog' ? 'kubernetes' : d.kubelet ? '' : 'k8s.'), d.name).toBe(true);
    for (const keys of Object.values(K8S_TAG_KEYS)) expect(keys.length).toBeGreaterThan(0);
  });

  it('cleans cluster names', () => {
    expect(cleanClusterName('  prod-use1 ')).toBe('prod-use1');
    expect(cleanClusterName('')).toBeNull();
    expect(cleanClusterName(42)).toBeNull();
    expect(cleanClusterName('x'.repeat(300))).toBeNull();
  });
});

describe('events', () => {
  it('normalizes core/v1 events', () => {
    const at = NOW - 2 * MIN;
    const ev = normalizeEvent(
      rawEvent({ type: 'Warning', reason: 'BackOff', message: 'Back-off restarting failed container', object: { kind: 'Pod', name: 'worker-1', namespace: 'shop' }, at, count: 17, host: 'ip-10-0-1-11' }),
      NOW,
    );
    expect(ev).toMatchObject({
      type: 'Warning',
      reason: 'BackOff',
      message: 'Back-off restarting failed container',
      count: 17,
      timestamp: at,
      firstTimestamp: at - MIN,
      namespace: 'shop',
      source: 'kubelet',
      sourceHost: 'ip-10-0-1-11',
      object: { kind: 'Pod', name: 'worker-1', namespace: 'shop' },
    });
  });

  it('normalizes events.k8s.io/v1 events', () => {
    const at = NOW - 5 * MIN;
    const ev = normalizeEvent(rawEventV1({ type: 'Warning', reason: 'FailedScheduling', note: '0/6 nodes are available', object: { kind: 'Pod', name: 'search-0' }, at, count: 4 }), NOW);
    expect(ev).toMatchObject({ reason: 'FailedScheduling', message: '0/6 nodes are available', count: 4, timestamp: at, source: 'default-scheduler', object: { kind: 'Pod', name: 'search-0' } });
    expect(normalizeEvent({ kind: 'Event', metadata: { name: 'x' } }, NOW)).toBeNull();
  });
});

describe('decodeK8sRecords', () => {
  it('splits pulled objects, watch changes and events', () => {
    const pod = rawPod({ name: 'api-1' });
    const groups = k8sLogsModel(
      'prod',
      [
        { body: pod, at: NOW - 1000 },
        { body: rawNode({ name: 'n1' }) },
        { body: watch('ADDED', rawPod({ name: 'api-2' })) },
        { body: watch('MODIFIED', rawDeployment({ name: 'api' })) },
        { body: watch('DELETED', rawPod({ name: 'api-3' })) },
        { body: { type: 'BOOKMARK', object: { kind: 'Pod', metadata: { resourceVersion: '12345' } } } },
        { body: rawEvent({ reason: 'Pulled', message: 'Pulled image', object: { kind: 'Pod', name: 'api-1' }, at: NOW }) },
        { body: watch('ADDED', rawEventV1({ reason: 'Scheduled', note: 'Assigned to n1', object: { kind: 'Pod', name: 'api-2' }, at: NOW })) },
        { body: watch('DELETED', rawEvent({ reason: 'Old', message: 'gone', object: { kind: 'Pod', name: 'api-1' }, at: NOW })) },
        { body: { kind: 'ConfigMap', metadata: { name: 'settings', namespace: 'default' } }, resource: 'configmaps' },
      ],
      NOW,
    );
    const out = decodeK8sRecords(groups, 'ignored', NOW);
    expect([out.total, out.invalid, out.errors]).toEqual([10, 0, []]);
    expect([...out.clusters.keys()]).toEqual(['prod']);
    const batch = out.clusters.get('prod')!;
    expect(batch.snapshot.map((s) => [s.input.kind, s.input.name, s.observedAt])).toEqual([
      ['Pod', 'api-1', NOW - 1000],
      ['Node', 'n1', NOW],
    ]);
    expect(batch.watch.map((o) => `${o.kind}/${o.name}`)).toEqual(['Pod/api-2', 'Deployment/api']);
    expect(batch.deleted.map((o) => `${o.kind}/${o.name}`)).toEqual(['Pod/api-3']);
    expect(batch.events.map((e) => e.reason)).toEqual(['Pulled', 'Scheduled']);
    expect(batch.collectorVersion).toBe('0.167.0');
  });

  it('takes the cluster from the resource, then the header, then the default', () => {
    const records = [{ body: rawPod({ name: 'a' }) }];
    expect([...decodeK8sRecords(k8sLogsModel('east', records, NOW), 'west', NOW).clusters.keys()]).toEqual(['east']);
    expect([...decodeK8sRecords(k8sLogsModel(null, records, NOW), ' west ', NOW).clusters.keys()]).toEqual(['west']);
    expect([...decodeK8sRecords(k8sLogsModel(null, records, NOW), null, NOW).clusters.keys()]).toEqual(['default']);
  });

  it('counts invalid records', () => {
    const groups = k8sLogsModel(
      'prod',
      [
        { body: 'not an object' },
        { body: { kind: 'Pod', metadata: { namespace: 'x' } } },
        { body: { kind: 'Event', metadata: { name: 'e' }, involvedObject: { kind: 'Pod', name: 'a' } } },
        { body: rawPod({ name: 'fine' }) },
      ],
      NOW,
    );
    const out = decodeK8sRecords(groups, null, NOW);
    expect([out.total, out.invalid]).toEqual([4, 3]);
    expect(out.errors).toEqual(['log record body is not a Kubernetes object', 'Kubernetes object without a valid metadata.name', 'Kubernetes event without a reason or message']);
    expect(out.clusters.get('prod')!.snapshot).toHaveLength(1);
  });

  it('keeps the specs posture scans read, of top-level objects only', () => {
    const groups = k8sLogsModel(
      'prod',
      [
        { body: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'view' }, rules: [] }, resource: 'clusterroles' },
        { body: rawPod({ name: 'api-1', owner: { kind: 'ReplicaSet', name: 'api-7d9f' } }) },
        { body: rawPod({ name: 'debug' }) },
        { body: watch('DELETED', { kind: 'Role', metadata: { name: 'old', namespace: 'ci' } }), resource: 'roles' },
        { body: { kind: 'ClusterRole', metadata: { name: '  ' } }, resource: 'clusterroles' },
        { body: { kind: 'Secret', metadata: { name: 'db', namespace: 'shop' }, data: { password: 'aHVudGVyMg==' } }, resource: 'secrets' },
      ],
      NOW,
    );
    const out = decodeK8sRecords(groups, null, NOW);
    expect([out.total, out.invalid, out.errors]).toEqual([6, 1, ['Kubernetes object without a valid metadata.name']]);
    const batch = out.clusters.get('prod')!;
    expect(batch.manifests.snapshot.map((m) => `${m.manifest.kind}/${m.manifest.name}`)).toEqual(['ClusterRole/view', 'Pod/debug']);
    expect(batch.manifests.deleted.map((m) => `${m.kind}/${m.namespace}/${m.name}`)).toEqual(['Role/ci/old']);
    expect([...batch.pulls.values()].map((p) => p.kind).sort()).toEqual(['ClusterRole', 'Pod']);
  });
});
