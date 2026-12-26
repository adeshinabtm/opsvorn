import type { KumaImportSummary } from '@shared/kuma';
import { MONITOR_TYPES as SHARED_MONITOR_TYPES } from '@shared/types';
import type {
  AlertStatus,
  CertInfo,
  CheckDetails,
  EscalationTargetType,
  IncidentImpact,
  IncidentStatus,
  MonitorType as SharedMonitorType,
  MonitorStatus,
  OverrideType,
  ResultStatus,
  Role,
  ScheduleLayer,
  Severity,
  StatusComponent,
} from '@shared/types';

export type MonitorType = SharedMonitorType | 'mobile';
const webMonitorTypes: readonly MonitorType[] = SHARED_MONITOR_TYPES;
export const MONITOR_TYPES = webMonitorTypes.includes('mobile') ? webMonitorTypes : [...webMonitorTypes, 'mobile'] as const;

export type {
  AlertStatus,
  ApiConfig,
  ApiStep,
  Assertion,
  AssertionOperator,
  AssertionResult,
  AssertionSource,
  BrowserAction,
  BrowserConfig,
  BrowserStep,
  CertInfo,
  CheckDetails,
  CheckOutcome,
  DnsConfig,
  EscalationTargetType,
  Extraction,
  HeartbeatConfig,
  HttpConfig,
  IncidentImpact,
  IncidentStatus,
  MonitorStatus,
  OverrideType,
  PingConfig,
  ProviderField,
  ProviderInfo,
  ResultStatus,
  Role,
  ScheduleLayer,
  ScheduleRestriction,
  Severity,
  StatusComponent,
  StepResult,
  StreamEvent,
  TcpConfig,
  Timings,
  TlsConfig,
} from '@shared/types';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  timezone: string;
  createdAt: string;
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  timezone: string;
  via: 'session' | 'api_key';
}

export interface AuthStatus {
  setupRequired: boolean;
  hosted?: boolean;
  user: AuthUser | null;
  orgName: string | null;
  version: string;
  /** The address this workspace is set up for. */
  url?: string;
}

export interface Monitor {
  id: string;
  name: string;
  description: string;
  type: MonitorType;
  enabled: boolean;
  intervalSeconds: number;
  timeoutMs: number;
  config: Record<string, unknown>;
  locations: string[];
  failureThreshold: number;
  recoveryThreshold: number;
  minFailingLocations: number;
  retryIntervalSeconds: number | null;
  degradedThresholdMs: number | null;
  serviceId: string | null;
  severity: Severity;
  channelIds: string[];
  renotifyMinutes: number | null;
  dependsOn: string[];
  tags: string[];
  runbookUrl: string | null;
  autoResolve: boolean;
  heartbeatToken: string | null;
  status: MonitorStatus;
  statusChangedAt: string;
  lastCheckAt: string | null;
  lastLatencyMs: number | null;
  lastMessage: string | null;
  lastNotifiedAt: string | null;
  lastHeartbeatAt: string | null;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
  pushUrl?: string | null;
}

export interface RecentPoint {
  status: ResultStatus;
  latencyMs: number;
  at: string;
}

export interface MonitorListItem extends Monitor {
  serviceName: string | null;
  uptime24h: number | null;
  uptime30d: number | null;
  avgLatency24h: number | null;
  recent: RecentPoint[];
}

export interface LocationState {
  monitorId: string;
  locationId: string;
  status: MonitorStatus | 'pending';
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastResultAt: string | null;
  lastLatencyMs: number | null;
  lastMessage: string | null;
  name: string;
  region: string;
  /** It has not reported for several intervals: its last result no longer counts. */
  silent: boolean;
}

export interface MonitorDetail extends Monitor {
  service: { id: string; name: string } | null;
  locationStates: LocationState[];
  uptime: { '24h': number | null; '7d': number | null; '30d': number | null };
  latency24h: { avg: number | null; p50: number | null; p95: number | null; p99: number | null };
  cert: (CertInfo & { checkedAt: string }) | null;
  inMaintenance: boolean;
}

export interface CheckResult {
  id: number;
  monitorId: string;
  locationId: string;
  status: ResultStatus;
  latencyMs: number;
  message: string;
  details: CheckDetails | null;
  artifact: string | null;
  traceId: string | null;
  createdAt: string;
  artifactUrl: string | null;
}

export interface MonitorEvent {
  id: number;
  monitorId: string;
  fromStatus: MonitorStatus;
  toStatus: MonitorStatus;
  message: string;
  createdAt: string;
}

export interface TimeseriesPoint {
  t: string;
  avg: number | null;
  p95: number | null;
  max: number | null;
  up: number;
  down: number;
  dns: number | null;
  connect: number | null;
  tls: number | null;
  ttfb: number | null;
}

/** Response-time distribution over a whole timeseries window (percentiles across every sample, not per bucket). */
export interface LatencySummary {
  samples: number;
  min: number | null;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface Timeseries {
  range: string;
  bucket: string;
  latency?: LatencySummary;
  points: TimeseriesPoint[];
  byLocation: Array<{ t: string; locationId: string; avg: number }>;
}

export interface TestOutcome {
  status: ResultStatus;
  latencyMs: number;
  message: string;
  details?: CheckDetails;
  traceId?: string;
  screenshot: string | null;
}

export interface ImportResult {
  create: string[];
  update: string[];
  errors: Array<{ name: string; error: string }>;
  applied: boolean;
  /** Present when the document was an Uptime Kuma backup. */
  kuma?: KumaImportSummary;
}

export interface Alert {
  id: number;
  serviceId: string;
  monitorId: string | null;
  dedupKey: string;
  summary: string;
  details: string;
  severity: Severity;
  source: string;
  status: AlertStatus;
  escalationStep: number;
  escalationLoops: number;
  nextEscalationAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  dedupCount: number;
  lastEventAt: string;
  meta: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface AlertListItem extends Alert {
  serviceName: string | null;
  monitorName: string | null;
  acknowledgedByName: string | null;
  resolvedByName: string | null;
}

export interface AlertLog {
  id: number;
  alertId: number;
  event: string;
  message: string;
  userId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
  userName: string | null;
}

export interface AlertNotification {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  error: string | null;
  scheduledAt: string | null;
  sentAt: string | null;
  createdAt: string;
  destination: { kind: 'channel' | 'contact_method'; name: string; type: string; userName?: string | null } | null;
}

export interface AlertDetail extends AlertListItem {
  /** Where the countdown on an unacknowledged alert leads; `next` is null when the policy ends there. */
  escalation: { policyId: string; policyName: string; steps: number; next: { step: number; loops: number } | null } | null;
  logs: AlertLog[];
  notifications: AlertNotification[];
}

export interface AlertStats {
  days: number;
  open: { triggered: number; acknowledged: number };
  total: number;
  escalated: number;
  mttaSeconds: number | null;
  mttrSeconds: number | null;
  perDay: Array<{ day: string; count: number }>;
  noisiestServices: Array<{ serviceId: string; name: string; count: number }>;
  noisiestMonitors: Array<{ monitorId: string; name: string; count: number }>;
}

export interface Service {
  id: string;
  name: string;
  description: string;
  escalationPolicyId: string | null;
  maintenanceUntil: string | null;
  createdAt: string;
}

export interface ServiceListItem extends Service {
  policyName: string | null;
  inMaintenance: boolean;
  openAlerts: { triggered: number; acknowledged: number };
  monitorCount: number;
}

export type IntegrationType = 'generic' | 'alertmanager' | 'grafana' | 'pagerduty' | 'cloudwatch' | 'azure-monitor' | 'gcp-monitoring' | 'datadog' | 'sentry' | 'newrelic';

export interface IntegrationKey {
  id: string;
  serviceId: string;
  name: string;
  type: IntegrationType;
  token: string | null;
  url: string | null;
  createdAt: string;
}

export interface ServiceDetail extends Service {
  inMaintenance: boolean;
  policy: { id: string; name: string } | null;
  integrationKeys: IntegrationKey[];
  recentAlerts: Alert[];
  monitors: Array<{ id: string; name: string; type: MonitorType; status: MonitorStatus; enabled: boolean }>;
}

export interface PolicyTarget {
  type: EscalationTargetType;
  id: string;
  name: string;
}

export interface PolicyStep {
  id: string;
  position: number;
  delayMinutes: number;
  targets: PolicyTarget[];
}

export interface EscalationPolicy {
  id: string;
  name: string;
  description: string;
  repeat: number;
  createdAt: string;
  steps: PolicyStep[];
  services: Array<{ id: string; name: string }>;
}

export interface Schedule {
  id: string;
  name: string;
  description: string;
  timezone: string;
  layers: ScheduleLayer[];
  createdAt: string;
  updatedAt: string;
  onCall: Array<{ id: string; name: string }>;
}

export interface ScheduleOverride {
  id: string;
  scheduleId: string;
  type: OverrideType;
  userId: string;
  replacesUserId: string | null;
  startAt: string;
  endAt: string;
  note: string;
  createdAt: string;
  userName: string | null;
  replacesUserName: string | null;
}

export interface ScheduleDetail extends Schedule {
  overrides: ScheduleOverride[];
  participants: Array<{ id: string; name: string }>;
}

export interface Shift {
  userId: string;
  name: string;
  start: string;
  end: string;
}

export interface ShiftsResponse {
  from: string;
  to: string;
  layers: Array<{ layerId: string; name: string; shifts: Shift[] }>;
  final: Shift[];
}

export interface OnCallEntry {
  scheduleId: string;
  scheduleName: string;
  timezone: string;
  users: Array<{ id: string; name: string }>;
  until: string | null;
  next: { userId: string; name: string; start: string } | null;
}

export interface Channel {
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
}

export interface ContactMethod {
  id: string;
  userId: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  enabled: boolean;
  statusUpdates: boolean;
  /** Set once it was proven to reach the person: a code for phone and email, a successful test otherwise. */
  verifiedAt: string | null;
  verification: 'verified' | 'unverified' | 'not_required';
  /** What the workspace must connect before this can deliver; null when it is ready. */
  issue: string | null;
  createdAt: string;
}

export interface NotificationRule {
  id: string;
  userId: string;
  contactMethodId: string;
  delayMinutes: number;
  createdAt: string;
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  role: Role;
  userId: string;
  userName: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export type MaintenanceStrategy = 'manual' | 'once' | 'recurring';

export interface MaintenanceWindow {
  id: string;
  title: string;
  description: string;
  monitorIds: string[];
  strategy: MaintenanceStrategy;
  startsAt: string | null;
  endsAt: string | null;
  cron: string | null;
  durationMinutes: number | null;
  timezone: string;
  active: boolean;
  createdAt: string;
  inEffect: boolean;
  activeUntil: string | null;
  nextStart: string | null;
}

export interface SloStatus {
  sli: number | null;
  good: number;
  total: number;
  budgetRemaining: number | null;
  burnRate1h: number | null;
  burnRate5m: number | null;
  burnRate6h: number | null;
}

export interface Slo {
  id: string;
  name: string;
  description: string;
  monitorIds: string[];
  target: number;
  windowDays: number;
  serviceId: string | null;
  burnAlert: boolean;
  createdAt: string;
  status: SloStatus;
  pageBurnRate: number;
}

export interface SloDetail extends Slo {
  series: Array<{ day: string; total: number; up: number; sli: number | null; budgetRemaining: number }>;
  monitors: Array<{ id: string; name: string; status: MonitorStatus }>;
}

export interface IncidentUpdate {
  id: string;
  status: IncidentStatus;
  message: string;
  createdAt: string;
  author?: string | null;
}

export interface Incident {
  id: string;
  statusPageId: string | null;
  title: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  componentIds: string[];
  alertId: number | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  updates: IncidentUpdate[];
}

export interface StatusPage {
  id: string;
  slug: string;
  title: string;
  description: string;
  published: boolean;
  components: StatusComponent[];
  footer: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  openIncidents: number;
}

export interface StatusPageDetail extends StatusPage {
  incidents: Incident[];
}

export type PublicState = 'operational' | 'degraded' | 'partial_outage' | 'major_outage' | 'maintenance' | 'unknown';

export interface PublicIncident {
  id: string;
  title: string;
  status: IncidentStatus;
  impact: IncidentImpact;
  componentIds?: string[];
  createdAt: string;
  updatedAt?: string;
  resolvedAt: string | null;
  updates: Array<{ id?: string; status: IncidentStatus; message: string; createdAt: string }>;
}

export interface PublicMaintenance {
  id: string;
  title: string;
  description: string;
  status: 'in_progress' | 'scheduled';
  startsAt: string | null;
  endsAt: string | null;
  componentIds: string[];
}

export interface PublicStatusPage {
  slug: string;
  title: string;
  description: string;
  footer: string;
  overall: PublicState;
  components: Array<{
    id: string;
    name: string;
    description: string;
    status: PublicState;
    uptime: number | null;
    days: Array<{ day: string; uptime: number | null; downChecks: number }>;
  }>;
  activeIncidents: PublicIncident[];
  recentIncidents: PublicIncident[];
  maintenance: PublicMaintenance[];
  generatedAt: string;
}

export interface Location {
  id: string;
  name: string;
  region: string;
  kind: string;
  lastSeenAt: string | null;
  version: string | null;
  createdAt: string;
  local: boolean;
  hasToken: boolean;
  online: boolean;
  queued: number;
  running: number;
  monitorCount: number;
  /** Databases, devices, paths and warehouses read from here. */
  reads: Array<{ kind: 'database' | 'device' | 'path' | 'warehouse' | 'certificate'; id: string; name: string }>;
}

export interface Overview {
  monitors: { total: number; up: number; down: number; degraded: number; pending: number; maintenance: number; paused: number };
  alerts: { triggered: number; acknowledged: number; open: number; bySeverity: Partial<Record<Severity, number>> };
  checks24h: { total: number; availability: number | null; avgLatencyMs: number | null };
  response30d: { alerts: number; mttaSeconds: number | null; mttrSeconds: number | null };
  incidents: { open: number };
  onCall: Array<{ scheduleId: string; scheduleName: string; users: Array<{ id: string; name: string }> }>;
  problems: Array<{ id: string; name: string; type: MonitorType; status: MonitorStatus; lastMessage: string | null; statusChangedAt: string }>;
  openAlerts: Array<Alert & { serviceName: string | null }>;
  recentEvents: Array<MonitorEvent & { monitorName: string | null; monitorType: MonitorType | null }>;
}

export interface Settings {
  organization?: import('@shared/hosting').Organization;
  general: { orgName?: string | null };
  smtp: { host?: string; port?: number; secure?: boolean; user?: string; pass?: string; from?: string };
  /** `builtIn` is Opsvorn's own mail service, for hosted organizations. */
  email: { ready: boolean; builtIn: { sent: number; limit: number; active: boolean } | null };
  twilio: { accountSid?: string; authToken?: string; fromNumber?: string };
  baseUrl: string;
  twilioWebhooks: { sms: string; voice: string };
}

export interface SystemInfo {
  version: string;
  node: string;
  startedAt: string;
  db: string;
  leader: boolean;
  engineRunning: boolean;
  baseUrl: string;
  location: { id: string; name: string };
  retentionDays: number;
  scheduler: { running: number; waiting: number; browsersRunning: number };
  runnerQueue: { queued: number; leased: number };
  counts: { monitors: number; users: number; services: number; checkResults: number; pendingNotifications: number };
  memory: { rssMb: number };
}

export interface AuditEntry {
  id: number;
  userId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: string;
  userName: string | null;
  userEmail: string | null;
}
