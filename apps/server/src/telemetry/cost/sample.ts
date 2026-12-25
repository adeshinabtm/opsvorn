// Sample bills: 90 days of FOCUS 1.x exports for the Acme shop (AWS with three accounts, Google
// Cloud with two projects, and an LLM API), used by the demo and by "Load sample data". The data
// has weekly patterns, growth, a savings plan, a reserved instance bought upfront, spot capacity,
// untagged shared costs and one anomaly: a search reindex fleet left running.
import type { Ctx } from '../../engine/context';
import { addDays, type CostImport, dayRange, monthEnd, monthOf, monthStart } from '../../shared/cost';
import { csvCell } from './csv';
import { bytesOf } from './decode';
import { commitImport, createImport, ingestFile } from './ingest';

export interface SampleOptions {
  /** Last day of data (default: yesterday, UTC). */
  endDay?: string;
  days?: number;
  /** The anomaly starts this many days before endDay (default 5); negative disables it. */
  anomalyDaysAgo?: number;
}

export interface SampleFile {
  /** e.g. "aws-focus-2026-10.csv" */
  name: string;
  provider: string;
  period: string;
  csv: string;
  rows: number;
}

interface Account {
  provider: 'aws' | 'gcp' | 'openai';
  providerName: string;
  billingId: string;
  billingName: string;
  subId: string;
  subName: string;
}

const PAYER = { billingId: '123456789012', billingName: 'Acme Corp' };
const ACCOUNTS = {
  prod: { provider: 'aws', providerName: 'Amazon Web Services', ...PAYER, subId: '210987654321', subName: 'acme-prod' },
  staging: { provider: 'aws', providerName: 'Amazon Web Services', ...PAYER, subId: '345678901234', subName: 'acme-staging' },
  shared: { provider: 'aws', providerName: 'Amazon Web Services', ...PAYER, subId: '456789012345', subName: 'acme-shared-services' },
  analytics: { provider: 'gcp', providerName: 'Google Cloud', billingId: '01A2B3-C4D5E6-F7A8B9', billingName: 'Acme GCP billing', subId: 'acme-analytics', subName: 'Acme Analytics' },
  ai: { provider: 'gcp', providerName: 'Google Cloud', billingId: '01A2B3-C4D5E6-F7A8B9', billingName: 'Acme GCP billing', subId: 'acme-ai', subName: 'Acme AI' },
  llm: { provider: 'openai', providerName: 'OpenAI', billingId: 'org-acme', billingName: 'Acme', subId: 'proj-assistants', subName: 'Assistants' },
} satisfies Record<string, Account>;

export const SAMPLE_ACCOUNTS = ACCOUNTS;

interface Resource {
  account: Account;
  service: string;
  category: string;
  region: string;
  id: string;
  usageType: string;
  unit: string;
  /** List price per day. */
  daily: number;
  /** Usage quantity per day at the list price. */
  qty: number;
  pricing?: 'Standard' | 'Committed' | 'Dynamic';
  /** Effective discount off list (committed and spot). */
  discount?: number;
  /** Saturday and Sunday factor. */
  weekend?: number;
  /** Daily growth rate. */
  trend?: number;
  noise?: number;
  tags: Record<string, string>;
  /** Days before endDay the resource starts (inclusive); absent: always there. */
  startsDaysAgo?: number;
  /** Committed (reserved) from this many days before endDay; on demand before. */
  reservedDaysAgo?: number;
}

const EC2 = 'Amazon Elastic Compute Cloud';
const SAVINGS_PLAN_DISCOUNT = 0.28;
const RESERVED_DISCOUNT = 0.4;
const RI_DAYS_AGO = 45;
const AWS_REGION = 'us-east-1';

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic noise in [-1, 1] for a resource and day. */
const jitter = (key: string, day: string) => (hash(`${key}|${day}`) / 0xffffffff) * 2 - 1;
const hex = (key: string, n: number) => {
  let out = '';
  for (let i = 0; out.length < n; i++) out += hash(`${key}#${i}`).toString(16).padStart(8, '0');
  return out.slice(0, n);
};

const instance = (account: Account, name: string, type: string, hourly: number, tags: Record<string, string>, extra: Partial<Resource> = {}): Resource => ({
  account,
  service: EC2,
  category: 'Compute',
  region: AWS_REGION,
  id: `arn:aws:ec2:${AWS_REGION}:${account.subId}:instance/i-0${hex(name, 16)}`,
  usageType: `${extra.pricing === 'Dynamic' ? 'SpotUsage' : 'BoxUsage'}:${type}`,
  unit: 'Hrs',
  daily: hourly * 24,
  qty: 24,
  noise: 0.004,
  tags: { Name: name, ...tags },
  ...extra,
});

const volume = (account: Account, name: string, gib: number, tags: Record<string, string>): Resource => ({
  account,
  service: EC2,
  category: 'Storage',
  region: AWS_REGION,
  id: `arn:aws:ec2:${AWS_REGION}:${account.subId}:volume/vol-0${hex(name, 16)}`,
  usageType: 'EBS:VolumeUsage.gp3',
  unit: 'GB-Mo',
  daily: (gib * 0.08) / 30,
  qty: gib / 30,
  tags: { Name: name, ...tags },
});

const simple = (account: Account, service: string, category: string, id: string, usageType: string, daily: number, tags: Record<string, string>, extra: Partial<Resource> = {}): Resource => ({
  account,
  service,
  category,
  region: account.provider === 'aws' ? AWS_REGION : account.provider === 'gcp' ? 'us-central1' : '',
  id,
  usageType,
  unit: extra.unit ?? 'Units',
  daily,
  qty: extra.qty ?? daily * 10,
  noise: 0.06,
  tags,
  ...extra,
});

function resources(): Resource[] {
  const { prod, staging, shared, analytics, ai, llm } = ACCOUNTS;
  const platform = { team: 'platform', env: 'prod' };
  const infra = { ...platform, service: 'infrastructure' };
  const out: Resource[] = [];
  const committed = { pricing: 'Committed' as const, discount: SAVINGS_PLAN_DISCOUNT };
  // The Kubernetes nodes and databases the infrastructure pages show.
  for (const n of ['k8s-node-a1', 'k8s-node-a2', 'k8s-node-b1', 'k8s-node-b2', 'k8s-node-c1']) {
    out.push(instance(prod, n, 'm6i.2xlarge', 0.384, { ...platform, cluster: 'shop-prod' }, committed));
  }
  out.push(instance(prod, 'pg-primary-1', 'r6i.2xlarge', 0.504, infra, committed));
  out.push(instance(prod, 'pg-replica-1', 'r6i.2xlarge', 0.504, infra, committed));
  out.push(instance(prod, 'redis-1', 'r6g.large', 0.1008, infra));
  out.push(instance(prod, 'es-search-1', 'r6i.xlarge', 0.252, { team: 'search', env: 'prod', service: 'search' }));
  out.push(instance(prod, 'kafka-1', 'm6i.xlarge', 0.192, infra));
  for (let i = 1; i <= 10; i++) {
    out.push(
      instance(prod, `shop-prod-general-${String(i).padStart(2, '0')}`, 'm6i.8xlarge', 1.536, { ...platform, cluster: 'shop-prod' }, {
        ...(i <= 6 ? committed : {}),
        weekend: i > 7 ? 0.55 : 1,
      }),
    );
  }
  for (let i = 1; i <= 6; i++) out.push(instance(prod, `search-api-0${i}`, 'c6i.4xlarge', 0.68, { team: 'search', env: 'prod', service: 'search' }));
  for (let i = 1; i <= 4; i++) out.push(instance(prod, `web-0${i}`, 'c6i.2xlarge', 0.34, { team: 'web', env: 'prod', service: 'storefront' }));
  for (let i = 1; i <= 3; i++) out.push(instance(prod, `checkout-0${i}`, 'c6i.2xlarge', 0.34, { team: 'payments', env: 'prod', service: 'checkout' }));
  for (let i = 1; i <= 2; i++) out.push(instance(prod, `payments-api-0${i}`, 'c6i.xlarge', 0.17, { team: 'payments', env: 'prod', service: 'payments' }));
  for (let i = 1; i <= 4; i++) {
    out.push(instance(prod, `batch-spot-0${i}`, 'm6i.4xlarge', 0.768, { team: 'data', env: 'prod' }, { pricing: 'Dynamic', discount: 0.65, noise: 0.05, weekend: 0.4 }));
  }
  for (let i = 1; i <= 2; i++) {
    out.push(instance(prod, `gpu-inference-0${i}`, 'g5.2xlarge', 1.212, { team: 'ai', env: 'prod', service: 'ai-assistants' }, { startsDaysAgo: i === 2 ? 52 : undefined }));
  }
  out.push(instance(prod, 'tools-1', 't4g.large', 0.0672, { ...infra, app: 'internal-tools' }));
  // The anomaly: a search reindex fleet launched for a one-off job and never scaled back in.
  for (let i = 1; i <= 12; i++) {
    out.push(instance(prod, `search-reindex-${String(i).padStart(2, '0')}`, 'c6i.12xlarge', 2.04, { team: 'search', env: 'prod', service: 'search', job: 'reindex' }, { startsDaysAgo: -1 }));
  }
  out.push(volume(prod, 'shop-prod-nodes', 3600, { ...platform, cluster: 'shop-prod' }));
  out.push(volume(prod, 'pg-data', 4000, infra));
  out.push(volume(prod, 'es-data', 1000, { team: 'search', env: 'prod', service: 'search' }));
  out.push(volume(prod, 'kafka-data', 1000, infra));
  out.push(volume(prod, 'tools-data', 250, { ...infra, app: 'internal-tools' }));

  const rds = (name: string, type: string, hourly: number, tags: Record<string, string>, extra: Partial<Resource> = {}) =>
    simple(prod, 'Amazon Relational Database Service', 'Databases', `arn:aws:rds:${AWS_REGION}:${prod.subId}:db:${name}`, `InstanceUsage:${type}`, hourly * 24, tags, {
      unit: 'Hrs',
      qty: 24,
      noise: 0.002,
      ...extra,
    });
  out.push(rds('orders-db', 'db.r6g.2xlarge', 1.82, { team: 'payments', env: 'prod', service: 'checkout' }, { reservedDaysAgo: RI_DAYS_AGO }));
  out.push(rds('payments-db', 'db.r6g.xlarge', 0.91, { team: 'payments', env: 'prod', service: 'payments' }));
  out.push(rds('catalog-db', 'db.r6g.large', 0.227, { team: 'web', env: 'prod', service: 'storefront' }));
  out.push(
    simple(prod, 'Amazon Relational Database Service', 'Databases', `arn:aws:rds:${AWS_REGION}:${prod.subId}:db:orders-db`, 'RDS:Multi-AZ-GP3-Storage', 6.1, {
      team: 'payments',
      env: 'prod',
      service: 'checkout',
    }),
  );
  const s3 = (bucket: string, daily: number, tags: Record<string, string>, extra: Partial<Resource> = {}) =>
    simple(prod, 'Amazon Simple Storage Service', 'Storage', `arn:aws:s3:::${bucket}`, 'TimedStorage-ByteHrs', daily, tags, { unit: 'GB-Mo', qty: (daily * 30) / 0.023, noise: 0.01, ...extra });
  out.push(s3('acme-storefront-assets', 9.5, { team: 'web', env: 'prod', service: 'storefront' }));
  out.push(s3('acme-data-lake', 31, { team: 'data', env: 'prod' }, { trend: 0.003 }));
  out.push(s3('acme-logs-archive', 14, { team: 'platform', env: 'prod' }, { trend: 0.002 }));
  out.push(s3('telemetry-archive-acme', 0.2, { ...infra, app: 'telemetry-archive' }, { trend: 0.004 }));
  out.push(
    simple(prod, 'Amazon CloudFront', 'Networking', `arn:aws:cloudfront::${prod.subId}:distribution/E2${hex('cdn', 12).toUpperCase()}`, 'US-DataTransfer-Out-Bytes', 52, {
      team: 'web',
      env: 'prod',
      service: 'storefront',
    }, { unit: 'GB', qty: 52 / 0.085, weekend: 1.3, trend: 0.0015 }),
  );
  out.push(simple(prod, 'AWS Data Transfer', 'Networking', '', 'DataTransfer-Regional-Bytes', 18, {}, { unit: 'GB', qty: 1800 }));
  out.push(simple(prod, 'AWS Data Transfer', 'Networking', '', 'DataTransfer-Out-Bytes', 24, {}, { unit: 'GB', qty: 266, weekend: 1.2 }));
  out.push(simple(prod, 'Amazon ElastiCache', 'Databases', `arn:aws:elasticache:${AWS_REGION}:${prod.subId}:cluster:sessions`, 'NodeUsage:cache.r6g.large', 4.94, { team: 'web', env: 'prod', service: 'storefront' }, { unit: 'Hrs', qty: 24, noise: 0 }));
  out.push(simple(prod, 'Amazon Elastic Kubernetes Service', 'Compute', `arn:aws:eks:${AWS_REGION}:${prod.subId}:cluster/shop-prod`, 'AmazonEKS-Hours:perCluster', 2.4, { ...platform, cluster: 'shop-prod' }, { unit: 'Hrs', qty: 24, noise: 0 }));
  out.push(simple(prod, 'AWS Lambda', 'Compute', `arn:aws:lambda:${AWS_REGION}:${prod.subId}:function:payments-webhooks`, 'Lambda-GB-Second', 3.2, { team: 'payments', env: 'prod', service: 'payments' }, { weekend: 0.7 }));
  out.push(simple(prod, 'Amazon DynamoDB', 'Databases', `arn:aws:dynamodb:${AWS_REGION}:${prod.subId}:table/carts`, 'PayPerRequestThroughput', 11, { team: 'payments', env: 'prod', service: 'checkout' }, { weekend: 1.25 }));
  out.push(simple(prod, 'Amazon Simple Queue Service', 'Integration', `arn:aws:sqs:${AWS_REGION}:${prod.subId}:order-events`, 'Requests-Tier1', 1.6, { team: 'payments', env: 'prod', service: 'checkout' }));

  const stagingTags = { team: 'platform', env: 'staging' };
  for (let i = 1; i <= 3; i++) out.push(instance(staging, `staging-node-0${i}`, 'm6i.2xlarge', 0.384, stagingTags, { weekend: 0.15 }));
  out.push(simple(staging, 'Amazon Relational Database Service', 'Databases', `arn:aws:rds:${AWS_REGION}:${staging.subId}:db:staging-db`, 'InstanceUsage:db.t4g.large', 3.1, stagingTags, { unit: 'Hrs', qty: 24, noise: 0 }));
  out.push(simple(staging, 'Amazon Simple Storage Service', 'Storage', 'arn:aws:s3:::acme-staging-assets', 'TimedStorage-ByteHrs', 2, stagingTags, { noise: 0.01 }));

  // Shared services: untagged, split across the teams by an allocation rule.
  out.push(simple(shared, 'AmazonCloudWatch', 'Management and Governance', '', 'DataProcessing-Bytes', 27, {}, { unit: 'GB', qty: 54 }));
  out.push(simple(shared, 'Amazon Virtual Private Cloud', 'Networking', `arn:aws:ec2:${AWS_REGION}:${shared.subId}:natgateway/nat-0${hex('nat', 16)}`, 'NatGateway-Bytes', 34, {}, { unit: 'GB', qty: 755 }));
  out.push(simple(shared, 'Amazon GuardDuty', 'Security', '', 'PaidEventsAnalyzed', 7, {}));
  out.push(simple(shared, 'AWS Key Management Service', 'Security', '', 'KMS-Requests', 1.8, {}));
  out.push(simple(shared, 'Amazon Route 53', 'Networking', '', 'DNS-Queries', 1.2, {}));

  out.push(simple(analytics, 'BigQuery', 'Analytics', 'projects/acme-analytics/datasets/warehouse', 'Analysis', 62, { team: 'data' }, { region: 'us', unit: 'TiB', qty: 10, weekend: 0.35, noise: 0.12 }));
  out.push(simple(analytics, 'Cloud Storage', 'Storage', 'projects/_/buckets/acme-analytics-raw', 'Standard Storage US Multi-region', 11, { team: 'data' }, { region: 'us', trend: 0.002, noise: 0.01 }));
  out.push(simple(ai, 'Vertex AI', 'AI and Machine Learning', 'projects/acme-ai/locations/us-central1/endpoints/assistant-ranker', 'Online prediction', 38, { team: 'ai', service: 'ai-assistants' }, { trend: 0.008 }));
  out.push(simple(ai, 'Compute Engine', 'Compute', 'projects/acme-ai/zones/us-central1-a/instances/embedder-1', 'N1 Predefined Instance Core + Nvidia Tesla T4 GPU', 26, { team: 'ai', service: 'ai-assistants' }, { unit: 'Hrs', qty: 24, noise: 0.003 }));
  out.push(simple(llm, 'Chat completions', 'AI and Machine Learning', 'assistants-prod', 'gpt-4.1 input and output tokens', 29, { team: 'ai', service: 'ai-assistants' }, { unit: 'Tokens', qty: 9_000_000, trend: 0.01, noise: 0.09, weekend: 0.8 }));
  out.push(simple(llm, 'Embeddings', 'AI and Machine Learning', 'docs-indexer', 'text-embedding-3-small tokens', 3, { team: 'ai', service: 'ai-assistants' }, { unit: 'Tokens', qty: 150_000_000, noise: 0.2 }));
  return out;
}

const COLUMNS = [
  'BillingAccountId',
  'BillingAccountName',
  'BillingCurrency',
  'BillingPeriodStart',
  'BillingPeriodEnd',
  'ChargeCategory',
  'ChargeDescription',
  'ChargePeriodStart',
  'ChargePeriodEnd',
  'PricingCategory',
  'ProviderName',
  'PublisherName',
  'InvoiceIssuerName',
  'RegionId',
  'ResourceId',
  'ResourceName',
  'ServiceCategory',
  'ServiceName',
  'SubAccountId',
  'SubAccountName',
  'ConsumedQuantity',
  'ConsumedUnit',
  'BilledCost',
  'EffectiveCost',
  'ListCost',
  'Tags',
  'x_UsageType',
];

interface Line {
  account: Account;
  day: string;
  charge: 'Usage' | 'Purchase';
  description: string;
  pricing: string;
  region: string;
  resourceId: string;
  resourceName: string;
  category: string;
  service: string;
  qty: number;
  unit: string;
  billed: number;
  effective: number;
  list: number;
  tags: Record<string, string>;
  usageType: string;
}

const money = (v: number) => (Math.round(v * 1e6) / 1e6).toString();
const iso = (day: string) => `${day}T00:00:00Z`;

function lineCells(l: Line): string[] {
  const period = monthStart(l.day);
  return [
    l.account.billingId,
    l.account.billingName,
    'USD',
    iso(period),
    iso(addDays(monthEnd(l.day), 1)),
    l.charge,
    l.description,
    iso(l.day),
    iso(addDays(l.day, 1)),
    l.pricing,
    l.account.providerName,
    l.account.providerName,
    l.account.providerName,
    l.region,
    l.resourceId,
    l.resourceName,
    l.category,
    l.service,
    l.account.subId,
    l.account.subName,
    money(l.qty),
    l.unit,
    money(l.billed),
    money(l.effective),
    money(l.list),
    Object.keys(l.tags).length ? JSON.stringify(l.tags) : '',
    l.usageType,
  ];
}

const yesterday = () => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);

/** Generates the sample exports, one file per provider and billing month. */
export function sampleCostFiles(opts: SampleOptions = {}): SampleFile[] {
  const end = opts.endDay ?? yesterday();
  const days = Math.min(Math.max(Math.floor(opts.days ?? 90), 7), 400);
  const anomalyDaysAgo = opts.anomalyDaysAgo ?? 5;
  const start = addDays(end, -(days - 1));
  const list = resources();
  const lines: Line[] = [];
  dayRange(start, end).forEach((day, index) => {
    const ago = days - 1 - index;
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    let planFee = 0;
    for (const r of list) {
      if (r.startsDaysAgo !== undefined) {
        const startsAgo = r.startsDaysAgo === -1 ? anomalyDaysAgo : r.startsDaysAgo;
        if (startsAgo < 0 || ago > startsAgo) continue;
      }
      const factor = (weekend ? (r.weekend ?? 1) : 1) * (1 + (r.trend ?? 0)) ** index * (1 + (r.noise ?? 0) * jitter(r.id || r.usageType, day));
      const list$ = r.daily * factor;
      let pricing = r.pricing ?? 'Standard';
      let billed = list$;
      let effective = list$;
      if (r.reservedDaysAgo !== undefined && ago <= r.reservedDaysAgo) {
        pricing = 'Committed';
        billed = 0;
        effective = r.daily * (1 - RESERVED_DISCOUNT);
      } else if (pricing === 'Committed') {
        billed = 0;
        effective = list$ * (1 - (r.discount ?? 0));
        planFee += effective;
      } else if (pricing === 'Dynamic') {
        billed = effective = list$ * (1 - (r.discount ?? 0));
      }
      lines.push({
        account: r.account,
        day,
        charge: 'Usage',
        description: `${r.usageType} usage`,
        pricing,
        region: r.region,
        resourceId: r.id,
        resourceName: r.tags.Name ?? (r.id.split(/[/:]/).pop() || ''),
        category: r.category,
        service: r.service,
        qty: r.qty * factor,
        unit: r.unit,
        billed,
        effective,
        list: list$,
        tags: r.tags,
        usageType: r.usageType,
      });
      // The reserved instance was paid upfront for a year on the day it was bought.
      if (r.reservedDaysAgo === ago) {
        lines.push({
          account: r.account,
          day,
          charge: 'Purchase',
          description: `1-year all upfront reservation for ${r.usageType.split(':').pop()}`,
          pricing: 'Committed',
          region: r.region,
          resourceId: `${r.id}:reservation`,
          resourceName: `${r.id.split(':').pop()} reservation`,
          category: r.category,
          service: r.service,
          qty: 1,
          unit: 'Reservation',
          billed: r.daily * (1 - RESERVED_DISCOUNT) * 365,
          effective: 0,
          list: 0,
          tags: r.tags,
          usageType: `HeavyUsage:${r.usageType.split(':').pop()}`,
        });
      }
    }
    // The compute savings plan bills its hourly commitment; usage it covers is billed at zero.
    lines.push({
      account: ACCOUNTS.prod,
      day,
      charge: 'Purchase',
      description: 'Compute Savings Plan, 1 year, no upfront',
      pricing: 'Committed',
      region: '',
      resourceId: `arn:aws:savingsplans::${PAYER.billingId}:savingsplan/${hex('plan', 8)}-${hex('plan2', 4)}`,
      resourceName: 'Compute Savings Plan',
      category: 'Compute',
      service: 'Savings Plans for AWS Compute usage',
      qty: 24,
      unit: 'Hrs',
      billed: planFee,
      effective: 0,
      list: 0,
      tags: {},
      usageType: 'ComputeSP:1yrNoUpfront',
    });
  });

  const files = new Map<string, { provider: string; period: string; lines: string[] }>();
  for (const l of lines) {
    const period = monthOf(l.day);
    const key = `${l.account.provider}|${period}`;
    let f = files.get(key);
    if (!f) files.set(key, (f = { provider: l.account.provider, period, lines: [] }));
    f.lines.push(lineCells(l).map(csvCell).join(','));
  }
  return [...files.values()]
    .sort((a, b) => a.period.localeCompare(b.period) || a.provider.localeCompare(b.provider))
    .map((f) => ({
      name: `${f.provider}-focus-${f.period}.csv`,
      provider: f.provider,
      period: f.period,
      csv: `${COLUMNS.join(',')}\r\n${f.lines.join('\r\n')}\r\n`,
      rows: f.lines.length,
    }));
}

export const SAMPLE_IMPORT_NAME = 'Sample data (Acme)';

/**
 * Imports the sample exports as one import. Re-running replaces the previous sample rows (same
 * scopes and days). Nobody is notified about the sample's anomaly or budgets.
 */
export async function importSampleData(ctx: Ctx, opts: SampleOptions & { userId?: string | null } = {}): Promise<CostImport> {
  const id = await createImport(ctx, { name: SAMPLE_IMPORT_NAME, userId: opts.userId });
  for (const file of sampleCostFiles(opts)) await ingestFile(ctx, id, bytesOf(file.csv), { format: 'focus', fileName: file.name });
  return commitImport(ctx, id, { notify: false });
}
