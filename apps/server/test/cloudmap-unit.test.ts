// The cloud map's pure parts: validating and merging what sources report, diffs and exposure, the
// layout engine, the service view, placement inheritance and the demo inventory.
import { describe, expect, it } from 'vitest';
import { DEMO_STAGES, demoInventory } from '../scripts/demo-cloudmap';
import type { CloudEdge, CloudResource, EdgeKind, MapLayout } from '../src/shared/cloudmap';
import { LIMITS, diffResources, exposureOf, isWebExposure, mergeGraphs, normalizeEdge, normalizeResource, resourceHash, type GraphResource, type SourceGraph } from '../src/telemetry/cloudmap/graph';
import { CELL, NODE_H, NODE_W, layoutBlueprint, layoutHostMap, layoutLayered, type LayoutResource } from '../src/telemetry/cloudmap/layout';
import { inheritContainers, serviceGraph } from '../src/telemetry/cloudmap/query';

const graph = (source: string, priority: number, resources: unknown[], edges: unknown[] = []): SourceGraph => ({ source, priority, graph: { resources: resources as never, edges: edges as never } });

const gr = (over: Partial<GraphResource> = {}): GraphResource => ({
  id: 'r',
  provider: 'aws',
  type: 'aws.rds.instance',
  name: 'r',
  account: null,
  region: null,
  zone: null,
  vpc: null,
  subnet: null,
  cluster: null,
  namespace: null,
  parentId: null,
  service: null,
  owner: null,
  tags: {},
  attrs: {},
  aliases: [],
  sources: ['fixtures'],
  ...over,
});

const cr = (over: Partial<CloudResource> & Pick<CloudResource, 'id' | 'type'>): CloudResource => ({
  ...gr({ name: over.id }),
  firstSeenAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
  changedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
  ...over,
});

const ce = (from: string, to: string, kind: EdgeKind): CloudEdge => ({ from, to, kind, source: 'fixtures', attrs: {}, since: '2026-01-01T00:00:00.000Z' });

const lr = (over: Partial<LayoutResource> & Pick<LayoutResource, 'id' | 'type'>): LayoutResource => ({
  name: over.id,
  provider: 'aws',
  account: null,
  region: null,
  zone: null,
  vpc: null,
  subnet: null,
  cluster: null,
  namespace: null,
  service: null,
  owner: null,
  tags: {},
  ...over,
});

type Box = { x: number; y: number; w: number; h: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (a: Box, b: Box) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

/** Every node inside its group and the map, no two nodes or sibling groups overlapping, groups nested in their parents. */
function expectWellFormed(l: MapLayout, cells = false): void {
  const groups = new Map(l.groups.map((g) => [g.id, g]));
  const map = { x: 0, y: 0, w: l.width, h: l.height };
  for (const n of l.nodes) {
    expect(inside(n, map), `${n.id} inside the map`).toBe(true);
    if (n.groupId) expect(inside(n, groups.get(n.groupId)!), `${n.id} inside ${n.groupId}`).toBe(true);
  }
  for (let i = 0; i < l.nodes.length; i++) {
    for (let j = i + 1; j < l.nodes.length; j++) {
      const [a, b] = [l.nodes[i]!, l.nodes[j]!];
      // Hexagon cells interlock (their boxes overlap a little); their centres are a cell apart.
      if (cells) expect(Math.hypot(a.x - b.x, a.y - b.y), `${a.id} / ${b.id}`).toBeGreaterThanOrEqual(CELL);
      else expect(overlaps(a, b), `${a.id} / ${b.id}`).toBe(false);
    }
  }
  for (const g of l.groups) {
    if (g.parentId) expect(inside(g, groups.get(g.parentId)!), `${g.id} inside its parent`).toBe(true);
    else expect(inside(g, map)).toBe(true);
    for (const o of l.groups) if (o !== g && o.parentId === g.parentId) expect(overlaps(g, o), `${g.id} / ${o.id}`).toBe(false);
  }
  for (const e of l.edges) {
    expect(e.points.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < e.points.length; i++) {
      const [ax, ay] = e.points[i - 1]!;
      const [bx, by] = e.points[i]!;
      expect(ax === bx || ay === by, `${e.id} is orthogonal`).toBe(true);
    }
  }
}

/** A deterministic shuffle (reverse, then rotate). */
const shuffle = <T>(list: T[]): T[] => {
  const r = [...list].reverse();
  return [...r.slice(Math.floor(r.length / 3)), ...r.slice(0, Math.floor(r.length / 3))];
};

describe('normalizing what sources report', () => {
  it('keeps usable resources and cleans their fields', () => {
    expect(normalizeResource(null, 's')).toBeNull();
    expect(normalizeResource({ id: 'x', provider: 'aws' }, 's')).toBeNull();
    expect(normalizeResource({ id: 'x', provider: 'aws', type: 'Not a type!' }, 's')).toBeNull();
    expect(normalizeResource({ id: '   ', provider: 'aws', type: 'aws.vpc' }, 's')).toBeNull();

    const id = 'arn:aws:ec2:us-east-1:111111111111:instance/i-1';
    const r = normalizeResource(
      { id, provider: 'AWS', type: 'AWS.EC2.Instance', tags: { Name: 'web-1', team: 'shop', cpus: 4, nested: { no: 1 } }, aliases: ['i-1', 'i-1', id, ''], attrs: { fn: () => 1, nan: Number.NaN, ok: 'yes' } },
      'aws',
    )!;
    expect(r).toMatchObject({ id, provider: 'aws', type: 'aws.ec2.instance', name: 'web-1', owner: 'shop', service: null, aliases: ['i-1'], sources: ['aws'] });
    expect(r.tags).toEqual({ Name: 'web-1', cpus: '4', team: 'shop' });
    expect(r.attrs).toEqual({ nan: null, ok: 'yes' });

    // No name and no Name tag: the last part of the id. The service and owner come from tags.
    expect(normalizeResource({ id: 'k8s:ns:shop/payments', provider: 'k8s', type: 'k8s.namespace' }, 'apm')!.name).toBe('payments');
    expect(normalizeResource({ id: 'b', provider: 'aws', type: 'aws.s3.bucket', tags: { service: 'checkout', owner: 'web' } }, 'f')).toMatchObject({ service: 'checkout', owner: 'web' });

    // Oversized attributes keep the keys that fit and say they were cut.
    const big = normalizeResource({ id: 'b', provider: 'aws', type: 'aws.s3.bucket', attrs: { small: 1, huge: 'x'.repeat(LIMITS.attrsBytes) } }, 'f')!;
    expect(big.attrs).toEqual({ small: 1, _truncated: true });
  });

  it('accepts only known edge kinds', () => {
    expect(normalizeEdge({ from: 'a', to: 'b', kind: 'calls' })).toEqual({ from: 'a', to: 'b', kind: 'calls', attrs: {} });
    expect(normalizeEdge({ from: 'a', to: 'b', kind: 'likes' })).toBeNull();
    expect(normalizeEdge({ from: 'a', kind: 'calls' })).toBeNull();
  });
});

describe('merging sources', () => {
  const ARN = 'arn:aws:ec2:us-east-1:111111111111:instance/i-1';
  const SUBNET = 'arn:aws:ec2:us-east-1:111111111111:subnet/subnet-1';
  const outputs = () => [
    graph('aws', 20, [
      { id: ARN, provider: 'aws', type: 'aws.ec2.instance', name: 'web-1', subnet: 'subnet-1', tags: { team: 'shop', env: 'prod' }, attrs: { instanceType: 'm6i.large' }, aliases: ['i-1', 'host:web-1'] },
      { id: SUBNET, provider: 'aws', type: 'aws.subnet', name: 'app-1a', vpc: 'vpc-404', aliases: ['subnet-1'] },
    ]),
    graph('hosts', 50, [{ id: 'host:web-1', provider: 'aws', type: 'host', name: 'web-1.internal', zone: 'us-east-1a', tags: { env: 'staging', os: 'linux' }, attrs: { cpus: 4, instanceType: 'ignored' } }]),
    graph(
      'apm',
      60,
      [{ id: 'apm:service:checkout', provider: 'apm', type: 'apm.service', name: 'checkout' }],
      [
        { from: 'apm:service:checkout', to: 'host:web-1', kind: 'runs_on' },
        { from: 'apm:service:checkout', to: 'host:web-1', kind: 'runs_on' },
        { from: 'host:web-1', to: 'i-1', kind: 'attached' },
        { from: 'apm:service:checkout', to: 'redis', kind: 'calls' },
        { from: 'apm:service:checkout', to: 'host:web-1', kind: 'befriends' },
      ],
    ),
  ];

  it('folds resources sharing ids or aliases into one, the lowest priority winning each field', () => {
    const m = mergeGraphs(outputs());
    expect(m.resources.map((r) => r.id)).toEqual(['apm:service:checkout', ARN, SUBNET]);
    const web = m.resources.find((r) => r.id === ARN)!;
    expect(web).toMatchObject({ name: 'web-1', type: 'aws.ec2.instance', zone: 'us-east-1a', subnet: SUBNET, sources: ['aws', 'hosts'] });
    expect(web.tags).toEqual({ env: 'prod', os: 'linux', team: 'shop' });
    expect(web.attrs).toEqual({ cpus: 4, instanceType: 'm6i.large' });
    expect(web.aliases).toEqual(['host:web-1', 'i-1']);
    // Container fields resolve through aliases; unknown ones stay as reported.
    expect(m.resources.find((r) => r.id === SUBNET)!.vpc).toBe('vpc-404');
    expect(m.aliases.get('host:web-1')).toBe(ARN);
    expect(m.aliases.get('subnet-1')).toBe(SUBNET);
    // Edge ends resolve through aliases; duplicates fold; self-loops, unknown ends and unknown kinds are dropped.
    expect(m.edges).toEqual([{ from: 'apm:service:checkout', to: ARN, kind: 'runs_on', source: 'apm', attrs: {} }]);
    expect(m.dropped).toEqual({ resources: 0, edges: 3 });
  });

  it('does not depend on the order sources and resources are reported in', () => {
    const a = mergeGraphs(outputs());
    const b = mergeGraphs(
      shuffle(outputs()).map((o) => ({ ...o, graph: { resources: shuffle([...o.graph.resources]), edges: shuffle([...(o.graph.edges ?? [])]) } })),
    );
    expect(b.resources).toEqual(a.resources);
    expect(b.edges).toEqual(a.edges);
    expect([...b.aliases].sort()).toEqual([...a.aliases].sort());
  });

  it('counts resources it cannot use', () => {
    const m = mergeGraphs([graph('f', 10, [{ id: 'a', provider: 'aws', type: 'aws.vpc' }, { id: 'b' }, 'junk'])]);
    expect(m.resources).toHaveLength(1);
    expect(m.dropped.resources).toBe(2);
  });
});

describe('diffs and hashes', () => {
  it('hashes the tracked state only, whatever the key order', () => {
    const a = gr({ tags: { team: 'shop', env: 'prod' }, attrs: { size: 1, nested: { b: 1, a: 2 } } });
    const b = gr({ tags: { env: 'prod', team: 'shop' }, attrs: { nested: { a: 2, b: 1 }, size: 1 }, aliases: ['other'], sources: ['aws', 'hosts'] });
    expect(resourceHash(b)).toBe(resourceHash(a));
    expect(resourceHash(gr({ ...a, zone: 'us-east-1b' }))).not.toBe(resourceHash(a));
  });

  it('lists fields, then tags, then attributes', () => {
    const before = gr({ zone: 'us-east-1a', tags: { team: 'shop', env: 'prod' }, attrs: { instanceClass: 'db.r6g.large', same: [1, 2] } });
    const after = gr({ zone: 'us-east-1b', tags: { team: 'shop', cost: 'c1' }, attrs: { instanceClass: 'db.r6g.xlarge', same: [1, 2] } });
    expect(diffResources(before, after)).toEqual([
      { path: 'zone', before: 'us-east-1a', after: 'us-east-1b' },
      { path: 'tags.cost', before: null, after: 'c1' },
      { path: 'tags.env', before: 'prod', after: null },
      { path: 'attrs.instanceClass', before: 'db.r6g.large', after: 'db.r6g.xlarge' },
    ]);
    const [long] = diffResources(gr({ attrs: { policy: 'a'.repeat(600) } }), gr({ attrs: { policy: 'b'.repeat(600) } }));
    expect(String(long!.before)).toHaveLength(500);
    expect(String(long!.after).endsWith('...')).toBe(true);
  });
});

describe('public exposure', () => {
  const sg = (ingress: unknown[]) => ({ type: 'aws.security-group', attrs: { ingress } });

  it('reports ingress open to the internet, web ports only when nothing else is open', () => {
    expect(exposureOf(sg([{ cidr: '10.0.0.0/16', port: '22' }]))).toBeNull();
    expect(exposureOf(sg([{ cidr: '0.0.0.0/0', port: '22' }]))).toBe('Ingress from 0.0.0.0/0 on port 22');
    const web = exposureOf(sg([{ cidrs: ['10.0.0.0/8', '0.0.0.0/0'], port: 443 }]))!;
    expect(web).toBe('Ingress from 0.0.0.0/0 on port 443');
    expect(isWebExposure(web)).toBe(true);
    const rdp = exposureOf(sg([{ cidr: '0.0.0.0/0', port: '443' }, { cidr: '::/0', port: '3389' }]))!;
    expect(rdp).toBe('Ingress from ::/0 on port 3389');
    expect(isWebExposure(rdp)).toBe(false);
  });

  it('reports public flags, ACLs and public IPs (not on NAT gateways)', () => {
    expect(exposureOf({ type: 'aws.rds.instance', attrs: { publiclyAccessible: true } })).toBe('Publicly accessible');
    expect(exposureOf({ type: 'aws.rds.instance', attrs: { publiclyAccessible: false } })).toBeNull();
    expect(exposureOf({ type: 'aws.s3.bucket', attrs: { acl: 'public-read' } })).toBe('Public ACL (public-read)');
    expect(exposureOf({ type: 'aws.s3.bucket', attrs: { acl: 'private' } })).toBeNull();
    expect(exposureOf({ type: 'gcp.storage.bucket', attrs: { publicAccess: 'public' } })).toBe('Public access enabled');
    expect(exposureOf({ type: 'aws.ec2.instance', attrs: { publicIp: '198.51.100.24' } })).toBe('Public IP 198.51.100.24');
    expect(exposureOf({ type: 'aws.nat-gateway', attrs: { publicIp: '198.51.100.11' } })).toBeNull();
  });
});

describe('blueprint layout', () => {
  const small = () => [
    lr({ id: 'vpc-1', name: 'main', type: 'aws.vpc', account: 'acct-1', region: 'us-east-1' }),
    lr({ id: 'i-web', name: 'web', type: 'aws.ec2.instance', account: 'acct-1', region: 'us-east-1', vpc: 'vpc-1' }),
    lr({ id: 'db-1', name: 'orders-db', type: 'aws.rds.instance', account: 'acct-1', region: 'us-east-1', vpc: 'vpc-1' }),
    lr({ id: 'bucket', name: 'assets', type: 'aws.s3.bucket', account: 'acct-1', region: 'us-east-1' }),
    lr({ id: 'orphan', name: 'stray', type: 'host', provider: 'onprem' }),
  ];
  const smallEdges = () => [
    { from: 'i-web', to: 'db-1', kind: 'uses' as const },
    { from: 'i-web', to: 'bucket', kind: 'uses' as const },
  ];

  it('places a small graph exactly (golden coordinates)', () => {
    const l = layoutBlueprint(small(), smallEdges(), { groupBy: ['account', 'vpc'] });
    expect([l.width, l.height]).toEqual([408, 256]);
    // The VPC labels its own group instead of being a node; the orphan stays outside every group.
    expect(l.groups.map((g) => [g.id, g.label, g.resourceId, g.parentId, g.x, g.y, g.w, g.h, g.count])).toEqual([
      ['g|account=acct-1', 'acct-1', null, null, 0, 64, 408, 192, 4],
      ['g|account=acct-1|vpc=vpc-1', 'main', 'vpc-1', 'g|account=acct-1', 14, 156, 380, 86, 3],
    ]);
    expect(l.nodes.map((n) => [n.id, n.groupId, n.x, n.y, n.w, n.h, n.label, n.sublabel])).toEqual([
      ['orphan', null, 0, 0, NODE_W, NODE_H, 'stray', 'Host'],
      ['bucket', 'g|account=acct-1', 14, 92, NODE_W, NODE_H, 'assets', 'S3 bucket'],
      ['i-web', 'g|account=acct-1|vpc=vpc-1', 28, 184, NODE_W, NODE_H, 'web', 'EC2 instance'],
      ['db-1', 'g|account=acct-1|vpc=vpc-1', 212, 184, NODE_W, NODE_H, 'orders-db', 'RDS instance'],
    ]);
    expect(l.edges.map((e) => [e.id, e.points])).toEqual([
      [
        'i-web>bucket>uses',
        [
          [112, 184],
          [112, 160],
          [98, 160],
          [98, 136],
        ],
      ],
      [
        'i-web>db-1>uses',
        [
          [196, 206],
          [212, 206],
        ],
      ],
    ]);
    expect(l.stats).toEqual({ resources: 5, nodes: 4, aggregated: 0, edges: 2, hidden: 0 });
    expectWellFormed(l);
  });

  /** Three accounts, two regions each, a VPC per region with subnets and assorted resources. */
  const estate = (): { resources: LayoutResource[]; edges: Array<{ from: string; to: string; kind: EdgeKind }> } => {
    const resources: LayoutResource[] = [];
    const edges: Array<{ from: string; to: string; kind: EdgeKind }> = [];
    for (const account of ['prod', 'shared', 'staging']) {
      resources.push(lr({ id: `acct:${account}`, name: `${account} account`, type: 'aws.account', account: `acct:${account}` }));
      for (const region of ['us-east-1', 'eu-west-1']) {
        const vpc = `${account}/${region}/vpc`;
        resources.push(lr({ id: vpc, name: `${account}-${region}`, type: 'aws.vpc', account: `acct:${account}`, region }));
        for (const s of ['a', 'b']) {
          const subnet = `${vpc}/subnet-${s}`;
          resources.push(lr({ id: subnet, name: `${region}${s}`, type: 'aws.subnet', account: `acct:${account}`, region, vpc, zone: `${region}${s}` }));
          const n = (account.length + region.length + s.charCodeAt(0)) % 5;
          for (let i = 0; i <= n; i++) resources.push(lr({ id: `${subnet}/i-${i}`, name: `web-${s}${i}`, type: 'aws.ec2.instance', account: `acct:${account}`, region, vpc, subnet }));
          resources.push(lr({ id: `${subnet}/db`, name: `db-${s}`, type: 'aws.rds.instance', account: `acct:${account}`, region, vpc, subnet }));
          edges.push({ from: `${subnet}/i-0`, to: `${subnet}/db`, kind: 'uses' });
        }
        resources.push(lr({ id: `${account}/${region}/bucket`, name: `${account}-${region}-assets`, type: 'aws.s3.bucket', account: `acct:${account}`, region }));
        edges.push({ from: `${vpc}/subnet-a/i-0`, to: `${account}/${region}/bucket`, kind: 'uses' });
        edges.push({ from: `${vpc}/subnet-b/db`, to: `${vpc}/subnet-a/db`, kind: 'replicates' });
      }
    }
    return { resources, edges };
  };
  const GROUP_BY = ['account', 'region', 'vpc', 'subnet'];

  it('is deterministic and well formed on a larger estate', () => {
    const { resources, edges } = estate();
    const a = layoutBlueprint(resources, edges, { groupBy: GROUP_BY });
    const b = layoutBlueprint(shuffle(resources), shuffle(edges), { groupBy: GROUP_BY });
    expect(b).toEqual(a);
    expectWellFormed(a);
    expect(a.groups.filter((g) => g.level === 'account').map((g) => g.label)).toEqual(['prod account', 'shared account', 'staging account']);
    expect(a.stats.hidden).toBe(0);
    expect(a.edges).toHaveLength(edges.length);
  });

  it('keeps the other groups in place when a resource is added to one', () => {
    const { resources, edges } = estate();
    const before = layoutBlueprint(resources, edges, { groupBy: GROUP_BY });
    const sub = 'staging/us-east-1/vpc/subnet-b';
    const after = layoutBlueprint([...resources, lr({ id: `${sub}/i-new`, name: 'web-new', type: 'aws.ec2.instance', account: 'acct:staging', region: 'us-east-1', vpc: 'staging/us-east-1/vpc', subnet: sub })], edges, {
      groupBy: GROUP_BY,
    });
    const pos = (l: MapLayout) => new Map(l.nodes.map((n) => [n.id, [n.x, n.y]]));
    const was = pos(before);
    const now = pos(after);
    for (const id of [...was.keys()].filter((id) => id.startsWith('prod/') || id.startsWith('shared/'))) expect(now.get(id), id).toEqual(was.get(id));
  });

  it('aggregates crowded types, expands them on request and keeps to the node budget', () => {
    const resources = [
      ...Array.from({ length: 12 }, (_, i) => lr({ id: `fn-${String(i).padStart(2, '0')}`, name: `fn-${i}`, type: 'aws.lambda.function', account: 'a1' })),
      ...Array.from({ length: 3 }, (_, i) => lr({ id: `i-${i}`, name: `web-${i}`, type: 'aws.ec2.instance', account: 'a1' })),
    ];
    const edges = Array.from({ length: 12 }, (_, i) => ({ from: `fn-${String(i).padStart(2, '0')}`, to: 'i-0', kind: 'calls' as const }));
    const l = layoutBlueprint(resources, edges, { groupBy: ['account'] });
    const agg = l.nodes.find((n) => n.aggregate)!;
    expect(agg.id).toBe('agg:g|account=a1:aws.lambda.function');
    expect(agg.aggregate!.count).toBe(12);
    expect(agg.aggregate!.ids).toHaveLength(12);
    expect(agg.label).toMatch(/^12 /);
    expect(l.stats).toMatchObject({ resources: 15, nodes: 4, aggregated: 12, hidden: 0 });
    // The twelve calls fold into one edge.
    expect(l.edges.map((e) => [e.from, e.to, e.count])).toEqual([[agg.id, 'i-0', 12]]);
    expectWellFormed(l);

    const expanded = layoutBlueprint(resources, edges, { groupBy: ['account'], expand: [agg.id] });
    expect(expanded.nodes.filter((n) => n.aggregate)).toHaveLength(0);
    expect(expanded.nodes).toHaveLength(15);
    expect(layoutBlueprint(resources, edges, { groupBy: ['account'], aggregateAbove: 20 }).stats.aggregated).toBe(0);

    // Over the budget: more types are aggregated, then what still does not fit is hidden.
    const tight = layoutBlueprint(resources, edges, { groupBy: ['account'], maxNodes: 2 });
    expect(tight.nodes.map((n) => n.aggregate?.count ?? 1).sort((a, b) => a - b)).toEqual([3, 12]);
    const tiny = layoutBlueprint(resources, edges, { groupBy: ['account'], maxNodes: 1 });
    expect(tiny.nodes).toHaveLength(1);
    expect(tiny.stats.hidden).toBe(15 - tiny.nodes[0]!.aggregate!.count);
  });
});

describe('host map layout', () => {
  it('draws hosts as cells grouped by tags, never aggregated', () => {
    const hosts = Array.from({ length: 40 }, (_, i) => lr({ id: `host:h${String(i).padStart(2, '0')}`, name: `h${i}`, type: 'host', tags: { env: i < 25 ? 'prod' : 'staging' } }));
    hosts.push(lr({ id: 'host:untagged', name: 'untagged', type: 'host' }));
    const l = layoutHostMap(hosts, { groupBy: ['tag:env'] });
    expect(l.edges).toEqual([]);
    expect(l.nodes).toHaveLength(41);
    expect(l.nodes.every((n) => n.w === CELL && n.h === CELL && !n.aggregate)).toBe(true);
    // Hosts without the tag get their own group, after the others.
    expect(l.groups.map((g) => [g.label, g.value, g.count])).toEqual([
      ['prod', 'prod', 25],
      ['staging', 'staging', 15],
      ['(none)', '', 1],
    ]);
    expectWellFormed(l, true);
  });
});

describe('layered layout (service view)', () => {
  const svc = (name: string) => lr({ id: `apm:service:${name}`, name, type: 'apm.service', provider: 'apm' });
  const resources = () => [svc('web'), svc('checkout'), svc('payments'), svc('ledger'), lr({ id: 'db', name: 'orders-db', type: 'aws.rds.instance' })];
  const edges = () => [
    { from: 'apm:service:web', to: 'apm:service:checkout', kind: 'calls' as const },
    { from: 'apm:service:checkout', to: 'apm:service:payments', kind: 'calls' as const },
    { from: 'apm:service:payments', to: 'apm:service:ledger', kind: 'calls' as const },
    // A cycle back to checkout.
    { from: 'apm:service:ledger', to: 'apm:service:checkout', kind: 'calls' as const },
    { from: 'apm:service:checkout', to: 'db', kind: 'uses' as const },
  ];

  it('puts callers before the focus and dependencies after it, cycles included', () => {
    const l = layoutLayered(resources(), edges(), { focus: 'apm:service:checkout' });
    const x = (id: string) => l.nodes.find((n) => n.id === id)!.x;
    expect(l.nodes).toHaveLength(5);
    expect(l.edges).toHaveLength(5);
    expect(x('apm:service:web')).toBeLessThan(x('apm:service:checkout'));
    expect(x('apm:service:checkout')).toBeLessThan(x('apm:service:payments'));
    expect(x('apm:service:checkout')).toBeLessThan(x('db'));
    expectWellFormed(l);
    expect(layoutLayered(shuffle(resources()), shuffle(edges()), { focus: 'apm:service:checkout' })).toEqual(l);
  });

  it('aggregates big layers but never the focus', () => {
    const many = Array.from({ length: 12 }, (_, i) => svc(`worker-${String(i).padStart(2, '0')}`));
    const l = layoutLayered([...many, svc('checkout')], many.map((m) => ({ from: 'apm:service:checkout', to: m.id, kind: 'calls' as const })), { focus: 'apm:service:worker-03' });
    expect(l.nodes.find((n) => n.id === 'apm:service:worker-03')).toBeDefined();
    const agg = l.nodes.find((n) => n.aggregate)!;
    expect(agg.aggregate!.count).toBe(12);
    expect(agg.aggregate!.ids).not.toContain('apm:service:worker-03');
    expect(agg.aggregate!.ids).toContain('apm:service:checkout');
  });
});

describe('service graph', () => {
  const all = [
    cr({ id: 'apm:service:web', type: 'apm.service', name: 'web', provider: 'apm' }),
    cr({ id: 'apm:service:checkout', type: 'apm.service', name: 'checkout', provider: 'apm' }),
    cr({ id: 'apm:service:payments', type: 'apm.service', name: 'payments', provider: 'apm' }),
    cr({ id: 'apm:service:search', type: 'apm.service', name: 'search', provider: 'apm' }),
    cr({ id: 'payments-db', type: 'aws.rds.instance', service: 'payments' }),
    cr({ id: 'es', type: 'aws.opensearch.domain', service: 'search' }),
    cr({ id: 'i-1', type: 'aws.ec2.instance', vpc: 'vpc' }),
    cr({ id: 'tg', type: 'aws.elb.target-group' }),
    cr({ id: 'alb', type: 'aws.elb.load-balancer' }),
    cr({ id: 'zone', type: 'aws.route53.zone' }),
    cr({ id: 'vpc', type: 'aws.vpc' }),
  ];
  const edges = [
    ce('apm:service:web', 'apm:service:checkout', 'calls'),
    ce('apm:service:checkout', 'apm:service:payments', 'calls'),
    ce('apm:service:checkout', 'i-1', 'runs_on'),
    ce('zone', 'alb', 'routes'),
    ce('alb', 'tg', 'routes'),
    ce('tg', 'i-1', 'routes'),
    ce('vpc', 'i-1', 'contains'),
  ];

  it('shows the focus, its callers, what it depends on and the routing in front of it', () => {
    const g = serviceGraph(all, edges, 'checkout');
    expect(g.focus).toBe('apm:service:checkout');
    expect(g.resources.map((r) => r.id).sort()).toEqual(['alb', 'apm:service:checkout', 'apm:service:payments', 'apm:service:web', 'i-1', 'payments-db', 'tg', 'zone']);
    // Infrastructure tagged with a service is used by it; containment is not drawn.
    expect(g.edges).toContainEqual({ from: 'apm:service:payments', to: 'payments-db', kind: 'uses' });
    expect(g.edges.some((e) => e.kind === 'contains')).toBe(false);
  });

  it('shows every service and what they reach without a focus', () => {
    const g = serviceGraph(all, edges, null);
    expect(g.focus).toBeNull();
    expect(g.resources.map((r) => r.id)).toEqual(expect.arrayContaining(['apm:service:search', 'es', 'payments-db', 'alb']));
    expect(g.resources.some((r) => r.id === 'vpc')).toBe(false);
  });
});

describe('placement inheritance', () => {
  it('fills container fields from subnets, VPCs, namespaces and the hosts resources run on', () => {
    const list = [
      cr({ id: 'vpc', type: 'aws.vpc', account: '111', region: 'us-east-1' }),
      cr({ id: 'sub-a', type: 'aws.subnet', vpc: 'vpc', zone: 'us-east-1a' }),
      cr({ id: 'sub-b', type: 'aws.subnet', vpc: 'vpc', zone: 'us-east-1b' }),
      cr({ id: 'node-a', type: 'aws.ec2.instance', subnet: 'sub-a' }),
      cr({ id: 'node-b', type: 'aws.ec2.instance', subnet: 'sub-b' }),
      cr({ id: 'pod-a', type: 'k8s.pod' }),
      cr({ id: 'pod-b', type: 'k8s.pod' }),
      cr({ id: 'deploy', type: 'k8s.deployment' }),
      cr({ id: 'svc', type: 'apm.service' }),
      cr({ id: 'elsewhere', type: 'k8s.pod', region: 'eu-west-1' }),
      cr({ id: 'ns', type: 'k8s.namespace', cluster: 'cluster' }),
      cr({ id: 'in-ns', type: 'k8s.pod', namespace: 'ns' }),
    ];
    const out = inheritContainers(list, [
      ce('svc', 'deploy', 'runs_on'),
      ce('deploy', 'pod-a', 'runs_on'),
      ce('deploy', 'pod-b', 'runs_on'),
      ce('pod-a', 'node-a', 'runs_on'),
      ce('pod-b', 'node-b', 'runs_on'),
      ce('elsewhere', 'node-a', 'runs_on'),
    ]);
    const by = new Map(out.map((r) => [r.id, r]));
    expect(by.get('node-a')).toMatchObject({ vpc: 'vpc', zone: 'us-east-1a', region: 'us-east-1', account: '111' });
    expect(by.get('pod-a')).toMatchObject({ subnet: 'sub-a', vpc: 'vpc', zone: 'us-east-1a', region: 'us-east-1', account: '111' });
    // Pods in two subnets: the deployment (and the service on it) take only what they share.
    expect(by.get('deploy')).toMatchObject({ subnet: null, zone: null, vpc: 'vpc', region: 'us-east-1', account: '111' });
    expect(by.get('svc')).toMatchObject({ subnet: null, vpc: 'vpc', region: 'us-east-1' });
    // A resource that says it is somewhere else is left alone.
    expect(by.get('elsewhere')).toMatchObject({ region: 'eu-west-1', vpc: null, subnet: null });
    expect(by.get('in-ns')!.cluster).toBe('cluster');
    // The input is not modified.
    expect(list.find((r) => r.id === 'pod-a')!.vpc).toBeNull();
  });
});

describe('demo inventory', () => {
  const idsOf = (stage: number) => new Map(demoInventory(stage).resources.map((r) => [r.id, r]));

  it('is a valid inventory at every stage', () => {
    for (let stage = 0; stage < DEMO_STAGES.length; stage++) {
      const g = demoInventory(stage);
      const ids = g.resources.map((r) => r.id);
      expect(new Set(ids).size, `stage ${stage}: unique ids`).toBe(ids.length);
      for (const r of g.resources) expect(normalizeResource(r, 'fixtures'), r.id).not.toBeNull();
      for (const e of g.edges ?? []) expect(normalizeEdge(e), `${e.from} → ${e.to}`).not.toBeNull();
      // Only the edges from dependency names in traces wait for APM to report them.
      const merged = mergeGraphs([graph('fixtures', 10, g.resources, g.edges)]);
      const unresolved = (g.edges ?? []).filter((e) => !merged.aliases.has(e.from) || !merged.aliases.has(e.to)).map((e) => e.from);
      expect(unresolved.sort(), `stage ${stage}`).toEqual(['elasticsearch', 'kafka:orders', 'redis']);
      expect(merged.dropped).toEqual({ resources: 0, edges: 3 });
    }
  });

  it('changes between stages as the stages say', () => {
    const added = (stage: number) => [...idsOf(stage).values()].filter((r) => !idsOf(stage - 1).has(r.id)).map((r) => r.name);
    const removed = (stage: number) => [...idsOf(stage - 1).values()].filter((r) => !idsOf(stage).has(r.id)).map((r) => r.name);
    expect(added(1).filter((n) => n?.startsWith('search-reindex-'))).toHaveLength(12);
    expect(added(2)).toContain('image-resize');
    expect(removed(2)).toEqual(['legacy-cron-1']);
    const db = (stage: number) => [...idsOf(stage).values()].find((r) => r.name === 'payments-db')!.attrs!.instanceClass;
    expect([db(1), db(2)]).toEqual(['db.r6g.large', 'db.r6g.xlarge']);
    const debug = [...idsOf(7).values()].find((r) => r.name === 'debug-box')!;
    expect(added(7)).toEqual(['debug-box']);
    expect(debug.tags).toEqual({ Name: 'debug-box' });
    expect(exposureOf({ type: debug.type, attrs: debug.attrs ?? {} })).toBe('Public IP 198.51.100.24');
    const bastion = (stage: number) => [...idsOf(stage).values()].find((r) => r.name === 'bastion-ssh')!;
    expect(exposureOf({ type: 'aws.security-group', attrs: bastion(5).attrs ?? {} })).toBeNull();
    expect(exposureOf({ type: 'aws.security-group', attrs: bastion(6).attrs ?? {} })).toBe('Ingress from 0.0.0.0/0 on port 22');
  });

  it('keeps private IPs whatever the stage', () => {
    const ip = (stage: number) => new Map([...idsOf(stage).values()].filter((r) => r.attrs?.privateIp).map((r) => [r.id, r.attrs!.privateIp]));
    const first = ip(0);
    const last = ip(DEMO_STAGES.length - 1);
    let shared = 0;
    for (const [id, value] of last) {
      if (!first.has(id)) continue;
      shared++;
      expect(value, id).toBe(first.get(id));
    }
    expect(shared).toBeGreaterThan(20);
    expect(new Set(last.values()).size).toBe(last.size);
  });
});
