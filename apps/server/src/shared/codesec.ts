// Code security (SAST, secrets, SARIF) types shared by the server and the web app. No Node imports.

export const CODE_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type CodeSeverity = (typeof CODE_SEVERITIES)[number];

export const SEVERITY_RANK: Record<CodeSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export function isCodeSeverity(v: unknown): v is CodeSeverity {
  return typeof v === 'string' && (CODE_SEVERITIES as readonly string[]).includes(v);
}

export function atLeast(severity: CodeSeverity, min: CodeSeverity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[min];
}

/** new: first seen in the latest scan; open: seen again; fixed: gone from a later scan; reopened: back after a fix. */
export const FINDING_STATES = ['new', 'open', 'fixed', 'reopened', 'ignored'] as const;
export type FindingState = (typeof FINDING_STATES)[number];

/** States that still need work (count towards totals, SLAs and gates). */
export const ACTIVE_STATES: readonly FindingState[] = ['new', 'open', 'reopened'];

export const IGNORE_REASONS = ['false_positive', 'accepted_risk', 'used_in_tests', 'revoked', 'inline'] as const;
export type IgnoreReason = (typeof IGNORE_REASONS)[number];

export const IGNORE_REASON_LABELS: Record<IgnoreReason, string> = {
  false_positive: 'False positive',
  accepted_risk: 'Accepted risk',
  used_in_tests: 'Used in tests',
  revoked: 'Secret revoked',
  inline: 'Suppressed in code',
};

export type FindingKind = 'sast' | 'secret';

export const CODE_LANGUAGES = ['javascript', 'typescript', 'python', 'go', 'java', 'ruby'] as const;
export type CodeLanguage = (typeof CODE_LANGUAGES)[number] | 'other';

export const LANGUAGE_LABELS: Record<CodeLanguage, string> = {
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  python: 'Python',
  go: 'Go',
  java: 'Java',
  ruby: 'Ruby',
  other: 'Other',
};

export interface FlowStep {
  path: string;
  line: number;
  col?: number;
  /** source: untrusted input; step: propagation; sanitizer: a check that did not apply; call: into a helper; sink: the dangerous use. */
  kind: 'source' | 'step' | 'sanitizer' | 'call' | 'sink';
  label: string;
}

export interface CodeExcerpt {
  startLine: number;
  /** Already redacted: secrets inside are replaced by their masked preview. */
  lines: string[];
}

export interface SecretInfo {
  detector: string;
  detectorName: string;
  /** Masked preview such as "sk_test_…9fQx". The raw value is never stored. */
  preview: string;
  length: number;
  /** Keyed hash (HMAC-SHA256) of the value; equal secrets share it. */
  hash: string;
  /** How the match was confirmed: checksum (CRC32), format (structure decoded), pair (key id + secret), entropy. */
  validation: 'checksum' | 'format' | 'pair' | 'entropy' | 'pattern';
  /** Commits that added the value (history scans). */
  commits?: string[];
}

export interface ProductionContext {
  reachable: boolean;
  /** Telemetry services the repository maps to. */
  services: string[];
  /** route: an APM resource matches a route handler containing the finding; file: spans reference the file. */
  matched: 'route' | 'file' | null;
  route?: { method: string; path: string; file: string; line: number };
  service?: string;
  resource?: string;
  requestsPerDay?: number;
  errorRate?: number;
  env?: string;
  /** Owning on-call service and who is on call right now. */
  owner?: { service?: string; team?: string | null; oncallServiceId?: string | null; onCall: string[] };
  checkedAt: string;
}

export interface CodeRuleInfo {
  id: string;
  name: string;
  severity: CodeSeverity;
  languages: string[];
  cwe: string[];
  owasp: string | null;
  message: string;
  fix: string | null;
  help: string;
  /** taint: source-to-sink flow; pattern: structural match; secret: credential detector. */
  kind: 'taint' | 'pattern' | 'secret';
  precision: 'high' | 'medium' | 'low';
  tags: string[];
  builtin: boolean;
  enabled: boolean;
  /** Severity configured for this deployment (null keeps the default). */
  severityOverride: CodeSeverity | null;
  hasAutofix: boolean;
  openFindings?: number;
  /** YAML source of custom rules. */
  source?: string;
}

export interface CodeRepoSummary {
  id: string;
  name: string;
  url: string | null;
  defaultBranch: string;
  services: string[];
  team: string | null;
  lastScanAt: string | null;
  lastScanStatus: string | null;
  lastCommit: string | null;
  open: Record<CodeSeverity, number>;
  openTotal: number;
  secrets: number;
  reachable: number;
  createdAt: string;
}

export interface CodeScanStats {
  files: number;
  bytes: number;
  skipped: number;
  skippedReasons: Record<string, number>;
  languages: Record<string, number>;
  rules: number;
  durationMs: number;
  /** typescript: AST engine; fallback: regex/token engine (TypeScript unavailable, reduced fidelity). */
  engine: 'typescript' | 'fallback' | 'sarif';
  reducedFidelity: boolean;
  routes: number;
  commits?: number;
  /** Scan the new/fixed diff is computed against (base commit, base branch, or the branch's previous scan). */
  baseline?: { scanId: string; commit: string | null; branch: string } | null;
  /** SARIF imports: results read and results skipped (invalid or over the cap). */
  results?: number;
  /** Findings beyond the per-scan cap are dropped and the scan does not resolve absent findings. */
  truncated?: number;
}

export interface CodeScanCounts {
  total: number;
  new: number;
  fixed: number;
  reopened: number;
  ignored: number;
  bySeverity: Record<CodeSeverity, number>;
  secrets: number;
}

export interface CodeScanSummary {
  id: string;
  repoId: string;
  repo: string;
  branch: string;
  commit: string | null;
  baseBranch: string | null;
  baseCommit: string | null;
  pr: number | null;
  prTitle: string | null;
  kind: 'sast' | 'sarif' | 'history';
  tool: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  error: string | null;
  source: string;
  stats: Partial<CodeScanStats>;
  counts: Partial<CodeScanCounts>;
  gate: GateSummary | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface GateSummary {
  status: 'passed' | 'failed';
  summary: string;
  violations: number;
  evaluatedAt: string;
}

export interface CodeFindingSummary {
  id: string;
  repoId: string;
  repo: string;
  branch: string;
  fingerprint: string;
  kind: FindingKind;
  ruleId: string;
  ruleName: string;
  tool: string;
  title: string;
  message: string;
  severity: CodeSeverity;
  cwe: string[];
  owasp: string | null;
  language: CodeLanguage;
  path: string;
  line: number;
  endLine: number;
  state: FindingState;
  ignoreReason: IgnoreReason | null;
  ignoreComment: string | null;
  ignoredUntil: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  production: ProductionContext | null;
  priority: number;
  reducedFidelity: boolean;
  secret: SecretInfo | null;
  firstSeenAt: string;
  lastSeenAt: string;
  fixedAt: string | null;
  slaDueAt: string | null;
  slaBreached: boolean;
  introducedIn: { pr: number | null; commit: string | null; branch: string } | null;
  /** Set when listing a scan's findings: absent from the scan's baseline. */
  isNew?: boolean;
}

export interface FindingEvent {
  id: string;
  at: string;
  kind: 'created' | 'seen' | 'fixed' | 'reopened' | 'ignored' | 'unignored' | 'assigned' | 'comment' | 'severity' | 'alerted' | 'expired';
  actor: string;
  note: string | null;
  scanId: string | null;
  commit: string | null;
}

export interface CodeFindingDetail extends CodeFindingSummary {
  snippet: string;
  excerpt: CodeExcerpt | null;
  flow: FlowStep[];
  fix: string | null;
  /** Unified diff suggested for simple rules. */
  autofix: string | null;
  help: string;
  helpUri: string | null;
  rule: CodeRuleInfo | null;
  events: FindingEvent[];
  meta: Record<string, unknown>;
}

export interface GateViolation {
  id: string;
  fingerprint: string;
  ruleId: string;
  severity: CodeSeverity;
  kind: FindingKind;
  title: string;
  path: string;
  line: number;
  reachable: boolean;
}

export interface GateResult {
  status: 'passed' | 'failed' | 'pending';
  conclusion: 'success' | 'failure' | 'neutral';
  summary: string;
  repo: string;
  scanId: string | null;
  commit: string | null;
  pr: number | null;
  baseline: { scanId: string; commit: string | null; branch: string } | null;
  policy: GatePolicy;
  counts: { new: Record<CodeSeverity, number>; newSecrets: number; fixed: number; total: number };
  violations: GateViolation[];
  /** Body for POST /repos/{owner}/{repo}/check-runs (annotations capped at 50, as GitHub requires). */
  checkRun: GitHubCheckRun;
  /** Markdown for a pull request comment. */
  comment: string;
  evaluatedAt: string;
}

export interface GitHubCheckRun {
  name: string;
  head_sha: string;
  status: 'completed';
  conclusion: 'success' | 'failure' | 'neutral';
  output: {
    title: string;
    summary: string;
    text: string;
    annotations: Array<{
      path: string;
      start_line: number;
      end_line: number;
      annotation_level: 'failure' | 'warning' | 'notice';
      title: string;
      message: string;
      raw_details?: string;
    }>;
  };
}

export interface GatePolicy {
  /** Severities that fail the gate when new (or present, with onlyNew false). */
  failOn: CodeSeverity[];
  failOnSecrets: boolean;
  /** Only findings new compared with the baseline count (PR mode). */
  onlyNew: boolean;
  /** Only fail on findings in code that receives production traffic. */
  productionOnly: boolean;
}

export interface AlertRuleConfig {
  enabled: boolean;
  /** page: create an alert on the owning on-call service; notify: post to channels without paging. */
  mode: 'page' | 'notify';
  minSeverity: CodeSeverity;
  /** Only findings seen in production. */
  productionOnly: boolean;
  /** On-call service used when the owning service has none. */
  serviceId: string | null;
  channelIds: string[];
}

export interface CodeSecSettings {
  gate: GatePolicy;
  /** Days to fix by severity (0 = no SLA). */
  sla: Record<CodeSeverity, number>;
  alert: AlertRuleConfig;
  /** Secrets allowlist: path globs, value regexes and hashes of known-safe values. */
  allowlist: { paths: string[]; patterns: string[]; hashes: string[] };
  /** Extra path globs excluded from every scan. */
  excludes: string[];
  /** Environments that count as production for runtime context. */
  productionEnvs: string[];
}

export const DEFAULT_SETTINGS: CodeSecSettings = {
  gate: { failOn: ['critical', 'high'], failOnSecrets: true, onlyNew: true, productionOnly: false },
  sla: { critical: 7, high: 30, medium: 90, low: 180, info: 0 },
  alert: { enabled: false, mode: 'notify', minSeverity: 'critical', productionOnly: true, serviceId: null, channelIds: [] },
  allowlist: { paths: [], patterns: [], hashes: [] },
  excludes: [],
  productionEnvs: ['prod', 'production'],
};

export interface CodeRepoDetail extends CodeRepoSummary {
  /** Services found automatically (service definitions and span tags). */
  autoServices: string[];
  contextAt: string | null;
  branches: Array<{ branch: string; isDefault: boolean; lastScanAt: string; lastCommit: string | null; open: number }>;
  pulls: Array<{ pr: number; title: string | null; branch: string; lastScanAt: string; commit: string | null; gate: GateSummary | null; newFindings: number }>;
  scans: CodeScanSummary[];
  routes: number;
}

export interface CodeFindingsPage {
  items: CodeFindingSummary[];
  total: number;
}

/** A leaked credential, grouped by its keyed hash across every location it was found in. */
export interface CodeSecretSummary {
  hash: string;
  detector: string;
  detectorName: string;
  preview: string;
  length: number;
  validation: SecretInfo['validation'];
  severity: CodeSeverity;
  /** Worst state across locations: active when any location is still open. */
  active: boolean;
  repos: string[];
  locations: Array<{ findingId: string; repo: string; branch: string; path: string; line: number; state: FindingState; history: boolean }>;
  commits: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface CodeScanSubmitResult {
  scans: CodeScanSummary[];
  /** Gate of the uploaded commit once every scan finished (wait=1); null while scans run. */
  gate: GateResult | null;
}

export interface SecretDetectorInfo {
  id: string;
  name: string;
  provider: string;
  severity: CodeSeverity;
  validation: SecretInfo['validation'];
  keywords: string[];
}

export interface CodeSecOverview {
  open: Record<CodeSeverity, number>;
  openTotal: number;
  reachable: number;
  reachableCritical: number;
  secrets: number;
  fixed30d: number;
  slaBreached: number;
  byState: Record<FindingState, number>;
  cweTop: Array<{ cwe: string; name: string; count: number }>;
  languages: Array<{ language: CodeLanguage; count: number }>;
  repos: CodeRepoSummary[];
  trend: Array<{ day: string; opened: number; fixed: number; open: number }>;
  top: CodeFindingSummary[];
  recentScans: CodeScanSummary[];
  engine: { typescript: boolean };
}

export const CWE_NAMES: Record<string, string> = {
  'CWE-20': 'Improper input validation',
  'CWE-22': 'Path traversal',
  'CWE-74': 'Injection',
  'CWE-77': 'Command injection',
  'CWE-78': 'OS command injection',
  'CWE-79': 'Cross-site scripting',
  'CWE-89': 'SQL injection',
  'CWE-90': 'LDAP injection',
  'CWE-94': 'Code injection',
  'CWE-95': 'Eval injection',
  'CWE-113': 'HTTP response splitting',
  'CWE-117': 'Log injection',
  'CWE-185': 'Incorrect regular expression',
  'CWE-200': 'Information exposure',
  'CWE-208': 'Timing discrepancy',
  'CWE-259': 'Hard-coded password',
  'CWE-285': 'Improper authorization',
  'CWE-295': 'Improper certificate validation',
  'CWE-319': 'Cleartext transmission',
  'CWE-326': 'Inadequate encryption strength',
  'CWE-327': 'Broken or risky crypto',
  'CWE-328': 'Weak hash',
  'CWE-329': 'Predictable IV',
  'CWE-330': 'Insufficiently random values',
  'CWE-338': 'Weak PRNG',
  'CWE-345': 'Insufficient verification of data authenticity',
  'CWE-347': 'Improper signature verification',
  'CWE-352': 'Cross-site request forgery',
  'CWE-377': 'Insecure temporary file',
  'CWE-400': 'Uncontrolled resource consumption',
  'CWE-489': 'Active debug code',
  'CWE-470': 'Unsafe reflection',
  'CWE-502': 'Deserialization of untrusted data',
  'CWE-532': 'Sensitive data in logs',
  'CWE-601': 'Open redirect',
  'CWE-611': 'XML external entities',
  'CWE-613': 'Insufficient session expiration',
  'CWE-614': 'Cookie without Secure',
  'CWE-643': 'XPath injection',
  'CWE-693': 'Protection mechanism failure',
  'CWE-732': 'Incorrect permission assignment',
  'CWE-759': 'Hash without salt',
  'CWE-798': 'Hard-coded credentials',
  'CWE-908': 'Uninitialized resource',
  'CWE-915': 'Mass assignment',
  'CWE-916': 'Weak password hash',
  'CWE-917': 'Expression language injection',
  'CWE-918': 'Server-side request forgery',
  'CWE-942': 'Permissive CORS',
  'CWE-943': 'NoSQL injection',
  'CWE-1004': 'Cookie without HttpOnly',
  'CWE-1321': 'Prototype pollution',
  'CWE-1333': 'ReDoS',
  'CWE-1336': 'Template injection',
};

export function cweName(cwe: string): string {
  return CWE_NAMES[cwe] ?? cwe;
}

/** Normalises "CWE-089", "cwe_89", "external/cwe/cwe-89" and 89 to "CWE-89". */
export function normalizeCwe(v: unknown): string | null {
  const m = /cwe[-_/: ]?0*(\d{1,5})/i.exec(String(v));
  if (m) return `CWE-${m[1]}`;
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return `CWE-${v}`;
  return null;
}

export const OWASP_TOP10: Record<string, string> = {
  A01: 'A01:2021 Broken Access Control',
  A02: 'A02:2021 Cryptographic Failures',
  A03: 'A03:2021 Injection',
  A04: 'A04:2021 Insecure Design',
  A05: 'A05:2021 Security Misconfiguration',
  A06: 'A06:2021 Vulnerable and Outdated Components',
  A07: 'A07:2021 Identification and Authentication Failures',
  A08: 'A08:2021 Software and Data Integrity Failures',
  A09: 'A09:2021 Security Logging and Monitoring Failures',
  A10: 'A10:2021 Server-Side Request Forgery',
};

export function owaspLabel(v: string | null | undefined): string | null {
  if (!v) return null;
  const m = /^(A\d\d)/.exec(v);
  return m ? (OWASP_TOP10[m[1]!] ?? v) : v;
}

/** Days until the SLA deadline (negative when breached). */
export function slaDaysLeft(dueAt: string | null, now = Date.now()): number | null {
  if (!dueAt) return null;
  return Math.floor((Date.parse(dueAt) - now) / 86_400_000);
}
