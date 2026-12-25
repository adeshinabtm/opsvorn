// The cloud map HTTP API: uploaded inventories, the catalog, map views and past snapshots, change
// paging, exports, estimates, impact, saved diagrams, the alert rules end to end and RBAC.
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { alerts, serviceDefinitions } from '../src/db/schema';
import type {
  CloudChange,
  CloudMapRule,
  CollectSummary,
  EdgeInput,
  EstimateResponse,
  ImpactResponse,
  MapResponse,
  ResourceDetailResponse,
  ResourceInput,
  ResourceListResponse,
  RuleHit,
  SavedDiagram,
} from '../src/shared/cloudmap';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import { bootIntake, type Harness } from './intake-helpers';

let h: Harness;
let viewer: string;
let responder: string;
let serviceId: string;
let fixtureId: string;
/** When the first upload was collected (a past snapshot once the second one is in). */
let firstAt: string;
/** When the second upload was collected (every change of the test has this time). */
let secondAt: string;

const ACCT = 'acct-prod';
const TAGS = { team: 'platform', env: 'prod' };
const aws = (id: string, type: string, name: string, over: Partial<ResourceInput> = {}): ResourceInput => ({
  id,
  provider: 'aws',
  type,
  name,
  account: ACCT,
  region: 'us-east-1',
  tags: TAGS,
  ...over,
});

/** Stage 1, then stage 2: the security group opens SSH to the world, the database gets its env tag, a batch instance appears and the logs bucket goes. */
function inventory(stage: 1 | 2): { resources: ResourceInput[]; edges: EdgeInput[] } {
  const net = { vpc: 'vpc-1', subnet: 'subnet-a', zone: 'us-east-1a' };
  const ingress = [{ cidr: '10.0.0.0/8', port: 22 }, ...(stage === 2 ? [{ cidr: '0.0.0.0/0', port: 22 }] : [])];
  const resources: ResourceInput[] = [
    { id: ACCT, provider: 'aws', type: 'aws.account', name: 'prod', tags: TAGS },
    aws('vpc-1', 'aws.vpc', 'main'),
    aws('subnet-a', 'aws.subnet', 'private-a', { vpc: 'vpc-1', zone: 'us-east-1a' }),
    aws('sg-web', 'aws.security-group', 'web', { vpc: 'vpc-1', attrs: { ingress } }),
    aws('i-web-1', 'aws.ec2.instance', 'web-1', { ...net, service: 'checkout', tags: { team: 'payments', env: 'prod' }, attrs: { instanceType: 'm6i.large', privateIp: '10.0.1.10' } }),
    aws('db-1', 'aws.rds.instance', 'payments-db', { ...net, tags: stage === 2 ? { team: 'payments', env: 'prod' } : { team: 'payments' }, attrs: { engine: 'postgres' } }),
    ...[1, 2, 3, 4].map((i) => aws(`fn-${i}`, 'aws.lambda.function', `resize-${i}`)),
  ];
  if (stage === 1) resources.push(aws('bucket-logs', 'aws.s3.bucket', 'logs', { tags: {} }));
  else resources.push(aws('i-batch-1', 'aws.ec2.instance', 'batch-1', { ...net, service: 'batch', tags: {} }));
  return { resources, edges: [{ from: 'i-web-1', to: 'db-1', kind: 'uses' }] };
}

const qs = (params: Record<string, string | number | boolean | string[]>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) for (const x of Array.isArray(v) ? v : [v]) s.append(k, String(x));
  return `?${s.toString()}`;
};
const status = async (method: string, path: string, body?: unknown, cookie?: string) => (await h.apiRaw(method, path, body, cookie)).statusCode;
const error = async (method: string, path: string, body?: unknown) => {
  const res = await h.apiRaw(method, path, body);
  return { status: res.statusCode, error: String((res.json() as { error?: string }).error ?? '') };
};
const map = (params: Record<string, string | number | boolean | string[]>) => h.api<MapResponse>('GET', `/cloud-map/map${qs(params)}`);
const nodeOf = (m: MapResponse, resourceId: string) => m.layout.nodes.find((n) => n.resourceId === resourceId);

beforeAll(async () => {
  h = await bootIntake();
  viewer = (await h.addUser('Vic', 'viewer')).cookie;
  responder = (await h.addUser('Rae', 'responder')).cookie;
  serviceId = (await h.api<{ id: string }>('POST', '/services', { name: 'Platform' })).id;
  await h.opsvorn.ctx.db.insert(serviceDefinitions).values({ service: 'checkout', team: 'payments', oncallServiceId: serviceId });
});
afterAll(async () => {
  await h?.close();
});

describe('uploaded inventories', () => {
  it('validates the inventory and the name', async () => {
    expect(await error('POST', '/cloud-map/fixtures', { name: 'bad', data: { resources: [{ id: 'x', name: 'x' }] } })).toEqual({
      status: 400,
      error: 'Invalid inventory: resources[0]: needs an id, a provider and a type',
    });
    const dupe = await error('POST', '/cloud-map/fixtures', { name: 'bad', data: { resources: [aws('a', 'aws.vpc', 'a'), aws('a', 'aws.vpc', 'b')] } });
    expect(dupe).toEqual({ status: 400, error: 'Invalid inventory: resources[1]: duplicate id a' });
    const edge = await error('POST', '/cloud-map/fixtures', { name: 'bad', data: { resources: [aws('a', 'aws.vpc', 'a')], edges: [{ from: 'a', to: 'b', kind: 'likes' }] } });
    expect(edge.status).toBe(400);
    expect(edge.error).toMatch(/^Invalid inventory: edges\[0\]: needs from, to and a kind/);
    expect(await status('POST', '/cloud-map/fixtures', { name: '', data: { resources: [] } })).toBe(400);
  });

  it('collects an upload as a silent baseline', async () => {
    const res = await h.apiRaw('POST', '/cloud-map/fixtures', { name: 'prod', data: inventory(1) });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { id: string; collected: CollectSummary };
    fixtureId = body.id;
    firstAt = body.collected.at;
    expect(body.collected).toMatchObject({ resources: 11, created: 0, changed: 0, deleted: 0, sources: [{ id: 'fixtures', ok: true, resources: 11, baseline: true }] });
    expect(await error('POST', '/cloud-map/fixtures', { name: 'prod', data: inventory(1) })).toEqual({ status: 400, error: 'An inventory named "prod" already exists' });

    const list = await h.api<{ fixtures: Array<{ id: string; name: string; resources: number; enabled: boolean }> }>('GET', '/cloud-map/fixtures', undefined, viewer);
    expect(list.fixtures).toEqual([expect.objectContaining({ id: fixtureId, name: 'prod', resources: 11, enabled: true })]);
    expect(list.fixtures[0]).not.toHaveProperty('data');
    const one = await h.api<{ data: { resources: unknown[] } }>('GET', `/cloud-map/fixtures/${fixtureId}`);
    expect(one.data.resources).toHaveLength(11);

    const summary = await h.api<{ resources: number; untagged: number; sources: Array<{ id: string; resources: number; baselineAt: string | null }> }>('GET', '/cloud-map/summary', undefined, viewer);
    expect(summary.resources).toBe(11);
    // Untagged means no tags at all (the rule below checks for specific ones).
    expect(summary.untagged).toBe(1);
    expect(summary.sources.find((s) => s.id === 'fixtures')).toMatchObject({ resources: 11, baselineAt: firstAt });
  });
});

describe('rules', () => {
  const rules: Record<'untagged' | 'exposure' | 'unmanaged', CloudMapRule> = {} as never;
  const alertsOf = (ruleId: string) =>
    h.opsvorn.ctx.db
      .select({ dedupKey: alerts.dedupKey, status: alerts.status, summary: alerts.summary, meta: alerts.meta })
      .from(alerts)
      .where(and(eq(alerts.serviceId, serviceId), eq(alerts.source, 'cloudmap')))
      .then((list) => list.filter((a) => a.dedupKey.startsWith(`cloudmap:${ruleId}:`)).sort((a, b) => (a.dedupKey < b.dedupKey ? -1 : 1)));

  it('validates rules and their targets', async () => {
    expect(await error('POST', '/cloud-map/rules', { name: 'x', kind: 'untagged', serviceId: '00000000-0000-4000-8000-000000000000' })).toEqual({ status: 400, error: 'Unknown on-call service' });
    expect(await error('POST', '/cloud-map/rules', { name: 'x', kind: 'untagged', channelIds: ['00000000-0000-4000-8000-000000000000'] })).toEqual({ status: 400, error: 'Unknown notification channel' });
    expect(await status('POST', '/cloud-map/rules', { name: 'x', kind: 'too_big' })).toBe(400);
    expect(await status('POST', '/cloud-map/rules', { name: 'x', kind: 'untagged', config: { colour: 'red' } })).toBe(400);
    expect(await status('POST', '/cloud-map/rules', { name: 'x', kind: 'unmanaged_change', config: { windowMinutes: 5000 } })).toBe(400);
  });

  it('pages for untagged resources', async () => {
    rules.untagged = await h.api<CloudMapRule>('POST', '/cloud-map/rules', { name: 'Tags', kind: 'untagged', serviceId, severity: 'low' }, responder);
    rules.exposure = await h.api<CloudMapRule>('POST', '/cloud-map/rules', { name: 'Exposure', kind: 'public_exposure', serviceId, severity: 'critical' }, responder);
    rules.unmanaged = await h.api<CloudMapRule>('POST', '/cloud-map/rules', { name: 'Outside CI', kind: 'unmanaged_change', serviceId, config: { windowMinutes: 0 } }, responder);
    expect(rules.untagged).toMatchObject({ enabled: true, kind: 'untagged', serviceId, channelIds: [], severity: 'low', violations: 0, lastRunAt: null });

    const run = await h.api<{ fired: number; rule: CloudMapRule }>('POST', `/cloud-map/rules/${rules.untagged.id}/run`, undefined, responder);
    expect(run.fired).toBe(2);
    expect(run.rule).toMatchObject({ violations: 2 });
    expect(run.rule.lastFiredAt).not.toBeNull();
    const raised = await alertsOf(rules.untagged.id);
    expect(raised.map((a) => [a.dedupKey, a.status])).toEqual([
      [`cloudmap:${rules.untagged.id}:bucket-logs`, 'triggered'],
      [`cloudmap:${rules.untagged.id}:db-1`, 'triggered'],
    ]);
    expect(raised[1]!.summary).toBe('Missing required tags: RDS instance payments-db');
    expect(raised[1]!.meta).toEqual({ resource: 'db-1', rule: rules.untagged.id, kind: 'untagged' });
    // Still violating: no second page.
    expect((await h.api<{ fired: number }>('POST', `/cloud-map/rules/${rules.untagged.id}/run`, undefined, responder)).fired).toBe(0);
  });

  it('records the next upload as changes', async () => {
    const res = await h.api<{ ok: boolean; collected: CollectSummary }>('PATCH', `/cloud-map/fixtures/${fixtureId}`, { data: inventory(2) });
    expect(res.collected).toMatchObject({ resources: 11, created: 1, changed: 2, deleted: 1 });
    secondAt = res.collected.at;
    const changes = await h.api<{ changes: CloudChange[]; next: string | null }>('GET', '/cloud-map/changes', undefined, viewer);
    expect(changes.changes.map((c) => [c.resourceId, c.action, c.at])).toEqual([
      ['bucket-logs', 'deleted', secondAt],
      ['db-1', 'changed', secondAt],
      ['i-batch-1', 'created', secondAt],
      ['sg-web', 'changed', secondAt],
    ]);
    expect(changes.changes.find((c) => c.resourceId === 'sg-web')!.diff).toEqual([
      { path: 'attrs.ingress', before: [{ cidr: '10.0.0.0/8', port: 22 }], after: [{ cidr: '10.0.0.0/8', port: 22 }, { cidr: '0.0.0.0/0', port: 22 }] },
    ]);
    expect(changes.next).toBeNull();
  });

  it('pages changes that share a collection time', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const res: { changes: CloudChange[]; next: string | null } = await h.api('GET', `/cloud-map/changes${qs({ limit: 3, ...(cursor ? { cursor } : {}) })}`);
      seen.push(...res.changes.map((c) => c.resourceId));
      cursor = res.next;
      if (!cursor) break;
    }
    expect(seen).toEqual(['bucket-logs', 'db-1', 'i-batch-1', 'sg-web']);
    expect(await status('GET', `/cloud-map/changes${qs({ cursor: 'yesterday' })}`)).toBe(400);
    const filtered = await h.api<{ changes: CloudChange[] }>('GET', `/cloud-map/changes${qs({ action: 'created,deleted', resource: 'i-batch-1' })}`);
    expect(filtered.changes.map((c) => c.resourceId)).toEqual(['i-batch-1']);
  });

  it('resolves untagged alerts once the resource is tagged or gone', async () => {
    const run = await h.api<{ fired: number; rule: CloudMapRule }>('POST', `/cloud-map/rules/${rules.untagged.id}/run`, undefined, responder);
    expect(run.fired).toBe(1);
    expect(run.rule.violations).toBe(1);
    expect((await alertsOf(rules.untagged.id)).map((a) => [a.dedupKey, a.status])).toEqual([
      [`cloudmap:${rules.untagged.id}:bucket-logs`, 'resolved'],
      [`cloudmap:${rules.untagged.id}:db-1`, 'resolved'],
      [`cloudmap:${rules.untagged.id}:i-batch-1`, 'triggered'],
    ]);
  });

  it('pages when public exposure turns on, once', async () => {
    const test = await h.api<{ hits: RuleHit[] }>('POST', `/cloud-map/rules/${rules.exposure.id}/test`, undefined, responder);
    expect(test.hits).toEqual([{ resourceId: 'sg-web', name: 'web', type: 'aws.security-group', reason: 'Security group web became reachable from the internet: Ingress from 0.0.0.0/0 on port 22' }]);
    expect(await alertsOf(rules.exposure.id)).toEqual([]);
    expect((await h.api<{ fired: number }>('POST', `/cloud-map/rules/${rules.exposure.id}/run`, undefined, responder)).fired).toBe(1);
    expect((await h.api<{ fired: number }>('POST', `/cloud-map/rules/${rules.exposure.id}/run`, undefined, responder)).fired).toBe(0);
    const raised = await alertsOf(rules.exposure.id);
    expect(raised.map((a) => [a.dedupKey, a.status, a.summary])).toEqual([[`cloudmap:${rules.exposure.id}:sg-web`, 'triggered', 'Public exposure turned on: Security group web']]);
  });

  it('skips changes explained by a deployment of the same service', async () => {
    // The batch instance came with a deployment of batch; nothing explains the deleted bucket.
    await writeChangeEvent(h.opsvorn.ctx, { ts: Date.parse(secondAt), kind: 'deployment', title: 'Deployed batch 2.4.0', service: 'batch', version: '2.4.0', source: 'github' });
    const preview = await h.api<{ hits: RuleHit[] }>('POST', '/cloud-map/rules/preview', { name: 'draft', kind: 'unmanaged_change', config: { windowMinutes: 0 } }, responder);
    expect(preview.hits.map((x) => x.resourceId)).toEqual(['bucket-logs']);
    expect(preview.hits[0]!.reason).toBe(`S3 bucket logs deleted at ${secondAt.slice(0, 16).replace('T', ' ')} UTC with no deployment or CI event within 0 minutes`);
    expect((await h.api<{ fired: number }>('POST', `/cloud-map/rules/${rules.unmanaged.id}/run`, undefined, responder)).fired).toBe(1);
    expect((await h.api<{ fired: number }>('POST', `/cloud-map/rules/${rules.unmanaged.id}/run`, undefined, responder)).fired).toBe(0);
    expect((await alertsOf(rules.unmanaged.id)).map((a) => a.dedupKey)).toEqual([`cloudmap:${rules.unmanaged.id}:bucket-logs`]);
    const scoped = await h.api<{ hits: RuleHit[] }>('POST', '/cloud-map/rules/preview', { name: 'draft', kind: 'unmanaged_change', config: { windowMinutes: 0, scope: { types: ['aws.ec2.instance'] } } }, responder);
    expect(scoped.hits).toEqual([]);
    const required = await h.api<{ hits: RuleHit[] }>('POST', '/cloud-map/rules/preview', { name: 'draft', kind: 'untagged', config: { requiredTags: ['cost-center'] } }, responder);
    expect(required.hits).toHaveLength(11);
  });

  it('starts a rule over when its kind changes', async () => {
    const patched = await h.api<CloudMapRule>('PATCH', `/cloud-map/rules/${rules.untagged.id}`, { kind: 'public_exposure', name: 'Exposure 2' }, responder);
    expect(patched).toMatchObject({ kind: 'public_exposure', name: 'Exposure 2', violations: 0 });
    expect((await h.api<{ rules: CloudMapRule[] }>('GET', '/cloud-map/rules', undefined, viewer)).rules.map((r) => r.name)).toEqual(['Exposure', 'Exposure 2', 'Outside CI']);
    expect(await status('DELETE', `/cloud-map/rules/${rules.untagged.id}`, undefined, viewer)).toBe(403);
    expect(await h.api('DELETE', `/cloud-map/rules/${rules.untagged.id}`, undefined, responder)).toEqual({ ok: true });
    expect(await error('GET', `/cloud-map/rules/${rules.untagged.id}`)).toEqual({ status: 404, error: 'Rule not found' });
  });
});

describe('catalog', () => {
  it('lists and filters resources', async () => {
    const all = await h.api<ResourceListResponse>('GET', '/cloud-map/resources', undefined, viewer);
    expect(all.total).toBe(11);
    expect(all.untagged).toBe(1);
    expect(all.facets.type.find((f) => f.value === 'aws.ec2.instance')).toEqual({ value: 'aws.ec2.instance', label: 'EC2 instance', count: 2 });
    const ids = async (params: Record<string, string | number | boolean | string[]>) =>
      (await h.api<ResourceListResponse>('GET', `/cloud-map/resources${qs(params)}`)).resources.map((r) => r.id).sort();
    expect(await ids({ type: 'aws.ec2.instance' })).toEqual(['i-batch-1', 'i-web-1']);
    expect(await ids({ tag: 'team:payments' })).toEqual(['db-1', 'i-web-1']);
    expect(await ids({ untagged: true })).toEqual(['i-batch-1']);
    expect(await ids({ noOwner: true })).toEqual(['i-batch-1']);
    expect(await ids({ q: 'payments-db' })).toEqual(['db-1']);
    expect(await ids({ q: '10.0.1.10' })).toEqual(['i-web-1']);
    expect(await ids({ deleted: true, type: 'aws.s3.bucket' })).toEqual(['bucket-logs']);
    expect(await ids({ at: firstAt, type: 'aws.s3.bucket,aws.ec2.instance' })).toEqual(['bucket-logs', 'i-web-1']);
    expect(await status('GET', `/cloud-map/resources${qs({ at: 'last tuesday' })}`)).toBe(400);
    expect(await status('GET', `/cloud-map/resources${qs({ limit: 0 })}`)).toBe(400);
  });

  it('shows a resource with its relations, changes, findings and owner', async () => {
    const sg = await h.api<ResourceDetailResponse>('GET', `/cloud-map/resource${qs({ id: 'sg-web' })}`, undefined, viewer);
    expect(sg.resource).toMatchObject({ id: 'sg-web', name: 'web', vpc: 'vpc-1' });
    expect(sg.changes.map((c) => c.action)).toEqual(['changed']);
    expect(sg.security?.severity).toBe('high');
    expect(sg.security?.findings[0]?.title).toBe('Reachable from the internet: Ingress from 0.0.0.0/0 on port 22');
    expect(sg.related).toContainEqual({ kind: 'contains', direction: 'in', resource: { id: 'vpc-1', name: 'main', type: 'aws.vpc', provider: 'aws' } });
    const web = await h.api<ResourceDetailResponse>('GET', `/cloud-map/resource${qs({ id: 'i-web-1' })}`);
    expect(web.owner).toMatchObject({ team: 'payments', source: 'tag', oncallServiceId: serviceId });
    expect(web.related).toContainEqual({ kind: 'uses', direction: 'out', resource: { id: 'db-1', name: 'payments-db', type: 'aws.rds.instance', provider: 'aws' } });
    expect(await error('GET', `/cloud-map/resource${qs({ id: 'nope' })}`)).toEqual({ status: 404, error: 'Resource not found' });
    expect(await status('GET', '/cloud-map/resource')).toBe(400);
  });

  it('estimates drawn and existing resources', async () => {
    const est = await h.api<EstimateResponse>(
      'POST',
      '/cloud-map/estimate/evaluate',
      {
        resourceIds: ['i-web-1', 'db-1', 'nope'],
        planned: [
          { id: 'p1', type: 'aws.nat-gateway', name: 'nat', x: 0, y: 0 },
          { id: 'p2', type: 'acme.widget', name: 'widget', x: 0, y: 0, monthly: 10 },
          { id: 'p3', type: 'acme.gadget', name: 'gadget', x: 0, y: 0 },
        ],
      },
      viewer,
    );
    expect(est.currency).toBe('USD');
    expect(est.total).toBe(563);
    expect(est.lines.map((l) => [l.id, l.monthly, l.basis])).toEqual([
      ['db-1', 380, 'list'],
      ['i-web-1', 140, 'list'],
      ['p1', 33, 'list'],
      ['p2', 10, 'override'],
      ['p3', 0, 'unknown'],
    ]);
  });

  it('tells what a removal would affect and who gets paged', async () => {
    const db = await h.api<ImpactResponse>('GET', `/cloud-map/impact${qs({ id: 'db-1' })}`, undefined, viewer);
    expect(db.affected.map((a) => [a.id, a.depth, a.via])).toEqual([['i-web-1', 1, 'uses']]);
    expect(db.services).toEqual(['checkout']);
    expect(db.oncall).toEqual([{ id: serviceId, name: 'Platform' }]);
    const vpc = await h.api<ImpactResponse>('GET', `/cloud-map/impact${qs({ id: 'vpc-1' })}`);
    expect(vpc.affected.map((a) => a.id).sort()).toEqual(['db-1', 'i-batch-1', 'i-web-1', 'sg-web', 'subnet-a']);
    expect(await status('GET', `/cloud-map/impact${qs({ id: 'nope' })}`)).toBe(404);
  });

  it('exports the filtered catalog as a re-importable document', async () => {
    const res = await h.apiRaw('GET', `/cloud-map/export${qs({ type: 'aws.ec2.instance,aws.rds.instance' })}`, undefined, viewer);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="opsvorn-cloud-map-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.json"$/);
    const doc = res.json() as { format: string; resources: Array<{ id: string }>; edges: EdgeInput[] };
    expect(doc.format).toBe('opsvorn.cloudmap/v1');
    expect(doc.resources.map((r) => r.id).sort()).toEqual(['db-1', 'i-batch-1', 'i-web-1']);
    expect(doc.edges).toEqual([expect.objectContaining({ from: 'i-web-1', to: 'db-1', kind: 'uses' })]);
    const copy = await h.apiRaw('POST', '/cloud-map/fixtures', { name: 'copy', enabled: false, data: doc });
    expect(copy.statusCode).toBe(201);
    expect((copy.json() as { collected: CollectSummary }).collected).toMatchObject({ created: 0, changed: 0, deleted: 0 });
  });
});

describe('maps', () => {
  it('lays out the blueprint deterministically inside its containers', async () => {
    const params = { view: 'blueprint', groupBy: 'account,region,vpc,subnet' };
    const m = await map(params);
    expect(m).toMatchObject({ view: 'blueprint', groupBy: ['account', 'region', 'vpc', 'subnet'], at: null });
    const subnet = m.layout.groups.find((g) => g.resourceId === 'subnet-a')!;
    expect(subnet).toMatchObject({ level: 'subnet', label: 'private-a' });
    expect(m.layout.groups.find((g) => g.id === subnet.parentId)).toMatchObject({ level: 'vpc', resourceId: 'vpc-1', label: 'main' });
    for (const id of ['i-web-1', 'i-batch-1', 'db-1']) {
      const n = nodeOf(m, id)!;
      expect(n.groupId).toBe(subnet.id);
      expect(n.x >= subnet.x && n.y >= subnet.y && n.x + n.w <= subnet.x + subnet.w && n.y + n.h <= subnet.y + subnet.h).toBe(true);
    }
    expect(m.layout.edges.map((e) => [e.from, e.to, e.kind])).toEqual([[nodeOf(m, 'i-web-1')!.id, nodeOf(m, 'db-1')!.id, 'uses']]);
    expect(m.resources['i-web-1']).toMatchObject({ name: 'web-1', type: 'aws.ec2.instance', service: 'checkout' });
    expect(await map(params)).toEqual(m);
  });

  it('aggregates above the cap and expands on request', async () => {
    const m = await map({ aggregateAbove: 3 });
    const agg = m.layout.nodes.find((n) => n.aggregate)!;
    expect(agg.aggregate).toEqual({ type: 'aws.lambda.function', count: 4, ids: ['fn-1', 'fn-2', 'fn-3', 'fn-4'] });
    expect(agg.label).toBe('4 Lambda functions');
    expect(m.layout.stats.aggregated).toBe(4);
    const open = await map({ aggregateAbove: 3, expand: agg.id });
    expect(open.layout.nodes.filter((n) => n.type === 'aws.lambda.function').map((n) => n.resourceId)).toEqual(['fn-1', 'fn-2', 'fn-3', 'fn-4']);
  });

  it('draws the host map, the service view, past snapshots and overlays', async () => {
    const hosts = await map({ view: 'hostmap', overlays: 'metric', metric: 'cpu' });
    expect(hosts.layout.nodes.map((n) => n.resourceId).sort()).toEqual(['i-batch-1', 'i-web-1']);
    expect(hosts.groupBy).toEqual(['tag:env', 'tag:team']);
    const svc = await map({ view: 'service', focus: 'checkout' });
    expect(svc).toMatchObject({ view: 'service', services: [], service: null });

    const past = await map({ at: firstAt, type: 'aws.s3.bucket,aws.ec2.instance' });
    expect(past.at).toBe(firstAt);
    expect(past.layout.nodes.map((n) => n.resourceId).sort()).toEqual(['bucket-logs', 'i-web-1']);

    const o = await map({ overlays: 'security,changes,cost,health', changeHours: 1 });
    expect(o.overlays.security?.['sg-web']?.severity).toBe('high');
    expect(o.overlays.changes?.['sg-web']).toEqual({ at: secondAt, action: 'changed', count: 1 });
    expect(o.overlays.changes?.['i-batch-1']?.action).toBe('created');
    expect(o.overlays.cost).toEqual({});
    expect(o.overlays.health).toBeDefined();
  });

  it('rejects bad map queries', async () => {
    expect(await error('GET', `/cloud-map/map${qs({ groupBy: 'account,colour' })}`)).toMatchObject({ status: 400, error: expect.stringMatching(/Unknown group level/) });
    expect(await error('GET', `/cloud-map/map${qs({ at: 'soon' })}`)).toMatchObject({ status: 400, error: expect.stringMatching(/Expected a time/) });
    expect(await status('GET', `/cloud-map/map${qs({ view: 'globe' })}`)).toBe(400);
    expect(await status('GET', `/cloud-map/map${qs({ aggregateAbove: 1 })}`)).toBe(400);
    expect((await map({ groupBy: 'tag:team' })).groupBy).toEqual(['tag:team']);
    expect((await map({ preset: 'availability' })).groupBy).toEqual(['provider', 'region', 'zone']);
  });
});

describe('saved diagrams', () => {
  it('creates, edits and deletes diagrams', async () => {
    const config = { view: 'blueprint', groupBy: ['account', 'vpc'], notes: [{ id: 'n1', x: 10, y: 20, text: 'Move to private subnet', resourceId: 'db-1' }] };
    expect(await status('POST', '/cloud-map/diagrams', { name: 'Payments', config }, viewer)).toBe(403);
    expect(await status('POST', '/cloud-map/diagrams', { name: 'Bad', config: { groupBy: ['colour'] } }, responder)).toBe(400);
    const created = await h.apiRaw('POST', '/cloud-map/diagrams', { name: 'Payments', config }, responder);
    expect(created.statusCode).toBe(201);
    const d = created.json() as SavedDiagram;
    expect(d.config).toEqual({ view: 'blueprint', groupBy: ['account', 'vpc'], filters: {}, overlays: [], positions: {}, notes: config.notes, planned: [], hidden: [] });
    const planned = [{ id: 'p1', type: 'aws.nat-gateway', name: 'nat-b', x: 100, y: 40 }];
    const patched = await h.api<SavedDiagram>('PATCH', `/cloud-map/diagrams/${d.id}`, { name: 'Payments v2', config: { ...d.config, planned, positions: { 'i-web-1': { x: 5, y: 6 } } } }, responder);
    expect(patched).toMatchObject({ name: 'Payments v2', config: { planned, positions: { 'i-web-1': { x: 5, y: 6 } } } });
    expect((await h.api<{ diagrams: SavedDiagram[] }>('GET', '/cloud-map/diagrams', undefined, viewer)).diagrams.map((x) => x.name)).toEqual(['Payments v2']);
    expect(await h.api('DELETE', `/cloud-map/diagrams/${d.id}`, undefined, responder)).toEqual({ ok: true });
    expect(await error('GET', `/cloud-map/diagrams/${d.id}`)).toEqual({ status: 404, error: 'Diagram not found' });
  });
});

describe('access', () => {
  it('lets viewers read, responders collect and edit rules, and only admins upload', async () => {
    for (const path of ['/cloud-map/summary', '/cloud-map/sources', '/cloud-map/resources', '/cloud-map/map', '/cloud-map/changes', '/cloud-map/timeline', '/cloud-map/rules', '/cloud-map/diagrams', '/cloud-map/fixtures']) {
      expect([path, await status('GET', path, undefined, viewer)]).toEqual([path, 200]);
    }
    expect(await status('GET', '/cloud-map/map', undefined, '')).toBe(401);
    expect(await status('POST', '/cloud-map/collect', undefined, viewer)).toBe(403);
    expect(await status('POST', '/cloud-map/rules', { name: 'x', kind: 'untagged' }, viewer)).toBe(403);
    expect(await status('POST', '/cloud-map/rules/preview', { name: 'x', kind: 'untagged' }, viewer)).toBe(403);
    expect(await status('GET', `/cloud-map/fixtures/${fixtureId}`, undefined, responder)).toBe(403);
    expect(await status('POST', '/cloud-map/fixtures', { name: 'r', data: { resources: [] } }, responder)).toBe(403);
    expect(await status('PATCH', `/cloud-map/fixtures/${fixtureId}`, { enabled: false }, responder)).toBe(403);
    expect(await status('DELETE', `/cloud-map/fixtures/${fixtureId}`, undefined, responder)).toBe(403);

    const run = await h.api<CollectSummary>('POST', '/cloud-map/collect', undefined, responder);
    expect(run.sources.find((s) => s.id === 'fixtures')).toMatchObject({ ok: true, resources: 11 });
    expect(run).toMatchObject({ created: 0, changed: 0, deleted: 0 });
  });

  it('deletes what an inventory brought when it is removed', async () => {
    const res = await h.api<{ ok: boolean; collected: CollectSummary }>('DELETE', `/cloud-map/fixtures/${fixtureId}`);
    expect(res.collected).toMatchObject({ resources: 0, deleted: 11 });
    expect((await h.api<ResourceListResponse>('GET', '/cloud-map/resources')).total).toBe(0);
    expect(await status('DELETE', `/cloud-map/fixtures/${fixtureId}`)).toBe(404);
  });
});
