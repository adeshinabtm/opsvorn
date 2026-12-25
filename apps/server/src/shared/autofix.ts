// Autofix: from a production signal (an error, a failing or flaky test, a security finding, a slow
// query or a rightsizing recommendation) to a reviewed draft pull request. A fix session gathers
// evidence, explains the root cause, builds a minimal patch, validates it and, once approved, opens a
// draft pull request on GitHub or GitLab and watches its CI.

// ---------------------------------------------------------------- sources and problems

/**
 * Where a fix starts. apm_error, ci_test, dbm, optimization and manual are built in; error, debugger,
 * quality and codesec bind through `registerAutofixSource` (server) when those areas are present,
 * or take the evidence from the request payload until then.
 */
export const AUTOFIX_SOURCES = ['apm_error', 'error', 'debugger', 'ci_test', 'quality', 'codesec', 'dbm', 'optimization', 'manual'] as const;
export type AutofixSource = (typeof AUTOFIX_SOURCES)[number];

export const AUTOFIX_SOURCE_LABELS: Record<AutofixSource, string> = {
  apm_error: 'APM error',
  error: 'Error tracking issue',
  debugger: 'Exception replay',
  ci_test: 'Failing or flaky test',
  quality: 'Test quality',
  codesec: 'Security finding',
  dbm: 'Database recommendation',
  optimization: 'Rightsizing recommendation',
  manual: 'Manual report',
};

export const AUTOFIX_PROBLEMS = [
  'exception',
  'test_failure',
  'flaky_test',
  'missing_index',
  'unused_index',
  'duplicate_index',
  'slow_query',
  'rightsizing',
  'vulnerable_dependency',
  'code_finding',
  'other',
] as const;
export type AutofixProblem = (typeof AUTOFIX_PROBLEMS)[number];

export const AUTOFIX_PROBLEM_LABELS: Record<AutofixProblem, string> = {
  exception: 'Exception',
  test_failure: 'Failing test',
  flaky_test: 'Flaky test',
  missing_index: 'Missing index',
  unused_index: 'Unused index',
  duplicate_index: 'Duplicate index',
  slow_query: 'Slow query',
  rightsizing: 'Rightsizing',
  vulnerable_dependency: 'Vulnerable dependency',
  code_finding: 'Code finding',
  other: 'Other',
};

// ---------------------------------------------------------------- evidence

export type AutofixFrameMapping = 'exact' | 'rule' | 'prefix' | 'suffix' | 'source_map';

export interface AutofixFrame {
  fn: string | null;
  /** File as reported by the runtime. */
  file: string | null;
  line: number | null;
  column: number | null;
  inApp: boolean;
  /** Repository path after mapping (null: not found in the repository). */
  path: string | null;
  mappedBy: AutofixFrameMapping | null;
  /** Source position when the frame was mapped through a source map. */
  original?: { file: string; line: number; column: number | null } | null;
  /** Lines around the frame at the commit the patch is made against (1-based `start`). */
  snippet: { start: number; lines: string[] } | null;
}

export const AUTOFIX_EVIDENCE_KINDS = ['error', 'frame', 'code', 'commit', 'deploy', 'trace', 'log', 'variable', 'test', 'query', 'recommendation', 'finding', 'metric'] as const;
export type AutofixEvidenceKind = (typeof AUTOFIX_EVIDENCE_KINDS)[number];

/** One cited fact; the root cause refers to it as [E<n>]. */
export interface AutofixEvidenceItem {
  id: string;
  kind: AutofixEvidenceKind;
  title: string;
  detail: string | null;
  /** In-app (relative) or provider URL. */
  url: string | null;
}

export interface AutofixCommit {
  sha: string;
  message: string;
  author: string | null;
  at: string | null;
  url: string | null;
  files: string[];
}

export interface AutofixErrorInfo {
  type: string;
  message: string;
  stack: string | null;
  count: number | null;
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface AutofixTestInfo {
  suite: string | null;
  name: string;
  file: string | null;
  failures: number;
  flakes: number;
  flakeRate: number | null;
  lastError: string | null;
  quarantined: boolean;
  /** Devtools CI test id, when the test comes from CI visibility. */
  testId: string | null;
}

export interface AutofixQueryInfo {
  database: string | null;
  schema: string | null;
  table: string;
  columns: string[];
  index: string | null;
  /** The statement that fixes it (CREATE INDEX / DROP INDEX ...). */
  statement: string;
  meanMs: number | null;
  calls: number | null;
  rowsPerScan: number | null;
}

export interface AutofixWorkloadInfo {
  recommendationId: string;
  key: string;
  cluster: string | null;
  namespace: string | null;
  kind: string | null;
  name: string | null;
  action: string;
  savingsMonthly: number | null;
}

export interface AutofixFindingInfo {
  rule: string;
  severity: string;
  message: string;
  file: string | null;
  line: number | null;
  package: string | null;
  version: string | null;
  fixedVersion: string | null;
  ecosystem: string | null;
  cve: string | null;
}

export interface AutofixVariable {
  /** Index into `frames`. */
  frame: number;
  name: string;
  value: string;
}

export interface AutofixEvidence {
  problem: AutofixProblem;
  title: string;
  summary: string;
  service: string | null;
  env: string | null;
  version: string | null;
  /** owner/name (GitHub) or group/project (GitLab). */
  repo: string | null;
  /** Commit or branch the code was read at, and why that one. */
  ref: string | null;
  refKind: 'deployed_commit' | 'default_branch' | 'given' | null;
  error: AutofixErrorInfo | null;
  frames: AutofixFrame[];
  variables: AutofixVariable[];
  test: AutofixTestInfo | null;
  query: AutofixQueryInfo | null;
  workload: AutofixWorkloadInfo | null;
  finding: AutofixFindingInfo | null;
  commits: AutofixCommit[];
  traces: Array<{ traceId: string; url: string }>;
  logs: Array<{ at: string; level: string | null; message: string }>;
  items: AutofixEvidenceItem[];
  /** Where the problem lives in Opsvorn. */
  sourceUrl: string | null;
}

// ---------------------------------------------------------------- root cause, patch and validation

export type AutofixConfidence = 'high' | 'medium' | 'low';
export type AutofixVia = 'deterministic' | 'model';

export interface AutofixRootCause {
  summary: string;
  /** Markdown that cites evidence as [E1], [E2] ... */
  markdown: string;
  confidence: AutofixConfidence;
  via: AutofixVia;
  /** What to change, in words (always set when there is no patch). */
  suggestion: string | null;
}

export interface AutofixFileChange {
  path: string;
  status: 'modified' | 'added' | 'deleted';
  before: string | null;
  after: string | null;
  additions: number;
  deletions: number;
  language: string | null;
}

export const AUTOFIX_FIXERS = ['null_guard', 'missing_await', 'off_by_one', 'n_plus_one', 'index_migration', 'k8s_resources', 'dependency_bump', 'flaky_retry', 'model'] as const;
export type AutofixFixer = (typeof AUTOFIX_FIXERS)[number];

export const AUTOFIX_FIXER_LABELS: Record<AutofixFixer, string> = {
  null_guard: 'Null guard',
  missing_await: 'Missing await',
  off_by_one: 'Off-by-one bound',
  n_plus_one: 'N+1 queries',
  index_migration: 'Index migration',
  k8s_resources: 'Kubernetes requests and limits',
  dependency_bump: 'Dependency upgrade',
  flaky_retry: 'Flaky test retry',
  model: 'AI model',
};

export interface AutofixPatch {
  fixer: AutofixFixer;
  via: AutofixVia;
  summary: string;
  /** Unified diff (git format) of every file. */
  diff: string;
  files: AutofixFileChange[];
  additions: number;
  deletions: number;
  /** A test that would have caught it, or how to verify the fix. */
  tests: string | null;
  notes: string[];
}

export const AUTOFIX_CHECKS = ['applies', 'syntax', 'denied_paths', 'size', 'secrets', 'scope'] as const;
export type AutofixCheckId = (typeof AUTOFIX_CHECKS)[number];
export type AutofixCheckStatus = 'pass' | 'fail' | 'warn' | 'skip';

export interface AutofixCheck {
  id: AutofixCheckId;
  label: string;
  status: AutofixCheckStatus;
  detail: string | null;
}

export interface AutofixValidation {
  ok: boolean;
  checks: AutofixCheck[];
  at: string;
}

// ---------------------------------------------------------------- pull requests and CI

export const AUTOFIX_SCM_PROVIDERS = ['github', 'gitlab'] as const;
export type AutofixScmProvider = (typeof AUTOFIX_SCM_PROVIDERS)[number];

export type AutofixPrState = 'open' | 'merged' | 'closed';

export interface AutofixPullRequest {
  provider: AutofixScmProvider;
  repo: string;
  number: number;
  url: string;
  branch: string;
  base: string;
  headSha: string | null;
  title: string;
  draft: boolean;
  state: AutofixPrState;
  openedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  mergeSha: string | null;
  /** A later commit on the base branch reverted the merged fix. */
  revertedAt: string | null;
  revertSha: string | null;
}

export const AUTOFIX_CI_STATES = ['none', 'pending', 'running', 'passed', 'failed'] as const;
export type AutofixCiState = (typeof AUTOFIX_CI_STATES)[number];

export interface AutofixCiCheck {
  name: string;
  state: AutofixCiState;
  url: string | null;
  /** scm: the provider's checks API; devtools: CI visibility webhooks. */
  source: 'scm' | 'devtools';
}

export interface AutofixCi {
  state: AutofixCiState;
  checks: AutofixCiCheck[];
  url: string | null;
  checkedAt: string | null;
  finishedAt: string | null;
}

// ---------------------------------------------------------------- sessions

export const AUTOFIX_STATUSES = ['running', 'awaiting_approval', 'opening', 'pr_open', 'merged', 'closed', 'suggested', 'failed', 'rejected'] as const;
export type AutofixStatus = (typeof AUTOFIX_STATUSES)[number];

export const AUTOFIX_STATUS_LABELS: Record<AutofixStatus, string> = {
  running: 'Running',
  awaiting_approval: 'Awaiting approval',
  opening: 'Opening pull request',
  pr_open: 'Pull request open',
  merged: 'Merged',
  closed: 'Closed',
  suggested: 'Suggestion only',
  failed: 'Failed',
  rejected: 'Rejected',
};

export const AUTOFIX_STEPS = ['evidence', 'root_cause', 'patch', 'validate', 'approval', 'pull_request', 'ci'] as const;
export type AutofixStep = (typeof AUTOFIX_STEPS)[number];

export const AUTOFIX_STEP_LABELS: Record<AutofixStep, string> = {
  evidence: 'Gather evidence',
  root_cause: 'Root cause',
  patch: 'Patch',
  validate: 'Validate',
  approval: 'Approval',
  pull_request: 'Draft pull request',
  ci: 'CI',
};

/** Steps a session can be retried from. */
export const AUTOFIX_RETRY_STEPS = ['evidence', 'root_cause', 'patch', 'validate', 'pull_request', 'ci'] as const;
export type AutofixRetryStep = (typeof AUTOFIX_RETRY_STEPS)[number];

export type AutofixStepState = 'started' | 'ok' | 'warn' | 'error' | 'skipped' | 'info';

export interface AutofixStepEntry {
  id: number;
  step: AutofixStep;
  state: AutofixStepState;
  message: string;
  detail: Record<string, unknown> | null;
  durationMs: number | null;
  actor: string | null;
  at: string;
}

export interface AutofixUserRef {
  id: string;
  name: string;
}

export interface AutofixProviderRef {
  id: string;
  name: string;
  kind: string;
  model?: string;
}

export interface AutofixSessionSummary {
  id: string;
  source: AutofixSource;
  sourceRef: string;
  problem: AutofixProblem;
  title: string;
  service: string | null;
  repo: string | null;
  status: AutofixStatus;
  step: AutofixStep;
  fixer: AutofixFixer | null;
  prUrl: string | null;
  prNumber: number | null;
  prState: AutofixPrState | null;
  ciState: AutofixCiState | null;
  additions: number | null;
  deletions: number | null;
  createdBy: AutofixUserRef | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutofixSession extends AutofixSessionSummary {
  env: string | null;
  baseRef: string | null;
  incidentId: string | null;
  evidence: AutofixEvidence | null;
  rootCause: AutofixRootCause | null;
  patch: AutofixPatch | null;
  validation: AutofixValidation | null;
  pullRequest: AutofixPullRequest | null;
  ci: AutofixCi | null;
  provider: AutofixProviderRef | null;
  error: string | null;
  attempts: number;
  connection: { id: string; name: string; provider: AutofixScmProvider } | null;
  approvedBy: AutofixUserRef | null;
  approvedAt: string | null;
  steps: AutofixStepEntry[];
  /** What the caller may do now. */
  actions: { approve: boolean; reject: boolean; retry: AutofixRetryStep[]; refresh: boolean };
  /** Why approving is not possible (policy, missing connection ...). */
  blockedReason: string | null;
}

export interface AutofixSessionList {
  sessions: AutofixSessionSummary[];
  total: number;
  counts: Partial<Record<AutofixStatus, number>>;
}

// ---------------------------------------------------------------- create input

/** Evidence given by the caller: a manual report, or a source whose area is not present. */
export interface AutofixPayload {
  title?: string;
  service?: string;
  env?: string;
  version?: string;
  errorType?: string;
  message?: string;
  stack?: string;
  /** Lines of log output that came with the problem. */
  logs?: string[];
  variables?: Array<{ name: string; value: string; frame?: number }>;
  test?: { suite?: string; name: string; file?: string; error?: string; flaky?: boolean };
  finding?: Partial<AutofixFindingInfo> & { rule: string };
  /** Path in the repository the problem points at (when there is no stack). */
  file?: string;
  line?: number;
  /**
   * Source files to work on when no repository connection can read them. Before a pull request
   * opens, the patch is applied again to the repository's current code.
   */
  files?: Array<{ path: string; content: string }>;
}

export interface AutofixCreateInput {
  source: AutofixSource;
  sourceRef?: string;
  /** Repository override (owner/name or a URL). */
  repo?: string;
  /** Commit or branch override. */
  ref?: string;
  incidentId?: string;
  payload?: AutofixPayload;
}

// ---------------------------------------------------------------- policy

export type AutofixOpenRole = 'responder' | 'admin';

export interface AutofixPathMapping {
  /** Prefix of the runtime path, e.g. "/app/" or "webpack:///./". */
  from: string;
  /** Replacement in the repository, e.g. "" or "services/checkout/". */
  to: string;
}

export interface AutofixPolicy {
  enabled: boolean;
  /** Sources that can start sessions. */
  sources: AutofixSource[];
  /** Repository globs that may receive pull requests (empty: any). */
  repos: string[];
  /** A person approves every patch before its pull request opens (default). */
  requireApproval: boolean;
  /** Lowest role that can approve patches and open pull requests. */
  openRole: AutofixOpenRole;
  /** Explain and suggest, never open pull requests. */
  suggestOnly: boolean;
  maxFiles: number;
  /** Added plus removed lines. */
  maxLines: number;
  /** Path globs a patch must never touch. */
  deniedPaths: string[];
  /** Ask the assistant's model when no offline fixer applies. */
  useModel: boolean;
  /** Assistant provider for autofix (null: the investigations provider). */
  providerId: string | null;
  pathMappings: AutofixPathMapping[];
  branchPrefix: string;
  labels: string[];
  /** Quarantine a flaky test in CI visibility when its fix pull request opens. */
  quarantineFlaky: boolean;
  /** Post the fix to the linked incident's timeline. */
  postToIncident: boolean;
}

export const DEFAULT_DENIED_PATHS = [
  '**/.env',
  '**/.env.*',
  '**/*secret*',
  '**/*credential*',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa*',
  '.github/workflows/**',
  '.gitlab-ci.yml',
  '.circleci/**',
  'Jenkinsfile',
  '**/package-lock.json',
  '**/pnpm-lock.yaml',
  '**/yarn.lock',
  '**/go.sum',
  '**/Cargo.lock',
  '**/poetry.lock',
  '**/Gemfile.lock',
  '**/composer.lock',
];

export const DEFAULT_PATH_MAPPINGS: AutofixPathMapping[] = [];

export const defaultAutofixPolicy = (): AutofixPolicy => ({
  enabled: true,
  sources: [...AUTOFIX_SOURCES],
  repos: [],
  requireApproval: true,
  openRole: 'responder',
  suggestOnly: false,
  maxFiles: 5,
  maxLines: 200,
  deniedPaths: [...DEFAULT_DENIED_PATHS],
  useModel: true,
  providerId: null,
  pathMappings: DEFAULT_PATH_MAPPINGS.map((m) => ({ ...m })),
  branchPrefix: 'opsvorn/autofix-',
  labels: ['opsvorn-autofix'],
  quarantineFlaky: false,
  postToIncident: true,
});

// ---------------------------------------------------------------- connections

export interface AutofixConnection {
  id: string;
  name: string;
  provider: AutofixScmProvider;
  apiUrl: string;
  /** Repository globs this connection serves (empty: any). */
  repos: string[];
  defaultBranch: string | null;
  hasToken: boolean;
  enabled: boolean;
  lastUsedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AutofixConnectionInput {
  name: string;
  provider: AutofixScmProvider;
  apiUrl?: string;
  repos?: string[];
  defaultBranch?: string | null;
  /** New token; null clears it, undefined keeps it. */
  token?: string | null;
  enabled?: boolean;
}

export interface AutofixConnectionTest {
  ok: boolean;
  message: string;
  user: string | null;
}

export const DEFAULT_SCM_API: Record<AutofixScmProvider, string> = {
  github: 'https://api.github.com',
  gitlab: 'https://gitlab.com/api/v4',
};

// ---------------------------------------------------------------- metrics

export interface AutofixMetricsRow {
  key: string;
  sessions: number;
  patched: number;
  opened: number;
  merged: number;
}

export interface AutofixMetrics {
  days: number;
  sessions: number;
  patched: number;
  suggested: number;
  failed: number;
  opened: number;
  merged: number;
  closed: number;
  reverted: number;
  ciPassed: number;
  ciFailed: number;
  /** Merged out of pull requests that were merged or closed. */
  acceptanceRate: number | null;
  medianToPrMs: number | null;
  medianToMergeMs: number | null;
  bySource: AutofixMetricsRow[];
  byFixer: AutofixMetricsRow[];
  daily: Array<{ day: string; sessions: number; opened: number; merged: number }>;
}

export interface AutofixOverview {
  policy: AutofixPolicy;
  connections: number;
  model: AutofixProviderRef | null;
  sources: Array<{ source: AutofixSource; label: string; available: boolean; enabled: boolean }>;
}

// ---------------------------------------------------------------- helpers

export const isAutofixSource = (v: unknown): v is AutofixSource => typeof v === 'string' && (AUTOFIX_SOURCES as readonly string[]).includes(v);

export const AUTOFIX_ACTIVE: readonly AutofixStatus[] = ['running', 'awaiting_approval', 'opening', 'pr_open'];

/** Glob match for repository and path patterns: `*` within a segment, `**` across segments. */
export function globMatch(pattern: string, value: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '*') {
      if (p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i').test(value);
}
