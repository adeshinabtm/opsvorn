// Quality gates: rules that a commit must meet before it ships and a deployment must meet after it, the
// checks that evaluated them, and code coverage.

export const GATE_KINDS = ['tests', 'coverage', 'code_security', 'synthetics', 'version', 'monitors', 'slo'] as const;
export type GateKind = (typeof GATE_KINDS)[number];

/** `build` checks a commit in CI, `deployment` watches a service for a while after a deployment. */
export const GATE_STAGES = ['build', 'deployment'] as const;
export type GateStage = (typeof GATE_STAGES)[number];

export const GATE_STAGE_LABEL: Record<GateStage, string> = { build: 'Before deploying', deployment: 'After deploying' };

export const GATE_KIND_INFO: Record<GateKind, { label: string; description: string; stages: GateStage[] }> = {
  tests: { label: 'Tests', description: 'No new failing or flaky tests in the results your CI sent.', stages: ['build'] },
  coverage: { label: 'Code coverage', description: 'Enough of the code, or of the changed lines, is run by tests.', stages: ['build'] },
  code_security: { label: 'Code security', description: 'No new vulnerabilities or secrets of the severities you choose.', stages: ['build'] },
  synthetics: { label: 'Synthetic tests', description: 'The API and browser tests that CI ran for this commit passed.', stages: ['build'] },
  version: { label: 'New version', description: 'The new version has no more errors and is no slower than the one before, as seen in traces.', stages: ['deployment'] },
  monitors: { label: 'Monitors', description: 'None of the monitors you choose is down or alerting.', stages: ['build', 'deployment'] },
  slo: { label: 'Error budget', description: 'The SLOs have error budget left and no release freeze is active.', stages: ['build', 'deployment'] },
};

export const GATE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type GateSeverity = (typeof GATE_SEVERITIES)[number];

export interface GateConfig {
  tests: {
    /** Tests that may fail. */
    maxFailures: number;
    /** Leave out failures that the base commit has too. */
    onlyNew: boolean;
    /** Leave out tests known to be flaky. */
    ignoreKnownFlaky: boolean;
    /** Tests that may become flaky with this commit; null doesn't check. */
    maxNewFlaky: number | null;
  };
  coverage: {
    /** Percent of all lines; null doesn't check. */
    minTotal: number | null;
    /** Percentage points it may drop against the base commit. */
    maxDrop: number | null;
    /** Percent of the changed lines. */
    minPatch: number | null;
    /** Only coverage uploaded with this flag; empty uses everything. */
    flag: string;
  };
  code_security: { severities: GateSeverity[] };
  synthetics: Record<string, never>;
  version: { errors: boolean; latency: boolean };
  monitors: { monitorIds: string[]; tags: string[]; includeDegraded: boolean };
  slo: { sloIds: string[]; /** Percent of the error budget. */ minBudget: number };
}

export const GATE_DEFAULTS: GateConfig = {
  tests: { maxFailures: 0, onlyNew: true, ignoreKnownFlaky: true, maxNewFlaky: null },
  coverage: { minTotal: null, maxDrop: 1, minPatch: 80, flag: '' },
  code_security: { severities: ['critical', 'high'] },
  synthetics: {},
  version: { errors: true, latency: true },
  monitors: { monitorIds: [], tags: [], includeDegraded: false },
  slo: { sloIds: [], minBudget: 0 },
};

/** What a rule applies to; an empty list means everything. Repositories, branches and services accept `*`. */
export interface GateScope {
  repos: string[];
  branches: string[];
  services: string[];
  envs: string[];
}

export interface GateRuleInput {
  name: string;
  enabled: boolean;
  kind: GateKind;
  stage: GateStage;
  config: GateConfig[GateKind];
  scope: GateScope;
  /** A failing rule fails the gate; otherwise it only shows a warning. */
  blocking: boolean;
  /** What a rule counts as when there is nothing to check yet (no test results, no traffic). */
  onNoData: 'pass' | 'fail';
  /** After a deployment: how long the rule watches. */
  watchMinutes: number;
  /** Runs when a deployment fails this rule, e.g. a rollback. */
  workflowId: string | null;
}

export interface GateRule extends GateRuleInput {
  id: string;
  createdAt: string;
  updatedAt: string;
  workflowName: string | null;
  /** Result of the newest check that used the rule. */
  lastOutcome: GateOutcome | null;
}

export type GateOutcome = 'passed' | 'failed' | 'warning' | 'no_data' | 'waiting';

export interface GateRuleResult {
  ruleId: string;
  name: string;
  kind: GateKind;
  blocking: boolean;
  outcome: GateOutcome;
  /** One line: what was measured. */
  summary: string;
  /** Failing tests, findings, monitors… */
  items: string[];
  /** Page with the details. */
  link: string | null;
}

/** What was true already when a check began, by rule: monitors that were alerting before a deployment. */
export type GateRunState = Record<string, { alerting?: string[] }>;

export type GateRunStatus = 'running' | 'passed' | 'failed' | 'cancelled';

export interface GateSubject {
  repo: string | null;
  sha: string | null;
  branch: string | null;
  /** Commit to compare with. */
  base: string | null;
  pr: number | null;
  service: string | null;
  env: string | null;
  version: string | null;
}

export interface GateRun extends GateSubject {
  id: string;
  stage: GateStage;
  status: GateRunStatus;
  results: GateRuleResult[];
  /** Why it ended, in one line. */
  summary: string;
  startedAt: string;
  finishedAt: string | null;
  /** End of the watch after a deployment. */
  watchUntil: string | null;
  /** `automatic`: a deployment that Opsvorn was told about. */
  source: 'cli' | 'api' | 'automatic';
  /** What the failure started; without a run when the workflow is turned off. */
  workflowRuns: Array<{ workflowId: string; name: string; runId: string | null }>;
  url: string;
}

export interface QualityOverview {
  days: number;
  runs: number;
  passed: number;
  failed: number;
  running: number;
  rules: number;
  repos: number;
}

export const GATE_LIMITS = { rules: 100, name: 120, scope: 50, watchMinutes: 240, items: 20 } as const;
export const DEFAULT_WATCH_MINUTES = 15;

// ---------------------------------------------------------------- coverage

/** Inclusive line ranges. */
export type LineRanges = Array<[number, number]>;

export interface FileCoverage {
  path: string;
  covered: LineRanges;
  missed: LineRanges;
}

export interface CoverageTotals {
  /** Lines that can be run. */
  lines: number;
  covered: number;
}

export interface PatchCoverage extends CoverageTotals {
  files: Array<{ path: string; lines: number; covered: number; missed: LineRanges }>;
}

export interface CoverageReport extends CoverageTotals {
  id: string;
  /** `owner/name` */
  repo: string;
  repoUrl: string | null;
  sha: string;
  branch: string | null;
  pr: number | null;
  flags: string[];
  files: number;
  patch: CoverageTotals | null;
  createdAt: string;
  updatedAt: string;
}

export interface CoverageRepo {
  repo: string;
  /** Newest commit of the default branch, or of any branch. */
  latest: CoverageReport;
  /** Percent, oldest first. */
  history: Array<{ at: string; sha: string; percent: number }>;
  /** Percentage points against the report before. */
  change: number | null;
}

export interface CoverageDetail extends CoverageReport {
  /** The report it is compared with. */
  base: { id: string; sha: string; branch: string | null; percent: number } | null;
  /** Null when the lines of an old report were deleted; the totals stay. */
  tree: Array<CoverageTotals & { path: string; change: number | null }> | null;
  patchFiles: PatchCoverage['files'];
  byFlag: Array<CoverageTotals & { flag: string }>;
}

export interface CoverageFile extends CoverageTotals {
  path: string;
  hit: LineRanges;
  miss: LineRanges;
  /** Lines that this commit changed. */
  changed: LineRanges;
  /** The file at that commit on the code host. */
  url: string | null;
}

export const percentOf = (t: CoverageTotals): number | null => (t.lines ? (100 * t.covered) / t.lines : null);

/** `81.25` shows as `81.3 %`; never rounds up to 100. */
export function formatPercent(p: number | null): string {
  if (p === null) return 'n/a';
  const shown = p < 100 && p > 99.9 ? 99.9 : Math.round(p * 10) / 10;
  return `${shown}%`;
}
