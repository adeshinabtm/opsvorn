// Billing export formats: header normalization, format detection, and row mappers that turn FOCUS,
// AWS CUR (1.0 and 2.0), Azure cost details and Google Cloud billing rows into one FOCUS-like row.
import type { CostFormat } from '../../shared/cost';
import { normalizeTagKey } from '../../shared/cost';

export interface CostRow {
  day: string;
  billingPeriod: string;
  provider: string;
  billingAccountId: string;
  billingAccountName: string;
  subAccountId: string;
  subAccountName: string;
  service: string;
  serviceCategory: string;
  region: string;
  resourceId: string;
  usageType: string;
  chargeCategory: string;
  pricingCategory: string;
  tags: Record<string, string>;
  currency: string;
  billedCost: number;
  effectiveCost: number;
  listCost: number;
  usageQuantity: number;
  usageUnit: string;
}

/** A row that cannot be used (bad date, unparseable cost); it is counted and skipped. */
export class RowError extends Error {}

/** "lineItem/UnblendedCost", "BilledCost", "Cost ($)", "service.description" → snake_case. */
export function normalizeHeader(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/\(.*?\)/g, ' ')
    .split('/')
    .map((part) =>
      part
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, ''),
    )
    .filter(Boolean)
    .join('_');
}

const COST_COLUMNS = ['cost_in_billing_currency', 'cost', 'pre_tax_cost', 'cost_in_usd', 'unrounded_cost'];

/** Picks the export format from the header row, or null when unknown. */
export function detectFormat(headers: string[]): CostFormat | null {
  const h = new Set(headers.map(normalizeHeader));
  const any = (...names: string[]) => names.some((n) => h.has(n));
  if (any('billed_cost') && any('charge_period_start', 'billing_period_start')) return 'focus';
  if (any('line_item_unblended_cost', 'line_item_line_item_type')) return 'aws_cur';
  if (any('meter_category', 'meter_name', 'consumed_service') && any(...COST_COLUMNS)) return 'azure';
  if (any('service_description', 'sku_description') && any(...COST_COLUMNS) && any('usage_start_time', 'usage_start_date', 'invoice_month')) {
    return 'gcp';
  }
  return null;
}

// ---------------------------------------------------------------- value parsing

/** Parses a money or quantity cell: "", "1,234.5", "(12.30)", "12,5", "1.2E-5". Empty is 0. */
export function parseNum(value: string): number {
  let s = value.trim();
  if (!s) return 0;
  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[$€£¥\s]/g, '');
  if (s.includes(',')) {
    const comma = s.lastIndexOf(',');
    const dot = s.lastIndexOf('.');
    if (dot > comma) s = s.replace(/,/g, '');
    else if (dot >= 0) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, '');
    else s = s.replace(',', '.');
  }
  const n = Number(s);
  if (!Number.isFinite(n)) throw new RowError(`not a number: "${value.slice(0, 40)}"`);
  return negative ? -n : n;
}

const pad = (n: number) => String(n).padStart(2, '0');

function validDay(y: number, m: number, d: number): string | null {
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** A UTC day from ISO dates and timestamps (offsets honoured), "MM/DD/YYYY" (or DD/MM when unambiguous) and "YYYYMMDD". */
export function parseDay(value: string): string | null {
  const s = value.trim();
  if (!s) return null;
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ](.*)$)/.exec(s);
  if (m) {
    const rest = (m[4] ?? '').trim();
    if (rest && /([+-]\d{2}:?\d{2}|Z)$/.test(rest) && !/^00:00(:00(\.0+)?)?(Z|[+-]00:?00)$/.test(rest)) {
      const ms = Date.parse(s.replace(' ', 'T').replace(/ UTC$/, 'Z'));
      if (Number.isFinite(ms)) return new Date(ms).toISOString().slice(0, 10);
    }
    return validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  }
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    return a > 12 ? validDay(Number(m[3]), b, a) : validDay(Number(m[3]), a, b);
  }
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return validDay(Number(m[1]), Number(m[2]), Number(m[3]));
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;
}

/** "2026-11-01T00:00:00Z", "2026-11", "202611" → "2026-11". */
export function parsePeriod(value: string): string | null {
  const s = value.trim();
  let m = /^(\d{4})(\d{2})$/.exec(s);
  if (m) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? `${m[1]}-${m[2]}` : null;
  m = /^(\d{4})-(\d{2})$/.exec(s);
  if (m) return s;
  const day = parseDay(s);
  if (!day) return null;
  // A period start written as local midnight east of UTC ("2026-10-31T23:00:00Z") belongs to the next month.
  const hour = /[T ](\d{2}):/.exec(s);
  if (hour && Number(hour[1]) >= 12) {
    const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    if (next.endsWith('-01')) return next.slice(0, 7);
  }
  return day.slice(0, 7);
}

const MAX_TAGS = 50;

/** Tags from a JSON object, a JSON array of {key, value}, or Azure's brace-less `"k": "v"` list. */
export function parseTags(value: string): Record<string, string> {
  const s = value.trim();
  if (!s || s === '{}' || s === '[]' || s === 'null') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(s);
  } catch {
    try {
      parsed = JSON.parse(`{${s}}`);
    } catch {
      return {};
    }
  }
  const out: Record<string, string> = {};
  const put = (k: unknown, v: unknown) => {
    if (typeof k !== 'string' || Object.keys(out).length >= MAX_TAGS) return;
    const key = normalizeTagKey(k);
    if (!key) return;
    out[key] = (v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v)).slice(0, 256);
  };
  if (Array.isArray(parsed)) {
    for (const item of parsed) if (item && typeof item === 'object') put((item as { key?: unknown }).key, (item as { value?: unknown }).value);
  } else if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed)) put(k, v);
  }
  return out;
}

export function providerSlug(name: string): string {
  const s = name.trim().toLowerCase();
  if (!s) return 'unknown';
  if (s === 'aws' || s.includes('amazon')) return 'aws';
  if (s.includes('azure') || s.includes('microsoft')) return 'azure';
  if (s === 'gcp' || s.includes('google')) return 'gcp';
  if (s === 'oci' || s.includes('oracle')) return 'oci';
  return s.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'unknown';
}

function chargeCategory(value: string): string {
  const s = value.trim().toLowerCase();
  if (!s || s === 'usage') return 'Usage';
  if (s === 'purchase') return 'Purchase';
  if (s === 'tax') return 'Tax';
  if (s === 'credit' || s === 'refund') return 'Credit';
  return 'Adjustment';
}

function pricingCategory(value: string): string {
  const s = value.trim().toLowerCase().replace(/[^a-z]/g, '');
  if (!s) return '';
  if (s === 'standard' || s === 'ondemand') return 'Standard';
  if (s.startsWith('commit') || s === 'reservation' || s === 'savingsplan' || s === 'reserved') return 'Committed';
  if (s === 'dynamic' || s === 'spot') return 'Dynamic';
  return 'Other';
}

// ---------------------------------------------------------------- service names and categories

const AWS_SERVICES: Record<string, [string, string]> = {
  AmazonEC2: ['Amazon EC2', 'Compute'],
  AmazonECS: ['Amazon ECS', 'Compute'],
  AmazonEKS: ['Amazon EKS', 'Compute'],
  AmazonECR: ['Amazon ECR', 'Compute'],
  AWSLambda: ['AWS Lambda', 'Compute'],
  AmazonLightsail: ['Amazon Lightsail', 'Compute'],
  ComputeSavingsPlans: ['Savings Plans', 'Compute'],
  AmazonRDS: ['Amazon RDS', 'Databases'],
  AmazonDynamoDB: ['Amazon DynamoDB', 'Databases'],
  AmazonElastiCache: ['Amazon ElastiCache', 'Databases'],
  AmazonDocDB: ['Amazon DocumentDB', 'Databases'],
  AmazonNeptune: ['Amazon Neptune', 'Databases'],
  AmazonMemoryDB: ['Amazon MemoryDB', 'Databases'],
  AmazonRedshift: ['Amazon Redshift', 'Analytics'],
  AmazonAthena: ['Amazon Athena', 'Analytics'],
  AWSGlue: ['AWS Glue', 'Analytics'],
  AmazonKinesis: ['Amazon Kinesis', 'Analytics'],
  AmazonKinesisFirehose: ['Amazon Data Firehose', 'Analytics'],
  AmazonES: ['Amazon OpenSearch Service', 'Analytics'],
  AmazonOpenSearchService: ['Amazon OpenSearch Service', 'Analytics'],
  AmazonMSK: ['Amazon MSK', 'Integration'],
  AmazonSNS: ['Amazon SNS', 'Integration'],
  AWSQueueService: ['Amazon SQS', 'Integration'],
  AmazonSQS: ['Amazon SQS', 'Integration'],
  AWSEvents: ['Amazon EventBridge', 'Integration'],
  AmazonApiGateway: ['Amazon API Gateway', 'Networking'],
  AmazonS3: ['Amazon S3', 'Storage'],
  AmazonEFS: ['Amazon EFS', 'Storage'],
  AmazonFSx: ['Amazon FSx', 'Storage'],
  AWSBackup: ['AWS Backup', 'Storage'],
  AmazonS3GlacierDeepArchive: ['S3 Glacier Deep Archive', 'Storage'],
  AmazonCloudFront: ['Amazon CloudFront', 'Networking'],
  AmazonRoute53: ['Amazon Route 53', 'Networking'],
  AmazonVPC: ['Amazon VPC', 'Networking'],
  AWSDataTransfer: ['AWS Data Transfer', 'Networking'],
  AWSELB: ['Elastic Load Balancing', 'Networking'],
  AWSDirectConnect: ['AWS Direct Connect', 'Networking'],
  AmazonCloudWatch: ['Amazon CloudWatch', 'Management and Governance'],
  AWSCloudTrail: ['AWS CloudTrail', 'Management and Governance'],
  AWSConfig: ['AWS Config', 'Management and Governance'],
  AWSSystemsManager: ['AWS Systems Manager', 'Management and Governance'],
  AWSCostExplorer: ['AWS Cost Explorer', 'Management and Governance'],
  awskms: ['AWS KMS', 'Security'],
  AWSSecretsManager: ['AWS Secrets Manager', 'Security'],
  AmazonGuardDuty: ['Amazon GuardDuty', 'Security'],
  awswaf: ['AWS WAF', 'Security'],
  AWSShield: ['AWS Shield', 'Security'],
  AmazonInspectorV2: ['Amazon Inspector', 'Security'],
  AmazonSageMaker: ['Amazon SageMaker', 'AI and Machine Learning'],
  AmazonBedrock: ['Amazon Bedrock', 'AI and Machine Learning'],
  AWSSupportBusiness: ['AWS Support (Business)', 'Other'],
  AWSSupportEnterprise: ['AWS Support (Enterprise)', 'Other'],
  AWSDeveloperSupport: ['AWS Support (Developer)', 'Other'],
};

function awsService(code: string, productName: string, usageType: string): [string, string] {
  const known = AWS_SERVICES[code];
  let [name, category] = known ?? [productName || code || 'Unknown', 'Other'];
  if (code === 'AmazonEC2') {
    if (/EBS:|EBSOptimized|SnapshotUsage/i.test(usageType)) category = 'Storage';
    else if (/DataTransfer|NatGateway|LoadBalancer|VpcEndpoint|ElasticIP|PublicIPv4/i.test(usageType)) category = 'Networking';
  }
  return [name, category];
}

const FOCUS_CATEGORIES = new Set([
  'AI and Machine Learning',
  'Analytics',
  'Business Applications',
  'Compute',
  'Databases',
  'Developer Tools',
  'Multicloud',
  'Identity',
  'Integration',
  'Internet of Things',
  'Management and Governance',
  'Media',
  'Migration',
  'Mobile',
  'Networking',
  'Security',
  'Storage',
  'Web',
  'Other',
]);

const CATEGORY_KEYWORDS: Array<[RegExp, string]> = [
  [/openai|cognitive|machine learning|vertex|\bai\b|bedrock|sagemaker|gemini/i, 'AI and Machine Learning'],
  [/kubernetes|virtual machine|compute|container|functions|cloud run|app engine|batch|instances/i, 'Compute'],
  [/sql|database|cosmos|redis|memorystore|spanner|firestore|bigtable|datastore|cache/i, 'Databases'],
  [/storage|backup|disk|filestore|archive/i, 'Storage'],
  [/bandwidth|network|load balanc|dns|cdn|front door|gateway|vpn|nat|ip address|interconnect/i, 'Networking'],
  [/bigquery|synapse|data factory|databricks|dataflow|dataproc|analytics|stream|looker/i, 'Analytics'],
  [/pub\/sub|event hub|service bus|event grid|logic apps|api management|messag/i, 'Integration'],
  [/monitor|logging|log analytics|insights|automation|advisor|policy/i, 'Management and Governance'],
  [/key vault|kms|key management|secret|security|defender|sentinel|armor/i, 'Security'],
  [/app service|static web|web app/i, 'Web'],
  [/artifact|devops|build|source repositories/i, 'Developer Tools'],
];

/** A FOCUS service category from a provider's own category or service name. */
export function categoryFor(name: string, hint = ''): string {
  const h = hint.trim().replace('AI + Machine Learning', 'AI and Machine Learning');
  if (h === 'Containers') return 'Compute';
  if (FOCUS_CATEGORIES.has(h)) return h;
  for (const [re, category] of CATEGORY_KEYWORDS) if (re.test(name)) return category;
  return 'Other';
}

// ---------------------------------------------------------------- mappers

type Get = (cells: string[]) => string;

class Columns {
  readonly index = new Map<string, number>();
  constructor(readonly raw: string[]) {
    raw.forEach((h, i) => {
      const key = normalizeHeader(h);
      if (key && !this.index.has(key)) this.index.set(key, i);
    });
  }
  has(...names: string[]) {
    return names.some((n) => this.index.has(n));
  }
  /** Reader for the first existing column among `names` ("" when none exists). */
  get(...names: string[]): Get {
    for (const n of names) {
      const i = this.index.get(n);
      if (i !== undefined) return (cells) => (cells[i] ?? '').trim();
    }
    return () => '';
  }
}

const cap = (s: string, n = 256) => (s.length > n ? s.slice(0, n) : s);

export type RowMapper = (cells: string[]) => CostRow | null;

function finish(row: CostRow): CostRow | null {
  if (row.billedCost === 0 && row.effectiveCost === 0 && row.listCost === 0) return null;
  row.billingAccountId = cap(row.billingAccountId, 128);
  row.subAccountId = cap(row.subAccountId, 128);
  row.billingAccountName = cap(row.billingAccountName);
  row.subAccountName = cap(row.subAccountName);
  row.service = cap(row.service, 128);
  row.region = cap(row.region, 64);
  row.resourceId = cap(row.resourceId, 512);
  row.usageType = cap(row.usageType);
  row.currency = (row.currency || 'USD').toUpperCase().slice(0, 8);
  row.usageUnit = cap(row.usageUnit, 64);
  return row;
}

function requireDay(value: string, column: string): string {
  const day = parseDay(value);
  if (!day) throw new RowError(`invalid ${column}: "${value.slice(0, 40)}"`);
  return day;
}

function focusMapper(c: Columns): RowMapper {
  const billed = c.get('billed_cost');
  const effective = c.get('effective_cost', 'amortized_cost');
  const list = c.get('list_cost');
  const start = c.get('charge_period_start');
  const periodStart = c.get('billing_period_start');
  const provider = c.get('service_provider_name', 'provider_name', 'provider', 'invoice_issuer_name', 'publisher_name');
  const billingAccountId = c.get('billing_account_id');
  const billingAccountName = c.get('billing_account_name');
  const subAccountId = c.get('sub_account_id');
  const subAccountName = c.get('sub_account_name');
  const service = c.get('service_name');
  const category = c.get('service_category');
  const region = c.get('region_id', 'region', 'region_name', 'availability_zone');
  const resource = c.get('resource_id', 'resource_name');
  const usageType = c.get('x_usage_type', 'sku_meter', 'charge_description', 'sku_id');
  const charge = c.get('charge_category', 'charge_type');
  const pricing = c.get('pricing_category');
  const currency = c.get('billing_currency', 'currency');
  const quantity = c.get('consumed_quantity', 'pricing_quantity', 'usage_quantity');
  const unit = c.get('consumed_unit', 'pricing_unit', 'usage_unit');
  const tags = c.get('tags');
  const hasEffective = c.has('effective_cost', 'amortized_cost');
  const hasList = c.has('list_cost');
  return (cells) => {
    const startValue = start(cells) || periodStart(cells);
    const day = requireDay(startValue, 'ChargePeriodStart');
    const b = parseNum(billed(cells));
    const svc = service(cells);
    return finish({
      day,
      billingPeriod: parsePeriod(periodStart(cells)) ?? day.slice(0, 7),
      provider: providerSlug(provider(cells)),
      billingAccountId: billingAccountId(cells),
      billingAccountName: billingAccountName(cells),
      subAccountId: subAccountId(cells),
      subAccountName: subAccountName(cells),
      service: svc,
      serviceCategory: categoryFor(svc, category(cells)),
      region: region(cells).toLowerCase(),
      resourceId: resource(cells),
      usageType: usageType(cells),
      chargeCategory: chargeCategory(charge(cells)),
      pricingCategory: pricingCategory(pricing(cells)),
      tags: parseTags(tags(cells)),
      currency: currency(cells),
      billedCost: b,
      effectiveCost: hasEffective ? parseNum(effective(cells)) : b,
      listCost: hasList ? parseNum(list(cells)) : b,
      usageQuantity: parseNum(quantity(cells)),
      usageUnit: unit(cells),
    });
  };
}

function awsMapper(c: Columns): RowMapper {
  const type = c.get('line_item_line_item_type');
  const start = c.get('line_item_usage_start_date');
  const interval = c.get('identity_time_interval');
  const periodStart = c.get('bill_billing_period_start_date');
  const payer = c.get('bill_payer_account_id');
  const payerName = c.get('bill_payer_account_name');
  const account = c.get('line_item_usage_account_id');
  const accountName = c.get('line_item_usage_account_name');
  const code = c.get('line_item_product_code', 'product_servicecode');
  const productName = c.get('product_product_name');
  const usageType = c.get('line_item_usage_type', 'product_usagetype');
  const resource = c.get('line_item_resource_id');
  const region = c.get('product_region_code', 'product_region');
  const zone = c.get('line_item_availability_zone');
  const unblended = c.get('line_item_unblended_cost');
  const publicCost = c.get('pricing_public_on_demand_cost');
  const term = c.get('pricing_term');
  const quantity = c.get('line_item_usage_amount');
  const unit = c.get('pricing_unit');
  const currency = c.get('line_item_currency_code');
  const spEffective = c.get('savings_plan_savings_plan_effective_cost');
  const spTotal = c.get('savings_plan_total_commitment_to_date');
  const spUsed = c.get('savings_plan_used_commitment');
  const riEffective = c.get('reservation_effective_cost');
  const riUnusedUpfront = c.get('reservation_unused_amortized_upfront_fee_for_billing_period');
  const riUnusedRecurring = c.get('reservation_unused_recurring_fee');
  const riArn = c.get('reservation_reservation_a_r_n', 'reservation_reservation_arn');
  const tagJson = c.get('resource_tags');
  const tagColumns: Array<[number, string]> = [];
  c.raw.forEach((h, i) => {
    const norm = normalizeHeader(h);
    if (/^resourceTags\//i.test(h)) tagColumns.push([i, normalizeTagKey(h.slice(h.indexOf('/') + 1))]);
    else if (norm.startsWith('resource_tags_')) tagColumns.push([i, normalizeTagKey(norm.slice('resource_tags_'.length))]);
  });
  const hasPublic = c.has('pricing_public_on_demand_cost');

  return (cells) => {
    const t = type(cells);
    const day = requireDay(start(cells) || interval(cells).split('/')[0] || '', 'lineItem/UsageStartDate');
    const cost = parseNum(unblended(cells));
    let effective = cost;
    switch (t) {
      case 'SavingsPlanCoveredUsage':
        effective = parseNum(spEffective(cells));
        break;
      case 'SavingsPlanRecurringFee':
        effective = parseNum(spTotal(cells)) - parseNum(spUsed(cells));
        break;
      case 'SavingsPlanNegation':
      case 'SavingsPlanUpfrontFee':
        effective = 0;
        break;
      case 'DiscountedUsage':
        effective = parseNum(riEffective(cells));
        break;
      case 'RIFee':
        effective = parseNum(riUnusedUpfront(cells)) + parseNum(riUnusedRecurring(cells));
        break;
      case 'Fee':
        if (riArn(cells)) effective = 0;
        break;
    }
    const usage = usageType(cells);
    const [service, category] = awsService(code(cells), productName(cells), usage);
    const charge =
      t === 'Tax'
        ? 'Tax'
        : t === 'Credit' || t === 'Refund' || t.endsWith('Discount')
          ? 'Credit'
          : t === 'Fee' || t === 'RIFee' || t === 'SavingsPlanRecurringFee' || t === 'SavingsPlanUpfrontFee'
            ? 'Purchase'
            : t === '' || t === 'Usage' || t === 'DiscountedUsage' || t === 'SavingsPlanCoveredUsage' || t === 'SavingsPlanNegation'
              ? 'Usage'
              : 'Adjustment';
    const pricing =
      t === 'DiscountedUsage' || t === 'SavingsPlanCoveredUsage'
        ? 'Committed'
        : /SpotUsage/i.test(usage) || /spot/i.test(term(cells))
          ? 'Dynamic'
          : t === 'Usage'
            ? 'Standard'
            : '';
    const tags = parseTags(tagJson(cells));
    for (const [i, key] of tagColumns) {
      const v = (cells[i] ?? '').trim();
      if (v && key && Object.keys(tags).length < MAX_TAGS) tags[key] = v.slice(0, 256);
    }
    const publicPrice = hasPublic ? parseNum(publicCost(cells)) : 0;
    const commitmentFee = t === 'RIFee' || t === 'SavingsPlanRecurringFee' || t === 'SavingsPlanUpfrontFee' || (t === 'Fee' && !!riArn(cells));
    return finish({
      day,
      billingPeriod: parsePeriod(periodStart(cells)) ?? day.slice(0, 7),
      provider: 'aws',
      billingAccountId: payer(cells),
      billingAccountName: payerName(cells),
      subAccountId: account(cells),
      subAccountName: accountName(cells),
      service,
      serviceCategory: category,
      region: region(cells) || zone(cells).replace(/[a-z]$/, ''),
      resourceId: resource(cells),
      usageType: usage,
      chargeCategory: charge,
      pricingCategory: pricing,
      tags,
      currency: currency(cells),
      billedCost: cost,
      effectiveCost: effective,
      // The list view prices usage on demand: commitment fees and credits have no part in it.
      listCost: charge === 'Usage' ? publicPrice || (t === 'Usage' ? cost : 0) : charge === 'Credit' || commitmentFee ? 0 : cost,
      usageQuantity: parseNum(quantity(cells)),
      usageUnit: unit(cells),
    });
  };
}

function azureMapper(c: Columns): RowMapper {
  const date = c.get('date', 'usage_date_time', 'usage_date');
  const periodStart = c.get('billing_period_start_date');
  const accountId = c.get('billing_account_id', 'billing_profile_id', 'enrollment_number');
  const accountName = c.get('billing_account_name', 'billing_profile_name');
  const subId = c.get('subscription_id', 'subscription_guid');
  const subName = c.get('subscription_name');
  const meterCategory = c.get('meter_category', 'consumed_service');
  const subCategory = c.get('meter_sub_category');
  const meterName = c.get('meter_name');
  const family = c.get('service_family');
  const location = c.get('resource_location', 'meter_region');
  const resource = c.get('resource_id', 'instance_name', 'instance_id');
  const resourceGroup = c.get('resource_group', 'resource_group_name');
  const chargeType = c.get('charge_type');
  const pricingModel = c.get('pricing_model');
  const cost = c.get(...COST_COLUMNS);
  const payg = c.get('payg_cost_in_billing_currency', 'pay_g_cost_in_billing_currency');
  const paygPrice = c.get('pay_g_price', 'payg_price');
  const quantity = c.get('quantity');
  const unit = c.get('unit_of_measure');
  const currency = c.get('billing_currency', 'billing_currency_code', 'currency');
  const tagsCol = c.get('tags');
  const hasPayg = c.has('payg_cost_in_billing_currency', 'pay_g_cost_in_billing_currency');
  const hasPaygPrice = c.has('pay_g_price', 'payg_price');
  return (cells) => {
    const day = requireDay(date(cells), 'Date');
    const amount = parseNum(cost(cells));
    const qty = parseNum(quantity(cells));
    const category = meterCategory(cells);
    const ct = chargeType(cells).toLowerCase();
    const charge =
      ct === '' || ct === 'usage' || ct.startsWith('unused')
        ? 'Usage'
        : ct === 'purchase'
          ? 'Purchase'
          : ct === 'refund'
            ? 'Credit'
            : ct === 'tax'
              ? 'Tax'
              : 'Adjustment';
    const tags = parseTags(tagsCol(cells));
    const rg = resourceGroup(cells);
    if (rg && !('resource_group' in tags)) tags.resource_group = rg.toLowerCase();
    const list = hasPayg ? parseNum(payg(cells)) : hasPaygPrice ? parseNum(paygPrice(cells)) * qty : amount;
    return finish({
      day,
      billingPeriod: parsePeriod(periodStart(cells)) ?? day.slice(0, 7),
      provider: 'azure',
      billingAccountId: accountId(cells),
      billingAccountName: accountName(cells),
      subAccountId: subId(cells),
      subAccountName: subName(cells),
      service: category,
      serviceCategory: categoryFor(category, family(cells)),
      region: location(cells).toLowerCase().replace(/\s+/g, ''),
      resourceId: resource(cells),
      usageType: [subCategory(cells), meterName(cells)].filter(Boolean).join(' / '),
      chargeCategory: charge,
      pricingCategory: pricingCategory(pricingModel(cells)),
      tags,
      currency: currency(cells),
      billedCost: amount,
      effectiveCost: amount,
      listCost: charge === 'Usage' ? list || amount : amount,
      usageQuantity: qty,
      usageUnit: unit(cells),
    });
  };
}

function creditsOf(value: string): { total: number; committed: boolean } {
  const s = value.trim();
  if (!s || s === '[]') return { total: 0, committed: false };
  try {
    const parsed = JSON.parse(s) as unknown;
    if (Array.isArray(parsed)) {
      let total = 0;
      let committed = false;
      for (const credit of parsed) {
        if (!credit || typeof credit !== 'object') continue;
        const amount = Number((credit as { amount?: unknown }).amount);
        if (Number.isFinite(amount)) total += amount;
        const kind = String((credit as { type?: unknown }).type ?? (credit as { name?: unknown }).name ?? '');
        if (/committed/i.test(kind)) committed = true;
      }
      return { total, committed };
    }
  } catch {
    // a plain number
  }
  return { total: parseNum(s), committed: false };
}

function gcpMapper(c: Columns): RowMapper {
  const start = c.get('usage_start_time', 'usage_start_date', 'export_time');
  const invoiceMonth = c.get('invoice_month');
  const accountId = c.get('billing_account_id');
  const accountName = c.get('billing_account_name');
  const projectId = c.get('project_id');
  const projectName = c.get('project_name');
  const service = c.get('service_description', 'service');
  const sku = c.get('sku_description');
  const region = c.get('location_region', 'location_location', 'location', 'region');
  const resource = c.get('resource_global_name', 'resource_name');
  const costType = c.get('cost_type');
  const cost = c.get('unrounded_cost', 'cost');
  const subtotal = c.get('subtotal');
  const credits = c.get('credits', 'credits_amount');
  const atList = c.get('cost_at_list');
  const quantity = c.get('usage_amount_in_pricing_units', 'usage_amount');
  const unit = c.get('usage_pricing_unit', 'usage_unit');
  const currency = c.get('currency');
  const labels = c.get('labels');
  const projectLabels = c.get('project_labels');
  const hasSubtotal = c.has('subtotal');
  const hasList = c.has('cost_at_list');
  return (cells) => {
    const day = requireDay(start(cells) || invoiceMonth(cells), 'usage_start_time');
    const gross = parseNum(cost(cells));
    const credit = creditsOf(credits(cells));
    const billed = hasSubtotal ? parseNum(subtotal(cells)) : gross + credit.total;
    const svc = service(cells);
    const skuName = sku(cells);
    const ct = costType(cells).toLowerCase();
    const charge = ct === 'tax' ? 'Tax' : ct === 'adjustment' || ct === 'rounding_error' ? 'Adjustment' : 'Usage';
    return finish({
      day,
      billingPeriod: parsePeriod(invoiceMonth(cells)) ?? day.slice(0, 7),
      provider: 'gcp',
      billingAccountId: accountId(cells),
      billingAccountName: accountName(cells),
      subAccountId: projectId(cells),
      subAccountName: projectName(cells),
      service: svc,
      serviceCategory: categoryFor(svc),
      region: region(cells).toLowerCase(),
      resourceId: resource(cells),
      usageType: skuName,
      chargeCategory: charge,
      pricingCategory: credit.committed ? 'Committed' : /spot|preemptible/i.test(skuName) ? 'Dynamic' : charge === 'Usage' ? 'Standard' : '',
      tags: { ...parseTags(projectLabels(cells)), ...parseTags(labels(cells)) },
      currency: currency(cells),
      billedCost: billed,
      effectiveCost: billed,
      listCost: hasList ? parseNum(atList(cells)) : gross,
      usageQuantity: parseNum(quantity(cells)),
      usageUnit: unit(cells),
    });
  };
}

/** A row mapper for the format over the given header row. */
export function createMapper(format: CostFormat, headers: string[]): RowMapper {
  const columns = new Columns(headers);
  if (format === 'focus') return focusMapper(columns);
  if (format === 'aws_cur') return awsMapper(columns);
  if (format === 'azure') return azureMapper(columns);
  return gcpMapper(columns);
}

/** Columns a format needs, for a precise error when a file does not match the chosen format. */
export function missingColumns(format: CostFormat, headers: string[]): string[] {
  const c = new Columns(headers);
  const need: Record<CostFormat, string[][]> = {
    focus: [['billed_cost'], ['charge_period_start', 'billing_period_start']],
    aws_cur: [['line_item_unblended_cost'], ['line_item_usage_start_date', 'identity_time_interval']],
    azure: [COST_COLUMNS, ['date', 'usage_date_time', 'usage_date']],
    gcp: [COST_COLUMNS, ['usage_start_time', 'usage_start_date', 'invoice_month']],
  };
  return need[format].filter((alternatives) => !c.has(...alternatives)).map((alternatives) => alternatives[0]!);
}
