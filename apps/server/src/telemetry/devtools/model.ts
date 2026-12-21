// Provider-neutral records that webhook adapters and intake APIs normalize payloads into.
import type { CiStatus, CiStep, CiTestStatus, DeploymentStatus } from '../../shared/devtools';

export interface CommitRecord {
  sha: string;
  message: string;
  author: string | null;
  authoredAt: number | null;
  committedAt: number | null;
  url: string | null;
  /** Changed paths, when the payload lists them. */
  files?: string[];
}

export interface PushRecord {
  /** Repository remote or web URL. */
  repoUrl: string;
  branch: string | null;
  tag: string | null;
  defaultBranch: boolean | null;
  pushedAt: number;
  headSha: string | null;
  deleted: boolean;
  commits: CommitRecord[];
}

export interface PullRequestRecord {
  repoUrl: string;
  number: number;
  title: string;
  author: string | null;
  url: string | null;
  state: 'open' | 'merged' | 'closed';
  openedAt: number | null;
  mergedAt: number | null;
  closedAt: number | null;
  firstCommitAt: number | null;
  mergeSha: string | null;
  headSha: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  labels: string[];
  commitCount: number | null;
  /** Commits of the pull request, when the payload lists them. */
  commits?: CommitRecord[];
}

export interface DeploymentEvent {
  /** Provider-scoped id that later status updates of the same deployment carry. */
  externalId: string | null;
  repoUrl: string | null;
  /** Explicit service (generic API, Datadog intake). */
  service: string | null;
  /** Names that may map to a service (Argo CD app, GitHub environment, CircleCI project…). */
  serviceHints: string[];
  /** Provider environment name. */
  env: string | null;
  /** Used when `env` maps to nothing (e.g. GitLab's environment tier). */
  envFallback: string | null;
  version: string | null;
  sha: string | null;
  ref: string | null;
  status: DeploymentStatus;
  startedAt: number | null;
  finishedAt: number | null;
  /** When this status was reported. */
  eventAt: number;
  url: string | null;
  author: string | null;
  description: string | null;
  labels: string[];
  rollback?: boolean;
  /** Commits shipped, when the sender lists them (otherwise derived from pushes and PRs). */
  commits?: Array<{ sha: string; message?: string | null; author?: string | null; timestamp?: number | null; prNumber?: number | null }>;
  meta?: Record<string, unknown>;
}

export interface ReleaseRecord {
  repoUrl: string;
  tag: string;
  name: string | null;
  sha: string | null;
  url: string | null;
  author: string | null;
  publishedAt: number;
  prerelease: boolean;
}

export interface TestRecord {
  suite: string;
  name: string;
  file: string | null;
  status: CiTestStatus;
  durationMs: number | null;
  errorType: 'failure' | 'error' | null;
  error: string | null;
}

export interface JobRecord {
  externalId: string;
  name: string;
  stage: string | null;
  status: CiStatus;
  queuedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  runner: string | null;
  url: string | null;
  steps: CiStep[];
  failureReason: string | null;
  allowFailure: boolean;
  tests?: TestRecord[];
}

export interface PipelineRecord {
  repoUrl: string;
  pipeline: string;
  runId: string;
  attempt: number;
  number: number | null;
  branch: string | null;
  tag: string | null;
  sha: string | null;
  trigger: string | null;
  status: CiStatus;
  queuedAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  url: string | null;
  author: string | null;
  commitMessage: string | null;
  prNumber: number | null;
  defaultBranch: boolean | null;
  jobs: JobRecord[];
  /**
   * True when the record only carries part of the run (a job event that names its run): fields it
   * sets fill gaps but never override a full pipeline event.
   */
  partial?: boolean;
  /** Trace the run was read from (OpenTelemetry CI/CD spans): linked instead of writing a derived trace. */
  traceId?: string | null;
}

export interface FlagRecord {
  externalId: string;
  ts: number;
  kind: 'feature_flag' | 'config';
  project: string | null;
  key: string;
  name: string | null;
  env: string | null;
  serviceHints: string[];
  action: string;
  summary: string;
  author: string | null;
  url: string | null;
  enabled: boolean | null;
  tags: string[];
}

export interface Normalized {
  /** Provider event name (for the delivery log). */
  event: string;
  /** Set when the event is valid but deliberately not processed (reason shown in the delivery log). */
  ignored?: string;
  /** Provider handshake (GitHub ping, GitLab test hook…). */
  ping?: boolean;
  pushes: PushRecord[];
  pullRequests: PullRequestRecord[];
  deployments: DeploymentEvent[];
  releases: ReleaseRecord[];
  pipelines: PipelineRecord[];
  flags: FlagRecord[];
}

export const emptyNormalized = (event: string): Normalized => ({ event, pushes: [], pullRequests: [], deployments: [], releases: [], pipelines: [], flags: [] });

export const ignoredEvent = (event: string, reason: string): Normalized => ({ ...emptyNormalized(event), ignored: reason });
