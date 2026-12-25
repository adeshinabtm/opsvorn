// Developer tools: source control, CI/CD, deploy and feature-flag integrations, deployments, DORA
// metrics and CI Visibility. Shared by the server and the web app (no Node-only imports).

// ---------------------------------------------------------------- providers

export const DEVTOOLS_PROVIDERS = [
  'github',
  'gitlab',
  'bitbucket',
  'circleci',
  'buildkite',
  'jenkins',
  'argocd',
  'flux',
  'launchdarkly',
  'unleash',
  'flagsmith',
  'growthbook',
  'configcat',
  'split',
] as const;
export type DevtoolsProvider = (typeof DEVTOOLS_PROVIDERS)[number];

/** Where a deployment, pipeline or flag change came from: a webhook provider or an API. */
export type ChangeSource = DevtoolsProvider | 'api' | 'datadog' | 'junit';

export type DevtoolsCategory = 'source' | 'ci' | 'cd' | 'flags';
export type DevtoolsRecordKind = 'commits' | 'pull_requests' | 'deployments' | 'releases' | 'pipelines' | 'flags';

/**
 * generate: Opsvorn generates the secret and the user pastes it into the provider.
 * paste: the provider generates it and the user pastes it into Opsvorn (optional: without one, the
 * secret URL token alone authenticates).
 * none: the provider cannot sign; the secret URL token authenticates.
 */
export type SecretMode = 'generate' | 'paste' | 'none';

export interface DevtoolsProviderInfo {
  id: DevtoolsProvider;
  label: string;
  category: DevtoolsCategory;
  tagline: string;
  produces: DevtoolsRecordKind[];
  secretMode: SecretMode;
  /** How deliveries are authenticated, shown in the connect flow. */
  signature: string;
  /** Label of the provider's secret field. */
  secretLabel: string;
  /** Event types to enable on the provider side. */
  events: string[];
  /** Setup steps. `{url}` and `{secret}` stand for the integration's values, `{base}` for the Opsvorn address; a step starting with curl or kubectl is a command. */
  steps: string[];
  docsUrl: string;
  /** False while the adapter is not implemented. */
  available: boolean;
  /** Provider events the Test button can send (filled in by the API). */
  sampleEvents?: string[];
}

export const DEVTOOLS_PROVIDER_INFO: Record<DevtoolsProvider, DevtoolsProviderInfo> = {
  github: {
    id: 'github',
    label: 'GitHub',
    category: 'source',
    tagline: 'Commits, pull requests, deployments, releases and GitHub Actions runs.',
    produces: ['commits', 'pull_requests', 'deployments', 'releases', 'pipelines'],
    secretMode: 'generate',
    signature: 'X-Hub-Signature-256: sha256=HMAC-SHA256(secret, raw body)',
    secretLabel: 'Secret',
    events: ['Pushes', 'Pull requests', 'Deployments', 'Deployment statuses', 'Releases', 'Workflow runs', 'Workflow jobs'],
    steps: [
      'Open the repository (or organization) → Settings → Webhooks → Add webhook.',
      'Payload URL: {url}',
      'Content type: application/json.',
      'Secret: {secret}',
      'Which events: "Let me select individual events", then tick the events listed below.',
      'Keep "Active" checked and click "Add webhook". GitHub sends a ping that shows up below.',
    ],
    docsUrl: 'https://docs.github.com/en/webhooks/webhook-events-and-payloads',
    available: true,
  },
  gitlab: {
    id: 'gitlab',
    label: 'GitLab',
    category: 'source',
    tagline: 'Pushes, merge requests, pipelines, jobs, deployments and releases (gitlab.com and self-managed).',
    produces: ['commits', 'pull_requests', 'deployments', 'releases', 'pipelines', 'flags'],
    secretMode: 'generate',
    signature: 'X-Gitlab-Token: the secret token (or a webhook-signature header with a whsec_ signing token)',
    secretLabel: 'Secret token',
    events: ['Push events', 'Tag push events', 'Merge request events', 'Pipeline events', 'Job events', 'Deployment events', 'Releases events', 'Feature flag events'],
    steps: [
      'Open the project (or group) → Settings → Webhooks → Add new webhook.',
      'URL: {url}',
      'Secret token: {secret}',
      'Trigger: tick the events listed below.',
      'Click "Add webhook", then "Test" → "Push events" to see a delivery below.',
    ],
    docsUrl: 'https://docs.gitlab.com/user/project/integrations/webhook_events/',
    available: true,
  },
  bitbucket: {
    id: 'bitbucket',
    label: 'Bitbucket Cloud',
    category: 'source',
    tagline: 'Pushes, pull requests, and build statuses from Bitbucket Pipelines and other CI tools.',
    produces: ['commits', 'pull_requests', 'pipelines'],
    secretMode: 'generate',
    signature: 'X-Hub-Signature: sha256=HMAC-SHA256(secret, raw body)',
    secretLabel: 'Secret',
    events: [
      'Repository: Push',
      'Repository: Build status created',
      'Repository: Build status updated',
      'Pull request: Created',
      'Pull request: Updated',
      'Pull request: Merged',
      'Pull request: Declined',
    ],
    steps: [
      'Repository settings → Webhooks → Add webhook (or Workspace settings → Webhooks for every repository).',
      'Title: Opsvorn. URL: {url}',
      'Secret: {secret}',
      'Status: Active. Triggers: "Choose from a full list of triggers", tick the events below and save.',
      'Bitbucket does not report deployments: send them from your pipeline to the deployments API.',
    ],
    docsUrl: 'https://support.atlassian.com/bitbucket-cloud/docs/event-payloads/',
    available: true,
  },
  circleci: {
    id: 'circleci',
    label: 'CircleCI',
    category: 'ci',
    tagline: 'Workflow and job completions, and deployments from deploy jobs.',
    produces: ['pipelines', 'deployments'],
    secretMode: 'generate',
    signature: 'circleci-signature: v1=HMAC-SHA256(secret, raw body)',
    secretLabel: 'Secret token',
    events: ['Workflow Completed', 'Job Completed'],
    steps: [
      'Project Settings → Webhooks → Add Webhook.',
      'Receiver URL: {url}',
      'Secret token: {secret}',
      'Events: tick "Workflow Completed" and "Job Completed".',
      'Jobs whose name contains "deploy" also count as deployments of the project (map the repository to a service).',
    ],
    docsUrl: 'https://circleci.com/docs/guides/integration/outbound-webhooks/',
    available: true,
  },
  buildkite: {
    id: 'buildkite',
    label: 'Buildkite',
    category: 'ci',
    tagline: 'Builds and jobs from Buildkite pipelines.',
    produces: ['pipelines', 'deployments'],
    secretMode: 'paste',
    signature: 'X-Buildkite-Signature: timestamp=…,signature=HMAC-SHA256(secret, "timestamp.body") or X-Buildkite-Token',
    secretLabel: 'Token (Buildkite generates it)',
    events: ['build.running', 'build.finished', 'job.started', 'job.finished'],
    steps: [
      'Organization settings → Notification Services → Add → Webhook.',
      'Webhook URL: {url}',
      'Token: choose "Send the token as X-Buildkite-Signature" (HMAC), then copy the token Buildkite shows into the secret field here.',
      'Events: tick the events listed below and pick the pipelines to report.',
      'Jobs whose label or key contains "deploy" also count as deployments (set DEPLOY_ENV, SERVICE and VERSION in the step env to be explicit).',
    ],
    docsUrl: 'https://buildkite.com/docs/apis/webhooks/pipelines',
    available: true,
  },
  jenkins: {
    id: 'jenkins',
    label: 'Jenkins',
    category: 'ci',
    tagline: 'Builds through the Notification plugin, or a curl step in your Jenkinsfile.',
    produces: ['pipelines', 'deployments'],
    secretMode: 'none',
    signature: 'Secret token in the URL (the Notification plugin cannot sign)',
    secretLabel: '',
    events: ['Job started', 'Job completed', 'Job finalized'],
    steps: [
      'Install the Notification plugin, then open the job → Configure → Job Notifications → Add Endpoint.',
      'Format: JSON, Protocol: HTTP, Event: All Events, URL: {url}',
      'Jobs whose name contains "deploy" also count as deployments (build parameters ENVIRONMENT, SERVICE and VERSION make them explicit).',
      'Or post from the Jenkinsfile with the snippet in the Jenkins guide (Data sources → Get started).',
    ],
    docsUrl: 'https://plugins.jenkins.io/notification/',
    available: true,
  },
  argocd: {
    id: 'argocd',
    label: 'Argo CD',
    category: 'cd',
    tagline: 'Application syncs and health from argocd-notifications.',
    produces: ['deployments'],
    secretMode: 'generate',
    signature: 'Authorization: Bearer <secret> (header set in the webhook service)',
    secretLabel: 'Bearer token',
    events: ['opsvorn-sync-running', 'opsvorn-sync-succeeded', 'opsvorn-sync-failed', 'opsvorn-health-degraded', 'opsvorn-deployed'],
    steps: [
      'curl -fsSL {base}/install/argocd-notifications.yaml -o opsvorn-notifications.yaml',
      'Add two keys to argocd-notifications-secret (the Argo CD guide has the kubectl command): opsvorn-url = {url}, opsvorn-token = {secret}',
      'kubectl -n argocd patch configmap argocd-notifications-cm --patch-file opsvorn-notifications.yaml',
      'Subscribe applications to the five opsvorn-* triggers (annotations in the Argo CD guide), or uncomment the global subscription in the file.',
    ],
    docsUrl: 'https://argo-cd.readthedocs.io/en/stable/operator-manual/notifications/services/webhook/',
    available: true,
  },
  flux: {
    id: 'flux',
    label: 'Flux',
    category: 'cd',
    tagline: 'Kustomization and HelmRelease reconciliations from the notification-controller.',
    produces: ['deployments'],
    secretMode: 'generate',
    signature: 'X-Signature: sha256=HMAC-SHA256(token, raw body) (Provider type generic-hmac)',
    secretLabel: 'HMAC token',
    events: ['Kustomization', 'HelmRelease'],
    steps: [
      'curl -fsSL {base}/install/flux-notifications.yaml -o opsvorn-provider.yaml',
      'Set address: {url} and token: {secret} in the Secret, set env and repository in the Alert eventMetadata, then kubectl apply -f opsvorn-provider.yaml.',
      'The Alert forwards info and error events of every Kustomization and HelmRelease in the flux-system namespace.',
    ],
    docsUrl: 'https://fluxcd.io/flux/components/notification/providers/#generic-webhook-with-hmac',
    available: true,
  },
  launchdarkly: {
    id: 'launchdarkly',
    label: 'LaunchDarkly',
    category: 'flags',
    tagline: 'Flag changes from the audit log: toggles, targeting and rollout changes.',
    produces: ['flags'],
    secretMode: 'paste',
    signature: 'X-LD-Signature: hex HMAC-SHA256(secret, raw body)',
    secretLabel: 'Signing secret (LaunchDarkly generates it)',
    events: ['Flag changes (policy: resources proj/*:env/*:flag/*)'],
    steps: [
      'Integrations → Webhooks → Add integration.',
      'URL: {url}',
      'Tick "Sign this webhook" and paste the secret LaunchDarkly shows into the secret field here.',
      'Policy: add a statement allowing all actions on proj/*:env/*:flag/* (flag changes only).',
      'Tag flags with service:<name> to attribute their changes to a service.',
    ],
    docsUrl: 'https://launchdarkly.com/docs/home/connect/webhooks',
    available: true,
  },
  unleash: {
    id: 'unleash',
    label: 'Unleash',
    category: 'flags',
    tagline: 'Feature toggles enabled, disabled and strategy changes from the webhook addon.',
    produces: ['flags'],
    secretMode: 'generate',
    signature: 'Authorization header with the secret',
    secretLabel: 'Authorization header value',
    events: ['feature-environment-enabled', 'feature-environment-disabled', 'feature-strategy-add', 'feature-strategy-update', 'feature-strategy-remove', 'feature-created', 'feature-archived'],
    steps: [
      'Integrations → Webhook → Configure.',
      'Webhook URL: {url}',
      'Content-Type: application/json, Authorization: {secret}',
      'Events: tick the events listed below; optionally limit projects and environments.',
      'Tag toggles with type "service" (or simple tags "service:<name>") to attribute them to a service.',
    ],
    docsUrl: 'https://docs.getunleash.io/reference/integrations/webhook',
    available: true,
  },
  flagsmith: {
    id: 'flagsmith',
    label: 'Flagsmith',
    category: 'flags',
    tagline: 'Flag state changes per environment, with previous and new state.',
    produces: ['flags'],
    secretMode: 'generate',
    signature: 'X-Flagsmith-Signature: hex HMAC-SHA256(secret, raw body)',
    secretLabel: 'Secret',
    events: ['FLAG_UPDATED', 'FLAG_DELETED'],
    steps: [
      'Environment settings → Webhooks → Create webhook (repeat per environment).',
      'Webhook URL: {url}',
      'Secret: {secret}',
      'Enable it and save. Map projects to services with the integration\'s service rules.',
    ],
    docsUrl: 'https://docs.flagsmith.com/system-administration/webhooks',
    available: true,
  },
  growthbook: {
    id: 'growthbook',
    label: 'GrowthBook',
    category: 'flags',
    tagline: 'Feature changes per environment from GrowthBook event webhooks.',
    produces: ['flags'],
    secretMode: 'paste',
    signature: 'X-GrowthBook-Signature: hex HMAC-SHA256(signing secret, raw body)',
    secretLabel: 'Signing secret (ewhk_…, GrowthBook generates it)',
    events: ['feature.created', 'feature.updated', 'feature.deleted'],
    steps: [
      'Settings → Webhooks → Add Webhook (event webhook).',
      'Endpoint URL: {url}, Method: POST, Payload format: JSON.',
      'Events: tick feature.created, feature.updated and feature.deleted (optionally filter projects, tags and environments).',
      'Paste the signing secret GrowthBook shows (ewhk_…) into the secret field here.',
      'Tag features service:<name> to put their changes on that service.',
    ],
    docsUrl: 'https://docs.growthbook.io/integrations/webhooks',
    available: true,
  },
  configcat: {
    id: 'configcat',
    label: 'ConfigCat',
    category: 'flags',
    tagline: 'Config changes per environment from ConfigCat webhooks.',
    produces: ['flags'],
    secretMode: 'paste',
    signature: 'X-ConfigCat-Webhook-Signature-V1: base64 HMAC-SHA256(key, id + timestamp + body)',
    secretLabel: 'Signing key (ConfigCat generates it)',
    events: ['Config changed'],
    steps: [
      'Webhooks → Add webhook for the config and environment.',
      'URL: {url}, HTTP method: POST, HTTP request body: the JSON template from the ConfigCat guide (Data sources → Get started).',
      'Paste a webhook signing key (Webhooks → Webhook signing keys) into the secret field here.',
    ],
    docsUrl: 'https://configcat.com/docs/advanced/notifications-webhooks/',
    available: true,
  },
  split: {
    id: 'split',
    label: 'Split',
    category: 'flags',
    tagline: 'Feature flag changes, kills and restores from Split (Harness FME) audit logs.',
    produces: ['flags'],
    secretMode: 'none',
    signature: 'Secret token in the URL (Split cannot sign its webhooks)',
    secretLabel: '',
    events: ['Feature flag changes (Outgoing webhook, Audit log)'],
    steps: [
      'Admin settings → Integrations → Marketplace → Outgoing webhook (Audit log) → Add, and pick the project.',
      'Tick the environments whose changes you want (Production at least).',
      'URL: {url}, then Save. Each feature flag change in those environments is sent; there is no test button on the Split side.',
    ],
    docsUrl: 'https://developer.harness.io/docs/feature-management-experimentation/management-and-administration/api-best-practices/webhooks/audit-logs',
    available: true,
  },
};

export const providerInfo = (p: string): DevtoolsProviderInfo | undefined =>
  (DEVTOOLS_PROVIDERS as readonly string[]).includes(p) ? DEVTOOLS_PROVIDER_INFO[p as DevtoolsProvider] : undefined;

export const isDevtoolsProvider = (p: unknown): p is DevtoolsProvider => typeof p === 'string' && (DEVTOOLS_PROVIDERS as readonly string[]).includes(p);

const SOURCE_LABELS: Record<string, string> = { api: 'Deployments API', datadog: 'Datadog API', junit: 'JUnit upload', otel: 'OpenTelemetry' };
export const sourceLabel = (source: string): string => providerInfo(source)?.label ?? SOURCE_LABELS[source] ?? source;

// ---------------------------------------------------------------- integration config

/** Maps repositories (path globs such as `acme/checkout*`) and provider names (Argo CD app, flag project) to services. */
export interface DevtoolsServiceRule {
  match: string;
  service: string;
}

/** Maps provider environment names (a case-insensitive regular expression such as `production|prod`) to an Opsvorn env. */
export interface DevtoolsEnvRule {
  match: string;
  env: string;
}

export interface DevtoolsIntegrationConfig {
  services: DevtoolsServiceRule[];
  envRules: DevtoolsEnvRule[];
  /** Branch globs for pushes and pipelines (empty: every branch). */
  branches: string[];
  /** Which record kinds to keep. */
  record: Record<DevtoolsRecordKind, boolean>;
  defaultService: string | null;
  defaultEnv: string | null;
}

export const DEFAULT_ENV_RULES: DevtoolsEnvRule[] = [
  { match: 'prod|production|prd|live|.*[-_.]prod(uction)?', env: 'prod' },
  { match: 'stag|staging|stage|stg|preprod|pre-prod|uat|.*[-_.](staging|stage|stg)', env: 'staging' },
  { match: 'dev|develop|development|.*[-_.]dev', env: 'dev' },
  { match: 'test|testing|qa|.*[-_.](test|qa)', env: 'test' },
];

export const DEFAULT_RECORD: Record<DevtoolsRecordKind, boolean> = {
  commits: true,
  pull_requests: true,
  deployments: true,
  releases: true,
  pipelines: true,
  flags: true,
};

export const defaultIntegrationConfig = (): DevtoolsIntegrationConfig => ({
  services: [],
  envRules: DEFAULT_ENV_RULES.map((r) => ({ ...r })),
  branches: [],
  record: { ...DEFAULT_RECORD },
  defaultService: null,
  defaultEnv: null,
});

// ---------------------------------------------------------------- integrations and deliveries

export type SecretSource = 'opsvorn' | 'provider' | 'none';

export interface DevtoolsIntegration {
  id: string;
  provider: DevtoolsProvider;
  name: string;
  /** The webhook URL with its token masked (the full URL is only shown on create and rotate). */
  webhookUrlMasked: string;
  hasSecret: boolean;
  secretSource: SecretSource;
  config: DevtoolsIntegrationConfig;
  enabled: boolean;
  lastReceivedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  counts: { accepted: number; ignored: number; rejected: number; duplicate: number };
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Returned once by create and rotate: the only time the webhook URL and a generated secret are shown. */
export interface DevtoolsIntegrationCreated {
  integration: DevtoolsIntegration;
  webhookUrl: string;
  /** The generated secret (null when the user supplied one or the provider cannot sign). */
  secret: string | null;
}

export type DeliveryOutcome = 'accepted' | 'ignored' | 'rejected' | 'duplicate' | 'error';

export interface DevtoolsProduced {
  commits?: number;
  pullRequests?: number;
  deployments?: number;
  releases?: number;
  pipelines?: number;
  jobs?: number;
  tests?: number;
  flags?: number;
  events?: number;
}

export interface DevtoolsDelivery {
  id: number;
  receivedAt: string;
  event: string;
  deliveryId: string | null;
  outcome: DeliveryOutcome;
  reason: string | null;
  status: number;
  durationMs: number;
  bytes: number;
  produced: DevtoolsProduced;
}

export interface DevtoolsTestResult {
  ok: boolean;
  /** HTTP status the provider would have received. */
  status: number;
  outcome: DeliveryOutcome;
  event: string;
  reason: string | null;
  signatureChecked: boolean;
  produced: DevtoolsProduced;
  /** Human-readable records the sample produced (nothing is stored). */
  records: string[];
}

export function countProduced(p: DevtoolsProduced): number {
  return Object.values(p).reduce<number>((n, v) => n + (typeof v === 'number' ? v : 0), 0);
}

export function describeProduced(p: DevtoolsProduced): string {
  const parts: string[] = [];
  const add = (n: number | undefined, one: string, many: string) => {
    if (n) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add(p.deployments, 'deployment', 'deployments');
  add(p.pipelines, 'pipeline run', 'pipeline runs');
  add(p.jobs, 'job', 'jobs');
  add(p.tests, 'test result', 'test results');
  add(p.commits, 'commit', 'commits');
  add(p.pullRequests, 'pull request', 'pull requests');
  add(p.releases, 'release', 'releases');
  add(p.flags, 'flag change', 'flag changes');
  return parts.join(', ') || 'nothing';
}

// ---------------------------------------------------------------- deployments

export const DEPLOYMENT_STATUSES = ['pending', 'running', 'success', 'failed', 'canceled'] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

export const FAILURE_REASONS = ['status', 'rollback', 'hotfix', 'alert', 'incident', 'manual'] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

export const FAILURE_REASON_LABELS: Record<FailureReason, string> = {
  status: 'Deploy failed',
  rollback: 'Rolled back',
  hotfix: 'Hotfix followed',
  alert: 'Paged after deploy',
  incident: 'Incident reported',
  manual: 'Marked failed',
};

/** Lead time stages in ms (medians when aggregated). */
export interface LeadTimeBreakdown {
  codingMs: number;
  reviewMs: number;
  waitingMs: number;
  deployingMs: number;
  totalMs: number;
  /** Pull requests and direct commits counted. */
  changes: number;
}

export interface DeploymentRef {
  id: string;
  version: string | null;
  sha: string | null;
  status: DeploymentStatus;
  startedAt: string;
}

export interface Deployment {
  id: string;
  service: string | null;
  env: string;
  version: string | null;
  repo: string | null;
  repoUrl: string | null;
  sha: string | null;
  ref: string | null;
  provider: string;
  providers: string[];
  url: string | null;
  author: string | null;
  description: string | null;
  labels: string[];
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  status: DeploymentStatus;
  previous: DeploymentRef | null;
  commitCount: number;
  prCount: number;
  leadTimeMs: number | null;
  leadTime: LeadTimeBreakdown | null;
  failed: boolean;
  failureReason: FailureReason | null;
  failureDetail: string | null;
  alert: { id: number; summary: string; status: string } | null;
  recoveredAt: string | null;
  recoveryMs: number | null;
  rollback: boolean;
  rollbackOfId: string | null;
}

export interface DeploymentChange {
  key: string;
  kind: 'pr' | 'commit';
  title: string;
  author: string | null;
  url: string | null;
  sha: string | null;
  prNumber: number | null;
  firstCommitAt: string | null;
  openedAt: string | null;
  mergedAt: string | null;
  codingMs: number;
  reviewMs: number;
  waitingMs: number;
  deployingMs: number;
  leadTimeMs: number;
}

export interface DeploymentDetail extends Deployment {
  changes: DeploymentChange[];
  externalIds: string[];
}

export interface DeploymentList {
  deployments: Deployment[];
  total: number;
}

export interface FlagChange {
  id: string;
  ts: string;
  provider: string;
  kind: 'feature_flag' | 'config';
  project: string | null;
  key: string;
  name: string | null;
  env: string | null;
  service: string | null;
  action: string;
  summary: string;
  author: string | null;
  url: string | null;
  enabled: boolean | null;
  tags: string[];
}

export interface ReleaseItem {
  id: string;
  provider: string;
  repo: string;
  tag: string;
  name: string | null;
  service: string | null;
  sha: string | null;
  url: string | null;
  author: string | null;
  publishedAt: string;
  prerelease: boolean;
}

export type TimelineItem =
  | { type: 'deployment'; ts: string; deployment: Deployment }
  | { type: 'flag'; ts: string; flag: FlagChange }
  | { type: 'release'; ts: string; release: ReleaseItem };

export interface DevtoolsFacets {
  services: string[];
  envs: string[];
  repos: string[];
  providers: string[];
  /** Repositories with deployments that no rule maps to a service. */
  unmappedRepos: Array<{ repo: string; deployments: number; lastAt: string }>;
}

export interface SourceLocation {
  repositoryUrl: string;
  sha: string | null;
  /** deployment | spans */
  from: string;
}

// ---------------------------------------------------------------- DORA

export const DORA_BANDS = ['elite', 'high', 'medium', 'low'] as const;
export type DoraBand = (typeof DORA_BANDS)[number];

/** Upper bounds (lower for frequency) of each band; values past `medium` are low. */
export interface DoraThresholds {
  /** Successful production deploys per service per day: elite at or above `elite`. */
  frequencyPerDay: { elite: number; high: number; medium: number };
  leadTimeHours: { elite: number; high: number; medium: number };
  changeFailurePct: { elite: number; high: number; medium: number };
  recoveryHours: { elite: number; high: number; medium: number };
}

export interface DoraServiceLink {
  /** Telemetry service (deployments, APM). */
  service: string;
  /** Opsvorn on-call service id whose alerts count against the deployment. */
  oncallServiceId: string;
}

export interface DoraSettings {
  /** Environments DORA counts (others are listed but not scored). */
  prodEnvs: string[];
  /** A deploy of an older version within this window marks the replaced deploys as failed. */
  rollbackWindowHours: number;
  /** An alert on the mapped on-call service within this window after a deploy marks it failed. */
  alertWindowMinutes: number;
  /** Labels (pull request or deployment) that mark a fix for an earlier failed deploy. */
  hotfixLabels: string[];
  /** Explicit telemetry service → on-call service pairs (default: same name). */
  serviceMap: DoraServiceLink[];
  thresholds: DoraThresholds;
}

export const DEFAULT_DORA_THRESHOLDS: DoraThresholds = {
  frequencyPerDay: { elite: 1, high: 1 / 7, medium: 1 / 30 },
  leadTimeHours: { elite: 24, high: 24 * 7, medium: 24 * 30 },
  changeFailurePct: { elite: 5, high: 10, medium: 15 },
  recoveryHours: { elite: 1, high: 24, medium: 24 * 7 },
};

export const DEFAULT_DORA_SETTINGS: DoraSettings = {
  prodEnvs: ['prod'],
  rollbackWindowHours: 24,
  alertWindowMinutes: 60,
  hotfixLabels: ['hotfix'],
  serviceMap: [],
  thresholds: DEFAULT_DORA_THRESHOLDS,
};

export type DoraMetricKey = 'deploymentFrequency' | 'leadTime' | 'changeFailureRate' | 'recoveryTime';

export interface DoraMetric {
  /** Per day for frequency, ms for times, percent for the failure rate; null without data. */
  value: number | null;
  /** The same metric over the previous period of equal length. */
  previous: number | null;
  band: DoraBand | null;
  series: Array<[number, number | null]>;
}

export interface DoraSummary {
  from: number;
  to: number;
  bucketMs: number;
  envs: string[];
  deploymentFrequency: DoraMetric & { total: number; services: number };
  leadTime: DoraMetric & { p90: number | null; breakdown: LeadTimeBreakdown | null };
  changeFailureRate: DoraMetric & { failed: number; total: number; reasons: Partial<Record<FailureReason, number>> };
  recoveryTime: DoraMetric & { recovered: number; open: number };
  /** Overall band: the median of the four bands. */
  band: DoraBand | null;
}

/** Band of a metric value (frequency: higher is better; the others: lower is better). */
export function doraBand(metric: DoraMetricKey, value: number | null, t: DoraThresholds = DEFAULT_DORA_THRESHOLDS): DoraBand | null {
  if (value === null || !Number.isFinite(value)) return null;
  if (metric === 'deploymentFrequency') {
    if (value >= t.frequencyPerDay.elite) return 'elite';
    if (value >= t.frequencyPerDay.high) return 'high';
    if (value >= t.frequencyPerDay.medium) return 'medium';
    return 'low';
  }
  const [bounds, scale] =
    metric === 'leadTime' ? [t.leadTimeHours, 3_600_000] : metric === 'recoveryTime' ? [t.recoveryHours, 3_600_000] : [t.changeFailurePct, 1];
  if (value <= bounds.elite * scale) return 'elite';
  if (value <= bounds.high * scale) return 'high';
  if (value <= bounds.medium * scale) return 'medium';
  return 'low';
}

/** Median band of several metrics (ties round towards the better band). */
export function overallBand(bands: Array<DoraBand | null>): DoraBand | null {
  const ranks = bands.filter((b): b is DoraBand => b !== null).map((b) => DORA_BANDS.indexOf(b)).sort((a, b) => a - b);
  if (!ranks.length) return null;
  return DORA_BANDS[ranks[Math.floor((ranks.length - 1) / 2)]!]!;
}

// ---------------------------------------------------------------- CI Visibility

export const CI_STATUSES = ['success', 'failed', 'canceled', 'skipped', 'running', 'blocked'] as const;
export type CiStatus = (typeof CI_STATUSES)[number];
export const CI_TEST_STATUSES = ['passed', 'failed', 'skipped'] as const;
export type CiTestStatus = (typeof CI_TEST_STATUSES)[number];

export const isTerminalCiStatus = (s: CiStatus) => s === 'success' || s === 'failed' || s === 'canceled' || s === 'skipped';

export interface CiStep {
  name: string;
  number: number | null;
  status: CiStatus;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface CiRun {
  id: string;
  provider: string;
  repo: string;
  repoUrl: string | null;
  pipeline: string;
  runId: string;
  attempt: number;
  number: number | null;
  branch: string | null;
  tag: string | null;
  sha: string | null;
  trigger: string | null;
  status: CiStatus;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  queueMs: number | null;
  url: string | null;
  author: string | null;
  commitMessage: string | null;
  prNumber: number | null;
  defaultBranch: boolean;
  traceId: string | null;
  jobCount: number;
  failedJobs: number;
}

export interface CiJob {
  id: string;
  externalId: string;
  name: string;
  stage: string | null;
  status: CiStatus;
  queuedAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  queueMs: number | null;
  runner: string | null;
  url: string | null;
  steps: CiStep[];
  failureReason: string | null;
  allowFailure: boolean;
  spanId: string | null;
}

export interface CiTestRun {
  id: number;
  testId: string;
  suite: string;
  name: string;
  file: string | null;
  ts: string;
  status: CiTestStatus;
  durationMs: number | null;
  errorType: 'failure' | 'error' | null;
  error: string | null;
  sha: string | null;
  branch: string | null;
  flaky: boolean;
  runId: string | null;
  pipeline: string | null;
  jobName: string | null;
}

export interface CiRunDetail {
  run: CiRun;
  jobs: CiJob[];
  attempts: Array<{ id: string; attempt: number; status: CiStatus; durationMs: number | null; queuedAt: string }>;
  tests: { total: number; passed: number; failed: number; skipped: number; flaky: number; failures: CiTestRun[] };
  commitUrl: string | null;
  /** True once the run was written as a trace (APM link). */
  traced: boolean;
}

export interface CiPipelineSummary {
  key: string;
  provider: string;
  repo: string;
  repoUrl: string | null;
  pipeline: string;
  service: string | null;
  /** Branch of the most recent default-branch run (null when none ran on the default branch). */
  defaultBranch: string | null;
  runs: number;
  successRate: number | null;
  failures: number;
  p50DurationMs: number | null;
  p95DurationMs: number | null;
  lastRun: CiRun;
  /** Durations of recent finished runs, oldest first ([queuedAt ms, duration ms]). */
  durations: Array<[number, number]>;
  /** Statuses of the most recent runs, oldest first. */
  recent: CiStatus[];
}

export interface CiPipelineList {
  pipelines: CiPipelineSummary[];
  facets: { providers: string[]; repos: string[]; branches: string[] };
}

export interface CiRunList {
  runs: CiRun[];
  total: number;
}

export interface CiSlowJob {
  repo: string;
  pipeline: string;
  name: string;
  runs: number;
  failures: number;
  p50Ms: number | null;
  p95Ms: number | null;
  avgQueueMs: number | null;
  lastRunId: string;
}

export interface CiTestSummary {
  id: string;
  repo: string;
  suite: string;
  name: string;
  file: string | null;
  service: string | null;
  lastStatus: CiTestStatus;
  runs: number;
  failures: number;
  flakes: number;
  failureRate: number;
  flakeRate: number;
  avgDurationMs: number | null;
  flakySince: string | null;
  lastFlakeAt: string | null;
  /** Flaky for the first time within the last 7 days. */
  newFlaky: boolean;
  quarantined: boolean;
  lastSeenAt: string;
}

export interface CiTestDetail {
  test: CiTestSummary;
  history: CiTestRun[];
}

export interface CiSettings {
  /** Pipeline runs, jobs and test results older than this are deleted. */
  retentionDays: number;
  /** Most recent runs kept per repository. */
  maxRunsPerRepo: number;
  /** Most recent test results kept per repository. */
  maxTestRunsPerRepo: number;
  /** Window of the flake and failure rates. */
  flakyWindowDays: number;
}

export const DEFAULT_CI_SETTINGS: CiSettings = {
  retentionDays: 90,
  maxRunsPerRepo: 20_000,
  maxTestRunsPerRepo: 200_000,
  flakyWindowDays: 30,
};

// ---------------------------------------------------------------- source links

const SCP_REMOTE = /^[\w.-]+@([^:/]+):(.+)$/;

/** Browsable https URL of a repository remote (https, ssh:// or scp-like `git@host:owner/repo.git`). */
export function repositoryWebUrl(remote: string | null | undefined): string | null {
  const raw = (remote ?? '').trim();
  if (!raw) return null;
  let host: string;
  let path: string;
  let scheme = 'https';
  const scp = SCP_REMOTE.exec(raw);
  if (scp && !raw.includes('://')) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return null;
    }
    // Self-hosted web URLs keep their scheme and port; ssh/git remotes map to https on the default port.
    const web = u.protocol === 'http:' || u.protocol === 'https:';
    host = web ? u.host : u.hostname;
    if (u.protocol === 'http:') scheme = 'http';
    path = u.pathname;
  }
  host = host.toLowerCase().replace(/^ssh\./, '');
  path = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  if (host === 'vs-ssh.visualstudio.com' || host.endsWith('.visualstudio.com') || host === 'dev.azure.com') {
    // ssh form: v3/org/project/repo → https://dev.azure.com/org/project/_git/repo
    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'v3' && parts.length >= 4) return `https://dev.azure.com/${parts[1]}/${parts[2]}/_git/${parts[3]}`;
    return `https://${host}/${path}`;
  }
  if (!path.includes('/')) return null;
  return `${scheme}://${host}/${path}`;
}

/**
 * Link to a file (and line) at a commit on GitHub, GitLab, Bitbucket or Azure DevOps; without a
 * path, the commit itself. Returns null when the remote cannot be parsed.
 */
export function sourceLink(repoUrl: string | null | undefined, sha: string | null | undefined, path?: string | null, line?: number | null): string | null {
  const base = repositoryWebUrl(repoUrl);
  if (!base) return null;
  const host = new URL(base).hostname;
  const file = (path ?? '').replace(/^\/+/, '');
  const rev = (sha ?? '').trim();
  const ln = line && line > 0 ? Math.floor(line) : null;
  const encPath = file.split('/').map(encodeURIComponent).join('/');
  if (host.includes('dev.azure.com') || host.endsWith('visualstudio.com')) {
    if (!file) return rev ? `${base}/commit/${rev}` : base;
    const q = new URLSearchParams({ path: `/${file}` });
    if (rev) q.set('version', `GC${rev}`);
    if (ln) {
      q.set('line', String(ln));
      q.set('lineEnd', String(ln + 1));
      q.set('lineStartColumn', '1');
      q.set('lineEndColumn', '1');
    }
    return `${base}?${q.toString()}`;
  }
  if (host.includes('bitbucket')) {
    if (!file) return rev ? `${base}/commits/${rev}` : base;
    return `${base}/src/${rev || 'HEAD'}/${encPath}${ln ? `#lines-${ln}` : ''}`;
  }
  const gitlab = host.includes('gitlab');
  if (!file) return rev ? `${base}${gitlab ? '/-' : ''}/commit/${rev}` : base;
  return `${base}${gitlab ? '/-' : ''}/blob/${rev || 'HEAD'}/${encPath}${ln ? `#L${ln}` : ''}`;
}

export const shortSha = (sha: string | null | undefined): string => (sha ? sha.slice(0, 7) : '');
