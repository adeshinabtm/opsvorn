import { describe, expect, it } from 'vitest';
import type { K8sObject, K8sProblem } from '../src/shared/kubernetes';
import { NODE_JOIN_GRACE_MS, removalEvents, transitionEvents } from '../src/telemetry/kubernetes/changes';
import { normalizeObject, type K8sObjectInput } from '../src/telemetry/kubernetes/normalize';
import { countProblems, detectProblems, objectProblems, PROBLEM_GRACE_MS } from '../src/telemetry/kubernetes/problems';
import type { K8sPrevious, K8sTransition, RemovedObject } from '../src/telemetry/kubernetes/store';
import { HOUR, iso, MIN, rawDeployment, rawHpa, rawJob, rawNode, rawPod, rawPvc, toObject } from './kubernetes-helpers';

const NOW = Date.parse('2026-12-14T12:00:00Z');

const norm = (raw: unknown): K8sObjectInput => {
  const out = normalizeObject(raw);
  if (!out) throw new Error('not normalized');
  return out;
};
const obj = (raw: unknown, extra: Partial<K8sObject> = {}): K8sObject => toObject(norm(raw), extra, NOW);
const problems = (raw: unknown, extra: Partial<K8sObject> = {}): K8sProblem[] => objectProblems(obj(raw, extra), NOW);
const summary = (list: K8sProblem[]) => list.map((p) => [p.type, p.severity, p.title]);

const crashLoop = (last: Record<string, unknown>, extra: Partial<Parameters<typeof rawPod>[0]> = {}) =>
  rawPod({
    name: 'worker-7d9f8b6c5-x2x9z',
    namespace: 'shop',
    owner: { kind: 'ReplicaSet', name: 'worker-7d9f8b6c5' },
    labels: { app: 'worker', 'pod-template-hash': '7d9f8b6c5' },
    containers: [
      {
        name: 'worker',
        image: 'registry.example.com/shop/worker:2.4.1',
        limits: { memory: '512Mi' },
        restarts: 14,
        state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s restarting failed container' } },
        last,
      },
    ],
    ...extra,
  });

describe('pod problems', () => {
  it('reports a crash loop once, with the OOM kill, limit and links', () => {
    const o = obj(crashLoop({ reason: 'OOMKilled', exitCode: 137, startedAt: iso(NOW - 3 * MIN), finishedAt: iso(NOW - 2 * MIN) }), { recentRestarts: 9, unhealthySince: iso(NOW - 40 * MIN) });
    const list = objectProblems(o, NOW);
    expect(summary(list)).toEqual([['crashloop', 'critical', 'worker is crash-looping (OOMKilled)']]);
    const p = list[0]!;
    expect(p).toMatchObject({ id: `crashloop:${o.id}:worker`, container: 'worker', count: 14, cluster: 'prod', since: iso(NOW - 40 * MIN) });
    expect(p.object).toMatchObject({ kind: 'Pod', name: 'worker-7d9f8b6c5-x2x9z', workloadKind: 'Deployment', workloadName: 'worker' });
    expect(p.detail).toContain('last exit code 137 (OOMKilled) 2m ago: it exceeded its 512Mi memory limit');
    expect(p.links.map((l) => l.label)).toEqual(expect.arrayContaining(['Logs around the last restart', 'Events', 'Memory usage']));
    expect(p.links.find((l) => l.label === 'Logs around the last restart')!.url).toContain('/logs?');

    const plain = problems(crashLoop({ reason: 'Error', exitCode: 1, finishedAt: iso(NOW - MIN) }));
    expect(summary(plain)).toEqual([['crashloop', 'critical', 'worker is crash-looping']]);
    expect(plain[0]!.detail).toContain('last exit code 1 (Error)');
    expect(plain[0]!.links.map((l) => l.label)).not.toContain('Memory usage');

    // kube-state-metrics and the Datadog Agent report the reason without an exit code.
    const noCode = problems(crashLoop({ reason: 'Error', finishedAt: iso(NOW - 5 * MIN) }));
    expect(noCode[0]!.detail).toContain('last exit (Error) 5m ago.');
  });

  it('reports image pulls and configuration errors', () => {
    const pull = problems(
      rawPod({
        name: 'api-1',
        owner: { kind: 'ReplicaSet', name: 'api-5d4f' },
        containers: [{ name: 'api', image: 'registry.example.com/shop/api:9.9.9', state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image "registry.example.com/shop/api:9.9.9"' } } }],
      }),
    );
    expect(summary(pull)).toEqual([['image_pull', 'critical', 'Cannot pull image shop/api:9.9.9']]);
    expect(pull[0]!.detail).toContain('stuck in ImagePullBackOff: Back-off pulling image');

    const config = problems(rawPod({ name: 'api-2', owner: { kind: 'ReplicaSet', name: 'api-5d4f' }, containers: [{ name: 'api', state: { waiting: { reason: 'CreateContainerConfigError', message: 'secret "db" not found' } } }] }));
    expect(summary(config)).toEqual([['config_error', 'critical', 'api cannot start (CreateContainerConfigError)']]);
    expect(config[0]!.detail).toBe('Container "api" cannot be created: secret "db" not found.');
  });

  it('reports a recent OOM kill of a container that restarted, for an hour', () => {
    const pod = (minutesAgo: number) =>
      rawPod({ name: 'cache-0', containers: [{ name: 'redis', limits: { memory: '1Gi' }, restarts: 1, last: { reason: 'OOMKilled', exitCode: 137, finishedAt: iso(NOW - minutesAgo * MIN) } }] });
    const recent = problems(pod(30));
    expect(summary(recent)).toEqual([['oom_killed', 'high', 'redis was OOMKilled']]);
    expect(recent[0]!.detail).toBe('Container "redis" was killed 30m ago for using more memory than its 1Gi limit; it has restarted since.');
    expect(recent[0]!.since).toBe(iso(NOW - 30 * MIN));
    expect(problems(pod(61))).toEqual([]);
  });

  it('reports pending pods after the grace period', () => {
    const pending = (minutes: number, message?: string) =>
      rawPod({
        name: 'search-0',
        node: null,
        phase: 'Pending',
        createdAt: NOW - minutes * MIN,
        conditions: message ? [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message, lastTransitionTime: iso(NOW - minutes * MIN) }] : [],
      });
    expect(problems(pending(PROBLEM_GRACE_MS / MIN - 1, '0/6 nodes are available: 6 Insufficient cpu.'))).toEqual([]);
    const stuck = problems(pending(12, '0/6 nodes are available: 6 Insufficient cpu.'));
    expect(summary(stuck)).toEqual([['pending', 'high', 'Pod cannot be scheduled']]);
    expect(stuck[0]!.detail).toBe('Pending for 12m: 0/6 nodes are available: 6 Insufficient cpu.');
    expect(stuck[0]!.links.map((l) => l.label)).toEqual(['Events', 'Node capacity']);
    expect(summary(problems(pending(8)))).toEqual([['pending', 'high', 'Pod stuck in Pending']]);
  });

  it('reports restarts above the threshold and memory near the limit', () => {
    const running = rawPod({ name: 'api-3', owner: { kind: 'ReplicaSet', name: 'api-5d4f' }, containers: [{ name: 'api', limits: { memory: '256Mi' }, restarts: 20 }] });
    expect(problems(running, { recentRestarts: 3 })).toEqual([]);
    const restarts = problems(running, { recentRestarts: 4 });
    expect(summary(restarts)).toEqual([['restarts', 'warning', 'Restarted 4 times in the last hour']]);
    expect(restarts[0]!.count).toBe(4);

    const usage = (pct: number) => ({ cpu: 0.1, memory: 230 * 2 ** 20, memoryPctOfLimit: pct, at: iso(NOW - MIN) });
    expect(problems(running, { usage: usage(89.9) })).toEqual([]);
    const near = problems(running, { usage: usage(90) });
    expect(summary(near)).toEqual([['memory_near_limit', 'warning', 'Using 90% of its memory limit']]);
    expect(near[0]!.detail).toContain('(230Mi of 256Mi)');
  });

  it('flags bare pods without memory limits only', () => {
    const bare = rawPod({ name: 'debug', containers: [{ name: 'shell', requests: { cpu: '10m' } }] });
    expect(summary(problems(bare))).toEqual([['no_limits', 'info', '1 container without a memory limit']]);
    const owned = rawPod({ name: 'api-4', owner: { kind: 'ReplicaSet', name: 'api-5d4f' }, containers: [{ name: 'api', requests: { cpu: '10m' } }] });
    expect(problems(owned)).toEqual([]);
  });

  it('ignores deleted, terminating and completed pods', () => {
    const last = { reason: 'Error', exitCode: 1, finishedAt: iso(NOW - MIN) };
    expect(problems(crashLoop(last), { deletedAt: iso(NOW - MIN) })).toEqual([]);
    expect(problems(crashLoop(last, { deletionTimestamp: NOW - MIN }))).toEqual([]);
    const done = rawPod({ name: 'report-1', phase: 'Succeeded', owner: { kind: 'Job', name: 'report-1' }, containers: [{ name: 'job', state: { terminated: { reason: 'Completed', exitCode: 0 } } }] });
    expect(problems(done, { recentRestarts: 10 })).toEqual([]);
  });
});

describe('other problems', () => {
  it('reports unavailable and stalled workloads after the grace period', () => {
    const degraded = rawDeployment({ name: 'checkout', namespace: 'shop', replicas: 3, available: 1 });
    expect(problems(degraded, { unhealthySince: iso(NOW - 4 * MIN) })).toEqual([]);
    const some = problems(degraded, { unhealthySince: iso(NOW - 6 * MIN) });
    expect(summary(some)).toEqual([['unavailable', 'high', '2 of 3 replicas unavailable']]);
    expect(some[0]).toMatchObject({ count: 2, detail: '1/3 replicas available for 6m.' });
    expect(some[0]!.links[0]!.label).toBe('Pods');

    const none = problems(rawDeployment({ name: 'checkout', namespace: 'shop', replicas: 3, available: 0 }), { unhealthySince: iso(NOW - HOUR) });
    expect(summary(none)).toEqual([['unavailable', 'critical', 'No replicas available']]);

    const stalled = rawDeployment({
      name: 'checkout',
      available: 2,
      conditions: [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: 'ReplicaSet "checkout-7f" has timed out progressing.', lastTransitionTime: iso(NOW - MIN) }],
    });
    const s = problems(stalled);
    expect(summary(s)).toEqual([['unavailable', 'high', 'Rollout stalled']]);
    expect(s[0]!.detail).toContain('has timed out progressing');

    expect(summary(problems(rawDeployment({ name: 'checkout', memoryLimit: null })))).toEqual([['no_limits', 'info', '1 container without a memory limit']]);
    expect(problems(rawDeployment({ name: 'checkout', replicas: 0, memoryLimit: null }))).toEqual([]);
  });

  it('reports failed jobs, nodes, maxed autoscalers and pending claims', () => {
    const job = problems(rawJob({ name: 'backfill', failed: true }));
    expect(summary(job)).toEqual([['job_failed', 'high', 'Job failed']]);
    expect(job[0]).toMatchObject({ count: 7, detail: 'The job failed (BackoffLimitExceeded): Job has reached the specified backoff limit; 7 failed pods.' });
    expect(problems(rawJob({ name: 'backfill', complete: true }))).toEqual([]);

    const down = problems(rawNode({ name: 'ip-10-0-1-12', ready: 'False', readySince: NOW - 7 * MIN }));
    expect(summary(down)).toEqual([['node_not_ready', 'critical', 'Node is NotReady']]);
    expect(down[0]!.detail).toContain('stopped reporting ready 7m ago');
    expect(down[0]!.links.map((l) => l.label)).toEqual(expect.arrayContaining(['Host', 'Pods on this node', 'Events']));
    expect(summary(problems(rawNode({ name: 'n', ready: 'Unknown' })))[0]).toEqual(['node_not_ready', 'critical', 'Node is Unknown']);
    expect(summary(problems(rawNode({ name: 'n', pressure: ['MemoryPressure', 'DiskPressure'] })))).toEqual([['node_pressure', 'high', 'Node under memory, disk pressure']]);
    expect(summary(problems(rawNode({ name: 'n', unschedulable: true })))).toEqual([['node_cordoned', 'warning', 'Node is cordoned']]);
    expect(problems(rawNode({ name: 'n' }))).toEqual([]);

    const maxed = problems(rawHpa({ name: 'checkout', namespace: 'shop', target: 'checkout', max: 10, current: 10 }));
    expect(summary(maxed)).toEqual([['hpa_maxed', 'warning', 'Autoscaler at its maximum (10)']]);
    expect(maxed[0]!.detail).toBe('Running 10/10 replicas with cpu 91%/70%; it cannot add capacity if load keeps growing.');
    expect(maxed[0]!.links[0]!.label).toBe('Deployment checkout');
    expect(problems(rawHpa({ name: 'checkout', target: 'checkout', max: 10, current: 9 }))).toEqual([]);
    expect(problems(rawHpa({ name: 'checkout', target: 'checkout', max: 10, current: 10, desired: 7 }))).toEqual([]);

    expect(problems(rawPvc({ name: 'data-0', phase: 'Pending', createdAt: NOW - 2 * MIN }))).toEqual([]);
    const claim = problems(rawPvc({ name: 'data-0', phase: 'Pending', createdAt: NOW - 20 * MIN }));
    expect(summary(claim)).toEqual([['pvc_pending', 'warning', 'Volume claim pending']]);
    expect(claim[0]!.detail).toContain('Pending for 20m (storage class gp3)');
    expect(problems(rawPvc({ name: 'data-0', createdAt: NOW - 20 * MIN }))).toEqual([]);
  });

  it('sorts by severity, then newest first, and counts per cluster', () => {
    const node = obj(rawNode({ name: 'n1', ready: 'False', readySince: NOW - HOUR }));
    const cordoned = obj(rawNode({ name: 'n2', unschedulable: true }), { cluster: 'staging', unhealthySince: iso(NOW - MIN) });
    const oldCrash = obj(crashLoop({ reason: 'Error', exitCode: 1 }), { unhealthySince: iso(NOW - 2 * HOUR) });
    const newCrash = obj(crashLoop({ reason: 'Error', exitCode: 1 }), { unhealthySince: iso(NOW - 5 * MIN) });
    const job = obj(rawJob({ name: 'backfill', failed: true }));
    const list = detectProblems([cordoned, job, oldCrash, node, newCrash], NOW);
    expect(list.map((p) => [p.severity, p.object.name])).toEqual([
      ['critical', 'worker-7d9f8b6c5-x2x9z'],
      ['critical', 'n1'],
      ['critical', 'worker-7d9f8b6c5-x2x9z'],
      ['high', 'backfill'],
      ['warning', 'n2'],
    ]);
    expect(list[0]!.object.id).toBe(newCrash.id);
    expect(countProblems(list)).toEqual({
      prod: { critical: 3, high: 1, warning: 0, info: 0 },
      staging: { critical: 0, high: 0, warning: 1, info: 0 },
    });
  });
});

// ------------------------------------------------------------------ change events

function previous(input: K8sObjectInput, over: Partial<K8sPrevious> = {}): K8sPrevious {
  return {
    id: 'prev',
    uid: input.uid,
    resourceVersion: input.resourceVersion,
    specHash: input.specHash,
    source: 'snapshot',
    status: input.status,
    health: input.health,
    restarts: input.restarts,
    restartsBase: 0,
    restartsBaseAt: null,
    restartsMid: null,
    restartsMidAt: null,
    unhealthySince: null,
    firstSeenAt: NOW - 2 * HOUR,
    lastSeenAt: NOW - MIN,
    deletedAt: null,
    summary: input.summary,
    ...over,
  };
}
const transition = (input: K8sObjectInput, prev: K8sPrevious | null, deleted = false): K8sTransition => ({ id: 'id', input, prev, deleted });
const ctx = { cluster: 'prod', clusterFirstSeenAt: NOW - 2 * HOUR, now: NOW };

describe('change events', () => {
  const v1 = norm(rawDeployment({ name: 'checkout', namespace: 'shop', image: 'registry.example.com/shop/checkout:2.4.0', revision: '11', labels: { 'tags.datadoghq.com/env': 'prod' } }));
  const v2 = norm(rawDeployment({ name: 'checkout', namespace: 'shop', image: 'registry.example.com/shop/checkout:2.4.1', revision: '12', labels: { 'tags.datadoghq.com/env': 'prod' } }));

  it('reports a rollout when the pod template changes', () => {
    const [e, ...rest] = transitionEvents(ctx, [transition(v2, previous(v1))]);
    expect(rest).toEqual([]);
    expect(e).toMatchObject({
      timestamp: NOW,
      kind: 'deployment',
      title: 'checkout rolled out 2.4.1 in shop (prod)',
      service: 'checkout',
      env: 'prod',
      version: '2.4.1',
      source: 'kubernetes',
      alertType: 'info',
      dedupKey: `prod/shop/checkout/12/${v2.specHash}`,
    });
    expect(e!.tags).toMatchObject({ 'k8s.cluster.name': 'prod', kube_cluster_name: 'prod', 'k8s.namespace.name': 'shop', 'k8s.deployment.name': 'checkout', kube_deployment: 'checkout', revision: '12' });
    expect(e!.text).toContain('- Image: `shop/checkout:2.4.0` → `shop/checkout:2.4.1`');
    expect(e!.text).toContain('- Version: 2.4.0 → 2.4.1');
    expect(e!.text).toContain('- Revision: 11 → 12');
    expect(e!.url).toContain('/infrastructure/kubernetes');
  });

  it('ignores scaling, first sightings and deleted predecessors', () => {
    const scaled = norm(rawDeployment({ name: 'checkout', namespace: 'shop', image: 'registry.example.com/shop/checkout:2.4.0', revision: '11', replicas: 6, labels: { 'tags.datadoghq.com/env': 'prod' } }));
    expect(scaled.specHash).toBe(v1.specHash);
    expect(transitionEvents(ctx, [transition(scaled, previous(v1))])).toEqual([]);
    expect(transitionEvents(ctx, [transition(v2, null)])).toEqual([]);
    expect(transitionEvents(ctx, [transition(v2, previous(v1, { deletedAt: NOW - HOUR }))])).toEqual([]);
    expect(transitionEvents(ctx, [transition(v2, previous(v1, { specHash: null }))])).toEqual([]);
  });

  it('names the revision when the version does not change', () => {
    const env = norm(rawDeployment({ name: 'checkout', namespace: 'shop', image: 'registry.example.com/shop/checkout:2.4.0', revision: '12', memoryLimit: '1Gi' }));
    const [e] = transitionEvents(ctx, [transition(env, previous(v1))]);
    expect(e!.title).toBe('checkout rolled out revision 12 in shop (prod)');
    expect(e!.text).not.toContain('- Image:');
  });

  it('reports autoscaler scaling with the target service', () => {
    const before = norm(rawHpa({ name: 'checkout', namespace: 'shop', target: 'checkout', max: 10, current: 3 }));
    const after = norm(rawHpa({ name: 'checkout', namespace: 'shop', target: 'checkout', max: 10, current: 3, desired: 5, lastScaleTime: NOW - 30_000 }));
    const services = (kind: string, ns: string, name: string) => (kind === 'Deployment' && ns === 'shop' && name === 'checkout' ? { service: 'checkout-api', env: 'prod', version: null } : null);
    const [up] = transitionEvents({ ...ctx, services }, [transition(after, previous(before))]);
    expect(up).toMatchObject({
      timestamp: NOW - 30_000,
      kind: 'infrastructure',
      title: 'checkout scaled up from 3 to 5 replicas in shop (prod)',
      service: 'checkout-api',
      env: 'prod',
      alertType: 'info',
      dedupKey: `prod/shop/hpa/checkout/${iso(NOW - 30_000)}/5`,
    });
    expect(up!.tags).toMatchObject({ 'k8s.deployment.name': 'checkout', 'k8s.hpa.name': 'checkout' });

    const maxed = norm(rawHpa({ name: 'checkout', namespace: 'shop', target: 'checkout', max: 10, current: 10 }));
    const [atMax] = transitionEvents(ctx, [transition(maxed, previous(after))]);
    expect([atMax!.title, atMax!.alertType]).toEqual(['checkout scaled up from 5 to 10 replicas in shop (prod)', 'warning']);
    const [down] = transitionEvents(ctx, [transition(before, previous(maxed))]);
    expect(down!.title).toBe('checkout scaled down from 10 to 3 replicas in shop (prod)');
    expect(transitionEvents(ctx, [transition(before, previous(before))])).toEqual([]);
  });

  it('reports nodes joining after the initial inventory and leaving', () => {
    const node = norm(rawNode({ name: 'ip-10-0-9-9', createdAt: NOW - 2 * MIN }));
    expect(transitionEvents({ ...ctx, clusterFirstSeenAt: NOW - NODE_JOIN_GRACE_MS + MIN }, [transition(node, null)])).toEqual([]);
    const [joined] = transitionEvents(ctx, [transition(node, null)]);
    expect(joined).toMatchObject({ timestamp: NOW - 2 * MIN, kind: 'infrastructure', title: 'Node ip-10-0-9-9 joined prod', dedupKey: `prod/node/ip-10-0-9-9/joined/${node.uid}` });
    expect(joined!.text).toBe('**Node** `ip-10-0-9-9` joined cluster `prod` (m6i.xlarge, us-east-1a, kubelet v1.31.4-eks-aeac579).');
    expect(joined!.tags).toMatchObject({ 'k8s.node.name': 'ip-10-0-9-9', node: 'ip-10-0-9-9', 'instance-type': 'm6i.xlarge', 'availability-zone': 'us-east-1a' });
    expect(transitionEvents(ctx, [transition(node, previous(node))])).toEqual([]);
    expect(transitionEvents(ctx, [transition(node, previous(node, { deletedAt: NOW - HOUR }))])).toHaveLength(1);

    const [left] = transitionEvents(ctx, [transition(node, previous(node), true)]);
    expect(left).toMatchObject({ title: 'Node ip-10-0-9-9 left prod', dedupKey: `prod/node/ip-10-0-9-9/removed/${node.uid}` });
    expect(transitionEvents(ctx, [transition(node, previous(node, { deletedAt: NOW - MIN }), true)])).toEqual([]);
  });

  it('reports removed nodes only while metrics still flow', () => {
    const removed = (kind: string, source: string, cluster = 'prod'): RemovedObject => ({ cluster, kind, namespace: '', name: `${kind.toLowerCase()}-1`, uid: null, source, labels: {} });
    const list = [removed('Node', 'snapshot'), removed('Pod', 'snapshot'), removed('Node', 'metrics'), removed('Node', 'metrics', 'dead')];
    expect(removalEvents(list, NOW).map((e) => e.title)).toEqual(['Node node-1 left prod']);
    expect(removalEvents(list, NOW, (c) => c === 'prod').map((e) => e.title)).toEqual(['Node node-1 left prod', 'Node node-1 left prod']);
  });
});
