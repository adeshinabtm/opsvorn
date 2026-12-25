// Paging: event orchestration (routing rules), grouping, urgency, inbound sources and paging health.
// Shared by the server and the web UI; keep this file free of Node-only imports.
import type { Severity } from './types';

// ------------------------------------------------------------------ routing rules

export const CONDITION_OPS = [
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'matches',
  'not_matches',
  'in',
  'not_in',
  'exists',
  'not_exists',
  'gt',
  'lt',
  'within',
  'outside',
] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];

export const OP_LABELS: Record<ConditionOp, string> = {
  equals: 'equals',
  not_equals: 'does not equal',
  contains: 'contains',
  not_contains: 'does not contain',
  starts_with: 'starts with',
  ends_with: 'ends with',
  matches: 'matches regex',
  not_matches: 'does not match regex',
  in: 'is one of',
  not_in: 'is not one of',
  exists: 'is set',
  not_exists: 'is not set',
  gt: 'is greater than',
  lt: 'is less than',
  within: 'is within',
  outside: 'is outside',
};

/** A weekly window in a timezone. Days are ISO weekdays (1 = Monday ... 7 = Sunday); `end` may be before `start` (overnight). */
export interface TimeWindow {
  timezone: string;
  days: number[];
  start: string;
  end: string;
}

export interface RuleCondition {
  /** `summary`, `details`, `source`, `severity`, `service`, `dedupKey`, `monitor.type`, `monitor.name`, `monitor.tags`, `time` or `meta.<path>`. */
  field: string;
  op: ConditionOp;
  /** String, list of strings (in/not_in), number (gt/lt) or a TimeWindow (within/outside). */
  value?: string | number | string[] | TimeWindow;
  caseSensitive?: boolean;
}

export type Urgency = 'high' | 'low';
export type SuppressMode = 'drop' | 'record';

export type RuleAction =
  | { type: 'route'; serviceId: string }
  | { type: 'set_severity'; severity: Severity }
  | { type: 'set_urgency'; urgency: Urgency }
  | { type: 'suppress'; mode: SuppressMode }
  | { type: 'dedup_key'; template: string }
  | { type: 'set_summary'; template: string }
  | { type: 'extract'; source: string; regex: string; target: string }
  | { type: 'note'; text: string }
  | { type: 'delay'; minutes: number };

export type RuleActionType = RuleAction['type'];

export const ACTION_LABELS: Record<RuleActionType, string> = {
  route: 'Route to service',
  set_severity: 'Set severity',
  set_urgency: 'Set urgency',
  suppress: 'Suppress',
  dedup_key: 'Dedup key template',
  set_summary: 'Rewrite summary',
  extract: 'Extract field (regex)',
  note: 'Add a note',
  delay: 'Delay paging',
};

export interface RoutingRule {
  id: string;
  /** null = global rule (evaluated first, may route); otherwise the service rule set it belongs to. */
  serviceId: string | null;
  name: string;
  description: string;
  position: number;
  enabled: boolean;
  matchMode: 'all' | 'any';
  conditions: RuleCondition[];
  actions: RuleAction[];
  /** Keep evaluating later rules after this one matched. */
  continueAfter: boolean;
  hits: number;
  lastMatchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConditionFieldInfo {
  value: string;
  label: string;
  kind: 'text' | 'severity' | 'service' | 'tags' | 'time' | 'meta' | 'monitor_type';
}

export const CONDITION_FIELDS: ConditionFieldInfo[] = [
  { value: 'summary', label: 'Summary', kind: 'text' },
  { value: 'details', label: 'Details', kind: 'text' },
  { value: 'source', label: 'Source', kind: 'text' },
  { value: 'severity', label: 'Severity', kind: 'severity' },
  { value: 'service', label: 'Service', kind: 'service' },
  { value: 'dedupKey', label: 'Dedup key', kind: 'text' },
  { value: 'monitor.type', label: 'Monitor type', kind: 'monitor_type' },
  { value: 'monitor.name', label: 'Monitor name', kind: 'text' },
  { value: 'monitor.tags', label: 'Monitor tags', kind: 'tags' },
  { value: 'time', label: 'Time of day', kind: 'time' },
  { value: 'meta.', label: 'Payload field (meta.*)', kind: 'meta' },
];

/** What routing decided for an alert; stored on the alert as `meta.paging`. */
export interface PagingDecision {
  rules: Array<{ id: string; name: string; scope: 'global' | 'service' }>;
  urgency?: Urgency;
  suppress?: SuppressMode;
  delayMinutes?: number;
  notes?: string[];
  routedFrom?: string;
}

export interface SimulationCondition {
  field: string;
  op: ConditionOp;
  expected: unknown;
  actual: unknown;
  ok: boolean;
}

export interface SimulationStep {
  ruleId: string;
  name: string;
  scope: 'global' | 'service';
  serviceId: string | null;
  enabled: boolean;
  matched: boolean;
  conditions: SimulationCondition[];
  actions: RuleAction[];
  stopped: boolean;
}

export interface SimulationAlert {
  serviceId: string;
  summary: string;
  details: string;
  severity: Severity;
  source: string;
  dedupKey: string | null;
  monitorId: string | null;
  meta: Record<string, unknown>;
}

export interface SimulationResult {
  input: SimulationAlert;
  steps: SimulationStep[];
  result: SimulationAlert & { urgency: Urgency; suppress: SuppressMode | null; delayMinutes: number; notes: string[]; serviceName: string };
  /** How the alert would page: grouping and quiet-hours outcome for the resulting service. `later` means paging
   *  waits for a delay rule or for support hours to begin. */
  outcome: { pages: boolean; later?: boolean; reason: string };
}

// ------------------------------------------------------------------ grouping and urgency

export type GroupingMode = 'off' | 'time' | 'content' | 'smart';
export type UrgencyMode = 'high' | 'low' | 'severity';

export interface SupportHours {
  timezone: string;
  days: number[];
  start: string;
  end: string;
}

export interface ServicePagingSettings {
  groupingMode: GroupingMode;
  groupingWindowMinutes: number;
  /** Content grouping: alert fields whose values must match (`source`, `severity`, `summary`, `meta.labels.cluster` ...). */
  groupingFields: string[];
  urgency: UrgencyMode;
  supportHours: SupportHours | null;
}

export const DEFAULT_SERVICE_SETTINGS: ServicePagingSettings = {
  groupingMode: 'off',
  groupingWindowMinutes: 10,
  groupingFields: [],
  urgency: 'high',
  supportHours: null,
};

export const GROUPING_LABELS: Record<GroupingMode, string> = {
  off: 'No grouping',
  time: 'Time window',
  content: 'Same field values',
  smart: 'Similar summaries',
};

export const WEEKDAYS = [
  { value: 1, short: 'Mon' },
  { value: 2, short: 'Tue' },
  { value: 3, short: 'Wed' },
  { value: 4, short: 'Thu' },
  { value: 5, short: 'Fri' },
  { value: 6, short: 'Sat' },
  { value: 7, short: 'Sun' },
];

// ------------------------------------------------------------------ inbound sources

/** Maps an arbitrary JSON payload to an alert event. Values are templates: `{{path}}`, `{{a.b || c.d}}`, `{{$.json[0].path}}`. */
export interface SourceMapping {
  summary: string;
  details?: string;
  severity?: string;
  dedupKey?: string;
  /** Template producing an action word (trigger, ack, resolve, firing, ok ...). */
  action?: string;
  resolveWhen?: { path: string; values: string[] };
  ackWhen?: { path: string; values: string[] };
  /** Raw value (case-insensitive) to severity, applied before the generic severity mapping. */
  severityMap?: Record<string, Severity>;
  /** Extra fields copied into the alert meta: name -> template. */
  meta?: Record<string, string>;
  /** Email sources: regexes applied to the subject. */
  email?: { resolveSubject?: string; severitySubject?: string; dedupSubject?: string };
}

export type SourcePreset = 'custom' | 'datadog' | 'sentry' | 'newrelic' | 'zabbix' | 'uptimerobot' | 'email';

export const SOURCE_PRESET_LABELS: Record<SourcePreset, string> = {
  custom: 'Custom webhook',
  datadog: 'Datadog',
  sentry: 'Sentry',
  newrelic: 'New Relic',
  zabbix: 'Zabbix',
  uptimerobot: 'UptimeRobot',
  email: 'Email',
};

export interface SourcePresetInfo {
  id: SourcePreset;
  label: string;
  description: string;
  mapping: SourceMapping;
  /** Example payload for the mapping preview. */
  sample: unknown;
  setup: string;
}

export interface MappedEvent {
  action: 'trigger' | 'ack' | 'resolve';
  dedupKey: string | null;
  summary: string;
  details: string;
  severity: Severity;
  meta: Record<string, unknown>;
}

export interface InboundSample {
  at: string;
  contentType: string;
  body: unknown;
  result: string;
}

// ------------------------------------------------------------------ paging health

export type CanaryConfirm = 'delivery' | 'confirm';
export type CanaryRunStatus = 'pending' | 'delivered' | 'confirmed' | 'failed' | 'timeout';

export interface CanaryRun {
  id: string;
  canaryId: string;
  provider: string;
  status: CanaryRunStatus;
  startedAt: string;
  deliveredAt: string | null;
  confirmedAt: string | null;
  deliveryMs: number | null;
  confirmMs: number | null;
  error: string | null;
}

export interface ProviderHealth {
  provider: string;
  runs: number;
  ok: number;
  failed: number;
  successRate: number | null;
  p50: number | null;
  p95: number | null;
  lastAt: string | null;
}

// ------------------------------------------------------------------ noise report

export interface NoiseSuggestion {
  id: string;
  kind: 'suppress' | 'delay' | 'grouping' | 'urgency';
  title: string;
  description: string;
  /** Alerts in the window this suggestion would have affected. */
  impact: number;
  serviceId: string;
  rule?: { name: string; conditions: RuleCondition[]; actions: RuleAction[]; serviceId: string | null };
  grouping?: Partial<ServicePagingSettings>;
}

export interface NoiseRow {
  key: string;
  label: string;
  serviceId: string;
  serviceName: string;
  source: string;
  alerts: number;
  events: number;
  autoResolved: number;
  acked: number;
  afterHours: number;
  lastAt: string;
}

export interface NoiseReport {
  days: number;
  /** Business hours (Mon–Fri 08:00–18:00) are evaluated here for services without support hours. */
  timezone: string;
  totals: {
    alerts: number;
    events: number;
    paged: number;
    autoResolvedPct: number;
    afterHoursPages: number;
    flapping: number;
    medianAckMinutes: number | null;
    /** Alerts folded into a parent by grouping. */
    grouped: number;
    /** Alerts kept without paging by suppression rules. */
    suppressed: number;
  };
  sources: NoiseRow[];
  monitors: NoiseRow[];
  flapping: Array<NoiseRow & { reopenCount: number; medianOpenMinutes: number | null }>;
  afterHours: Array<{ serviceId: string; serviceName: string; pages: number; total: number }>;
  byHour: Array<{ hour: number; alerts: number }>;
  suggestions: NoiseSuggestion[];
}

// ------------------------------------------------------------------ API views

export interface SetupStep {
  id: 'email' | 'twilio' | 'slack' | 'inbound' | 'verified' | 'canary' | 'rules';
  label: string;
  done: boolean;
  hint: string;
  to: string;
}

export interface PagingOverview {
  rules: { total: number; enabled: number; global: number };
  services: { total: number; grouping: number };
  sources: { total: number; failing: number };
  canaries: { total: number; failing: number };
  hotlines: number;
  unverifiedMethods: number;
  setup: SetupStep[];
}

export interface SourceInfo {
  /** The integration key id. */
  id: string;
  name: string;
  serviceId: string;
  serviceName: string;
  preset: SourcePreset;
  token: string;
  url: string;
  /** Email sources: the address to forward alert mail to (needs an inbound domain). */
  email: string | null;
  mapping: SourceMapping;
  custom: boolean;
  received: number;
  lastReceivedAt: string | null;
  lastError: string | null;
  samples: InboundSample[];
  createdAt: string;
}

export interface PagingDestination {
  kind: 'contact_method' | 'channel';
  id: string;
  label: string;
  type: string;
  owner: string | null;
  verified: boolean;
  enabled: boolean;
}

export interface CanaryInfo {
  id: string;
  name: string;
  contactMethodId: string | null;
  channelId: string | null;
  target: { provider: string; label: string; owner: string | null } | null;
  intervalMinutes: number;
  timeoutSeconds: number;
  confirm: CanaryConfirm;
  failureThreshold: number;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: CanaryRunStatus | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  recent: CanaryRun[];
}

export interface HotlineInfo {
  id: string;
  name: string;
  phone: string;
  serviceId: string;
  serviceName: string;
  greeting: string;
  connect: boolean;
  enabled: boolean;
  calls: number;
  lastCallAt: string | null;
  /** Who would be dialled right now (step 1 of the service's policy). */
  onCall: string[];
  reachable: number;
}

export interface PagingDelivery {
  id: number;
  /** The alert notification this receipt belongs to, when it was sent for one. */
  notificationId: string | null;
  provider: string;
  status: string;
  detail: string;
  to: string;
  userName: string | null;
  fallback: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AlertPaging {
  decision: PagingDecision | null;
  state: {
    urgency: Urgency;
    suppressed: boolean;
    delayedUntil: string | null;
    quietUntil: string | null;
    quietNotifiedAt: string | null;
    groupKey: string | null;
  } | null;
  parent: { id: number; summary: string; status: string } | null;
  children: Array<{ id: number; summary: string; status: string; severity: Severity; createdAt: string }>;
  deliveries: PagingDelivery[];
}

export interface PagingSettingsView {
  inboundDomain: string;
  inboundToken: string;
  slackSigningSecret: string;
  slackBotToken: string;
  mailgunSigningKey: string;
  healthChannelIds: string[];
  healthPolicyId: string | null;
  healthServiceId: string | null;
  urls: { inboundWebhook: string; slackInteractions: string; twilioStatus: string; twilioHotline: string; twilioSms: string };
}
