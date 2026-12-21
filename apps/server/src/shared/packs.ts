// Integration packs: the /integrations catalog. A pack bundles how to send one technology's
// telemetry to Vigil (setup guides per collector), how to recognise it (detection) and what to
// install for it (dashboards, monitors and log pipelines). Shared by the server and the web app.
import type { MetricKind } from './telemetry';
import type { Severity } from './types';

export const PACK_CATEGORIES = [
  'databases',
  'messaging',
  'web',
  'containers',
  'runtimes',
  'os',
  'aws',
  'gcp',
  'azure',
  'observability',
  'devtools',
  'collaboration',
  'llm',
  'custom',
] as const;
export type PackCategory = (typeof PACK_CATEGORIES)[number];

export const PACK_CATEGORY_LABELS: Record<PackCategory, string> = {
  databases: 'Databases & caches',
  messaging: 'Messaging & streaming',
  web: 'Web servers & proxies',
  containers: 'Containers & orchestration',
  runtimes: 'Languages & runtimes',
  os: 'Hosts & operating systems',
  aws: 'Amazon Web Services',
  gcp: 'Google Cloud',
  azure: 'Microsoft Azure',
  observability: 'Telemetry & interop',
  devtools: 'Developer tools & CI/CD',
  collaboration: 'Collaboration & paging',
  llm: 'AI & LLM',
  custom: 'Custom packs',
};

/** How a pack's data reaches Vigil; each pack documents one or more of these. */
export const PACK_SOURCE_KINDS = ['vigil-agent', 'otel-collector', 'prometheus', 'datadog-agent', 'statsd', 'cloud', 'logs', 'sdk', 'webhook'] as const;
export type PackSourceKind = (typeof PACK_SOURCE_KINDS)[number];

export const PACK_SOURCE_LABELS: Record<PackSourceKind, string> = {
  'vigil-agent': 'Opsvorn agent',
  'otel-collector': 'OpenTelemetry Collector',
  prometheus: 'Prometheus',
  'datadog-agent': 'Datadog Agent',
  statsd: 'StatsD',
  cloud: 'Cloud integration',
  logs: 'Log shipping',
  sdk: 'SDK',
  webhook: 'Webhook',
};

/**
 * Metric naming conventions. The same database reports `postgresql.connections` through the
 * Datadog Agent, `postgresql.backends` through the OpenTelemetry receiver and
 * `pg_stat_database_numbackends` through postgres_exporter; packs render their dashboards and
 * monitors for whichever one the data actually uses.
 */
export const NAMING_SCHEMES = ['datadog', 'otel', 'prometheus'] as const;
export type NamingScheme = (typeof NAMING_SCHEMES)[number];

export const NAMING_SCHEME_LABELS: Record<NamingScheme, string> = {
  datadog: 'Datadog Agent',
  otel: 'OpenTelemetry',
  prometheus: 'Prometheus',
};

export const PACK_SIGNALS = ['metrics', 'logs', 'traces', 'hosts', 'cloud'] as const;
export type PackSignal = (typeof PACK_SIGNALS)[number];

export const PACK_KINDS = ['pack', 'tile'] as const;
/** `tile`: a catalog entry that links to a built-in feature (Slack channel, CI visibility…) instead of installing content. */
export type PackKind = (typeof PACK_KINDS)[number];

/** An inline SVG (viewBox 0 0 24 24, single colour via currentColor allowed) or a coloured monogram. */
export type PackLogo = { svg: string; color?: string } | { monogram: string; color: string; fg?: string };

export const PACK_RESOURCE_KINDS = ['dashboard', 'monitor', 'pipeline'] as const;
export type PackResourceKind = (typeof PACK_RESOURCE_KINDS)[number];

/** ok: as installed; modified: edited since (upgrades and uninstalls keep it unless told otherwise); missing: deleted since. */
export type PackResourceState = 'ok' | 'modified' | 'missing';

/** healthy: data arrived recently; stale: data stopped arriving; waiting: installed but no data yet. */
export type PackHealthState = 'healthy' | 'stale' | 'waiting';

export const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PACK_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
export const PACK_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** No-data paging: an installed pack pages when its data stops arriving for `minutes`. */
export const PACK_NO_DATA_MIN_MINUTES = 10;
export const PACK_NO_DATA_MAX_MINUTES = 7 * 24 * 60;
export const PACK_NO_DATA_DEFAULT_MINUTES = 30;
/** Data older than this does not count as "receiving" for health and detection. */
export const PACK_RECENT_MS = 15 * 60_000;
/** Detection looks this far back. */
export const PACK_DETECTION_WINDOW_MS = 24 * 3600_000;

// ---------------------------------------------------------------- catalog

export interface PackCounts {
  metrics: number;
  dashboards: number;
  monitors: number;
  pipelines: number;
}

export interface PackDetectionSummary {
  detected: boolean;
  /** Naming scheme the received metrics use (null without metrics). */
  scheme: NamingScheme | null;
  signals: PackSignal[];
  lastSeenAt: string | null;
  hosts: number;
  services: number;
}

export interface PackInstallationSummary {
  id: string;
  version: string;
  scheme: NamingScheme;
  autoInstalled: boolean;
  installedAt: string;
  updatedAt: string;
  upgradeAvailable: boolean;
  resources: number;
  modified: number;
  missing: number;
  health: PackHealthState;
  lastDataAt: string | null;
  /** A no-data page is open for this pack. */
  noDataAlert: boolean;
}

export interface PackSummary {
  id: string;
  name: string;
  kind: PackKind;
  category: PackCategory;
  description: string;
  logo: PackLogo;
  version: string;
  author: string;
  /** Imported from a vigil-pack.json file rather than shipped with Vigil. */
  custom: boolean;
  /** Tiles: where the feature lives in Vigil. */
  link: string | null;
  keywords: string[];
  sources: PackSourceKind[];
  schemes: NamingScheme[];
  signals: PackSignal[];
  counts: PackCounts;
  detection: PackDetectionSummary | null;
  installation: PackInstallationSummary | null;
  autoInstall: boolean;
  /** Detected but not installed. */
  recommended: boolean;
}

export interface PackListResponse {
  packs: PackSummary[];
  /** When detection last ran (null before the first run). */
  checkedAt: string | null;
}

export interface PackLink {
  label: string;
  url: string;
}

export interface PackGuideStep {
  title: string;
  body: string | null;
  /** `{{ingestKey}}` is left for the client to fill in; other placeholders are resolved. */
  snippet: { language: string; code: string } | null;
}

export interface PackSourceGuide {
  kind: PackSourceKind;
  title: string;
  scheme: NamingScheme | null;
  steps: PackGuideStep[];
}

export interface PackMetricInfo {
  /** Name in the pack's canonical scheme. */
  name: string;
  type: MetricKind;
  unit: string | null;
  description: string;
  /** Headline metric (shown first, used for health). */
  key: boolean;
  names: Partial<Record<NamingScheme, string>>;
  /** Received in the detection window under any of its names. */
  receiving: boolean;
}

export interface PackLogSample {
  raw: string;
  status: string;
  service: string | null;
  message: string;
  attributes: Record<string, unknown>;
  tags: Record<string, string>;
  errors: string[];
}

export interface PackLogInfo {
  source: string;
  title: string;
  filter: string;
  processors: number;
  samples: PackLogSample[];
}

export interface PackWidgetPreview {
  type: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PackDashboardInfo {
  key: string;
  title: string;
  description: string;
  widgets: PackWidgetPreview[];
}

export interface PackMonitorInfo {
  key: string;
  name: string;
  type: 'metric' | 'log' | 'apm';
  description: string;
  /** Rendered for the effective scheme. */
  query: string;
  /** e.g. "avg over 5m > 90 (warn 80)". */
  condition: string;
  severity: Severity;
  recommended: boolean;
  /** Schemes in which every metric the monitor needs exists. */
  schemes: NamingScheme[];
}

export interface PackDetection extends PackDetectionSummary {
  /** Matched metrics per scheme. */
  schemeCounts: Partial<Record<NamingScheme, number>>;
  metrics: Array<{ name: string; lastSeenAt: string }>;
  hostNames: string[];
  serviceNames: string[];
  envs: string[];
  logSources: Array<{ source: string; lastSeenAt: string; count: number }>;
  spans: Array<{ name: string; lastSeenAt: string }>;
  cloudAccounts: Array<{ id: string; name: string; provider: string }>;
  checkedAt: string;
}

export interface PackNoDataSettings {
  enabled: boolean;
  minutes: number;
  /** Vigil service paged (its escalation policy); null = no page, health only. */
  serviceId: string | null;
  severity: Severity;
}

export interface PackInstallOptions {
  scheme?: NamingScheme;
  /** Scopes dashboards (default of $env) and monitors (env:<value>). */
  env?: string | null;
  service?: string | null;
  /** Extra metric tag filter for every query, e.g. "cluster:prod". */
  tagFilter?: string | null;
  /** Dashboard keys; omitted = all. */
  dashboards?: string[];
  /** Monitor keys; omitted = the recommended ones. */
  monitors?: string[];
  /** Install the log pipelines (default true). */
  pipelines?: boolean;
  /** Vigil service the monitors page through. */
  serviceId?: string | null;
  channelIds?: string[];
  /** Create monitors enabled (default true). */
  monitorsEnabled?: boolean;
  /** Reinstall: overwrite resources edited since they were installed. */
  overwrite?: boolean;
}

/** Install options after defaults, as stored on the installation. */
export interface ResolvedPackOptions {
  scheme: NamingScheme;
  env: string | null;
  service: string | null;
  tagFilter: string | null;
  dashboards: string[];
  monitors: string[];
  pipelines: boolean;
  serviceId: string | null;
  channelIds: string[];
  monitorsEnabled: boolean;
}

export interface PackResource {
  kind: PackResourceKind;
  /** Key of the definition inside the pack (pipelines: the log source). */
  key: string;
  id: string;
  name: string;
  version: string;
  state: PackResourceState;
  /** Link into the app. */
  url: string;
}

export interface PackInstallation extends PackInstallationSummary {
  packId: string;
  latestVersion: string;
  options: ResolvedPackOptions;
  items: PackResource[];
  noData: PackNoDataSettings;
  createdBy: { id: string; name: string } | null;
}

export interface PackInstallSkip {
  kind: PackResourceKind;
  key: string;
  name: string;
  reason: string;
}

export interface PackInstallResult {
  installation: PackInstallation;
  created: number;
  updated: number;
  unchanged: number;
  skipped: PackInstallSkip[];
}

export type PackChangeAction = 'add' | 'update' | 'remove' | 'recreate' | 'keep';

export interface PackChange {
  kind: PackResourceKind;
  key: string;
  name: string;
  action: PackChangeAction;
  /** Edited since install: the change is skipped unless overwrite is set. */
  modified: boolean;
  /** Changed fields (update) such as "config.thresholds.critical". */
  fields: string[];
}

export interface PackUpgradePlan {
  packId: string;
  fromVersion: string;
  toVersion: string;
  available: boolean;
  changes: PackChange[];
}

export interface PackUninstallInput {
  /** Delete even resources edited since they were installed. */
  force?: boolean;
  /** Resource ids to keep (detached from the pack instead of deleted). */
  keep?: string[];
}

export interface PackUninstallResult {
  deleted: number;
  kept: PackResource[];
}

export interface PackHealth {
  packId: string;
  installed: boolean;
  state: PackHealthState | null;
  lastDataAt: string | null;
  checkedAt: string | null;
  signals: Array<{ signal: PackSignal; lastSeenAt: string | null }>;
  noData: PackNoDataSettings | null;
  alert: { id: string; status: string; summary: string; createdAt: string } | null;
  monitors: Array<{ id: string; name: string; status: string; enabled: boolean }>;
}

export interface PackSettingsInput {
  autoInstall?: boolean;
  noData?: Partial<PackNoDataSettings>;
}

export interface PackDetail extends PackSummary {
  overview: string;
  links: PackLink[];
  guides: PackSourceGuide[];
  metrics: PackMetricInfo[];
  logs: PackLogInfo[];
  dashboards: PackDashboardInfo[];
  monitors: PackMonitorInfo[];
  /** Scheme the previews and monitor queries are rendered in. */
  previewScheme: NamingScheme;
  detection: PackDetection | null;
  installation: PackInstallation | null;
  env: { baseUrl: string; statsd: { enabled: boolean; host: string; port: number | null } };
}

export interface PackValidationIssue {
  path: string;
  message: string;
}

export interface PackValidationResult {
  ok: boolean;
  errors: PackValidationIssue[];
  warnings: PackValidationIssue[];
  pack: { id: string; name: string; version: string; counts: PackCounts } | null;
}

// ---------------------------------------------------------------- helpers

export const packResourceUrl = (kind: PackResourceKind, id: string): string =>
  kind === 'dashboard' ? `/dashboards/${id}` : kind === 'monitor' ? `/monitors/${id}` : `/logs/pipelines/${id}`;

/** "1.2.10" > "1.2.9"; non-numeric parts compare as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number(x) || 0);
  const pb = b.split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
