// Google Cloud integration: settings of a polled project, Datadog-compatible metric names, cost
// estimates and the Cloud page's overview. Also the poll/push statistics shapes shared with Azure.
// Shared by the server and the web app (no Node-only imports).

export interface CloudCounter {
  key: string;
  label: string;
  count: number;
}

/** In-memory statistics of an account's polls since the server started. */
export interface CloudPollStats {
  accountId: string;
  polls: number;
  /** API requests of the last poll (including retries) and since start. */
  lastCalls: number;
  calls: number;
  /** 429 answers since start. */
  throttled: number;
  /** Billable units of the last poll: metric API calls (Azure Monitor) or time series returned (Cloud Monitoring). */
  lastBillable: number;
  records: number;
  lastRecords: number;
  hosts: number;
  /** Metric prefixes (GCP) or resource types (Azure) that returned data in the last poll. */
  reporting: CloudCounter[];
  /** ARM read requests left in the subscription's bucket (Azure, from x-ms-ratelimit headers). */
  remainingReads: number | null;
  lastPollAt: string | null;
  lastError: string | null;
}

export interface CloudPushEndpointStats {
  path: string;
  requests: number;
  records: number;
  rejected: number;
  lastAt: string | null;
  lastError: string | null;
}

export interface CloudRecentChange {
  timestamp: number;
  kind: string;
  title: string;
  author: string | null;
  url: string | null;
}

export interface CloudRecentAlert {
  at: string;
  /** `test`: a test notification (e.g. Cloud Monitoring's "Test connection"), acknowledged without an alert. */
  action: 'trigger' | 'ack' | 'resolve' | 'test';
  summary: string;
  severity: string;
  dedupKey: string | null;
  service: string;
}

/** In-memory statistics of pushed data (logs, events, alerts) since the server started. */
export interface CloudPushStats {
  endpoints: CloudPushEndpointStats[];
  /** Log records per resource type (GCP) or category (Azure). */
  logs: CloudCounter[];
  /** Log records stored (spans and rejected records not included). */
  logRecords: number;
  spans: number;
  metrics: number;
  changes: number;
  recentChanges: CloudRecentChange[];
  alerts: number;
  recentAlerts: CloudRecentAlert[];
  /** Pub/Sub push OIDC tokens checked (GCP). */
  tokens: { verified: number; failed: number };
}

// ---------------------------------------------------------------- poller settings

export type GcpAuthMode = 'service_account_key' | 'metadata';

export interface GcpAccountConfig {
  /** Project whose metrics and instances are read (defaults to the key's project_id). */
  projectId?: string;
  auth: GcpAuthMode;
  /** Service account to impersonate (iamcredentials generateAccessToken), optional. */
  impersonate?: string;
  /** Metric type prefixes to read, e.g. "compute.googleapis.com". */
  metricPrefixes: string[];
  intervalSeconds: number;
  collectInstances: boolean;
  /** Replaces every Google API host (tests and development). */
  endpointUrl?: string;
}

export interface GcpMetricService {
  prefix: string;
  label: string;
  /** Datadog's namespace: metric types under `prefix` become `gcp.<short>.<path>`. */
  short: string;
  default: boolean;
}

export const GCP_METRIC_SERVICES: GcpMetricService[] = [
  { prefix: 'compute.googleapis.com', label: 'Compute Engine', short: 'gce', default: true },
  { prefix: 'kubernetes.io', label: 'Google Kubernetes Engine', short: 'gke', default: true },
  { prefix: 'run.googleapis.com', label: 'Cloud Run', short: 'run', default: true },
  { prefix: 'cloudfunctions.googleapis.com', label: 'Cloud Functions', short: 'cloudfunctions', default: true },
  { prefix: 'cloudsql.googleapis.com', label: 'Cloud SQL', short: 'cloudsql', default: true },
  { prefix: 'loadbalancing.googleapis.com', label: 'Cloud Load Balancing', short: 'loadbalancing', default: true },
  { prefix: 'pubsub.googleapis.com', label: 'Pub/Sub', short: 'pubsub', default: true },
  { prefix: 'storage.googleapis.com', label: 'Cloud Storage', short: 'storage', default: false },
  { prefix: 'redis.googleapis.com', label: 'Memorystore for Redis', short: 'redis', default: false },
  { prefix: 'spanner.googleapis.com', label: 'Spanner', short: 'spanner', default: false },
  { prefix: 'bigquery.googleapis.com', label: 'BigQuery', short: 'bigquery', default: false },
  { prefix: 'aiplatform.googleapis.com', label: 'Vertex AI', short: 'aiplatform', default: false },
];

export const GCP_DEFAULT_PREFIXES = GCP_METRIC_SERVICES.filter((s) => s.default).map((s) => s.prefix);
export const GCP_INTERVAL_CHOICES = [60, 120, 300, 600];
export const GCP_PREFIX_RE = /^[a-z][a-z0-9.-]*\.[a-z]{2,}(\/[a-z0-9_]+)*$/;
export const GCP_PROJECT_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** Service-account emails: user-managed (…@<project>.iam…), Compute Engine default (…@developer…) and App Engine default (…@appspot…). */
export const GCP_SA_EMAIL_RE = /^[a-z0-9-]+@(?:[a-z0-9-]+\.iam\.|developer\.|appspot\.)gserviceaccount\.com$/;

export const GCP_DEFAULT_CONFIG: Omit<GcpAccountConfig, 'projectId'> = {
  auth: 'service_account_key',
  metricPrefixes: GCP_DEFAULT_PREFIXES,
  intervalSeconds: 120,
  collectInstances: true,
};

export const gcpServiceLabel = (prefix: string) => GCP_METRIC_SERVICES.find((s) => s.prefix === prefix)?.label ?? prefix;

/**
 * Datadog-compatible name of a Cloud Monitoring metric type: the service's short name followed
 * by the metric path with dots ("compute.googleapis.com/instance/cpu/utilization" →
 * "gcp.gce.instance.cpu.utilization"). Unknown services use the first label of their domain.
 */
export function gcpMetricName(type: string): string | null {
  const slash = type.indexOf('/');
  if (slash <= 0) return null;
  const domain = type.slice(0, slash).toLowerCase();
  const known = GCP_METRIC_SERVICES.find((s) => s.prefix === domain);
  const short = known?.short ?? domain.split('.')[0]!.replace(/[^a-z0-9_]+/g, '_');
  const path = type
    .slice(slash + 1)
    .split('/')
    .map((p) => p.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, ''))
    .filter(Boolean);
  if (!short || !path.length) return null;
  const name = `gcp.${short}.${path.join('.')}`;
  return /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/.test(name) ? name : null;
}

// ---------------------------------------------------------------- cost and quota

/** Cloud Monitoring's quota of time series queries, per project. */
export const GCP_QUOTA = { timeSeriesQueriesPerMinute: 6_000 };

/**
 * Cloud Monitoring read pricing since 2 October 2025: calls that can return time series
 * (timeSeries.list) are billed per series returned, at least one per call, after the first million
 * series a month per billing account. Descriptor and instance lists are free.
 */
export const GCP_PRICING = { freeSeriesPerMonth: 1_000_000, usdPerMillionSeries: 0.5 };

/**
 * Monitoring API calls of one poll: one metricDescriptors.list per prefix (cached for an hour, so
 * amortized), one timeSeries.list per metric type (more when paged) and the instance list.
 */
export function gcpCallsPerPoll(prefixes: number, metricTypes: number, instances: boolean, intervalSeconds: number): number {
  const descriptorShare = (prefixes * intervalSeconds) / 3600;
  return Math.ceil(descriptorShare + metricTypes + (instances ? 1 : 0));
}

export interface CloudCostEstimate {
  callsPerPoll: number;
  callsPerMonth: number;
  /** Share of the per-minute quota used on average (0-1). */
  quotaShare: number;
  /** Billable units a month: metric API calls (Azure Monitor) or time series returned (Cloud Monitoring). */
  billablePerMonth: number;
  /** Estimated monthly cost in USD beyond the free allotment (0 when within it). */
  usdPerMonth: number;
  /** Google Cloud: whether the series count was measured by a poll, rather than one series per metric type. */
  measured?: boolean;
}

/** Monthly time series and cost of reading `seriesPerPoll` billable series every `intervalSeconds`. */
export function gcpSeriesCost(seriesPerPoll: number, intervalSeconds: number): { seriesPerMonth: number; usdPerMonth: number } {
  const seriesPerMonth = Math.round((seriesPerPoll * 30 * 86_400) / Math.max(10, intervalSeconds));
  const usd = (Math.max(0, seriesPerMonth - GCP_PRICING.freeSeriesPerMonth) / 1e6) * GCP_PRICING.usdPerMillionSeries;
  return { seriesPerMonth, usdPerMonth: Math.round(usd * 100) / 100 };
}

/**
 * Cost and quota of polling a project. Without a measured `seriesPerPoll` (CloudPollStats
 * lastBillable), every metric type counts as one series: types with many resources return more.
 */
export function gcpCostEstimate(opts: { prefixes: number; metricTypes: number; instances: boolean; intervalSeconds: number; seriesPerPoll?: number | null }): CloudCostEstimate {
  const interval = Math.max(10, opts.intervalSeconds);
  const callsPerPoll = gcpCallsPerPoll(opts.prefixes, opts.metricTypes, opts.instances, interval);
  const measured = typeof opts.seriesPerPoll === 'number' && opts.seriesPerPoll > 0;
  const cost = gcpSeriesCost(measured ? opts.seriesPerPoll! : opts.metricTypes, interval);
  return {
    callsPerPoll,
    callsPerMonth: Math.round((callsPerPoll * 30 * 86_400) / interval),
    quotaShare: (callsPerPoll * 60) / interval / GCP_QUOTA.timeSeriesQueriesPerMinute,
    billablePerMonth: cost.seriesPerMonth,
    usdPerMonth: cost.usdPerMonth,
    measured,
  };
}

// ---------------------------------------------------------------- push and overview

export const GCP_PUSH_PATHS = { logs: '/gcp/logs', events: '/gcp/events' } as const;

/** Labels of the monitored resource types shown on the Google Cloud page; others show the type. */
export const GCP_RESOURCE_LABELS: Record<string, string> = {
  gce_instance: 'Compute Engine VM',
  gce_disk: 'Persistent disk',
  gce_firewall_rule: 'VPC firewall rule',
  gce_network: 'VPC network',
  gce_subnetwork: 'VPC subnet',
  k8s_container: 'GKE container',
  k8s_pod: 'GKE pod',
  k8s_node: 'GKE node',
  k8s_cluster: 'GKE cluster',
  gke_cluster: 'GKE cluster (audit)',
  gke_nodepool: 'GKE node pool',
  cloud_run_revision: 'Cloud Run service',
  cloud_run_job: 'Cloud Run job',
  cloud_function: 'Cloud Functions',
  gae_app: 'App Engine',
  cloudsql_database: 'Cloud SQL',
  http_load_balancer: 'HTTP load balancer',
  l7_lb_rule: 'Load balancer rule',
  internal_http_lb_rule: 'Internal load balancer rule',
  gcs_bucket: 'Cloud Storage bucket',
  bigquery_resource: 'BigQuery',
  pubsub_topic: 'Pub/Sub topic',
  pubsub_subscription: 'Pub/Sub subscription',
  service_account: 'Service account',
  project: 'Project',
  audited_resource: 'Audited resource',
  build: 'Cloud Build',
  global: 'Global',
  cloudbuild: 'Cloud Build notifications',
  clouddeploy: 'Cloud Deploy notifications',
  monitoring: 'Cloud Monitoring incidents',
  pubsub: 'Text messages',
  json: 'JSON messages (not LogEntries)',
};

export const gcpResourceLabel = (type: string) => GCP_RESOURCE_LABELS[type] ?? type;

export interface GcpPushSettings {
  /** Expected `aud` of Pub/Sub push OIDC tokens. */
  audience: string | null;
  /**
   * Accepted `email` claims: the push subscriptions' service accounts, e.g. one per project.
   * Tokens are required and verified when an audience or a service account is set.
   */
  serviceAccounts: string[];
}

export interface GcpOverview {
  push: CloudPushStats;
  accounts: CloudPollStats[];
  oidc: GcpPushSettings;
  /** The push-token settings come from the server's environment, so they can't be changed in the app. */
  oidcFromEnv: boolean;
}
