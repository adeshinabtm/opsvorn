/**
 * Shared shapes of the live infrastructure map (/cloud-map): the resource catalog and its change
 * history, the server-side layout, the overlays, the alert rules and the saved diagrams.
 * No Node imports: the web app imports this file too.
 */

// ---------------------------------------------------------------- resource types

export const RESOURCE_CATEGORIES = [
  'network',
  'lb',
  'compute',
  'container',
  'serverless',
  'service',
  'database',
  'cache',
  'queue',
  'storage',
  'analytics',
  'cdn',
  'dns',
  'security',
  'external',
  'other',
] as const;
export type ResourceCategory = (typeof RESOURCE_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<ResourceCategory, string> = {
  network: 'Network',
  lb: 'Load balancing',
  compute: 'Compute',
  container: 'Containers',
  serverless: 'Serverless',
  service: 'Services',
  database: 'Databases',
  cache: 'Caches',
  queue: 'Queues and streams',
  storage: 'Storage',
  analytics: 'Analytics',
  cdn: 'CDN',
  dns: 'DNS',
  security: 'Security',
  external: 'External',
  other: 'Other',
};

/** Group levels a resource type can stand for: its group box is labelled by the resource. */
export type ContainerLevel = 'account' | 'vpc' | 'subnet' | 'cluster' | 'namespace';

export interface ResourceTypeInfo {
  label: string;
  plural: string;
  category: ResourceCategory;
  /** Container types (VPC, subnet, cluster…) label their group instead of being drawn as nodes. */
  container?: ContainerLevel;
  /** Short-lived resources (pods): kept in the catalog and its history, but no change events. */
  ephemeral?: boolean;
}

const t = (label: string, plural: string, category: ResourceCategory, extra: Partial<ResourceTypeInfo> = {}): ResourceTypeInfo => ({ label, plural, category, ...extra });

/** Known resource types. Unknown types still work (labelled from the type, category "other"). */
export const RESOURCE_TYPES: Record<string, ResourceTypeInfo> = {
  // AWS
  'aws.account': t('AWS account', 'AWS accounts', 'other', { container: 'account' }),
  'aws.vpc': t('VPC', 'VPCs', 'network', { container: 'vpc' }),
  'aws.subnet': t('Subnet', 'subnets', 'network', { container: 'subnet' }),
  'aws.internet-gateway': t('Internet gateway', 'internet gateways', 'network'),
  'aws.nat-gateway': t('NAT gateway', 'NAT gateways', 'network'),
  'aws.security-group': t('Security group', 'security groups', 'security'),
  'aws.ec2.instance': t('EC2 instance', 'EC2 instances', 'compute'),
  'aws.ec2.volume': t('EBS volume', 'EBS volumes', 'storage'),
  'aws.autoscaling.group': t('Auto Scaling group', 'Auto Scaling groups', 'compute'),
  'aws.elb.load-balancer': t('Load balancer', 'load balancers', 'lb'),
  'aws.elb.target-group': t('Target group', 'target groups', 'lb'),
  'aws.apigateway.api': t('API Gateway', 'APIs', 'lb'),
  'aws.eks.cluster': t('EKS cluster', 'EKS clusters', 'container', { container: 'cluster' }),
  'aws.eks.nodegroup': t('EKS node group', 'EKS node groups', 'container'),
  'aws.ecs.cluster': t('ECS cluster', 'ECS clusters', 'container', { container: 'cluster' }),
  'aws.ecs.service': t('ECS service', 'ECS services', 'container'),
  'aws.ecr.repository': t('ECR repository', 'ECR repositories', 'storage'),
  'aws.lambda.function': t('Lambda function', 'Lambda functions', 'serverless'),
  'aws.rds.instance': t('RDS instance', 'RDS instances', 'database'),
  'aws.rds.cluster': t('Aurora cluster', 'Aurora clusters', 'database'),
  'aws.dynamodb.table': t('DynamoDB table', 'DynamoDB tables', 'database'),
  'aws.elasticache.cluster': t('ElastiCache cluster', 'ElastiCache clusters', 'cache'),
  'aws.sqs.queue': t('SQS queue', 'SQS queues', 'queue'),
  'aws.sns.topic': t('SNS topic', 'SNS topics', 'queue'),
  'aws.kinesis.stream': t('Kinesis stream', 'Kinesis streams', 'queue'),
  'aws.msk.cluster': t('MSK cluster', 'MSK clusters', 'queue'),
  'aws.s3.bucket': t('S3 bucket', 'S3 buckets', 'storage'),
  'aws.opensearch.domain': t('OpenSearch domain', 'OpenSearch domains', 'analytics'),
  'aws.redshift.cluster': t('Redshift cluster', 'Redshift clusters', 'analytics'),
  'aws.cloudfront.distribution': t('CloudFront distribution', 'CloudFront distributions', 'cdn'),
  'aws.route53.zone': t('Route 53 zone', 'Route 53 zones', 'dns'),
  'aws.iam.role': t('IAM role', 'IAM roles', 'security'),
  'aws.kms.key': t('KMS key', 'KMS keys', 'security'),
  'aws.secretsmanager.secret': t('Secret', 'secrets', 'security'),
  'aws.cloudwatch.alarm': t('CloudWatch alarm', 'CloudWatch alarms', 'other'),
  'aws.cloudtrail.trail': t('CloudTrail trail', 'CloudTrail trails', 'other'),
  // Google Cloud
  'gcp.project': t('GCP project', 'GCP projects', 'other', { container: 'account' }),
  'gcp.vpc': t('VPC network', 'VPC networks', 'network', { container: 'vpc' }),
  'gcp.subnet': t('Subnet', 'subnets', 'network', { container: 'subnet' }),
  'gcp.compute.instance': t('Compute Engine VM', 'Compute Engine VMs', 'compute'),
  'gcp.gke.cluster': t('GKE cluster', 'GKE clusters', 'container', { container: 'cluster' }),
  'gcp.run.service': t('Cloud Run service', 'Cloud Run services', 'serverless'),
  'gcp.functions.function': t('Cloud Function', 'Cloud Functions', 'serverless'),
  'gcp.sql.instance': t('Cloud SQL instance', 'Cloud SQL instances', 'database'),
  'gcp.bigquery.dataset': t('BigQuery dataset', 'BigQuery datasets', 'analytics'),
  'gcp.pubsub.topic': t('Pub/Sub topic', 'Pub/Sub topics', 'queue'),
  'gcp.storage.bucket': t('Cloud Storage bucket', 'Cloud Storage buckets', 'storage'),
  'gcp.memorystore.instance': t('Memorystore instance', 'Memorystore instances', 'cache'),
  'gcp.lb.forwarding-rule': t('Load balancer', 'load balancers', 'lb'),
  'gcp.compute.firewall': t('Firewall rule', 'firewall rules', 'security'),
  'gcp.iam.service-account': t('Service account', 'service accounts', 'security'),
  // Azure
  'azure.subscription': t('Azure subscription', 'Azure subscriptions', 'other', { container: 'account' }),
  'azure.vnet': t('Virtual network', 'virtual networks', 'network', { container: 'vpc' }),
  'azure.subnet': t('Subnet', 'subnets', 'network', { container: 'subnet' }),
  'azure.vm': t('Virtual machine', 'virtual machines', 'compute'),
  'azure.aks.cluster': t('AKS cluster', 'AKS clusters', 'container', { container: 'cluster' }),
  'azure.appservice.app': t('App Service app', 'App Service apps', 'serverless'),
  'azure.functions.app': t('Function app', 'function apps', 'serverless'),
  'azure.sql.database': t('SQL database', 'SQL databases', 'database'),
  'azure.cosmosdb.account': t('Cosmos DB account', 'Cosmos DB accounts', 'database'),
  'azure.redis.cache': t('Azure Cache for Redis', 'Redis caches', 'cache'),
  'azure.servicebus.namespace': t('Service Bus namespace', 'Service Bus namespaces', 'queue'),
  'azure.storage.account': t('Storage account', 'storage accounts', 'storage'),
  'azure.lb': t('Load balancer', 'load balancers', 'lb'),
  'azure.network.nsg': t('Network security group', 'network security groups', 'security'),
  'azure.keyvault.vault': t('Key Vault', 'key vaults', 'security'),
  'azure.sql.server': t('SQL server', 'SQL servers', 'database'),
  'azure.compute.disk': t('Managed disk', 'managed disks', 'storage'),
  // Kubernetes
  'k8s.cluster': t('Kubernetes cluster', 'Kubernetes clusters', 'container', { container: 'cluster' }),
  'k8s.namespace': t('Namespace', 'namespaces', 'container', { container: 'namespace' }),
  'k8s.node': t('Node', 'nodes', 'compute'),
  'k8s.deployment': t('Deployment', 'deployments', 'container'),
  'k8s.statefulset': t('StatefulSet', 'StatefulSets', 'container'),
  'k8s.daemonset': t('DaemonSet', 'DaemonSets', 'container'),
  'k8s.cronjob': t('CronJob', 'CronJobs', 'container'),
  'k8s.job': t('Job', 'jobs', 'container', { ephemeral: true }),
  'k8s.pod': t('Pod', 'pods', 'container', { ephemeral: true }),
  'k8s.service': t('Kubernetes service', 'Kubernetes services', 'lb'),
  'k8s.ingress': t('Ingress', 'ingresses', 'lb'),
  'k8s.pvc': t('Persistent volume claim', 'persistent volume claims', 'storage'),
  // Hosts, APM and databases
  host: t('Host', 'hosts', 'compute'),
  'apm.service': t('Service', 'services', 'service'),
  'apm.database': t('Database', 'databases', 'database'),
  'apm.cache': t('Cache', 'caches', 'cache'),
  'apm.queue': t('Queue', 'queues', 'queue'),
  'apm.external': t('External API', 'external APIs', 'external'),
  'dbm.instance': t('Database instance', 'database instances', 'database'),
};

/** The type's label, plural and category; unknown types are labelled from their last segment. */
export function resourceTypeInfo(type: string): ResourceTypeInfo {
  const known = RESOURCE_TYPES[type];
  if (known) return known;
  const last = (type.split('.').pop() || type).replace(/[-_]+/g, ' ');
  const label = last.charAt(0).toUpperCase() + last.slice(1);
  return { label, plural: `${last}s`, category: 'other' };
}

export const PROVIDER_LABELS: Record<string, string> = {
  aws: 'AWS',
  gcp: 'Google Cloud',
  azure: 'Azure',
  k8s: 'Kubernetes',
  onprem: 'On-premises',
  apm: 'APM',
  external: 'External',
};

export const providerLabel = (p: string): string => PROVIDER_LABELS[p] ?? p;

// ---------------------------------------------------------------- edges

/**
 * contains: parent → child (not drawn; the layout nests instead); runs_on: workload → host, pod or
 * node; calls: service → service or dependency (from traces); routes: load balancer, DNS or CDN →
 * target; uses: resource → resource it depends on (queue, bucket, secret…); attached: volume or
 * security group → instance; replicates: primary → replica.
 */
export const EDGE_KINDS = ['contains', 'runs_on', 'calls', 'routes', 'uses', 'attached', 'replicates'] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

// ---------------------------------------------------------------- source input

/** One resource as reported by a source (see registerResourceSource). */
export interface ResourceInput {
  /** Stable id: an ARN or other provider id, `host:<name>`, `apm:service:<name>`… (≤ 512 chars). */
  id: string;
  /** aws | gcp | azure | k8s | onprem | apm | external, or any other provider name. */
  provider: string;
  /** e.g. aws.rds.instance, k8s.pod, host, apm.service (see RESOURCE_TYPES). */
  type: string;
  name?: string;
  account?: string | null;
  region?: string | null;
  zone?: string | null;
  /** The VPC (network) it lives in: the VPC resource's id or one of its aliases. */
  vpc?: string | null;
  subnet?: string | null;
  cluster?: string | null;
  namespace?: string | null;
  parentId?: string | null;
  /** The (APM) service it belongs to; defaults to the `service` tag. */
  service?: string | null;
  /** The owning team; defaults to the `team` or `owner` tag, then the catalog. */
  owner?: string | null;
  tags?: Record<string, string>;
  /** Configuration (no volatile values such as metrics: every change of attrs is a change event). */
  attrs?: Record<string, unknown>;
  /**
   * Other ids the resource is known by (a host name, an instance id, a cluster name…). Resources
   * sharing an alias are the same resource and are merged (the higher-priority source wins), and
   * edges and container fields (vpc, cluster…) may use any alias.
   */
  aliases?: string[];
}

export interface EdgeInput {
  from: string;
  to: string;
  kind: EdgeKind;
  attrs?: Record<string, unknown>;
}

/** What a source returns; the inventory JSON uploaded as a fixture has the same shape. */
export interface ResourceGraph {
  resources: ResourceInput[];
  edges?: EdgeInput[];
}

// ---------------------------------------------------------------- catalog API

export interface CloudResource {
  id: string;
  provider: string;
  type: string;
  name: string;
  account: string | null;
  region: string | null;
  zone: string | null;
  vpc: string | null;
  subnet: string | null;
  cluster: string | null;
  namespace: string | null;
  parentId: string | null;
  service: string | null;
  owner: string | null;
  tags: Record<string, string>;
  attrs: Record<string, unknown>;
  aliases: string[];
  /** Sources that reported it (the first one has priority). */
  sources: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  /** Last created/changed time. */
  changedAt: string;
  deletedAt: string | null;
}

export interface CloudEdge {
  from: string;
  to: string;
  kind: EdgeKind;
  source: string;
  attrs: Record<string, unknown>;
  since: string;
}

export type ChangeAction = 'created' | 'deleted' | 'changed';

export interface DiffEntry {
  /** name, zone, tags.team, attrs.publicIp… */
  path: string;
  before: unknown;
  after: unknown;
}

export interface CloudChange {
  id: string;
  resourceId: string;
  at: string;
  action: ChangeAction;
  type: string;
  name: string;
  provider: string;
  account: string | null;
  region: string | null;
  service: string | null;
  source: string;
  diff: DiffEntry[];
}

export interface Facet {
  value: string;
  label: string;
  count: number;
}

export interface ResourceListResponse {
  resources: CloudResource[];
  total: number;
  facets: { provider: Facet[]; category: Facet[]; type: Facet[]; region: Facet[]; account: Facet[]; owner: Facet[]; tagKeys: Facet[] };
  /** Counts over the matching resources (for the filter chips). */
  untagged: number;
  noOwner: number;
  /** The snapshot time when `at` was given. */
  at: string | null;
}

export interface RelatedResource {
  kind: EdgeKind;
  direction: 'in' | 'out';
  resource: Pick<CloudResource, 'id' | 'name' | 'type' | 'provider'> & { deleted?: boolean };
}

export interface MetricLink {
  label: string;
  /** A metrics query (shared/query syntax), e.g. `avg:system.cpu.user{host:web-1}`. */
  query: string;
}

export interface ResourceDetailResponse {
  resource: CloudResource;
  related: RelatedResource[];
  changes: CloudChange[];
  health: HealthValue | null;
  cost: CostValue | null;
  security: SecurityValue | null;
  metrics: MetricLink[];
  /** In-app links (paths): logs, traces, host, APM service, catalog entry, database. */
  links: Array<{ label: string; href: string }>;
  owner: { team: string | null; source: 'tag' | 'catalog' | 'source' | null; oncallServiceId: string | null };
}

export interface SourceStatus {
  id: string;
  label: string;
  priority: number;
  lastRunAt: string | null;
  lastOkAt: string | null;
  /** First collection with resources (changes before it are not reported). */
  baselineAt: string | null;
  error: string | null;
  resources: number;
  edges: number;
  durationMs: number;
  /** Registered in this process (false: a source that ran before but is gone). */
  registered: boolean;
}

export interface CollectSummary {
  at: string;
  resources: number;
  edges: number;
  created: number;
  changed: number;
  deleted: number;
  events: number;
  edgesAdded: number;
  edgesRemoved: number;
  sources: Array<{ id: string; ok: boolean; resources: number; edges: number; error?: string; baseline?: boolean }>;
}

export interface CloudMapSummary {
  resources: number;
  providers: Facet[];
  categories: Facet[];
  changes24h: number;
  untagged: number;
  noOwner: number;
  lastCollectAt: string | null;
  sources: SourceStatus[];
  /** First day with history (YYYY-MM-DD) for the time slider. */
  historyFrom: string | null;
}

// ---------------------------------------------------------------- layout

export const MAP_VIEWS = ['blueprint', 'isometric', 'hostmap', 'service'] as const;
export type MapView = (typeof MAP_VIEWS)[number];

/** Built-in group levels; `tag:<key>` groups by a tag. */
export const GROUP_LEVELS = ['account', 'region', 'zone', 'vpc', 'subnet', 'cluster', 'namespace', 'provider', 'category', 'type', 'service', 'owner'] as const;
export type GroupLevel = (typeof GROUP_LEVELS)[number];

export const GROUP_LEVEL_LABELS: Record<GroupLevel, string> = {
  account: 'Account',
  region: 'Region',
  zone: 'Availability zone',
  vpc: 'VPC',
  subnet: 'Subnet',
  cluster: 'Cluster',
  namespace: 'Namespace',
  provider: 'Provider',
  category: 'Category',
  type: 'Type',
  service: 'Service',
  owner: 'Team',
};

export const GROUP_PRESETS: Array<{ id: string; label: string; groupBy: string[] }> = [
  { id: 'network', label: 'Network', groupBy: ['account', 'region', 'vpc', 'subnet'] },
  { id: 'availability', label: 'Availability', groupBy: ['provider', 'region', 'zone'] },
  { id: 'kubernetes', label: 'Kubernetes', groupBy: ['cluster', 'namespace'] },
  { id: 'ownership', label: 'Ownership', groupBy: ['owner', 'service'] },
];

/** Group-by used when the request has none. */
export const DEFAULT_GROUP_BY: Record<MapView, string[]> = {
  blueprint: ['account', 'region', 'vpc', 'subnet'],
  isometric: ['account', 'region', 'vpc', 'subnet'],
  hostmap: ['tag:env', 'tag:team'],
  service: [],
};

export const isGroupLevel = (s: string): boolean => (GROUP_LEVELS as readonly string[]).includes(s) || /^tag:[\w.:/-]{1,100}$/.test(s);

export interface LayoutGroup {
  id: string;
  parentId: string | null;
  level: string;
  /** Group value: resources without one stay in the parent group, or join the "(none)" group (value "") at tag, service and owner levels. */
  value: string;
  label: string;
  /** The resource the group stands for (a VPC, subnet, cluster…), when known. */
  resourceId: string | null;
  depth: number;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Resources inside (including nested groups and aggregates). */
  count: number;
}

export interface LayoutNode {
  id: string;
  resourceId: string | null;
  /** Set for "42 Lambda functions" nodes; expand them with `expand=<node id>`. */
  aggregate: { type: string; count: number; ids: string[] } | null;
  label: string;
  sublabel: string | null;
  type: string;
  category: ResourceCategory;
  provider: string;
  groupId: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  /** Orthogonal polyline from the source node's side to the target's. */
  points: Array<[number, number]>;
  /** Resource edges folded into this one (aggregates). */
  count: number;
}

export interface MapLayout {
  width: number;
  height: number;
  groups: LayoutGroup[];
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  stats: { resources: number; nodes: number; aggregated: number; edges: number; hidden: number };
}

/** A resource as shipped with the map (enough for tooltips, search and the drawer header). */
export type MapResource = Pick<CloudResource, 'id' | 'name' | 'type' | 'provider' | 'account' | 'region' | 'zone' | 'service' | 'owner' | 'tags'>;

export interface MapResponse {
  view: MapView;
  groupBy: string[];
  at: string | null;
  layout: MapLayout;
  resources: Record<string, MapResource>;
  overlays: OverlayValues;
  /** Service view: the services to pick from and the one shown. */
  services?: string[];
  service?: string | null;
}

// ---------------------------------------------------------------- overlays

export const OVERLAYS = ['health', 'cost', 'security', 'changes', 'metric'] as const;
export type OverlayKind = (typeof OVERLAYS)[number];

export type HealthStatus = 'ok' | 'warn' | 'critical' | 'unknown';

export interface HealthValue {
  status: HealthStatus;
  /** Why ("Monitor “CPU high” alerting", "Alert open on Payments", "Host not reporting"). */
  reasons: string[];
}

export interface CostValue {
  /** Cost over the last 30 days (≈ monthly). */
  monthly: number;
  currency: string;
  source: string;
}

export type FindingSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface SecurityFinding {
  id: string;
  title: string;
  severity: FindingSeverity;
  source: string;
  href?: string;
}

export interface SecurityValue {
  severity: FindingSeverity;
  findings: SecurityFinding[];
}

export interface ChangeValue {
  at: string;
  action: ChangeAction;
  count: number;
}

export const HOST_METRICS = ['cpu', 'mem', 'load', 'disk', 'netIn', 'netOut'] as const;
export type HostMetric = (typeof HOST_METRICS)[number];

/** Label, unit and scale maximum (null: scaled to the largest value shown) of each host metric. */
export const HOST_METRIC_INFO: Record<HostMetric, { label: string; unit: string; max: number | null }> = {
  cpu: { label: 'CPU used', unit: '%', max: 100 },
  mem: { label: 'Memory used', unit: '%', max: 100 },
  load: { label: 'Load average (1m)', unit: '', max: null },
  disk: { label: 'Disk used (fullest)', unit: '%', max: 100 },
  netIn: { label: 'Network in', unit: 'B/s', max: null },
  netOut: { label: 'Network out', unit: 'B/s', max: null },
};

export interface OverlayValues {
  health?: Record<string, HealthValue>;
  cost?: Record<string, CostValue>;
  security?: Record<string, SecurityValue>;
  changes?: Record<string, ChangeValue>;
  metric?: { name: string; unit: string; values: Record<string, number> };
}

// ---------------------------------------------------------------- rules

export const RULE_KINDS = ['unmanaged_change', 'untagged', 'public_exposure'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

export const RULE_KIND_LABELS: Record<RuleKind, string> = {
  unmanaged_change: 'Created or deleted outside change management',
  untagged: 'Missing required tags',
  public_exposure: 'Public exposure turned on',
};

export interface RuleScope {
  providers?: string[];
  types?: string[];
  accounts?: string[];
  regions?: string[];
}

export interface RuleConfig {
  scope?: RuleScope;
  /** unmanaged_change: which actions count (default created and deleted). */
  actions?: ChangeAction[];
  /** unmanaged_change: a deployment or CI change event this close (minutes) makes the change managed. */
  windowMinutes?: number;
  /** untagged: tag keys every resource in scope must have (default team and env). */
  requiredTags?: string[];
}

export interface CloudMapRule {
  id: string;
  name: string;
  enabled: boolean;
  kind: RuleKind;
  config: RuleConfig;
  /** On-call service to page (createAlert); null = notify the channels only. */
  serviceId: string | null;
  channelIds: string[];
  severity: 'critical' | 'high' | 'low';
  lastRunAt: string | null;
  lastFiredAt: string | null;
  /** Resources currently violating (untagged) or fired for in the last run. */
  violations: number;
  createdAt: string;
  updatedAt: string;
}

export interface RuleHit {
  resourceId: string;
  name: string;
  type: string;
  reason: string;
}

// ---------------------------------------------------------------- saved diagrams (P2)

export interface DiagramNote {
  id: string;
  x: number;
  y: number;
  text: string;
  /** Pinned to a resource: the note follows its node, and x/y are an offset from the node's top-left corner. */
  resourceId?: string | null;
}

/** A resource drawn into the diagram that does not exist yet (for estimates and reviews). */
export interface PlannedResource {
  id: string;
  type: string;
  name: string;
  x: number;
  y: number;
  /** Monthly cost override; defaults to the type's list-price hint. */
  monthly?: number | null;
}

export interface DiagramConfig {
  view: MapView;
  groupBy: string[];
  filters: Record<string, string>;
  overlays: OverlayKind[];
  /** Moved nodes: node id → position (overrides the automatic layout). */
  positions: Record<string, { x: number; y: number }>;
  notes: DiagramNote[];
  planned: PlannedResource[];
  hidden: string[];
}

export interface SavedDiagram {
  id: string;
  name: string;
  description: string;
  config: DiagramConfig;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface EstimateLine {
  id: string;
  name: string;
  type: string;
  monthly: number;
  basis: 'actual' | 'list' | 'override' | 'unknown';
}

export interface EstimateResponse {
  currency: string;
  total: number;
  lines: EstimateLine[];
}

export interface ImpactResponse {
  resource: MapResource;
  /** Resources that depend on it, directly or transitively (calls, runs_on, routes, uses…). */
  affected: Array<MapResource & { depth: number; via: EdgeKind }>;
  services: string[];
  /** On-call services that would be paged (via the catalog). */
  oncall: Array<{ id: string; name: string }>;
}

/** Rough on-demand monthly list prices (USD) for drawn resources that have no cost data yet. */
export const PRICE_HINTS: Record<string, number> = {
  'aws.ec2.instance': 140,
  'aws.nat-gateway': 33,
  'aws.elb.load-balancer': 22,
  'aws.eks.cluster': 73,
  'aws.eks.nodegroup': 560,
  'aws.ecs.service': 60,
  'aws.lambda.function': 12,
  'aws.rds.instance': 380,
  'aws.rds.cluster': 620,
  'aws.dynamodb.table': 45,
  'aws.elasticache.cluster': 180,
  'aws.sqs.queue': 4,
  'aws.sns.topic': 2,
  'aws.kinesis.stream': 30,
  'aws.msk.cluster': 450,
  'aws.s3.bucket': 25,
  'aws.opensearch.domain': 520,
  'aws.cloudfront.distribution': 85,
  'aws.apigateway.api': 35,
  'gcp.compute.instance': 130,
  'gcp.gke.cluster': 73,
  'gcp.run.service': 40,
  'gcp.sql.instance': 300,
  'gcp.bigquery.dataset': 150,
  'gcp.pubsub.topic': 10,
  'gcp.storage.bucket': 20,
  'azure.vm': 140,
  'azure.aks.cluster': 73,
  'azure.sql.database': 280,
  'azure.storage.account': 25,
  host: 120,
};
