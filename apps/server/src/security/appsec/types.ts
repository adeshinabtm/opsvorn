// API contracts of the Application Security area, shared by the server and the web app
// (imported with `import type` from apps/web). Pure types and constants only.

export const APPSEC_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type AppsecSeverity = (typeof APPSEC_SEVERITIES)[number];

export const FINDING_KINDS = ['vulnerability', 'license', 'iac', 'secret'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

export const FINDING_STATUSES = ['open', 'in_progress', 'risk_accepted', 'false_positive', 'fixed'] as const;
export type FindingStatus = (typeof FINDING_STATUSES)[number];

export const SIGNAL_STATUSES = ['open', 'in_progress', 'resolved', 'false_positive'] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];

export const ATTACK_RULES = [
  'sqli',
  'xss',
  'lfi',
  'cmdi',
  'ssrf',
  'jndi',
  'ssti',
  'scanner',
  'recon',
  'credential_stuffing',
  'brute_force',
  'account_takeover',
] as const;
export type AttackRule = (typeof ATTACK_RULES)[number];

export const ENDPOINT_STATUSES = ['documented', 'shadow', 'zombie', 'orphan', 'no_spec'] as const;
export type EndpointStatus = (typeof ENDPOINT_STATUSES)[number];

export type LicenseCategory = 'permissive' | 'weak_copyleft' | 'strong_copyleft' | 'network_copyleft' | 'public_domain' | 'proprietary' | 'unknown';

export type SeverityCounts = Record<AppsecSeverity, number>;

// ------------------------------------------------------------------------------------------- findings

export interface AppsecFinding {
  id: string;
  kind: FindingKind;
  key: string;
  service: string | null;
  team: string | null;
  title: string;
  severity: AppsecSeverity;
  score: number | null;
  status: FindingStatus;
  statusReason: string | null;
  statusUntil: string | null;
  statusBy: { id: string; name: string } | null;
  statusAt: string | null;
  assignee: { id: string; name: string; email: string } | null;
  ruleId: string;
  ecosystem: string | null;
  packageName: string | null;
  packageVersion: string | null;
  fixedVersion: string | null;
  reachable: boolean;
  reachableEvidence: string | null;
  details: Record<string, unknown>;
  caseId: string | null;
  caseUrl: string | null;
  firstSeen: string;
  lastSeen: string;
  fixedAt: string | null;
  updatedAt: string;
}

export interface FindingList {
  findings: AppsecFinding[];
  total: number;
  counts: { severity: SeverityCounts; status: Record<FindingStatus, number>; kind: Record<FindingKind, number> };
}

export interface VulnRecord {
  id: string;
  aliases: string[];
  summary: string;
  details: string;
  severity: AppsecSeverity | 'unknown';
  cvssScore: number | null;
  cvssVector: string | null;
  packages: Array<{ ecosystem: string; name: string; ranges: string[]; fixed: string[] }>;
  references: Array<{ type: string; url: string }>;
  published: string | null;
  modified: string | null;
  withdrawn: string | null;
  source: 'osv' | 'import';
  fetchedAt: string;
}

export interface FindingDetail {
  finding: AppsecFinding;
  vuln: VulnRecord | null;
  /** Other open findings for the same vulnerability, license or rule. */
  related: AppsecFinding[];
  /** Manifests of the service that contain the package. */
  manifests: Array<{ manifest: string; direct: boolean; dev: boolean; sbomId: string }>;
  remediation: string;
  /** Markdown summary for tickets (used when the Cases module is unavailable). */
  markdown: string;
}

export interface FindingUpdate {
  status?: FindingStatus;
  reason?: string | null;
  /** Risk acceptance expiry (ISO date). */
  until?: string | null;
  assigneeId?: string | null;
}

// ------------------------------------------------------------------------------------- dependencies

export interface AppsecSbom {
  id: string;
  service: string;
  manifest: string;
  format: string;
  formatLabel: string;
  version: string | null;
  source: string;
  packages: number;
  direct: number;
  warnings: string[];
  createdBy: string | null;
  createdAt: string;
  /** The latest upload for its (service, manifest), i.e. the one the inventory reflects. */
  current: boolean;
}

export interface SbomIngestResult {
  sbom: AppsecSbom;
  packages: number;
  added: number;
  removed: number;
  findings: { opened: number; reopened: number; fixed: number; open: number };
  osv: { queried: number; cached: number; vulns: number; error: string | null };
  secrets: number;
  warnings: string[];
}

export interface AppsecPackage {
  ecosystem: string;
  name: string;
  version: string;
  purl: string | null;
  license: string;
  direct: boolean;
  dev: boolean;
  manifest: string;
  firstSeen: string;
}

export interface AppsecLibrary {
  ecosystem: string;
  name: string;
  version: string;
  purl: string | null;
  license: string;
  licenseCategory: LicenseCategory;
  direct: boolean;
  dev: boolean;
  services: string[];
  vulns: number;
  maxSeverity: AppsecSeverity | null;
  fixedVersion: string | null;
  runtime: boolean;
}

export interface LibraryList {
  libraries: AppsecLibrary[];
  total: number;
  ecosystems: Array<{ ecosystem: string; count: number }>;
}

export interface LicenseSummary {
  license: string;
  category: LicenseCategory;
  denied: boolean;
  packages: number;
  services: string[];
  examples: string[];
}

export interface RuntimeDependency {
  service: string;
  ecosystem: string;
  name: string;
  version: string;
  env: string;
  source: 'runtime' | 'stack' | 'scope';
  firstSeen: string;
  lastSeen: string;
}

// -------------------------------------------------------------------------------------- API inventory

export interface ApiEndpoint {
  service: string;
  method: string;
  route: string;
  status: EndpointStatus;
  tags: Array<'unauthenticated' | 'pii' | 'public' | 'under_attack' | 'deprecated' | 'errors'>;
  operationId: string | null;
  summary: string | null;
  firstSeen: string | null;
  lastSeen: string | null;
  requests24h: number;
  errorRate24h: number | null;
  authSeen: number;
  unauthSeen: number;
  piiKeys: string[];
  envs: string[];
  samplePath: string | null;
  attacks24h: number;
}

export interface ApiInventory {
  endpoints: ApiEndpoint[];
  counts: Record<EndpointStatus, number> & { total: number; unauthenticated: number; pii: number; public: number; underAttack: number };
  services: Array<{ service: string; endpoints: number; spec: boolean }>;
}

export interface ApiSpecSummary {
  service: string;
  title: string;
  version: string;
  format: 'openapi-3' | 'swagger-2';
  basePath: string;
  operations: number;
  deprecated: number;
  createdAt: string;
  updatedAt: string;
}

// ----------------------------------------------------------------------------------------- attacks

export interface AttackSignal {
  id: string;
  rule: AttackRule;
  ruleName: string;
  ip: string;
  severity: AppsecSeverity;
  status: SignalStatus;
  title: string;
  service: string;
  services: string[];
  endpoints: string[];
  userAgents: string[];
  users: string[];
  events: number;
  firstSeen: string;
  lastSeen: string;
  alertId: number | null;
  statusNote: string | null;
  statusBy: { id: string; name: string } | null;
  statusAt: string | null;
  blocked: boolean;
}

export interface AttackEvent {
  id: number;
  ts: string;
  rule: AttackRule;
  severity: AppsecSeverity;
  ip: string;
  service: string;
  env: string | null;
  method: string | null;
  route: string | null;
  path: string | null;
  httpStatus: number | null;
  location: string | null;
  payload: string | null;
  userAgent: string | null;
  userId: string | null;
  traceId: string | null;
  spanId: string | null;
  logId: number | null;
  signalId: string | null;
}

export interface SignalDetail {
  signal: AttackSignal;
  events: AttackEvent[];
  timeline: Array<{ ts: string; count: number }>;
  ip: IpSummary;
}

export interface IpSummary {
  ip: string;
  private: boolean;
  blocked: { id: string; value: string; reason: string; expiresAt: string | null } | null;
  signals: number;
  events: number;
  firstSeen: string | null;
  lastSeen: string | null;
  rules: Array<{ rule: AttackRule; count: number }>;
  services: string[];
}

export interface AttackStats {
  from: string;
  to: string;
  bucketMs: number;
  series: Array<{ ts: string; total: number; byRule: Partial<Record<AttackRule, number>> }>;
  byRule: Array<{ rule: AttackRule; count: number }>;
  topIps: Array<{ ip: string; count: number; rules: AttackRule[]; blocked: boolean }>;
  topServices: Array<{ service: string; count: number }>;
  topEndpoints: Array<{ service: string; endpoint: string; count: number }>;
  total: number;
}

export interface AttackRuleInfo {
  id: AttackRule;
  name: string;
  description: string;
  severity: AppsecSeverity;
  kind: 'payload' | 'behavioral';
  threshold?: number;
}

export interface RuleTestResult {
  matches: Array<{ rule: AttackRule; severity: AppsecSeverity; location: string; payload: string }>;
}

// --------------------------------------------------------------------------------------- denylist

export interface DenylistEntry {
  id: string;
  value: string;
  reason: string;
  expiresAt: string | null;
  signalId: string | null;
  source: 'manual' | 'auto';
  createdBy: string | null;
  createdAt: string;
  hits24h: number;
}

// -------------------------------------------------------------------------------------------- scans

export interface AppsecScan {
  id: string;
  kind: 'iac' | 'secrets';
  service: string | null;
  filename: string;
  format: string;
  findings: number;
  rules: string[];
  source: string;
  createdBy: string | null;
  createdAt: string;
}

export interface ScanIssue {
  rule: string;
  title: string;
  severity: AppsecSeverity;
  resource: string;
  location: string;
  message: string;
  remediation: string;
  /** Redacted match (secrets). */
  preview?: string;
  fingerprint?: string;
  line?: number;
}

export interface ScanResult {
  scan: AppsecScan;
  issues: ScanIssue[];
  findings: { opened: number; reopened: number; fixed: number };
}

// ------------------------------------------------------------------------------------------ overview

export interface AppsecOverview {
  findings: {
    open: number;
    severity: SeverityCounts;
    kind: Record<FindingKind, number>;
    reachable: number;
    new7d: number;
    fixed7d: number;
    meanTimeToFixDays: number | null;
  };
  trend: Array<{ day: string; open: number; opened: number; fixed: number }>;
  services: Array<{
    service: string;
    team: string | null;
    severity: SeverityCounts;
    packages: number;
    lastSbomAt: string | null;
    openSignals: number;
    endpoints: number;
    unauthenticated: number;
  }>;
  topVulnerabilities: Array<{
    ruleId: string;
    title: string;
    severity: AppsecSeverity;
    score: number | null;
    ecosystem: string | null;
    packageName: string | null;
    fixedVersion: string | null;
    services: string[];
    reachable: boolean;
  }>;
  attacks: { openSignals: number; events24h: number; blocked: number; byRule: Array<{ rule: AttackRule; count: number }> };
  api: { endpoints: number; shadow: number; zombie: number; orphan: number; unauthenticated: number; pii: number };
  sbom: { services: number; packages: number; lastUploadAt: string | null };
  osv: { mode: 'online' | 'offline'; vulns: number; lastSyncAt: string | null; lastError: string | null };
}

// ------------------------------------------------------------------------------------------ settings

export interface CveFilter {
  minSeverity: AppsecSeverity | 'all';
  keywords: string[];
}

export interface CveBulletin {
  id: string;
  severity: AppsecSeverity | 'unknown';
  published: string;
}

export interface AppsecSettings {
  osvMode: 'online' | 'offline';
  osvUrl: string;
  osvCacheHours: number;
  /** SPDX ids or prefixes ending in * ("GPL-*") that violate the license policy. */
  licenseDeny: string[];
  /** On-call service paged for high-severity attack signals (null: never page). */
  pagingServiceId: string | null;
  pageSeverity: AppsecSeverity;
  detection: {
    enabled: boolean;
    logs: boolean;
    windowMinutes: number;
    bruteForceThreshold: number;
    credentialStuffingUsers: number;
    autoResolveHours: number;
    /** Addresses and CIDR blocks never flagged (load balancers, scanners you run). */
    allowlist: string[];
  };
  denylist: {
    enabled: boolean;
    autoBlock: boolean;
    autoBlockSeverity: AppsecSeverity;
    autoBlockMinutes: number;
  };
  cveNotices: CveFilter & { enabled: boolean; channelIds: string[] };
  digest: {
    enabled: boolean;
    channelIds: string[];
    /** 0 = Sunday … 6 = Saturday (server local time). */
    dayOfWeek: number;
    hour: number;
  };
}

export interface AppsecSettingsResponse {
  settings: AppsecSettings;
  status: {
    osv: { vulns: number; cached: number; lastSyncAt: string | null; lastError: string | null };
    scanner: { spansWatermark: string | null; logsWatermark: number | null; lastRunAt: string | null; lastError: string | null };
    digest: { lastSentAt: string | null };
  };
  services: Array<{ id: string; name: string }>;
  channels: Array<{ id: string; name: string; type: string; acceptsNotices: boolean }>;
}

export interface DigestPreview {
  title: string;
  text: string;
  fields: Array<{ name: string; value: string }>;
}
