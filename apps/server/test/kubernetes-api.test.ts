import { gzipSync } from 'node:zlib';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HostListResponse } from '../src/shared/infrastructure';
import type { K8sClustersResponse, K8sListResponse, K8sNamespacesResponse, K8sObjectDetail, K8sProblemsResponse, K8sUsageResponse } from '../src/shared/kubernetes';
import type { LogEntry } from '../src/shared/logs';
import { query } from '../src/telemetry/metrics/db';
import { bootIntake } from './intake-helpers';
import { HOUR, iso, jsonHeaders, k8sLogsJson, k8sLogsProto, MIN, protoHeaders, rawDeployment, rawEvent, rawNode, rawPod, watch, type K8sRecord } from './kubernetes-helpers';

let h: Awaited<ReturnType<typeof bootIntake>>;
const NOW = Date.now();

beforeAll(async () => {
  h = await bootIntake();
});
afterAll(async () => {
  await h?.close();
});

const postJson = (cluster: string | null, records: K8sRecord[], headers: Record<string, string> = {}, key?: string | null) =>
  h.send('POST', '/k8s/otlp/v1/logs', JSON.stringify(k8sLogsJson(cluster, records)), { headers: { ...jsonHeaders, ...headers }, key });
const get = <T>(path: string) => h.api<T>('GET', path);
const status = async (method: string, path: string, cookie?: string) => (await h.apiRaw(method, path, undefined, cookie)).statusCode;
const clusterNames = async () => (await get<K8sClustersResponse>('/kubernetes/clusters')).clusters.map((c) => c.name);

describe('k8sobjects intake', () => {
  it('accepts OTLP/JSON, protobuf and gzip', async () => {
    const records = (n: string): K8sRecord[] => [{ body: rawPod({ name: `${n}-pod`, namespace: 'shop' }) }, { body: rawNode({ name: `${n}-node` }) }];
    const json = await postJson('intake-json', records('json'));
    expect(json.statusCode).toBe(200);
    expect(json.json()).toEqual({});

    const proto = await h.send('POST', '/k8s/otlp/v1/logs', k8sLogsProto('intake-proto', records('proto')), { headers: protoHeaders });
    expect(proto.statusCode).toBe(200);
    expect(proto.headers['content-type']).toContain('application/x-protobuf');

    const gzip = gzipSync(Buffer.from(JSON.stringify(k8sLogsJson('intake-gzip', records('gzip')))));
    const zipped = await h.send('POST', '/k8s/otlp/v1/logs', gzip, { headers: { ...jsonHeaders, 'content-encoding': 'gzip' } });
    expect(zipped.statusCode).toBe(200);

    expect(await clusterNames()).toEqual(expect.arrayContaining(['intake-json', 'intake-proto', 'intake-gzip']));
    const pods = await get<K8sListResponse>('/kubernetes/objects?cluster=intake-proto&kind=pods');
    expect(pods.items.map((o) => [o.kind, o.namespace, o.name])).toEqual([['Pod', 'shop', 'proto-pod']]);
  });

  it('requires an ingest key', async () => {
    const res = await postJson('no-key', [{ body: rawPod({ name: 'x' }) }], {}, null);
    expect(res.statusCode).toBe(401);
    expect(await clusterNames()).not.toContain('no-key');
  });

  it('names the cluster from X-Opsvorn-Cluster and reports rejected records', async () => {
    const res = await postJson(null, [{ body: rawPod({ name: 'named-by-header' }) }, { body: 'not an object', resource: 'pods' }], { 'x-opsvorn-cluster': 'from-header' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ partialSuccess: { rejectedLogRecords: 1, errorMessage: 'log record body is not a Kubernetes object' } });
    const pods = await get<K8sListResponse>('/kubernetes/objects?cluster=from-header');
    expect(pods.items.map((o) => o.name)).toEqual(['named-by-header']);
  });

  it('points metrics and traces at the regular OTLP endpoints', async () => {
    const res = await h.send('POST', '/k8s/otlp/v1/metrics', '{}', { headers: jsonHeaders });
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain('send metrics to /v1/metrics');
    expect((await h.send('POST', '/k8s/otlp/v1/traces', '{}', { headers: jsonHeaders })).statusCode).toBe(404);
  });

  it('turns events into logs, rollouts into change events and nodes into hosts', async () => {
    const cluster = 'shop-prod';
    const node = rawNode({ name: 'ip-10-0-1-1' });
    const pod = rawPod({
      name: 'checkout-7d9f8b6c5-abcde',
      namespace: 'shop',
      node: 'ip-10-0-1-1',
      owner: { kind: 'ReplicaSet', name: 'checkout-7d9f8b6c5' },
      labels: { app: 'checkout', 'pod-template-hash': '7d9f8b6c5', 'tags.datadoghq.com/service': 'checkout-api', 'tags.datadoghq.com/env': 'prod' },
    });
    const deployment = (rv: number, version: string, revision: string) =>
      rawDeployment({ name: 'checkout', namespace: 'shop', uid: 'c0ffee00-0000-4000-8000-000000000001', rv, image: `registry.example.com/shop/checkout:${version}`, revision, generation: Number(revision) });
    expect((await postJson(cluster, [{ body: node, at: NOW - 2 * MIN }, { body: pod, at: NOW - 2 * MIN }, { body: deployment(10, '2.4.0', '11'), at: NOW - 2 * MIN }])).statusCode).toBe(200);
    expect((await postJson(cluster, [{ body: watch('MODIFIED', deployment(11, '2.4.1', '12')) }])).statusCode).toBe(200);

    const changes = await query<{ title: string; kind: string; source: string; tags: Record<string, string> }>(
      h.opsvorn.ctx,
      sql`select title, kind, source, tags from change_events where dedup_key like ${'kubernetes:shop-prod/%'}`,
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ title: 'checkout rolled out 2.4.1 in shop (shop-prod)', kind: 'deployment', source: 'kubernetes' });
    expect(changes[0]!.tags).toMatchObject({ 'k8s.cluster.name': 'shop-prod', 'k8s.namespace.name': 'shop', 'k8s.deployment.name': 'checkout' });

    const backoffEvent = (rv: number, at: number, count: number) =>
      rawEvent({
        name: 'checkout-7d9f8b6c5-abcde.181a2b3c4d5e6f70',
        namespace: 'shop',
        uid: 'e0000000-0000-4000-8000-000000000001',
        rv,
        type: 'Warning',
        reason: 'BackOff',
        message: 'Back-off restarting failed container app in pod checkout-7d9f8b6c5-abcde',
        object: { kind: 'Pod', name: 'checkout-7d9f8b6c5-abcde' },
        at,
        firstAt: NOW - 2 * MIN,
        count,
      });
    const backoff = backoffEvent(9001, NOW - MIN, 4);
    expect((await postJson(cluster, [{ body: watch('ADDED', backoff) }])).statusCode).toBe(200);
    // The same event version again (a collector restart re-lists events) is not stored twice.
    expect((await postJson(cluster, [{ body: watch('MODIFIED', backoff) }])).statusCode).toBe(200);

    const found = await h.api<{ logs: LogEntry[] }>('POST', '/logs/search', { from: NOW - HOUR, to: NOW + MIN, query: 'source:kubernetes' });
    const logs = found.logs.filter((l) => l.tags['k8s.cluster.name'] === cluster);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      status: 'warn',
      message: 'BackOff: Back-off restarting failed container app in pod checkout-7d9f8b6c5-abcde',
      host: 'ip-10-0-1-1',
      service: 'checkout-api',
      env: 'prod',
      source: 'kubernetes',
    });
    expect(logs[0]!.attributes).toMatchObject({ 'k8s.event.reason': 'BackOff', 'k8s.object.kind': 'Pod', 'k8s.workload.kind': 'Deployment', 'k8s.workload.name': 'checkout' });

    const podUrl = '/kubernetes/object?cluster=shop-prod&kind=pod&namespace=shop&name=checkout-7d9f8b6c5-abcde';
    const detail = await get<K8sObjectDetail>(podUrl);
    expect(detail.events.map((e) => [e.type, e.reason, e.count])).toEqual([['Warning', 'BackOff', 4]]);
    expect(detail.events[0]!.firstSeen).toBe(new Date(NOW - 2 * MIN).toISOString());

    // A count bump is a new log record, but the pod lists the series once: newest count, first sighting kept.
    expect((await postJson(cluster, [{ body: watch('MODIFIED', backoffEvent(9002, NOW, 6)) }])).statusCode).toBe(200);
    const bumped = await get<K8sObjectDetail>(podUrl);
    expect(bumped.events.map((e) => [e.reason, e.count, e.timestamp, e.firstSeen])).toEqual([['BackOff', 6, new Date(NOW).toISOString(), new Date(NOW - 2 * MIN).toISOString()]]);
    expect(detail.hosts).toEqual(['ip-10-0-1-1']);
    expect(detail.ownerChain.map((o) => `${o.kind}/${o.name}`)).toEqual(['Deployment/checkout', 'ReplicaSet/checkout-7d9f8b6c5']);

    const hosts = await get<HostListResponse>('/infrastructure/hosts?q=ip-10-0-1-1');
    expect(hosts.hosts).toHaveLength(1);
    expect(hosts.hosts[0]!.sources).toContain('kubernetes');
    expect(hosts.hosts[0]!.tags).toMatchObject({ kube_cluster_name: 'shop-prod', 'instance-type': 'm6i.xlarge', 'availability-zone': 'us-east-1a' });

    const [summary] = (await get<K8sClustersResponse>('/kubernetes/clusters')).clusters.filter((c) => c.name === 'shop-prod');
    expect(summary).toMatchObject({ provider: 'aws', distribution: 'eks', version: 'v1.31.4-eks-aeac579', collectorVersion: '0.167.0' });
    expect(summary!.sources).toEqual(expect.arrayContaining(['snapshot', 'watch']));
  });
});

describe('kubernetes API', () => {
  const cluster = 'api-prod';
  const owned = (app: string) => ({ owner: { kind: 'ReplicaSet', name: `${app}-7d9f8b6c5` }, labels: { app, 'pod-template-hash': '7d9f8b6c5' } });

  beforeAll(async () => {
    const records: K8sRecord[] = [
      { body: rawNode({ name: 'node-1' }) },
      { body: rawNode({ name: 'node-2', ready: 'False', readySince: NOW - 20 * MIN }) },
      { body: rawDeployment({ name: 'checkout', namespace: 'shop' }) },
      { body: rawDeployment({ name: 'payments', namespace: 'shop', available: 1 }) },
      ...[1, 2, 3].map((i) => ({ body: rawPod({ name: `checkout-7d9f8b6c5-c${i}`, namespace: 'shop', node: 'node-1', ...owned('checkout') }) })),
      {
        body: rawPod({
          name: 'payments-7d9f8b6c5-p1',
          namespace: 'shop',
          node: 'node-1',
          ...owned('payments'),
          containers: [{ name: 'payments', limits: { memory: '256Mi' }, restarts: 12, state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 5m0s' } } }],
        }),
      },
      {
        body: rawPod({
          name: 'payments-7d9f8b6c5-p2',
          namespace: 'shop',
          node: 'node-2',
          phase: 'Pending',
          ...owned('payments'),
          containers: [{ name: 'payments', limits: { memory: '256Mi' }, state: { waiting: { reason: 'ImagePullBackOff', message: 'Back-off pulling image' } } }],
        }),
      },
      { body: rawPod({ name: 'coredns-7d9f8b6c5-k1', namespace: 'kube-system', node: 'node-2', ...owned('coredns') }) },
    ];
    expect((await postJson(cluster, records)).statusCode).toBe(200);
  });

  const list = (qs: string) => get<K8sListResponse>(`/kubernetes/objects?cluster=${cluster}&${qs}`);
  const names = async (qs: string) => (await list(qs)).items.map((o) => o.name).sort();

  it('lists objects with filters, aliases and counts', async () => {
    const all = await list('limit=500');
    expect(all.counts.total).toBe(10);
    expect(all.items[0]!.health).toBe('critical');
    expect(await names('kind=deploy')).toEqual(['checkout', 'payments']);
    expect(await names('kind=Node&kind=deployments')).toEqual(['checkout', 'node-1', 'node-2', 'payments']);
    expect(await names('kind=pod,node&node=node-2')).toEqual(['coredns-7d9f8b6c5-k1', 'node-2', 'payments-7d9f8b6c5-p2']);
    expect(await names('status=CrashLoopBackOff,ImagePullBackOff')).toEqual(['payments-7d9f8b6c5-p1', 'payments-7d9f8b6c5-p2']);
    expect(await names('health=critical&kind=pod')).toEqual(['payments-7d9f8b6c5-p1', 'payments-7d9f8b6c5-p2']);
    expect(await names('namespace=kube-system')).toEqual(['coredns-7d9f8b6c5-k1']);
    expect(await names('workload=deploy/checkout')).toEqual(['checkout', 'checkout-7d9f8b6c5-c1', 'checkout-7d9f8b6c5-c2', 'checkout-7d9f8b6c5-c3']);
    expect(await names('q=coredns')).toEqual(['coredns-7d9f8b6c5-k1']);

    const pods = await list('kind=pod');
    expect(pods.counts.status).toMatchObject({ Running: 4, CrashLoopBackOff: 1, ImagePullBackOff: 1 });
    expect(pods.counts.statusHealth).toMatchObject({ Running: 'ok', CrashLoopBackOff: 'critical', ImagePullBackOff: 'critical' });
    expect(pods.counts.total).toBe(6);
    expect(pods.counts.health).toMatchObject({ critical: 2 });

    expect(await status('GET', `/kubernetes/objects?kind=widgets`)).toBe(400);
    expect(await status('GET', `/kubernetes/objects?health=purple`)).toBe(400);
    expect(await status('GET', `/kubernetes/objects?workload=checkout`)).toBe(400);
    expect(await status('GET', `/kubernetes/objects?sort=vibes`)).toBe(400);
  });

  it('pages through objects with a cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const res: K8sListResponse = await list(`sort=name&order=asc&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seen.push(...res.items.map((o) => o.name));
      cursor = res.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toHaveLength(10);
    expect(seen).toEqual([...seen].sort());
    expect(await status('GET', '/kubernetes/objects?cursor=not-a-cursor')).toBe(400);
  });

  it('returns an object by id or locator', async () => {
    const [deployment] = (await list('kind=deploy&q=payments')).items;
    const byId = await get<K8sObjectDetail>(`/kubernetes/objects/${deployment!.id}`);
    expect(byId.object).toMatchObject({ kind: 'Deployment', name: 'payments', namespace: 'shop', cluster });
    expect(byId.pods.map((p) => p.name).sort()).toEqual(['payments-7d9f8b6c5-p1', 'payments-7d9f8b6c5-p2']);
    expect(byId.problems.map((p) => p.type)).toContain('unavailable');

    const byLocator = await get<K8sObjectDetail>(`/kubernetes/object?cluster=${cluster}&kind=deployments&namespace=shop&name=payments`);
    expect(byLocator.object.id).toBe(deployment!.id);
    const node = await get<K8sObjectDetail>(`/kubernetes/object?cluster=${cluster}&kind=node&name=node-1`);
    expect(node.children.map((p) => p.name).sort()).toEqual(['checkout-7d9f8b6c5-c1', 'checkout-7d9f8b6c5-c2', 'checkout-7d9f8b6c5-c3', 'payments-7d9f8b6c5-p1']);

    expect(await status('GET', '/kubernetes/objects/00000000-0000-4000-8000-000000000000')).toBe(404);
    expect(await status('GET', '/kubernetes/objects/not-an-id')).toBe(404);
    expect(await status('GET', `/kubernetes/object?cluster=${cluster}&kind=pod&namespace=shop&name=missing`)).toBe(404);
    expect(await status('GET', `/kubernetes/object?cluster=${cluster}&kind=gizmo&name=x`)).toBe(400);
  });

  it('lists problems, usage and namespaces', async () => {
    const res = await get<K8sProblemsResponse>(`/kubernetes/problems?cluster=${cluster}`);
    expect(res.problems.map((p) => [p.type, p.object.name])).toEqual(
      expect.arrayContaining([
        ['crashloop', 'payments-7d9f8b6c5-p1'],
        ['image_pull', 'payments-7d9f8b6c5-p2'],
        ['node_not_ready', 'node-2'],
        ['unavailable', 'payments'],
      ]),
    );
    expect(res.counts[cluster]!.critical).toBeGreaterThanOrEqual(3);
    const critical = await get<K8sProblemsResponse>(`/kubernetes/problems?cluster=${cluster}&severity=critical&type=crashloop,image_pull`);
    expect(critical.problems.map((p) => p.type).sort()).toEqual(['crashloop', 'image_pull']);
    const onNode = await get<K8sProblemsResponse>(`/kubernetes/problems?cluster=${cluster}&node=node-2`);
    expect(onNode.problems.map((p) => p.object.name).sort()).toEqual(['node-2', 'payments-7d9f8b6c5-p2']);
    expect(await status('GET', '/kubernetes/problems?type=sadness')).toBe(400);

    const pods = await list('kind=pod&limit=2');
    const usage = await get<K8sUsageResponse>(`/kubernetes/usage?ids=${pods.items.map((o) => o.id).join(',')}`);
    expect(usage.items.map((u) => u.id).sort()).toEqual(pods.items.map((o) => o.id).sort());
    expect(usage.items.every((u) => u.usage === null)).toBe(true);
    const tooMany = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    expect(await status('GET', `/kubernetes/usage?ids=${tooMany}`)).toBe(400);
    expect(await status('GET', '/kubernetes/usage?ids=nope')).toBe(400);

    const { namespaces } = await get<K8sNamespacesResponse>(`/kubernetes/namespaces?cluster=${cluster}`);
    const shop = namespaces.find((n) => n.name === 'shop');
    expect(shop).toMatchObject({ cluster, health: 'critical', workloads: 2, pods: { total: 5, running: 4, pending: 1, failed: 0 } });
    expect(shop!.problems).toBeGreaterThanOrEqual(3);
    expect(namespaces.find((n) => n.name === 'kube-system')).toMatchObject({ health: 'ok', pods: { total: 1, running: 1 } });

    // Its only pod runs again, but it was OOMKilled 5 minutes ago: the namespace is not "ok".
    const last = { reason: 'OOMKilled', exitCode: 137, startedAt: iso(NOW - 30 * MIN), finishedAt: iso(NOW - 5 * MIN) };
    await postJson('api-oom', [{ body: rawPod({ name: 'worker-0', namespace: 'batch', containers: [{ name: 'worker', limits: { memory: '256Mi' }, restarts: 1, last }] }) }]);
    const oom = (await get<K8sNamespacesResponse>('/kubernetes/namespaces?cluster=api-oom')).namespaces;
    expect(oom).toMatchObject([{ name: 'batch', health: 'warning', problems: 1, pods: { total: 1, running: 1 } }]);
  });

  it('lets only admins delete a cluster, with an audit entry', async () => {
    const viewer = await h.addUser('Vera', 'viewer');
    await postJson('to-delete', [{ body: rawPod({ name: 'x' }) }]);
    expect(await status('GET', '/kubernetes/clusters', viewer.cookie)).toBe(200);
    expect(await status('DELETE', '/kubernetes/clusters/to-delete', viewer.cookie)).toBe(403);
    expect(await status('DELETE', '/kubernetes/clusters/to-delete')).toBe(200);
    expect(await clusterNames()).not.toContain('to-delete');
    expect(await status('DELETE', '/kubernetes/clusters/to-delete')).toBe(404);
    const audit = await query<{ action: string; entity_type: string; entity_id: string }>(h.opsvorn.ctx, sql`select action, entity_type, entity_id from audit_log where entity_type = 'k8s_cluster'`);
    expect(audit).toEqual([{ action: 'delete', entity_type: 'k8s_cluster', entity_id: 'to-delete' }]);
  });
});
