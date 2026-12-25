// Demo data for the cloud map, seeded by the demo (scripts/demo-pillars.ts calls `seed`) and the dev
// server (scripts/dev-cloudmap.ts): Acme's AWS and Google Cloud inventory as an uploaded fixture
// (what polling the cloud APIs would report), replayed in stages over six days so the catalog has
// history, diffs and change events, then three infrastructure rules that fire on what changed.
// The ids match the sample bills (src/telemetry/cost/sample.ts), the demo hosts and the Kubernetes
// workloads the traces report, so the cost, health and service views line up with the rest.
import { eq } from 'drizzle-orm';
import { cloudmapFixtures, cloudmapRules, services } from '../src/db/schema';
import { createAlert } from '../src/engine/alerts';
import type { Ctx } from '../src/engine/context';
import { errorMessage } from '../src/lib/util';
import type { EdgeInput, EdgeKind, ResourceGraph, ResourceInput, RuleConfig } from '../src/shared/cloudmap';
import { collectResources } from '../src/telemetry/cloudmap/collect';
import { runRules } from '../src/telemetry/cloudmap/rules';
import { fixturesSource } from '../src/telemetry/cloudmap/sources/basic';
import { SAMPLE_ACCOUNTS } from '../src/telemetry/cost/sample';
import { writeChangeEvent } from '../src/telemetry/insights/events';
import type { DemoSeed } from './demo-kit';
import { DAY, HOSTS, HOUR, MINUTE } from './demo-shop';

export const DEMO_FIXTURE = 'Acme demo inventory';

const PROD = SAMPLE_ACCOUNTS.prod.subId;
const SHARED = SAMPLE_ACCOUNTS.shared.subId;
const ANALYTICS = SAMPLE_ACCOUNTS.analytics.subId;
const REGION = 'us-east-1';
const CLUSTER = 'k8s:cluster:shop-prod';

export interface DemoStage {
  /** How long before the seed's `now` this version of the inventory was seen (ms). */
  ago: number;
  what: string;
}

/** The versions of the inventory, oldest first (the deploys match the shop story in demo-shop.ts). */
export const DEMO_STAGES: readonly DemoStage[] = [
  { ago: 6 * DAY, what: 'Baseline inventory' },
  { ago: 5 * DAY, what: 'search-reindex fleet launched: 12 × c6i.12xlarge' },
  { ago: 4 * DAY, what: 'terraform apply: payments-db resized, image-resize Lambda added, legacy-cron-1 terminated' },
  { ago: 26 * HOUR, what: 'acme-data-lake classified confidential' },
  { ago: 5 * HOUR + 20 * MINUTE, what: 'web-frontend 1.43.0 rolled out' },
  { ago: 3 * HOUR + 3 * MINUTE, what: 'checkout and order-worker 2.15.0 rolled out' },
  { ago: 2 * HOUR + 40 * MINUTE, what: 'bastion-ssh opened SSH to 0.0.0.0/0' },
  { ago: 2 * HOUR, what: 'debug-box launched in a public subnet without tags' },
];

// FNV-1a, as in the sample bills, so that instance and volume ids match the billed ones.
function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
const hex = (key: string, n: number) => {
  let out = '';
  for (let i = 0; out.length < n; i++) out += hash(`${key}#${i}`).toString(16).padStart(8, '0');
  return out.slice(0, n);
};

/** An EC2-family ARN and its bare id (i-…, vol-…, vpc-…). */
const ec2 = (account: string, kind: string, prefix: string, key: string) => {
  const bare = `${prefix}-0${hex(key, 16)}`;
  return { id: `arn:aws:ec2:${REGION}:${account}:${kind}/${bare}`, bare };
};

const prodTags = (team: string, extra: Record<string, string> = {}): Record<string, string> => ({ team, env: 'prod', ...extra });

interface SubnetSpec {
  name: string;
  cidr: string;
  zone: string;
  tier: 'public' | 'private' | 'data';
}

const SUBNETS: SubnetSpec[] = [
  { name: 'public-1a', cidr: '10.0.0.0/24', zone: 'a', tier: 'public' },
  { name: 'public-1b', cidr: '10.0.10.0/24', zone: 'b', tier: 'public' },
  { name: 'app-1a', cidr: '10.0.1.0/24', zone: 'a', tier: 'private' },
  { name: 'app-1b', cidr: '10.0.2.0/24', zone: 'b', tier: 'private' },
  { name: 'app-1c', cidr: '10.0.3.0/24', zone: 'c', tier: 'private' },
  { name: 'data-1a', cidr: '10.0.11.0/24', zone: 'a', tier: 'data' },
  { name: 'data-1b', cidr: '10.0.12.0/24', zone: 'b', tier: 'data' },
  { name: 'data-1c', cidr: '10.0.13.0/24', zone: 'c', tier: 'data' },
  { name: 'jobs-1c', cidr: '10.0.23.0/24', zone: 'c', tier: 'private' },
];

interface InstanceSpec {
  name: string;
  subnet: string;
  type: string;
  tags: Record<string, string>;
  /** First and last stage the instance exists in. */
  from?: number;
  until?: number;
  publicIp?: string;
  nodeGroup?: 'shop' | 'general';
  aliases?: string[];
}

const nodeTags = prodTags('platform', { cluster: 'shop-prod' });
const searchTags = prodTags('search', { service: 'search' });
const pad = (i: number) => String(i).padStart(2, '0');

const INSTANCES: InstanceSpec[] = [
  { name: 'bastion-1', subnet: 'public-1a', type: 't3.small', tags: prodTags('platform', { role: 'bastion' }), publicIp: '198.51.100.10' },
  { name: 'k8s-node-a1', subnet: 'app-1a', type: 'm6i.2xlarge', tags: nodeTags, nodeGroup: 'shop' },
  { name: 'k8s-node-a2', subnet: 'app-1a', type: 'm6i.2xlarge', tags: nodeTags, nodeGroup: 'shop' },
  { name: 'k8s-node-b1', subnet: 'app-1b', type: 'm6i.2xlarge', tags: nodeTags, nodeGroup: 'shop' },
  { name: 'k8s-node-b2', subnet: 'app-1b', type: 'm6i.2xlarge', tags: nodeTags, nodeGroup: 'shop' },
  { name: 'k8s-node-c1', subnet: 'app-1c', type: 'm6i.2xlarge', tags: nodeTags, nodeGroup: 'shop' },
  ...Array.from({ length: 10 }, (_, i): InstanceSpec => ({
    name: `shop-prod-general-${pad(i + 1)}`,
    subnet: i < 4 ? 'app-1a' : i < 7 ? 'app-1b' : 'app-1c',
    type: 'm6i.8xlarge',
    tags: nodeTags,
    nodeGroup: 'general',
  })),
  { name: 'tools-1', subnet: 'app-1a', type: 't4g.large', tags: prodTags('platform', { app: 'internal-tools' }) },
  { name: 'legacy-cron-1', subnet: 'app-1a', type: 't3.medium', tags: prodTags('platform', { role: 'cron' }), until: 1 },
  ...Array.from({ length: 6 }, (_, i): InstanceSpec => ({ name: `search-api-${pad(i + 1)}`, subnet: 'app-1c', type: 'c6i.4xlarge', tags: searchTags })),
  { name: 'pg-primary-1', subnet: 'data-1a', type: 'r6i.2xlarge', tags: prodTags('platform', { role: 'database' }), aliases: ['host:pg-primary.shop.internal'] },
  { name: 'kafka-1', subnet: 'data-1a', type: 'm6i.xlarge', tags: prodTags('platform', { role: 'queue' }) },
  { name: 'pg-replica-1', subnet: 'data-1b', type: 'r6i.2xlarge', tags: prodTags('platform', { role: 'database' }), aliases: ['host:pg-replica.shop.internal'] },
  { name: 'redis-1', subnet: 'data-1b', type: 'r6g.large', tags: prodTags('platform', { role: 'cache' }) },
  { name: 'es-search-1', subnet: 'data-1c', type: 'r6i.xlarge', tags: searchTags },
  ...Array.from({ length: 12 }, (_, i): InstanceSpec => ({
    name: `search-reindex-${pad(i + 1)}`,
    subnet: 'jobs-1c',
    type: 'c6i.12xlarge',
    tags: prodTags('search', { service: 'search', job: 'reindex' }),
    from: 1,
  })),
  { name: 'debug-box', subnet: 'public-1b', type: 't3.large', tags: {}, publicIp: '198.51.100.24', from: 7 },
];

/** Private IPs: the demo hosts keep theirs, the rest count up from .100 in their subnet (whatever the stage). */
const PRIVATE_IPS: Map<string, string> = (() => {
  const known = new Map(HOSTS.map((h) => [h.name, h.ip]));
  const next = new Map<string, number>();
  const out = new Map<string, string>();
  for (const spec of INSTANCES) {
    const subnet = SUBNETS.find((s) => s.name === spec.subnet)!;
    const n = next.get(subnet.name) ?? 100;
    next.set(subnet.name, n + 1);
    out.set(spec.name, known.get(spec.name) ?? `${subnet.cidr.split('.').slice(0, 3).join('.')}.${n}`);
  }
  return out;
})();

const DEPLOYMENTS: Array<{ service: string; team: string; replicas: number; version: (stage: number) => string }> = [
  { service: 'web-frontend', team: 'web', replicas: 3, version: (s) => (s >= 4 ? '1.43.0' : '1.42.1') },
  { service: 'api-gateway', team: 'platform', replicas: 2, version: () => '3.8.2' },
  { service: 'catalog', team: 'web', replicas: 2, version: () => '5.2.0' },
  { service: 'search', team: 'search', replicas: 2, version: () => '0.19.4' },
  { service: 'recommendations', team: 'search', replicas: 2, version: () => '2.3.1' },
  { service: 'checkout', team: 'payments', replicas: 3, version: (s) => (s >= 5 ? '2.15.0' : '2.14.3') },
  { service: 'payments', team: 'payments', replicas: 2, version: () => '1.31.0' },
  { service: 'order-worker', team: 'payments', replicas: 2, version: (s) => (s >= 5 ? '2.15.0' : '2.14.3') },
];

/** The inventory as it was at a stage of DEMO_STAGES (default: now). */
export function demoInventory(stage = DEMO_STAGES.length - 1): ResourceGraph {
  const resources: ResourceInput[] = [];
  const edges: EdgeInput[] = [];
  const add = (r: ResourceInput): string => {
    resources.push(r);
    return r.id;
  };
  const link = (from: string, to: string, kind: EdgeKind) => edges.push({ from, to, kind });

  // ---- accounts and projects
  add({ id: `aws:account:${PROD}`, provider: 'aws', type: 'aws.account', name: SAMPLE_ACCOUNTS.prod.subName, account: PROD, aliases: [PROD] });
  add({ id: `aws:account:${SHARED}`, provider: 'aws', type: 'aws.account', name: SAMPLE_ACCOUNTS.shared.subName, account: SHARED, aliases: [SHARED] });
  add({ id: `gcp:project:${ANALYTICS}`, provider: 'gcp', type: 'gcp.project', name: SAMPLE_ACCOUNTS.analytics.subName, account: ANALYTICS, aliases: [ANALYTICS] });

  // ---- the production network
  const vpc = ec2(PROD, 'vpc', 'vpc', 'vpc/shop-prod-vpc');
  add({ id: vpc.id, provider: 'aws', type: 'aws.vpc', name: 'shop-prod-vpc', account: PROD, region: REGION, tags: prodTags('platform'), attrs: { cidrBlock: '10.0.0.0/16' }, aliases: [vpc.bare] });
  const igw = ec2(PROD, 'internet-gateway', 'igw', 'igw/shop-prod-vpc');
  add({ id: igw.id, provider: 'aws', type: 'aws.internet-gateway', name: 'shop-prod-igw', account: PROD, region: REGION, vpc: vpc.id, tags: prodTags('platform'), aliases: [igw.bare] });
  const subnetIds = new Map<string, { id: string; zone: string }>();
  for (const s of SUBNETS) {
    const sn = ec2(PROD, 'subnet', 'subnet', `subnet/${s.name}`);
    const zone = `${REGION}${s.zone}`;
    subnetIds.set(s.name, { id: sn.id, zone });
    add({ id: sn.id, provider: 'aws', type: 'aws.subnet', name: s.name, account: PROD, region: REGION, zone, vpc: vpc.id, tags: prodTags('platform'), attrs: { cidrBlock: s.cidr, tier: s.tier }, aliases: [sn.bare] });
  }
  const inSubnet = (name: string) => {
    const s = subnetIds.get(name)!;
    return { account: PROD, region: REGION, zone: s.zone, vpc: vpc.id, subnet: s.id };
  };
  for (const [name, subnet, ip] of [
    ['nat-a', 'public-1a', '198.51.100.11'],
    ['nat-b', 'public-1b', '198.51.100.12'],
  ] as const) {
    const nat = ec2(PROD, 'natgateway', 'nat', name);
    add({ id: nat.id, provider: 'aws', type: 'aws.nat-gateway', name: `shop-prod-${name}`, ...inSubnet(subnet), tags: prodTags('platform'), attrs: { publicIp: ip, connectivity: 'public' }, aliases: [nat.bare] });
  }

  // ---- security groups (ingress rules as the AWS API reports them)
  const sg = (name: string, description: string, ingress: Array<{ protocol: string; port: string; cidr: string }>) => {
    const g = ec2(PROD, 'security-group', 'sg', `sg/${name}`);
    return add({ id: g.id, provider: 'aws', type: 'aws.security-group', name, account: PROD, region: REGION, vpc: vpc.id, tags: prodTags('platform'), attrs: { description, ingress }, aliases: [g.bare] });
  };
  const albSg = sg('alb-public', 'HTTPS and HTTP from anywhere to the shop load balancer', [
    { protocol: 'tcp', port: '443', cidr: '0.0.0.0/0' },
    { protocol: 'tcp', port: '80', cidr: '0.0.0.0/0' },
  ]);
  const bastionSg = sg('bastion-ssh', 'SSH to the bastion', [{ protocol: 'tcp', port: '22', cidr: stage >= 6 ? '0.0.0.0/0' : '203.0.113.0/24' }]);
  const nodesSg = sg('eks-nodes', 'Node ports from inside the VPC', [{ protocol: 'tcp', port: '30000-32767', cidr: '10.0.0.0/16' }]);

  // ---- instances and volumes
  const instanceIds = new Map<string, string>();
  for (const spec of INSTANCES) {
    if ((spec.from ?? 0) > stage || (spec.until ?? Infinity) < stage) continue;
    const inst = ec2(PROD, 'instance', 'i', spec.name);
    instanceIds.set(spec.name, inst.id);
    add({
      id: inst.id,
      provider: 'aws',
      type: 'aws.ec2.instance',
      name: spec.name,
      ...inSubnet(spec.subnet),
      ...(spec.nodeGroup ? { cluster: CLUSTER } : {}),
      tags: { Name: spec.name, ...spec.tags },
      attrs: { instanceType: spec.type, state: 'running', privateIp: PRIVATE_IPS.get(spec.name)!, ...(spec.publicIp ? { publicIp: spec.publicIp } : {}) },
      aliases: [inst.bare, `host:${spec.name}`, ...(spec.aliases ?? [])],
    });
  }
  link(bastionSg, instanceIds.get('bastion-1')!, 'attached');
  for (const [name, instance, gib, tags, encrypted] of [
    ['pg-data', 'pg-primary-1', 4000, prodTags('platform'), true],
    ['es-data', 'es-search-1', 1000, searchTags, true],
    ['kafka-data', 'kafka-1', 1000, prodTags('platform'), false],
    ['tools-data', 'tools-1', 250, prodTags('platform', { app: 'internal-tools' }), true],
  ] as const) {
    const vol = ec2(PROD, 'volume', 'vol', name);
    const spec = INSTANCES.find((i) => i.name === instance)!;
    add({
      id: vol.id,
      provider: 'aws',
      type: 'aws.ec2.volume',
      name,
      ...inSubnet(spec.subnet),
      tags: { Name: name, ...tags },
      attrs: { size: `${gib} GiB`, volumeType: 'gp3', encrypted },
      aliases: [vol.bare],
    });
    link(vol.id, instanceIds.get(instance)!, 'attached');
  }
  link(instanceIds.get('pg-primary-1')!, instanceIds.get('pg-replica-1')!, 'replicates');
  // The shop's Redis, Elasticsearch and Kafka as the traces name them run on these hosts.
  link('redis', 'host:redis-1', 'runs_on');
  link('elasticsearch', 'host:es-search-1', 'runs_on');
  link('kafka:orders', 'host:kafka-1', 'runs_on');

  // ---- Kubernetes
  const eks = add({
    id: `arn:aws:eks:${REGION}:${PROD}:cluster/shop-prod`,
    provider: 'aws',
    type: 'aws.eks.cluster',
    name: 'shop-prod',
    account: PROD,
    region: REGION,
    vpc: vpc.id,
    tags: nodeTags,
    attrs: { version: '1.31', endpointPublicAccess: false },
    aliases: [CLUSTER, 'shop-prod'],
  });
  for (const [group, instanceType, desired] of [
    ['shop', 'm6i.2xlarge', 5],
    ['general', 'm6i.8xlarge', 10],
  ] as const) {
    const ng = add({
      id: `arn:aws:eks:${REGION}:${PROD}:nodegroup/shop-prod/${group}/${hex(`nodegroup/${group}`, 8)}-${hex(`nodegroup/${group}/2`, 4)}`,
      provider: 'aws',
      type: 'aws.eks.nodegroup',
      name: group,
      account: PROD,
      region: REGION,
      vpc: vpc.id,
      cluster: CLUSTER,
      tags: nodeTags,
      attrs: { instanceType, desiredSize: desired, capacityType: 'ON_DEMAND' },
    });
    link(eks, ng, 'contains');
    link(nodesSg, ng, 'attached');
    for (const spec of INSTANCES) if (spec.nodeGroup === group) link(ng, instanceIds.get(spec.name)!, 'contains');
  }
  const ns = add({ id: 'k8s:ns:shop-prod/shop', provider: 'k8s', type: 'k8s.namespace', name: 'shop', account: PROD, region: REGION, cluster: CLUSTER, tags: { env: 'prod' } });
  for (const d of DEPLOYMENTS) {
    add({
      id: `k8s:deploy:shop-prod/shop/${d.service}`,
      provider: 'k8s',
      type: 'k8s.deployment',
      name: d.service,
      account: PROD,
      region: REGION,
      cluster: CLUSTER,
      namespace: ns,
      service: d.service,
      tags: { team: d.team, env: 'prod', service: d.service },
      attrs: { replicas: d.replicas, image: `${PROD}.dkr.ecr.${REGION}.amazonaws.com/shop/${d.service}:${d.version(stage)}` },
    });
  }

  // ---- the way in: DNS, CDN, load balancer
  const alb = add({
    id: `arn:aws:elasticloadbalancing:${REGION}:${PROD}:loadbalancer/app/shop-prod-alb/${hex('alb', 16)}`,
    provider: 'aws',
    type: 'aws.elb.load-balancer',
    name: 'shop-prod-alb',
    account: PROD,
    region: REGION,
    vpc: vpc.id,
    tags: prodTags('platform', { service: 'api-gateway' }),
    attrs: { scheme: 'internet-facing', type: 'application', dnsName: `shop-prod-alb-${hash('alb/dns') % 1_000_000_000}.${REGION}.elb.amazonaws.com` },
  });
  link(albSg, alb, 'attached');
  const tg = add({
    id: `arn:aws:elasticloadbalancing:${REGION}:${PROD}:targetgroup/shop-prod-ingress/${hex('tg', 16)}`,
    provider: 'aws',
    type: 'aws.elb.target-group',
    name: 'shop-prod-ingress',
    account: PROD,
    region: REGION,
    vpc: vpc.id,
    tags: prodTags('platform'),
    attrs: { protocol: 'HTTP', port: 30080, targetType: 'instance', healthCheckPath: '/healthz' },
  });
  link(alb, tg, 'routes');
  for (const spec of INSTANCES) if (spec.nodeGroup === 'shop') link(tg, instanceIds.get(spec.name)!, 'routes');
  const cdn = add({
    id: `arn:aws:cloudfront::${PROD}:distribution/E2${hex('cdn', 12).toUpperCase()}`,
    provider: 'aws',
    type: 'aws.cloudfront.distribution',
    name: 'shop.acme-shop.com',
    account: PROD,
    region: null,
    tags: prodTags('web', { service: 'web-frontend' }),
    attrs: { domainName: `d${hex('cdn/domain', 13)}.cloudfront.net`, cnames: ['shop.acme-shop.com', 'www.acme-shop.com'], priceClass: 'PriceClass_100', webAcl: 'acme-shop-waf' },
  });
  const zone = add({
    id: `arn:aws:route53:::hostedzone/Z0${hex('zone/acme-shop.com', 18).toUpperCase()}`,
    provider: 'aws',
    type: 'aws.route53.zone',
    name: 'acme-shop.com',
    account: PROD,
    region: null,
    tags: prodTags('platform'),
    attrs: { private: false, records: 42 },
  });
  link(zone, cdn, 'routes');
  link(cdn, alb, 'routes');

  // ---- managed data stores
  const rds = (name: string, subnet: string, instanceClass: string, tags: Record<string, string>, multiAZ = false) =>
    add({
      id: `arn:aws:rds:${REGION}:${PROD}:db:${name}`,
      provider: 'aws',
      type: 'aws.rds.instance',
      name,
      ...inSubnet(subnet),
      tags,
      attrs: { engine: 'postgres', engineVersion: '16.4', instanceClass, multiAZ, storageEncrypted: true, publiclyAccessible: false },
    });
  rds('orders-db', 'data-1a', 'db.r6g.2xlarge', prodTags('payments', { service: 'checkout' }), true);
  rds('payments-db', 'data-1b', stage >= 2 ? 'db.r6g.xlarge' : 'db.r6g.large', prodTags('payments', { service: 'payments' }));
  rds('catalog-db', 'data-1c', 'db.r6g.large', prodTags('web', { service: 'catalog' }));
  add({
    id: `arn:aws:elasticache:${REGION}:${PROD}:cluster:sessions`,
    provider: 'aws',
    type: 'aws.elasticache.cluster',
    name: 'sessions',
    ...inSubnet('data-1b'),
    tags: prodTags('web', { service: 'web-frontend' }),
    attrs: { engine: 'redis', engineVersion: '7.1', nodeType: 'cache.r6g.large', nodes: 2, transitEncryption: true },
  });

  // ---- regional services (no VPC)
  const regional = { account: PROD, region: REGION };
  const bucket = (name: string, tags: Record<string, string>, extra: Record<string, string> = {}) =>
    add({
      id: `arn:aws:s3:::${name}`,
      provider: 'aws',
      type: 'aws.s3.bucket',
      name,
      ...regional,
      tags: { ...tags, ...extra },
      attrs: { versioning: true, encryption: 'aws:kms', blockPublicAccess: true },
    });
  const assets = bucket('acme-storefront-assets', prodTags('web', { service: 'web-frontend' }));
  bucket('acme-data-lake', prodTags('data'), stage >= 3 ? { classification: 'confidential' } : {});
  bucket('acme-logs-archive', prodTags('platform'));
  bucket('telemetry-archive-acme', prodTags('platform', { app: 'telemetry-archive' }));
  link(cdn, assets, 'routes');
  const lambda = (name: string, runtime: string, tags: Record<string, string>) =>
    add({ id: `arn:aws:lambda:${REGION}:${PROD}:function:${name}`, provider: 'aws', type: 'aws.lambda.function', name, ...regional, tags, attrs: { runtime, memorySize: 512, timeout: 30 } });
  const queue = add({
    id: `arn:aws:sqs:${REGION}:${PROD}:order-events`,
    provider: 'aws',
    type: 'aws.sqs.queue',
    name: 'order-events',
    ...regional,
    tags: prodTags('payments', { service: 'checkout' }),
    attrs: { fifo: false, visibilityTimeout: 30, encryption: 'SSE-SQS' },
  });
  const carts = add({
    id: `arn:aws:dynamodb:${REGION}:${PROD}:table/carts`,
    provider: 'aws',
    type: 'aws.dynamodb.table',
    name: 'carts',
    ...regional,
    tags: prodTags('payments', { service: 'checkout' }),
    attrs: { billingMode: 'PAY_PER_REQUEST', pointInTimeRecovery: true },
  });
  link(lambda('payments-webhooks', 'go1.x', prodTags('payments', { service: 'payments' })), queue, 'uses');
  link(lambda('cart-expiry', 'nodejs20.x', prodTags('payments', { service: 'checkout' })), carts, 'uses');
  if (stage >= 2) link(lambda('image-resize', 'nodejs20.x', prodTags('web', { service: 'catalog' })), assets, 'uses');

  // ---- shared services: the egress network every account's traffic leaves through
  const egressVpc = ec2(SHARED, 'vpc', 'vpc', 'vpc/egress-vpc');
  add({ id: egressVpc.id, provider: 'aws', type: 'aws.vpc', name: 'egress-vpc', account: SHARED, region: REGION, tags: { team: 'platform' }, attrs: { cidrBlock: '10.100.0.0/16' }, aliases: [egressVpc.bare] });
  const egressSubnet = ec2(SHARED, 'subnet', 'subnet', 'subnet/egress-public-1a');
  add({
    id: egressSubnet.id,
    provider: 'aws',
    type: 'aws.subnet',
    name: 'egress-public-1a',
    account: SHARED,
    region: REGION,
    zone: `${REGION}a`,
    vpc: egressVpc.id,
    tags: { team: 'platform' },
    attrs: { cidrBlock: '10.100.0.0/24', tier: 'public' },
    aliases: [egressSubnet.bare],
  });
  const egressIgw = ec2(SHARED, 'internet-gateway', 'igw', 'igw/egress-vpc');
  add({ id: egressIgw.id, provider: 'aws', type: 'aws.internet-gateway', name: 'egress-igw', account: SHARED, region: REGION, vpc: egressVpc.id, tags: { team: 'platform' }, aliases: [egressIgw.bare] });
  const egressNat = ec2(SHARED, 'natgateway', 'nat', 'nat');
  add({
    id: egressNat.id,
    provider: 'aws',
    type: 'aws.nat-gateway',
    name: 'egress-nat',
    account: SHARED,
    region: REGION,
    zone: `${REGION}a`,
    vpc: egressVpc.id,
    subnet: egressSubnet.id,
    tags: { team: 'platform' },
    attrs: { publicIp: '198.51.100.40', connectivity: 'public' },
    aliases: [egressNat.bare],
  });

  // ---- Google Cloud: the analytics project
  const gcp = { provider: 'gcp', account: ANALYTICS };
  const warehouse = add({
    id: `projects/${ANALYTICS}/datasets/warehouse`,
    ...gcp,
    type: 'gcp.bigquery.dataset',
    name: 'warehouse',
    region: 'us',
    tags: { team: 'data', env: 'prod' },
    attrs: { location: 'US', defaultTableExpirationDays: null },
  });
  const raw = add({ id: 'projects/_/buckets/acme-analytics-raw', ...gcp, type: 'gcp.storage.bucket', name: 'acme-analytics-raw', region: 'us', tags: { team: 'data' }, attrs: { storageClass: 'STANDARD', uniformAccess: true } });
  const run = (name: string) =>
    add({
      id: `projects/${ANALYTICS}/locations/us-central1/services/${name}`,
      ...gcp,
      type: 'gcp.run.service',
      name,
      region: 'us-central1',
      tags: { team: 'data', env: 'prod' },
      attrs: { ingress: 'internal', minInstances: 0, maxInstances: 10 },
    });
  const etl = run('etl-orders');
  link(etl, warehouse, 'uses');
  link(etl, raw, 'uses');
  link(etl, queue, 'uses');
  link(run('reporting-api'), warehouse, 'uses');

  return { resources, edges };
}

// ------------------------------------------------------------------ seeding

export interface CloudmapSeedOptions {
  ctx: Ctx;
  /** The story's present (ms); stages are replayed before it. */
  now?: number;
  /** Paged by the public exposure rule (absent: the rule only notifies the channels). */
  securityServiceId?: string | null;
  /** On-call service that gets the CloudWatch alarm on payments-db (absent: no alarm). */
  databaseServiceId?: string | null;
  /** Notified by every rule. */
  channelIds?: string[];
  log?: (message: string) => void;
}

export interface CloudmapSeedResult {
  resources: number;
  /** Changes recorded while replaying the stages (the baseline is silent). */
  changes: number;
  rules: number;
  /** Alerts and notices the rules fired on the first run. */
  fired: number;
  ms: number;
}

const UNTAGGED_TYPES = [
  'aws.ec2.instance',
  'aws.ec2.volume',
  'aws.rds.instance',
  'aws.s3.bucket',
  'aws.lambda.function',
  'aws.dynamodb.table',
  'aws.elasticache.cluster',
  'gcp.storage.bucket',
  'gcp.run.service',
  'gcp.bigquery.dataset',
];

async function saveFixture(ctx: Ctx, graph: ResourceGraph, at: Date): Promise<void> {
  const values = { data: graph as { resources: unknown[]; edges?: unknown[] }, resources: graph.resources.length, enabled: true, updatedAt: at };
  await ctx.db
    .insert(cloudmapFixtures)
    .values({ name: DEMO_FIXTURE, ...values, createdAt: at })
    .onConflictDoUpdate({ target: cloudmapFixtures.name, set: values });
}

/**
 * Seeds the inventory with six days of history, a CloudWatch alarm and three rules, then runs the
 * rules once. Seeding again only refreshes the inventory. Never throws: what fails is logged.
 */
export async function seedCloudmap(opts: CloudmapSeedOptions): Promise<CloudmapSeedResult> {
  const { ctx } = opts;
  const now = opts.now ?? Date.now();
  const log = opts.log ?? (() => undefined);
  const started = Date.now();
  const result: CloudmapSeedResult = { resources: 0, changes: 0, rules: 0, fired: 0, ms: 0 };
  const step = async (what: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      log(`Cloud map demo: ${what} failed: ${errorMessage(err)}`);
    }
  };
  const [existing] = await ctx.db.select({ id: cloudmapFixtures.id }).from(cloudmapFixtures).where(eq(cloudmapFixtures.name, DEMO_FIXTURE)).catch(() => []);
  const stages = existing ? [DEMO_STAGES.length - 1] : DEMO_STAGES.map((_, i) => i);
  for (const i of stages) {
    await step(`stage ${i}`, async () => {
      const at = existing ? now : now - DEMO_STAGES[i]!.ago;
      const graph = demoInventory(i);
      await saveFixture(ctx, graph, new Date(at));
      const run = await collectResources(ctx, { now: at, sources: [fixturesSource], force: true });
      result.resources = run.resources;
      result.changes += run.changes.length;
    });
  }
  if (existing) {
    result.ms = Date.now() - started;
    return result;
  }
  const stage2 = now - DEMO_STAGES[2]!.ago;
  await step('terraform event', async () => {
    await writeChangeEvent(ctx, {
      ts: stage2 - 3 * MINUTE,
      kind: 'infrastructure',
      title: 'terraform apply acme/infra#402: 1 added, 1 changed, 1 destroyed',
      text: 'Plan: `aws_lambda_function.image_resize` added, `aws_db_instance.payments` changed (db.r6g.large → db.r6g.xlarge), `aws_instance.legacy_cron` destroyed.',
      env: 'prod',
      tags: { env: 'prod', team: 'platform', terraform_run: 'run-acme-infra-402' },
      source: 'terraform',
      author: 'Terraform Cloud',
      url: 'https://github.com/acme/infra/pull/402',
      dedupKey: 'demo-cloudmap:terraform-402',
    });
  });
  if (opts.databaseServiceId) {
    const serviceId = opts.databaseServiceId;
    await step('payments-db alarm', async () => {
      await createAlert(ctx, {
        serviceId,
        summary: 'payments-db: database connections at 96% of max_connections',
        details:
          'CloudWatch alarm payments-db-connections-high: DatabaseConnections ≥ 1,450 for 3 datapoints within 3 minutes (max_connections 1,510). Payments requests waiting on Stripe hold their connections.',
        severity: 'high',
        source: 'cloudwatch',
        dedupKey: 'cloudwatch:payments-db:connections',
        meta: { resource: `arn:aws:rds:${REGION}:${PROD}:db:payments-db`, alarm: 'payments-db-connections-high', region: REGION },
      });
    });
  }
  const channelIds = opts.channelIds ?? [];
  const rules: Array<{ name: string; kind: string; severity: string; serviceId: string | null; config: RuleConfig }> = [
    { name: 'Public exposure turned on', kind: 'public_exposure', severity: 'critical', serviceId: opts.securityServiceId ?? null, config: {} },
    { name: 'Infrastructure changed outside Terraform or CI', kind: 'unmanaged_change', severity: 'low', serviceId: null, config: { windowMinutes: 30, scope: { providers: ['aws', 'gcp'] } } },
    { name: 'Resources without team and env tags', kind: 'untagged', severity: 'low', serviceId: null, config: { requiredTags: ['team', 'env'], scope: { providers: ['aws', 'gcp'], types: UNTAGGED_TYPES } } },
  ];
  await step('rules', async () => {
    const at = new Date(now);
    await ctx.db.insert(cloudmapRules).values(rules.map((r) => ({ ...r, config: r.config as Record<string, unknown>, channelIds, createdAt: at, updatedAt: at })));
    result.rules = rules.length;
    result.fired = await runRules(ctx, now, { force: true });
  });
  result.ms = Date.now() - started;
  return result;
}

export const seed: DemoSeed = async (kit) => {
  const list = await kit.ctx.db.select({ id: services.id, name: services.name }).from(services);
  const byName = (name: string) => list.find((s) => s.name.toLowerCase() === name)?.id ?? null;
  const out = await seedCloudmap({
    ctx: kit.ctx,
    now: kit.start,
    securityServiceId: byName('security') ?? byName('infrastructure'),
    // The alarm belongs with the payments outage: retries against Stripe pile up connections.
    databaseServiceId: kit.story.services.payments,
    channelIds: [kit.story.opsChannelId],
    log: kit.log,
  });
  if (!out.resources) return undefined;
  return { lines: [`Cloud map:    ${out.resources} resources in 3 accounts, 6 days of changes, ${out.rules} rules (/cloud-map)`] };
};
