// Collection against a real database: the source registry, baselines, created/changed/deleted
// changes and their change events, failing and left-out sources, edges, past snapshots and the
// service-to-infrastructure join from span resource attributes.
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { changeEvents as changeEventsTable, cloudmapSources, cloudResourceChanges, cloudResources } from '../src/db/schema';
import type { EdgeInput, ResourceInput } from '../src/shared/cloudmap';
import { changeEvents, collectResources, MAX_CHANGE_EVENTS, type ChangeRecord } from '../src/telemetry/cloudmap/collect';
import { loadSnapshot, serviceGraph } from '../src/telemetry/cloudmap/query';
import { listResourceSources, registerResourceSource, type ResourceSource } from '../src/telemetry/cloudmap/registry';
import { apmSource } from '../src/telemetry/cloudmap/sources/apm';
import { writeSpans } from '../src/telemetry/traces/store';
import { newSpanId, newTraceId, span } from './apm-fixtures';
import { bootIntake, type Harness } from './intake-helpers';

let h: Harness;
const ctx = () => h.opsvorn.ctx;

beforeAll(async () => {
  h = await bootIntake();
});
afterAll(async () => {
  await h?.close();
});

const HOUR = 3_600_000;

/** A source whose inventory the test edits between collections. */
function fake(id: string, opts: { priority?: number; derived?: boolean } = {}) {
  const state: { resources: ResourceInput[]; edges: EdgeInput[]; fail: string | null; calls: number } = { resources: [], edges: [], fail: null, calls: 0 };
  const source: ResourceSource = {
    id,
    label: id,
    priority: opts.priority ?? 20,
    derived: opts.derived,
    async collect() {
      state.calls++;
      if (state.fail) throw new Error(state.fail);
      return { resources: structuredClone(state.resources), edges: structuredClone(state.edges) };
    },
  };
  return { source, state };
}

const ACCT = '111111111111';
const arn = (kind: string, id: string) => `arn:aws:ec2:us-east-1:${ACCT}:${kind}/${id}`;
const instance = (id: string, over: Partial<ResourceInput> = {}): ResourceInput => ({
  id: arn('instance', id),
  provider: 'aws',
  type: 'aws.ec2.instance',
  name: id,
  account: ACCT,
  region: 'us-east-1',
  subnet: arn('subnet', 'subnet-a'),
  tags: { team: 'shop', env: 'prod' },
  attrs: { instanceType: 'm6i.large' },
  aliases: [id],
  ...over,
});

describe('source registry', () => {
  it('validates ids and lists sources by priority', () => {
    expect(() => registerResourceSource({ ...fake('x').source, id: 'Bad Id' })).toThrow(/Invalid cloud map source id/);
    const b = registerResourceSource(fake('test-b', { priority: 5 }).source);
    const a = registerResourceSource(fake('test-a', { priority: 5 }).source);
    const z = registerResourceSource(fake('test-z', { priority: 1 }).source);
    const ours = () => listResourceSources().filter((s) => s.id.startsWith('test-')).map((s) => s.id);
    expect(ours()).toEqual(['test-z', 'test-a', 'test-b']);
    // Replacing a source keeps one entry; the old unregister function no longer removes the new one.
    const again = registerResourceSource({ ...fake('test-a', { priority: 0 }).source });
    a();
    expect(ours()).toEqual(['test-a', 'test-z', 'test-b']);
    for (const off of [again, b, z]) off();
    expect(ours()).toEqual([]);
  });
});

describe('collection', () => {
  const T0 = Date.now() - 20 * HOUR;
  const inv = fake('inv');
  const sg = (ingressCidr: string): ResourceInput => ({
    id: arn('security-group', 'sg-web'),
    provider: 'aws',
    type: 'aws.security-group',
    name: 'web',
    account: ACCT,
    region: 'us-east-1',
    vpc: arn('vpc', 'vpc-1'),
    attrs: { ingress: [{ protocol: 'tcp', port: '22', cidr: ingressCidr }] },
  });
  const bucket: ResourceInput = { id: 'arn:aws:s3:::acme-assets', provider: 'aws', type: 'aws.s3.bucket', name: 'acme-assets', account: ACCT, region: 'us-east-1', tags: { team: 'web' } };

  it('records the first collection of a source as a silent baseline', async () => {
    inv.state.resources = [
      { id: arn('vpc', 'vpc-1'), provider: 'aws', type: 'aws.vpc', name: 'main', account: ACCT, region: 'us-east-1', aliases: ['vpc-1'] },
      { id: arn('subnet', 'subnet-a'), provider: 'aws', type: 'aws.subnet', name: 'app-a', vpc: 'vpc-1', zone: 'us-east-1a', aliases: ['subnet-a'] },
      instance('i-1'),
      sg('203.0.113.0/24'),
      bucket,
    ];
    inv.state.edges = [
      { from: 'i-1', to: 'arn:aws:s3:::acme-assets', kind: 'uses' },
      { from: arn('security-group', 'sg-web'), to: 'i-1', kind: 'attached' },
    ];
    const r = await collectResources(ctx(), { sources: [inv.source], now: T0 });
    expect(r).toMatchObject({ resources: 5, edges: 2, created: 0, changed: 0, deleted: 0, events: 0, edgesAdded: 2 });
    expect(r.sources).toEqual([{ id: 'inv', ok: true, resources: 5, edges: 2, baseline: true }]);
    const [status] = await ctx().db.select().from(cloudmapSources).where(eq(cloudmapSources.id, 'inv'));
    expect(status).toMatchObject({ resources: 5, edges: 2, error: null });
    expect(status!.baselineAt!.getTime()).toBe(T0);

    // The subnet's VPC alias resolved to the VPC's ARN; the instance inherits VPC and zone.
    const snap = await loadSnapshot(ctx(), null, { now: T0 });
    const i1 = snap.resources.find((x) => x.id === arn('instance', 'i-1'))!;
    expect(i1).toMatchObject({ vpc: arn('vpc', 'vpc-1'), zone: 'us-east-1a', owner: 'shop', sources: ['inv'] });
    expect(snap.edges.map((e) => `${e.from} ${e.kind} ${e.to}`).sort()).toEqual([`${arn('instance', 'i-1')} uses arn:aws:s3:::acme-assets`, `${arn('security-group', 'sg-web')} attached ${arn('instance', 'i-1')}`]);
  });

  it('turns created, changed and deleted resources into changes and change events', async () => {
    inv.state.resources = [
      ...inv.state.resources.filter((r) => r.id !== bucket.id && r.type !== 'aws.ec2.instance' && r.type !== 'aws.security-group'),
      instance('i-1', { attrs: { instanceType: 'm6i.xlarge' } }),
      instance('i-2', { tags: {} }),
      sg('0.0.0.0/0'),
    ];
    const r = await collectResources(ctx(), { sources: [inv.source], now: T0 + HOUR });
    expect(r).toMatchObject({ created: 1, changed: 2, deleted: 1, events: 4, edgesRemoved: 1 });
    expect(r.sources[0]).toEqual({ id: 'inv', ok: true, resources: 5, edges: 2 });
    const byId = new Map(r.changes.map((c: ChangeRecord) => [c.resource.id, c]));
    expect(byId.get(arn('instance', 'i-2'))!.action).toBe('created');
    expect(byId.get(bucket.id)!.action).toBe('deleted');
    expect(byId.get(arn('instance', 'i-1'))!.diff).toEqual([{ path: 'attrs.instanceType', before: 'm6i.large', after: 'm6i.xlarge' }]);
    expect(byId.get(arn('security-group', 'sg-web'))!.exposed).toBe('Ingress from 0.0.0.0/0 on port 22');

    const events = await ctx().db.select().from(changeEventsTable).where(eq(changeEventsTable.source, 'cloudmap'));
    expect(events).toHaveLength(4);
    const ev = (resource: string) => events.find((e) => e.tags?.resource_id === resource)!;
    expect(ev(arn('security-group', 'sg-web'))).toMatchObject({
      kind: 'config',
      alertType: 'error',
      title: 'Security group web changed: attrs.ingress',
      url: `http://opsvorn.test/cloud-map/catalog?resource=${encodeURIComponent(arn('security-group', 'sg-web'))}`,
      tags: expect.objectContaining({ action: 'changed', exposure: 'public', resource_type: 'aws.security-group', provider: 'aws', region: 'us-east-1', account: ACCT }),
    });
    expect(ev(arn('security-group', 'sg-web')).text).toContain('**Public exposure:** Ingress from 0.0.0.0/0 on port 22');
    expect(ev(bucket.id)).toMatchObject({ alertType: 'warning', title: 'S3 bucket acme-assets deleted' });
    expect(ev(arn('instance', 'i-1'))).toMatchObject({ alertType: 'info', env: 'prod', text: '- `attrs.instanceType`: m6i.large → m6i.xlarge' });
    expect(ev(arn('instance', 'i-2')).title).toBe('EC2 instance i-2 created');
    expect(events.every((e) => e.ts.getTime() === T0 + HOUR)).toBe(true);

    const stored = await ctx().db.select().from(cloudResourceChanges);
    expect(stored.map((c) => c.action).sort()).toEqual(['changed', 'changed', 'created', 'deleted']);
    const [gone] = await ctx().db.select().from(cloudResources).where(eq(cloudResources.id, bucket.id));
    expect(gone!.deletedAt!.getTime()).toBe(T0 + HOUR);
  });

  it('shows the catalog as it was at a past time', async () => {
    const now = T0 + 2 * HOUR;
    const before = await loadSnapshot(ctx(), T0 + HOUR / 2, { now });
    expect(before.resources.map((r) => r.name).sort()).toEqual(['acme-assets', 'app-a', 'i-1', 'main', 'web']);
    expect(before.resources.find((r) => r.name === 'i-1')!.attrs.instanceType).toBe('m6i.large');
    expect(before.edges.some((e) => e.to === bucket.id)).toBe(true);
    const after = await loadSnapshot(ctx(), null, { now });
    expect(after.resources.map((r) => r.name).sort()).toEqual(['app-a', 'i-1', 'i-2', 'main', 'web']);
    expect(after.resources.find((r) => r.name === 'i-1')!.attrs.instanceType).toBe('m6i.xlarge');
    expect(after.edges.some((e) => e.to === bucket.id)).toBe(false);
    // Deleted resources stay readable as tombstones.
    const all = await loadSnapshot(ctx(), null, { now, deleted: true });
    expect(all.resources.find((r) => r.id === bucket.id)!.deletedAt).not.toBeNull();
    // Before the first collection there was nothing.
    expect((await loadSnapshot(ctx(), T0 - HOUR, { now })).resources).toEqual([]);
  });

  it('keeps what a failing source reported', async () => {
    inv.state.fail = 'AccessDenied: not authorized';
    const r = await collectResources(ctx(), { sources: [inv.source], now: T0 + 2 * HOUR });
    expect(r.sources).toEqual([{ id: 'inv', ok: false, resources: 0, edges: 0, error: 'AccessDenied: not authorized' }]);
    expect(r).toMatchObject({ created: 0, changed: 0, deleted: 0, edgesRemoved: 0 });
    expect((await loadSnapshot(ctx(), null, { now: T0 + 2 * HOUR })).resources).toHaveLength(5);
    const [status] = await ctx().db.select().from(cloudmapSources).where(eq(cloudmapSources.id, 'inv'));
    expect(status).toMatchObject({ error: 'AccessDenied: not authorized', resources: 5 });
    expect(status!.lastOkAt!.getTime()).toBe(T0 + HOUR);
    expect(status!.lastRunAt!.getTime()).toBe(T0 + 2 * HOUR);
    inv.state.fail = null;
  });

  it('leaves the sources a partial collection skips alone, and keeps edges to their resources', async () => {
    const other = fake('other', { priority: 30 });
    other.state.resources = [{ id: 'host:db-1', provider: 'onprem', type: 'host', name: 'db-1' }];
    other.state.edges = [{ from: 'i-2', to: 'host:db-1', kind: 'uses' }];
    // Both together: the edge from inv's instance to other's host resolves.
    let r = await collectResources(ctx(), { sources: [inv.source, other.source], now: T0 + 3 * HOUR });
    expect(r.sources.find((s) => s.id === 'other')!.baseline).toBe(true);
    expect(r.created).toBe(0);
    const edgeTo = async (id: string, now: number) => (await loadSnapshot(ctx(), null, { now })).edges.filter((e) => e.to === id);
    expect(await edgeTo('host:db-1', T0 + 3 * HOUR)).toHaveLength(1);

    // Only inv: other's host is kept, and so is its edge.
    r = await collectResources(ctx(), { sources: [inv.source], now: T0 + 4 * HOUR });
    expect(r.deleted).toBe(0);
    expect(await edgeTo('host:db-1', T0 + 4 * HOUR)).toHaveLength(1);

    // other fails: same.
    other.state.fail = 'timeout';
    r = await collectResources(ctx(), { sources: [inv.source, other.source], now: T0 + 5 * HOUR });
    expect(r.deleted).toBe(0);
    expect(await edgeTo('host:db-1', T0 + 5 * HOUR)).toHaveLength(1);

    // other stops reporting it: deleted, edge closed.
    other.state.fail = null;
    other.state.resources = [{ id: 'host:db-2', provider: 'onprem', type: 'host', name: 'db-2' }];
    other.state.edges = [];
    r = await collectResources(ctx(), { sources: [inv.source, other.source], now: T0 + 6 * HOUR });
    expect(r.changes.map((c) => [c.resource.name, c.action]).sort()).toEqual([
      ['db-1', 'deleted'],
      ['db-2', 'created'],
    ]);
    expect(await edgeTo('host:db-1', T0 + 6 * HOUR)).toHaveLength(0);
  });

  it('records nothing for short-lived resources, derived-only resources and baseline merges', async () => {
    const pods = fake('pods', { priority: 30 });
    const traces = fake('traces', { priority: 60, derived: true });
    const late = fake('late', { priority: 15 });
    pods.state.resources = [{ id: 'k8s:pod:shop/web-1', provider: 'k8s', type: 'k8s.pod', name: 'web-1' }];
    traces.state.resources = [{ id: 'apm:service:web', provider: 'apm', type: 'apm.service', name: 'web' }];
    const all = [inv.source, pods.source, traces.source];
    await collectResources(ctx(), { sources: all, now: T0 + 7 * HOUR });

    pods.state.resources.push({ id: 'k8s:pod:shop/web-2', provider: 'k8s', type: 'k8s.pod', name: 'web-2' });
    traces.state.resources.push({ id: 'apm:service:api', provider: 'apm', type: 'apm.service', name: 'api' });
    let r = await collectResources(ctx(), { sources: all, now: T0 + 8 * HOUR });
    expect(r.resources).toBeGreaterThan(5);
    expect(r.changes).toEqual([]);

    // A new source reporting more about a known instance (shared alias) on its first run: silent.
    late.state.resources = [{ id: 'cmdb:i-1', provider: 'aws', type: 'aws.ec2.instance', aliases: ['i-1'], tags: { costcenter: 'cc-42' } }];
    r = await collectResources(ctx(), { sources: [...all, late.source], now: T0 + 9 * HOUR });
    expect(r.changes).toEqual([]);
    const [i1] = await ctx().db.select().from(cloudResources).where(eq(cloudResources.id, arn('instance', 'i-1')));
    expect(i1!.tags).toMatchObject({ costcenter: 'cc-42', team: 'shop' });
    expect(i1!.sources).toEqual(['late', 'inv']);

    // Its next change is a change like any other.
    late.state.resources[0]!.tags = { costcenter: 'cc-43' };
    r = await collectResources(ctx(), { sources: [...all, late.source], now: T0 + 10 * HOUR });
    expect(r.changes.map((c) => [c.resource.id, c.action, c.diff])).toEqual([[arn('instance', 'i-1'), 'changed', [{ path: 'tags.costcenter', before: 'cc-42', after: 'cc-43' }]]]);
  });

  it('keeps the id of a known resource that another source starts reporting, and merges without deleting', async () => {
    const agent = fake('agent', { priority: 50 });
    agent.state.resources = [
      { id: 'host:web-9', provider: 'onprem', type: 'host', name: 'web-9' },
      { id: 'host:web-10', provider: 'onprem', type: 'host', name: 'web-10' },
    ];
    const both = [inv.source, agent.source];
    await collectResources(ctx(), { sources: both, now: T0 + 11 * HOUR });

    // The instance starts reporting the host name of an agent's host: they are one resource now.
    inv.state.resources = inv.state.resources.map((x) => (x.id === arn('instance', 'i-2') ? { ...x, aliases: ['i-2', 'host:web-9'] } : x));
    // A new, higher-priority instance is the other host: the stored id is kept.
    inv.state.resources.push(instance('i-3', { aliases: ['i-3', 'host:web-10'] }));
    const r = await collectResources(ctx(), { sources: both, now: T0 + 12 * HOUR });
    expect(r.changes.map((c) => [c.resource.id, c.action, c.diff.map((d) => d.path)])).toEqual([
      ['host:web-10', 'changed', ['provider', 'type', 'name', 'account', 'region', 'subnet', 'owner', 'tags.env', 'tags.team', 'attrs.instanceType']],
    ]);
    const snap = await loadSnapshot(ctx(), null, { now: T0 + 12 * HOUR });
    const by = new Map(snap.resources.map((x) => [x.id, x]));
    expect(by.has('host:web-9')).toBe(false);
    expect(by.get(arn('instance', 'i-2'))).toMatchObject({ aliases: ['host:web-9', 'i-2'], sources: ['inv', 'agent'] });
    expect(by.get('host:web-10')).toMatchObject({ type: 'aws.ec2.instance', name: 'i-3', aliases: [arn('instance', 'i-3'), 'i-3'], sources: ['inv', 'agent'] });
    expect(by.has(arn('instance', 'i-3'))).toBe(false);
    // Stable on the next collection, and edges use the kept id.
    inv.state.edges.push({ from: 'i-3', to: 'i-2', kind: 'uses' });
    const again = await collectResources(ctx(), { sources: both, now: T0 + 13 * HOUR });
    expect(again.changes).toEqual([]);
    const edges = (await loadSnapshot(ctx(), null, { now: T0 + 13 * HOUR })).edges.map((e) => `${e.from} ${e.kind} ${e.to}`);
    expect(edges).toContain(`host:web-10 uses ${arn('instance', 'i-2')}`);
  });
});

describe('change events', () => {
  it('sends exposures first and sums up past the cap', () => {
    const change = (i: number, exposed: string | null = null): ChangeRecord => ({
      resource: { id: `r-${String(i).padStart(3, '0')}`, provider: 'aws', type: 'aws.ec2.instance', name: `r-${i}`, account: null, region: null, zone: null, vpc: null, subnet: null, cluster: null, namespace: null, parentId: null, service: null, owner: null, tags: {}, attrs: {}, aliases: [], sources: ['inv'] },
      action: 'created',
      diff: [],
      exposed,
    });
    const list = [...Array.from({ length: MAX_CHANGE_EVENTS + 4 }, (_, i) => change(i)), change(999, 'Public IP 198.51.100.7')];
    const events = changeEvents(list, 1_700_000_000_000, 'http://opsvorn.test/');
    expect(events).toHaveLength(MAX_CHANGE_EVENTS + 1);
    expect(events[0]).toMatchObject({ title: 'EC2 instance r-999 created', alertType: 'error', tags: expect.objectContaining({ exposure: 'public' }) });
    expect(events.at(-1)).toMatchObject({ title: '5 more infrastructure changes', url: 'http://opsvorn.test/cloud-map/changes', tags: { action: 'summary' } });
  });
});

describe('the service-to-infrastructure join from span resource attributes', () => {
  it('places services on deployments, pods and the cloud instances they run on', async () => {
    const now = Date.now();
    const pod = {
      'k8s.cluster.name': 'shop-prod',
      'k8s.namespace.name': 'shop',
      'k8s.deployment.name': 'checkout',
      'k8s.pod.name': 'checkout-7d9f-x2k',
      'k8s.node.name': 'ip-10-0-1-5',
      'cloud.provider': 'aws',
      'cloud.region': 'us-east-1',
      'cloud.availability_zone': 'us-east-1a',
      'cloud.account.id': ACCT,
    };
    const traceId = newTraceId();
    const root = newSpanId();
    const client = newSpanId();
    const startUs = (now - 60_000) * 1000;
    await writeSpans(ctx(), [
      span({ traceId, spanId: root, service: 'checkout', kind: 'server', name: 'POST /orders', startUs, host: 'ip-10-0-1-5', resourceAttributes: pod }),
      span({ traceId, spanId: client, parentSpanId: root, service: 'checkout', kind: 'client', name: 'POST /charge', startUs: startUs + 100, host: 'ip-10-0-1-5', resourceAttributes: pod }),
      span({ traceId, spanId: newSpanId(), parentSpanId: client, service: 'payments', kind: 'server', name: 'POST /charge', startUs: startUs + 200, host: 'payments-vm-1' }),
    ]);
    // The cloud inventory knows the node as an EC2 instance (alias host:<name>).
    const nodes = fake('nodes');
    nodes.state.resources = [instance('i-node', { name: 'ip-10-0-1-5', aliases: ['i-node', 'host:ip-10-0-1-5'], tags: { team: 'platform' } })];
    await collectResources(ctx(), { sources: [nodes.source, apmSource], now });

    const snap = await loadSnapshot(ctx(), null, { now });
    const ids = new Set(snap.resources.map((r) => r.id));
    for (const id of ['apm:service:checkout', 'apm:service:payments', 'k8s:cluster:shop-prod', 'k8s:ns:shop-prod/shop', 'k8s:deploy:shop-prod/shop/checkout', 'k8s:pod:shop-prod/shop/checkout-7d9f-x2k', 'host:payments-vm-1']) {
      expect(ids.has(id), id).toBe(true);
    }
    // host:ip-10-0-1-5 is the EC2 instance.
    expect(ids.has('host:ip-10-0-1-5')).toBe(false);
    const node = snap.resources.find((r) => r.id === arn('instance', 'i-node'))!;
    expect(node.sources).toEqual(['nodes', 'apm']);
    const edges = snap.edges.map((e) => `${e.from} ${e.kind} ${e.to}`);
    expect(edges).toEqual(
      expect.arrayContaining([
        'apm:service:checkout calls apm:service:payments',
        'apm:service:checkout runs_on k8s:deploy:shop-prod/shop/checkout',
        'k8s:deploy:shop-prod/shop/checkout runs_on k8s:pod:shop-prod/shop/checkout-7d9f-x2k',
        `k8s:pod:shop-prod/shop/checkout-7d9f-x2k runs_on ${arn('instance', 'i-node')}`,
        'apm:service:payments runs_on host:payments-vm-1',
      ]),
    );
    // The pod takes the node's subnet; the deployment and service take what their pods share.
    const by = new Map(snap.resources.map((r) => [r.id, r]));
    expect(by.get('k8s:pod:shop-prod/shop/checkout-7d9f-x2k')).toMatchObject({ subnet: arn('subnet', 'subnet-a'), zone: 'us-east-1a', region: 'us-east-1', account: ACCT, cluster: 'k8s:cluster:shop-prod', namespace: 'k8s:ns:shop-prod/shop', service: 'checkout' });
    expect(by.get('apm:service:checkout')).toMatchObject({ subnet: arn('subnet', 'subnet-a'), region: 'us-east-1' });

    // The service view of checkout: its callee, its deployment, pod and node.
    const g = serviceGraph(snap.resources, snap.edges, 'checkout');
    expect(g.resources.map((r) => r.id).sort()).toEqual(
      ['apm:service:checkout', 'apm:service:payments', 'host:payments-vm-1', 'k8s:deploy:shop-prod/shop/checkout', 'k8s:pod:shop-prod/shop/checkout-7d9f-x2k', arn('instance', 'i-node')].sort(),
    );
  });
});
