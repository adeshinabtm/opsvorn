// Insights (Watchdog-style anomaly detection with root cause analysis), deployments, change events
// and service ownership: API types shared by the server (api/insights.ts, api/events.ts) and the
// web UI (@shared/insights).
//
// Conventions: times are epoch milliseconds, durations milliseconds, error rates percentages (0–100).

import type { Point } from './apm';
import { formatSearchTerm } from './search';

// ---------------------------------------------------------------------------------------------
// Change events

export const CHANGE_EVENT_KINDS = ['deployment', 'config', 'feature_flag', 'infrastructure', 'alert', 'custom'] as const;
export type ChangeEventKind = (typeof CHANGE_EVENT_KINDS)[number];

export const CHANGE_EVENT_KIND_LABELS: Record<ChangeEventKind, string> = {
  deployment: 'Deployment',
  config: 'Config change',
  feature_flag: 'Feature flag',
  infrastructure: 'Infrastructure',
  alert: 'Alert',
  custom: 'Custom',
};

export const EVENT_ALERT_TYPES = ['info', 'success', 'warning', 'error'] as const;
export type EventAlertType = (typeof EVENT_ALERT_TYPES)[number];

export interface ChangeEvent {
  id: string;
  /** When the change happened. */
  ts: number;
  kind: ChangeEventKind;
  title: string;
  /** Markdown. */
  text: string;
  service: string | null;
  env: string | null;
  version: string | null;
  /** Tags as a map ("team:payments" → { team: 'payments' }; valueless tags map to ''). */
  tags: Record<string, string>;
  /** api | apm | dogstatsd | manual, or the sender's source_type_name (lowercased). */
  source: string;
  url: string | null;
  author: string | null;
  aggregationKey: string | null;
  alertType: EventAlertType;
  priority: 'normal' | 'low';
  host: string | null;
  meta: Record<string, unknown>;
  createdAt: number;
}

/** A change near the beginning of an alert or incident. */
export interface NearbyChange extends Pick<ChangeEvent, 'id' | 'ts' | 'kind' | 'title' | 'service' | 'env' | 'version' | 'author' | 'url' | 'source'> {
  /** Made to an affected service, to something it calls, or to neither. */
  relation: 'own' | 'dependency' | 'other';
}

const CHANGE_ENV_NAMES: Record<string, string[]> = {
  prod: ['prod', 'prd', 'production'],
  staging: ['staging', 'stg', 'stage'],
  dev: ['dev', 'development'],
};

/** "prod" and "production" are the same place, whoever wrote it. */
export function changeEnvironment(env: string): string {
  const lower = env.toLowerCase();
  return Object.entries(CHANGE_ENV_NAMES).find(([, names]) => names.includes(lower))?.[0] ?? lower;
}

export function changeEnvironmentNames(env: string): string[] {
  const name = changeEnvironment(env);
  return Object.hasOwn(CHANGE_ENV_NAMES, name) ? CHANGE_ENV_NAMES[name]! : [name];
}

/** An Events explorer search for this environment and for changes that name none. */
export function changeEnvironmentQuery(env: string): string {
  const terms = changeEnvironmentNames(env).map((name) => formatSearchTerm('env', name));
  return `(${[...terms, '-env:*', 'env:""'].join(' OR ')})`;
}

export interface ChangesAround {
  /** When the problem began. */
  start: number;
  from: number;
  to: number;
  /** The affected services, as traces and logs name them. */
  services: string[];
  /** The one environment named by the alert or incident, if known. */
  env: string | null;
  changes: NearbyChange[];
  /** Changes in the range and environment that aren't listed, mostly those of other services. */
  more: number;
}

export interface ChangeEventHistogram {
  /** Bucket size, ms. */
  step: number;
  buckets: Array<{ ts: number; counts: Partial<Record<ChangeEventKind, number>> }>;
}

export interface ChangeEventList {
  events: ChangeEvent[];
  /** Matching events (all pages). */
  total: number;
  /** Matching events per kind, ignoring the kind filter. */
  counts: Record<ChangeEventKind, number>;
  histogram: ChangeEventHistogram;
  nextCursor: string | null;
  /** Present only in the static demo: records searched before applying the query. */
  sampleSize?: number;
}

/**
 * Body of POST /api/v1/events: the Datadog v1 event shape (title, text, date_happened in epoch
 * seconds, tags as "key:value" strings…) plus optional Opsvorn fields.
 */
export interface ChangeEventInput {
  title: string;
  text?: string;
  /** Epoch seconds (Datadog). */
  date_happened?: number;
  priority?: 'normal' | 'low';
  host?: string;
  tags?: string[];
  alert_type?: EventAlertType;
  aggregation_key?: string;
  source_type_name?: string;
  related_event_id?: number | string;
  device_name?: string;
  // Opsvorn extensions (also derivable from tags: service:, env:, version:, kind:).
  kind?: ChangeEventKind;
  service?: string;
  env?: string;
  version?: string;
  url?: string;
  source?: string;
}

/** Datadog-compatible event object returned by POST/GET /api/v1/events. */
export interface DatadogEvent {
  id: string;
  id_str: string;
  title: string;
  text: string;
  date_happened: number;
  priority: 'normal' | 'low';
  host: string | null;
  tags: string[];
  alert_type: EventAlertType;
  aggregation_key: string | null;
  source_type_name: string;
  url: string;
}

/** "key:value" tags → map. Valueless tags map to ''; the last value of a repeated key wins. */
export function parseEventTags(tags: readonly string[] | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of tags ?? []) {
    const tag = String(raw).trim();
    if (!tag) continue;
    const i = tag.indexOf(':');
    const key = (i < 0 ? tag : tag.slice(0, i)).trim().slice(0, 200);
    if (!key) continue;
    out[key] = i < 0 ? '' : tag.slice(i + 1).trim().slice(0, 500);
  }
  return out;
}

/** Map → "key:value" tags (valueless tags as the bare key). */
export function formatEventTags(tags: Record<string, string>): string[] {
  return Object.entries(tags).map(([k, v]) => (v === '' ? k : `${k}:${v}`));
}

// ---------------------------------------------------------------------------------------------
// Service ownership

export const SERVICE_TIERS = ['critical', 'high', 'medium', 'low'] as const;
export type ServiceTier = (typeof SERVICE_TIERS)[number];

export interface ServiceLink {
  name: string;
  url: string;
  /** runbook | repo | doc | dashboard | other */
  type: string;
}

export interface ServiceContact {
  /** email | slack | microsoft-teams | other */
  type: string;
  contact: string;
  name?: string;
}

export interface ServiceDefinition {
  /** Telemetry service name (as in traces, logs and metrics). */
  service: string;
  displayName: string | null;
  description: string;
  team: string | null;
  tier: ServiceTier | null;
  lifecycle: string | null;
  /** On-call service paged for this service. */
  oncallServiceId: string | null;
  oncallServiceName: string | null;
  runbookUrl: string | null;
  repoUrl: string | null;
  docsUrl: string | null;
  chatChannel: string | null;
  links: ServiceLink[];
  contacts: ServiceContact[];
  tags: string[];
  createdAt: number;
  updatedAt: number;
}

export type ServiceDefinitionInput = Partial<
  Pick<
    ServiceDefinition,
    | 'displayName'
    | 'description'
    | 'team'
    | 'tier'
    | 'lifecycle'
    | 'oncallServiceId'
    | 'runbookUrl'
    | 'repoUrl'
    | 'docsUrl'
    | 'chatChannel'
    | 'links'
    | 'contacts'
    | 'tags'
  >
>;

export interface OnCallNow {
  /** On-call service. */
  serviceId: string;
  serviceName: string;
  policyName: string | null;
  /** People paged first (escalation step 1), resolved through schedules. */
  users: Array<{ id: string; name: string }>;
  /** Schedules of the first step, with who is on call. */
  schedules: Array<{ id: string; name: string; users: string[] }>;
  openAlerts: number;
}

export interface ServiceOwnership {
  service: string;
  definition: ServiceDefinition | null;
  onCall: OnCallNow | null;
}

/** Catalog row: ownership summary per telemetry service. */
export interface OwnershipSummary {
  service: string;
  team: string | null;
  tier: ServiceTier | null;
  oncallServiceId: string | null;
  oncallServiceName: string | null;
  /** Names of the people on call now (first escalation step). */
  onCall: string[];
}

export interface ServiceDefinitionImportResult {
  imported: Array<{ service: string; created: boolean }>;
  /** Fields that were accepted but are not used (e.g. integrations, extensions). */
  unsupported: Array<{ service: string | null; field: string }>;
  errors: Array<{ index: number; message: string }>;
}

// ---------------------------------------------------------------------------------------------
// Insights

export const INSIGHT_KINDS = ['error_rate', 'latency', 'throughput', 'error_issue', 'log_errors', 'log_pattern', 'deployment'] as const;
export type InsightKind = (typeof INSIGHT_KINDS)[number];

export const INSIGHT_KIND_LABELS: Record<InsightKind, string> = {
  error_rate: 'Error rate',
  latency: 'Latency',
  throughput: 'Throughput',
  error_issue: 'Error tracking',
  log_errors: 'Error logs',
  log_pattern: 'Log pattern',
  deployment: 'Faulty deployment',
};

/** Most to least severe. */
export const INSIGHT_SEVERITIES = ['critical', 'high', 'warning', 'info'] as const;
export type InsightSeverity = (typeof INSIGHT_SEVERITIES)[number];

export const INSIGHT_STATUSES = ['open', 'resolved', 'dismissed'] as const;
export type InsightStatus = (typeof INSIGHT_STATUSES)[number];

/** 0 for critical … 3 for info. */
export const severityRank = (s: string): number => {
  const i = (INSIGHT_SEVERITIES as readonly string[]).indexOf(s);
  return i < 0 ? INSIGHT_SEVERITIES.length : i;
};

export type InsightUnit = 'percent' | 'ms' | 'rps' | 'count';

/** Observed series and expected band behind an insight. */
export interface InsightEvidence {
  /** e.g. "Error rate", "p95 latency", "Error logs per minute". */
  metric: string;
  unit: InsightUnit;
  /** Bucket size, ms. */
  step: number;
  points: Point[];
  expected: number | null;
  /** Expected band (normal range). */
  lower: number | null;
  upper: number | null;
  /** Window evaluated when the anomaly was found. */
  windowFrom: number;
  windowTo: number;
  /** Window the expected value comes from. */
  baselineFrom: number;
  baselineTo: number;
  /** Same window on previous days ("yesterday", "last week") when available. */
  seasonal?: Array<{ label: string; value: number }>;
  /** A second series to compare with (e.g. the previous version). */
  compare?: { label: string; points: Point[] };
}

export interface DimensionValue {
  value: string;
  selection: number;
  /** Share of the selection (0–100). */
  selectionPct: number;
  baseline: number;
  baselinePct: number;
  /** selectionPct − baselinePct, percentage points. */
  diff: number;
  /** Search clause selecting this value, when it can be expressed as a span query. */
  query?: string;
}

export interface DimensionDiff {
  /** Field key (search field such as "version" or "@http.route", or a derived one such as "error.type"). */
  field: string;
  label: string;
  /** Largest |diff| among the values (percentage points). */
  score: number;
  values: DimensionValue[];
  /** Labels of discovered attributes that split the records exactly the same way, folded into this one. */
  aliases?: string[];
}

export interface AnalyzeSet {
  query: string;
  from: number;
  to: number;
  /** Matching spans (exact). */
  count: number;
  /** Spans analyzed (a sample of the newest when count is larger). */
  analyzed: number;
  label: string;
}

export interface AnalyzeRequest {
  selection: { query?: string; from: number; to: number; entryOnly?: boolean };
  baseline?: { query?: string; from?: number; to?: number };
}

export interface AnalyzeResponse {
  dimensions: DimensionDiff[];
  selection: AnalyzeSet;
  baseline: AnalyzeSet;
  tookMs: number;
}

export interface InsightRef {
  id: string;
  key: string;
  kind: InsightKind;
  status: InsightStatus;
  severity: InsightSeverity;
  service: string | null;
  env: string | null;
  resource: string | null;
  title: string;
  startedAt: number;
  resolvedAt: number | null;
}

export interface InsightChange {
  id: string;
  ts: number;
  kind: ChangeEventKind;
  title: string;
  service: string | null;
  version: string | null;
  source: string;
  /** Why it was correlated ("same service, 4 min before"). */
  reason: string;
}

export interface InsightCauses {
  /** One-line explanation shown on cards ("92% of errors have error.type PaymentTimeout, vs 3% before"). */
  headline: string | null;
  /** Dimension analysis of the anomalous requests vs the baseline. */
  dimensions: DimensionDiff[];
  /** "errors before", "requests before", "all requests"… */
  baselineLabel: string | null;
  /** Failed downstream calls made by the anomalous requests. */
  downstream: Array<{ peer: string; count: number; pct: number }>;
  /** Story chain from the root cause to this insight (root first, this insight last). */
  chain: InsightRef[];
  /** Changes shortly before the anomaly started, most relevant first. */
  changes: InsightChange[];
  /** When the analysis was last computed. */
  analyzedAt: number | null;
}

export interface InsightActivity {
  at: number;
  /** detected | escalated | updated | resolved | reopened | dismissed | paged | page_failed | feedback | muted | note */
  type: string;
  message: string;
  user?: string | null;
}

export interface InsightSamples {
  traces: Array<{ traceId: string; spanId: string; service: string; resource: string; durationMs: number; status: string; message: string | null; start: number }>;
  logs: Array<{ id: number; ts: number; status: string; service: string | null; host: string | null; message: string; traceId: string | null }>;
  issues: Array<{ id: string; type: string | null; message: string | null; count: number; status: string; firstSeen: number; lastSeen: number }>;
}

/** Kind-specific details (all optional). */
export interface InsightDetails {
  /** deployment: new and previous version. */
  version?: string;
  previousVersion?: string | null;
  /** error_issue: issue id, fingerprint and what happened (new | regression | spike). */
  issueId?: string;
  fingerprint?: string;
  variant?: 'new' | 'regression' | 'spike' | 'drop' | 'surge' | 'p95' | 'p99';
  /** log_pattern: masked message template. */
  pattern?: string;
  /** Endpoints with the largest change (service-level insights). */
  topResources?: Array<{ resource: string; observed: number; expected: number | null }>;
  [key: string]: unknown;
}

export interface Insight extends InsightRef {
  active: boolean;
  summary: string;
  detectedAt: number;
  lastSeenAt: number;
  updatedAt: number;
  observed: number | null;
  expected: number | null;
  peak: number | null;
  unit: InsightUnit | null;
  /** Story (root insight id). */
  storyId: string | null;
  isRoot: boolean;
  feedback: 'useful' | 'not_useful' | null;
  alertId: number | null;
  muted: boolean;
  /** One-line cause for cards. */
  cause: string | null;
  evidence: InsightEvidence | null;
  details: InsightDetails;
}

export interface InsightDetail extends Insight {
  causes: InsightCauses;
  /** Other insights of the same story. */
  related: InsightRef[];
  samples: InsightSamples;
  activity: InsightActivity[];
  alert: { id: number; status: string; serviceId: string; serviceName: string | null } | null;
}

export interface InsightStoryCard {
  /** Story id (the root insight's id). */
  id: string;
  /** The story's root when it matches the filters, else its first matching insight. */
  lead: Insight;
  /** The story's other insights. */
  members: InsightRef[];
  /** Ids of the insights matching the filters. */
  matched: string[];
}

export interface InsightCounts {
  status: Record<InsightStatus, number>;
  severity: Record<InsightSeverity, number>;
  kind: Record<InsightKind, number>;
  muted: number;
}

export interface InsightRunStats {
  at: number;
  tookMs: number;
  services: number;
  findings: number;
  opened: number;
  updated: number;
  resolved: number;
  paged: number;
  errors: string[];
}

export interface InsightFeed {
  stories: InsightStoryCard[];
  /** Matching insights. */
  total: number;
  counts: InsightCounts;
  lastRun: InsightRunStats | null;
}

export interface InsightSummary {
  open: number;
  bySeverity: Record<InsightSeverity, number>;
  /** Open stories, most severe first. */
  stories: InsightStoryCard[];
  lastRun: InsightRunStats | null;
}

/** Live series behind an insight (detail chart), from before it started until after it ended. */
export interface InsightSeries {
  metric: string;
  unit: InsightUnit;
  from: number;
  to: number;
  step: number;
  points: Point[];
  /** A second series (the previous version for deployments). */
  compare?: { label: string; points: Point[] };
}

export type InsightAction = 'resolve' | 'dismiss' | 'reopen';

export interface InsightRule {
  id: string;
  name: string;
  enabled: boolean;
  /** Service glob ("*" for every service). */
  service: string;
  env: string | null;
  /** Empty for every kind. */
  kinds: InsightKind[];
  minSeverity: InsightSeverity;
  /** owner: the service definition's on-call service (falling back to oncallServiceId); service: oncallServiceId. */
  target: 'owner' | 'service';
  oncallServiceId: string | null;
  oncallServiceName: string | null;
  lastTriggeredAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type InsightRuleInput = Pick<InsightRule, 'name' | 'enabled' | 'service' | 'env' | 'kinds' | 'minSeverity' | 'target' | 'oncallServiceId'>;

export interface InsightMute {
  id: string;
  service: string;
  env: string | null;
  kinds: InsightKind[];
  reason: string;
  until: number | null;
  createdBy: string | null;
  createdAt: number;
}

export interface InsightSettings {
  /** Resolved and dismissed insights are deleted after this many days. */
  retentionDays: number;
  /** Change events are deleted after this many days. */
  eventsRetentionDays: number;
  /** An insight resolves after its metric has been normal for this many minutes. */
  resolveAfterMinutes: number;
  /** Write a deployment change event when APM sees a new service version. */
  autoDeployEvents: boolean;
}

export const DEFAULT_INSIGHT_SETTINGS: InsightSettings = { retentionDays: 30, eventsRetentionDays: 90, resolveAfterMinutes: 10, autoDeployEvents: true };

// ---------------------------------------------------------------------------------------------
// Deployments

export type DeploymentVerdict = 'healthy' | 'regressed' | 'insufficient_data';

export interface DeploymentStats {
  requests: number;
  errors: number;
  /** Percentage. */
  errorRate: number;
  rps: number;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface DeploymentVersion {
  version: string;
  firstSeen: number;
  lastSeen: number;
  /** Version serving before this one. */
  previous: string | null;
  /** Since first seen (within the range). */
  stats: DeploymentStats;
  /** Previous version over the comparable window (or before this one appeared). */
  previousStats: DeploymentStats | null;
  verdict: DeploymentVerdict;
  /** Why ("Error rate 2.4% vs 0.1%"). */
  reasons: string[];
  /** When the verdict was judged: the version's first two hours (less while it is younger). */
  verdictWindow: { from: number; to: number } | null;
  /** Error-tracking issues first seen with this version. */
  newIssues: number;
  /** Open or recent faulty-deployment insight for this version. */
  insightId: string | null;
  /** Share of requests at the end of the range (0–100). */
  share: number;
  /** Deployment change event, when one was posted or recorded. */
  event: { id: string; title: string; author: string | null; url: string | null } | null;
}

export interface DeploymentsResponse {
  service: string;
  env: string | null;
  from: number;
  to: number;
  /** Newest first. */
  versions: DeploymentVersion[];
  /** Share of requests per version over time (0–100). */
  rollout: { step: number; series: Array<{ version: string; points: Point[] }> };
}

export interface DeploymentEndpointDelta {
  resource: string;
  a: DeploymentStats;
  b: DeploymentStats;
  /** b − a, percentage points. */
  errorRateDelta: number;
  /** b / a. */
  p95Ratio: number | null;
  /** Ranking score (larger is worse). */
  regression: number;
}

export interface DeploymentIssue {
  id: string;
  type: string | null;
  message: string | null;
  status: string;
  /** Occurrences in the version's sampled spans. */
  count: number;
  firstSeen: number;
}

export interface DeploymentComparison {
  service: string;
  env: string | null;
  /** `window` is the time each side's stats cover (the same for both while they served traffic together). */
  a: { version: string; firstSeen: number; lastSeen: number; stats: DeploymentStats; window: { from: number; to: number } };
  b: { version: string; firstSeen: number; lastSeen: number; stats: DeploymentStats; window: { from: number; to: number } };
  verdict: DeploymentVerdict;
  reasons: string[];
  endpoints: DeploymentEndpointDelta[];
  /** Issues seen with b and not with a. */
  newIssues: DeploymentIssue[];
  /** Issues seen with a and not with b. */
  goneIssues: DeploymentIssue[];
  /** Latency distribution of both versions on shared buckets (share of requests, 0–100). */
  latency: Array<{ fromMs: number; toMs: number; a: number; b: number }>;
}
