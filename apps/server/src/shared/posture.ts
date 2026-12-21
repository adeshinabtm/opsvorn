// Cloud security posture management (CSPM): types and metadata shared by the server and the
// /cloud-security pages. Owned by the cspm area.

export const POSTURE_PROVIDERS = ['aws', 'gcp', 'azure', 'kubernetes'] as const;
export type PostureProvider = (typeof POSTURE_PROVIDERS)[number];

export const PROVIDER_LABELS: Record<PostureProvider, string> = {
  aws: 'AWS',
  gcp: 'Google Cloud',
  azure: 'Azure',
  kubernetes: 'Kubernetes',
};

export const POSTURE_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type PostureSeverity = (typeof POSTURE_SEVERITIES)[number];

export const SEVERITY_RANK: Record<PostureSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
/** Relative weight of a severity when ranking risky resources and accounts. */
export const SEVERITY_WEIGHT: Record<PostureSeverity, number> = { critical: 10, high: 5, medium: 3, low: 1, info: 0 };

export const atLeast = (s: PostureSeverity, min: PostureSeverity | 'off'): boolean => min !== 'off' && SEVERITY_RANK[s] >= SEVERITY_RANK[min];

export function maxSeverity(list: PostureSeverity[]): PostureSeverity | null {
  let best: PostureSeverity | null = null;
  for (const s of list) if (!best || SEVERITY_RANK[s] > SEVERITY_RANK[best]) best = s;
  return best;
}

export function raiseSeverity(s: PostureSeverity, steps: number): PostureSeverity {
  const order: PostureSeverity[] = ['info', 'low', 'medium', 'high', 'critical'];
  return order[Math.min(order.length - 1, order.indexOf(s) + Math.max(0, steps))]!;
}

// ------------------------------------------------------------------------------------ frameworks

export const FRAMEWORK_IDS = ['cis-aws', 'cis-gcp', 'cis-azure', 'cis-k8s', 'pci-dss', 'soc2', 'hipaa', 'iso27001', 'nist-800-53'] as const;
export type FrameworkId = (typeof FRAMEWORK_IDS)[number];

export interface FrameworkInfo {
  id: FrameworkId;
  name: string;
  short: string;
  version: string;
  description: string;
  /** Empty for frameworks that apply to every provider. */
  providers: PostureProvider[];
}

export const FRAMEWORKS: FrameworkInfo[] = [
  { id: 'cis-aws', name: 'CIS AWS Foundations Benchmark', short: 'CIS AWS', version: 'v3.0', description: 'Secure configuration baseline for AWS accounts.', providers: ['aws'] },
  { id: 'cis-gcp', name: 'CIS Google Cloud Platform Foundation Benchmark', short: 'CIS GCP', version: 'v2.0', description: 'Secure configuration baseline for Google Cloud projects.', providers: ['gcp'] },
  { id: 'cis-azure', name: 'CIS Microsoft Azure Foundations Benchmark', short: 'CIS Azure', version: 'v2.0', description: 'Secure configuration baseline for Azure subscriptions.', providers: ['azure'] },
  { id: 'cis-k8s', name: 'CIS Kubernetes Benchmark', short: 'CIS Kubernetes', version: 'v1.8', description: 'Policies, RBAC and workload hardening for Kubernetes clusters.', providers: ['kubernetes'] },
  { id: 'pci-dss', name: 'PCI DSS', short: 'PCI DSS', version: '4.0', description: 'Payment Card Industry Data Security Standard.', providers: [] },
  { id: 'soc2', name: 'SOC 2', short: 'SOC 2', version: '2017 TSC', description: 'AICPA Trust Services Criteria for security, availability and confidentiality.', providers: [] },
  { id: 'hipaa', name: 'HIPAA Security Rule', short: 'HIPAA', version: '45 CFR 164', description: 'Safeguards for electronic protected health information.', providers: [] },
  { id: 'iso27001', name: 'ISO/IEC 27001', short: 'ISO 27001', version: '2022', description: 'Information security management, Annex A controls.', providers: [] },
  { id: 'nist-800-53', name: 'NIST SP 800-53', short: 'NIST 800-53', version: 'Rev. 5', description: 'Security and privacy controls for information systems.', providers: [] },
];

export const frameworkInfo = (id: string): FrameworkInfo | undefined => FRAMEWORKS.find((f) => f.id === id);

// ------------------------------------------------------------------------------------ resources

export interface ResourceTypeInfo {
  label: string;
  provider: PostureProvider;
  /** Identity resources show on the Identity risks page. */
  identity?: boolean;
}

export const RESOURCE_TYPES: Record<string, ResourceTypeInfo> = {
  'aws.account': { label: 'AWS account', provider: 'aws' },
  'aws.region': { label: 'Region settings', provider: 'aws' },
  'aws.iam.user': { label: 'IAM user', provider: 'aws', identity: true },
  'aws.iam.role': { label: 'IAM role', provider: 'aws', identity: true },
  'aws.iam.group': { label: 'IAM group', provider: 'aws', identity: true },
  'aws.iam.policy': { label: 'IAM policy', provider: 'aws', identity: true },
  'aws.s3.bucket': { label: 'S3 bucket', provider: 'aws' },
  'aws.ec2.instance': { label: 'EC2 instance', provider: 'aws' },
  'aws.ec2.security-group': { label: 'Security group', provider: 'aws' },
  'aws.ec2.volume': { label: 'EBS volume', provider: 'aws' },
  'aws.ec2.snapshot': { label: 'EBS snapshot', provider: 'aws' },
  'aws.ec2.vpc': { label: 'VPC', provider: 'aws' },
  'aws.rds.instance': { label: 'RDS instance', provider: 'aws' },
  'aws.cloudtrail.trail': { label: 'CloudTrail trail', provider: 'aws' },
  'aws.kms.key': { label: 'KMS key', provider: 'aws' },
  'aws.lambda.function': { label: 'Lambda function', provider: 'aws' },
  'aws.eks.cluster': { label: 'EKS cluster', provider: 'aws' },
  'aws.elb.load-balancer': { label: 'Load balancer', provider: 'aws' },
  'gcp.project': { label: 'GCP project', provider: 'gcp' },
  'gcp.iam.member': { label: 'IAM member', provider: 'gcp', identity: true },
  'gcp.iam.service-account': { label: 'Service account', provider: 'gcp', identity: true },
  'gcp.storage.bucket': { label: 'Storage bucket', provider: 'gcp' },
  'gcp.compute.firewall': { label: 'Firewall rule', provider: 'gcp' },
  'gcp.compute.instance': { label: 'Compute instance', provider: 'gcp' },
  'gcp.sql.instance': { label: 'Cloud SQL instance', provider: 'gcp' },
  'azure.subscription': { label: 'Subscription', provider: 'azure' },
  'azure.rbac.principal': { label: 'RBAC principal', provider: 'azure', identity: true },
  'azure.rbac.role': { label: 'Role definition', provider: 'azure', identity: true },
  'azure.storage.account': { label: 'Storage account', provider: 'azure' },
  'azure.network.nsg': { label: 'Network security group', provider: 'azure' },
  'azure.sql.server': { label: 'SQL server', provider: 'azure' },
  'azure.keyvault.vault': { label: 'Key vault', provider: 'azure' },
  'azure.compute.vm': { label: 'Virtual machine', provider: 'azure' },
  'azure.compute.disk': { label: 'Managed disk', provider: 'azure' },
  'k8s.workload': { label: 'Workload', provider: 'kubernetes' },
  'k8s.namespace': { label: 'Namespace', provider: 'kubernetes' },
  'k8s.rbac.binding': { label: 'Role binding', provider: 'kubernetes', identity: true },
  'k8s.rbac.role': { label: 'Role', provider: 'kubernetes', identity: true },
  'k8s.service-account': { label: 'Service account', provider: 'kubernetes', identity: true },
  'k8s.service': { label: 'Service', provider: 'kubernetes' },
  'k8s.ingress': { label: 'Ingress', provider: 'kubernetes' },
};

export const resourceTypeLabel = (type: string): string => RESOURCE_TYPES[type]?.label ?? type;

export const RULE_CATEGORIES = ['identity', 'network', 'data', 'encryption', 'logging', 'compute', 'workload', 'threat-detection'] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];

export const CATEGORY_LABELS: Record<RuleCategory, string> = {
  identity: 'Identity & access',
  network: 'Network exposure',
  data: 'Data protection',
  encryption: 'Encryption',
  logging: 'Logging & monitoring',
  compute: 'Compute',
  workload: 'Workload hardening',
  'threat-detection': 'Threat detection',
};

/** Factors that raise the severity of a finding above its rule's severity. */
export const RISK_FACTORS = ['internet-exposed', 'sensitive-data', 'admin-privileges', 'production'] as const;
export type RiskFactor = (typeof RISK_FACTORS)[number];

export const RISK_FACTOR_LABELS: Record<RiskFactor, string> = {
  'internet-exposed': 'Internet exposed',
  'sensitive-data': 'Sensitive data',
  'admin-privileges': 'Admin privileges',
  production: 'Production',
};

// ------------------------------------------------------------------------------------ conditions

export const CONDITION_OPERATORS = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'matches',
  'starts_with',
  'ends_with',
  'exists',
  'not_exists',
  'empty',
  'not_empty',
  'older_than_days',
  'newer_than_days',
] as const;
export type ConditionOp = (typeof CONDITION_OPERATORS)[number];

/**
 * The JSON condition language of custom rules. Paths are dotted (`publicAccessBlock.blockPublicAcls`),
 * with `[*]` to fan out over arrays (`ingress[*].port`: true when any element matches) and `[0]`
 * to index. `some` / `every` evaluate a nested condition against each element of an array.
 */
export type PostureCondition =
  | { all: PostureCondition[] }
  | { any: PostureCondition[] }
  | { none: PostureCondition[] }
  | { path: string; op: ConditionOp; value?: unknown }
  | { path: string; some: PostureCondition }
  | { path: string; every: PostureCondition };

// ------------------------------------------------------------------------------------ API shapes

export interface PostureEvidence {
  /** Config path, e.g. `ingress[2].cidr`. */
  path: string;
  actual: unknown;
  /** Human-readable expectation, e.g. `= true` or `not 0.0.0.0/0`. */
  expected?: string;
}

export interface PostureRemediation {
  console?: string;
  cli?: string;
  terraform?: string;
}

export type FrameworkMap = Partial<Record<FrameworkId, string[]>>;

export interface PostureRuleSummary {
  id: string;
  title: string;
  provider: PostureProvider;
  resourceType: string;
  severity: PostureSeverity;
  defaultSeverity: PostureSeverity;
  category: RuleCategory;
  description: string;
  frameworks: FrameworkMap;
  custom: boolean;
  enabled: boolean;
  counts: { fail: number; pass: number; muted: number };
}

export interface PostureRuleDetail extends PostureRuleSummary {
  rationale: string;
  remediation: PostureRemediation;
  /** Declarative rules (and every custom rule): resources pass when this holds. */
  condition: PostureCondition | null;
  scope: PostureCondition | null;
  /** Custom rules: database id used by the edit/delete endpoints. */
  customId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export type FindingState = 'open' | 'muted' | 'resolved' | 'pass';

export interface PostureResourceRef {
  id: string;
  resourceId: string;
  name: string;
  type: string;
  region: string | null;
  accountId: string;
  accountName: string;
  provider: PostureProvider;
}

export interface PostureMute {
  reason: string;
  until: string | null;
  at: string;
  by: string | null;
}

export interface PostureFinding {
  id: string;
  ruleId: string;
  ruleTitle: string;
  category: RuleCategory;
  provider: PostureProvider;
  resourceType: string;
  resource: PostureResourceRef;
  state: FindingState;
  /** Risk-adjusted severity. */
  severity: PostureSeverity;
  ruleSeverity: PostureSeverity;
  riskScore: number;
  riskFactors: RiskFactor[];
  owner: string | null;
  service: string | null;
  message: string | null;
  frameworks: FrameworkId[];
  firstSeenAt: string;
  lastSeenAt: string;
  failingSince: string | null;
  resolvedAt: string | null;
  /** Why a resolved finding was closed: passed | resource-deleted | rule-disabled | not-applicable. */
  resolution: string | null;
  muted: PostureMute | null;
  alert: { kind: 'page' | 'notify'; at: string; serviceId: string | null } | null;
}

export interface PostureFindingEvent {
  id: number;
  at: string;
  kind: string;
  message: string;
  user: string | null;
}

export interface PostureFindingDetail extends PostureFinding {
  evidence: PostureEvidence[];
  rule: PostureRuleDetail;
  history: PostureFindingEvent[];
  resourceConfig: Record<string, unknown>;
  resourceTags: Record<string, string>;
  /** Other open findings on the same resource. */
  related: PostureFinding[];
  /** The latest alert this finding raised while paging (it resolves when the finding does). */
  alertId: number | null;
}

export interface PostureFacetValue {
  value: string;
  label?: string;
  count: number;
}

export interface PostureFindingsResponse {
  findings: PostureFinding[];
  total: number;
  facets: Record<string, PostureFacetValue[]>;
}

export interface PostureFindingGroup {
  key: string;
  label: string;
  sub: string;
  provider: PostureProvider;
  severity: PostureSeverity;
  count: number;
  /** Highest risk score in the group. */
  riskScore: number;
  findingIds: string[];
}

export interface PostureGroupsResponse {
  groups: PostureFindingGroup[];
  total: number;
  facets: Record<string, PostureFacetValue[]>;
}

export type PostureAccountStatus = 'pending' | 'scanning' | 'ok' | 'partial' | 'error' | 'disabled';

export interface PostureAccount {
  id: string;
  kind: 'cloud' | 'kubernetes';
  provider: PostureProvider;
  name: string;
  externalId: string | null;
  cloudAccountId: string | null;
  enabled: boolean;
  status: PostureAccountStatus;
  lastScanAt: string | null;
  nextScanAt: string | null;
  lastError: string | null;
  lastDurationMs: number | null;
  resourceCount: number;
  openFindings: number;
  score: number | null;
  serviceId: string | null;
  serviceName: string | null;
  owner: string | null;
}

export interface PostureScan {
  id: string;
  accountId: string;
  accountName: string;
  trigger: string;
  status: 'running' | 'ok' | 'partial' | 'error';
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  resources: number;
  evaluations: number;
  failed: number;
  newFindings: number;
  resolvedFindings: number;
  changes: number;
  errors: Array<{ scope: string; message: string }>;
}

export interface PostureTrendPoint {
  day: string;
  score: number | null;
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface ComplianceFrameworkSummary {
  id: FrameworkId;
  name: string;
  short: string;
  version: string;
  description: string;
  /**
   * Percent of evaluated resources that comply (null without data): a resource is evaluated when at
   * least one enabled rule mapped to the framework ran on it, and complies when none of those rules has
   * an open, unmuted failure of low severity or above on it.
   */
  score: number | null;
  /** Evaluated resources that comply (`pass`) or have at least one counting failure (`fail`). */
  resources: { pass: number; fail: number };
  controls: { passed: number; failed: number; noData: number; total: number };
  evaluations: { pass: number; fail: number };
}

export interface ComplianceControl {
  id: string;
  title: string;
  status: 'pass' | 'fail' | 'no-data';
  rules: Array<{ id: string; title: string; severity: PostureSeverity; provider: PostureProvider; pass: number; fail: number; muted: number }>;
}

export interface ComplianceFrameworkDetail {
  framework: ComplianceFrameworkSummary;
  controls: ComplianceControl[];
  trend: Array<{ day: string; score: number | null }>;
}

export interface PostureTopResource {
  id: string;
  name: string;
  type: string;
  provider: PostureProvider;
  accountName: string;
  riskScore: number;
  open: number;
  worst: PostureSeverity;
  riskFactors: RiskFactor[];
}

export interface PostureOverview {
  score: number | null;
  scoreDelta: number | null;
  open: Record<PostureSeverity, number>;
  openTotal: number;
  muted: number;
  new7d: number;
  resolved7d: number;
  evaluations: { pass: number; fail: number };
  resources: number;
  trend: PostureTrendPoint[];
  topResources: PostureTopResource[];
  compliance: ComplianceFrameworkSummary[];
  recent: PostureFinding[];
  accounts: PostureAccount[];
  byProvider: Array<{ provider: PostureProvider; open: number; score: number | null; resources: number }>;
  byCategory: Array<{ category: RuleCategory; open: number }>;
  attackPaths: number;
  lastScanAt: string | null;
}

export interface PostureResource {
  id: string;
  provider: PostureProvider;
  type: string;
  resourceId: string;
  name: string;
  region: string | null;
  accountId: string;
  accountName: string;
  tags: Record<string, string>;
  owner: string | null;
  service: string | null;
  internetExposed: boolean;
  open: number;
  worst: PostureSeverity | null;
  riskScore: number;
  firstSeenAt: string;
  lastSeenAt: string;
  changedAt: string | null;
  deletedAt: string | null;
}

export interface PostureResourcesResponse {
  resources: PostureResource[];
  total: number;
  facets: Record<string, PostureFacetValue[]>;
}

export interface PostureDiffEntry {
  path: string;
  op: 'add' | 'remove' | 'change';
  before?: unknown;
  after?: unknown;
}

export interface PostureSnapshot {
  id: number;
  at: string;
  kind: 'created' | 'changed' | 'deleted';
  diff: PostureDiffEntry[];
}

export interface PostureRelationship {
  type: string;
  label: string;
  target: { id: string | null; resourceId: string; name: string; type: string | null };
}

export interface TelemetryLink {
  kind: 'metrics' | 'logs' | 'apm' | 'infrastructure' | 'events';
  label: string;
  url: string;
}

export interface PostureResourceDetail extends PostureResource {
  config: Record<string, unknown>;
  relationships: PostureRelationship[];
  findings: PostureFinding[];
  history: PostureSnapshot[];
  links: TelemetryLink[];
}

export interface IdentityPrincipal {
  /** Inventory resource id. */
  id: string;
  provider: PostureProvider;
  type: string;
  kind: 'user' | 'role' | 'group' | 'service-account' | 'member' | 'principal';
  name: string;
  accountName: string;
  admin: boolean;
  mfa: boolean | null;
  lastUsedAt: string | null;
  keys: Array<{ id: string; ageDays: number; lastUsedAt: string | null; active: boolean }>;
  escalations: string[];
  risks: Array<{ findingId: string; ruleId: string; title: string; severity: PostureSeverity }>;
  riskScore: number;
}

export interface IdentityRisksResponse {
  summary: {
    principals: number;
    withoutMfa: number;
    staleKeys: number;
    admins: number;
    escalationPaths: number;
    crossAccountTrusts: number;
    publicResources: number;
    primitiveRoles: number;
    ownerSprawl: number;
  };
  principals: IdentityPrincipal[];
  findings: PostureFinding[];
}

export const IAC_FORMATS = ['terraform-plan', 'cloudformation', 'kubernetes'] as const;
export type IacFormat = (typeof IAC_FORMATS)[number];

export const IAC_FORMAT_LABELS: Record<IacFormat, string> = {
  'terraform-plan': 'Terraform plan',
  cloudformation: 'CloudFormation',
  kubernetes: 'Kubernetes manifests',
};

export interface IacFileInput {
  path: string;
  content: string;
  format?: IacFormat;
}

export interface IacScanSource {
  repo?: string;
  branch?: string;
  commit?: string;
  pullRequest?: string;
  url?: string;
  ci?: string;
}

export interface IacFinding {
  ruleId: string;
  title: string;
  severity: PostureSeverity;
  provider: PostureProvider;
  resourceType: string;
  /** Terraform address, CloudFormation logical id or `Kind/namespace/name`. */
  address: string;
  file: string;
  line: number | null;
  message: string | null;
  evidence: PostureEvidence[];
  remediation: PostureRemediation;
  frameworks: FrameworkId[];
}

export interface IacScanSummary {
  id: string;
  name: string;
  formats: IacFormat[];
  source: IacScanSource;
  failOn: PostureSeverity | 'none';
  passed: boolean;
  exitCode: 0 | 1;
  resourceCount: number;
  findingCount: number;
  counts: Record<PostureSeverity, number>;
  createdAt: string;
  createdBy: string | null;
}

export interface IacScanDetail extends IacScanSummary {
  findings: IacFinding[];
  resources: Array<{ address: string; type: string; resourceType: string | null; file: string; line: number | null; findings: number }>;
  errors: string[];
  passedChecks: number;
}

export interface PostureSettings {
  scanIntervalMinutes: number;
  notifyMinSeverity: PostureSeverity | 'off';
  pageMinSeverity: PostureSeverity | 'off';
  channelIds: string[];
  defaultServiceId: string | null;
  digestEnabled: boolean;
  /** UTC hour of the daily digest. */
  digestHour: number;
  snapshotRetentionDays: number;
  configChangeEvents: boolean;
}

export interface CustomRuleInput {
  title: string;
  description?: string;
  provider: PostureProvider;
  resourceType: string;
  severity: PostureSeverity;
  scope?: PostureCondition | null;
  condition: PostureCondition;
  remediation?: PostureRemediation;
  frameworks?: FrameworkMap;
  enabled?: boolean;
}

export interface RulePreviewResult {
  resource: { id: string; name: string; type: string; accountName: string; region: string | null };
  pass: boolean;
  evidence: PostureEvidence[];
}

export interface RulePreviewResponse {
  evaluated: number;
  passing: number;
  failing: number;
  skipped: number;
  results: RulePreviewResult[];
}

export interface AttackPathNode {
  id: string | null;
  name: string;
  type: string;
  provider: PostureProvider;
  label: string;
}

export interface AttackPath {
  id: string;
  kind: string;
  title: string;
  description: string;
  severity: PostureSeverity;
  nodes: AttackPathNode[];
  /** Edge labels between consecutive nodes. */
  edges: string[];
  findingIds: string[];
}

export interface PostureMeta {
  frameworks: FrameworkInfo[];
  resourceTypes: Array<{ id: string; label: string; provider: PostureProvider; count: number }>;
  operators: readonly ConditionOp[];
  ruleCount: number;
  customRuleCount: number;
}
