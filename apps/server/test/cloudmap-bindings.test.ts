// The built-in cloud map bindings: Kubernetes objects from the cluster agent, resources and open
// findings from posture scans, and calls edges from network flows. The pure graph builders first,
// then one collection of all three against a real database (posture fixtures, cluster objects and
// flows written directly).
import { and, eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cloudResourceEdges, k8sClusters, k8sObjects, networkFlows, postureAccounts } from '../src/db/schema';
import { POSTURE_FIXTURES } from '../src/security/posture/fixtures';
import { runScan } from '../src/security/posture/scan';
import type { EdgeInput, ResourceGraph, ResourceInput } from '../src/shared/cloudmap';
import { collectResources } from '../src/telemetry/cloudmap/collect';
import { exposureOf } from '../src/telemetry/cloudmap/graph';
import { AliasIndex } from '../src/telemetry/cloudmap/overlays';
import { loadSnapshot, resourceDetail } from '../src/telemetry/cloudmap/query';
import { registerBuiltinSources } from '../src/telemetry/cloudmap/sources';
import { kubernetesGraph, kubernetesSource, type K8sRow } from '../src/telemetry/cloudmap/sources/kubernetes';
import { catalogResolver, flowEdges, networkSource, type FlowPair } from '../src/telemetry/cloudmap/sources/network';
import { cspmSecurityOverlay, postureSource } from '../src/telemetry/cloudmap/sources/posture';
import { bootIntake, type Harness } from './intake-helpers';

/** Attrs the map reads exposure and encryption from: posture findings report those instead. */
const POSTURE_ATTRS = ['ingress', 'publiclyAccessible', 'public', 'publicAccess', 'acl', 'publicIp', 'encrypted', 'storageEncrypted', 'encryption'];

const row = (kind: string, namespace: string, name: string, over: Partial<K8sRow> = {}): K8sRow => ({
  cluster: 'prod',
  kind,
  namespace,
  name,
  ownerKind: null,
  workloadKind: null,
  workloadName: null,
  node: null,
  labels: null,
  summary: null,
  status: 'Running',
  health: 'ok',
  ...over,
});

describe('kubernetesGraph', () => {
  const AZURE_NODE = '/subscriptions/8F2C1D3E-5A6B-4C7D-9E0F-1A2B3C4D5E6F/resourceGroups/MC_Shop/providers/Microsoft.Compute/virtualMachineScaleSets/aks-pool/virtualMachines/0';
  const rows: K8sRow[] = [
    row('Node', '', 'ip-10-0-1-5', {
      labels: { 'kubernetes.io/os': 'linux' },
      summary: { providerId: 'aws:///us-east-1a/i-0abc1234def567890', internalIP: '10.0.1.5', instanceType: 'm6i.large', zone: 'us-east-1a', roles: ['worker'] },
    }),
    row('Node', '', 'gke-node-1', { cluster: 'gke', summary: { providerId: 'gce://acme-analytics/us-central1-a/gke-node-1' } }),
    row('Node', '', 'aks-pool-0', { cluster: 'aks', summary: { providerId: `azure://${AZURE_NODE}` } }),
    row('Namespace', '', 'shop', { labels: { team: 'payments' } }),
    row('Deployment', 'shop', 'checkout', { labels: { app: 'checkout', 'pod-template-hash': '7d9f' }, summary: { apmService: 'checkout', images: ['shop/checkout:2', 'envoy:1'] } }),
    row('StatefulSet', 'shop', 'checkout', { labels: { app: 'checkout-cache' } }),
    row('StatefulSet', 'shop', 'db'),
    row('CronJob', 'shop', 'nightly', { summary: { cronjob: { schedule: '0 3 * * *', suspend: false, active: 0 } } }),
    row('Job', 'shop', 'nightly-28000', { ownerKind: 'CronJob' }),
    row('Job', 'shop', 'migrate'),
    row('Pod', 'shop', 'checkout-7d9f-x1', {
      workloadKind: 'Deployment',
      workloadName: 'checkout',
      node: 'ip-10-0-1-5',
      labels: { app: 'checkout', 'pod-template-hash': '7d9f' },
      summary: { podIP: '10.1.0.7' },
    }),
    row('Pod', 'shop', 'db-0', { workloadKind: 'StatefulSet', workloadName: 'db', node: 'ip-10-0-1-5', labels: { app: 'db' }, summary: { claims: ['data-db-0', 'gone'] } }),
    row('Pod', 'shop', 'nightly-28000-q', { workloadKind: 'CronJob', workloadName: 'nightly' }),
    row('Pod', 'shop', 'debug', { labels: { app: 'debug' } }),
    row('Service', 'shop', 'checkout', { summary: { selector: { app: 'checkout' }, service: { type: 'ClusterIP', clusterIP: '10.96.0.10', ports: ['80/TCP'] } } }),
    row('Service', 'shop', 'debug', { summary: { selector: { app: 'debug' }, service: { type: 'ClusterIP', clusterIP: 'None', ports: [] } } }),
    row('Ingress', 'shop', 'web', { summary: { ingress: { hosts: ['shop.example.com'], addresses: [], tls: true, backends: ['checkout:80', 'missing:80'] } } }),
    row('PersistentVolumeClaim', 'shop', 'data-db-0', { summary: { pvc: { phase: 'Bound', storageClass: 'gp3', capacity: 10737418240, accessModes: ['ReadWriteOnce'] } } }),
  ];
  const clusters = [
    { name: 'prod', provider: 'aws', distribution: 'eks', version: '1.30' },
    { name: 'gke', provider: 'GCP', distribution: null, version: null },
    { name: 'aks', provider: 'azure', distribution: null, version: null },
  ];
  const g = kubernetesGraph(rows, clusters);
  const byId = new Map(g.resources.map((r) => [r.id, r]));
  const has = (from: string, to: string, kind: string) => g.edges.some((e) => e.from === from && e.to === to && e.kind === kind);

  it('names objects with the ids APM derives from spans, and their posture ids as aliases', () => {
    expect(byId.get('k8s:cluster:prod')).toMatchObject({ type: 'k8s.cluster', aliases: ['prod'], attrs: { distribution: 'eks', version: '1.30' } });
    expect(byId.get('k8s:ns:prod/shop')).toMatchObject({ type: 'k8s.namespace', cluster: 'k8s:cluster:prod', tags: { team: 'payments' }, aliases: ['k8s://prod/Namespace/shop'] });
    expect(byId.get('k8s:deploy:prod/shop/checkout')).toMatchObject({
      type: 'k8s.deployment',
      namespace: 'k8s:ns:prod/shop',
      service: 'checkout',
      tags: { app: 'checkout' },
      attrs: { images: ['envoy:1', 'shop/checkout:2'] },
      aliases: ['k8s://prod/Deployment/shop/checkout'],
    });
    // The Deployment keeps the shared id; a StatefulSet of the same name gets its own.
    expect(byId.get('k8s:sts:prod/shop/checkout')).toMatchObject({ type: 'k8s.statefulset', aliases: ['k8s://prod/StatefulSet/shop/checkout'] });
    expect(byId.get('k8s:deploy:prod/shop/db')).toMatchObject({ type: 'k8s.statefulset' });
    expect(byId.get('k8s:cronjob:prod/shop/nightly')).toMatchObject({ type: 'k8s.cronjob', attrs: { schedule: '0 3 * * *', suspended: false } });
    expect(byId.get('k8s:job:prod/shop/migrate')).toMatchObject({ type: 'k8s.job' });
    expect(byId.has('k8s:job:prod/shop/nightly-28000')).toBe(false);
    expect(byId.get('k8s:svc:prod/shop/checkout')).toMatchObject({ type: 'k8s.service', attrs: { serviceType: 'ClusterIP', ip: '10.96.0.10', ports: ['80/TCP'] } });
    expect(byId.get('k8s:svc:prod/shop/debug')!.attrs).toEqual({ serviceType: 'ClusterIP' });
    expect(byId.get('k8s:pvc:prod/shop/data-db-0')).toMatchObject({ type: 'k8s.pvc', attrs: { storageClass: 'gp3', accessModes: ['ReadWriteOnce'] } });
    expect(byId.get('k8s:pod:prod/shop/checkout-7d9f-x1')).toMatchObject({ parentId: 'k8s:deploy:prod/shop/checkout', service: 'checkout', tags: { app: 'checkout' }, attrs: { ip: '10.1.0.7' } });
  });

  it('aliases nodes to the cloud instances their provider ids name', () => {
    const aws = byId.get('host:ip-10-0-1-5')!;
    expect(aws).toMatchObject({ provider: 'aws', type: 'k8s.node', cluster: 'k8s:cluster:prod', zone: 'us-east-1a', attrs: { privateIp: '10.0.1.5', instanceType: 'm6i.large', roles: ['worker'] } });
    expect(aws.aliases).toEqual(['k8s://prod/Node/ip-10-0-1-5', 'i-0abc1234def567890']);
    expect(byId.get('host:gke-node-1')).toMatchObject({ provider: 'gcp' });
    expect(byId.get('host:gke-node-1')!.aliases).toContain('//compute.googleapis.com/projects/acme-analytics/zones/us-central1-a/instances/gke-node-1');
    // Posture lowercases ARM ids.
    expect(byId.get('host:aks-pool-0')!.aliases).toContain(AZURE_NODE.toLowerCase());
  });

  it('connects services, workloads, pods, nodes, claims and ingresses', () => {
    expect(has('apm:service:checkout', 'k8s:deploy:prod/shop/checkout', 'runs_on')).toBe(true);
    expect(has('k8s:deploy:prod/shop/checkout', 'k8s:pod:prod/shop/checkout-7d9f-x1', 'runs_on')).toBe(true);
    expect(has('k8s:pod:prod/shop/checkout-7d9f-x1', 'host:ip-10-0-1-5', 'runs_on')).toBe(true);
    expect(has('k8s:cronjob:prod/shop/nightly', 'k8s:pod:prod/shop/nightly-28000-q', 'runs_on')).toBe(true);
    expect(has('k8s:pod:prod/shop/db-0', 'k8s:pvc:prod/shop/data-db-0', 'uses')).toBe(true);
    expect(g.edges.filter((e) => e.kind === 'uses')).toHaveLength(1);
    // Selectors route to the workload of the matching pods, or to bare pods.
    expect(g.edges.filter((e) => e.from === 'k8s:svc:prod/shop/checkout')).toEqual([{ from: 'k8s:svc:prod/shop/checkout', to: 'k8s:deploy:prod/shop/checkout', kind: 'routes' }]);
    expect(has('k8s:svc:prod/shop/debug', 'k8s:pod:prod/shop/debug', 'routes')).toBe(true);
    expect(g.edges.filter((e) => e.from === 'k8s:ingress:prod/shop/web')).toEqual([{ from: 'k8s:ingress:prod/shop/web', to: 'k8s:svc:prod/shop/checkout', kind: 'routes' }]);
    for (const r of g.resources) expect(exposureOf({ type: r.type, attrs: r.attrs ?? {} })).toBeNull();
  });
});

describe('flowEdges', () => {
  const index = new AliasIndex([
    { id: 'host:web-1', name: 'web-1', aliases: [], attrs: { privateIp: '10.0.0.1' } },
    { id: 'host:web-2', name: 'web-2', aliases: [], attrs: { privateIp: '10.0.0.2' } },
    { id: 'db:orders', name: 'orders', aliases: [], attrs: { privateIp: '10.0.9.9' } },
    { id: 'k8s:pod:prod/shop/checkout-1', name: 'checkout-1', aliases: [], attrs: { ip: '10.1.0.7' } },
    { id: 'k8s:svc:prod/shop/checkout', name: 'checkout', aliases: [], attrs: { ip: '10.96.0.10' } },
    { id: 'apm:external:internet', name: 'internet', aliases: [], attrs: {} },
  ]);
  const resolve = catalogResolver(index);
  const flow = (srcIp: string, dstIp: string, port: number, bytes: number, over: Partial<FlowPair> = {}): FlowPair => ({
    srcIp,
    dstIp,
    protocol: 6,
    port,
    srcName: null,
    srcKind: null,
    dstName: null,
    dstKind: null,
    bytes,
    ...over,
  });
  const MB = 1_000_000;

  it('draws clients calling servers with the ports used', () => {
    const edges = flowEdges(
      [
        // The database has two peers on 5432: the server, whichever way the bytes go.
        flow('10.0.0.1', '10.0.9.9', 5432, 3 * MB),
        flow('10.0.9.9', '10.0.0.1', 5432, 9 * MB),
        flow('10.0.9.9', '10.0.0.2', 5432, 2 * MB),
        flow('10.0.0.2', '10.0.9.9', 5432, 1 * MB),
        // One peer each: the requests only (no answer seen) go from client to server…
        flow('10.0.0.1', '10.0.9.9', 5433, 1 * MB),
        // …and with both directions, the responses are the larger one.
        flow('10.0.9.9', '10.1.0.7', 6379, 2 * MB, { protocol: 17 }),
        flow('10.1.0.7', '10.0.9.9', 6379, MB / 2, { protocol: 17 }),
        // Host names resolve when the address does not.
        flow('192.168.7.7', '10.96.0.10', 80, 4 * MB, { srcName: 'web-2', srcKind: 'host' }),
        // External labels never resolve to a resource of the same name.
        flow('10.0.0.1', '203.0.113.5', 443, 8 * MB, { dstName: 'internet', dstKind: 'external' }),
        // Below the threshold.
        flow('10.1.0.7', '10.96.0.10', 8080, MB / 10),
      ],
      resolve,
    );
    expect(edges).toEqual([
      { from: 'host:web-1', to: 'db:orders', kind: 'calls', attrs: { ports: ['tcp/5432', 'tcp/5433'] } },
      { from: 'host:web-2', to: 'k8s:svc:prod/shop/checkout', kind: 'calls', attrs: { ports: ['tcp/80'] } },
      { from: 'host:web-2', to: 'db:orders', kind: 'calls', attrs: { ports: ['tcp/5432'] } },
      { from: 'k8s:pod:prod/shop/checkout-1', to: 'db:orders', kind: 'calls', attrs: { ports: ['udp/6379'] } },
    ]);
    expect(flowEdges([flow('10.1.0.7', '10.96.0.10', 8080, MB / 10)], resolve, 0)).toEqual([
      { from: 'k8s:pod:prod/shop/checkout-1', to: 'k8s:svc:prod/shop/checkout', kind: 'calls', attrs: { ports: ['tcp/8080'] } },
    ]);
  });
});

describe('collection with posture, Kubernetes and network flows', () => {
  let h: Harness;
  const ctx = () => h.opsvorn.ctx;
  const T0 = Date.parse('2026-03-02T10:00:00Z');
  const MIN = 60_000;
  const AWS = '111122223333';
  const SUB = '8f2c1d3e-5a6b-4c7d-9e0f-1a2b3c4d5e6f';
  let posture: { resources: ResourceInput[]; edges: EdgeInput[] };
  let instanceArn = '';
  let dbInstanceArn = '';

  beforeAll(async () => {
    h = await bootIntake();
    registerBuiltinSources();
    const accounts = await ctx()
      .db.insert(postureAccounts)
      .values(
        POSTURE_FIXTURES.map((f) => ({
          key: `fixture:${f.name}`,
          kind: f.provider === 'kubernetes' ? 'kubernetes' : 'cloud',
          provider: f.provider,
          name: f.label,
          externalId: f.externalId,
          fixture: f.name,
          enabled: true,
          createdAt: new Date(T0),
        })),
      )
      .returning();
    for (const a of accounts) expect(await runScan(ctx(), a.id, { trigger: 'manual', now: T0 })).toMatchObject({ status: 'ok' });
    const graph: ResourceGraph = await postureSource.collect(ctx(), { now: T0, signal: new AbortController().signal, force: false });
    posture = { resources: graph.resources, edges: graph.edges ?? [] };

    // The cluster the posture fixture scans, as its agent reports it: a node on an EC2 instance the
    // AWS scan found, and a pod that talks to another one.
    const instances = posture.resources.filter((r) => r.type === 'aws.ec2.instance' && typeof r.attrs?.privateIp === 'string');
    const ips = new Map<string, number>();
    for (const r of instances) ips.set(r.attrs!.privateIp as string, (ips.get(r.attrs!.privateIp as string) ?? 0) + 1);
    const [node, db] = instances.filter((r) => ips.get(r.attrs!.privateIp as string) === 1);
    instanceArn = node!.id;
    dbInstanceArn = db!.id;
    const nodeIp = node!.attrs!.privateIp as string;
    const instanceId = node!.aliases![0]!;
    await ctx().db.insert(k8sClusters).values({ name: 'prod-eks', provider: 'aws', distribution: 'eks', version: '1.30' });
    const obj = (kind: string, namespace: string, name: string, over: Partial<typeof k8sObjects.$inferInsert> = {}) => ({
      cluster: 'prod-eks',
      kind,
      namespace,
      name,
      source: 'snapshot',
      health: 'ok',
      ...over,
    });
    await ctx()
      .db.insert(k8sObjects)
      .values([
        obj('Namespace', '', 'checkout'),
        obj('Namespace', '', 'legacy'),
        obj('Node', '', 'ip-node-a', { summary: { providerId: `aws:///us-east-1a/${instanceId}`, internalIP: nodeIp } }),
        obj('Deployment', 'checkout', 'checkout-web', { labels: { app: 'checkout-web' }, summary: { apmService: 'checkout' } }),
        obj('Pod', 'checkout', 'checkout-web-1', {
          workloadKind: 'Deployment',
          workloadName: 'checkout-web',
          node: 'ip-node-a',
          labels: { app: 'checkout-web' },
          summary: { podIP: '10.20.0.5' },
          status: 'CrashLoopBackOff',
          health: 'critical',
        }),
        obj('DaemonSet', 'legacy', 'log-shipper'),
      ]);
    const flows = (src: string, dst: string, bytes: number) => ({ ts: new Date(T0 - 10 * MIN), exporter: '10.0.0.254', srcIp: src, dstIp: dst, protocol: 6, port: 5432, bytes, packets: 1000, flows: 10 });
    await ctx()
      .db.insert(networkFlows)
      .values([flows('10.20.0.5', db!.attrs!.privateIp as string, 2_000_000), flows(db!.attrs!.privateIp as string, '10.20.0.5', 6_000_000)]);
  }, 180_000);

  afterAll(async () => {
    await h?.close();
  });

  it('puts the scanned accounts on the map, without exposure or encryption attrs', () => {
    const byId = new Map(posture.resources.map((r) => [r.id, r]));
    const types = new Set(posture.resources.map((r) => r.type));
    expect(byId.get(AWS)).toMatchObject({ type: 'aws.account', account: null, aliases: [`aws:account:${AWS}`, `arn:aws:iam::${AWS}:root`] });
    for (const t of ['aws.security-group', 'aws.vpc', 'azure.vm']) expect(types).toContain(t);
    for (const t of ['aws.ec2.security-group', 'aws.ec2.vpc', 'azure.compute.vm', 'aws.iam.user', 'aws.iam.policy', 'aws.region', 'gcp.iam.member']) expect(types).not.toContain(t);
    expect([...types].some((t) => t.startsWith('k8s.') || t.startsWith('azure.rbac.'))).toBe(false);

    const instance = byId.get(instanceArn)!;
    expect(instance).toMatchObject({ provider: 'aws', account: AWS });
    expect(instance.aliases).toEqual([expect.stringMatching(/^i-/), `host:${instance.aliases![0]}`]);
    expect(instance.vpc).toMatch(/:vpc\/vpc-/);
    const sgEdge = posture.edges.find((e) => e.kind === 'attached' && byId.get(e.from)?.type === 'aws.security-group');
    expect(sgEdge).toBeDefined();

    expect(byId.get('gcp:project:acme-analytics')).toMatchObject({ type: 'gcp.project', account: null });
    const vpcs = posture.resources.filter((r) => r.type === 'gcp.vpc');
    expect(vpcs).toHaveLength(1);
    const vm = posture.resources.find((r) => r.type === 'gcp.compute.instance')!;
    expect(vm).toMatchObject({ account: 'gcp:project:acme-analytics', vpc: vpcs[0]!.id });
    expect(posture.resources.find((r) => r.type === 'gcp.storage.bucket')).toMatchObject({ account: 'gcp:project:acme-analytics' });

    expect(byId.get(SUB)).toMatchObject({ type: 'azure.subscription', aliases: [`azure:subscription:${SUB}`, `/subscriptions/${SUB}`] });
    for (const r of posture.resources.filter((x) => x.provider === 'azure' && x.type !== 'azure.subscription')) {
      expect(r.id).toBe(r.id.toLowerCase());
      expect(r.account).toBe(SUB);
    }

    const known = new Set(posture.resources.flatMap((r) => [r.id, ...(r.aliases ?? [])]));
    for (const e of posture.edges) expect(known.has(e.from) && known.has(e.to)).toBe(true);
    for (const r of posture.resources) {
      for (const k of POSTURE_ATTRS) expect(r.attrs ?? {}).not.toHaveProperty(k);
      expect(exposureOf({ type: r.type, attrs: r.attrs ?? {} })).toBeNull();
    }
  });

  it('reports the open findings of the resources it is given, by their posture keys', async () => {
    const findings = await cspmSecurityOverlay.findings(ctx(), [{ id: 'arn:aws:s3:::acme-marketing-assets', aliases: [] }] as never, { now: T0 });
    expect([...findings.keys()]).toEqual(['arn:aws:s3:::acme-marketing-assets']);
    const list = findings.get('arn:aws:s3:::acme-marketing-assets')!;
    expect(list).toContainEqual({
      id: expect.stringMatching(/^cspm:/),
      title: 'S3 buckets should not be publicly accessible',
      severity: 'critical',
      source: 'cspm',
      href: expect.stringMatching(/^\/cloud-security\/findings\/[0-9a-f-]{36}$/),
    });
    expect((await cspmSecurityOverlay.findings(ctx(), [], { now: T0 })).size).toBe(0);
  });

  it('merges cluster objects with the cloud resources under them and lands posture findings on both', async () => {
    const sources = [postureSource, kubernetesSource, networkSource];
    const first = await collectResources(ctx(), { now: T0, sources });
    expect(first.sources.filter((s) => !s.ok)).toEqual([]);
    expect(first.sources.map((s) => s.id).sort()).toEqual(['kubernetes', 'network', 'posture']);
    const snap = await loadSnapshot(ctx(), null, { now: T0 });
    const byId = new Map(snap.resources.map((r) => [r.id, r]));

    // The cluster, by the name both report, and the node, by its instance id.
    const eks = snap.resources.find((r) => r.type === 'aws.eks.cluster')!;
    expect(eks.aliases).toContain('k8s:cluster:prod-eks');
    expect(eks.sources.sort()).toEqual(['kubernetes', 'posture']);
    expect(byId.get('k8s:ns:prod-eks/checkout')!.cluster).toBe(eks.id);
    const node = byId.get(instanceArn)!;
    expect(node.aliases).toContain('host:ip-node-a');
    expect(snap.edges).toContainEqual(expect.objectContaining({ from: 'k8s:pod:prod-eks/checkout/checkout-web-1', to: instanceArn, kind: 'runs_on' }));

    const deploy = await resourceDetail(ctx(), 'k8s:deploy:prod-eks/checkout/checkout-web', T0);
    expect(deploy!.security!.findings).toContainEqual(expect.objectContaining({ source: 'cspm', severity: 'low' }));
    expect((await resourceDetail(ctx(), 'k8s:ns:prod-eks/legacy', T0))!.security!.findings[0]).toMatchObject({ source: 'cspm', severity: 'medium' });
    const pod = await resourceDetail(ctx(), 'k8s:pod:prod-eks/checkout/checkout-web-1', T0);
    expect(pod!.health).toMatchObject({ status: 'critical', reasons: ['Pod CrashLoopBackOff'] });
    const bucket = await resourceDetail(ctx(), 'arn:aws:s3:::acme-marketing-assets', T0);
    expect(bucket!.security).toMatchObject({ severity: 'critical' });

    // Flows resolve against the catalog of the previous collection: the edge comes one run later.
    const calls = () =>
      ctx()
        .db.select({ from: cloudResourceEdges.fromId, to: cloudResourceEdges.toId, source: cloudResourceEdges.source, attrs: cloudResourceEdges.attrs })
        .from(cloudResourceEdges)
        .where(and(eq(cloudResourceEdges.kind, 'calls'), isNull(cloudResourceEdges.validTo)));
    expect(await calls()).toEqual([]);
    await collectResources(ctx(), { now: T0 + 5 * MIN, sources });
    expect(await calls()).toEqual([{ from: 'k8s:pod:prod-eks/checkout/checkout-web-1', to: dbInstanceArn, source: 'network', attrs: { ports: ['tcp/5432'] } }]);
  }, 120_000);
});
