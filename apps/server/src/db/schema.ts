import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  json,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { deliveryConfig, monitorConfig, settingValue } from '../lib/stored-secrets';
import type { ComponentExtras, StatusPageOptions, StatusPageSubscriptions, StatusPageTheme } from '../shared/statuspages';
import type {
  CheckDetails,
  EscalationTarget,
  ScheduleLayer,
  StatusComponent,
} from '../shared/types';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();
const jsonObj = <T>(name: string) => jsonb(name).$type<T>().notNull().default(sql`'{}'::jsonb`);
const jsonArr = <T>(name: string) => jsonb(name).$type<T[]>().notNull().default(sql`'[]'::jsonb`);
const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });

// ---------------------------------------------------------------- identity

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash'),
  role: text('role').notNull().default('responder'),
  timezone: text('timezone').notNull().default('UTC'),
  createdAt: createdAt(),
  /** 'human' or 'service' (service accounts never sign in; they own API keys). */
  kind: text('kind').notNull().default('human'),
  /** Where the account came from: 'local', 'sso' (just-in-time) or 'scim'. */
  source: text('source').notNull().default('local'),
  description: text('description').notNull().default(''),
  /** Deactivated members keep their history but cannot sign in or use API keys. */
  deactivatedAt: ts('deactivated_at'),
  /** ID in the identity provider (SCIM externalId). */
  externalId: text('external_id'),
  /** Custom role (platform section); `role` then holds the matching built-in access level. */
  customRoleId: uuid('custom_role_id').references(() => customRoles.id, { onDelete: 'set null' }),
  lastLoginAt: ts('last_login_at'),
});

export const apiKeys = pgTable(
  'api_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    keyHash: text('key_hash').notNull().unique(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('admin'),
    lastUsedAt: ts('last_used_at'),
    createdAt: createdAt(),
    /** Permission subset; null = everything the role allows. */
    scopes: jsonb('scopes').$type<string[] | null>(),
    /** Team keys can only change resources their team owns; deleting the team revokes them. */
    teamId: uuid('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    expiresAt: ts('expires_at'),
    /** CIDR blocks the key may be used from (empty = anywhere). */
    ipAllowlist: jsonArr<string>('ip_allowlist'),
    lastUsedIp: text('last_used_ip'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** After a rotation the previous secret keeps working until `previousExpiresAt`. */
    previousKeyHash: text('previous_key_hash'),
    previousExpiresAt: ts('previous_expires_at'),
    rotatedAt: ts('rotated_at'),
  },
  (t) => [index('api_keys_previous_hash_idx').on(t.previousKeyHash)],
);

export const contactMethods = pgTable('contact_methods', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  type: text('type').notNull(),
  config: deliveryConfig('config').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  enabled: boolean('enabled').notNull().default(true),
  statusUpdates: boolean('status_updates').notNull().default(false),
  /**
   * When this method was proven to reach the person: a 6-digit code for SMS, voice and email (which page
   * only when verified), a successful test for everything else. Cleared when the destination changes.
   */
  verifiedAt: ts('verified_at'),
  createdAt: createdAt(),
});

export const notificationRules = pgTable('notification_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  contactMethodId: uuid('contact_method_id')
    .notNull()
    .references(() => contactMethods.id, { onDelete: 'cascade' }),
  delayMinutes: integer('delay_minutes').notNull().default(0),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------- routing

export const channels = pgTable('channels', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  config: deliveryConfig('config').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: createdAt(),
});

export const escalationPolicies = pgTable('escalation_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  repeat: integer('repeat').notNull().default(0),
  createdAt: createdAt(),
});

export const escalationSteps = pgTable(
  'escalation_steps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    policyId: uuid('policy_id')
      .notNull()
      .references(() => escalationPolicies.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    delayMinutes: integer('delay_minutes').notNull().default(15),
    targets: jsonArr<EscalationTarget>('targets'),
  },
  (t) => [index('escalation_steps_policy_idx').on(t.policyId, t.position)],
);

export const services = pgTable('services', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  escalationPolicyId: uuid('escalation_policy_id').references(() => escalationPolicies.id, { onDelete: 'set null' }),
  maintenanceUntil: ts('maintenance_until'),
  createdAt: createdAt(),
});

export const integrationKeys = pgTable('integration_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  serviceId: uuid('service_id')
    .notNull()
    .references(() => services.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  type: text('type').notNull(),
  token: text('token').notNull().unique(),
  createdAt: createdAt(),
});

export const schedules = pgTable('schedules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  timezone: text('timezone').notNull().default('UTC'),
  layers: jsonArr<ScheduleLayer>('layers'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  // On-call (team oncall): ownership, handoff/coverage delivery, holidays and Slack sync.
  ownerIds: jsonArr<string>('owner_ids'),
  team: text('team'),
  channelIds: jsonArr<string>('channel_ids'),
  handoffReports: boolean('handoff_reports').notNull().default(true),
  coverageAlerts: boolean('coverage_alerts').notNull().default(true),
  holidayCalendar: text('holiday_calendar'),
  slackUserGroupId: text('slack_user_group_id'),
});

export const scheduleOverrides = pgTable(
  'schedule_overrides',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => schedules.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    replacesUserId: uuid('replaces_user_id').references(() => users.id, { onDelete: 'cascade' }),
    startAt: ts('start_at').notNull(),
    endAt: ts('end_at').notNull(),
    note: text('note').notNull().default(''),
    createdAt: createdAt(),
    /** manual | drag | cover | swap | time_off (team oncall) */
    source: text('source').notNull().default('manual'),
    swapId: uuid('swap_id'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('schedule_overrides_sched_idx').on(t.scheduleId, t.endAt)],
);

// ---------------------------------------------------------------- monitoring

export const locations = pgTable('locations', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  region: text('region').notNull().default(''),
  kind: text('kind').notNull().default('private'),
  tokenHash: text('token_hash'),
  lastSeenAt: ts('last_seen_at'),
  version: text('version'),
  createdAt: createdAt(),
});

export const monitors = pgTable(
  'monitors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    type: text('type').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    intervalSeconds: integer('interval_seconds').notNull().default(60),
    timeoutMs: integer('timeout_ms').notNull().default(10000),
    config: monitorConfig('config').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    locations: jsonArr<string>('locations'),
    failureThreshold: integer('failure_threshold').notNull().default(2),
    recoveryThreshold: integer('recovery_threshold').notNull().default(1),
    minFailingLocations: integer('min_failing_locations').notNull().default(1),
    retryIntervalSeconds: integer('retry_interval_seconds'),
    degradedThresholdMs: integer('degraded_threshold_ms'),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    severity: text('severity').notNull().default('critical'),
    channelIds: jsonArr<string>('channel_ids'),
    renotifyMinutes: integer('renotify_minutes'),
    dependsOn: jsonArr<string>('depends_on'),
    tags: jsonArr<string>('tags'),
    runbookUrl: text('runbook_url'),
    autoResolve: boolean('auto_resolve').notNull().default(true),
    heartbeatToken: text('heartbeat_token').unique(),
    status: text('status').notNull().default('pending'),
    statusChangedAt: ts('status_changed_at').notNull().defaultNow(),
    lastCheckAt: ts('last_check_at'),
    lastLatencyMs: integer('last_latency_ms'),
    lastMessage: text('last_message'),
    lastNotifiedAt: ts('last_notified_at'),
    lastHeartbeatAt: ts('last_heartbeat_at'),
    nextRunAt: ts('next_run_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('monitors_next_run_idx').on(t.enabled, t.nextRunAt)],
);

export const monitorLocationState = pgTable(
  'monitor_location_state',
  {
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    locationId: text('location_id').notNull(),
    status: text('status').notNull().default('pending'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    consecutiveSuccesses: integer('consecutive_successes').notNull().default(0),
    lastResultAt: ts('last_result_at'),
    lastLatencyMs: integer('last_latency_ms'),
    lastMessage: text('last_message'),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.locationId] })],
);

export const checkResults = pgTable(
  'check_results',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    locationId: text('location_id').notNull(),
    status: text('status').notNull(),
    latencyMs: integer('latency_ms').notNull().default(0),
    message: text('message').notNull().default(''),
    details: jsonb('details').$type<CheckDetails>(),
    artifact: text('artifact'),
    traceId: text('trace_id'),
    createdAt: createdAt(),
  },
  (t) => [index('check_results_monitor_time_idx').on(t.monitorId, t.createdAt)],
);

export const monitorDailyStats = pgTable(
  'monitor_daily_stats',
  {
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    total: integer('total').notNull().default(0),
    up: integer('up').notNull().default(0),
    down: integer('down').notNull().default(0),
    latencySum: doublePrecision('latency_sum').notNull().default(0),
    latencyMax: integer('latency_max').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.day] })],
);

export const monitorEvents = pgTable(
  'monitor_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    fromStatus: text('from_status').notNull(),
    toStatus: text('to_status').notNull(),
    message: text('message').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [index('monitor_events_monitor_idx').on(t.monitorId, t.createdAt)],
);

// ---------------------------------------------------------------- alerting

export const alerts = pgTable(
  'alerts',
  {
    id: serial('id').primaryKey(),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    monitorId: uuid('monitor_id').references(() => monitors.id, { onDelete: 'set null' }),
    dedupKey: text('dedup_key').notNull(),
    summary: text('summary').notNull(),
    details: text('details').notNull().default(''),
    severity: text('severity').notNull().default('critical'),
    source: text('source').notNull().default('manual'),
    status: text('status').notNull().default('triggered'),
    escalationStep: integer('escalation_step').notNull().default(0),
    escalationLoops: integer('escalation_loops').notNull().default(0),
    nextEscalationAt: ts('next_escalation_at'),
    acknowledgedBy: uuid('acknowledged_by').references(() => users.id, { onDelete: 'set null' }),
    acknowledgedAt: ts('acknowledged_at'),
    resolvedBy: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: ts('resolved_at'),
    dedupCount: integer('dedup_count').notNull().default(0),
    lastEventAt: ts('last_event_at').notNull().defaultNow(),
    meta: jsonObj<Record<string, unknown>>('meta'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('alerts_open_dedup_idx').on(t.serviceId, t.dedupKey).where(sql`status <> 'resolved'`),
    index('alerts_escalation_idx').on(t.status, t.nextEscalationAt),
    index('alerts_created_idx').on(t.createdAt),
  ],
);

export const alertLogs = pgTable(
  'alert_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    alertId: integer('alert_id')
      .notNull()
      .references(() => alerts.id, { onDelete: 'cascade' }),
    event: text('event').notNull(),
    message: text('message').notNull().default(''),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    meta: jsonb('meta').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index('alert_logs_alert_idx').on(t.alertId, t.createdAt)],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind').notNull(),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'cascade' }),
    monitorId: uuid('monitor_id').references(() => monitors.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    contactMethodId: uuid('contact_method_id').references(() => contactMethods.id, { onDelete: 'cascade' }),
    channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'cascade' }),
    payload: jsonb('payload').$type<Record<string, unknown>>(),
    scheduledAt: ts('scheduled_at').notNull().defaultNow(),
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    sentAt: ts('sent_at'),
    createdAt: createdAt(),
  },
  (t) => [index('notifications_pending_idx').on(t.status, t.scheduledAt), index('notifications_alert_idx').on(t.alertId)],
);

// ---------------------------------------------------------------- reliability features

export const maintenanceWindows = pgTable('maintenance_windows', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  monitorIds: jsonArr<string>('monitor_ids'),
  strategy: text('strategy').notNull().default('once'),
  startsAt: ts('starts_at'),
  endsAt: ts('ends_at'),
  cron: text('cron'),
  durationMinutes: integer('duration_minutes'),
  timezone: text('timezone').notNull().default('UTC'),
  active: boolean('active').notNull().default(true),
  createdAt: createdAt(),
});

export const slos = pgTable('slos', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  monitorIds: jsonArr<string>('monitor_ids'),
  target: doublePrecision('target').notNull().default(99.9),
  windowDays: integer('window_days').notNull().default(30),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  burnAlert: boolean('burn_alert').notNull().default(false),
  createdAt: createdAt(),
  // SLOs v2 (see src/slo): rows created before v2 keep the defaults and stay monitor SLOs.
  /** monitor | monitor_slice | ratio | time_slice */
  sliType: text('sli_type').notNull().default('monitor'),
  /** Type-specific SLI settings (queries, slice size, condition…). */
  sli: jsonObj<import('../shared/slo').SliSpec>('sli'),
  groupBy: jsonArr<string>('group_by'),
  groupLimit: integer('group_limit').notNull().default(20),
  /** rolling (windowDays) | calendar (calendarUnit in timezone) */
  windowType: text('window_type').notNull().default('rolling'),
  /** week | month | quarter */
  calendarUnit: text('calendar_unit'),
  timezone: text('timezone').notNull().default('UTC'),
  warningTarget: doublePrecision('warning_target'),
  tags: jsonArr<string>('tags'),
  team: text('team'),
  /** Burn-rate and budget alert policies; empty = the legacy fast-burn page when burnAlert is on. */
  alertPolicies: jsonArr<import('../shared/slo').SloAlertPolicy>('alert_policies'),
  budgetPolicies: jsonArr<import('../shared/slo').SloBudgetPolicy>('budget_policies'),
  enabled: boolean('enabled').notNull().default(true),
  /** Minute points are complete up to here (the live tick resumes from it). */
  pointsThrough: ts('points_through'),
  /** History before this instant still has to be backfilled (null = not started). */
  backfillCursor: ts('backfill_cursor'),
  backfilledAt: ts('backfilled_at'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const statusPages = pgTable('status_pages', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  published: boolean('published').notNull().default(true),
  components: jsonArr<StatusComponent & ComponentExtras>('components'),
  footer: text('footer').notNull().default(''),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  // Status pages area (see the statuspage section): access, custom domain, presentation, subscriptions.
  /** public | password | sso | ip */
  access: text('access').notNull().default('public'),
  accessPasswordHash: text('access_password_hash'),
  /** CIDRs or addresses allowed when access is ip. */
  ipAllowlist: jsonArr<string>('ip_allowlist'),
  customDomain: text('custom_domain').unique(),
  domainToken: text('domain_token'),
  /** none | pending | verified | failed */
  domainStatus: text('domain_status').notNull().default('none'),
  domainCheckedAt: ts('domain_checked_at'),
  domainVerifiedAt: ts('domain_verified_at'),
  domainError: text('domain_error'),
  /** When a verified domain's TXT record was first found missing; it keeps answering through a grace period. */
  domainLostAt: ts('domain_lost_at'),
  theme: jsonObj<StatusPageTheme>('theme'),
  locale: text('locale').notNull().default('en'),
  strings: jsonObj<Record<string, string>>('strings'),
  subscriptions: jsonObj<Partial<StatusPageSubscriptions>>('subscriptions'),
  options: jsonObj<Partial<StatusPageOptions>>('options'),
});

export const incidents = pgTable(
  'incidents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    statusPageId: uuid('status_page_id').references(() => statusPages.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    status: text('status').notNull().default('investigating'),
    impact: text('impact').notNull().default('minor'),
    componentIds: jsonArr<string>('component_ids'),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
    // Incident management (telemetry: incidents). createdAt doubles as the declaration time.
    number: serial('number').notNull(),
    severity: text('severity').notNull().default('unknown'),
    /** active | stable | resolved; null only on rows created before incident management (backfilled at startup). */
    state: text('state'),
    publicTitle: text('public_title'),
    summary: text('summary').notNull().default(''),
    rootCause: text('root_cause').notNull().default(''),
    customerImpact: boolean('customer_impact').notNull().default(false),
    impactScope: text('impact_scope').notNull().default(''),
    impactStartedAt: ts('impact_started_at'),
    impactEndedAt: ts('impact_ended_at'),
    serviceIds: jsonArr<string>('service_ids'),
    tags: jsonArr<string>('tags'),
    commanderId: uuid('commander_id').references(() => users.id, { onDelete: 'set null' }),
    roles: jsonObj<Record<string, string>>('roles'),
    detectedAt: ts('detected_at'),
    acknowledgedAt: ts('acknowledged_at'),
    stabilizedAt: ts('stabilized_at'),
    private: boolean('private').notNull().default(false),
  },
  (t) => [
    index('incidents_page_idx').on(t.statusPageId, t.createdAt),
    uniqueIndex('incidents_number_idx').on(t.number),
    index('incidents_state_idx').on(t.state, t.createdAt),
  ],
);

export const incidentUpdates = pgTable('incident_updates', {
  id: uuid('id').primaryKey().defaultRandom(),
  incidentId: uuid('incident_id')
    .notNull()
    .references(() => incidents.id, { onDelete: 'cascade' }),
  status: text('status').notNull(),
  message: text('message').notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id'),
    meta: jsonb('meta').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
    /** Request context: client IP, user agent and how the actor authenticated. */
    ip: text('ip'),
    userAgent: text('user_agent'),
    via: text('via'),
  },
  (t) => [index('audit_log_time_idx').on(t.createdAt)],
);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: settingValue('value').notNull(),
});

// ---------------------------------------------------------------- telemetry: incidents
// Incident management on top of `incidents` / `incident_updates` (public status-page updates).
// Custom roles and notification rules live in `settings` (keys incident_roles, incident_rules).

export const incidentTimeline = pgTable(
  'incident_timeline',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Insertion order, to keep entries written in the same millisecond in order. */
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    body: text('body').notNull().default(''),
    meta: jsonObj<Record<string, unknown>>('meta'),
    /** System entries are written by Opsvorn and can't be edited or deleted. */
    system: boolean('system').notNull().default(false),
    starred: boolean('starred').notNull().default(false),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    /** Idempotency key for entries mirrored from other sources (alert logs, rule firings). */
    key: text('key'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('incident_timeline_incident_idx').on(t.incidentId, t.createdAt),
    uniqueIndex('incident_timeline_key_idx').on(t.incidentId, t.key),
  ],
);

export const incidentTasks = pgTable(
  'incident_tasks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    /** Follow-ups are post-incident action items; they feed the postmortem. */
    followUp: boolean('follow_up').notNull().default(false),
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    dueAt: ts('due_at'),
    done: boolean('done').notNull().default(false),
    doneAt: ts('done_at'),
    doneBy: uuid('done_by').references(() => users.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('incident_tasks_incident_idx').on(t.incidentId, t.createdAt), index('incident_tasks_assignee_idx').on(t.assigneeId)],
);

export const incidentAlerts = pgTable(
  'incident_alerts',
  {
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    alertId: integer('alert_id')
      .notNull()
      .references(() => alerts.id, { onDelete: 'cascade' }),
    linkedBy: uuid('linked_by').references(() => users.id, { onDelete: 'set null' }),
    linkedAt: ts('linked_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.incidentId, t.alertId] }), index('incident_alerts_alert_idx').on(t.alertId)],
);

export const incidentMonitors = pgTable(
  'incident_monitors',
  {
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    linkedBy: uuid('linked_by').references(() => users.id, { onDelete: 'set null' }),
    linkedAt: ts('linked_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.incidentId, t.monitorId] }), index('incident_monitors_monitor_idx').on(t.monitorId)],
);

/** One row per page sent for an incident: an escalation policy or a single user, delivered as an alert. */
export const incidentResponders = pgTable(
  'incident_responders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    policyId: uuid('policy_id').references(() => escalationPolicies.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    message: text('message').notNull().default(''),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('incident_responders_incident_idx').on(t.incidentId), index('incident_responders_alert_idx').on(t.alertId)],
);

export const incidentPostmortems = pgTable('incident_postmortems', {
  incidentId: uuid('incident_id')
    .primaryKey()
    .references(() => incidents.id, { onDelete: 'cascade' }),
  content: text('content').notNull().default(''),
  /** draft | in_review | published */
  status: text('status').notNull().default('draft'),
  generatedAt: ts('generated_at'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ================================================================ telemetry
// Ownership while the telemetry platform is built in parallel: intake (ingest keys, scrape
// targets, usage), metrics (metric_*), logs (logs, log_pipelines), apm (spans, error_issues),
// query monitors (monitor_group_state), dashboards (dashboards), cloud integrations (cloud_accounts).

// ---------------------------------------------------------------- telemetry: intake

export const ingestKeys = pgTable('ingest_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  lastUsedAt: ts('last_used_at'),
  createdAt: createdAt(),
});

export const scrapeTargets = pgTable('scrape_targets', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  intervalSeconds: integer('interval_seconds').notNull().default(30),
  timeoutMs: integer('timeout_ms').notNull().default(10_000),
  /** Extra tags added to every scraped series. */
  tags: jsonObj<Record<string, string>>('tags'),
  /** Request headers (e.g. authorization); stored encrypted when sensitive. */
  headers: jsonObj<Record<string, string>>('headers'),
  metricPrefix: text('metric_prefix'),
  nextScrapeAt: ts('next_scrape_at'),
  lastScrapeAt: ts('last_scrape_at'),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  lastDurationMs: integer('last_duration_ms'),
  lastSampleCount: integer('last_sample_count'),
  createdAt: createdAt(),
});

/** Hourly ingest volume per signal and source, for the usage page. */
export const telemetryUsage = pgTable(
  'telemetry_usage',
  {
    hour: ts('hour').notNull(),
    signal: text('signal').notNull(),
    source: text('source').notNull(),
    /** Records received (decoded), including rejected ones. */
    count: bigint('count', { mode: 'number' }).notNull().default(0),
    /** Uncompressed payload bytes. */
    bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
    /** Records dropped as invalid or rejected by the store. */
    rejected: bigint('rejected', { mode: 'number' }).notNull().default(0),
    lastSeenAt: ts('last_seen_at'),
  },
  (t) => [primaryKey({ columns: [t.hour, t.signal, t.source] })],
);

// ---------------------------------------------------------------- telemetry: metrics

export const metricMetadata = pgTable('metric_metadata', {
  name: text('name').primaryKey(),
  /** gauge | count | rate | distribution */
  type: text('type').notNull().default('gauge'),
  unit: text('unit'),
  description: text('description'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const metricSeries = pgTable(
  'metric_series',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    name: text('name').notNull(),
    /** Hash of the name plus the canonical (sorted) tag set; identifies a series. */
    hash: text('hash').notNull().unique(),
    tags: jsonObj<Record<string, string>>('tags'),
    host: text('host'),
    createdAt: createdAt(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [index('metric_series_name_idx').on(t.name, t.lastSeenAt), index('metric_series_host_idx').on(t.host), index('metric_series_seen_idx').on(t.lastSeenAt)],
);

/**
 * Raw points, pre-aggregated into 10-second buckets (bucket start in `ts`). `count` is the number
 * of submissions (observations for distributions); `sum` their total, so avg = sum / count.
 */
export const metricPoints = pgTable(
  'metric_points',
  {
    seriesId: bigint('series_id', { mode: 'number' })
      .notNull()
      .references(() => metricSeries.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    count: bigint('count', { mode: 'number' }).notNull(),
    sum: doublePrecision('sum').notNull(),
    min: doublePrecision('min').notNull(),
    max: doublePrecision('max').notNull(),
    last: doublePrecision('last').notNull(),
    /** Distribution sketch: log-scale bin → observation count (see telemetry/metrics/sketch.ts). */
    bins: jsonb('bins').$type<Record<string, number>>(),
  },
  (t) => [primaryKey({ columns: [t.seriesId, t.ts] }), index('metric_points_ts_idx').on(t.ts)],
);

/** 5-minute rollups of metric_points (same columns), kept for longer. */
export const metricRollups = pgTable(
  'metric_rollups',
  {
    seriesId: bigint('series_id', { mode: 'number' })
      .notNull()
      .references(() => metricSeries.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    count: bigint('count', { mode: 'number' }).notNull(),
    sum: doublePrecision('sum').notNull(),
    min: doublePrecision('min').notNull(),
    max: doublePrecision('max').notNull(),
    last: doublePrecision('last').notNull(),
    bins: jsonb('bins').$type<Record<string, number>>(),
  },
  (t) => [primaryKey({ columns: [t.seriesId, t.ts] }), index('metric_rollups_ts_idx').on(t.ts)],
);

/** Rollup windows with new raw points, waiting to be (re)computed by the rollup loop. */
export const metricRollupQueue = pgTable('metric_rollup_queue', {
  bucket: ts('bucket').primaryKey(),
  markedAt: ts('marked_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------- telemetry: logs

export const logs = pgTable(
  'logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ts: ts('ts').notNull(),
    observedAt: ts('observed_at').notNull().defaultNow(),
    /** critical | error | warn | info | debug | trace */
    status: text('status').notNull().default('info'),
    service: text('service'),
    host: text('host'),
    source: text('source'),
    env: text('env'),
    message: text('message').notNull().default(''),
    attributes: jsonObj<Record<string, unknown>>('attributes'),
    tags: jsonObj<Record<string, string>>('tags'),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    /** Pattern fingerprint (message with variable parts masked), for log patterns. */
    fingerprint: text('fingerprint'),
    /**
     * Full-text index input. The second half re-tokenizes the message with URL and path separators
     * turned into spaces, so free text such as `9123` also matches inside `/api/orders/9123`.
     */
    search: tsvector('search').generatedAlwaysAs(sql`to_tsvector('simple', "message") || to_tsvector('simple', translate("message", '/?&=:#', '      '))`),
  },
  (t) => [
    // (ts, id) is the keyset used to page through search results in either direction. The trailing
    // status lets status histograms run as index-only scans (on Postgres, once the table is vacuumed).
    index('logs_ts_idx').on(t.ts, t.id, t.status),
    index('logs_service_ts_idx').on(t.service, t.ts, t.status),
    index('logs_host_ts_idx').on(t.host, t.ts),
    index('logs_trace_idx').on(t.traceId),
    // Few logs are the agent's, and its page would otherwise read through all of them.
    index('logs_workload_idx').on(t.ts).where(sql`source = 'workload'`),
    index('logs_fingerprint_ts_idx').on(t.fingerprint, t.ts),
    index('logs_search_idx').using('gin', t.search),
  ],
);

export const logPipelines = pgTable('log_pipelines', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** Search query selecting the logs this pipeline processes ('' = all). */
  filter: text('filter').notNull().default(''),
  position: integer('position').notNull().default(0),
  enabled: boolean('enabled').notNull().default(true),
  processors: jsonArr<Record<string, unknown>>('processors'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Saved Log Explorer views: a query plus list columns (shared by the whole team). */
export const logSavedViews = pgTable('log_saved_views', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  query: text('query').notNull().default(''),
  /** Extra list columns (tags or @attributes). */
  columns: jsonArr<string>('columns'),
  /** Relative time range such as "1h"; null keeps the explorer's current range. */
  timeRange: text('time_range'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------- telemetry: traces / APM

export const spans = pgTable(
  'spans',
  {
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    parentSpanId: text('parent_span_id'),
    service: text('service').notNull(),
    /** Operation name, e.g. "http.server.request" or "GET /cart". */
    name: text('name').notNull(),
    /** Datadog-style resource, e.g. "GET /users/{id}" or "SELECT users". */
    resource: text('resource').notNull(),
    /** internal | server | client | producer | consumer */
    kind: text('kind').notNull().default('internal'),
    /** Microsecond precision is preserved in Postgres; read it with extract(epoch from start_time). */
    startTime: ts('start_time').notNull(),
    durationMs: doublePrecision('duration_ms').notNull(),
    /** unset | ok | error */
    status: text('status').notNull().default('unset'),
    statusMessage: text('status_message'),
    /** True for service entry spans (root, server or consumer spans); RED metrics are computed from these. */
    isEntry: boolean('is_entry').notNull().default(false),
    env: text('env'),
    host: text('host'),
    version: text('version'),
    httpStatus: integer('http_status'),
    /** Downstream dependency for client spans (peer.service, db.system, server.address…). */
    peerService: text('peer_service'),
    attributes: jsonObj<Record<string, unknown>>('attributes'),
    resourceAttributes: jsonObj<Record<string, unknown>>('resource_attributes'),
    events: jsonArr<Record<string, unknown>>('events'),
    links: jsonArr<Record<string, unknown>>('links'),
    ingestedAt: ts('ingested_at').notNull().defaultNow(),
    /** Error-tracking fingerprint (error_issues.fingerprint) for spans that produced an issue occurrence. */
    errorFingerprint: text('error_fingerprint'),
    /** Adjusted count: how many spans this one stands for after upstream sampling (1-10,000). */
    weight: integer('weight').notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.traceId, t.spanId] }),
    index('spans_start_idx').on(t.startTime),
    index('spans_service_start_idx').on(t.service, t.startTime),
    index('spans_entry_idx').on(t.service, t.startTime).where(sql`is_entry`),
    // duration_ms is a key column so duration bounds (slowest requests) are checked inside the index.
    index('spans_resource_idx').on(t.service, t.resource, t.startTime, t.durationMs).where(sql`is_entry`),
    index('spans_error_idx').on(t.startTime).where(sql`status = 'error'`),
    index('spans_error_fp_idx').on(t.errorFingerprint, t.startTime).where(sql`error_fingerprint is not null`),
  ],
);

/**
 * Server/consumer spans whose parent was not in their write batch (typical when each service exports its
 * own spans). A background loop joins them with the parent span once it is stored, records the
 * cross-service dependency (apm_deps) and deletes the row; rows whose parent never arrives expire. Keeping
 * this outside `spans` keeps spans append-only (no updates, no dead tuples, no index churn).
 */
export const apmPendingLinks = pgTable(
  'apm_pending_links',
  {
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    parentSpanId: text('parent_span_id').notNull(),
    /** The child span fields the dependency needs, so resolving reads only the parent span. */
    service: text('service').notNull(),
    kind: text('kind').notNull(),
    peerService: text('peer_service'),
    status: text('status').notNull(),
    durationMs: doublePrecision('duration_ms').notNull(),
    env: text('env'),
    startTime: ts('start_time').notNull(),
    ingestedAt: ts('ingested_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.traceId, t.spanId] }), index('apm_pending_links_ingested_idx').on(t.ingestedAt)],
);

/** Error tracking: occurrences grouped by fingerprint. */
export const errorIssues = pgTable(
  'error_issues',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    fingerprint: text('fingerprint').notNull().unique(),
    service: text('service'),
    env: text('env'),
    errorType: text('error_type'),
    message: text('message'),
    /** Where it happened: top stack frame, resource or logger. */
    culprit: text('culprit'),
    /** open | resolved | ignored */
    status: text('status').notNull().default('open'),
    count: bigint('count', { mode: 'number' }).notNull().default(0),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    lastTraceId: text('last_trace_id'),
    sample: jsonObj<Record<string, unknown>>('sample'),
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: ts('resolved_at'),
    /** Resource (endpoint/operation) of the latest occurrence. */
    resource: text('resource'),
    /** Set when a resolved issue occurred again and was reopened (time of the latest regression). */
    regressedAt: ts('regressed_at'),
  },
  (t) => [index('error_issues_seen_idx').on(t.lastSeenAt)],
);

/** Error-tracking occurrences per issue, env and minute (kept independently of span retention). */
export const errorStats = pgTable(
  'error_stats',
  {
    fingerprint: text('fingerprint').notNull(),
    ts: ts('ts').notNull(),
    env: text('env').notNull().default(''),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.fingerprint, t.ts, t.env] }), index('error_stats_ts_idx').on(t.ts)],
);

/**
 * Trace metrics: RED buckets of service entry spans computed from 100% of ingested spans, independent of
 * span retention. Written at two resolutions (res = 60 and 3600 seconds) by writeSpans.
 */
export const apmStats = pgTable(
  'apm_stats',
  {
    /** Bucket size in seconds: 60 or 3600. */
    res: integer('res').notNull(),
    ts: ts('ts').notNull(),
    service: text('service').notNull(),
    env: text('env').notNull().default(''),
    version: text('version').notNull().default(''),
    resource: text('resource').notNull(),
    hits: integer('hits').notNull().default(0),
    errors: integer('errors').notNull().default(0),
    /** Duration sum / min / max in milliseconds. */
    durSum: doublePrecision('dur_sum').notNull().default(0),
    durMin: doublePrecision('dur_min').notNull().default(0),
    durMax: doublePrecision('dur_max').notNull().default(0),
    http2xx: integer('http_2xx').notNull().default(0),
    http3xx: integer('http_3xx').notNull().default(0),
    http4xx: integer('http_4xx').notNull().default(0),
    http5xx: integer('http_5xx').notNull().default(0),
    /** Latency sketch: log-linear bin index → count (see telemetry/traces/sketch.ts). */
    hist: jsonObj<Record<string, number>>('hist'),
  },
  (t) => [
    primaryKey({ columns: [t.res, t.service, t.ts, t.env, t.resource, t.version] }),
    index('apm_stats_ts_idx').on(t.res, t.ts),
  ],
);

/** Dependency stats between services (and inferred peers such as databases or external APIs). */
export const apmDeps = pgTable(
  'apm_deps',
  {
    res: integer('res').notNull(),
    ts: ts('ts').notNull(),
    caller: text('caller').notNull(),
    env: text('env').notNull().default(''),
    callee: text('callee').notNull(),
    /** peer (client/producer span → peer name) | call (client → server) | async (producer → consumer) | direct */
    kind: text('kind').notNull(),
    /** For call/async edges: the peer name the client/producer span addressed ('' when unknown). */
    peer: text('peer').notNull().default(''),
    /** service | db | cache | queue | http | rpc | external */
    calleeType: text('callee_type').notNull().default('service'),
    calls: integer('calls').notNull().default(0),
    errors: integer('errors').notNull().default(0),
    durSum: doublePrecision('dur_sum').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.res, t.ts, t.caller, t.env, t.callee, t.kind, t.peer] })],
);

/** Service catalog entries (one per service and env) maintained by writeSpans. */
export const apmServices = pgTable(
  'apm_services',
  {
    service: text('service').notNull(),
    env: text('env').notNull().default(''),
    /** web | rpc | queue | db | cache | custom — inferred from the service's spans. */
    type: text('type').notNull().default('custom'),
    language: text('language'),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.service, t.env] })],
);

/** Deployed versions per service (first/last seen drive deploy markers). */
export const apmVersions = pgTable(
  'apm_versions',
  {
    service: text('service').notNull(),
    env: text('env').notNull().default(''),
    version: text('version').notNull(),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.service, t.env, t.version] })],
);

// ---------------------------------------------------------------- telemetry: query monitors

/** Per-group state of a query monitor (metric, log, APM…); groupKey "*" when not grouped. */
export const monitorGroupState = pgTable(
  'monitor_group_state',
  {
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    groupKey: text('group_key').notNull(),
    group: jsonObj<Record<string, string>>('group'),
    /** Display label: the group's tags ("host:web-1"), or an error issue's title. */
    label: text('label').notNull().default(''),
    /** ok | warn | alert | no_data */
    status: text('status').notNull().default('ok'),
    /** Why the group is in its state when not from its value, e.g. "no data". */
    reason: text('reason'),
    value: doublePrecision('value'),
    since: ts('since').notNull().defaultNow(),
    lastEvaluatedAt: ts('last_evaluated_at'),
    /** Last evaluation whose window had data for the group (no-data timers and removal count from it). */
    lastDataAt: ts('last_data_at'),
    /** When the current episode's group alert was opened (multi alert); cleared when the group recovers. */
    lastNotifiedAt: ts('last_notified_at'),
    /** alert | warn: level of that alert, so a later escalation still pages after a manual resolve. */
    notifiedLevel: text('notified_level'),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.groupKey] })],
);

// ---------------------------------------------------------------- telemetry: dashboards

export const dashboards = pgTable('dashboards', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  tags: jsonArr<string>('tags'),
  /** Widgets and their grid positions (shape owned by the dashboards area). */
  widgets: jsonArr<Record<string, unknown>>('widgets'),
  /** Template variables such as $env or $service. */
  variables: jsonArr<Record<string, unknown>>('variables'),
  /** Default relative time range, e.g. "1h". */
  defaultRange: text('default_range').notNull().default('1h'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Widgets saved under one name, shown by every dashboard group that uses them. */
export const powerpacks = pgTable('powerpacks', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  tags: jsonArr<string>('tags'),
  /** What each group fills in for itself (same shape as dashboard variables). */
  variables: jsonArr<Record<string, unknown>>('variables'),
  widgets: jsonArr<Record<string, unknown>>('widgets'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------- telemetry: cloud accounts
// Shared by the cloud integration areas (aws, gcp-azure): one row per connected account,
// project or subscription. Each area reads and writes only its own provider's rows.

export const cloudAccounts = pgTable(
  'cloud_accounts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** aws | gcp | azure (matches the Cloud tab provider id). */
    provider: text('provider').notNull(),
    name: text('name').notNull(),
    /** Provider-side id: AWS account id, GCP project id, Azure subscription id. */
    externalId: text('external_id'),
    enabled: boolean('enabled').notNull().default(true),
    /** Non-secret settings (regions, namespaces, metric filters, poll interval…), shape owned by the provider area. */
    config: jsonObj<Record<string, unknown>>('config'),
    /** Credentials as JSON sealed with sealValue (telemetry/intake/secrets.ts); never returned by the API. */
    secrets: text('secrets'),
    /** Tags added to everything collected through this account. */
    tags: jsonObj<Record<string, string>>('tags'),
    /** pending | ok | error | disabled */
    status: text('status').notNull().default('pending'),
    lastError: text('last_error'),
    lastPolledAt: ts('last_polled_at'),
    lastDataAt: ts('last_data_at'),
    nextPollAt: ts('next_poll_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('cloud_accounts_provider_idx').on(t.provider)],
);

// ---------------------------------------------------------------- telemetry: infrastructure

/**
 * Host inventory. Rows are upserted by recordHosts (telemetry/hosts/store.ts) from the Opsvorn agent
 * (runners), the server's own collector, discovery from metric series and the intake pipelines.
 */
export const hosts = pgTable(
  'hosts',
  {
    /** Host name as reported (at most 255 characters). */
    name: text('name').primaryKey(),
    tags: jsonObj<Record<string, string>>('tags'),
    meta: jsonObj<import('../shared/infrastructure').HostMeta>('meta'),
    /** Where the host is known from: opsvorn-agent, server, metrics, otlp, datadog-agent, logs, spans. */
    sources: text('sources').array().notNull().default(sql`'{}'::text[]`),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    /** Last report from an agent running on the host (null for hosts only seen in telemetry). */
    lastReportAt: ts('last_report_at'),
    mutedUntil: ts('muted_until'),
    mutedReason: text('muted_reason'),
  },
  (t) => [index('hosts_last_seen_idx').on(t.lastSeenAt)],
);

// ---------------------------------------------------------------- telemetry: rum

/** A browser application sending Real User Monitoring events with a public client token. */
export const rumApps = pgTable('rum_apps', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  service: text('service').notNull(),
  env: text('env').notNull().default('prod'),
  /** Public, write-only browser token (`vrc_…`) embedded in the page. */
  clientToken: text('client_token').notNull().unique(),
  /** Origins allowed to send events (`https://shop.example.com`, `https://*.example.com`); empty = any. */
  allowedOrigins: jsonArr<string>('allowed_origins'),
  /** API origins that receive a `traceparent` header (pre-filled in the setup snippet). */
  traceOrigins: jsonArr<string>('trace_origins'),
  /** Percentage of browser sessions kept (0-100). */
  sessionSampleRate: doublePrecision('session_sample_rate').notNull().default(100),
  /** Normalized view routes used as metric tag values (bounded; later routes are tagged "other"). */
  viewRoutes: jsonArr<string>('view_routes'),
  lastEventAt: ts('last_event_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** One browser session (identified by the SDK's session id), with counters and device context. */
export const rumSessions = pgTable(
  'rum_sessions',
  {
    id: text('id').notNull(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    startedAt: ts('started_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    service: text('service'),
    env: text('env'),
    version: text('version'),
    userId: text('user_id'),
    userName: text('user_name'),
    userEmail: text('user_email'),
    browser: text('browser'),
    browserVersion: text('browser_version'),
    os: text('os'),
    osVersion: text('os_version'),
    /** desktop | mobile | tablet | bot | other */
    device: text('device'),
    /** ISO country code from a CDN header; the client IP is never stored. */
    country: text('country'),
    synthetic: boolean('synthetic').notNull().default(false),
    viewCount: integer('view_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    actionCount: integer('action_count').notNull().default(0),
    frustrationCount: integer('frustration_count').notNull().default(0),
    resourceCount: integer('resource_count').notNull().default(0),
    longTaskCount: integer('long_task_count').notNull().default(0),
    firstUrl: text('first_url'),
    lastUrl: text('last_url'),
    /** Latest global context set with OpsvornRum.setGlobalContext. */
    context: jsonObj<Record<string, unknown>>('context'),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.appId] }),
    index('rum_sessions_app_started_idx').on(t.appId, t.startedAt),
    index('rum_sessions_started_idx').on(t.startedAt),
    index('rum_sessions_seen_idx').on(t.lastSeenAt),
  ],
);

/**
 * Views, actions, errors, resources and long tasks. A view row is updated in place while the view
 * is active (vitals arrive as they become final); every other event is append-only.
 */
export const rumEvents = pgTable(
  'rum_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    viewId: text('view_id'),
    /** view | action | error | resource | long_task */
    type: text('type').notNull(),
    /**
     * view: initial_load | route_change; action: click | custom; error: source | network | console |
     * custom; resource: fetch | xhr | document | script | css | image | font | media | other.
     */
    kind: text('kind'),
    ts: ts('ts').notNull(),
    /** View name, action target, error message, or `METHOD /normalized/path` for API calls. */
    name: text('name'),
    url: text('url'),
    /** Resource host (resources only). */
    host: text('host'),
    path: text('path'),
    /** Normalized route of the view the event belongs to (ids replaced by "?"). */
    route: text('route'),
    /** View time spent, resource / long task duration, or action duration. */
    durationMs: doublePrecision('duration_ms'),
    /** HTTP status of a resource or failed request. */
    status: integer('status'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    fingerprint: text('fingerprint'),
    traceId: text('trace_id'),
    /** rage_click, error_click (comma separated) on frustrated actions. */
    frustration: text('frustration'),
    env: text('env'),
    version: text('version'),
    browser: text('browser'),
    os: text('os'),
    device: text('device'),
    country: text('country'),
    synthetic: boolean('synthetic').notNull().default(false),
    loadingTimeMs: doublePrecision('loading_time_ms'),
    lcpMs: doublePrecision('lcp_ms'),
    fcpMs: doublePrecision('fcp_ms'),
    inpMs: doublePrecision('inp_ms'),
    ttfbMs: doublePrecision('ttfb_ms'),
    cls: doublePrecision('cls'),
    attributes: jsonObj<Record<string, unknown>>('attributes'),
  },
  (t) => [
    index('rum_events_app_type_ts_idx').on(t.appId, t.type, t.ts),
    index('rum_events_type_ts_idx').on(t.type, t.ts),
    index('rum_events_session_idx').on(t.appId, t.sessionId, t.ts),
    index('rum_events_fingerprint_idx').on(t.fingerprint, t.ts).where(sql`fingerprint is not null`),
    index('rum_events_trace_idx').on(t.traceId).where(sql`trace_id is not null`),
    uniqueIndex('rum_events_view_uniq').on(t.appId, t.viewId).where(sql`type = 'view'`),
  ],
);

/** Browser errors grouped by fingerprint (type + normalized message + top stack frame). */
export const rumErrorIssues = pgTable(
  'rum_error_issues',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    type: text('type').notNull().default('Error'),
    message: text('message').notNull().default(''),
    /** source | network | console | custom */
    source: text('source').notNull().default('source'),
    /** Top stack frame, e.g. `addToCart (app.js)`. */
    culprit: text('culprit'),
    /** open | resolved | ignored */
    status: text('status').notNull().default('open'),
    count: bigint('count', { mode: 'number' }).notNull().default(0),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    firstVersion: text('first_version'),
    lastVersion: text('last_version'),
    /** Latest occurrence: stack, url, browser… */
    sample: jsonObj<Record<string, unknown>>('sample'),
    resolvedAt: ts('resolved_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('rum_error_issues_fp_idx').on(t.appId, t.fingerprint),
    index('rum_error_issues_seen_idx').on(t.lastSeenAt),
  ],
);

// ---------------------------------------------------------------- telemetry: insights
// Change events, service ownership and Watchdog-style insights (telemetry/insights).

/** Change events (deployments, config changes, feature flags…): chart markers and change correlation. */
export const changeEvents = pgTable(
  'change_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ts: ts('ts').notNull(),
    /** deployment | config | feature_flag | infrastructure | alert | custom */
    kind: text('kind').notNull().default('custom'),
    title: text('title').notNull(),
    /** Markdown body. */
    text: text('text').notNull().default(''),
    service: text('service'),
    env: text('env'),
    version: text('version'),
    tags: jsonObj<Record<string, string>>('tags'),
    /** api | apm | dogstatsd | manual, or the sender's source_type_name (lowercased). */
    source: text('source').notNull().default('api'),
    url: text('url'),
    author: text('author'),
    aggregationKey: text('aggregation_key'),
    /** info | success | warning | error */
    alertType: text('alert_type').notNull().default('info'),
    /** normal | low */
    priority: text('priority').notNull().default('normal'),
    host: text('host'),
    /** Other Datadog fields (related_event_id, device_name…). */
    meta: jsonObj<Record<string, unknown>>('meta'),
    /** Idempotency key (automatic deployment events); null for posted events. */
    dedupKey: text('dedup_key'),
    createdAt: createdAt(),
  },
  (t) => [
    index('change_events_ts_idx').on(t.ts),
    index('change_events_service_ts_idx').on(t.service, t.ts),
    uniqueIndex('change_events_dedup_idx').on(t.dedupKey),
  ],
);

/** Ownership and metadata of a telemetry service (keyed by the service name seen in traces, logs and metrics). */
export const serviceDefinitions = pgTable(
  'service_definitions',
  {
    service: text('service').primaryKey(),
    displayName: text('display_name'),
    description: text('description').notNull().default(''),
    team: text('team'),
    /** critical | high | medium | low */
    tier: text('tier'),
    /** e.g. production, beta, experimental, deprecated */
    lifecycle: text('lifecycle'),
    /** On-call service paged for this telemetry service. */
    oncallServiceId: uuid('oncall_service_id').references(() => services.id, { onDelete: 'set null' }),
    runbookUrl: text('runbook_url'),
    repoUrl: text('repo_url'),
    docsUrl: text('docs_url'),
    chatChannel: text('chat_channel'),
    links: jsonArr<{ name: string; url: string; type: string }>('links'),
    contacts: jsonArr<{ type: string; contact: string; name?: string }>('contacts'),
    tags: jsonArr<string>('tags'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('service_definitions_oncall_idx').on(t.oncallServiceId)],
);

/** Anomalies found by the insights loop (one active row per dedupe key). */
export const insights = pgTable(
  'insights',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Stable dedupe key, e.g. "error_rate:checkout:prod". */
    key: text('key').notNull(),
    /** error_rate | latency | throughput | error_issue | log_errors | log_pattern | deployment */
    kind: text('kind').notNull(),
    /** open | resolved | dismissed (what people see; see `active` for the detector's view). */
    status: text('status').notNull().default('open'),
    /** The detector still sees the anomaly (or has not yet seen it end). */
    active: boolean('active').notNull().default(true),
    severity: text('severity').notNull().default('warning'),
    service: text('service'),
    env: text('env'),
    resource: text('resource'),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    /** Estimated start of the anomaly. */
    startedAt: ts('started_at').notNull(),
    detectedAt: ts('detected_at').notNull(),
    /** Last run that still saw the anomaly. */
    lastSeenAt: ts('last_seen_at').notNull(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
    observed: doublePrecision('observed'),
    expected: doublePrecision('expected'),
    peak: doublePrecision('peak'),
    /** percent | ms | rps | count */
    unit: text('unit'),
    /** Kind-specific details (version, issue, pattern, top endpoints…). */
    details: jsonObj<Record<string, unknown>>('details'),
    /** Observed series and expected band (bounded). */
    evidence: jsonObj<Record<string, unknown>>('evidence'),
    /** Root cause: dimension analysis, cause chain and correlated changes. */
    causes: jsonObj<Record<string, unknown>>('causes'),
    /** Other insights of the same story. */
    related: jsonArr<Record<string, unknown>>('related'),
    /** Root insight of the story this insight belongs to (its own id for roots). */
    storyId: uuid('story_id'),
    /** useful | not_useful */
    feedback: text('feedback'),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    activity: jsonArr<Record<string, unknown>>('activity'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('insights_active_key_idx').on(t.key).where(sql`active`),
    index('insights_started_idx').on(t.startedAt),
    index('insights_service_idx').on(t.service, t.startedAt),
    index('insights_story_idx').on(t.storyId),
    index('insights_updated_idx').on(t.updatedAt),
  ],
);

/** Paging rules for insights. */
export const insightRules = pgTable('insight_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** Service glob ("*" for every service). */
  service: text('service').notNull().default('*'),
  /** Null for every env. */
  env: text('env'),
  /** Insight kinds; empty for every kind. */
  kinds: jsonArr<string>('kinds'),
  minSeverity: text('min_severity').notNull().default('high'),
  /** owner: the on-call service from the service definition; service: `oncallServiceId`. */
  target: text('target').notNull().default('owner'),
  /** Paged for target "service", and for "owner" when the service has no owner. */
  oncallServiceId: uuid('oncall_service_id').references(() => services.id, { onDelete: 'cascade' }),
  lastTriggeredAt: ts('last_triggered_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Muted services: their insights are still recorded but hidden by default and never paged. */
export const insightMutes = pgTable('insight_mutes', {
  id: uuid('id').primaryKey().defaultRandom(),
  service: text('service').notNull(),
  /** Null for every env. */
  env: text('env'),
  /** Insight kinds; empty for every kind. */
  kinds: jsonArr<string>('kinds'),
  reason: text('reason').notNull().default(''),
  /** Null mutes until unmuted. */
  until: ts('until'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------- telemetry: llm

/**
 * LLM spans (model calls, embeddings, tools, retrieval, agent and workflow steps) extracted from APM
 * spans at ingest. Token counts and cost are only set for model calls (kind llm / embedding); message
 * content lives in llm_span_content and the previews here are short and already redacted.
 */
export const llmSpans = pgTable(
  'llm_spans',
  {
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    parentSpanId: text('parent_span_id'),
    /** APM service; mlApp is the LLM application (the ml_app attribute, else the service). */
    service: text('service').notNull(),
    mlApp: text('ml_app').notNull(),
    env: text('env'),
    /** llm | embedding | retrieval | reranker | tool | agent | workflow | task | chain | guardrail | evaluator */
    kind: text('kind').notNull(),
    /** chat, text_completion, embeddings, execute_tool, invoke_agent… as reported, else derived from kind. */
    operation: text('operation'),
    name: text('name').notNull(),
    provider: text('provider'),
    requestModel: text('request_model'),
    responseModel: text('response_model'),
    /** Normalized model used for pricing and grouping (response model, else request model). */
    model: text('model'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    cacheReadTokens: integer('cache_read_tokens'),
    cacheWriteTokens: integer('cache_write_tokens'),
    reasoningTokens: integer('reasoning_tokens'),
    totalTokens: integer('total_tokens'),
    costUsd: doublePrecision('cost_usd'),
    /** price (llm_model_prices) | reported (by the instrumentation); null when no price is known. */
    costSource: text('cost_source'),
    priceId: uuid('price_id'),
    durationMs: doublePrecision('duration_ms').notNull(),
    /** Time to first token for streamed responses. */
    ttftMs: doublePrecision('ttft_ms'),
    startTime: ts('start_time').notNull(),
    /** ok | error */
    status: text('status').notNull(),
    errorType: text('error_type'),
    errorMessage: text('error_message'),
    finishReason: text('finish_reason'),
    sessionId: text('session_id'),
    userId: text('user_id'),
    toolName: text('tool_name'),
    /** Prompt template fingerprint (see docs/telemetry/llm.md). */
    templateId: text('template_id'),
    templateName: text('template_name'),
    templateVersion: text('template_version'),
    inputPreview: text('input_preview'),
    outputPreview: text('output_preview'),
    /** Built-in evaluation flags (error, refusal, pii…); details per flag in checks. */
    flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
    checks: jsonObj<Record<string, unknown>>('checks'),
    /** Request parameters (temperature, max_tokens…) and user metadata under "metadata". */
    params: jsonObj<Record<string, unknown>>('params'),
    /** otel | openllmetry | openinference */
    convention: text('convention').notNull(),
    ingestedAt: ts('ingested_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.traceId, t.spanId] }),
    index('llm_spans_start_idx').on(t.startTime),
    index('llm_spans_app_start_idx').on(t.mlApp, t.startTime),
    index('llm_spans_model_start_idx').on(t.model, t.startTime),
    index('llm_spans_session_idx').on(t.sessionId, t.startTime).where(sql`session_id is not null`),
    index('llm_spans_template_idx').on(t.templateId, t.startTime).where(sql`template_id is not null`),
    index('llm_spans_ingested_idx').on(t.ingestedAt),
  ],
);

/** Bounded, redacted message content of an LLM span (absent when content capture is off). */
export const llmSpanContent = pgTable(
  'llm_span_content',
  {
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    startTime: ts('start_time').notNull(),
    /** LlmMessage[] (shared/llm.ts) */
    input: jsonb('input').$type<unknown[]>(),
    output: jsonb('output').$type<unknown[]>(),
    /** System instructions, tool definitions, retrieved documents, template and variables. */
    extra: jsonObj<Record<string, unknown>>('extra'),
    /** Content was cut to the configured size limit. */
    truncated: boolean('truncated').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.traceId, t.spanId] }), index('llm_span_content_start_idx').on(t.startTime)],
);

/**
 * One row per trace containing LLM spans (an "interaction"), maintained incrementally by span
 * batches: counters are added, the time range widened and the root (earliest LLM span) replaced when
 * an earlier span arrives.
 */
export const llmTraces = pgTable(
  'llm_traces',
  {
    traceId: text('trace_id').primaryKey(),
    rootSpanId: text('root_span_id').notNull(),
    rootDurationMs: doublePrecision('root_duration_ms').notNull(),
    mlApp: text('ml_app').notNull(),
    service: text('service').notNull(),
    env: text('env'),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    /** Status of the root span: ok | error */
    status: text('status').notNull(),
    startTime: ts('start_time').notNull(),
    endTime: ts('end_time').notNull(),
    durationMs: doublePrecision('duration_ms').notNull(),
    spanCount: integer('span_count').notNull(),
    llmCalls: integer('llm_calls').notNull(),
    errorCount: integer('error_count').notNull(),
    inputTokens: bigint('input_tokens', { mode: 'number' }).notNull(),
    outputTokens: bigint('output_tokens', { mode: 'number' }).notNull(),
    totalTokens: bigint('total_tokens', { mode: 'number' }).notNull(),
    costUsd: doublePrecision('cost_usd').notNull(),
    /** Model calls that reported token usage but whose model has no known price. */
    unpricedCalls: integer('unpriced_calls').notNull(),
    models: text('models').array().notNull().default(sql`'{}'::text[]`),
    flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
    sessionId: text('session_id'),
    userId: text('user_id'),
    /** Input of the earliest span that has one; output of the latest-ending span that has one. */
    inputPreview: text('input_preview'),
    inputSpanId: text('input_span_id'),
    inputAt: ts('input_at'),
    outputPreview: text('output_preview'),
    outputSpanId: text('output_span_id'),
    outputAt: ts('output_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('llm_traces_start_idx').on(t.startTime),
    index('llm_traces_app_start_idx').on(t.mlApp, t.startTime),
    index('llm_traces_session_idx').on(t.sessionId, t.startTime).where(sql`session_id is not null`),
  ],
);

/**
 * Model prices (USD per million tokens). Seeded with editable defaults; the most specific match wins
 * (priority, provider-specific over any provider, exact over pattern, longer pattern, newest).
 */
export const llmModelPrices = pgTable(
  'llm_model_prices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Provider (openai, anthropic…); '' matches any provider. */
    provider: text('provider').notNull().default(''),
    /** Model name or glob (`*` wildcard), matched case-insensitively against the normalized model. */
    pattern: text('pattern').notNull(),
    priority: integer('priority').notNull().default(0),
    inputPerMtok: doublePrecision('input_per_mtok').notNull(),
    outputPerMtok: doublePrecision('output_per_mtok').notNull().default(0),
    /** Price of cache reads; null = the input price. */
    cachedInputPerMtok: doublePrecision('cached_input_per_mtok'),
    /** Price of cache writes; null = the input price. */
    cacheWritePerMtok: doublePrecision('cache_write_per_mtok'),
    isDefault: boolean('is_default').notNull().default(false),
    notes: text('notes').notNull().default(''),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('llm_model_prices_key').on(t.provider, t.pattern)],
);

/** Custom evaluations submitted through the API, latest value per (span, label). */
export const llmEvaluations = pgTable(
  'llm_evaluations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    label: text('label').notNull(),
    /** score | categorical | boolean */
    metricType: text('metric_type').notNull(),
    scoreValue: doublePrecision('score_value'),
    categoricalValue: text('categorical_value'),
    booleanValue: boolean('boolean_value'),
    tags: jsonObj<Record<string, string>>('tags'),
    /** Who submitted it: ingest key or user name. */
    source: text('source').notNull().default(''),
    timestamp: ts('timestamp').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('llm_evaluations_key').on(t.traceId, t.spanId, t.label),
    index('llm_evaluations_ts_idx').on(t.timestamp),
    index('llm_evaluations_label_ts_idx').on(t.label, t.timestamp),
  ],
);

// ---------------------------------------------------------------- telemetry: sampling

/**
 * Ingestion sampling rules (Ingestion control), served to tracers and SDKs as Datadog
 * `rate_by_service` and Jaeger remote sampling strategies. The most specific matching rule wins,
 * then the lowest priority.
 */
export const samplingRules = pgTable(
  'sampling_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Service name or glob (`*`, `?`). */
    service: text('service').notNull(),
    /** Environment or glob; `*` matches any environment. */
    env: text('env').notNull().default('*'),
    /** Optional operation (span name) glob; null = the whole service. */
    operation: text('operation'),
    /** fixed | adaptive */
    mode: text('mode').notNull().default('fixed'),
    /** fixed mode: probability in [0, 1]. */
    sampleRate: doublePrecision('sample_rate'),
    /** adaptive mode: kept traces per second per matching service and environment. */
    targetTps: doublePrecision('target_tps'),
    priority: integer('priority').notNull().default(0),
    enabled: boolean('enabled').notNull().default(true),
    description: text('description').notNull().default(''),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('sampling_rules_priority_idx').on(t.priority)],
);

/** Global sampling settings (a single row, id 'global'). */
export const samplingSettings = pgTable('sampling_settings', {
  id: text('id').primaryKey(),
  /** Adaptive target (kept traces per second) for services no rule matches; null keeps everything. */
  defaultTargetTps: doublePrecision('default_target_tps'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Adaptive sampling rates recomputed by the leader from the observed traffic. */
export const samplingRates = pgTable(
  'sampling_rates',
  {
    service: text('service').notNull(),
    env: text('env').notNull(),
    rate: doublePrecision('rate').notNull(),
    targetTps: doublePrecision('target_tps').notNull(),
    /** Estimated (weighted) traces per second before sampling when the rate was computed. */
    observedTps: doublePrecision('observed_tps').notNull(),
    ruleId: uuid('rule_id').references(() => samplingRules.id, { onDelete: 'cascade' }),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('sampling_rates_key').on(t.service, t.env)],
);

/** Spans received per minute, service, environment and sampling mechanism (Ingestion control). */
export const samplingStats = pgTable(
  'sampling_stats',
  {
    ts: ts('ts').notNull(),
    service: text('service').notNull(),
    env: text('env').notNull(),
    /** opsvorn | otel | jaeger | datadog | none */
    mechanism: text('mechanism').notNull(),
    spans: doublePrecision('spans').notNull().default(0),
    keptSpans: doublePrecision('kept_spans').notNull().default(0),
    /** Sum of adjusted counts: the spans there were before sampling. */
    estSpans: doublePrecision('est_spans').notNull().default(0),
    traces: doublePrecision('traces').notNull().default(0),
    keptTraces: doublePrecision('kept_traces').notNull().default(0),
    estTraces: doublePrecision('est_traces').notNull().default(0),
    bytes: doublePrecision('bytes').notNull().default(0),
  },
  (t) => [uniqueIndex('sampling_stats_key').on(t.ts, t.service, t.env, t.mechanism), index('sampling_stats_ts_idx').on(t.ts)],
);

// ---------------------------------------------------------------- telemetry: shippers

/**
 * Log drains from hosting platforms (Heroku, Vercel, Netlify, Cloudflare Logpush). Each drain has
 * its own URL token (only the SHA-256 is stored) and optional sealed secrets (signing secret,
 * verification token, JWS secret). See telemetry/shippers/drains.
 */
export const platformDrains = pgTable(
  'platform_drains',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** heroku | vercel | netlify | cloudflare */
    platform: text('platform').notNull(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    /** Sealed JSON object of secrets (intake/secrets.ts). */
    secrets: text('secrets'),
    config: jsonObj<import('../shared/drains').DrainConfig>('config'),
    enabled: boolean('enabled').notNull().default(true),
    /** pending | active | error */
    status: text('status').notNull().default('pending'),
    lastError: text('last_error'),
    lastReceivedAt: ts('last_received_at'),
    stats: jsonObj<import('../shared/drains').DrainStats>('stats'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('platform_drains_platform_idx').on(t.platform)],
);

// ================================================================ team sections
// One section per team building in parallel: add your tables directly under your own marker line
// and never edit another section, so that merges stay clean.

// ---------------------------------------------------------------- telemetry: devtools
// Webhook integrations (GitHub, GitLab, CI/CD and flag tools), their deliveries, and what they
// produce: commits, pull requests, deployments (DORA), releases, flag changes and CI runs.
type DevtoolsConfigT = import('../shared/devtools').DevtoolsIntegrationConfig;
type DevtoolsProducedT = import('../shared/devtools').DevtoolsProduced;
type LeadTimeBreakdownT = import('../shared/devtools').LeadTimeBreakdown;
type CiStepT = import('../shared/devtools').CiStep;

export const devtoolsIntegrations = pgTable('devtools_integrations', {
  id: uuid('id').primaryKey().defaultRandom(),
  provider: text('provider').notNull(),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(),
  /** Sealed webhook secret (null: the provider cannot sign, or none was given). */
  secret: text('secret'),
  secretSource: text('secret_source').notNull().default('none'),
  config: jsonObj<DevtoolsConfigT>('config'),
  enabled: boolean('enabled').notNull().default(true),
  lastReceivedAt: ts('last_received_at'),
  lastError: text('last_error'),
  lastErrorAt: ts('last_error_at'),
  acceptedCount: integer('accepted_count').notNull().default(0),
  ignoredCount: integer('ignored_count').notNull().default(0),
  rejectedCount: integer('rejected_count').notNull().default(0),
  duplicateCount: integer('duplicate_count').notNull().default(0),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const devtoolsDeliveries = pgTable(
  'devtools_deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    integrationId: uuid('integration_id')
      .notNull()
      .references(() => devtoolsIntegrations.id, { onDelete: 'cascade' }),
    receivedAt: ts('received_at').notNull().defaultNow(),
    event: text('event').notNull(),
    deliveryId: text('delivery_id'),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    status: integer('status').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    bytes: integer('bytes').notNull().default(0),
    produced: jsonObj<DevtoolsProducedT>('produced'),
  },
  (t) => [index('devtools_deliveries_integration_idx').on(t.integrationId, t.id)],
);

/** Delivery ids seen in the last day, so provider retries are not processed twice. */
export const devtoolsDeliveryIds = pgTable(
  'devtools_delivery_ids',
  {
    integrationId: uuid('integration_id')
      .notNull()
      .references(() => devtoolsIntegrations.id, { onDelete: 'cascade' }),
    deliveryId: text('delivery_id').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.integrationId, t.deliveryId] }), index('devtools_delivery_ids_received_idx').on(t.receivedAt)],
);

export const devtoolsCommits = pgTable(
  'devtools_commits',
  {
    repo: text('repo').notNull(),
    sha: text('sha').notNull(),
    message: text('message').notNull().default(''),
    author: text('author'),
    authoredAt: ts('authored_at'),
    committedAt: ts('committed_at'),
    pushedAt: ts('pushed_at'),
    branch: text('branch'),
    /** When the commit reached the default branch. */
    landedAt: ts('landed_at'),
    prNumber: integer('pr_number'),
    url: text('url'),
    /** Paths the commit added, modified or removed (GitHub and GitLab pushes list them). */
    files: jsonArr<string>('files'),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.sha] }),
    index('devtools_commits_landed_idx').on(t.repo, t.landedAt),
    index('devtools_commits_branch_idx').on(t.repo, t.branch, t.pushedAt),
  ],
);

export const devtoolsPullRequests = pgTable(
  'devtools_pull_requests',
  {
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    provider: text('provider').notNull(),
    title: text('title').notNull().default(''),
    author: text('author'),
    url: text('url'),
    state: text('state').notNull().default('open'),
    openedAt: ts('opened_at'),
    mergedAt: ts('merged_at'),
    closedAt: ts('closed_at'),
    firstCommitAt: ts('first_commit_at'),
    mergeSha: text('merge_sha'),
    headSha: text('head_sha'),
    headBranch: text('head_branch'),
    baseBranch: text('base_branch'),
    labels: jsonArr<string>('labels'),
    commitCount: integer('commit_count'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.repo, t.number] }),
    index('devtools_prs_merged_idx').on(t.repo, t.mergedAt),
    index('devtools_prs_merge_sha_idx').on(t.repo, t.mergeSha),
  ],
);

export const devtoolsDeployments = pgTable(
  'devtools_deployments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Telemetry service (null: the repository is not mapped to a service yet). */
    service: text('service'),
    env: text('env').notNull(),
    version: text('version'),
    repo: text('repo'),
    repoUrl: text('repo_url'),
    sha: text('sha'),
    ref: text('ref'),
    provider: text('provider').notNull(),
    providers: jsonArr<string>('providers'),
    integrationId: uuid('integration_id').references(() => devtoolsIntegrations.id, { onDelete: 'set null' }),
    externalIds: jsonArr<string>('external_ids'),
    startedAt: ts('started_at').notNull(),
    finishedAt: ts('finished_at'),
    status: text('status').notNull(),
    statusAt: ts('status_at').notNull(),
    url: text('url'),
    author: text('author'),
    description: text('description'),
    labels: jsonArr<string>('labels'),
    previousId: uuid('previous_id'),
    commitCount: integer('commit_count').notNull().default(0),
    prCount: integer('pr_count').notNull().default(0),
    leadTimeMs: bigint('lead_time_ms', { mode: 'number' }),
    leadTime: jsonb('lead_time').$type<LeadTimeBreakdownT>(),
    failed: boolean('failed').notNull().default(false),
    failureReason: text('failure_reason'),
    failureDetail: text('failure_detail'),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    recoveredAt: ts('recovered_at'),
    recoveryMs: bigint('recovery_ms', { mode: 'number' }),
    rollback: boolean('rollback').notNull().default(false),
    rollbackOfId: uuid('rollback_of_id'),
    meta: jsonObj<Record<string, unknown>>('meta'),
    /** Full dedup key of the change event currently recorded for this deployment. */
    eventKey: text('event_key'),
    /** DORA metrics already emitted for this deployment (deploy, lead_time, failure, recovery). */
    emitted: jsonArr<string>('emitted'),
    alertCheckedAt: ts('alert_checked_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('devtools_deployments_started_idx').on(t.startedAt),
    index('devtools_deployments_service_idx').on(t.service, t.env, t.startedAt),
    index('devtools_deployments_repo_idx').on(t.repo, t.env, t.startedAt),
  ],
);

/** Pull requests and direct commits a deployment shipped, with their lead time stages. */
export const devtoolsDeploymentChanges = pgTable(
  'devtools_deployment_changes',
  {
    deploymentId: uuid('deployment_id')
      .notNull()
      .references(() => devtoolsDeployments.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull().default(''),
    author: text('author'),
    url: text('url'),
    sha: text('sha'),
    prNumber: integer('pr_number'),
    firstCommitAt: ts('first_commit_at'),
    openedAt: ts('opened_at'),
    mergedAt: ts('merged_at'),
    codingMs: bigint('coding_ms', { mode: 'number' }).notNull().default(0),
    reviewMs: bigint('review_ms', { mode: 'number' }).notNull().default(0),
    waitingMs: bigint('waiting_ms', { mode: 'number' }).notNull().default(0),
    deployingMs: bigint('deploying_ms', { mode: 'number' }).notNull().default(0),
    leadTimeMs: bigint('lead_time_ms', { mode: 'number' }).notNull().default(0),
    deployedAt: ts('deployed_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.deploymentId, t.key] }), index('devtools_deployment_changes_deployed_idx').on(t.deployedAt)],
);

export const devtoolsFlagChanges = pgTable(
  'devtools_flag_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    integrationId: uuid('integration_id').references(() => devtoolsIntegrations.id, { onDelete: 'set null' }),
    provider: text('provider').notNull(),
    externalId: text('external_id').notNull(),
    ts: ts('ts').notNull(),
    kind: text('kind').notNull().default('feature_flag'),
    project: text('project'),
    flagKey: text('flag_key').notNull(),
    flagName: text('flag_name'),
    env: text('env'),
    service: text('service'),
    action: text('action').notNull(),
    summary: text('summary').notNull(),
    author: text('author'),
    url: text('url'),
    enabled: boolean('enabled'),
    tags: jsonArr<string>('tags'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('devtools_flag_changes_external_idx').on(t.provider, t.externalId),
    index('devtools_flag_changes_ts_idx').on(t.ts),
    index('devtools_flag_changes_service_idx').on(t.service, t.ts),
  ],
);

export const devtoolsReleases = pgTable(
  'devtools_releases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    repo: text('repo').notNull(),
    tag: text('tag').notNull(),
    name: text('name'),
    service: text('service'),
    sha: text('sha'),
    url: text('url'),
    author: text('author'),
    publishedAt: ts('published_at').notNull(),
    prerelease: boolean('prerelease').notNull().default(false),
  },
  (t) => [uniqueIndex('devtools_releases_repo_tag_idx').on(t.repo, t.tag), index('devtools_releases_published_idx').on(t.publishedAt)],
);

export const ciPipelineRuns = pgTable(
  'ci_pipeline_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    integrationId: uuid('integration_id').references(() => devtoolsIntegrations.id, { onDelete: 'set null' }),
    repo: text('repo').notNull(),
    repoUrl: text('repo_url'),
    pipeline: text('pipeline').notNull(),
    runId: text('run_id').notNull(),
    attempt: integer('attempt').notNull().default(1),
    number: integer('number'),
    branch: text('branch'),
    tag: text('tag'),
    sha: text('sha'),
    trigger: text('trigger'),
    status: text('status').notNull(),
    queuedAt: ts('queued_at').notNull(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    durationMs: bigint('duration_ms', { mode: 'number' }),
    queueMs: bigint('queue_ms', { mode: 'number' }),
    url: text('url'),
    author: text('author'),
    commitMessage: text('commit_message'),
    prNumber: integer('pr_number'),
    defaultBranch: boolean('default_branch'),
    traceId: text('trace_id'),
    traceWrittenAt: ts('trace_written_at'),
    metricsEmitted: boolean('metrics_emitted').notNull().default(false),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('ci_pipeline_runs_key_idx').on(t.provider, t.repo, t.runId, t.attempt),
    index('ci_pipeline_runs_pipeline_idx').on(t.repo, t.pipeline, t.queuedAt),
    index('ci_pipeline_runs_queued_idx').on(t.queuedAt),
  ],
);

export const ciJobs = pgTable(
  'ci_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pipelineRunId: uuid('pipeline_run_id')
      .notNull()
      .references(() => ciPipelineRuns.id, { onDelete: 'cascade' }),
    externalId: text('external_id').notNull(),
    name: text('name').notNull(),
    stage: text('stage'),
    status: text('status').notNull(),
    queuedAt: ts('queued_at'),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    durationMs: bigint('duration_ms', { mode: 'number' }),
    queueMs: bigint('queue_ms', { mode: 'number' }),
    runner: text('runner'),
    url: text('url'),
    steps: jsonArr<CiStepT>('steps'),
    failureReason: text('failure_reason'),
    allowFailure: boolean('allow_failure').notNull().default(false),
    metricsEmitted: boolean('metrics_emitted').notNull().default(false),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('ci_jobs_key_idx').on(t.pipelineRunId, t.externalId)],
);

export const ciTests = pgTable(
  'ci_tests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repo: text('repo').notNull(),
    suite: text('suite').notNull(),
    name: text('name').notNull(),
    file: text('file'),
    service: text('service'),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    lastStatus: text('last_status').notNull(),
    runs: integer('runs').notNull().default(0),
    failures: integer('failures').notNull().default(0),
    flakes: integer('flakes').notNull().default(0),
    failureRate: doublePrecision('failure_rate').notNull().default(0),
    flakeRate: doublePrecision('flake_rate').notNull().default(0),
    avgDurationMs: doublePrecision('avg_duration_ms'),
    flakySince: ts('flaky_since'),
    lastFlakeAt: ts('last_flake_at'),
    quarantined: boolean('quarantined').notNull().default(false),
  },
  (t) => [uniqueIndex('ci_tests_key_idx').on(t.repo, t.suite, t.name), index('ci_tests_flaky_idx').on(t.repo, t.lastFlakeAt)],
);

export const ciTestRuns = pgTable(
  'ci_test_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    testId: uuid('test_id')
      .notNull()
      .references(() => ciTests.id, { onDelete: 'cascade' }),
    pipelineRunId: uuid('pipeline_run_id').references(() => ciPipelineRuns.id, { onDelete: 'cascade' }),
    jobId: uuid('job_id').references(() => ciJobs.id, { onDelete: 'set null' }),
    repo: text('repo').notNull(),
    ts: ts('ts').notNull(),
    status: text('status').notNull(),
    durationMs: doublePrecision('duration_ms'),
    errorType: text('error_type'),
    error: text('error'),
    sha: text('sha'),
    branch: text('branch'),
    flaky: boolean('flaky').notNull().default(false),
  },
  (t) => [
    index('ci_test_runs_test_ts_idx').on(t.testId, t.ts),
    index('ci_test_runs_test_sha_idx').on(t.testId, t.sha),
    index('ci_test_runs_repo_ts_idx').on(t.repo, t.ts),
    index('ci_test_runs_run_idx').on(t.pipelineRunId),
    index('ci_test_runs_sha_idx').on(t.sha),
  ],
);


// ---------------------------------------------------------------- telemetry: profiling

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => 'bytea' });

/** One profile of one type: a pprof upload with cpu + wall + alloc samples becomes three rows. */
export const profiles = pgTable(
  'profiles',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** Rows decoded from the same upload share this id. */
    uploadId: uuid('upload_id').notNull(),
    service: text('service').notNull(),
    env: text('env').notNull().default(''),
    version: text('version').notNull().default(''),
    host: text('host').notNull().default(''),
    /** Language family: go, java, python, node, ruby, dotnet… ('' when unknown). */
    runtime: text('runtime').notNull().default(''),
    /** Normalized profile type: cpu, wall, alloc-space, inuse-space, lock-time… (shared/profiling.ts). */
    type: text('type').notNull(),
    /** Unit of the sample values: nanoseconds, bytes or count. */
    unit: text('unit').notNull(),
    /** Sampling period in the period type's unit (0 when unknown). */
    period: doublePrecision('period').notNull().default(0),
    start: ts('start').notNull(),
    durationMs: doublePrecision('duration_ms').notNull(),
    /** Sum of all sample values. */
    total: doublePrecision('total').notNull(),
    /** Distinct stacks in `data`. */
    stacks: integer('stacks').notNull(),
    /** pprof samples that contributed (before merging identical stacks). */
    samples: integer('samples').notNull(),
    tags: jsonObj<Record<string, string>>('tags'),
    /** Intake that received it: datadog | pyroscope | pprof | self. */
    source: text('source').notNull(),
    /** Size of the upload as received (bytes, before decompression). */
    sizeBytes: integer('size_bytes').notNull().default(0),
    /** (stack id, value) pairs encoded by telemetry/profiling/codec.ts. */
    data: bytea('data').notNull(),
    /** True once the profile's hour has been merged into profile_rollups. */
    rolledUp: boolean('rolled_up').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index('profiles_service_type_start_idx').on(t.service, t.type, t.start),
    index('profiles_start_idx').on(t.start),
    index('profiles_upload_idx').on(t.uploadId),
    index('profiles_pending_rollup_idx').on(t.start).where(sql`not rolled_up`),
  ],
);

/** Hourly merge of profiles per (service, type, env, version, host): keeps long ranges fast. */
export const profileRollups = pgTable(
  'profile_rollups',
  {
    service: text('service').notNull(),
    type: text('type').notNull(),
    bucket: ts('bucket').notNull(),
    env: text('env').notNull().default(''),
    version: text('version').notNull().default(''),
    host: text('host').notNull().default(''),
    unit: text('unit').notNull(),
    /** Profiles merged into this row. */
    profiles: integer('profiles').notNull(),
    total: doublePrecision('total').notNull(),
    durationMs: doublePrecision('duration_ms').notNull(),
    data: bytea('data').notNull(),
  },
  (t) => [primaryKey({ columns: [t.service, t.type, t.bucket, t.env, t.version, t.host] }), index('profile_rollups_bucket_idx').on(t.bucket)],
);

/** Deduplicated stack frames (function name + file + line). */
export const profileFrames = pgTable(
  'profile_frames',
  {
    id: serial('id').primaryKey(),
    hash: text('hash').notNull(),
    name: text('name').notNull(),
    file: text('file').notNull().default(''),
    line: integer('line').notNull().default(0),
    /** Last day (epoch days) an upload referenced the frame; old frames are garbage collected. */
    seenDay: integer('seen_day').notNull(),
  },
  (t) => [uniqueIndex('profile_frames_hash_idx').on(t.hash), index('profile_frames_seen_idx').on(t.seenDay)],
);

/** Deduplicated stacks: frame ids from the root to the leaf. */
export const profileStacks = pgTable(
  'profile_stacks',
  {
    id: serial('id').primaryKey(),
    hash: text('hash').notNull(),
    frames: integer('frames').array().notNull(),
    seenDay: integer('seen_day').notNull(),
  },
  (t) => [uniqueIndex('profile_stacks_hash_idx').on(t.hash), index('profile_stacks_seen_idx').on(t.seenDay)],
);

/** Samples carrying span labels (dd-trace "span id" / Pyroscope span_id) for code hotspots. */
export const profileSpanSamples = pgTable(
  'profile_span_samples',
  {
    profileId: bigint('profile_id', { mode: 'number' }).notNull(),
    service: text('service').notNull(),
    type: text('type').notNull(),
    ts: ts('ts').notNull(),
    /** Active span when sampled (16 hex chars, '' when only the local root is known). */
    spanId: text('span_id').notNull().default(''),
    /** Service entry span of the request (16 hex chars). */
    rootSpanId: text('root_span_id').notNull().default(''),
    /** Resource of the local root span ("trace endpoint"), e.g. "GET /cart". */
    endpoint: text('endpoint').notNull().default(''),
    total: doublePrecision('total').notNull(),
    data: bytea('data').notNull(),
  },
  (t) => [
    index('profile_span_samples_span_idx').on(t.spanId),
    index('profile_span_samples_root_idx').on(t.rootSpanId),
    index('profile_span_samples_endpoint_idx').on(t.service, t.endpoint, t.ts),
    index('profile_span_samples_profile_idx').on(t.profileId),
    index('profile_span_samples_ts_idx').on(t.ts),
  ],
);

// ---------------------------------------------------------------- telemetry: kubernetes

/**
 * Kubernetes objects of every monitored cluster (telemetry/kubernetes/store.ts), from k8sobjects
 * snapshots and watch events or derived from Kubernetes metrics. Deleted objects keep a
 * `deleted_at` for 24 hours ("recently terminated"), then are purged.
 */
export const k8sObjects = pgTable(
  'k8s_objects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cluster: text('cluster').notNull(),
    /** Node | Namespace | Pod | Deployment | ReplicaSet | StatefulSet | DaemonSet | Job | CronJob | Service | Ingress | PersistentVolumeClaim | HorizontalPodAutoscaler */
    kind: text('kind').notNull(),
    /** '' for cluster-scoped kinds. */
    namespace: text('namespace').notNull().default(''),
    name: text('name').notNull(),
    uid: text('uid'),
    resourceVersion: text('resource_version'),
    ownerKind: text('owner_kind'),
    ownerName: text('owner_name'),
    /** Resolved top-level owner (a pod's Deployment, a Job's CronJob); workloads point to themselves. */
    workloadKind: text('workload_kind'),
    workloadName: text('workload_name'),
    /** Pods: the node they run on; nodes: their own name. */
    node: text('node'),
    labels: jsonObj<Record<string, string>>('labels'),
    annotations: jsonObj<Record<string, string>>('annotations'),
    summary: jsonObj<import('../shared/kubernetes').K8sSummary>('summary'),
    specHash: text('spec_hash'),
    /** snapshot | watch | metrics */
    source: text('source').notNull(),
    status: text('status').notNull().default(''),
    /** critical | warning | ok | neutral */
    health: text('health').notNull().default('neutral'),
    restarts: integer('restarts').notNull().default(0),
    /** Restart counter 30-60 minutes ago and its time (recent restarts = restarts - restarts_base). */
    restartsBase: integer('restarts_base').notNull().default(0),
    restartsBaseAt: ts('restarts_base_at'),
    restartsMid: integer('restarts_mid'),
    restartsMidAt: ts('restarts_mid_at'),
    /** Latest usage from the metrics store: cores, working-set bytes, % of the memory limit. */
    cpuUsage: doublePrecision('cpu_usage'),
    memUsage: doublePrecision('mem_usage'),
    memLimitPct: doublePrecision('mem_limit_pct'),
    containerUsage: jsonb('container_usage').$type<Record<string, { cpu: number | null; memory: number | null }>>(),
    usageAt: ts('usage_at'),
    /** otel | datadog: naming scheme of the metrics seen for the object. */
    metricScheme: text('metric_scheme'),
    k8sCreatedAt: ts('k8s_created_at'),
    unhealthySince: ts('unhealthy_since'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    // Also serves listing by (cluster, kind, namespace).
    uniqueIndex('k8s_objects_key_idx').on(t.cluster, t.kind, t.namespace, t.name),
    index('k8s_objects_node_idx').on(t.cluster, t.node),
    index('k8s_objects_workload_idx').on(t.cluster, t.workloadKind, t.workloadName),
    index('k8s_objects_deleted_idx').on(t.deletedAt),
  ],
);

/** One row per Kubernetes cluster seen (clusters are otherwise implicit in k8s_objects.cluster). */
export const k8sClusters = pgTable('k8s_clusters', {
  name: text('name').primaryKey(),
  /** aws | gcp | azure | … (from node provider IDs and labels). */
  provider: text('provider'),
  /** eks | gke | aks | k3s | openshift | kind | … */
  distribution: text('distribution'),
  /** Kubernetes version (newest kubelet). */
  version: text('version'),
  collectorVersion: text('collector_version'),
  agentVersion: text('agent_version'),
  firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  meta: jsonObj<import('../shared/kubernetes').K8sClusterMeta>('meta'),
});

/**
 * Sanitized specs of the objects Kubernetes posture scanning reads (top-level workloads, RBAC,
 * service accounts, services, ingresses, network policies, namespaces), from the k8sobjects intake.
 * No status, no managed fields, env values redacted; Secrets and ConfigMaps are never stored.
 */
export const k8sManifests = pgTable(
  'k8s_manifests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    cluster: text('cluster').notNull(),
    kind: text('kind').notNull(),
    /** '' for cluster-scoped kinds. */
    namespace: text('namespace').notNull().default(''),
    name: text('name').notNull(),
    uid: text('uid'),
    object: jsonObj<Record<string, unknown>>('object'),
    hash: text('hash').notNull(),
    /** snapshot | watch */
    source: text('source').notNull(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [uniqueIndex('k8s_manifests_key_idx').on(t.cluster, t.kind, t.namespace, t.name), index('k8s_manifests_deleted_idx').on(t.deletedAt)],
);


// ---------------------------------------------------------------- paging
/** Event orchestration: global rules (serviceId null) run first, then the service's own rule set. */
export const pagingRules = pgTable(
  'paging_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    position: integer('position').notNull().default(0),
    enabled: boolean('enabled').notNull().default(true),
    matchMode: text('match_mode').notNull().default('all'),
    conditions: jsonArr<import('../shared/paging').RuleCondition>('conditions'),
    actions: jsonArr<import('../shared/paging').RuleAction>('actions'),
    continueAfter: boolean('continue_after').notNull().default(false),
    hits: integer('hits').notNull().default(0),
    lastMatchedAt: ts('last_matched_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('paging_rules_scope_idx').on(t.serviceId, t.position)],
);

export const pagingServiceSettings = pgTable('paging_service_settings', {
  serviceId: uuid('service_id')
    .primaryKey()
    .references(() => services.id, { onDelete: 'cascade' }),
  groupingMode: text('grouping_mode').notNull().default('off'),
  groupingWindowMinutes: integer('grouping_window_minutes').notNull().default(10),
  groupingFields: jsonArr<string>('grouping_fields'),
  urgency: text('urgency').notNull().default('high'),
  supportHours: jsonb('support_hours').$type<import('../shared/paging').SupportHours>(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Paging-side state of an alert: grouping parent, urgency, suppression and the deferred-paging clock. */
export const pagingAlertState = pgTable(
  'paging_alert_state',
  {
    alertId: integer('alert_id')
      .primaryKey()
      .references(() => alerts.id, { onDelete: 'cascade' }),
    parentAlertId: integer('parent_alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    groupKey: text('group_key'),
    urgency: text('urgency').notNull().default('high'),
    suppressed: boolean('suppressed').notNull().default(false),
    delayedUntil: ts('delayed_until'),
    quietUntil: ts('quiet_until'),
    quietNotifiedAt: ts('quiet_notified_at'),
    gatedAt: ts('gated_at'),
    createdAt: createdAt(),
  },
  (t) => [index('paging_alert_state_parent_idx').on(t.parentAlertId)],
);

/** Field mapping and recent samples for an inbound source (an integration key). */
export const pagingSources = pgTable('paging_sources', {
  integrationKeyId: uuid('integration_key_id')
    .primaryKey()
    .references(() => integrationKeys.id, { onDelete: 'cascade' }),
  preset: text('preset').notNull().default('custom'),
  mapping: jsonObj<import('../shared/paging').SourceMapping>('mapping'),
  samples: jsonArr<import('../shared/paging').InboundSample>('samples'),
  received: integer('received').notNull().default(0),
  lastReceivedAt: ts('last_received_at'),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const pagingVerifications = pgTable(
  'paging_verifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    contactMethodId: uuid('contact_method_id')
      .notNull()
      .references(() => contactMethods.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('paging_verifications_cm_idx').on(t.contactMethodId, t.createdAt)],
);

export const pagingCanaries = pgTable('paging_canaries', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  contactMethodId: uuid('contact_method_id').references(() => contactMethods.id, { onDelete: 'cascade' }),
  channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'cascade' }),
  intervalMinutes: integer('interval_minutes').notNull().default(60),
  timeoutSeconds: integer('timeout_seconds').notNull().default(300),
  /** `delivery`: the provider accepting the message counts; `confirm`: someone must click/reply. */
  confirm: text('confirm').notNull().default('delivery'),
  failureThreshold: integer('failure_threshold').notNull().default(2),
  enabled: boolean('enabled').notNull().default(true),
  lastRunAt: ts('last_run_at'),
  nextRunAt: ts('next_run_at'),
  lastStatus: text('last_status'),
  lastLatencyMs: integer('last_latency_ms'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

export const pagingCanaryRuns = pgTable(
  'paging_canary_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    canaryId: uuid('canary_id')
      .notNull()
      .references(() => pagingCanaries.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    status: text('status').notNull().default('pending'),
    startedAt: ts('started_at').notNull().defaultNow(),
    deliveredAt: ts('delivered_at'),
    confirmedAt: ts('confirmed_at'),
    deliveryMs: integer('delivery_ms'),
    confirmMs: integer('confirm_ms'),
    error: text('error'),
    notificationId: uuid('notification_id'),
  },
  (t) => [index('paging_canary_runs_canary_idx').on(t.canaryId, t.startedAt)],
);

/** One row per delivery attempt that a provider acknowledged, updated by status callbacks. */
export const pagingReceipts = pgTable(
  'paging_receipts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    notificationId: uuid('notification_id'),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'cascade' }),
    canaryRunId: uuid('canary_run_id').references(() => pagingCanaryRuns.id, { onDelete: 'cascade' }),
    contactMethodId: uuid('contact_method_id').references(() => contactMethods.id, { onDelete: 'set null' }),
    channelId: uuid('channel_id').references(() => channels.id, { onDelete: 'set null' }),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    provider: text('provider').notNull(),
    providerMessageId: text('provider_message_id'),
    status: text('status').notNull().default('sent'),
    detail: text('detail').notNull().default(''),
    fallbackAt: ts('fallback_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('paging_receipts_provider_idx').on(t.providerMessageId),
    index('paging_receipts_alert_idx').on(t.alertId),
    index('paging_receipts_notification_idx').on(t.notificationId),
  ],
);

/** Per-recipient SMS reply codes ("1a" acks the alert that was texted as code 1). */
export const pagingSmsCodes = pgTable(
  'paging_sms_codes',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    contactMethodId: uuid('contact_method_id')
      .notNull()
      .references(() => contactMethods.id, { onDelete: 'cascade' }),
    code: integer('code').notNull(),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'cascade' }),
    canaryRunId: uuid('canary_run_id').references(() => pagingCanaryRuns.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [index('paging_sms_codes_cm_idx').on(t.contactMethodId, t.code)],
);

/** Reply-to addresses on alert emails: replying "ack" or "resolve" acts as that user. */
export const pagingReplyTokens = pgTable('paging_reply_tokens', {
  token: text('token').primaryKey(),
  alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'cascade' }),
  canaryRunId: uuid('canary_run_id').references(() => pagingCanaryRuns.id, { onDelete: 'cascade' }),
  userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
  contactMethodId: uuid('contact_method_id').references(() => contactMethods.id, { onDelete: 'cascade' }),
  expiresAt: ts('expires_at').notNull(),
  createdAt: createdAt(),
});

/** External chat identities (Slack member ids) used to attribute interactive actions. */
export const pagingIdentities = pgTable(
  'paging_identities',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    externalId: text('external_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.provider] }), uniqueIndex('paging_identities_external_idx').on(t.provider, t.externalId)],
);

/** Live call routing: a phone number that pages a service and connects the caller to its on-call. */
export const pagingHotlines = pgTable('paging_hotlines', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  phone: text('phone').notNull().unique(),
  serviceId: uuid('service_id')
    .notNull()
    .references(() => services.id, { onDelete: 'cascade' }),
  greeting: text('greeting').notNull().default(''),
  connect: boolean('connect').notNull().default(true),
  enabled: boolean('enabled').notNull().default(true),
  calls: integer('calls').notNull().default(0),
  lastCallAt: ts('last_call_at'),
  createdAt: createdAt(),
});


// ---------------------------------------------------------------- oncall

/** Cover and swap requests between people in a rotation. Accepting one creates its overrides. */
export const oncallSwaps = pgTable(
  'oncall_swaps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => schedules.id, { onDelete: 'cascade' }),
    /** cover (someone takes my range) | swap (we trade two ranges) | offer (I take someone's range) */
    kind: text('kind').notNull(),
    /** requested | accepted | declined | expired | cancelled */
    status: text('status').notNull().default('requested'),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    startAt: ts('start_at').notNull(),
    endAt: ts('end_at').notNull(),
    /** Swaps only: the counterpart's range the requester takes in return. */
    counterStartAt: ts('counter_start_at'),
    counterEndAt: ts('counter_end_at'),
    /** Swaps (and direct cover asks): the one person asked. */
    targetUserId: uuid('target_user_id').references(() => users.id, { onDelete: 'set null' }),
    candidateIds: jsonArr<string>('candidate_ids'),
    declinedBy: jsonArr<string>('declined_by'),
    acceptedBy: uuid('accepted_by').references(() => users.id, { onDelete: 'set null' }),
    overrideIds: jsonArr<string>('override_ids'),
    note: text('note').notNull().default(''),
    expiresAt: ts('expires_at').notNull(),
    respondedAt: ts('responded_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('oncall_swaps_schedule_idx').on(t.scheduleId, t.status), index('oncall_swaps_status_idx').on(t.status, t.expiresAt)],
);

/** One report per shift change: what happened during the outgoing shift, for the incoming person. */
export const oncallHandoffs = pgTable(
  'oncall_handoffs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => schedules.id, { onDelete: 'cascade' }),
    boundaryAt: ts('boundary_at').notNull(),
    shiftStart: ts('shift_start').notNull(),
    outgoingIds: jsonArr<string>('outgoing_ids'),
    incomingIds: jsonArr<string>('incoming_ids'),
    /** draft (notes being written before the boundary) | delivered */
    status: text('status').notNull().default('draft'),
    notes: text('notes').notNull().default(''),
    notesBy: uuid('notes_by').references(() => users.id, { onDelete: 'set null' }),
    report: jsonObj<Record<string, unknown>>('report'),
    deliveredAt: ts('delivered_at'),
    deliveredTo: jsonArr<string>('delivered_to'),
    readAt: ts('read_at'),
    readBy: uuid('read_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('oncall_handoffs_boundary_idx').on(t.scheduleId, t.boundaryAt), index('oncall_handoffs_at_idx').on(t.boundaryAt)],
);

export const oncallTimeOff = pgTable(
  'oncall_time_off',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    startAt: ts('start_at').notNull(),
    endAt: ts('end_at').notNull(),
    note: text('note').notNull().default(''),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** When its proposed overrides or cover requests were created. */
    appliedAt: ts('applied_at'),
    createdAt: createdAt(),
  },
  (t) => [index('oncall_time_off_user_idx').on(t.userId, t.endAt)],
);

/** Custom holiday dates; built-in national calendars are computed in code (oncall/holidays.ts). */
export const oncallHolidays = pgTable(
  'oncall_holidays',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    calendar: text('calendar').notNull(),
    /** YYYY-MM-DD */
    date: text('date').notNull(),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('oncall_holidays_day_idx').on(t.calendar, t.date)],
);

/** Coverage gaps already announced to schedule owners (so each gap is announced once). */
export const oncallCoverageGaps = pgTable(
  'oncall_coverage_gaps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => schedules.id, { onDelete: 'cascade' }),
    startAt: ts('start_at').notNull(),
    endAt: ts('end_at').notNull(),
    notifiedAt: ts('notified_at'),
    resolvedAt: ts('resolved_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('oncall_coverage_gaps_start_idx').on(t.scheduleId, t.startAt)],
);

/** Last membership pushed to each schedule's Slack user group. */
export const oncallSlackSync = pgTable('oncall_slack_sync', {
  scheduleId: uuid('schedule_id')
    .primaryKey()
    .references(() => schedules.id, { onDelete: 'cascade' }),
  userGroupId: text('user_group_id').notNull(),
  slackUserIds: jsonArr<string>('slack_user_ids'),
  syncedAt: ts('synced_at'),
  error: text('error'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- loadtest

export const loadTests = pgTable(
  'load_tests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    tags: jsonArr<string>('tags'),
    /** flow | script */
    kind: text('kind').notNull().default('flow'),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    /** APM service name, for trace correlation and the live server-side overlay. */
    apmService: text('apm_service'),
    /** LoadTestConfig (shared/loadtest). */
    config: jsonObj<Record<string, unknown>>('config'),
    /** Name → sealed value. */
    secrets: jsonObj<Record<string, string>>('secrets'),
    locations: jsonArr<string>('locations'),
    /** LoadTestSchedule or null. */
    schedule: jsonb('schedule').$type<Record<string, unknown> | null>(),
    /** LoadTestNotify. */
    notify: jsonObj<Record<string, unknown>>('notify'),
    baselineRunId: uuid('baseline_run_id'),
    nextRunAt: ts('next_run_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('load_tests_next_run_idx').on(t.nextRunAt)],
);

export const loadTestRuns = pgTable(
  'load_test_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    testId: uuid('test_id')
      .notNull()
      .references(() => loadTests.id, { onDelete: 'cascade' }),
    /** 1, 2, 3… per test. */
    number: integer('number').notNull(),
    /** queued | running | completed | stopped | aborted | error */
    status: text('status').notNull().default('queued'),
    /** passed | failed (thresholds), null while running or without a verdict. */
    result: text('result'),
    /** manual | schedule | api */
    trigger: text('trigger').notNull().default('manual'),
    /** test | breakpoint */
    mode: text('mode').notNull().default('test'),
    startedBy: uuid('started_by').references(() => users.id, { onDelete: 'set null' }),
    startedByName: text('started_by_name'),
    version: text('version'),
    commit: text('commit'),
    note: text('note'),
    /** The test config this run used (after overrides), so later edits don't rewrite history. */
    config: jsonObj<Record<string, unknown>>('config'),
    overrides: jsonObj<Record<string, unknown>>('overrides'),
    locations: jsonArr<string>('locations'),
    /** Per location: task id, status, error. */
    locationState: jsonObj<Record<string, Record<string, unknown>>>('location_state'),
    /** RunSummary once finished. */
    summary: jsonb('summary').$type<Record<string, unknown> | null>(),
    /** Per-location raw stats snapshots (mergeable histograms), kept for exact re-aggregation. */
    snapshot: jsonb('snapshot').$type<Record<string, unknown> | null>(),
    /** RunLive while running. */
    live: jsonb('live').$type<Record<string, unknown> | null>(),
    /** BreakingPoint for breakpoint runs. */
    breakpoint: jsonb('breakpoint').$type<Record<string, unknown> | null>(),
    abortReason: text('abort_reason'),
    error: text('error'),
    logs: jsonArr<Record<string, unknown>>('logs'),
    durationSec: doublePrecision('duration_sec'),
    reqs: bigint('reqs', { mode: 'number' }),
    rps: doublePrecision('rps'),
    p95: doublePrecision('p95'),
    failRate: doublePrecision('fail_rate'),
    vusMax: integer('vus_max'),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    heartbeatAt: ts('heartbeat_at'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('load_test_runs_number_key').on(t.testId, t.number),
    index('load_test_runs_test_created_idx').on(t.testId, t.createdAt),
    index('load_test_runs_status_idx').on(t.status),
    index('load_test_runs_created_idx').on(t.createdAt),
  ],
);

/** One second of one location of a run (RunPoint plus optional mergeable histograms). */
export const loadTestPoints = pgTable(
  'load_test_points',
  {
    runId: uuid('run_id')
      .notNull()
      .references(() => loadTestRuns.id, { onDelete: 'cascade' }),
    location: text('location').notNull(),
    at: ts('at').notNull(),
    elapsed: doublePrecision('elapsed').notNull().default(0),
    data: jsonObj<Record<string, unknown>>('data'),
  },
  (t) => [primaryKey({ columns: [t.runId, t.location, t.at] })],
);

/** Hosts load tests may target. Everything else is refused before a request is sent. */
export const loadTestTargets = pgTable('load_test_targets', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** "shop.example.com" (and its subdomains) or "shop.example.com:8443". */
  host: text('host').notNull().unique(),
  /** manual | dns | file */
  method: text('method').notNull().default('manual'),
  /** The value to publish in DNS TXT or /.well-known/opsvorn-loadtest.txt. */
  token: text('token').notNull(),
  verified: boolean('verified').notNull().default(false),
  verifiedAt: ts('verified_at'),
  lastCheckedAt: ts('last_checked_at'),
  lastError: text('last_error'),
  note: text('note').notNull().default(''),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdByName: text('created_by_name'),
  createdAt: createdAt(),
});


// ---------------------------------------------------------------- certs

/** TLS endpoints whose certificates are inventoried, graded and watched for expiry and change. */
export const certEndpoints = pgTable(
  'cert_endpoints',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    host: text('host').notNull(),
    port: integer('port').notNull().default(443),
    /** SNI override; '' = host. */
    servername: text('servername').notNull().default(''),
    /** Connect to this address instead of resolving host. */
    address: text('address'),
    /** Private location to scan from; null = Opsvorn, or where its monitors run when that is only private. */
    locationId: text('location_id'),
    label: text('label'),
    kind: text('kind').notNull().default('https'),
    source: text('source').notNull().default('manual'),
    monitorIds: jsonArr<string>('monitor_ids'),
    tags: jsonArr<string>('tags'),
    enabled: boolean('enabled').notNull().default(true),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    serviceLocked: boolean('service_locked').notNull().default(false),
    status: text('status').notNull().default('pending'),
    grade: text('grade'),
    score: integer('score'),
    issues: jsonArr<string>('issues'),
    /** Why clients reject the certificate (revoked, hostname mismatch, untrusted); null when it validates. */
    trustProblem: text('trust_problem'),
    notBefore: ts('not_before'),
    notAfter: ts('not_after'),
    fingerprint: text('fingerprint'),
    serial: text('serial'),
    subject: text('subject'),
    issuer: text('issuer'),
    protocol: text('protocol'),
    lastResult: jsonb('last_result').$type<Record<string, unknown>>(),
    lastScanAt: ts('last_scan_at'),
    nextScanAt: ts('next_scan_at'),
    lastError: text('last_error'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    /** Deepest expiry threshold crossed (0 = expired); drives the expiry alert. */
    expiryLevel: integer('expiry_level'),
    /** Open policy violation (untrusted, grade below minimum…) paged for this endpoint. */
    policyViolation: text('policy_violation'),
    /** Service the open alerts were raised on. */
    alertServiceId: uuid('alert_service_id'),
    lastChangeAt: ts('last_change_at'),
    orphaned: boolean('orphaned').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('cert_endpoints_target_idx').on(t.host, t.port, t.servername),
    index('cert_endpoints_next_scan_idx').on(t.enabled, t.nextScanAt),
  ],
);

/** Run-length scan history: a row per distinct outcome, extended while scans keep agreeing. */
export const certScans = pgTable(
  'cert_scans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    endpointId: uuid('endpoint_id')
      .notNull()
      .references(() => certEndpoints.id, { onDelete: 'cascade' }),
    at: ts('at').notNull(),
    lastAt: ts('last_at').notNull(),
    count: integer('count').notNull().default(1),
    signature: text('signature').notNull(),
    ok: boolean('ok').notNull(),
    error: text('error'),
    grade: text('grade'),
    score: integer('score'),
    fingerprint: text('fingerprint'),
    serial: text('serial'),
    notAfter: ts('not_after'),
    issuer: text('issuer'),
    protocol: text('protocol'),
    durationMs: integer('duration_ms').notNull().default(0),
  },
  (t) => [index('cert_scans_endpoint_idx').on(t.endpointId, t.at)],
);

export const certChanges = pgTable(
  'cert_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    endpointId: uuid('endpoint_id')
      .notNull()
      .references(() => certEndpoints.id, { onDelete: 'cascade' }),
    at: ts('at').notNull(),
    kind: text('kind').notNull(),
    severity: text('severity').notNull().default('info'),
    expected: boolean('expected').notNull().default(false),
    title: text('title').notNull(),
    detail: text('detail').notNull().default(''),
    before: jsonb('before').$type<Record<string, unknown>>(),
    after: jsonb('after').$type<Record<string, unknown>>(),
  },
  (t) => [index('cert_changes_endpoint_idx').on(t.endpointId, t.at), index('cert_changes_at_idx').on(t.at)],
);

/** Registered domains: RDAP expiry/registrar/status and the certificate transparency watch. */
export const certDomains = pgTable('cert_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  domain: text('domain').notNull().unique(),
  source: text('source').notNull().default('manual'),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  status: text('status').notNull().default('pending'),
  registrar: text('registrar'),
  registeredAt: ts('registered_at'),
  expiresAt: ts('expires_at'),
  lastChangedAt: ts('last_changed_at'),
  statuses: jsonArr<string>('statuses'),
  nameservers: jsonArr<string>('nameservers'),
  dnssec: boolean('dnssec'),
  rdapUrl: text('rdap_url'),
  caa: jsonb('caa').$type<string[]>(),
  lastCheckedAt: ts('last_checked_at'),
  nextCheckAt: ts('next_check_at'),
  lastError: text('last_error'),
  expiryLevel: integer('expiry_level'),
  /** Open registration-status alert (redemption period, pending delete…). */
  statusAlert: text('status_alert'),
  alertServiceId: uuid('alert_service_id'),
  watchCt: boolean('watch_ct').notNull().default(false),
  allowedIssuers: jsonArr<string>('allowed_issuers'),
  ctLastPolledAt: ts('ct_last_polled_at'),
  ctLastError: text('ct_last_error'),
  ctBaselined: boolean('ct_baselined').notNull().default(false),
  createdAt: createdAt(),
});

/** Certificates found in certificate transparency logs for watched domains. */
export const certCtEntries = pgTable(
  'cert_ct_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    domainId: uuid('domain_id')
      .notNull()
      .references(() => certDomains.id, { onDelete: 'cascade' }),
    logId: text('log_id').notNull(),
    serial: text('serial').notNull(),
    issuer: text('issuer').notNull().default(''),
    commonName: text('common_name'),
    names: jsonArr<string>('names'),
    notBefore: ts('not_before'),
    notAfter: ts('not_after'),
    loggedAt: ts('logged_at'),
    seenEndpointId: uuid('seen_endpoint_id').references(() => certEndpoints.id, { onDelete: 'set null' }),
    flags: jsonArr<string>('flags'),
    state: text('state').notNull().default('ok'),
    baseline: boolean('baseline').notNull().default(false),
    acknowledgedBy: text('acknowledged_by'),
    acknowledgedAt: ts('acknowledged_at'),
    /** When the entry was announced to the notice channels. */
    notifiedAt: ts('notified_at'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('cert_ct_entries_domain_cert_idx').on(t.domainId, t.serial, t.issuer), index('cert_ct_entries_state_idx').on(t.state)],
);

// ---------------------------------------------------------------- e2e
// Synthetic testing and Continuous Testing (docs/synthetics.md). Scheduled API and browser tests are
// monitors (types api and browser); these tables hold on-demand and CI runs, batches, suites, global
// variables, test keys for tests as code, and visual baselines.
type E2eTypes = {
  CiMetadata: import('../shared/synthetics').CiMetadata;
  TestOverrides: import('../shared/synthetics').TestOverrides;
  SuiteSelector: import('../shared/synthetics').SuiteSelector;
  ExecutionRule: import('../shared/synthetics').ExecutionRule;
  SyntheticDetails: import('../shared/synthetics').SyntheticDetails;
};

export const syntheticSuites = pgTable('synthetic_suites', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  selector: jsonObj<E2eTypes['SuiteSelector']>('selector'),
  overrides: jsonObj<E2eTypes['TestOverrides']>('overrides'),
  rules: jsonObj<Record<string, E2eTypes['ExecutionRule']>>('rules'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const syntheticBatches = pgTable(
  'synthetic_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    status: text('status').notNull().default('running'),
    source: text('source').notNull().default('ci'),
    suiteId: uuid('suite_id').references(() => syntheticSuites.id, { onDelete: 'set null' }),
    suiteName: text('suite_name'),
    metadata: jsonObj<E2eTypes['CiMetadata']>('metadata'),
    overrides: jsonObj<E2eTypes['TestOverrides']>('overrides'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('synthetic_batches_time_idx').on(t.createdAt)],
);

export const syntheticRuns = pgTable(
  'synthetic_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The test (an API, browser or mobile monitor); null for previews of unsaved tests and deleted tests. */
    testId: uuid('test_id').references(() => monitors.id, { onDelete: 'set null' }),
    testName: text('test_name').notNull(),
    testType: text('test_type').notNull(),
    batchId: uuid('batch_id').references(() => syntheticBatches.id, { onDelete: 'cascade' }),
    locationId: text('location_id').notNull(),
    device: text('device'),
    trigger: text('trigger').notNull(),
    status: text('status').notNull().default('queued'),
    blocking: boolean('blocking').notNull().default(true),
    attempt: integer('attempt').notNull().default(1),
    maxAttempts: integer('max_attempts').notNull().default(1),
    retryIntervalMs: integer('retry_interval_ms').notNull().default(0),
    flaky: boolean('flaky').notNull().default(false),
    durationMs: integer('duration_ms'),
    message: text('message').notNull().default(''),
    traceId: text('trace_id'),
    artifact: text('artifact'),
    details: jsonb('details').$type<E2eTypes['SyntheticDetails']>(),
    /** What the task runs (config, overrides, timeout); cleared once the run is final. */
    payload: jsonb('payload').$type<Record<string, unknown>>(),
    logs: jsonArr<{ at: number; level: string; message: string }>('logs'),
    taskId: text('task_id'),
    createdBy: text('created_by'),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('synthetic_runs_test_time_idx').on(t.testId, t.createdAt),
    index('synthetic_runs_batch_idx').on(t.batchId),
    index('synthetic_runs_time_idx').on(t.createdAt),
  ],
);

export const syntheticVariables = pgTable('synthetic_variables', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  kind: text('kind').notNull().default('text'),
  description: text('description').notNull().default(''),
  /** Sealed (secrets/sealValue) when secure, for TOTP seeds and for secure values from tests. */
  value: text('value').notNull().default(''),
  secure: boolean('secure').notNull().default(false),
  totp: jsonb('totp').$type<{ digits: number; period: number; algorithm: string }>(),
  fromTest: jsonb('from_test').$type<{ testId: string; variable: string; refreshSeconds: number }>(),
  lastRefreshAt: ts('last_refresh_at'),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Stable keys of tests managed as code (PUT /synthetics/sync upserts by key). */
export const syntheticTestKeys = pgTable('synthetic_test_keys', {
  monitorId: uuid('monitor_id')
    .primaryKey()
    .references(() => monitors.id, { onDelete: 'cascade' }),
  key: text('key').notNull().unique(),
  syncedAt: ts('synced_at'),
});

/** Visual regression baselines (PNG, base64) per test, step and device. */
export const syntheticBaselines = pgTable(
  'synthetic_baselines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    testId: uuid('test_id')
      .notNull()
      .references(() => monitors.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    device: text('device').notNull().default(''),
    png: text('png').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('synthetic_baselines_key_idx').on(t.testId, t.name, t.device)],
);



// ---------------------------------------------------------------- rpa

const rpaBytes = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType: () => 'bytea',
  fromDriver: (v) => (Buffer.isBuffer(v) ? v : Buffer.from(v)),
});

/** Robotic process automation bots. `draft` is edited in the designer; runs use published versions. */
export const rpaBots = pgTable('rpa_bots', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  ownerTeam: text('owner_team').notNull().default(''),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  tags: jsonArr<string>('tags'),
  draft: jsonObj<import('../shared/rpa').RpaDefinition>('draft'),
  publishedVersion: integer('published_version'),
  enabled: boolean('enabled').notNull().default(true),
  settings: jsonObj<import('../shared/rpa').RpaBotSettings>('settings'),
  /** Engine bookkeeping: consecutive failures, SLA periods already checked. */
  state: jsonObj<Record<string, unknown>>('state'),
  runCounter: integer('run_counter').notNull().default(0),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const rpaBotVersions = pgTable(
  'rpa_bot_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    botId: uuid('bot_id')
      .notNull()
      .references(() => rpaBots.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    definition: jsonObj<import('../shared/rpa').RpaDefinition>('definition'),
    note: text('note').notNull().default(''),
    publishedBy: uuid('published_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('rpa_bot_versions_key').on(t.botId, t.version)],
);

export const rpaTriggers = pgTable(
  'rpa_triggers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    botId: uuid('bot_id')
      .notNull()
      .references(() => rpaBots.id, { onDelete: 'cascade' }),
    /** schedule | webhook | alert | queue */
    type: text('type').notNull(),
    name: text('name').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    config: jsonObj<Record<string, unknown>>('config'),
    tokenHash: text('token_hash'),
    tokenPrefix: text('token_prefix'),
    nextRunAt: ts('next_run_at'),
    lastFiredAt: ts('last_fired_at'),
    lastError: text('last_error'),
    /** Poller cursors (alert triggers: last alert seen, cooldowns). */
    state: jsonObj<Record<string, unknown>>('state'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('rpa_triggers_due_idx').on(t.type, t.enabled, t.nextRunAt), index('rpa_triggers_bot_idx').on(t.botId)],
);

export const rpaRuns = pgTable(
  'rpa_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    botId: uuid('bot_id')
      .notNull()
      .references(() => rpaBots.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    /** Published version that ran; null for draft and debug runs (see `definition`). */
    version: integer('version'),
    /** queued | running | waiting | succeeded | failed | cancelled | timed_out */
    status: text('status').notNull().default('queued'),
    trigger: text('trigger').notNull().default('manual'),
    triggerDetail: jsonObj<Record<string, unknown>>('trigger_detail'),
    inputs: jsonObj<Record<string, unknown>>('inputs'),
    outputs: jsonObj<Record<string, unknown>>('outputs'),
    message: text('message'),
    error: text('error'),
    errorStepId: text('error_step_id'),
    priority: integer('priority').notNull().default(5),
    locationId: text('location_id'),
    taskId: text('task_id'),
    attempt: integer('attempt').notNull().default(1),
    retryOf: uuid('retry_of'),
    rerunOf: uuid('rerun_of'),
    queuedAt: ts('queued_at').notNull().defaultNow(),
    /** Retries wait for their backoff. */
    notBefore: ts('not_before'),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    durationMs: integer('duration_ms'),
    traceId: text('trace_id'),
    rootSpanId: text('root_span_id'),
    /** Definition snapshot for draft and debug runs. */
    definition: jsonb('definition').$type<import('../shared/rpa').RpaDefinition>(),
    /** Sealed resume state (variables) of a run waiting for an approval. */
    resumeSealed: text('resume_sealed'),
    /** Debug runs: { untilStepId }. */
    debug: jsonb('debug').$type<Record<string, unknown>>(),
    /** Incremented when a paused run resumes; step rows are numbered per segment. */
    segment: integer('segment').notNull().default(0),
    stepsDone: integer('steps_done').notNull().default(0),
    itemId: uuid('item_id'),
    slaBreached: boolean('sla_breached').notNull().default(false),
    /** Set by an instance that is not the leader to ask the leader to stop the run's task. */
    cancelRequest: text('cancel_request'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('rpa_runs_number_key').on(t.botId, t.number),
    index('rpa_runs_status_idx').on(t.status, t.priority, t.queuedAt),
    index('rpa_runs_bot_idx').on(t.botId, t.queuedAt),
    index('rpa_runs_finished_idx').on(t.finishedAt),
  ],
);

export const rpaRunSteps = pgTable(
  'rpa_run_steps',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => rpaRuns.id, { onDelete: 'cascade' }),
    segment: integer('segment').notNull().default(0),
    seq: integer('seq').notNull(),
    stepId: text('step_id').notNull(),
    label: text('label').notNull().default(''),
    type: text('type').notNull(),
    depth: integer('depth').notNull().default(0),
    iteration: integer('iteration'),
    /** running | succeeded | failed | skipped | warning */
    status: text('status').notNull(),
    startedAt: ts('started_at').notNull(),
    durationMs: integer('duration_ms'),
    detail: jsonObj<Record<string, unknown>>('detail'),
    error: text('error'),
    screenshot: text('screenshot'),
    /** Index of the target selector that matched (0 = the preferred one) and its kind. */
    strategy: integer('strategy'),
    strategyBy: text('strategy_by'),
  },
  (t) => [uniqueIndex('rpa_run_steps_key').on(t.runId, t.segment, t.seq), index('rpa_run_steps_step_idx').on(t.stepId)],
);

export const rpaRunLogs = pgTable(
  'rpa_run_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => rpaRuns.id, { onDelete: 'cascade' }),
    at: ts('at').notNull().defaultNow(),
    level: text('level').notNull().default('info'),
    message: text('message').notNull(),
    seq: integer('seq'),
  },
  (t) => [index('rpa_run_logs_run_idx').on(t.runId, t.id)],
);

/** Files downloaded by runs, step screenshots, and assets uploaded for bots (to upload into pages). */
export const rpaFiles = pgTable(
  'rpa_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    botId: uuid('bot_id').references(() => rpaBots.id, { onDelete: 'cascade' }),
    runId: uuid('run_id').references(() => rpaRuns.id, { onDelete: 'cascade' }),
    /** download | screenshot | asset */
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    mime: text('mime').notNull().default('application/octet-stream'),
    size: integer('size').notNull(),
    data: rpaBytes('data').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('rpa_files_run_idx').on(t.runId), index('rpa_files_bot_idx').on(t.botId, t.kind)],
);

export const rpaDatasets = pgTable('rpa_datasets', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  columns: jsonArr<import('../shared/rpa').RpaDatasetColumn>('columns'),
  uniqueKey: text('unique_key'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const rpaDatasetRows = pgTable(
  'rpa_dataset_rows',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    datasetId: uuid('dataset_id')
      .notNull()
      .references(() => rpaDatasets.id, { onDelete: 'cascade' }),
    /** Value of the unique key column (when the dataset has one). */
    key: text('key'),
    data: jsonObj<Record<string, unknown>>('data'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('rpa_dataset_rows_key').on(t.datasetId, t.key), index('rpa_dataset_rows_ds_idx').on(t.datasetId, t.id)],
);

/** Credentials for bots. Values are sealed and never returned by the API. */
export const rpaVault = pgTable('rpa_vault', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  /** login | apiKey | totp | note */
  type: text('type').notNull(),
  description: text('description').notNull().default(''),
  sealed: text('sealed').notNull(),
  fieldNames: jsonArr<string>('field_names'),
  /** all | selected (only botIds) */
  access: text('access').notNull().default('all'),
  botIds: jsonArr<string>('bot_ids'),
  lastUsedAt: ts('last_used_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const rpaApprovals = pgTable(
  'rpa_approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => rpaRuns.id, { onDelete: 'cascade' }),
    botId: uuid('bot_id')
      .notNull()
      .references(() => rpaBots.id, { onDelete: 'cascade' }),
    stepId: text('step_id').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull().default(''),
    data: jsonb('data').$type<unknown>(),
    screenshot: text('screenshot'),
    /** pending | approved | rejected | expired */
    status: text('status').notNull().default('pending'),
    expiresAt: ts('expires_at'),
    onTimeout: text('on_timeout').notNull().default('fail'),
    channelIds: jsonArr<string>('channel_ids'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: ts('decided_at'),
    comment: text('comment'),
    history: jsonArr<{ at: string; action: string; by: string | null; comment?: string | null }>('history'),
    createdAt: createdAt(),
  },
  (t) => [index('rpa_approvals_status_idx').on(t.status, t.expiresAt), index('rpa_approvals_run_idx').on(t.runId)],
);

/** Work queues: items processed one run each, with retries and an SLA. */
export const rpaQueues = pgTable('rpa_queues', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  botId: uuid('bot_id').references(() => rpaBots.id, { onDelete: 'set null' }),
  maxAttempts: integer('max_attempts').notNull().default(3),
  slaMinutes: integer('sla_minutes'),
  createdAt: createdAt(),
});

export const rpaQueueItems = pgTable(
  'rpa_queue_items',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    queueId: uuid('queue_id')
      .notNull()
      .references(() => rpaQueues.id, { onDelete: 'cascade' }),
    reference: text('reference').notNull().default(''),
    data: jsonObj<Record<string, unknown>>('data'),
    /** new | in_progress | done | failed */
    status: text('status').notNull().default('new'),
    priority: integer('priority').notNull().default(5),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    output: jsonb('output').$type<Record<string, unknown>>(),
    runId: uuid('run_id'),
    deadline: ts('deadline'),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('rpa_queue_items_pick_idx').on(t.queueId, t.status, t.priority, t.createdAt)],
);


// ---------------------------------------------------------------- workflows

type WorkflowDefinitionJson = import('../shared/workflows').WorkflowDefinition;

/** Workflow automation: a trigger plus a tree of steps. Every saved change is a new version. */
export const workflows = pgTable(
  'workflows',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** Owning team (free text). */
    team: text('team').notNull().default(''),
    tags: jsonArr<string>('tags'),
    enabled: boolean('enabled').notNull().default(true),
    /** Listed as a self-service runbook (a form page that runs it). */
    runbook: boolean('runbook').notNull().default(false),
    /** Trigger type of the current version (used to match events). */
    triggerType: text('trigger_type').notNull(),
    version: integer('version').notNull().default(1),
    definition: jsonObj<WorkflowDefinitionJson>('definition'),
    webhookToken: text('webhook_token'),
    /** Sealed HMAC secret of the webhook trigger. */
    webhookSecret: text('webhook_secret'),
    /** Next fire time of a schedule trigger. */
    nextRunAt: ts('next_run_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('workflows_trigger_idx').on(t.triggerType, t.enabled), uniqueIndex('workflows_webhook_idx').on(t.webhookToken)],
);

export const workflowVersions = pgTable(
  'workflow_versions',
  {
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    definition: jsonObj<WorkflowDefinitionJson>('definition'),
    note: text('note').notNull().default(''),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workflowId, t.version] })],
);

export const workflowRuns = pgTable(
  'workflow_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    number: serial('number').notNull(),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    /** The version the run started with (kept when the workflow changes). */
    version: integer('version').notNull(),
    /** queued | running | waiting | succeeded | failed | cancelled */
    status: text('status').notNull().default('queued'),
    /** manual | alert | incident | monitor | schedule | webhook | rerun */
    triggerKind: text('trigger_kind').notNull(),
    /** Idempotency key of the trigger event: one run per workflow and event. */
    triggerKey: text('trigger_key'),
    trigger: jsonObj<Record<string, unknown>>('trigger'),
    startedBy: uuid('started_by').references(() => users.id, { onDelete: 'set null' }),
    startedByName: text('started_by_name'),
    alertId: integer('alert_id'),
    incidentId: uuid('incident_id'),
    error: text('error'),
    /** When a waiting run is looked at again (waits, retries, approval timeouts). */
    wakeAt: ts('wake_at'),
    /** Instance executing the run, until leaseUntil (another instance resumes it after that). */
    leaseOwner: text('lease_owner'),
    leaseUntil: ts('lease_until'),
    rerunOf: uuid('rerun_of'),
    rerunFrom: text('rerun_from'),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('workflow_runs_workflow_idx').on(t.workflowId, t.createdAt),
    index('workflow_runs_status_idx').on(t.status, t.wakeAt),
    index('workflow_runs_created_idx').on(t.createdAt),
    index('workflow_runs_alert_idx').on(t.alertId),
    index('workflow_runs_incident_idx').on(t.incidentId),
    uniqueIndex('workflow_runs_trigger_idx').on(t.workflowId, t.triggerKey),
  ],
);

/** Durable state of every executed step, so a run resumes where it stopped after a restart. */
export const workflowSteps = pgTable(
  'workflow_steps',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    /** Position in the step tree, e.g. "check", "each[2]/notify", "restart!/page". */
    path: text('path').notNull(),
    stepId: text('step_id').notNull(),
    kind: text('kind').notNull(),
    action: text('action'),
    name: text('name').notNull().default(''),
    /** running | waiting | succeeded | failed | skipped | cancelled | rejected */
    status: text('status').notNull(),
    attempt: integer('attempt').notNull().default(1),
    input: jsonb('input'),
    output: jsonb('output'),
    /** Engine state of control steps (chosen branch, loop items, wait reason …). */
    state: jsonObj<Record<string, unknown>>('state'),
    error: text('error'),
    /** The error was handled (continue or error branch) and the run went on. */
    handled: boolean('handled').notNull().default(false),
    logs: jsonArr<{ at: string; level: string; message: string }>('logs'),
    wakeAt: ts('wake_at'),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    durationMs: integer('duration_ms'),
  },
  (t) => [uniqueIndex('workflow_steps_path_idx').on(t.runId, t.path)],
);

/** Trigger inbox: events recorded once (unique key) and matched against workflows. */
export const workflowEvents = pgTable(
  'workflow_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** Idempotency key, e.g. "alert:42:created". */
    key: text('key').notNull(),
    /** alert | incident | monitor | schedule | webhook */
    kind: text('kind').notNull(),
    event: text('event').notNull(),
    /** Only this workflow (schedules, webhooks); null means every matching workflow. */
    workflowId: uuid('workflow_id').references(() => workflows.id, { onDelete: 'cascade' }),
    payload: jsonObj<Record<string, unknown>>('payload'),
    /** pending | processing | done */
    status: text('status').notNull().default('pending'),
    runs: integer('runs').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    claimedAt: ts('claimed_at'),
    processedAt: ts('processed_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('workflow_events_key_idx').on(t.key), index('workflow_events_status_idx').on(t.status, t.id), index('workflow_events_created_idx').on(t.createdAt)],
);

/** Credentials used by workflow steps; the secret part is sealed and never returned. */
export const workflowConnections = pgTable('workflow_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** http | github | kubernetes | aws | slack */
  kind: text('kind').notNull(),
  description: text('description').notNull().default(''),
  config: jsonObj<Record<string, unknown>>('config'),
  /** Sealed JSON object with the secret fields. */
  secret: text('secret'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  lastUsedAt: ts('last_used_at'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const workflowApprovals = pgTable(
  'workflow_approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id')
      .notNull()
      .references(() => workflowRuns.id, { onDelete: 'cascade' }),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    stepId: text('step_id').notNull(),
    title: text('title').notNull().default(''),
    message: text('message').notNull().default(''),
    approverIds: jsonArr<string>('approver_ids'),
    channelIds: jsonArr<string>('channel_ids'),
    /** pending | approved | rejected | expired | cancelled */
    status: text('status').notNull().default('pending'),
    onTimeout: text('on_timeout').notNull().default('reject'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedByName: text('decided_by_name'),
    comment: text('comment').notNull().default(''),
    decidedAt: ts('decided_at'),
    expiresAt: ts('expires_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('workflow_approvals_step_idx').on(t.runId, t.path), index('workflow_approvals_status_idx').on(t.status, t.createdAt)],
);


// ---------------------------------------------------------------- checks


// ---------------------------------------------------------------- replay

/** Binary column (node-postgres returns a Buffer, PGlite a Uint8Array). */
const replayBytes = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

/**
 * One request of a session replay recorder: consecutive records of one view of one page load
 * (tab), stored as gzip-compressed JSON (shared/replay.ts `ReplayRecord[]`).
 */
export const replaySegments = pgTable(
  'replay_segments',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    /** Recorder instance: one per page load, so that tabs of one session never mix. */
    page: text('page').notNull(),
    seq: integer('seq').notNull(),
    viewId: text('view_id').notNull(),
    url: text('url'),
    /** Normalized route of the view (heatmaps). */
    route: text('route'),
    startAt: ts('start_at').notNull(),
    endAt: ts('end_at').notNull(),
    records: integer('records').notNull(),
    /** Contains a full snapshot (a point the player can start from). */
    hasFull: boolean('has_full').notNull().default(false),
    /** JSON size before compression. */
    rawBytes: integer('raw_bytes').notNull(),
    /** Stored (compressed) size. */
    bytes: integer('bytes').notNull(),
    data: replayBytes('data').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.sessionId, t.page, t.seq] }),
    index('replay_segments_session_idx').on(t.appId, t.sessionId, t.startAt),
    index('replay_segments_start_idx').on(t.startAt),
  ],
);

/** Per-session index of the recorded replays, maintained by the intake. */
export const replaySessions = pgTable(
  'replay_sessions',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    startedAt: ts('started_at').notNull(),
    endedAt: ts('ended_at').notNull(),
    segmentCount: integer('segment_count').notNull().default(0),
    recordCount: integer('record_count').notNull().default(0),
    /** Stored (compressed) bytes of all segments. */
    bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
    /** Views recorded: `{ id, url, at }` in order (bounded). */
    views: jsonArr<{ id: string; url: string | null; at: number }>('views'),
    clickCount: integer('click_count').notNull().default(0),
    deadClickCount: integer('dead_click_count').notNull().default(0),
    rageClickCount: integer('rage_click_count').notNull().default(0),
    inputCount: integer('input_count').notNull().default(0),
    consoleErrorCount: integer('console_error_count').notNull().default(0),
    firstUrl: text('first_url'),
    width: integer('width'),
    height: integer('height'),
    /** Strictest privacy level the session was recorded with (after the intake's floor). */
    privacy: text('privacy').notNull().default('mask-user-input'),
    sdkVersion: text('sdk_version'),
    hasFull: boolean('has_full').notNull().default(false),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.sessionId] }),
    index('replay_sessions_started_idx').on(t.startedAt),
    index('replay_sessions_app_started_idx').on(t.appId, t.startedAt),
    index('replay_sessions_ended_idx').on(t.endedAt),
  ],
);

/** Clicks, dead clicks, rage clicks and scroll depth extracted from segments, for heatmaps. */
export const replayInteractions = pgTable(
  'replay_interactions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    viewId: text('view_id').notNull(),
    ts: ts('ts').notNull(),
    /** click | dead | rage | scroll */
    kind: text('kind').notNull(),
    route: text('route'),
    /** Element description (`button#pay.primary`), never its text. */
    target: text('target'),
    /** Page position of a click, in CSS pixels. */
    x: integer('x'),
    y: integer('y'),
    /** Viewport size when it happened. */
    vw: integer('vw'),
    vh: integer('vh'),
    /** Scroll: deepest point reached (scroll offset + viewport height) and document height. */
    depth: integer('depth'),
    docHeight: integer('doc_height'),
    device: text('device'),
  },
  (t) => [
    index('replay_interactions_route_idx').on(t.appId, t.route, t.ts),
    index('replay_interactions_session_idx').on(t.appId, t.sessionId),
    index('replay_interactions_ts_idx').on(t.ts),
  ],
);

/** Per-application replay settings (defaults apply when there is no row). */
export const replaySettings = pgTable('replay_settings', {
  appId: uuid('app_id')
    .primaryKey()
    .references(() => rumApps.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(true),
  /** Upper bound on the share of RUM sessions recorded, applied by the intake (percent). */
  sampleRate: doublePrecision('sample_rate').notNull().default(100),
  /** Minimum privacy level: segments recorded with a weaker level are masked by the intake. */
  minPrivacy: text('min_privacy').notNull().default('mask-user-input'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- dbm

/** Database servers watched by Database Monitoring (docs/telemetry/dbm.md). */
export const dbmInstances = pgTable(
  'dbm_instances',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** postgresql */
    engine: text('engine').notNull().default('postgresql'),
    /** Display only (parsed from the connection string); the connection itself is `connection`. */
    host: text('host').notNull().default(''),
    port: integer('port').notNull().default(5432),
    database: text('database').notNull().default(''),
    username: text('username').notNull().default(''),
    /** Connection string sealed with the instance secret (enc:v1:…); never returned by the API. */
    connection: text('connection').notNull(),
    /** Private location it is reached from; null: from Opsvorn. */
    locationId: text('location_id').references(() => locations.id, { onDelete: 'restrict' }),
    env: text('env'),
    tags: jsonObj<Record<string, string>>('tags'),
    /** Service paged by instance health alerts and the default for its data monitors. */
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    enabled: boolean('enabled').notNull().default(true),
    /** pending | ok | degraded | error | paused */
    status: text('status').notNull().default('pending'),
    lastError: text('last_error'),
    lastCheckedAt: ts('last_checked_at'),
    lastCollectedAt: ts('last_collected_at'),
    /** Consecutive failed collections; drives the retry backoff. */
    failures: integer('failures').notNull().default(0),
    backoffUntil: ts('backoff_until'),
    version: text('version'),
    /** DbmServerInfo from the last successful connection. */
    info: jsonb('info').$type<Record<string, unknown>>(),
    checks: jsonArr<Record<string, unknown>>('checks'),
    options: jsonObj<Record<string, unknown>>('options'),
    lastRecommendationsAt: ts('last_recommendations_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dbm_instances_name_idx').on(t.name)],
);

/** Normalized statements seen on an instance, keyed by signature (see shared/dbm.ts querySignature). */
export const dbmQueries = pgTable(
  'dbm_queries',
  {
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbmInstances.id, { onDelete: 'cascade' }),
    signature: text('signature').notNull(),
    /** Statement text with every literal replaced ($1 or ?), truncated to 4 KiB. */
    query: text('query').notNull(),
    op: text('op'),
    tableName: text('table_name'),
    databases: text('databases').array().notNull().default(sql`'{}'::text[]`),
    users: text('users').array().notNull().default(sql`'{}'::text[]`),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.instanceId, t.signature] }), index('dbm_queries_signature_idx').on(t.signature)],
);

/** Per-interval deltas of pg_stat_statements counters, summed per signature. */
export const dbmQueryStats = pgTable(
  'dbm_query_stats',
  {
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbmInstances.id, { onDelete: 'cascade' }),
    signature: text('signature').notNull(),
    /** End of the collection interval. */
    ts: ts('ts').notNull(),
    intervalSec: integer('interval_sec').notNull(),
    calls: bigint('calls', { mode: 'number' }).notNull().default(0),
    totalMs: doublePrecision('total_ms').notNull().default(0),
    rows: bigint('rows', { mode: 'number' }).notNull().default(0),
    sharedHit: bigint('shared_hit', { mode: 'number' }).notNull().default(0),
    sharedRead: bigint('shared_read', { mode: 'number' }).notNull().default(0),
    tempBlks: bigint('temp_blks', { mode: 'number' }).notNull().default(0),
    blkReadMs: doublePrecision('blk_read_ms').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.instanceId, t.signature, t.ts] }), index('dbm_query_stats_ts_idx').on(t.instanceId, t.ts), index('dbm_query_stats_sig_idx').on(t.signature, t.ts)],
);

/** One pg_stat_activity snapshot: counts per wait group, connections and the sampled sessions. */
export const dbmSnapshots = pgTable(
  'dbm_snapshots',
  {
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbmInstances.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    connections: integer('connections').notNull().default(0),
    active: integer('active').notNull().default(0),
    idleInTransaction: integer('idle_in_transaction').notNull().default(0),
    waiting: integer('waiting').notNull().default(0),
    blocked: integer('blocked').notNull().default(0),
    /** Non-idle sessions per wait group (CPU, Lock, IO …). */
    waitGroups: jsonObj<Record<string, number>>('wait_groups'),
  },
  (t) => [primaryKey({ columns: [t.instanceId, t.ts] })],
);

/** Non-idle sessions of each snapshot, query text obfuscated. */
export const dbmSamples = pgTable(
  'dbm_samples',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbmInstances.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    pid: integer('pid').notNull(),
    state: text('state').notNull(),
    waitEventType: text('wait_event_type'),
    waitEvent: text('wait_event'),
    waitGroup: text('wait_group').notNull(),
    durationMs: doublePrecision('duration_ms'),
    xactMs: doublePrecision('xact_ms'),
    query: text('query').notNull().default(''),
    signature: text('signature'),
    truncated: boolean('truncated').notNull().default(false),
    application: text('application'),
    client: text('client'),
    username: text('username'),
    database: text('database'),
    blockedBy: jsonArr<number>('blocked_by'),
    backendType: text('backend_type'),
  },
  (t) => [index('dbm_samples_ts_idx').on(t.instanceId, t.ts), index('dbm_samples_sig_idx').on(t.signature, t.ts)],
);

/** Instance-wide counters per collection (rates, gauges): see DBM_INSTANCE_SERIES. */
export const dbmInstanceStats = pgTable(
  'dbm_instance_stats',
  {
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbmInstances.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    intervalSec: integer('interval_sec').notNull(),
    values: jsonObj<Record<string, number>>('values'),
  },
  (t) => [primaryKey({ columns: [t.instanceId, t.ts] })],
);

/** Distinct explain plans per statement; a new plan hash for a signature is a plan change. */
export const dbmPlans = pgTable(
  'dbm_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbmInstances.id, { onDelete: 'cascade' }),
    signature: text('signature').notNull(),
    database: text('database'),
    planHash: text('plan_hash').notNull(),
    /** Obfuscated EXPLAIN (FORMAT JSON) output. */
    plan: jsonb('plan').$type<unknown>().notNull(),
    query: text('query').notNull().default(''),
    totalCost: doublePrecision('total_cost').notNull().default(0),
    planRows: doublePrecision('plan_rows').notNull().default(0),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    timesSeen: integer('times_seen').notNull().default(1),
  },
  (t) => [uniqueIndex('dbm_plans_hash_idx').on(t.instanceId, t.signature, t.planHash), index('dbm_plans_seen_idx').on(t.instanceId, t.lastSeenAt)],
);

export const dbmRecommendations = pgTable(
  'dbm_recommendations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => dbmInstances.id, { onDelete: 'cascade' }),
    /** kind + target: one row per finding, refreshed by every run. */
    key: text('key').notNull(),
    kind: text('kind').notNull(),
    severity: text('severity').notNull(),
    title: text('title').notNull(),
    target: text('target').notNull(),
    why: text('why').notNull(),
    fix: text('fix').notNull().default(''),
    details: jsonObj<Record<string, unknown>>('details'),
    signature: text('signature'),
    /** open | dismissed | resolved */
    status: text('status').notNull().default('open'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [uniqueIndex('dbm_recommendations_key_idx').on(t.instanceId, t.key)],
);

/** Data observability: freshness, volume, schema and null-rate monitors on tables. */
export const dbmMonitors = pgTable('dbm_monitors', {
  id: uuid('id').primaryKey().defaultRandom(),
  instanceId: uuid('instance_id')
    .notNull()
    .references(() => dbmInstances.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  database: text('database'),
  schemaName: text('schema_name').notNull().default('public'),
  tableName: text('table_name').notNull(),
  /** freshness | volume | schema | null_rate */
  kind: text('kind').notNull(),
  columnName: text('column_name'),
  config: jsonObj<Record<string, unknown>>('config'),
  intervalSec: integer('interval_sec').notNull().default(300),
  severity: text('severity').notNull().default('warning'),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  channelIds: jsonArr<string>('channel_ids'),
  enabled: boolean('enabled').notNull().default(true),
  /** ok | alert | learning | changed | no_data | error */
  state: text('state').notNull().default('no_data'),
  lastValue: doublePrecision('last_value'),
  lastLow: doublePrecision('last_low'),
  lastHigh: doublePrecision('last_high'),
  lastMessage: text('last_message'),
  lastCheckedAt: ts('last_checked_at'),
  lastChangeAt: ts('last_change_at'),
  /** Schema monitors: the columns seen by the last check. */
  columns: jsonArr<Record<string, unknown>>('columns'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const dbmMonitorResults = pgTable(
  'dbm_monitor_results',
  {
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => dbmMonitors.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    value: doublePrecision('value'),
    low: doublePrecision('low'),
    high: doublePrecision('high'),
    state: text('state').notNull(),
    message: text('message'),
  },
  (t) => [primaryKey({ columns: [t.monitorId, t.ts] })],
);

// ---------------------------------------------------------------- notebooks
// Investigation documents: Markdown plus live telemetry cells (shapes in shared/notebooks.ts).

export const notebooks = pgTable(
  'notebooks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    title: text('title').notNull(),
    /** Shown in the template gallery. */
    description: text('description').notNull().default(''),
    tags: jsonArr<string>('tags'),
    /** { preset } or { from, to } (epoch ms). */
    time: jsonObj<Record<string, unknown>>('time'),
    variables: jsonArr<Record<string, unknown>>('variables'),
    /** Ordered cells, including frozen snapshot data. */
    cells: jsonArr<Record<string, unknown>>('cells'),
    isTemplate: boolean('is_template').notNull().default(false),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    updatedById: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    /** Pinned to a service, or created from an alert or incident (shown on their pages). */
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'set null' }),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('notebooks_updated_idx').on(t.isTemplate, t.updatedAt),
    index('notebooks_service_idx').on(t.serviceId),
    index('notebooks_alert_idx').on(t.alertId),
    index('notebooks_incident_idx').on(t.incidentId),
  ]
);

/** Saved content per version (saves by one person within minutes update the latest version). */
export const notebookVersions = pgTable(
  'notebook_versions',
  {
    notebookId: uuid('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    summary: text('summary').notNull().default(''),
    /** title, tags, time, variables and cells. */
    content: jsonObj<Record<string, unknown>>('content'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.notebookId, t.version] })]
);

export const notebookComments = pgTable(
  'notebook_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    notebookId: uuid('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    /** Null for comments on the notebook itself. */
    cellId: text('cell_id'),
    /** The thread's first comment (replies are deleted with it). */
    parentId: uuid('parent_id'),
    body: text('body').notNull(),
    /** Mentioned user ids. */
    mentions: jsonArr<string>('mentions'),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    resolvedAt: ts('resolved_at'),
    resolvedById: uuid('resolved_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('notebook_comments_notebook_idx').on(t.notebookId, t.createdAt)]
);

/** Read-only links; the token is signed and names the share, so revoking or expiring the row kills it. */
export const notebookShares = pgTable(
  'notebook_shares',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    notebookId: uuid('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    createdById: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
    revokedAt: ts('revoked_at'),
    views: integer('views').notNull().default(0),
    lastViewedAt: ts('last_viewed_at'),
    /** Notebook content with every cell frozen when the link was made; null links show live data. */
    frozen: jsonb('frozen').$type<Record<string, unknown>>(),
  },
  (t) => [index('notebook_shares_notebook_idx').on(t.notebookId)]
);

export const notebookFavorites = pgTable(
  'notebook_favorites',
  {
    notebookId: uuid('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.notebookId, t.userId] })]
);

/** Last time each person opened a notebook (the "Recently viewed" list). */
export const notebookViews = pgTable(
  'notebook_views',
  {
    notebookId: uuid('notebook_id')
      .notNull()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    viewedAt: ts('viewed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.notebookId, t.userId] }), index('notebook_views_user_idx').on(t.userId, t.viewedAt)]
);

/** Weekly email/channel report of a fresh snapshot. */
export const notebookReports = pgTable(
  'notebook_reports',
  {
    notebookId: uuid('notebook_id')
      .primaryKey()
      .references(() => notebooks.id, { onDelete: 'cascade' }),
    enabled: boolean('enabled').notNull().default(true),
    /** 0 = Sunday … 6 = Saturday, in `timezone`. */
    weekday: integer('weekday').notNull().default(1),
    hour: integer('hour').notNull().default(9),
    timezone: text('timezone').notNull().default('UTC'),
    recipients: jsonArr<string>('recipients'),
    channelIds: jsonArr<string>('channel_ids'),
    createdById: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    nextRunAt: ts('next_run_at'),
    lastSentAt: ts('last_sent_at'),
    lastError: text('last_error'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('notebook_reports_next_idx').on(t.enabled, t.nextRunAt)]
);


// ---------------------------------------------------------------- siem
// Cloud SIEM (security/siem): detection rules over logs, security signals and threat intel.

/** Detection rules: out-of-the-box ones (with a catalog key) and custom ones. */
export const siemRules = pgTable(
  'siem_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Catalog key of an out-of-the-box rule; null for custom rules. */
    key: text('key'),
    name: text('name').notNull(),
    /** threshold | new_value | anomaly | impossible_travel | sequence | threat_intel */
    type: text('type').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    severity: text('severity').notNull().default('medium'),
    /** SiemRuleDefinition (shared/siem.ts). */
    definition: jsonObj<Record<string, unknown>>('definition'),
    suppression: jsonObj<Record<string, unknown>>('suppression'),
    keepAliveMinutes: integer('keep_alive_minutes').notNull().default(60),
    maxDurationMinutes: integer('max_duration_minutes').notNull().default(1440),
    tactic: text('tactic'),
    technique: text('technique'),
    description: text('description').notNull().default(''),
    /** Markdown triage steps shown on every signal of the rule. */
    triage: text('triage').notNull().default(''),
    tags: jsonArr<string>('tags'),
    pack: text('pack'),
    /** auto | page | notify | none */
    notify: text('notify').notNull().default('auto'),
    builtin: boolean('builtin').notNull().default(false),
    /** A builtin rule edited by a user. */
    modified: boolean('modified').notNull().default(false),
    version: integer('version').notNull().default(1),
    /** Logs before this moment have been evaluated. */
    cursorAt: ts('cursor_at'),
    /** When the rule was created or last enabled; new-value learning periods start here. */
    activeSince: ts('active_since').notNull().defaultNow(),
    lastRunAt: ts('last_run_at'),
    lastError: text('last_error'),
    lastDurationMs: integer('last_duration_ms'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('siem_rules_key_idx').on(t.key), index('siem_rules_enabled_idx').on(t.enabled)],
);

/** Earlier versions of a rule (the snapshot is the rule before the change that bumped `version`). */
export const siemRuleVersions = pgTable(
  'siem_rule_versions',
  {
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => siemRules.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    snapshot: jsonObj<Record<string, unknown>>('snapshot'),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.ruleId, t.version] })],
);

/** Learned state of stateful rules (values seen by new-value rules, last login places…). */
export const siemRuleState = pgTable(
  'siem_rule_state',
  {
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => siemRules.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: jsonObj<Record<string, unknown>>('value'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.ruleId, t.key] }), index('siem_rule_state_updated_idx').on(t.ruleId, t.updatedAt)],
);

export const siemSignals = pgTable(
  'siem_signals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ruleId: uuid('rule_id').references(() => siemRules.id, { onDelete: 'set null' }),
    ruleName: text('rule_name').notNull(),
    ruleType: text('rule_type').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull().default(''),
    severity: text('severity').notNull(),
    /** open | under_review | archived */
    status: text('status').notNull().default('open'),
    archiveReason: text('archive_reason'),
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    groupKey: text('group_key').notNull().default(''),
    groupValues: jsonObj<Record<string, string>>('group_values'),
    /** New detections with the same key merge into the signal while it is fresh. */
    suppressKey: text('suppress_key').notNull().default(''),
    entities: jsonArr<{ type: string; value: string }>('entities'),
    tactic: text('tactic'),
    technique: text('technique'),
    /** Detections merged into the signal. */
    count: integer('count').notNull().default(1),
    /** Logs that matched. */
    matchCount: integer('match_count').notNull().default(0),
    firstSeen: ts('first_seen').notNull(),
    lastSeen: ts('last_seen').notNull(),
    /** Most recent matching logs (LogEntry). */
    samples: jsonArr<Record<string, unknown>>('samples'),
    facts: jsonObj<Record<string, string | number>>('facts'),
    source: text('source'),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('siem_signals_last_seen_idx').on(t.lastSeen),
    index('siem_signals_status_idx').on(t.status, t.lastSeen),
    index('siem_signals_rule_idx').on(t.ruleId, t.suppressKey, t.lastSeen),
  ],
);

/** The entities of every signal, for the investigator. */
export const siemSignalEntities = pgTable(
  'siem_signal_entities',
  {
    signalId: uuid('signal_id')
      .notNull()
      .references(() => siemSignals.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    value: text('value').notNull(),
    lastSeen: ts('last_seen').notNull(),
  },
  (t) => [primaryKey({ columns: [t.signalId, t.type, t.value] }), index('siem_signal_entities_value_idx').on(t.type, t.value)],
);

/** Signal timeline: detections, status and assignee changes, pages and comments. */
export const siemSignalEvents = pgTable(
  'siem_signal_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    signalId: uuid('signal_id')
      .notNull()
      .references(() => siemSignals.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    text: text('text').notNull().default(''),
    meta: jsonObj<Record<string, unknown>>('meta'),
    createdAt: createdAt(),
  },
  (t) => [index('siem_signal_events_signal_idx').on(t.signalId, t.id)],
);

/** Logs matching a suppression's query never count for its rule (or for every rule). */
export const siemSuppressions = pgTable('siem_suppressions', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  ruleId: uuid('rule_id').references(() => siemRules.id, { onDelete: 'cascade' }),
  query: text('query').notNull(),
  reason: text('reason').notNull().default(''),
  enabled: boolean('enabled').notNull().default(true),
  expiresAt: ts('expires_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const siemIntelLists = pgTable('siem_intel_lists', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  enabled: boolean('enabled').notNull().default(true),
  severity: text('severity').notNull().default('high'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Indicators of compromise: an IP address, a network (CIDR) or a domain (matching its subdomains). */
export const siemIntelIndicators = pgTable(
  'siem_intel_indicators',
  {
    listId: uuid('list_id')
      .notNull()
      .references(() => siemIntelLists.id, { onDelete: 'cascade' }),
    /** Normalized: canonical IP or CIDR, lowercase domain. */
    value: text('value').notNull(),
    /** ip | cidr | domain */
    kind: text('kind').notNull(),
    threat: text('threat').notNull().default(''),
    confidence: integer('confidence'),
    description: text('description').notNull().default(''),
    addedAt: ts('added_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.listId, t.value] }), index('siem_intel_indicators_value_idx').on(t.value)],
);


// ---------------------------------------------------------------- cases
// Case management (projects, cases, activity) and incident collaboration integrations (Jira,
// ServiceNow, Slack, Teams, video bridge). Statuses, SLAs, sync settings and automation rules are
// JSON on the project; connector secrets are sealed with sealValue.

export const caseConnections = pgTable(
  'case_connections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** jira | servicenow | slack | teams | bridge */
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    config: jsonObj<Record<string, unknown>>('config'),
    /** Sealed JSON object of the secret fields (API tokens, passwords, signing secrets, webhook URLs). */
    secrets: text('secrets'),
    /** Path token of the inbound webhook (/cases/hooks/<kind>/<token>). */
    hookToken: text('hook_token').notNull(),
    /** untested | ok | error (last connection test or call). */
    status: text('status').notNull().default('untested'),
    lastError: text('last_error'),
    checkedAt: ts('checked_at'),
    /** Learned while testing: Jira account id, Slack team URL and bot user id. */
    identity: jsonObj<Record<string, unknown>>('identity'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('case_connections_hook_idx').on(t.hookToken)],
);

export const caseProjects = pgTable(
  'case_projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Case key prefix, e.g. OPS for OPS-123. */
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    nextNumber: integer('next_number').notNull().default(1),
    statuses: jsonArr<import('../shared/cases').CaseStatusDef>('statuses'),
    slas: jsonObj<import('../shared/cases').SlaPolicy>('slas'),
    rules: jsonArr<import('../shared/cases').CaseRule>('rules'),
    sync: jsonObj<import('../shared/cases').ProjectSync>('sync'),
    /** Channels that get SLA breach notices and rule notifications. */
    notifyChannelIds: jsonArr<string>('notify_channel_ids'),
    defaultAssigneeId: uuid('default_assignee_id').references(() => users.id, { onDelete: 'set null' }),
    defaultTeam: text('default_team'),
    archived: boolean('archived').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('case_projects_key_idx').on(t.key)],
);

export const cases = pgTable(
  'cases',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => caseProjects.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    status: text('status').notNull().default('open'),
    priority: text('priority').notNull().default('P3'),
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    team: text('team'),
    labels: jsonArr<string>('labels'),
    dueAt: ts('due_at'),
    source: jsonObj<import('../shared/cases').CaseSource>('source'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** First time somebody started on it (left a "to do" status or replied); stops the response SLA. */
    respondedAt: ts('responded_at'),
    closedAt: ts('closed_at'),
    /** SLA breach notices already sent ("response", "resolution"), so each fires once. */
    breaches: jsonArr<string>('breaches'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('cases_project_number_idx').on(t.projectId, t.number),
    index('cases_project_status_idx').on(t.projectId, t.status),
    index('cases_assignee_idx').on(t.assigneeId),
    index('cases_updated_idx').on(t.updatedAt),
  ],
);

export const caseLinks = pgTable(
  'case_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => cases.id, { onDelete: 'cascade' }),
    /** alert | incident | monitor | service | signal | finding | notebook | case | url */
    kind: text('kind').notNull(),
    ref: text('ref').notNull(),
    title: text('title').notNull().default(''),
    url: text('url'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('case_links_unique_idx').on(t.caseId, t.kind, t.ref), index('case_links_ref_idx').on(t.kind, t.ref)],
);

export const caseComments = pgTable(
  'case_comments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => cases.id, { onDelete: 'cascade' }),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    /** Display name for comments from Jira, ServiceNow, Slack or automation. */
    authorName: text('author_name').notNull().default(''),
    body: text('body').notNull(),
    /** opsvorn | jira | servicenow | slack | rule */
    source: text('source').notNull().default('opsvorn'),
    mentions: jsonArr<string>('mentions'),
    /** Comment id in the synced ticket; inbound comments are deduplicated on it. */
    externalId: text('external_id'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('case_comments_case_idx').on(t.caseId, t.createdAt), uniqueIndex('case_comments_external_idx').on(t.caseId, t.externalId)],
);

export const caseActivity = pgTable(
  'case_activity',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => cases.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    body: text('body').notNull().default(''),
    meta: jsonObj<Record<string, unknown>>('meta'),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorName: text('actor_name').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [index('case_activity_case_idx').on(t.caseId, t.seq)],
);

export const caseWatchers = pgTable(
  'case_watchers',
  {
    caseId: uuid('case_id')
      .notNull()
      .references(() => cases.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.caseId, t.userId] }), index('case_watchers_user_idx').on(t.userId)],
);

export const caseAttachments = pgTable(
  'case_attachments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    caseId: uuid('case_id')
      .notNull()
      .references(() => cases.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    /** Base64 file contents (attachments are capped at a few MB). */
    data: text('data').notNull(),
    uploadedBy: uuid('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('case_attachments_case_idx').on(t.caseId)],
);

export const caseViews = pgTable(
  'case_views',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    shared: boolean('shared').notNull().default(false),
    layout: text('layout').notNull().default('list'),
    filters: jsonObj<import('../shared/cases').CaseFilters>('filters'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('case_views_owner_idx').on(t.ownerId)],
);

export const caseTemplates = pgTable('case_templates', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** null: available in every project. */
  projectId: uuid('project_id').references(() => caseProjects.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  title: text('title').notNull().default(''),
  description: text('description').notNull().default(''),
  priority: text('priority').notNull().default('P3'),
  labels: jsonArr<string>('labels'),
  team: text('team'),
  assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Jira issues / ServiceNow records synced with a case or an incident. */
export const caseTickets = pgTable(
  'case_tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => caseConnections.id, { onDelete: 'cascade' }),
    caseId: uuid('case_id').references(() => cases.id, { onDelete: 'cascade' }),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'cascade' }),
    /** Jira issue id / ServiceNow sys_id. */
    externalId: text('external_id').notNull(),
    /** OPS-12 / INC0010042 */
    externalKey: text('external_key').notNull(),
    url: text('url').notNull(),
    remoteStatus: text('remote_status'),
    syncedAt: ts('synced_at'),
    error: text('error'),
    /** Last incident timeline entry (seq) mirrored to the ticket. */
    cursor: bigint('cursor', { mode: 'number' }).notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('case_tickets_external_idx').on(t.connectionId, t.externalId),
    index('case_tickets_case_idx').on(t.caseId),
    index('case_tickets_incident_idx').on(t.incidentId),
  ],
);

/** Per-incident Slack channels, video bridges and Teams card streams. */
export const caseIncidentLinks = pgTable(
  'case_incident_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    incidentId: uuid('incident_id')
      .notNull()
      .references(() => incidents.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => caseConnections.id, { onDelete: 'cascade' }),
    /** slack | teams | bridge */
    kind: text('kind').notNull(),
    /** Slack channel id. */
    externalId: text('external_id'),
    name: text('name').notNull().default(''),
    url: text('url'),
    /** pending | active | archived | error */
    status: text('status').notNull().default('pending'),
    error: text('error'),
    /** Last incident timeline entry (seq) mirrored out. */
    cursor: bigint('cursor', { mode: 'number' }).notNull().default(0),
    meta: jsonObj<Record<string, unknown>>('meta'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('case_incident_links_unique_idx').on(t.incidentId, t.connectionId), index('case_incident_links_external_idx').on(t.kind, t.externalId)],
);


// ---------------------------------------------------------------- catalog

/** GitHub repositories the software catalog syncs entity definitions from (catalog-info.yaml, service.datadog.yaml…). */
export const catalogGitSources = pgTable('catalog_git_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** owner/repo */
  repo: text('repo').notNull(),
  branch: text('branch').notNull().default('main'),
  /** Directory inside the repository to scan ('' = whole repository). */
  path: text('path').notNull().default(''),
  /** GitHub REST API base (GitHub Enterprise: https://ghe.example.com/api/v3). */
  apiUrl: text('api_url').notNull().default('https://api.github.com'),
  /** Sealed access token (contents: read), or null for public repositories. */
  token: text('token'),
  intervalMinutes: integer('interval_minutes').notNull().default(15),
  enabled: boolean('enabled').notNull().default(true),
  lastSyncAt: ts('last_sync_at'),
  /** ok | error | never */
  lastStatus: text('last_status').notNull().default('never'),
  lastError: text('last_error'),
  lastCommit: text('last_commit'),
  lastStats: jsonObj<Record<string, number>>('last_stats'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/**
 * Catalog entities: systems, APIs, datastores, queues and teams, plus catalog-only fields of
 * services (system, type, languages, relations, provenance). Service ownership fields stay in
 * service_definitions so the rest of Opsvorn keeps one source of truth for them.
 */
export const catalogEntities = pgTable(
  'catalog_entities',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** service | system | api | datastore | queue | team */
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    title: text('title'),
    description: text('description').notNull().default(''),
    owner: text('owner'),
    tier: text('tier'),
    lifecycle: text('lifecycle'),
    oncallServiceId: uuid('oncall_service_id').references(() => services.id, { onDelete: 'set null' }),
    system: text('system'),
    type: text('type'),
    languages: jsonArr<string>('languages'),
    runbookUrl: text('runbook_url'),
    repoUrl: text('repo_url'),
    docsUrl: text('docs_url'),
    chatChannel: text('chat_channel'),
    links: jsonArr<{ name: string; url: string; type: string }>('links'),
    contacts: jsonArr<{ type: string; contact: string; name?: string }>('contacts'),
    tags: jsonArr<string>('tags'),
    /** [{ type: dependsOn | providesApi | consumesApi | partOf, target: "kind:name" }] */
    relations: jsonArr<{ type: string; target: string }>('relations'),
    /** Kind-specific extras (API definition URL, team members…). */
    spec: jsonObj<Record<string, unknown>>('spec'),
    /** ui | api | git */
    source: text('source').notNull().default('ui'),
    gitSourceId: uuid('git_source_id').references(() => catalogGitSources.id, { onDelete: 'set null' }),
    /** File the definition came from (git sources). */
    path: text('path'),
    sourceHash: text('source_hash'),
    /** Field values as last synced from git: the base of the three-way merge with local edits. */
    synced: jsonObj<Record<string, unknown>>('synced'),
    /** Fields changed both locally and in git since the last sync: { field: { local, remote, at } }. */
    conflicts: jsonObj<Record<string, { local: unknown; remote: unknown; at: string }>>('conflicts'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('catalog_entities_ref_idx').on(t.kind, t.name), index('catalog_entities_git_idx').on(t.gitSourceId)],
);

/** Scorecard rules: built-in best practices and custom expressions over entity facts. */
export const catalogScorecardRules = pgTable('catalog_scorecard_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Stable key (built-ins: "has-owner"…; custom: generated from the name). */
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  /** Scorecard the rule belongs to, e.g. "Production readiness". */
  scorecard: text('scorecard').notNull(),
  /** 1 bronze | 2 silver | 3 gold */
  level: integer('level').notNull().default(1),
  builtin: boolean('builtin').notNull().default(false),
  expression: text('expression').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** Entity kinds the rule applies to. */
  kinds: jsonArr<string>('kinds'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Latest outcome of each rule for each entity ("kind:name"). */
export const catalogScorecardResults = pgTable(
  'catalog_scorecard_results',
  {
    entityRef: text('entity_ref').notNull(),
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => catalogScorecardRules.id, { onDelete: 'cascade' }),
    /** pass | fail | error */
    outcome: text('outcome').notNull(),
    message: text('message'),
    evaluatedAt: ts('evaluated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.entityRef, t.ruleId] }), index('catalog_scorecard_results_rule_idx').on(t.ruleId)],
);

/** Daily scorecard snapshot per entity, for trends and team rollups. */
export const catalogScorecardHistory = pgTable(
  'catalog_scorecard_history',
  {
    day: date('day', { mode: 'string' }).notNull(),
    entityRef: text('entity_ref').notNull(),
    owner: text('owner'),
    level: integer('level').notNull().default(0),
    score: doublePrecision('score').notNull().default(0),
    passed: integer('passed').notNull().default(0),
    total: integer('total').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.entityRef] })],
);

/** Facts gathered about each entity by the last evaluation (telemetry, monitors, SLOs, alerts, deploys…). */
export const catalogFacts = pgTable('catalog_facts', {
  entityRef: text('entity_ref').primaryKey(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  /** Where the entity was found: definition, git, apm, logs, rum, oncall. */
  sources: jsonArr<string>('sources'),
  facts: jsonObj<Record<string, unknown>>('facts'),
  evaluatedAt: ts('evaluated_at').notNull(),
});


// ---------------------------------------------------------------- network

/** SNMP devices polled by the network area (telemetry/network/devices.ts). */
export const networkDevices = pgTable(
  'network_devices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull().unique(),
    /** Address polled over SNMP: an IPv4/IPv6 address or a DNS name. */
    host: text('host').notNull(),
    port: integer('port').notNull().default(161),
    /** Private location it is reached from; null: from Opsvorn. */
    locationId: text('location_id').references(() => locations.id, { onDelete: 'restrict' }),
    /** '2c' or '1'. */
    version: text('version').notNull().default('2c'),
    /** Community string, sealed with the instance secret (telemetry/intake/secrets.ts). */
    community: text('community').notNull().default(''),
    /** Device profile id ('auto' picks one from sysObjectID). */
    profile: text('profile').notNull().default('auto'),
    intervalSeconds: integer('interval_seconds').notNull().default(60),
    timeoutMs: integer('timeout_ms').notNull().default(2000),
    retries: integer('retries').notNull().default(1),
    enabled: boolean('enabled').notNull().default(true),
    tags: jsonObj<Record<string, string>>('tags'),
    /** Service paged when the device is unreachable or an interface goes down (null: no paging). */
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    severity: text('severity').notNull().default('high'),
    alertInterfaces: boolean('alert_interfaces').notNull().default(true),
    /** pending | up | warning | down | paused */
    status: text('status').notNull().default('pending'),
    sysName: text('sys_name'),
    sysDescr: text('sys_descr'),
    sysObjectId: text('sys_object_id'),
    sysLocation: text('sys_location'),
    sysContact: text('sys_contact'),
    vendor: text('vendor'),
    uptimeSeconds: doublePrecision('uptime_seconds'),
    cpuPct: doublePrecision('cpu_pct'),
    memPct: doublePrecision('mem_pct'),
    lastPollAt: ts('last_poll_at'),
    lastOkAt: ts('last_ok_at'),
    nextPollAt: ts('next_poll_at'),
    /** Consecutive failed polls (drives the backoff and the unreachable alert). */
    failures: integer('failures').notNull().default(0),
    lastError: text('last_error'),
    pollMs: integer('poll_ms'),
    lastChangeAt: ts('last_change_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('network_devices_next_poll_idx').on(t.nextPollAt)],
);

/** Interfaces of a polled device with their latest rates (raw counters kept for the next poll). */
export const networkInterfaces = pgTable(
  'network_interfaces',
  {
    deviceId: uuid('device_id')
      .notNull()
      .references(() => networkDevices.id, { onDelete: 'cascade' }),
    ifIndex: integer('if_index').notNull(),
    name: text('name').notNull().default(''),
    alias: text('alias').notNull().default(''),
    descr: text('descr').notNull().default(''),
    type: integer('type'),
    mac: text('mac'),
    speedBps: doublePrecision('speed_bps'),
    mtu: integer('mtu'),
    /** up | down | testing | unknown */
    adminStatus: text('admin_status').notNull().default('unknown'),
    /** up | down | testing | dormant | notPresent | lowerLayerDown | unknown */
    operStatus: text('oper_status').notNull().default('unknown'),
    /** Page when this interface goes down (with the device's alertInterfaces and service). */
    alerting: boolean('alerting').notNull().default(true),
    inBps: doublePrecision('in_bps'),
    outBps: doublePrecision('out_bps'),
    inPps: doublePrecision('in_pps'),
    outPps: doublePrecision('out_pps'),
    /** Errors and discards per second. */
    inErrors: doublePrecision('in_errors'),
    outErrors: doublePrecision('out_errors'),
    inDiscards: doublePrecision('in_discards'),
    outDiscards: doublePrecision('out_discards'),
    counters: jsonObj<Record<string, number>>('counters'),
    lastChangeAt: ts('last_change_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.deviceId, t.ifIndex] })],
);

/** SNMP traps and informs received by the trap listener. */
export const networkTraps = pgTable(
  'network_traps',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    receivedAt: ts('received_at').notNull().defaultNow(),
    sourceIp: text('source_ip').notNull(),
    deviceId: uuid('device_id').references(() => networkDevices.id, { onDelete: 'set null' }),
    /** The device (or exporter / host) name the source address resolved to when received. */
    sourceName: text('source_name'),
    /** '1', '2c' or 'inform'. */
    version: text('version').notNull(),
    trapOid: text('trap_oid').notNull(),
    trapName: text('trap_name').notNull(),
    /** critical | warning | info | ok */
    severity: text('severity').notNull().default('info'),
    summary: text('summary').notNull().default(''),
    uptimeSeconds: doublePrecision('uptime_seconds'),
    varbinds: jsonArr<import('../shared/network').TrapVarbind>('varbinds'),
  },
  (t) => [index('network_traps_received_idx').on(t.receivedAt), index('network_traps_device_idx').on(t.deviceId, t.receivedAt)],
);

/** Routers, switches and hosts that send NetFlow, IPFIX or sFlow. */
export const networkExporters = pgTable('network_exporters', {
  ip: text('ip').primaryKey(),
  /** Display name (set by hand, or the matching device / host). */
  name: text('name'),
  formats: jsonArr<string>('formats'),
  samplingRate: integer('sampling_rate'),
  datagrams: bigint('datagrams', { mode: 'number' }).notNull().default(0),
  flows: bigint('flows', { mode: 'number' }).notNull().default(0),
  /** sFlow counter samples and names per ifIndex. */
  interfaces: jsonObj<Record<string, import('../shared/network').ExporterInterface>>('interfaces'),
  firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
});

const networkFlowColumns = () => ({
  /** Bucket start (minute or hour). */
  ts: ts('ts').notNull(),
  exporter: text('exporter').notNull(),
  srcIp: text('src_ip').notNull(),
  dstIp: text('dst_ip').notNull(),
  protocol: integer('protocol').notNull(),
  /** Service port of the conversation (the well-known side), 0 for portless protocols. */
  port: integer('port').notNull(),
  srcName: text('src_name'),
  srcKind: text('src_kind'),
  srcService: text('src_service'),
  dstName: text('dst_name'),
  dstKind: text('dst_kind'),
  dstService: text('dst_service'),
  bytes: doublePrecision('bytes').notNull(),
  packets: doublePrecision('packets').notNull(),
  flows: doublePrecision('flows').notNull(),
  /** TCP flags seen in the bucket (OR). */
  tcpFlags: integer('tcp_flags').notNull().default(0),
});

/** Conversations per minute (sampling applied, enriched with hosts and services when aggregated). */
export const networkFlows = pgTable('network_flows', networkFlowColumns(), (t) => [index('network_flows_ts_idx').on(t.ts)]);

/** Conversations per hour, rolled up from network_flows for long time ranges. */
export const networkFlowsHourly = pgTable('network_flows_hourly', networkFlowColumns(), (t) => [index('network_flows_hourly_ts_idx').on(t.ts)]);

const networkFlowInterfaceColumns = () => ({
  ts: ts('ts').notNull(),
  exporter: text('exporter').notNull(),
  ifIndex: integer('if_index').notNull(),
  /** 'in' (ingress interface) or 'out' (egress interface). */
  direction: text('direction').notNull(),
  bytes: doublePrecision('bytes').notNull(),
  packets: doublePrecision('packets').notNull(),
  flows: doublePrecision('flows').notNull(),
});

/** Traffic per exporter interface per minute. */
export const networkFlowInterfaces = pgTable('network_flow_interfaces', networkFlowInterfaceColumns(), (t) => [
  index('network_flow_interfaces_ts_idx').on(t.ts),
]);

export const networkFlowInterfacesHourly = pgTable('network_flow_interfaces_hourly', networkFlowInterfaceColumns(), (t) => [
  index('network_flow_interfaces_hourly_ts_idx').on(t.ts),
]);

/** Names for addresses and blocks (pods, VPCs, partners) used to enrich flows. */
export const networkEndpoints = pgTable('network_endpoints', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** An IP address or a CIDR block. */
  cidr: text('cidr').notNull().unique(),
  name: text('name').notNull(),
  /** pod | service | vm | network | external | custom */
  kind: text('kind').notNull().default('custom'),
  service: text('service'),
  tags: jsonObj<Record<string, string>>('tags'),
  /** Who maintains the entry: api, ui, kubernetes, demo… */
  source: text('source').notNull().default('ui'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Scheduled traceroutes to a target. */
export const networkPathTests = pgTable(
  'network_path_tests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    target: text('target').notNull(),
    /** Private location it is reached from; null: from Opsvorn. */
    locationId: text('location_id').references(() => locations.id, { onDelete: 'restrict' }),
    maxHops: integer('max_hops').notNull().default(20),
    intervalSeconds: integer('interval_seconds').notNull().default(300),
    enabled: boolean('enabled').notNull().default(true),
    tags: jsonObj<Record<string, string>>('tags'),
    /** Service paged when the target stops being reachable (null: no paging). */
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    severity: text('severity').notNull().default('high'),
    /** pending | reachable | unreachable | error | unsupported | paused */
    status: text('status').notNull().default('pending'),
    lastRunAt: ts('last_run_at'),
    nextRunAt: ts('next_run_at'),
    lastLatencyMs: doublePrecision('last_latency_ms'),
    lastLossPct: doublePrecision('last_loss_pct'),
    lastHopCount: integer('last_hop_count'),
    lastHops: jsonArr<import('../shared/network').PathHop>('last_hops'),
    pathHash: text('path_hash'),
    lastChangeAt: ts('last_change_at'),
    lastError: text('last_error'),
    failures: integer('failures').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('network_path_tests_next_run_idx').on(t.nextRunAt)],
);

export const networkPathRuns = pgTable(
  'network_path_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    testId: uuid('test_id')
      .notNull()
      .references(() => networkPathTests.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    reached: boolean('reached').notNull(),
    latencyMs: doublePrecision('latency_ms'),
    lossPct: doublePrecision('loss_pct'),
    hopCount: integer('hop_count').notNull().default(0),
    hops: jsonArr<import('../shared/network').PathHop>('hops'),
    pathHash: text('path_hash'),
    changed: boolean('changed').notNull().default(false),
    error: text('error'),
  },
  (t) => [index('network_path_runs_test_idx').on(t.testId, t.ts)],
);

/** CIDR scans for SNMP agents. */
export const networkDiscoveries = pgTable('network_discoveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  cidr: text('cidr').notNull(),
  port: integer('port').notNull().default(161),
  /** Sealed community used for the scan (and for devices added from it). */
  community: text('community').notNull().default(''),
  /** Private location the scan runs from (devices added from it are polled from there); null: Opsvorn. */
  locationId: text('location_id').references(() => locations.id, { onDelete: 'cascade' }),
  /** running | done | failed */
  status: text('status').notNull().default('running'),
  total: integer('total').notNull().default(0),
  scanned: integer('scanned').notNull().default(0),
  found: jsonArr<import('../shared/network').DiscoveredAgent>('found'),
  error: text('error'),
  startedBy: text('started_by'),
  startedAt: ts('started_at').notNull().defaultNow(),
  finishedAt: ts('finished_at'),
});


// ---------------------------------------------------------------- cost

/** A scheduled pull of billing exports (FOCUS, AWS CUR, Azure, GCP) from a URL or a bucket. */
export const costSources = pgTable('cost_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** url | s3 | gcs | azure_blob */
  kind: text('kind').notNull(),
  /** auto | focus | aws_cur | azure | gcp */
  format: text('format').notNull().default('auto'),
  /** Non-secret settings (URL, bucket, prefix, region, endpoint, container, cloud account id…). */
  config: jsonObj<Record<string, unknown>>('config'),
  /** Credentials as JSON sealed with sealValue; never returned by the API. */
  secrets: text('secrets'),
  scheduleMinutes: integer('schedule_minutes').notNull().default(1440),
  enabled: boolean('enabled').notNull().default(true),
  /** pending | running | ok | error */
  lastStatus: text('last_status').notNull().default('pending'),
  lastError: text('last_error'),
  lastRunAt: ts('last_run_at'),
  nextRunAt: ts('next_run_at'),
  /** Object key → ETag of files already imported, so unchanged exports are skipped. */
  state: jsonObj<{ objects?: Record<string, string> }>('state'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** One import (upload, URL fetch or source run). Its rows count only once the import is ok. */
export const costImports = pgTable(
  'cost_imports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceId: uuid('source_id').references(() => costSources.id, { onDelete: 'set null' }),
    name: text('name').notNull(),
    /** focus | aws_cur | azure | gcp, detected from the first file's header. */
    format: text('format'),
    /** staged | ok | error | superseded (every row replaced by a newer import) */
    status: text('status').notNull().default('staged'),
    files: integer('files').notNull().default(0),
    bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
    rowsRead: integer('rows_read').notNull().default(0),
    rowsSkipped: integer('rows_skipped').notNull().default(0),
    itemsStored: integer('items_stored').notNull().default(0),
    /** Billing periods covered; committing replaces other imports' rows in the same scopes. */
    scopes: jsonArr<import('../shared/cost').CostImportScope>('scopes'),
    total: doublePrecision('total').notNull().default(0),
    currency: text('currency'),
    firstDay: date('first_day', { mode: 'string' }),
    lastDay: date('last_day', { mode: 'string' }),
    warnings: jsonArr<string>('warnings'),
    error: text('error'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('cost_imports_created_idx').on(t.createdAt)],
);

/** Daily cost rows normalized from every billing format (FOCUS-like), plus their allocation. */
export const costItems = pgTable(
  'cost_items',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    importId: uuid('import_id')
      .notNull()
      .references(() => costImports.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    /** YYYY-MM of the invoice the charge belongs to. */
    billingPeriod: text('billing_period').notNull(),
    /** aws | azure | gcp | a slug of the FOCUS provider name */
    provider: text('provider').notNull(),
    billingAccountId: text('billing_account_id').notNull().default(''),
    billingAccountName: text('billing_account_name'),
    subAccountId: text('sub_account_id').notNull().default(''),
    subAccountName: text('sub_account_name'),
    service: text('service').notNull().default(''),
    serviceCategory: text('service_category').notNull().default(''),
    region: text('region').notNull().default(''),
    resourceId: text('resource_id').notNull().default(''),
    usageType: text('usage_type').notNull().default(''),
    /** Usage | Purchase | Tax | Credit | Adjustment */
    chargeCategory: text('charge_category').notNull().default('Usage'),
    /** Standard | Committed | Dynamic | Other | '' */
    pricingCategory: text('pricing_category').notNull().default(''),
    tags: jsonObj<Record<string, string>>('tags'),
    currency: text('currency').notNull().default('USD'),
    billedCost: doublePrecision('billed_cost').notNull().default(0),
    /** Amortized cost (commitment fees spread over covered usage). */
    effectiveCost: doublePrecision('effective_cost').notNull().default(0),
    listCost: doublePrecision('list_cost').notNull().default(0),
    usageQuantity: doublePrecision('usage_quantity').notNull().default(0),
    usageUnit: text('usage_unit').notNull().default(''),
    team: text('team'),
    teamRuleId: uuid('team_rule_id').references(() => costAllocRules.id, { onDelete: 'set null' }),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    serviceRuleId: uuid('service_rule_id').references(() => costAllocRules.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('cost_items_day_idx').on(t.day),
    index('cost_items_scope_idx').on(t.provider, t.billingAccountId, t.billingPeriod),
    index('cost_items_import_idx').on(t.importId),
  ],
);

/** Ordered allocation rules: the first matching rule sets the team and/or the Opsvorn service. */
export const costAllocRules = pgTable('cost_alloc_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  position: integer('position').notNull().default(0),
  enabled: boolean('enabled').notNull().default(true),
  match: jsonObj<import('../shared/cost').CostRuleMatch>('match'),
  action: jsonb('action').$type<import('../shared/cost').CostRuleAction>().notNull(),
  /** Cost and rows claimed at the last allocation run. */
  stats: jsonObj<import('../shared/cost').CostRuleStats>('stats'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Per-day fractions of a split rule (team names or Opsvorn service ids); they sum to 1. */
export const costAllocSplits = pgTable(
  'cost_alloc_splits',
  {
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => costAllocRules.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    target: text('target').notNull(),
    fraction: doublePrecision('fraction').notNull(),
  },
  (t) => [primaryKey({ columns: [t.ruleId, t.day, t.target] })],
);

export const costBudgets = pgTable('cost_budgets', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  filter: jsonObj<import('../shared/cost').CostFilter>('filter'),
  /** monthly | quarterly | yearly */
  period: text('period').notNull().default('monthly'),
  amount: doublePrecision('amount').notNull(),
  /** effective (amortized) | billed | list */
  metric: text('metric').notNull().default('effective'),
  /** Percentages of the amount that trigger notices. */
  thresholds: jsonArr<number>('thresholds'),
  forecastAlerts: boolean('forecast_alerts').notNull().default(true),
  channelIds: jsonArr<string>('channel_ids'),
  /** Page this service when the budget is exceeded (actual ≥ 100%). */
  pageServiceId: uuid('page_service_id').references(() => services.id, { onDelete: 'set null' }),
  enabled: boolean('enabled').notNull().default(true),
  /** Notices already sent in the current period. */
  state: jsonObj<import('../shared/cost').CostBudgetState>('state'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** A day whose cost for one provider/account/cloud service was far above its baseline. */
export const costAnomalies = pgTable(
  'cost_anomalies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scopeKey: text('scope_key').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    provider: text('provider').notNull(),
    billingAccountId: text('billing_account_id').notNull().default(''),
    accountName: text('account_name'),
    service: text('service').notNull().default(''),
    actual: doublePrecision('actual').notNull(),
    expected: doublePrecision('expected').notNull(),
    /** Robust spread of the baseline (1.4826 × MAD, floored). */
    spread: doublePrecision('spread').notNull(),
    score: doublePrecision('score').notNull(),
    /** open | acknowledged | resolved | dismissed */
    status: text('status').notNull().default('open'),
    contributors: jsonArr<import('../shared/cost').CostAnomalyContributor>('contributors'),
    team: text('team'),
    opsvornServiceId: uuid('opsvorn_service_id').references(() => services.id, { onDelete: 'set null' }),
    /** Alert paged for the anomaly (alerts.id). */
    alertId: integer('alert_id'),
    notifiedAt: ts('notified_at'),
    resolvedAt: ts('resolved_at'),
    acknowledgedBy: uuid('acknowledged_by').references(() => users.id, { onDelete: 'set null' }),
    note: text('note'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('cost_anomalies_scope_day_idx').on(t.scopeKey, t.day), index('cost_anomalies_day_idx').on(t.day)],
);

/** Cost divided by a telemetry query (orders, requests…) per day. */
export const costUnitMetrics = pgTable('cost_unit_metrics', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  query: jsonb('query').$type<import('../shared/query').TelemetryQuery>().notNull(),
  /** Singular label of the denominator, e.g. "order". */
  unit: text('unit').notNull().default('unit'),
  filter: jsonObj<import('../shared/cost').CostFilter>('filter'),
  metric: text('metric').notNull().default('effective'),
  /** Optional target cost per unit, drawn on the chart. */
  target: doublePrecision('target'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** What was written to the cost.amortized metric per UTC day, so later syncs write only deltas. */
export const costMetricDays = pgTable('cost_metric_days', {
  day: date('day', { mode: 'string' }).primaryKey(),
  /** Written total per series (the tag set as JSON). */
  values: jsonObj<Record<string, number>>('values'),
  revision: integer('revision').notNull().default(0),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------- pipelines

/** Ingest-edge pipelines (telemetry/pipelines): ordered processors run on logs or spans before storage. */
export const ingestPipelines = pgTable(
  'ingest_pipelines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** logs | spans */
    signal: text('signal').notNull().default('logs'),
    /** Search query selecting the events the pipeline processes ('' = all). */
    filter: text('filter').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    position: integer('position').notNull().default(0),
    processors: jsonArr<import('../shared/pipelines').PipelineProcessor>('processors'),
    /** Bumped on every change; each version is kept in ingest_pipeline_versions. */
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('ingest_pipelines_signal_idx').on(t.signal, t.position)],
);

export const ingestPipelineVersions = pgTable(
  'ingest_pipeline_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pipelineId: uuid('pipeline_id')
      .notNull()
      .references(() => ingestPipelines.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    snapshot: jsonb('snapshot').$type<import('../shared/pipelines').PipelineSnapshot>().notNull(),
    /** created | updated | restored v3 … */
    note: text('note').notNull().default(''),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorName: text('actor_name'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('ingest_pipeline_versions_uq').on(t.pipelineId, t.version)],
);

/** Daily ingest quotas (events or bytes) per service, source or query, reset at midnight UTC. */
export const ingestQuotas = pgTable('ingest_quotas', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  signal: text('signal').notNull().default('logs'),
  query: text('query').notNull().default(''),
  /** none | service | source | host | env: one counter per value of this field. */
  groupBy: text('group_by').notNull().default('none'),
  /** events | bytes */
  unit: text('unit').notNull().default('events'),
  dailyLimit: bigint('daily_limit', { mode: 'number' }).notNull(),
  warnPercent: integer('warn_percent').notNull().default(80),
  /** drop | sample | alert: what happens once the limit is reached. */
  action: text('action').notNull().default('drop'),
  samplePercent: integer('sample_percent').notNull().default(10),
  channelIds: jsonArr<string>('channel_ids'),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const ingestQuotaUsage = pgTable(
  'ingest_quota_usage',
  {
    quotaId: uuid('quota_id')
      .notNull()
      .references(() => ingestQuotas.id, { onDelete: 'cascade' }),
    /** UTC day. */
    day: date('day', { mode: 'string' }).notNull(),
    /** Value of the group-by field ('' when the quota is not grouped). */
    key: text('key').notNull().default(''),
    events: bigint('events', { mode: 'number' }).notNull().default(0),
    bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
    droppedEvents: bigint('dropped_events', { mode: 'number' }).notNull().default(0),
    droppedBytes: bigint('dropped_bytes', { mode: 'number' }).notNull().default(0),
    /** Set once by whichever node first notices the warning threshold (so only one notifies). */
    warnedAt: ts('warned_at'),
    exceededAt: ts('exceeded_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.quotaId, t.day, t.key] }), index('ingest_quota_usage_day_idx').on(t.day)],
);

/** Sensitive Data Scanner rules: a library pattern or a custom regex, a scope, targets and an action. */
export const sdsRules = pgTable('sds_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  /** Library pattern id (credit_card, iban…) or null for a custom regex. */
  libraryId: text('library_id'),
  pattern: text('pattern').notNull().default(''),
  keywords: jsonArr<string>('keywords'),
  /** Keywords must appear within this many characters before a match. */
  proximity: integer('proximity').notNull().default(40),
  signals: jsonArr<string>('signals'),
  scope: text('scope').notNull().default(''),
  targets: jsonObj<import('../shared/pipelines').SdsTargets>('targets'),
  /** redact | mask | hash | tag */
  action: text('action').notNull().default('redact'),
  replacement: text('replacement').notNull().default('[REDACTED]'),
  maskKeep: integer('mask_keep').notNull().default(4),
  enabled: boolean('enabled').notNull().default(true),
  position: integer('position').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Match counts per hour, rule, signal, service and field. The matched values are never stored. */
export const sdsFindings = pgTable(
  'sds_findings',
  {
    hour: ts('hour').notNull(),
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => sdsRules.id, { onDelete: 'cascade' }),
    signal: text('signal').notNull(),
    service: text('service').notNull().default(''),
    field: text('field').notNull().default(''),
    count: bigint('count', { mode: 'number' }).notNull().default(0),
    events: bigint('events', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.hour, t.ruleId, t.signal, t.service, t.field] }), index('sds_findings_rule_idx').on(t.ruleId, t.hour)],
);

/** Archives (local or S3-compatible object storage) and forwarders (HTTP, Splunk, Elasticsearch…). */
export const pipelineDestinations = pgTable('pipeline_destinations', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** archive | forwarder */
  kind: text('kind').notNull(),
  /** local | s3 | http | splunk_hec | elasticsearch | datadog | syslog | otlp */
  type: text('type').notNull(),
  signal: text('signal').notNull().default('logs'),
  query: text('query').notNull().default(''),
  /** Also receive events that exclusion filters or quotas dropped before storage. */
  includeDropped: boolean('include_dropped').notNull().default(false),
  enabled: boolean('enabled').notNull().default(true),
  config: jsonObj<Record<string, unknown>>('config'),
  /** Secret settings (tokens, keys, passwords), sealed with the instance secret. */
  secrets: jsonObj<Record<string, string>>('secrets'),
  sentEvents: bigint('sent_events', { mode: 'number' }).notNull().default(0),
  sentBytes: bigint('sent_bytes', { mode: 'number' }).notNull().default(0),
  failedBatches: bigint('failed_batches', { mode: 'number' }).notNull().default(0),
  deadLetterEvents: bigint('dead_letter_events', { mode: 'number' }).notNull().default(0),
  droppedEvents: bigint('dropped_events', { mode: 'number' }).notNull().default(0),
  lastSuccessAt: ts('last_success_at'),
  lastErrorAt: ts('last_error_at'),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Manifest of archive files (gzip NDJSON), used to find the files a rehydration reads. */
export const pipelineArchiveFiles = pgTable(
  'pipeline_archive_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    destinationId: uuid('destination_id')
      .notNull()
      .references(() => pipelineDestinations.id, { onDelete: 'cascade' }),
    path: text('path').notNull(),
    minTs: ts('min_ts').notNull(),
    maxTs: ts('max_ts').notNull(),
    events: integer('events').notNull(),
    bytes: bigint('bytes', { mode: 'number' }).notNull(),
    rawBytes: bigint('raw_bytes', { mode: 'number' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('pipeline_archive_files_range_idx').on(t.destinationId, t.minTs, t.maxTs)],
);

/** Rehydration jobs: archived logs read back into the log store, tagged rehydrated:<job id>, until they expire. */
export const logRehydrations = pgTable(
  'log_rehydrations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    destinationId: uuid('destination_id').references(() => pipelineDestinations.id, { onDelete: 'set null' }),
    archiveName: text('archive_name').notNull().default(''),
    fromTs: ts('from_ts').notNull(),
    toTs: ts('to_ts').notNull(),
    query: text('query').notNull().default(''),
    /** Only load events that were dropped before storage (the rest are still in the log store). */
    onlyDropped: boolean('only_dropped').notNull().default(false),
    maxEvents: integer('max_events').notNull(),
    /** queued | running | done | failed | cancelled | expired */
    status: text('status').notNull().default('queued'),
    filesTotal: integer('files_total').notNull().default(0),
    filesDone: integer('files_done').notNull().default(0),
    scanned: bigint('scanned', { mode: 'number' }).notNull().default(0),
    loaded: bigint('loaded', { mode: 'number' }).notNull().default(0),
    skipped: bigint('skipped', { mode: 'number' }).notNull().default(0),
    /** Matching events older than the log retention (the retention would delete them right away). */
    tooOld: bigint('too_old', { mode: 'number' }).notNull().default(0),
    bytesRead: bigint('bytes_read', { mode: 'number' }).notNull().default(0),
    capped: boolean('capped').notNull().default(false),
    error: text('error'),
    expiresAt: ts('expires_at').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
    purgedAt: ts('purged_at'),
  },
  (t) => [index('log_rehydrations_status_idx').on(t.status, t.createdAt)],
);


// ---------------------------------------------------------------- ai

/** Bring-your-own-model connections (OpenAI-compatible or Anthropic). The API key is sealed. */
export const aiProviders = pgTable('ai_providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** openai | anthropic */
  kind: text('kind').notNull(),
  baseUrl: text('base_url').notNull().default(''),
  model: text('model').notNull(),
  apiKey: text('api_key').notNull().default(''),
  /** temperature, maxTokens, apiVersion (Azure), timeoutMs, prices per million tokens. */
  options: jsonObj<Record<string, unknown>>('options'),
  enabled: boolean('enabled').notNull().default(true),
  isDefault: boolean('is_default').notNull().default(false),
  lastUsedAt: ts('last_used_at'),
  lastError: text('last_error'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const aiConversations = pgTable(
  'ai_conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default('New conversation'),
    /** Page context the conversation started from (alert, incident, service, time range). */
    context: jsonObj<Record<string, unknown>>('context'),
    pinned: boolean('pinned').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('ai_conversations_user_idx').on(t.userId, t.updatedAt)],
);

export const aiMessages = pgTable(
  'ai_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade' }),
    /** user | assistant */
    role: text('role').notNull(),
    content: text('content').notNull().default(''),
    toolCalls: jsonArr<Record<string, unknown>>('tool_calls'),
    citations: jsonArr<Record<string, unknown>>('citations'),
    /** Proposed write actions waiting for (or resolved by) user confirmation. */
    actions: jsonArr<Record<string, unknown>>('actions'),
    suggestions: jsonArr<string>('suggestions'),
    context: jsonObj<Record<string, unknown>>('context'),
    providerName: text('provider_name'),
    providerKind: text('provider_kind'),
    model: text('model'),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [index('ai_messages_conversation_idx').on(t.conversationId, t.createdAt)],
);

export const aiInvestigations = pgTable(
  'ai_investigations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** alert | incident */
    targetType: text('target_type').notNull(),
    /** Alert id or incident key (INC-42). */
    targetRef: text('target_ref').notNull(),
    targetTitle: text('target_title').notNull().default(''),
    /** running | done | failed */
    status: text('status').notNull().default('running'),
    /** manual | auto */
    trigger: text('trigger').notNull().default('manual'),
    summary: text('summary').notNull().default(''),
    hypotheses: jsonArr<Record<string, unknown>>('hypotheses'),
    steps: jsonArr<Record<string, unknown>>('steps'),
    citations: jsonArr<Record<string, unknown>>('citations'),
    findings: jsonObj<Record<string, unknown>>('findings'),
    providerName: text('provider_name'),
    providerKind: text('provider_kind'),
    model: text('model'),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    error: text('error'),
    postedAt: ts('posted_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('ai_investigations_target_idx').on(t.targetType, t.targetRef, t.createdAt), index('ai_investigations_created_idx').on(t.createdAt)],
);

/** One row per model call or MCP tool call, for token, cost and usage accounting. */
export const aiUsage = pgTable(
  'ai_usage',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    /** chat | investigation | nlquery | summary | eval | test | mcp */
    feature: text('feature').notNull(),
    /** web | api | mcp */
    via: text('via').notNull().default('web'),
    providerName: text('provider_name').notNull().default(''),
    providerKind: text('provider_kind').notNull().default(''),
    model: text('model').notNull().default(''),
    tool: text('tool'),
    tokensIn: integer('tokens_in').notNull().default(0),
    tokensOut: integer('tokens_out').notNull().default(0),
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    ok: boolean('ok').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index('ai_usage_created_idx').on(t.createdAt), index('ai_usage_user_idx').on(t.userId, t.createdAt)],
);

export const aiPrompts = pgTable('ai_prompts', {
  id: uuid('id').primaryKey().defaultRandom(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  prompt: text('prompt').notNull(),
  category: text('category').notNull().default('general'),
  uses: integer('uses').notNull().default(0),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Markdown written by the assistant: notebooks, summaries, postmortem drafts, handoffs. */
export const aiDocuments = pgTable(
  'ai_documents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** notebook | incident_summary | postmortem | handoff | alert_storm */
    kind: text('kind').notNull().default('notebook'),
    title: text('title').notNull(),
    markdown: text('markdown').notNull().default(''),
    /** What it is about, e.g. { type: 'incident', ref: 'INC-7' }. */
    source: jsonObj<Record<string, unknown>>('source'),
    citations: jsonArr<Record<string, unknown>>('citations'),
    providerName: text('provider_name'),
    conversationId: uuid('conversation_id').references(() => aiConversations.id, { onDelete: 'set null' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('ai_documents_created_idx').on(t.createdAt)],
);

export const aiEvalRuns = pgTable('ai_eval_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  providerName: text('provider_name').notNull(),
  providerKind: text('provider_kind').notNull(),
  model: text('model').notNull().default(''),
  /** running | done | failed */
  status: text('status').notNull().default('running'),
  passed: integer('passed').notNull().default(0),
  total: integer('total').notNull().default(0),
  score: doublePrecision('score').notNull().default(0),
  results: jsonArr<Record<string, unknown>>('results'),
  tokensIn: integer('tokens_in').notNull().default(0),
  tokensOut: integer('tokens_out').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  error: text('error'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  finishedAt: ts('finished_at'),
});


// ---------------------------------------------------------------- flags
// Feature flags (src/flags, shared/flags.ts). Environment configs are JSON so the evaluator, the
// SDK config document and the editor share one shape.

export const flagEnvironments = pgTable('flag_environments', {
  key: text('key').primaryKey(),
  name: text('name').notNull(),
  color: text('color').notNull().default('#71717a'),
  /** Changes other than turning a flag off wait for a second person's approval. */
  requireApproval: boolean('require_approval').notNull().default(false),
  production: boolean('production').notNull().default(false),
  position: integer('position').notNull().default(0),
  /** Bumped by every change to the environment's flags or segments (SDK ETags and streams). */
  revision: bigint('revision', { mode: 'number' }).notNull().default(1),
  createdAt: createdAt(),
});

export const featureFlags = pgTable(
  'feature_flags',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** boolean | string | number | json */
    type: text('type').notNull().default('boolean'),
    variations: jsonArr<import('../shared/flags').FlagVariation>('variations'),
    /** Served by the default rule of new environments, and the off variation they start with. */
    defaultOnVariation: text('default_on_variation').notNull(),
    defaultOffVariation: text('default_off_variation').notNull(),
    tags: jsonArr<string>('tags'),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    /** Temporary flags (releases, experiments) are expected to be removed once rolled out. */
    temporary: boolean('temporary').notNull().default(true),
    /** Evaluable with client-side SDK keys. */
    clientSide: boolean('client_side').notNull().default(false),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    /** Mixed into bucketing so two flags split the same users independently. */
    salt: text('salt').notNull(),
    guard: jsonObj<import('../shared/flags').FlagGuard>('guard'),
    version: integer('version').notNull().default(1),
    archivedAt: ts('archived_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('feature_flags_key_idx').on(t.key)],
);

export const flagEnvConfigs = pgTable(
  'flag_env_configs',
  {
    flagId: uuid('flag_id')
      .notNull()
      .references(() => featureFlags.id, { onDelete: 'cascade' }),
    envKey: text('env_key')
      .notNull()
      .references(() => flagEnvironments.key, { onDelete: 'cascade', onUpdate: 'cascade' }),
    config: jsonObj<import('../shared/flags').FlagEnvConfig>('config'),
    version: integer('version').notNull().default(1),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    /** Since when everyone has been served the same variation (null while targeting or a split applies). */
    singleSince: ts('single_since'),
  },
  (t) => [primaryKey({ columns: [t.flagId, t.envKey] })],
);

export const flagSegments = pgTable(
  'flag_segments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    included: jsonArr<string>('included'),
    excluded: jsonArr<string>('excluded'),
    rules: jsonArr<import('../shared/flags').SegmentRule>('rules'),
    tags: jsonArr<string>('tags'),
    version: integer('version').notNull().default(1),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('flag_segments_key_idx').on(t.key)],
);

export const flagSdkKeys = pgTable(
  'flag_sdk_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    envKey: text('env_key')
      .notNull()
      .references(() => flagEnvironments.key, { onDelete: 'cascade', onUpdate: 'cascade' }),
    /** server: config download and every flag; client: remote evaluation of client-side flags from allowed origins. */
    kind: text('kind').notNull().default('server'),
    keyHash: text('key_hash').notNull(),
    prefix: text('prefix').notNull(),
    allowedOrigins: jsonArr<string>('allowed_origins'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    lastUsedAt: ts('last_used_at'),
    revokedAt: ts('revoked_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('flag_sdk_keys_hash_idx').on(t.keyHash)],
);

export const flagChanges = pgTable(
  'flag_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    flagId: uuid('flag_id').references(() => featureFlags.id, { onDelete: 'cascade' }),
    flagKey: text('flag_key').notNull(),
    /** Null for flag-wide changes (variations, tags, guard…). */
    envKey: text('env_key'),
    /** create | settings | config | toggle | archive | restore | rollout | guard */
    kind: text('kind').notNull(),
    /** applied | pending | scheduled | rejected | cancelled | failed */
    status: text('status').notNull(),
    summary: text('summary').notNull().default(''),
    comment: text('comment').notNull().default(''),
    before: jsonb('before'),
    after: jsonb('after'),
    /** Config version the change was made against; pending and scheduled changes fail if it moved. */
    baseVersion: integer('base_version'),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    /** rollout | guard | schedule for changes Opsvorn made itself. */
    actor: text('actor'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    reviewComment: text('review_comment'),
    reviewedAt: ts('reviewed_at'),
    scheduledFor: ts('scheduled_for'),
    appliedAt: ts('applied_at'),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [index('flag_changes_flag_idx').on(t.flagKey, t.createdAt), index('flag_changes_status_idx').on(t.status, t.scheduledFor)],
);

export const flagRollouts = pgTable(
  'flag_rollouts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    flagId: uuid('flag_id')
      .notNull()
      .references(() => featureFlags.id, { onDelete: 'cascade' }),
    envKey: text('env_key').notNull(),
    /** Rule whose serve is rolled out; null for the default rule. */
    ruleId: text('rule_id'),
    variation: text('variation').notNull(),
    /** Served to everyone else, and to everyone after a rollback. */
    baseline: text('baseline').notNull(),
    steps: jsonArr<import('../shared/flags').RolloutStep>('steps'),
    currentStep: integer('current_step').notNull().default(0),
    percent: doublePrecision('percent').notNull().default(0),
    /** running | paused | completed | rolled_back | cancelled */
    status: text('status').notNull().default('running'),
    nextStepAt: ts('next_step_at'),
    guard: jsonObj<import('../shared/flags').FlagGuard>('guard'),
    reason: text('reason'),
    events: jsonArr<import('../shared/flags').RolloutEvent>('events'),
    startedBy: uuid('started_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('flag_rollouts_flag_idx').on(t.flagId, t.createdAt),
    uniqueIndex('flag_rollouts_active_idx').on(t.flagId, t.envKey).where(sql`status in ('running', 'paused')`),
  ],
);

/** Evaluations reported by SDKs and the OFREP endpoints, per minute and variant. */
export const flagExposures = pgTable(
  'flag_exposures',
  {
    flagKey: text('flag_key').notNull(),
    envKey: text('env_key').notNull(),
    variant: text('variant').notNull(),
    minute: ts('minute').notNull(),
    count: bigint('count', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.flagKey, t.envKey, t.variant, t.minute] }), index('flag_exposures_minute_idx').on(t.minute)],
);

export const flagUsage = pgTable(
  'flag_usage',
  {
    flagKey: text('flag_key').notNull(),
    envKey: text('env_key').notNull(),
    lastEvaluatedAt: ts('last_evaluated_at').notNull(),
    evaluations: bigint('evaluations', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.flagKey, t.envKey] })],
);

export const flagExperiments = pgTable(
  'flag_experiments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    hypothesis: text('hypothesis').notNull().default(''),
    flagId: uuid('flag_id')
      .notNull()
      .references(() => featureFlags.id, { onDelete: 'cascade' }),
    envKey: text('env_key').notNull(),
    /** draft | running | stopped */
    status: text('status').notNull().default('draft'),
    controlVariation: text('control_variation').notNull(),
    variations: jsonArr<string>('variations'),
    metrics: jsonArr<import('../shared/flags').ExperimentMetric>('metrics'),
    confidence: doublePrecision('confidence').notNull().default(0.95),
    startedAt: ts('started_at'),
    stoppedAt: ts('stopped_at'),
    decision: text('decision'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('flag_experiments_flag_idx').on(t.flagId)],
);

/** First exposure of each unit while an experiment runs (the analysis population). */
export const flagExposureUnits = pgTable(
  'flag_exposure_units',
  {
    experimentId: uuid('experiment_id')
      .notNull()
      .references(() => flagExperiments.id, { onDelete: 'cascade' }),
    unitKey: text('unit_key').notNull(),
    variant: text('variant').notNull(),
    firstSeen: ts('first_seen').notNull(),
    /** Seen with more than one variant; left out of the analysis. */
    mixed: boolean('mixed').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.experimentId, t.unitKey] })],
);

/** Custom events sent with the SDK's track(), usable as experiment metrics. */
export const flagTrackEvents = pgTable(
  'flag_track_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    envKey: text('env_key').notNull(),
    name: text('name').notNull(),
    unitKey: text('unit_key').notNull(),
    value: doublePrecision('value'),
    ts: ts('ts').notNull(),
  },
  (t) => [index('flag_track_events_name_idx').on(t.envKey, t.name, t.ts)],
);

/** Flag references found in source code by a scanner (POST /api/v1/flags/code-refs). */
export const flagCodeRefs = pgTable(
  'flag_code_refs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    repository: text('repository').notNull(),
    branch: text('branch').notNull().default('main'),
    commitSha: text('commit_sha'),
    flagKey: text('flag_key').notNull(),
    path: text('path').notNull(),
    line: integer('line').notNull(),
    snippet: text('snippet').notNull().default(''),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('flag_code_refs_flag_idx').on(t.flagKey), index('flag_code_refs_repo_idx').on(t.repository, t.branch)],
);


// ---------------------------------------------------------------- appsec
// Application security (security/appsec): dependency inventories and vulnerabilities (SCA), the API
// inventory discovered from traces, attack detection signals, the edge denylist and IaC/secrets scans.

/** Dependency manifests (SBOMs and lockfiles) uploaded per service. The latest upload per (service, manifest) is current. */
export const appsecSboms = pgTable(
  'appsec_sboms',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    service: text('service').notNull(),
    /** Manifest identity within the service, e.g. "package-lock.json" or "web/pnpm-lock.yaml". */
    manifest: text('manifest').notNull(),
    /** cyclonedx | spdx | package-lock | pnpm-lock | yarn-lock | requirements | poetry-lock | go-sum | gemfile-lock | cargo-lock */
    format: text('format').notNull(),
    /** Service version or commit the manifest belongs to. */
    version: text('version'),
    /** ui | api | ci | demo */
    source: text('source').notNull().default('api'),
    packages: integer('packages').notNull().default(0),
    direct: integer('direct').notNull().default(0),
    warnings: jsonArr<string>('warnings'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('appsec_sboms_service_idx').on(t.service, t.manifest, t.createdAt)],
);

/** Current dependencies of each service (rows of the latest manifest uploads). */
export const appsecPackages = pgTable(
  'appsec_packages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sbomId: uuid('sbom_id')
      .notNull()
      .references(() => appsecSboms.id, { onDelete: 'cascade' }),
    service: text('service').notNull(),
    manifest: text('manifest').notNull(),
    /** OSV ecosystem: npm | PyPI | Go | RubyGems | crates.io | Maven | NuGet | Packagist | Pub | Hex */
    ecosystem: text('ecosystem').notNull(),
    name: text('name').notNull(),
    version: text('version').notNull(),
    purl: text('purl'),
    /** SPDX license expression ('' when unknown). */
    license: text('license').notNull().default(''),
    direct: boolean('direct').notNull().default(false),
    dev: boolean('dev').notNull().default(false),
    /** When this service first depended on this package version (kept across uploads). */
    firstSeen: ts('first_seen').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('appsec_packages_uniq').on(t.service, t.manifest, t.ecosystem, t.name, t.version),
    index('appsec_packages_pkg_idx').on(t.ecosystem, t.name, t.version),
  ],
);

/** Vulnerability records (OSV schema), fetched from OSV or imported from a dump. */
export const appsecVulns = pgTable('appsec_vulns', {
  id: text('id').primaryKey(),
  aliases: jsonArr<string>('aliases'),
  summary: text('summary').notNull().default(''),
  details: text('details').notNull().default(''),
  /** critical | high | medium | low | unknown */
  severity: text('severity').notNull().default('unknown'),
  cvssScore: doublePrecision('cvss_score'),
  cvssVector: text('cvss_vector'),
  /** Raw OSV `affected` entries. */
  affected: jsonArr<Record<string, unknown>>('affected'),
  references: jsonArr<{ type: string; url: string }>('references'),
  published: ts('published'),
  modified: ts('modified'),
  withdrawn: ts('withdrawn'),
  /** osv | import */
  source: text('source').notNull().default('osv'),
  fetchedAt: ts('fetched_at').notNull().defaultNow(),
});

/** Packages each vulnerability affects, for local (offline) matching. */
export const appsecVulnPackages = pgTable(
  'appsec_vuln_packages',
  {
    vulnId: text('vuln_id')
      .notNull()
      .references(() => appsecVulns.id, { onDelete: 'cascade' }),
    ecosystem: text('ecosystem').notNull(),
    name: text('name').notNull(),
  },
  (t) => [primaryKey({ columns: [t.vulnId, t.ecosystem, t.name] }), index('appsec_vuln_packages_pkg_idx').on(t.ecosystem, t.name)],
);

/** OSV query cache: vulnerability ids per package version. */
export const appsecOsvCache = pgTable('appsec_osv_cache', {
  /** `${ecosystem}|${name}|${version}` */
  key: text('key').primaryKey(),
  vulnIds: jsonArr<string>('vuln_ids'),
  fetchedAt: ts('fetched_at').notNull().defaultNow(),
});

/** Findings: vulnerable dependencies, license violations, IaC misconfigurations and leaked secrets. */
export const appsecFindings = pgTable(
  'appsec_findings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** vulnerability | license | iac | secret */
    kind: text('kind').notNull(),
    /** Stable identity, e.g. "vuln|checkout|npm|lodash|GHSA-…". */
    key: text('key').notNull().unique(),
    service: text('service'),
    title: text('title').notNull(),
    /** critical | high | medium | low | info */
    severity: text('severity').notNull(),
    score: doublePrecision('score'),
    /** open | in_progress | risk_accepted | fixed */
    status: text('status').notNull().default('open'),
    statusReason: text('status_reason'),
    /** Risk acceptance expiry: the finding reopens afterwards. */
    statusUntil: ts('status_until'),
    statusBy: uuid('status_by').references(() => users.id, { onDelete: 'set null' }),
    statusAt: ts('status_at'),
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    /** Vulnerability id, license id, IaC rule or secret rule. */
    ruleId: text('rule_id').notNull(),
    ecosystem: text('ecosystem'),
    packageName: text('package_name'),
    packageVersion: text('package_version'),
    fixedVersion: text('fixed_version'),
    reachable: boolean('reachable').notNull().default(false),
    reachableEvidence: text('reachable_evidence'),
    details: jsonObj<Record<string, unknown>>('details'),
    caseId: text('case_id'),
    caseUrl: text('case_url'),
    firstSeen: ts('first_seen').notNull().defaultNow(),
    lastSeen: ts('last_seen').notNull().defaultNow(),
    fixedAt: ts('fixed_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('appsec_findings_kind_idx').on(t.kind, t.status, t.severity),
    index('appsec_findings_service_idx').on(t.service, t.kind),
    index('appsec_findings_pkg_idx').on(t.ecosystem, t.packageName),
  ],
);

/** Packages seen loaded at runtime (SDK reports, stack frames, instrumentation scopes): the reachability hint. */
export const appsecRuntimePackages = pgTable(
  'appsec_runtime_packages',
  {
    service: text('service').notNull(),
    ecosystem: text('ecosystem').notNull(),
    name: text('name').notNull(),
    version: text('version').notNull().default(''),
    env: text('env').notNull().default(''),
    /** runtime | stack | scope */
    source: text('source').notNull(),
    firstSeen: ts('first_seen').notNull().defaultNow(),
    lastSeen: ts('last_seen').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.service, t.ecosystem, t.name] })],
);

/** API endpoints discovered from HTTP server spans. Request counts come from apm_stats at query time. */
export const appsecEndpoints = pgTable(
  'appsec_endpoints',
  {
    service: text('service').notNull(),
    method: text('method').notNull(),
    /** Route as reported by the service ("/api/products/{id}") or normalized from the URL path. */
    route: text('route').notNull(),
    firstSeen: ts('first_seen').notNull(),
    lastSeen: ts('last_seen').notNull(),
    /** Sampled requests with / without credentials (Authorization header, cookie session or user id). */
    authSeen: integer('auth_seen').notNull().default(0),
    unauthSeen: integer('unauth_seen').notNull().default(0),
    /** Attribute and parameter names that look like personal data ("email", "card_number"…). */
    piiKeys: jsonArr<string>('pii_keys'),
    /** Requests from public (non-private) client addresses were seen. */
    publicSeen: boolean('public_seen').notNull().default(false),
    envs: jsonArr<string>('envs'),
    /** A sample URL path seen for the route. */
    samplePath: text('sample_path'),
  },
  (t) => [primaryKey({ columns: [t.service, t.method, t.route] }), index('appsec_endpoints_seen_idx').on(t.lastSeen)],
);

/** OpenAPI / Swagger documents, one per service. */
export const appsecApiSpecs = pgTable('appsec_api_specs', {
  service: text('service').primaryKey(),
  title: text('title').notNull().default(''),
  version: text('version').notNull().default(''),
  /** openapi-3 | swagger-2 */
  format: text('format').notNull(),
  basePath: text('base_path').notNull().default(''),
  operations: jsonArr<{ method: string; path: string; operationId?: string; summary?: string; deprecated: boolean; secured: boolean }>('operations'),
  raw: text('raw').notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Attack signals: detections grouped per rule and attacker address. */
export const appsecSignals = pgTable(
  'appsec_signals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    rule: text('rule').notNull(),
    ip: text('ip').notNull(),
    /** critical | high | medium | low */
    severity: text('severity').notNull(),
    /** open | in_progress | resolved | false_positive */
    status: text('status').notNull().default('open'),
    title: text('title').notNull(),
    service: text('service').notNull(),
    services: jsonArr<string>('services'),
    endpoints: jsonArr<string>('endpoints'),
    userAgents: jsonArr<string>('user_agents'),
    users: jsonArr<string>('users'),
    events: integer('events').notNull().default(0),
    firstSeen: ts('first_seen').notNull(),
    lastSeen: ts('last_seen').notNull(),
    dedupKey: text('dedup_key').notNull(),
    alertId: integer('alert_id'),
    statusNote: text('status_note'),
    statusBy: uuid('status_by').references(() => users.id, { onDelete: 'set null' }),
    statusAt: ts('status_at'),
    createdAt: createdAt(),
  },
  (t) => [index('appsec_signals_open_idx').on(t.rule, t.ip, t.status), index('appsec_signals_seen_idx').on(t.lastSeen)],
);

/** Individual attack detections on spans and access logs. */
export const appsecAttackEvents = pgTable(
  'appsec_attack_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    /** span:<trace>:<span>:<rule> | log:<id>:<rule>: makes rescans idempotent. */
    sourceKey: text('source_key').notNull(),
    ts: ts('ts').notNull(),
    rule: text('rule').notNull(),
    severity: text('severity').notNull(),
    ip: text('ip').notNull().default(''),
    service: text('service').notNull(),
    env: text('env'),
    method: text('method'),
    route: text('route'),
    path: text('path'),
    httpStatus: integer('http_status'),
    /** Where the payload was found: query, path, body, header:user-agent… */
    location: text('location'),
    payload: text('payload'),
    userAgent: text('user_agent'),
    userId: text('user_id'),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    logId: bigint('log_id', { mode: 'number' }),
    signalId: uuid('signal_id').references(() => appsecSignals.id, { onDelete: 'set null' }),
  },
  (t) => [
    uniqueIndex('appsec_attack_events_source_idx').on(t.sourceKey),
    index('appsec_attack_events_ts_idx').on(t.ts),
    index('appsec_attack_events_signal_idx').on(t.signalId, t.ts),
    index('appsec_attack_events_ip_idx').on(t.ip, t.ts),
  ],
);

/** Addresses edge proxies should block (GET /appsec/v1/denylist). */
export const appsecDenylist = pgTable('appsec_denylist', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** IPv4/IPv6 address or CIDR block, normalized. */
  value: text('value').notNull().unique(),
  reason: text('reason').notNull().default(''),
  expiresAt: ts('expires_at'),
  signalId: uuid('signal_id').references(() => appsecSignals.id, { onDelete: 'set null' }),
  /** manual | auto */
  source: text('source').notNull().default('manual'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

/** IaC and secrets scans of uploaded artifacts. */
export const appsecScans = pgTable(
  'appsec_scans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** iac | secrets */
    kind: text('kind').notNull(),
    service: text('service'),
    filename: text('filename').notNull(),
    /** terraform-plan | kubernetes | text | sbom */
    format: text('format').notNull(),
    findings: integer('findings').notNull().default(0),
    /** Rule ids of the findings (for the scan list). */
    rules: jsonArr<string>('rules'),
    source: text('source').notNull().default('api'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('appsec_scans_created_idx').on(t.createdAt)],
);


// ---------------------------------------------------------------- statuspage

/** People and systems told about a status page's incidents and maintenance. */
export const statusPageSubscribers = pgTable(
  'status_page_subscribers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    statusPageId: uuid('status_page_id')
      .notNull()
      .references(() => statusPages.id, { onDelete: 'cascade' }),
    /** email | sms | webhook | slack */
    type: text('type').notNull(),
    target: text('target').notNull(),
    /** Components to hear about; empty means all of them. */
    componentIds: jsonArr<string>('component_ids'),
    /** pending (double opt-in) | active | unsubscribed | disabled (too many failed deliveries) */
    status: text('status').notNull().default('pending'),
    /** Secret in the confirm, manage and unsubscribe links. */
    token: text('token').notNull(),
    /** HMAC key for webhook signatures. */
    secret: text('secret'),
    /** public | admin | import */
    source: text('source').notNull().default('public'),
    /** Also hears about internal components. */
    internal: boolean('internal').notNull().default(false),
    locale: text('locale'),
    failureCount: integer('failure_count').notNull().default(0),
    lastError: text('last_error'),
    lastNotifiedAt: ts('last_notified_at'),
    confirmSentAt: ts('confirm_sent_at'),
    confirmedAt: ts('confirmed_at'),
    unsubscribedAt: ts('unsubscribed_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('status_page_subscribers_target_idx').on(t.statusPageId, t.type, t.target),
    uniqueIndex('status_page_subscribers_token_idx').on(t.token),
    index('status_page_subscribers_status_idx').on(t.statusPageId, t.status),
  ],
);

/** What subscribers hear about: one row per public incident update or maintenance milestone. */
export const statusPageEvents = pgTable(
  'status_page_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    statusPageId: uuid('status_page_id')
      .notNull()
      .references(() => statusPages.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    dedupKey: text('dedup_key').notNull(),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'set null' }),
    maintenanceId: uuid('maintenance_id').references(() => maintenanceWindows.id, { onDelete: 'set null' }),
    title: text('title').notNull(),
    message: text('message').notNull().default(''),
    status: text('status').notNull().default(''),
    impact: text('impact').notNull().default('none'),
    componentIds: jsonArr<string>('component_ids'),
    startsAt: ts('starts_at'),
    endsAt: ts('ends_at'),
    recipients: integer('recipients').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('status_page_events_dedup_idx').on(t.statusPageId, t.dedupKey),
    index('status_page_events_time_idx').on(t.statusPageId, t.createdAt),
  ],
);

/** Delivery log and outbox: one row per message to one subscriber. */
export const statusPageDeliveries = pgTable(
  'status_page_deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    statusPageId: uuid('status_page_id')
      .notNull()
      .references(() => statusPages.id, { onDelete: 'cascade' }),
    subscriberId: uuid('subscriber_id').references(() => statusPageSubscribers.id, { onDelete: 'set null' }),
    eventId: uuid('event_id').references(() => statusPageEvents.id, { onDelete: 'cascade' }),
    /** event | confirm | test */
    kind: text('kind').notNull().default('event'),
    channel: text('channel').notNull(),
    target: text('target').notNull(),
    subject: text('subject').notNull().default(''),
    /** pending | sending | sent | failed | skipped */
    status: text('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    error: text('error'),
    responseCode: integer('response_code'),
    createdAt: createdAt(),
    sentAt: ts('sent_at'),
  },
  (t) => [
    index('status_page_deliveries_queue_idx').on(t.status, t.nextAttemptAt),
    index('status_page_deliveries_page_idx').on(t.statusPageId, t.createdAt),
    index('status_page_deliveries_subscriber_idx').on(t.subscriberId, t.createdAt),
  ],
);

/** A maintenance window announced on a status page, with its public wording and notices. */
export const statusPageMaintenance = pgTable(
  'status_page_maintenance',
  {
    statusPageId: uuid('status_page_id')
      .notNull()
      .references(() => statusPages.id, { onDelete: 'cascade' }),
    maintenanceId: uuid('maintenance_id')
      .notNull()
      .references(() => maintenanceWindows.id, { onDelete: 'cascade' }),
    /** Public wording; empty falls back to the window's own. */
    title: text('title').notNull().default(''),
    description: text('description').notNull().default(''),
    /** Affected components; empty derives them from the window's monitors. */
    componentIds: jsonArr<string>('component_ids'),
    notifySchedule: boolean('notify_schedule').notNull().default(true),
    /** Minutes before the start to remind subscribers; null sends no reminder. */
    notifyBeforeMinutes: integer('notify_before_minutes').default(60),
    notifyStart: boolean('notify_start').notNull().default(true),
    notifyEnd: boolean('notify_end').notNull().default(true),
    /** Recurring windows: notify about every occurrence, not just the first one after the announcement. */
    notifyEveryOccurrence: boolean('notify_every_occurrence').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.statusPageId, t.maintenanceId] })],
);

export const statusPageDailyStats = pgTable(
  'status_page_daily_stats',
  {
    statusPageId: uuid('status_page_id')
      .notNull()
      .references(() => statusPages.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    views: integer('views').notNull().default(0),
    /** Unique visitors (counted with status_page_visitors, which only keeps recent days). */
    visitors: integer('visitors').notNull().default(0),
    apiCalls: integer('api_calls').notNull().default(0),
    subscribes: integer('subscribes').notNull().default(0),
    unsubscribes: integer('unsubscribes').notNull().default(0),
    /** Views by referring host. */
    referrers: jsonObj<Record<string, number>>('referrers'),
  },
  (t) => [primaryKey({ columns: [t.statusPageId, t.day] })],
);

/** Daily unique visitors: a salted hash per visitor and day, never the address itself. */
export const statusPageVisitors = pgTable(
  'status_page_visitors',
  {
    statusPageId: uuid('status_page_id')
      .notNull()
      .references(() => statusPages.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    visitor: text('visitor').notNull(),
  },
  (t) => [primaryKey({ columns: [t.statusPageId, t.day, t.visitor] })],
);

/** Last poll of a third-party Statuspage-compatible page (its summary.json). */
export const statusPageExternal = pgTable('status_page_external', {
  url: text('url').primaryKey(),
  name: text('name'),
  indicator: text('indicator'),
  description: text('description'),
  components: jsonArr<{ name: string; status: string }>('components'),
  error: text('error'),
  checkedAt: ts('checked_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------- packs

/** One installed integration pack: the options it was installed with and the resources it created. */
export const packInstallations = pgTable('pack_installations', {
  id: uuid('id').primaryKey().defaultRandom(),
  packId: text('pack_id').notNull().unique(),
  version: text('version').notNull(),
  /** Metric naming scheme the resources were rendered for: datadog | otel | prometheus. */
  scheme: text('scheme').notNull(),
  /** ResolvedPackOptions (shared/packs.ts). */
  options: jsonObj<Record<string, unknown>>('options'),
  /** [{ kind, key, id, name, version, hash }]: hash = the installed definition, to spot edits. */
  items: jsonArr<{ kind: string; key: string; id: string; name: string; version: string; hash: string }>('items'),
  autoInstalled: boolean('auto_installed').notNull().default(false),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Per-pack detection results (written by the leader's detection loop), settings and health. */
export const packState = pgTable('pack_state', {
  packId: text('pack_id').primaryKey(),
  /** PackDetection without checkedAt (shared/packs.ts); null when nothing matched. */
  detection: jsonb('detection').$type<Record<string, unknown>>(),
  /** Newest matching data in any signal, carried forward between runs. */
  lastSeenAt: ts('last_seen_at'),
  checkedAt: ts('checked_at'),
  autoInstall: boolean('auto_install').notNull().default(false),
  /** PackNoDataSettings. */
  noData: jsonObj<Record<string, unknown>>('no_data'),
  /** Open no-data alert raised for the installation. */
  alertId: integer('alert_id'),
  /** lastSeenAt the latest no-data alert was raised for: one page per outage, even if resolved by hand. */
  alertSeenAt: ts('alert_seen_at'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Packs imported from an opsvorn-pack.json file (validated pack definitions). */
export const customPacks = pgTable('custom_packs', {
  id: text('id').primaryKey(),
  definition: jsonObj<Record<string, unknown>>('definition'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- analytics
// Product analytics (telemetry/analytics): Segment-compatible intake, identity resolution, funnels,
// retention, paths, user profiles, segments and product-metric monitors.

/** A product analytics source (web app, backend, mobile app, import) with a Segment-style write key. */
export const analyticsSources = pgTable('analytics_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** browser | server | mobile | import */
  kind: text('kind').notNull().default('browser'),
  /** Write-only key (`vwk_…`); like a Segment write key it may be embedded in a web page. */
  writeKey: text('write_key').notNull().unique(),
  /** Origins allowed to send browser events (`https://shop.example.com`, `https://*.example.com`); empty = any. */
  allowedOrigins: jsonArr<string>('allowed_origins'),
  enabled: boolean('enabled').notNull().default(true),
  eventCount: bigint('event_count', { mode: 'number' }).notNull().default(0),
  lastEventAt: ts('last_event_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Track, page and screen events. `person_id` is the resolved person (rewritten when identities merge). */
export const analyticsEvents = pgTable(
  'analytics_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ts: ts('ts').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
    /** track | page | screen */
    type: text('type').notNull().default('track'),
    /** Event name; page and screen calls are stored as `$pageview` and `$screen`. */
    name: text('name').notNull(),
    personId: text('person_id').notNull(),
    anonymousId: text('anonymous_id'),
    userId: text('user_id'),
    groupId: text('group_id'),
    /** Browser session (the Opsvorn RUM session when linked) used for session-level context. */
    sessionId: text('session_id'),
    sourceId: uuid('source_id').references(() => analyticsSources.id, { onDelete: 'set null' }),
    messageId: text('message_id'),
    /** `<source>:<messageId>` or `rum:<rum event id>`; duplicates are dropped. */
    dedupKey: text('dedup_key'),
    page: text('page'),
    url: text('url'),
    referrer: text('referrer'),
    browser: text('browser'),
    os: text('os'),
    device: text('device'),
    /** ISO country code (context.location or a CDN header); the client IP is never stored. */
    country: text('country'),
    version: text('version'),
    properties: jsonObj<Record<string, unknown>>('properties'),
    /** Library, locale, timezone, campaign and other Segment context kept for drill-down. */
    context: jsonObj<Record<string, unknown>>('context'),
  },
  (t) => [
    index('analytics_events_name_ts_idx').on(t.name, t.ts),
    index('analytics_events_person_ts_idx').on(t.personId, t.ts),
    index('analytics_events_ts_idx').on(t.ts),
    index('analytics_events_session_idx').on(t.sessionId).where(sql`session_id is not null`),
    uniqueIndex('analytics_events_dedup_uniq').on(t.dedupKey).where(sql`dedup_key is not null`),
  ],
);

/** Daily event volume per name, for the event catalog. */
export const analyticsEventDaily = pgTable(
  'analytics_event_daily',
  {
    day: date('day', { mode: 'string' }).notNull(),
    name: text('name').notNull(),
    count: bigint('count', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.name] })],
);

/** A person: every anonymous and known id that was merged into one profile. */
export const analyticsUsers = pgTable(
  'analytics_users',
  {
    personId: text('person_id').primaryKey(),
    /** The known user id (from identify or a track call with userId). */
    userId: text('user_id'),
    identified: boolean('identified').notNull().default(false),
    firstSeen: ts('first_seen').notNull(),
    lastSeen: ts('last_seen').notNull(),
    /** Traits from identify plus computed `$browser`, `$country`, `$initial_referrer`… */
    properties: jsonObj<Record<string, unknown>>('properties'),
    /** Event time (epoch ms) of each property's value, so the latest value wins regardless of arrival order. */
    propTimes: jsonObj<Record<string, number>>('prop_times'),
    groupId: text('group_id'),
    eventCount: bigint('event_count', { mode: 'number' }).notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index('analytics_users_user_idx').on(t.userId).where(sql`user_id is not null`),
    index('analytics_users_seen_idx').on(t.lastSeen),
  ],
);

/** Distinct ids (`u:<userId>`, `a:<anonymousId>`) mapped to the person they resolve to. */
export const analyticsIdentities = pgTable(
  'analytics_identities',
  {
    distinctId: text('distinct_id').primaryKey(),
    personId: text('person_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('analytics_identities_person_idx').on(t.personId)],
);

/** Accounts / companies from Segment group calls. */
export const analyticsGroups = pgTable('analytics_groups', {
  groupId: text('group_id').primaryKey(),
  name: text('name'),
  properties: jsonObj<Record<string, unknown>>('properties'),
  propTimes: jsonObj<Record<string, number>>('prop_times'),
  firstSeen: ts('first_seen').notNull(),
  lastSeen: ts('last_seen').notNull(),
});

/** Session summaries joined with RUM performance, used to explain funnel drop-offs. */
export const analyticsSessions = pgTable(
  'analytics_sessions',
  {
    sessionId: text('session_id').primaryKey(),
    /** RUM application of the session when it was recorded by Opsvorn RUM (links to the replay). */
    rumAppId: uuid('rum_app_id'),
    personId: text('person_id'),
    startedAt: ts('started_at').notNull(),
    endedAt: ts('ended_at').notNull(),
    browser: text('browser'),
    os: text('os'),
    device: text('device'),
    country: text('country'),
    version: text('version'),
    pageCount: integer('page_count').notNull().default(0),
    eventCount: integer('event_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    /** Worst Largest Contentful Paint and Interaction to Next Paint of the session's views. */
    lcpMs: doublePrecision('lcp_ms'),
    inpMs: doublePrecision('inp_ms'),
    /** Slowest API calls over one second: `[{ name: 'POST /api/checkout', ms }]`. */
    slowRequests: jsonArr<{ name: string; ms: number }>('slow_requests'),
    topError: text('top_error'),
    rum: boolean('rum').notNull().default(false),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('analytics_sessions_person_idx').on(t.personId, t.startedAt),
    index('analytics_sessions_started_idx').on(t.startedAt),
  ],
);

/** Event catalog: descriptions, verification and visibility of each event name. */
export const analyticsEventDefs = pgTable('analytics_event_defs', {
  name: text('name').primaryKey(),
  description: text('description').notNull().default(''),
  verified: boolean('verified').notNull().default(false),
  hidden: boolean('hidden').notNull().default(false),
  tags: jsonArr<string>('tags'),
  firstSeen: ts('first_seen').notNull(),
  lastSeen: ts('last_seen').notNull(),
});

/** Discovered event, user and group properties with their type and sample values. */
export const analyticsPropDefs = pgTable(
  'analytics_prop_defs',
  {
    /** event | user | group */
    scope: text('scope').notNull(),
    /** Event name for event properties; '' for user and group properties. */
    event: text('event').notNull().default(''),
    key: text('key').notNull(),
    /** string | number | boolean | datetime | object | array */
    type: text('type').notNull().default('string'),
    samples: jsonArr<string>('samples'),
    description: text('description').notNull().default(''),
    hidden: boolean('hidden').notNull().default(false),
    lastSeen: ts('last_seen').notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.event, t.key] })],
);

/** Saved cohorts: behavioral (did an event N times) or by user property. */
export const analyticsSegments = pgTable('analytics_segments', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  definition: jsonObj<Record<string, unknown>>('definition'),
  size: integer('size'),
  sizeAt: ts('size_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Daily size of each segment, for its growth chart. */
export const analyticsSegmentSizes = pgTable(
  'analytics_segment_sizes',
  {
    segmentId: uuid('segment_id')
      .notNull()
      .references(() => analyticsSegments.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    size: integer('size').notNull(),
  },
  (t) => [primaryKey({ columns: [t.segmentId, t.day] })],
);

/** Saved insights, funnels, retention and path analyses, shareable by link. */
export const analyticsSaved = pgTable('analytics_saved', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** insight | funnel | retention | paths | experiment */
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  query: jsonObj<Record<string, unknown>>('query'),
  pinned: boolean('pinned').notNull().default(false),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Monitors on product metrics (event volume, conversion) that notify channels or page on-call. */
export const analyticsMonitors = pgTable('analytics_monitors', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** insight | funnel */
  kind: text('kind').notNull().default('insight'),
  query: jsonObj<Record<string, unknown>>('query'),
  /** `{ type: 'threshold', op, value }` or `{ type: 'change', op, pct, compareTo }` */
  condition: jsonObj<Record<string, unknown>>('condition'),
  windowMinutes: integer('window_minutes').notNull().default(60),
  /** Evaluate a window ending this long ago, so late conversions are counted. */
  lagMinutes: integer('lag_minutes').notNull().default(0),
  /** Fewer entrants / events than this reports "no data" instead of alerting. */
  minSample: integer('min_sample').notNull().default(0),
  intervalMinutes: integer('interval_minutes').notNull().default(5),
  /** notify | page */
  action: text('action').notNull().default('notify'),
  channelIds: jsonArr<string>('channel_ids'),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  severity: text('severity').notNull().default('high'),
  /** ok | alert | no_data */
  state: text('state').notNull().default('no_data'),
  lastValue: doublePrecision('last_value'),
  lastBaseline: doublePrecision('last_baseline'),
  lastSample: integer('last_sample'),
  lastEvaluatedAt: ts('last_evaluated_at'),
  lastTriggeredAt: ts('last_triggered_at'),
  lastError: text('last_error'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** One row per monitor evaluation, for the monitor's value chart. */
export const analyticsMonitorHistory = pgTable(
  'analytics_monitor_history',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    monitorId: uuid('monitor_id')
      .notNull()
      .references(() => analyticsMonitors.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull(),
    value: doublePrecision('value'),
    baseline: doublePrecision('baseline'),
    sample: integer('sample'),
    state: text('state').notNull(),
  },
  (t) => [index('analytics_monitor_history_idx').on(t.monitorId, t.ts)],
);


// ---------------------------------------------------------------- mobile
// Mobile RUM and crash reporting (telemetry/mobile): a mobile app extends a rum_apps row; crashes,
// app hangs and ANRs are grouped into issues and symbolicated with uploaded symbol files.

const mobileBlob = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => 'bytea' });

/** Mobile settings of a RUM application (iOS, Android, React Native, Flutter…). */
export const mobileApps = pgTable('mobile_apps', {
  appId: uuid('app_id')
    .primaryKey()
    .references(() => rumApps.id, { onDelete: 'cascade' }),
  /** ios | android | react-native | flutter | kotlin-multiplatform | unity | other */
  platform: text('platform').notNull(),
  bundleId: text('bundle_id'),
  /** Datadog RUM application ids that resolve to this app (SDKs keep their configured applicationId). */
  ddApplicationIds: jsonArr<string>('dd_application_ids'),
  /** Only accept events that carry this app's client token (otherwise the application id is enough). */
  requireToken: boolean('require_token').notNull().default(false),
  /** Service paged by the app's monitors. */
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** One app session with its release, device and crash state (crash-free rates are computed from these). */
export const mobileSessions = pgTable(
  'mobile_sessions',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    startedAt: ts('started_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    env: text('env'),
    version: text('version'),
    buildVersion: text('build_version'),
    os: text('os'),
    osVersion: text('os_version'),
    deviceModel: text('device_model'),
    deviceBrand: text('device_brand'),
    /** mobile | tablet | tv | desktop | other */
    deviceType: text('device_type'),
    country: text('country'),
    userId: text('user_id'),
    /** Synthetic and CI sessions are left out of crash-free rates. */
    synthetic: boolean('synthetic').notNull().default(false),
    crashed: boolean('crashed').notNull().default(false),
    crashCount: integer('crash_count').notNull().default(0),
    anrCount: integer('anr_count').notNull().default(0),
    hangCount: integer('hang_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    viewCount: integer('view_count').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.appId, t.id] }),
    index('mobile_sessions_app_started_idx').on(t.appId, t.startedAt),
    index('mobile_sessions_app_version_idx').on(t.appId, t.version, t.startedAt),
  ],
);

/** Screens with their vitals (the latest document version of each view wins). */
export const mobileViews = pgTable(
  'mobile_views',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    viewId: text('view_id').notNull(),
    sessionId: text('session_id').notNull(),
    ts: ts('ts').notNull(),
    name: text('name'),
    version: text('version'),
    os: text('os'),
    osVersion: text('os_version'),
    deviceModel: text('device_model'),
    deviceType: text('device_type'),
    country: text('country'),
    documentVersion: integer('document_version').notNull().default(0),
    timeSpentMs: doublePrecision('time_spent_ms'),
    loadingTimeMs: doublePrecision('loading_time_ms'),
    frozenFrames: integer('frozen_frames').notNull().default(0),
    slowFrames: integer('slow_frames').notNull().default(0),
    refreshRateAvg: doublePrecision('refresh_rate_avg'),
    refreshRateMin: doublePrecision('refresh_rate_min'),
    cpuTicksPerSec: doublePrecision('cpu_ticks_per_sec'),
    memoryAvg: doublePrecision('memory_avg'),
    memoryMax: doublePrecision('memory_max'),
    crashCount: integer('crash_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.appId, t.viewId] }), index('mobile_views_app_ts_idx').on(t.appId, t.ts)],
);

/** App launches (Datadog `application_start` actions and app-launch vitals). */
export const mobileAppStarts = pgTable(
  'mobile_app_starts',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    sessionId: text('session_id'),
    ts: ts('ts').notNull(),
    /** cold | warm | prewarm */
    startType: text('start_type').notNull().default('cold'),
    durationMs: doublePrecision('duration_ms').notNull(),
    version: text('version'),
    os: text('os'),
    osVersion: text('os_version'),
    deviceModel: text('device_model'),
    country: text('country'),
  },
  (t) => [index('mobile_app_starts_app_ts_idx').on(t.appId, t.ts)],
);

/** Crashes, ANRs and app hangs grouped by their symbolicated fingerprint. */
export const mobileIssues = pgTable(
  'mobile_issues',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    /** crash | anr | app_hang */
    kind: text('kind').notNull(),
    errorType: text('error_type').notNull().default('Crash'),
    message: text('message').notNull().default(''),
    /** Top in-app frame, e.g. `CartViewModel.applyCoupon (CartViewModel.swift:88)`. */
    culprit: text('culprit'),
    /** open | resolved | ignored */
    status: text('status').notNull().default('open'),
    count: bigint('count', { mode: 'number' }).notNull().default(0),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    firstVersion: text('first_version'),
    lastVersion: text('last_version'),
    resolvedAt: ts('resolved_at'),
    /** The issue is expected to be fixed from this version on. */
    resolvedInVersion: text('resolved_in_version'),
    regressedAt: ts('regressed_at'),
    regressedVersion: text('regressed_version'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('mobile_issues_fp_idx').on(t.appId, t.fingerprint),
    index('mobile_issues_seen_idx').on(t.appId, t.lastSeenAt),
  ],
);

/** One crash, ANR or app hang with its threads, binary images and symbolicated frames. */
export const mobileCrashes = pgTable(
  'mobile_crashes',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    issueId: uuid('issue_id').references(() => mobileIssues.id, { onDelete: 'cascade' }),
    /** The SDK's error id (deduplicates retried uploads). */
    eventId: text('event_id'),
    sessionId: text('session_id').notNull(),
    viewId: text('view_id'),
    viewName: text('view_name'),
    ts: ts('ts').notNull(),
    /** crash | anr | app_hang */
    kind: text('kind').notNull(),
    /** The process died (crash-free rates count fatal events only). */
    fatal: boolean('fatal').notNull().default(true),
    /** Datadog `source`: ios | android | react-native | flutter | … */
    platform: text('platform').notNull(),
    /** Stack format: ios | android | ndk | react-native | flutter | browser */
    sourceType: text('source_type'),
    errorType: text('error_type').notNull().default('Crash'),
    message: text('message').notNull().default(''),
    /** The stack trace as reported (kept for re-symbolication when symbols arrive later). */
    stack: text('stack'),
    /** The stack trace rewritten with symbolicated frames. */
    symbolicatedStack: text('symbolicated_stack'),
    /** Threads with their symbolicated frames and reported stacks. */
    threads: jsonArr<Record<string, unknown>>('threads'),
    binaryImages: jsonArr<Record<string, unknown>>('binary_images'),
    meta: jsonObj<Record<string, unknown>>('meta'),
    /** Parsed frames of the crashed thread after symbolication. */
    frames: jsonArr<Record<string, unknown>>('frames'),
    /** full | partial | missing | not_needed */
    symbolication: text('symbolication').notNull().default('not_needed'),
    /** Symbol files that would improve this crash ({kind, debugId?, name?, version?}). */
    missingSymbols: jsonArr<Record<string, unknown>>('missing_symbols'),
    fingerprint: text('fingerprint').notNull(),
    /** Grouping key sent by the app (`error.fingerprint`); it overrides frame-based grouping. */
    customFingerprint: text('custom_fingerprint'),
    /** The event's service (symbol files are scoped by service and version). */
    service: text('service'),
    env: text('env'),
    version: text('version'),
    buildVersion: text('build_version'),
    /** Android build id (selects the R8 mapping of this build). */
    buildId: text('build_id'),
    os: text('os'),
    osVersion: text('os_version'),
    deviceModel: text('device_model'),
    deviceBrand: text('device_brand'),
    deviceType: text('device_type'),
    arch: text('arch'),
    country: text('country'),
    userId: text('user_id'),
    /** Device and app state when it happened (memory, battery, orientation, connectivity, context). */
    state: jsonObj<Record<string, unknown>>('state'),
  },
  (t) => [
    index('mobile_crashes_app_ts_idx').on(t.appId, t.ts),
    index('mobile_crashes_issue_ts_idx').on(t.issueId, t.ts),
    index('mobile_crashes_unsymbolicated_idx').on(t.appId, t.symbolication).where(sql`symbolication in ('missing', 'partial')`),
    uniqueIndex('mobile_crashes_event_uniq').on(t.appId, t.eventId).where(sql`event_id is not null`),
  ],
);

/**
 * Uploaded symbol files: source maps, R8/ProGuard mappings, Mach-O (dSYM) and ELF symbols. Stored
 * gzip-compressed; Mach-O and ELF uploads keep only the extracted symbol and line tables.
 */
export const mobileSymbolFiles = pgTable(
  'mobile_symbol_files',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** sourcemap | r8 | macho | elf */
    kind: text('kind').notNull(),
    /** ios | android | react-native | flutter | browser | ndk */
    platform: text('platform'),
    service: text('service'),
    version: text('version'),
    /** Build number / variant (R8 and React Native uploads). */
    build: text('build'),
    /** Mach-O LC_UUID or ELF build id (lowercase hex, no dashes). */
    debugId: text('debug_id'),
    arch: text('arch'),
    /** File or binary name; the minified file URL or path for source maps. */
    name: text('name').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    storedBytes: bigint('stored_bytes', { mode: 'number' }).notNull().default(0),
    data: mobileBlob('data').notNull(),
    summary: jsonObj<Record<string, unknown>>('summary'),
    /** ui | api | datadog-ci */
    source: text('source').notNull().default('api'),
    uploadedBy: uuid('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
    uploadedAt: ts('uploaded_at').notNull().defaultNow(),
  },
  (t) => [
    index('mobile_symbol_files_debug_idx').on(t.kind, t.debugId),
    index('mobile_symbol_files_version_idx').on(t.kind, t.service, t.version),
  ],
);

/** App versions seen in sessions (the first sighting records a deployment change event). */
export const mobileReleases = pgTable(
  'mobile_releases',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    builds: jsonArr<string>('builds'),
  },
  (t) => [primaryKey({ columns: [t.appId, t.version] })],
);

/** Release-health monitors: crash-free rate, new crash issues, ANR rate and app start time. */
export const mobileMonitors = pgTable(
  'mobile_monitors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => rumApps.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** crash_free_sessions | crash_free_users | new_issue | anr_rate | app_start_p90 */
    kind: text('kind').notNull(),
    /** Percent for crash-free and ANR rates, milliseconds for app start. */
    threshold: doublePrecision('threshold').notNull(),
    minSessions: integer('min_sessions').notNull().default(50),
    windowMinutes: integer('window_minutes').notNull().default(60),
    /** each (one alert per version) | latest | all */
    versionScope: text('version_scope').notNull().default('each'),
    severity: text('severity').notNull().default('high'),
    /** page (an alert on the service) | notify (channels only) */
    action: text('action').notNull().default('page'),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    channelIds: jsonArr<string>('channel_ids'),
    enabled: boolean('enabled').notNull().default(true),
    /** ok | alert | no_data */
    state: text('state').notNull().default('ok'),
    /** Last evaluation per scope (version): value, sessions, state. */
    lastResult: jsonObj<Record<string, unknown>>('last_result'),
    lastEvaluatedAt: ts('last_evaluated_at'),
    lastTriggeredAt: ts('last_triggered_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('mobile_monitors_app_idx').on(t.appId)],
);


// ---------------------------------------------------------------- dsm

/**
 * Data Streams Monitoring (docs/data-streams.md). Messaging checkpoints are extracted from producer and
 * consumer spans inside writeSpans; the dsm.process loop links each one to its upstream checkpoint,
 * assigns its pathway and aggregates it into dsm_stats. Rows are kept a few hours so late spans link.
 */
export const dsmCheckpoints = pgTable(
  'dsm_checkpoints',
  {
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    parentSpanId: text('parent_span_id'),
    service: text('service').notNull(),
    env: text('env').notNull().default(''),
    /** out (publish / send) | in (receive / process) */
    direction: text('direction').notNull(),
    /** kafka | rabbitmq | sqs | sns | pubsub | servicebus | eventhubs | nats | redis | ... */
    system: text('system').notNull(),
    /** Topic, queue or exchange. */
    destination: text('destination').notNull(),
    /** Consumer group ('' when unknown or not applicable). */
    groupName: text('group_name').notNull().default(''),
    partition: integer('partition'),
    msgOffset: bigint('msg_offset', { mode: 'number' }),
    payloadBytes: doublePrecision('payload_bytes'),
    /** Epoch microseconds (exact in a double). */
    startUs: doublePrecision('start_us').notNull(),
    durationMs: doublePrecision('duration_ms').notNull(),
    error: boolean('error').notNull().default(false),
    /** Sampling weight of the span (adjusted count). */
    weight: doublePrecision('weight').notNull().default(1),
    /** Messages the span stands for (producer batches; consumer batches use one per link). */
    messages: integer('messages').notNull().default(1),
    /** Span links to producer spans (batch consumers): [{t: traceId, s: spanId}]. */
    links: jsonArr<{ t: string; s: string }>('links'),
    /** out: the consume span in the same write batch this publish happened under. */
    upSpanId: text('up_span_id'),
    /** out: the first ancestor missing from the write batch; the processor continues the walk there. */
    walkFrom: text('walk_from'),
    schemaId: text('schema_id'),
    messageKey: text('message_key'),
    /** pending | done | dup (a process span under its own receive span, or a publish under a publish). */
    state: text('state').notNull().default('pending'),
    pathway: text('pathway'),
    /** When the pathway started (epoch microseconds). */
    originUs: doublePrecision('origin_us'),
    /** Start of the upstream checkpoint the edge latency was measured from (null at an origin). */
    upStartUs: doublePrecision('up_start_us'),
    hops: integer('hops'),
    attempts: integer('attempts').notNull().default(0),
    /** Pending rows are (re)examined from this time on: upstream spans often arrive a little later. */
    checkAfter: ts('check_after').notNull().default(sql`now() + interval '10 seconds'`),
    ingestedAt: ts('ingested_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.traceId, t.spanId] }),
    index('dsm_checkpoints_pending_idx').on(t.checkAfter).where(sql`state = 'pending'`),
    index('dsm_checkpoints_trace_idx').on(t.traceId, t.service, t.startUs),
    index('dsm_checkpoints_ingested_idx').on(t.ingestedAt),
  ],
);

/** One row per pathway: the chain of checkpoints (root first) that ends at this node. */
export const dsmPathways = pgTable(
  'dsm_pathways',
  {
    /** 16 hex characters: FNV-1a over the parent hash and the node. */
    hash: text('hash').primaryKey(),
    /** '' for a pathway that starts at this node. */
    parentHash: text('parent_hash').notNull().default(''),
    /** Hash of the node identity (service, direction, system, destination, group). */
    node: text('node').notNull(),
    service: text('service').notNull(),
    direction: text('direction').notNull(),
    system: text('system').notNull(),
    destination: text('destination').notNull(),
    groupName: text('group_name').notNull().default(''),
    hops: integer('hops').notNull().default(1),
    /** Root-to-here nodes: [{service, direction, system, destination, group}]. */
    chain: jsonArr<Record<string, string>>('chain'),
    /** spans | dd | both */
    sources: text('sources').notNull().default('spans'),
    firstSeen: ts('first_seen').notNull().defaultNow(),
    lastSeen: ts('last_seen').notNull().defaultNow(),
  },
  (t) => [
    index('dsm_pathways_parent_idx').on(t.parentHash),
    index('dsm_pathways_node_idx').on(t.node),
    index('dsm_pathways_last_seen_idx').on(t.lastSeen),
  ],
);

/**
 * Per-pathway buckets (res 60 = one minute, 3600 = one hour) per environment and source. Sketches are
 * log-bucket maps (index → count, "z" = zeros) with about 1% relative error, merged by adding counts.
 */
export const dsmStats = pgTable(
  'dsm_stats',
  {
    res: integer('res').notNull(),
    ts: ts('ts').notNull(),
    pathway: text('pathway').notNull(),
    node: text('node').notNull(),
    env: text('env').notNull().default(''),
    /** spans (derived from messaging spans) | dd (Datadog tracer pipeline stats) */
    source: text('source').notNull(),
    messages: doublePrecision('messages').notNull().default(0),
    errors: doublePrecision('errors').notNull().default(0),
    /** Consumed messages whose producer was never seen. */
    unlinked: doublePrecision('unlinked').notNull().default(0),
    /** Milliseconds: queue latency (in) or time spent in the service since the upstream consume (out). */
    edgeLat: jsonObj<Record<string, number>>('edge_lat'),
    /** Milliseconds since the pathway started. */
    pathLat: jsonObj<Record<string, number>>('path_lat'),
    payload: jsonObj<Record<string, number>>('payload'),
    payloadSum: doublePrecision('payload_sum').notNull().default(0),
    sampleTrace: text('sample_trace'),
    sampleSpan: text('sample_span'),
  },
  (t) => [
    primaryKey({ columns: [t.res, t.ts, t.pathway, t.env, t.source] }),
    index('dsm_stats_node_idx').on(t.res, t.node, t.ts),
    index('dsm_stats_ts_idx').on(t.res, t.ts),
  ],
);

/** Datadog pathway hashes (uint64, decimal) mapped to Opsvorn pathways. */
export const dsmDdHashes = pgTable(
  'dsm_dd_hashes',
  {
    ddHash: text('dd_hash').primaryKey(),
    ddParent: text('dd_parent').notNull(),
    pathway: text('pathway').notNull(),
    lastSeen: ts('last_seen').notNull().defaultNow(),
  },
  (t) => [index('dsm_dd_hashes_last_seen_idx').on(t.lastSeen)],
);

/** Datadog stats points whose parent hash is not known yet (its service has not reported). */
export const dsmDdPending = pgTable(
  'dsm_dd_pending',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    ddHash: text('dd_hash').notNull(),
    ddParent: text('dd_parent').notNull(),
    node: jsonObj<Record<string, string>>('node'),
    env: text('env').notNull().default(''),
    ts: ts('ts').notNull(),
    messages: doublePrecision('messages').notNull().default(0),
    edgeLat: jsonObj<Record<string, number>>('edge_lat'),
    pathLat: jsonObj<Record<string, number>>('path_lat'),
    payload: jsonObj<Record<string, number>>('payload'),
    payloadSum: doublePrecision('payload_sum').notNull().default(0),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [index('dsm_dd_pending_parent_idx').on(t.ddParent)],
);

/**
 * Offsets and backlog observations per topic/queue, consumer group and partition (-1 = all), one row per
 * minute and source: produce (high watermark), commit (committed offset), lag (messages, from lag
 * metrics), depth (queue depth) and age (seconds since the oldest waiting message was sent).
 */
export const dsmBacklog = pgTable(
  'dsm_backlog',
  {
    system: text('system').notNull(),
    topic: text('topic').notNull(),
    groupName: text('group_name').notNull().default(''),
    partition: integer('partition').notNull().default(-1),
    kind: text('kind').notNull(),
    env: text('env').notNull().default(''),
    /** dd | spans | metrics | poller | api */
    source: text('source').notNull(),
    ts: ts('ts').notNull(),
    value: doublePrecision('value').notNull(),
    /** Epoch ms of the observation the value comes from. */
    at: doublePrecision('at').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.system, t.topic, t.groupName, t.partition, t.kind, t.env, t.source, t.ts] }),
    index('dsm_backlog_ts_idx').on(t.ts),
  ],
);

/** Built-in data streams monitors: end-to-end latency, lag, throughput drop and stopped consumers. */
export const dsmMonitors = pgTable(
  'dsm_monitors',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** e2e_latency | lag_seconds | throughput_drop | consumer_stopped */
    rule: text('rule').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    /** Target: a pathway hash, or a queue (system + topic, optionally a consumer group). */
    pathway: text('pathway').notNull().default(''),
    system: text('system').notNull().default(''),
    topic: text('topic').notNull().default(''),
    groupName: text('group_name').notNull().default(''),
    env: text('env').notNull().default(''),
    /** p50 | p75 | p90 | p95 | p99 (e2e_latency) */
    percentile: text('percentile').notNull().default('p95'),
    windowMinutes: integer('window_minutes').notNull().default(5),
    critical: doublePrecision('critical').notNull(),
    warning: doublePrecision('warning'),
    /** The on-call service paged at critical; null notifies channels only. */
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    channelIds: text('channel_ids').array().notNull().default(sql`'{}'::text[]`),
    severity: text('severity').notNull().default('high'),
    message: text('message').notNull().default(''),
    /** ok | warn | alert | no_data */
    state: text('state').notNull().default('ok'),
    /** The last state acted on (ok | warn | alert): no data in between neither resolves nor re-pages. */
    actedState: text('acted_state').notNull().default('ok'),
    value: doublePrecision('value'),
    baseline: doublePrecision('baseline'),
    detail: text('detail'),
    evaluatedAt: ts('evaluated_at'),
    changedAt: ts('changed_at'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dsm_monitors_target_idx').on(t.rule, t.pathway, t.system, t.topic, t.groupName, t.env)],
);

/** Message schemas seen per topic (schema ids reported by instrumentations). */
export const dsmSchemas = pgTable(
  'dsm_schemas',
  {
    system: text('system').notNull(),
    topic: text('topic').notNull(),
    schemaId: text('schema_id').notNull(),
    schemaName: text('schema_name'),
    schemaType: text('schema_type'),
    services: text('services').array().notNull().default(sql`'{}'::text[]`),
    messages: doublePrecision('messages').notNull().default(0),
    firstSeen: ts('first_seen').notNull().defaultNow(),
    lastSeen: ts('last_seen').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.system, t.topic, t.schemaId] })],
);

/** A rolling sample of recent messages per topic (metadata and a redacted preview when instrumented). */
export const dsmMessageSamples = pgTable(
  'dsm_message_samples',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    system: text('system').notNull(),
    topic: text('topic').notNull(),
    service: text('service').notNull(),
    direction: text('direction').notNull(),
    env: text('env').notNull().default(''),
    traceId: text('trace_id').notNull(),
    spanId: text('span_id').notNull(),
    at: ts('at').notNull(),
    partition: integer('partition'),
    msgOffset: bigint('msg_offset', { mode: 'number' }),
    messageKey: text('message_key'),
    payloadBytes: doublePrecision('payload_bytes'),
    schemaId: text('schema_id'),
    preview: text('preview'),
    headers: jsonObj<Record<string, string>>('headers'),
  },
  (t) => [index('dsm_message_samples_topic_idx').on(t.system, t.topic, t.at)],
);

/** Kafka clusters polled directly for end offsets and committed offsets (ListOffsets + OffsetFetch). */
export const dsmKafkaClusters = pgTable('dsm_kafka_clusters', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** Comma-separated host:port bootstrap brokers (PLAINTEXT). */
  brokers: text('brokers').notNull(),
  env: text('env').notNull().default(''),
  /** Consumer groups to fetch committed offsets for. */
  groups: text('groups').array().notNull().default(sql`'{}'::text[]`),
  /** Topics to watch ([] = every topic the groups commit to). */
  topics: text('topics').array().notNull().default(sql`'{}'::text[]`),
  enabled: boolean('enabled').notNull().default(true),
  intervalSeconds: integer('interval_seconds').notNull().default(30),
  lastPollAt: ts('last_poll_at'),
  lastError: text('last_error'),
  createdAt: createdAt(),
});


// ---------------------------------------------------------------- dataobs

/** Data jobs (OpenLineage jobs: Airflow DAGs and tasks, dbt invocations and models, Spark apps ...). */
export const dataobsJobs = pgTable(
  'dataobs_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    namespace: text('namespace').notNull(),
    name: text('name').notNull(),
    /** airflow | dbt | spark | dagster | flink | custom ... */
    integration: text('integration').notNull().default('custom'),
    /** OpenLineage jobType facet: DAG, TASK, MODEL, JOB, QUERY ... */
    jobType: text('job_type').notNull().default(''),
    /** BATCH | STREAMING */
    processingType: text('processing_type').notNull().default(''),
    parentJobId: uuid('parent_job_id'),
    description: text('description').notNull().default(''),
    owner: text('owner').notNull().default(''),
    /** Cron (or @daily-style preset) the job is expected to follow. */
    schedule: text('schedule'),
    expectedEveryMinutes: integer('expected_every_minutes'),
    slaMinutes: integer('sla_minutes'),
    sql: text('sql').notNull().default(''),
    sourceCode: jsonObj<Record<string, string>>('source_code'),
    facets: jsonObj<Record<string, unknown>>('facets'),
    tags: jsonArr<string>('tags'),
    /** Set when a user edited owner / schedule / SLA, so facets no longer overwrite them. */
    manual: jsonArr<string>('manual'),
    lastState: text('last_state'),
    lastRunAt: ts('last_run_at'),
    lastSuccessAt: ts('last_success_at'),
    lastDurationMs: doublePrecision('last_duration_ms'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dataobs_jobs_key').on(t.namespace, t.name), index('dataobs_jobs_parent_idx').on(t.parentJobId)],
);

/** Job runs (one per OpenLineage runId; dbt artifact runs get deterministic ids). */
export const dataobsRuns = pgTable(
  'dataobs_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: text('run_id').notNull(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => dataobsJobs.id, { onDelete: 'cascade' }),
    parentRunId: text('parent_run_id'),
    /** Top of the run tree; the trace id is derived from it. */
    rootRunId: text('root_run_id').notNull(),
    /** running | success | failed | aborted | other */
    state: text('state').notNull().default('running'),
    startedAt: ts('started_at'),
    endedAt: ts('ended_at'),
    durationMs: doublePrecision('duration_ms'),
    nominalStart: ts('nominal_start'),
    nominalEnd: ts('nominal_end'),
    attempt: integer('attempt').notNull().default(1),
    errorMessage: text('error_message'),
    errorStack: text('error_stack'),
    errorFingerprint: text('error_fingerprint'),
    producer: text('producer').notNull().default(''),
    facets: jsonObj<Record<string, unknown>>('facets'),
    processingEngine: jsonObj<Record<string, string>>('processing_engine'),
    inputs: jsonArr<string>('inputs'),
    outputs: jsonArr<string>('outputs'),
    /** Assembled from child runs because no event of its own arrived. */
    synthetic: boolean('synthetic').notNull().default(false),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    tracedAt: ts('traced_at'),
    eventCount: integer('event_count').notNull().default(0),
    lastEventAt: ts('last_event_at').notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('dataobs_runs_run_id_key').on(t.runId),
    index('dataobs_runs_job_idx').on(t.jobId, t.startedAt),
    index('dataobs_runs_parent_idx').on(t.parentRunId),
    index('dataobs_runs_root_idx').on(t.rootRunId),
    index('dataobs_runs_started_idx').on(t.startedAt),
  ],
);

/** Raw OpenLineage events (deduplicated by content hash so client retries are idempotent). */
export const dataobsEvents = pgTable(
  'dataobs_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    eventKey: text('event_key').notNull(),
    /** run | dataset | job */
    kind: text('kind').notNull(),
    eventType: text('event_type').notNull().default(''),
    eventTime: ts('event_time').notNull(),
    runId: text('run_id'),
    jobNamespace: text('job_namespace'),
    jobName: text('job_name'),
    producer: text('producer').notNull().default(''),
    integration: text('integration').notNull().default(''),
    payload: jsonObj<Record<string, unknown>>('payload'),
    receivedAt: ts('received_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('dataobs_events_key').on(t.eventKey),
    index('dataobs_events_run_idx').on(t.runId),
    index('dataobs_events_received_idx').on(t.receivedAt),
  ],
);

/** Datasets (tables, files, topics) named by OpenLineage namespace + name. */
export const dataobsDatasets = pgTable(
  'dataobs_datasets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    namespace: text('namespace').notNull(),
    name: text('name').notNull(),
    platform: text('platform').notNull().default('unknown'),
    description: text('description').notNull().default(''),
    owner: text('owner').notNull().default(''),
    dataSource: text('data_source').notNull().default(''),
    fields: jsonArr<{ name: string; type: string; description?: string }>('fields'),
    schemaVersion: integer('schema_version').notNull().default(0),
    lastSchemaChangeAt: ts('last_schema_change_at'),
    lastChangeBreaking: boolean('last_change_breaking').notNull().default(false),
    lastUpdatedAt: ts('last_updated_at'),
    rowCount: doublePrecision('row_count'),
    bytes: doublePrecision('bytes'),
    lifecycleState: text('lifecycle_state'),
    facets: jsonObj<Record<string, unknown>>('facets'),
    tags: jsonArr<string>('tags'),
    manual: jsonArr<string>('manual'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dataobs_datasets_key').on(t.namespace, t.name), index('dataobs_datasets_updated_idx').on(t.lastUpdatedAt)],
);

/** One row per write of a dataset (row counts, versions, column metrics over time). */
export const dataobsDatasetVersions = pgTable(
  'dataobs_dataset_versions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    datasetId: uuid('dataset_id')
      .notNull()
      .references(() => dataobsDatasets.id, { onDelete: 'cascade' }),
    at: ts('at').notNull(),
    runId: text('run_id'),
    jobId: uuid('job_id'),
    version: text('version'),
    rowCount: doublePrecision('row_count'),
    bytes: doublePrecision('bytes'),
    schemaChanged: boolean('schema_changed').notNull().default(false),
    lifecycleState: text('lifecycle_state'),
    columnMetrics: jsonObj<Record<string, Record<string, number | null>>>('column_metrics'),
    /** openlineage | dbt | warehouse */
    source: text('source').notNull().default('openlineage'),
  },
  (t) => [index('dataobs_versions_dataset_idx').on(t.datasetId, t.at)],
);

/** Schema history: one row per observed change (added, removed, retyped columns). */
export const dataobsSchemaChanges = pgTable(
  'dataobs_schema_changes',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    datasetId: uuid('dataset_id')
      .notNull()
      .references(() => dataobsDatasets.id, { onDelete: 'cascade' }),
    at: ts('at').notNull(),
    runId: text('run_id'),
    jobId: uuid('job_id'),
    fromVersion: integer('from_version').notNull(),
    toVersion: integer('to_version').notNull(),
    added: jsonArr<{ name: string; type: string }>('added'),
    removed: jsonArr<{ name: string; type: string }>('removed'),
    retyped: jsonArr<{ name: string; from: string; to: string }>('retyped'),
    breaking: boolean('breaking').notNull().default(false),
    fields: jsonArr<{ name: string; type: string }>('fields'),
    source: text('source').notNull().default('openlineage'),
  },
  (t) => [index('dataobs_schema_changes_dataset_idx').on(t.datasetId, t.at), index('dataobs_schema_changes_at_idx').on(t.at)],
);

/** Job ↔ dataset lineage (aggregated over runs; per-run inputs/outputs live on the run). */
export const dataobsLineageEdges = pgTable(
  'dataobs_lineage_edges',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => dataobsJobs.id, { onDelete: 'cascade' }),
    datasetId: uuid('dataset_id')
      .notNull()
      .references(() => dataobsDatasets.id, { onDelete: 'cascade' }),
    /** input | output */
    direction: text('direction').notNull(),
    lastRunId: text('last_run_id'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dataobs_lineage_edges_key').on(t.jobId, t.datasetId, t.direction), index('dataobs_lineage_edges_dataset_idx').on(t.datasetId)],
);

/** Column-level lineage from the OpenLineage columnLineage facet. */
export const dataobsColumnLineage = pgTable(
  'dataobs_column_lineage',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    datasetId: uuid('dataset_id')
      .notNull()
      .references(() => dataobsDatasets.id, { onDelete: 'cascade' }),
    field: text('field').notNull(),
    inputDatasetId: uuid('input_dataset_id')
      .notNull()
      .references(() => dataobsDatasets.id, { onDelete: 'cascade' }),
    inputField: text('input_field').notNull(),
    /** e.g. "DIRECT/IDENTITY", "DIRECT/AGGREGATION", "INDIRECT/FILTER". */
    transformation: text('transformation').notNull().default(''),
    jobId: uuid('job_id'),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('dataobs_column_lineage_key').on(t.datasetId, t.field, t.inputDatasetId, t.inputField),
    index('dataobs_column_lineage_input_idx').on(t.inputDatasetId),
  ],
);

/** Data-quality assertions per run (dbt tests, OpenLineage dataQualityAssertions). */
export const dataobsAssertions = pgTable(
  'dataobs_assertions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    datasetId: uuid('dataset_id').references(() => dataobsDatasets.id, { onDelete: 'cascade' }),
    column: text('column'),
    name: text('name').notNull(),
    /** pass | fail | warn | error | skipped */
    status: text('status').notNull(),
    severity: text('severity').notNull().default('error'),
    message: text('message').notNull().default(''),
    failures: integer('failures'),
    runId: text('run_id'),
    jobId: uuid('job_id'),
    source: text('source').notNull().default('openlineage'),
    at: ts('at').notNull(),
  },
  (t) => [index('dataobs_assertions_dataset_idx').on(t.datasetId, t.at), index('dataobs_assertions_at_idx').on(t.at)],
);

/** Data monitors (job failed / late / duration, freshness, volume, schema, dbt tests, column thresholds). */
export const dataobsMonitors = pgTable('dataobs_monitors', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  type: text('type').notNull(),
  target: jsonObj<Record<string, unknown>>('target'),
  config: jsonObj<Record<string, unknown>>('config'),
  severity: text('severity').notNull().default('warning'),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  channelIds: jsonArr<string>('channel_ids'),
  enabled: boolean('enabled').notNull().default(true),
  template: text('template'),
  /** ok | alert | no_data */
  state: text('state').notNull().default('ok'),
  stateReason: text('state_reason').notNull().default(''),
  lastEvaluatedAt: ts('last_evaluated_at'),
  lastTriggeredAt: ts('last_triggered_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Warehouse connections (Postgres protocol); the password is sealed. */
export const dataobsConnections = pgTable('dataobs_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  kind: text('kind').notNull().default('postgres'),
  host: text('host').notNull(),
  port: integer('port').notNull().default(5432),
  database: text('database').notNull(),
  user: text('user').notNull(),
  secret: text('secret').notNull().default(''),
  ssl: text('ssl').notNull().default('disable'),
  /** Private location it is reached from; null: from Opsvorn. */
  locationId: text('location_id').references(() => locations.id, { onDelete: 'restrict' }),
  namespace: text('namespace').notNull().default(''),
  schemas: jsonArr<string>('schemas'),
  snapshotEveryMinutes: integer('snapshot_every_minutes').notNull().default(360),
  status: text('status').notNull().default('untested'),
  lastTestedAt: ts('last_tested_at'),
  lastError: text('last_error'),
  lastSnapshotAt: ts('last_snapshot_at'),
  tableCount: integer('table_count').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Scheduled warehouse quality checks. */
export const dataobsChecks = pgTable(
  'dataobs_checks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => dataobsConnections.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    type: text('type').notNull(),
    table: text('table').notNull().default(''),
    column: text('column').notNull().default(''),
    sql: text('sql').notNull().default(''),
    op: text('op').notNull().default('<='),
    threshold: doublePrecision('threshold').notNull().default(0),
    everyMinutes: integer('every_minutes').notNull().default(60),
    enabled: boolean('enabled').notNull().default(true),
    severity: text('severity').notNull().default('warning'),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    channelIds: jsonArr<string>('channel_ids'),
    datasetId: uuid('dataset_id').references(() => dataobsDatasets.id, { onDelete: 'set null' }),
    lastRunAt: ts('last_run_at'),
    lastStatus: text('last_status'),
    lastValue: doublePrecision('last_value'),
    lastMessage: text('last_message').notNull().default(''),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('dataobs_checks_connection_idx').on(t.connectionId)],
);

export const dataobsCheckResults = pgTable(
  'dataobs_check_results',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    checkId: uuid('check_id')
      .notNull()
      .references(() => dataobsChecks.id, { onDelete: 'cascade' }),
    at: ts('at').notNull().defaultNow(),
    status: text('status').notNull(),
    value: doublePrecision('value'),
    violations: integer('violations'),
    durationMs: integer('duration_ms').notNull().default(0),
    message: text('message').notNull().default(''),
    samples: jsonArr<Record<string, string>>('samples'),
  },
  (t) => [index('dataobs_check_results_check_idx').on(t.checkId, t.at)],
);

/** Open and past data issues raised by monitors and warehouse checks (one open issue per dedup key). */
export const dataobsIssues = pgTable(
  'dataobs_issues',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    monitorId: uuid('monitor_id').references(() => dataobsMonitors.id, { onDelete: 'cascade' }),
    checkId: uuid('check_id').references(() => dataobsChecks.id, { onDelete: 'cascade' }),
    /** dataobs:<entity>:<rule> */
    dedupKey: text('dedup_key').notNull(),
    type: text('type').notNull(),
    entityKind: text('entity_kind').notNull(),
    entityId: text('entity_id'),
    entityName: text('entity_name').notNull().default(''),
    /** open | resolved */
    status: text('status').notNull().default('open'),
    severity: text('severity').notNull().default('warning'),
    summary: text('summary').notNull(),
    details: text('details').notNull().default(''),
    impact: jsonb('impact').$type<{ datasets: number; jobs: number; owners: string[] }>(),
    serviceId: uuid('service_id'),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    count: integer('count').notNull().default(1),
    openedAt: ts('opened_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [
    uniqueIndex('dataobs_issues_open_key').on(t.dedupKey).where(sql`status = 'open'`),
    index('dataobs_issues_status_idx').on(t.status, t.openedAt),
    index('dataobs_issues_entity_idx').on(t.entityId),
  ],
);

// ---------------------------------------------------------------- cspm
// Cloud security posture management (security/posture): inventory snapshots of cloud accounts and
// Kubernetes clusters, rule evaluations with a findings lifecycle, custom rules and IaC scans.

/** Singleton row (id = 'default'). */
export const postureSettings = pgTable('posture_settings', {
  id: text('id').primaryKey().default('default'),
  scanIntervalMinutes: integer('scan_interval_minutes').notNull().default(360),
  /** critical | high | medium | low | info | off */
  notifyMinSeverity: text('notify_min_severity').notNull().default('high'),
  pageMinSeverity: text('page_min_severity').notNull().default('critical'),
  channelIds: jsonArr<string>('channel_ids'),
  defaultServiceId: uuid('default_service_id').references(() => services.id, { onDelete: 'set null' }),
  digestEnabled: boolean('digest_enabled').notNull().default(true),
  digestHour: integer('digest_hour').notNull().default(8),
  lastDigestAt: ts('last_digest_at'),
  snapshotRetentionDays: integer('snapshot_retention_days').notNull().default(90),
  configChangeEvents: boolean('config_change_events').notNull().default(true),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** A scan target: a connected cloud account (key `cloud:<id>`) or a Kubernetes cluster (`k8s:<name>`). */
export const postureAccounts = pgTable('posture_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  key: text('key').notNull().unique(),
  /** cloud | kubernetes */
  kind: text('kind').notNull(),
  cloudAccountId: uuid('cloud_account_id').references(() => cloudAccounts.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(),
  name: text('name').notNull(),
  externalId: text('external_id'),
  /** Built-in fixture scanned instead of the cloud API (demo data and tests), e.g. `aws:acme-prod`. */
  fixture: text('fixture'),
  enabled: boolean('enabled').notNull().default(false),
  /** Service paged for findings in this account when no better owner is known. */
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  owner: text('owner'),
  /** pending | scanning | ok | partial | error | disabled */
  status: text('status').notNull().default('pending'),
  lastScanAt: ts('last_scan_at'),
  nextScanAt: ts('next_scan_at'),
  lastError: text('last_error'),
  lastDurationMs: integer('last_duration_ms'),
  resourceCount: integer('resource_count').notNull().default(0),
  openFindings: integer('open_findings').notNull().default(0),
  score: doublePrecision('score'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const postureResources = pgTable(
  'posture_resources',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => postureAccounts.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    /** e.g. aws.s3.bucket, k8s.workload (see shared/posture RESOURCE_TYPES). */
    type: text('type').notNull(),
    /** Provider id: ARN, resource self link, ARM id or k8s://cluster/kind/ns/name. */
    resourceId: text('resource_id').notNull(),
    name: text('name').notNull(),
    region: text('region'),
    tags: jsonObj<Record<string, string>>('tags'),
    /** Normalized configuration that rules evaluate. */
    config: jsonObj<Record<string, unknown>>('config'),
    relationships: jsonArr<{ type: string; target: string }>('relationships'),
    hash: text('hash').notNull(),
    owner: text('owner'),
    service: text('service'),
    internetExposed: boolean('internet_exposed').notNull().default(false),
    riskScore: integer('risk_score').notNull().default(0),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    changedAt: ts('changed_at'),
    deletedAt: ts('deleted_at'),
  },
  (t) => [
    uniqueIndex('posture_resources_account_rid_idx').on(t.accountId, t.resourceId),
    index('posture_resources_type_idx').on(t.type),
  ],
);

/** Configuration history: one row per created, changed or deleted resource. */
export const postureSnapshots = pgTable(
  'posture_snapshots',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => postureResources.id, { onDelete: 'cascade' }),
    scanId: uuid('scan_id'),
    /** created | changed | deleted */
    kind: text('kind').notNull(),
    config: jsonObj<Record<string, unknown>>('config'),
    diff: jsonArr<import('../shared/posture').PostureDiffEntry>('diff'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('posture_snapshots_resource_idx').on(t.resourceId, t.at)],
);

/** Latest evaluation of one rule against one resource. Passing evaluations are kept for compliance scores. */
export const postureFindings = pgTable(
  'posture_findings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    ruleId: text('rule_id').notNull(),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => postureResources.id, { onDelete: 'cascade' }),
    accountId: uuid('account_id')
      .notNull()
      .references(() => postureAccounts.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    resourceType: text('resource_type').notNull(),
    region: text('region'),
    /** pass | fail */
    status: text('status').notNull(),
    /** Risk-adjusted severity. */
    severity: text('severity').notNull(),
    ruleSeverity: text('rule_severity').notNull(),
    riskScore: integer('risk_score').notNull().default(0),
    riskFactors: jsonArr<string>('risk_factors'),
    evidence: jsonArr<import('../shared/posture').PostureEvidence>('evidence'),
    message: text('message'),
    owner: text('owner'),
    service: text('service'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    failingSince: ts('failing_since'),
    resolvedAt: ts('resolved_at'),
    /** passed | resource-deleted | rule-disabled | not-applicable */
    resolution: text('resolution'),
    mutedAt: ts('muted_at'),
    mutedUntil: ts('muted_until'),
    muteReason: text('mute_reason'),
    mutedBy: uuid('muted_by').references(() => users.id, { onDelete: 'set null' }),
    alertedAt: ts('alerted_at'),
    /** page | notify */
    alertKind: text('alert_kind'),
    alertServiceId: uuid('alert_service_id'),
  },
  (t) => [
    uniqueIndex('posture_findings_rule_resource_idx').on(t.ruleId, t.resourceId),
    index('posture_findings_status_idx').on(t.status, t.severity),
    index('posture_findings_account_idx').on(t.accountId),
    index('posture_findings_resource_idx').on(t.resourceId),
  ],
);

export const postureFindingEvents = pgTable(
  'posture_finding_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    findingId: uuid('finding_id')
      .notNull()
      .references(() => postureFindings.id, { onDelete: 'cascade' }),
    /** opened | resolved | reopened | muted | unmuted | mute-expired | severity | paged | notified */
    kind: text('kind').notNull(),
    message: text('message').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('posture_finding_events_finding_idx').on(t.findingId, t.at)],
);

/** Per-rule overrides of the built-in catalog. */
export const postureRuleSettings = pgTable('posture_rule_settings', {
  ruleId: text('rule_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(true),
  severity: text('severity'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const postureCustomRules = pgTable('posture_custom_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** custom-<slug>, the id findings reference. */
  ruleId: text('rule_id').notNull().unique(),
  title: text('title').notNull(),
  description: text('description').notNull().default(''),
  provider: text('provider').notNull(),
  resourceType: text('resource_type').notNull(),
  severity: text('severity').notNull(),
  scope: jsonb('scope').$type<import('../shared/posture').PostureCondition | null>(),
  condition: jsonb('condition').$type<import('../shared/posture').PostureCondition>().notNull(),
  remediation: jsonObj<import('../shared/posture').PostureRemediation>('remediation'),
  frameworks: jsonObj<import('../shared/posture').FrameworkMap>('frameworks'),
  enabled: boolean('enabled').notNull().default(true),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const postureScans = pgTable(
  'posture_scans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    accountId: uuid('account_id')
      .notNull()
      .references(() => postureAccounts.id, { onDelete: 'cascade' }),
    /** schedule | manual | demo */
    trigger: text('trigger').notNull(),
    /** running | ok | partial | error */
    status: text('status').notNull().default('running'),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
    durationMs: integer('duration_ms'),
    resources: integer('resources').notNull().default(0),
    evaluations: integer('evaluations').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    newFindings: integer('new_findings').notNull().default(0),
    resolvedFindings: integer('resolved_findings').notNull().default(0),
    changes: integer('changes').notNull().default(0),
    errors: jsonArr<{ scope: string; message: string }>('errors'),
  },
  (t) => [index('posture_scans_account_idx').on(t.accountId, t.startedAt)],
);

export const postureIacScans = pgTable(
  'posture_iac_scans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    formats: jsonArr<string>('formats'),
    source: jsonObj<import('../shared/posture').IacScanSource>('source'),
    /** Minimum severity that fails the scan, or none. */
    failOn: text('fail_on').notNull().default('high'),
    passed: boolean('passed').notNull(),
    resourceCount: integer('resource_count').notNull().default(0),
    findingCount: integer('finding_count').notNull().default(0),
    passedChecks: integer('passed_checks').notNull().default(0),
    counts: jsonObj<Record<string, number>>('counts'),
    findings: jsonArr<import('../shared/posture').IacFinding>('findings'),
    resources: jsonArr<import('../shared/posture').IacScanDetail['resources'][number]>('resources'),
    errors: jsonArr<string>('errors'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('posture_iac_scans_created_idx').on(t.createdAt)],
);

/** Daily posture score and open-finding counts (one row per UTC day, updated after every scan). */
export const postureTrend = pgTable('posture_trend', {
  day: date('day', { mode: 'string' }).primaryKey(),
  score: doublePrecision('score'),
  critical: integer('critical').notNull().default(0),
  high: integer('high').notNull().default(0),
  medium: integer('medium').notNull().default(0),
  low: integer('low').notNull().default(0),
  info: integer('info').notNull().default(0),
  frameworks: jsonObj<Record<string, number | null>>('frameworks'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- debugger
// Live debugger (telemetry/debugger/**, shared/debugger.ts, docs/live-debugger.md).

/** A log point or metric point that running processes of a service add to one of their lines. */
export const debuggerProbes = pgTable(
  'debugger_probes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    kind: text('kind').$type<import('../shared/debugger').ProbeKind>().notNull(),
    service: text('service').notNull(),
    /** Null: every environment of the service. */
    env: text('env'),
    file: text('file').notNull(),
    line: integer('line').notNull(),
    condition: text('condition').notNull().default(''),
    message: text('message').notNull().default(''),
    capture: boolean('capture').notNull().default(false),
    metric: jsonb('metric').$type<{ name: string; type: import('../shared/debugger').ProbeMetricType; value: string }>(),
    enabled: boolean('enabled').notNull().default(true),
    /** Goes up with every change of what the probe does; processes then replace it. */
    revision: integer('revision').notNull().default(1),
    expiresAt: ts('expires_at').notNull(),
    hits: bigint('hits', { mode: 'number' }).notNull().default(0),
    dropped: bigint('dropped', { mode: 'number' }).notNull().default(0),
    lastSnapshotAt: ts('last_snapshot_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: ts('created_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('debugger_probes_service_idx').on(t.service, t.expiresAt), index('debugger_probes_created_idx').on(t.createdAt)],
);

/** Processes that ask for probes. */
export const debuggerInstances = pgTable(
  'debugger_instances',
  {
    id: text('id').primaryKey(),
    service: text('service').notNull(),
    env: text('env'),
    version: text('version'),
    host: text('host'),
    language: text('language').notNull(),
    sdkVersion: text('sdk_version'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [index('debugger_instances_service_idx').on(t.service, t.lastSeenAt), index('debugger_instances_seen_idx').on(t.lastSeenAt)],
);

/** How a process does with a probe; the counters are those of the process since it took this revision. */
export const debuggerProbeStatus = pgTable(
  'debugger_probe_status',
  {
    probeId: uuid('probe_id')
      .notNull()
      .references(() => debuggerProbes.id, { onDelete: 'cascade' }),
    instance: text('instance').notNull(),
    revision: integer('revision').notNull(),
    state: text('state').$type<import('../shared/debugger').ProbeState>().notNull(),
    message: text('message'),
    file: text('file'),
    line: integer('line'),
    source: jsonb('source').$type<import('../shared/debugger').ProbeSourceLine[]>(),
    hits: bigint('hits', { mode: 'number' }).notNull().default(0),
    dropped: bigint('dropped', { mode: 'number' }).notNull().default(0),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.probeId, t.instance] })],
);

/** What a log point recorded. The message is also kept as a log. */
export const debuggerSnapshots = pgTable(
  'debugger_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    probeId: uuid('probe_id')
      .notNull()
      .references(() => debuggerProbes.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    at: ts('at').notNull(),
    message: text('message').notNull(),
    env: text('env'),
    host: text('host'),
    version: text('version'),
    instance: text('instance').notNull(),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    // Not jsonb, which would sort the variables and their fields.
    variables: json('variables').$type<Record<string, import('../shared/debugger').ProbeValue>>(),
    stack: json('stack').$type<import('../shared/debugger').ProbeFrame[]>(),
  },
  (t) => [index('debugger_snapshots_probe_idx').on(t.probeId, t.at), index('debugger_snapshots_at_idx').on(t.at)],
);


// ---------------------------------------------------------------- chaos
// Chaos engineering (chaos/**, docs/chaos.md). The kill switch and policy live in `settings`
// (keys chaos_kill_switch, chaos_policy).

/** A fault-injection experiment; `version` bumps on every edit and production runs need it approved. */
export const chaosExperiments = pgTable(
  'chaos_experiments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    hypothesis: text('hypothesis').notNull().default(''),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    team: text('team').notNull().default(''),
    environment: text('environment').notNull().default('staging'),
    tags: jsonArr<string>('tags'),
    definition: jsonObj<import('../shared/chaos').ChaosDefinition>('definition'),
    channelIds: jsonArr<string>('channel_ids'),
    scheduleCron: text('schedule_cron'),
    scheduleTimezone: text('schedule_timezone').notNull().default('UTC'),
    scheduleEnabled: boolean('schedule_enabled').notNull().default(false),
    nextRunAt: ts('next_run_at'),
    version: integer('version').notNull().default(1),
    approvedVersion: integer('approved_version'),
    approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: ts('approved_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    lastRunId: uuid('last_run_id'),
    lastRunAt: ts('last_run_at'),
    lastStatus: text('last_status'),
    lastVerdict: text('last_verdict'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('chaos_experiments_next_run_idx').on(t.scheduleEnabled, t.nextRunAt)],
);

/** One execution of an experiment: phases, steps, guardrail samples, detections and the rollback journal. */
export const chaosRuns = pgTable(
  'chaos_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    experimentId: uuid('experiment_id')
      .notNull()
      .references(() => chaosExperiments.id, { onDelete: 'cascade' }),
    experimentVersion: integer('experiment_version').notNull(),
    name: text('name').notNull(),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    environment: text('environment').notNull(),
    /** manual | schedule | gameday */
    trigger: text('trigger').notNull().default('manual'),
    gamedayId: uuid('gameday_id'),
    triggeredBy: uuid('triggered_by').references(() => users.id, { onDelete: 'set null' }),
    /** queued | running | completed | halted | failed | cancelled */
    status: text('status').notNull().default('queued'),
    phase: text('phase').notNull().default('precheck'),
    /** held | failed | inconclusive */
    verdict: text('verdict'),
    haltReason: text('halt_reason'),
    haltedBy: text('halted_by'),
    /** Definition snapshot and resolved targets at start. */
    plan: jsonObj<{ definition: import('../shared/chaos').ChaosDefinition; targets: import('../shared/chaos').TargetResolution[] }>('plan'),
    phases: jsonArr<import('../shared/chaos').PhaseState>('phases'),
    steps: jsonArr<import('../shared/chaos').StepState>('steps'),
    checks: jsonArr<import('../shared/chaos').CheckState>('checks'),
    samples: jsonArr<import('../shared/chaos').ChaosSample>('samples'),
    detections: jsonArr<import('../shared/chaos').DetectionResult>('detections'),
    findings: jsonArr<import('../shared/chaos').ChaosFinding>('findings'),
    events: jsonArr<import('../shared/chaos').RunEvent>('events'),
    journal: jsonArr<import('../shared/chaos').JournalEntry>('journal'),
    faultStartedAt: ts('fault_started_at'),
    startedAt: ts('started_at'),
    endedAt: ts('ended_at'),
    /** Written by the process driving the run; a stale heartbeat means that process died. */
    heartbeatAt: ts('heartbeat_at'),
    createdAt: createdAt(),
  },
  (t) => [index('chaos_runs_experiment_idx').on(t.experimentId, t.createdAt), index('chaos_runs_status_idx').on(t.status)],
);

/** Fault-injection proxy route: a listener in front of a dependency that faults are injected into. */
export const chaosProxyRoutes = pgTable(
  'chaos_proxy_routes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** http | tcp */
    protocol: text('protocol').notNull().default('http'),
    /** Where the listener runs: the built-in location (the server) or a private location's runner. */
    locationId: text('location_id').notNull(),
    listenHost: text('listen_host').notNull().default('127.0.0.1'),
    listenPort: integer('listen_port').notNull(),
    /** http: base URL; tcp: host:port. */
    upstream: text('upstream').notNull(),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('chaos_proxy_routes_listen_idx').on(t.locationId, t.listenHost, t.listenPort)],
);

/** Kubernetes API access for pod and deployment faults; the bearer token is sealed with sealValue. */
export const chaosClusters = pgTable('chaos_clusters', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  apiUrl: text('api_url').notNull(),
  token: text('token').notNull(),
  caCert: text('ca_cert'),
  insecureSkipTlsVerify: boolean('insecure_skip_tls_verify').notNull().default(false),
  /** Namespaces chaos may touch (required; kube-system, kube-public and kube-node-lease never). */
  namespaces: jsonArr<string>('namespaces'),
  lastCheckedAt: ts('last_checked_at'),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** A paging fire drill: a clearly marked drill alert through a service's escalation policy. */
export const chaosDrills = pgTable(
  'chaos_drills',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    serviceId: uuid('service_id')
      .notNull()
      .references(() => services.id, { onDelete: 'cascade' }),
    team: text('team').notNull().default(''),
    severity: text('severity').notNull().default('high'),
    /** Resolve the drill alert after this many minutes without an ack. */
    autoResolveMinutes: integer('auto_resolve_minutes').notNull().default(15),
    resolveOnAck: boolean('resolve_on_ack').notNull().default(true),
    /** Target time-to-acknowledge used for readiness. */
    ackTargetSec: integer('ack_target_sec').notNull().default(300),
    scheduleCron: text('schedule_cron'),
    scheduleTimezone: text('schedule_timezone').notNull().default('UTC'),
    scheduleEnabled: boolean('schedule_enabled').notNull().default(false),
    nextRunAt: ts('next_run_at'),
    lastRunId: uuid('last_run_id'),
    lastRunAt: ts('last_run_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('chaos_drills_next_run_idx').on(t.scheduleEnabled, t.nextRunAt)],
);

export const chaosDrillRuns = pgTable(
  'chaos_drill_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    drillId: uuid('drill_id')
      .notNull()
      .references(() => chaosDrills.id, { onDelete: 'cascade' }),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    alertId: integer('alert_id').references(() => alerts.id, { onDelete: 'set null' }),
    /** running | completed | failed | cancelled */
    status: text('status').notNull().default('running'),
    trigger: text('trigger').notNull().default('manual'),
    gamedayId: uuid('gameday_id'),
    triggeredBy: uuid('triggered_by').references(() => users.id, { onDelete: 'set null' }),
    resolveBy: ts('resolve_by'),
    report: jsonObj<import('../shared/chaos').DrillReport>('report'),
    startedAt: ts('started_at').notNull().defaultNow(),
    endedAt: ts('ended_at'),
    createdAt: createdAt(),
  },
  (t) => [index('chaos_drill_runs_drill_idx').on(t.drillId, t.createdAt), index('chaos_drill_runs_status_idx').on(t.status)],
);

/** A game day: participants, a checklist, experiments and drills in order, a timeline and an after-action report. */
export const chaosGamedays = pgTable('chaos_gamedays', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  scheduledAt: ts('scheduled_at'),
  /** planned | running | completed | cancelled */
  status: text('status').notNull().default('planned'),
  facilitatorId: uuid('facilitator_id').references(() => users.id, { onDelete: 'set null' }),
  participants: jsonArr<string>('participants'),
  checklist: jsonArr<import('../shared/chaos').GamedayChecklistItem>('checklist'),
  items: jsonArr<import('../shared/chaos').GamedayItem>('items'),
  timeline: jsonArr<import('../shared/chaos').GamedayNote>('timeline'),
  report: jsonObj<import('../shared/chaos').AfterActionReport>('report'),
  startedAt: ts('started_at'),
  endedAt: ts('ended_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- gitops

/** Where configuration documents come from: a GitHub repository, an HTTPS tarball or a server directory. */
export const gitopsSources = pgTable('gitops_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  /** github | https | directory */
  type: text('type').notNull(),
  /** {repo, branch, path, apiUrl} | {url, path} | {dir, path} */
  config: jsonObj<Record<string, unknown>>('config'),
  /** JSON map {token?, webhookSecret?} sealed with sealValue; never returned by the API. */
  secrets: text('secrets'),
  enabled: boolean('enabled').notNull().default(true),
  autoApply: boolean('auto_apply').notNull().default(false),
  prune: boolean('prune').notNull().default(false),
  /** 0 = webhook and manual syncs only. */
  pollMinutes: integer('poll_minutes').notNull().default(5),
  revertDrift: boolean('revert_drift').notNull().default(false),
  notifyOnDrift: boolean('notify_on_drift').notNull().default(false),
  notifyChannelIds: jsonArr<string>('notify_channel_ids'),
  /** Pages this service when a sync fails or drift is found (dedup key gitops:source:<id>). */
  pageServiceId: uuid('page_service_id').references(() => services.id, { onDelete: 'set null' }),
  /** Identity used for syncs (RBAC and audit); defaults to the creator. */
  runAsUserId: uuid('run_as_user_id').references(() => users.id, { onDelete: 'set null' }),
  lastSyncAt: ts('last_sync_at'),
  lastCommit: text('last_commit'),
  /** never | ok | noop | pending_approval | partial | failed */
  lastStatus: text('last_status').notNull().default('never'),
  lastError: text('last_error'),
  nextSyncAt: ts('next_sync_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Resources managed by code: the identity (kind, name) mapped to the live resource id. */
export const gitopsBindings = pgTable(
  'gitops_bindings',
  {
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    resourceId: text('resource_id').notNull(),
    sourceId: uuid('source_id').references(() => gitopsSources.id, { onDelete: 'set null' }),
    /** cli | api | ui | sync | import */
    origin: text('origin').notNull().default('api'),
    path: text('path'),
    commit: text('commit'),
    /** Hash of the desired spec (secrets as keyed hashes) at the last apply. */
    specHash: text('spec_hash').notNull(),
    /** Hash of the live spec read back right after the last apply. */
    liveHash: text('live_hash').notNull(),
    /** Desired spec at the last apply, secrets replaced by keyed hashes (never plaintext). */
    lastApplied: jsonObj<Record<string, unknown>>('last_applied'),
    /** Live spec right after the last apply, secrets replaced by keyed hashes. Drift diffs start here. */
    liveSnapshot: jsonObj<Record<string, unknown>>('live_snapshot'),
    secretHashes: jsonObj<Record<string, string>>('secret_hashes'),
    /** Stored secrets (`name/key`) the last applied document referenced. */
    secretRefs: jsonArr<string>('secret_refs'),
    labels: jsonObj<Record<string, string>>('labels'),
    annotations: jsonObj<Record<string, string>>('annotations'),
    appliedBy: uuid('applied_by').references(() => users.id, { onDelete: 'set null' }),
    appliedAt: ts('applied_at').notNull().defaultNow(),
    /** in_sync | drifted | missing | error */
    driftStatus: text('drift_status').notNull().default('in_sync'),
    drift: jsonArr<Record<string, unknown>>('drift'),
    driftError: text('drift_error'),
    driftCheckedAt: ts('drift_checked_at'),
    driftNotifiedAt: ts('drift_notified_at'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.name] }),
    uniqueIndex('gitops_bindings_resource_idx').on(t.kind, t.resourceId),
    index('gitops_bindings_source_idx').on(t.sourceId),
  ],
);

/** Sealed key/value secrets referenced from documents with `secretRef: {name, key}`. */
export const gitopsSecrets = pgTable('gitops_secrets', {
  name: text('name').primaryKey(),
  description: text('description').notNull().default(''),
  /** JSON map sealed with sealValue. */
  data: text('data').notNull(),
  keys: jsonArr<string>('keys'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Plans, applies and sync history. */
export const gitopsPlans = pgTable(
  'gitops_plans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sourceId: uuid('source_id').references(() => gitopsSources.id, { onDelete: 'cascade' }),
    /** cli | api | ui | sync | import */
    origin: text('origin').notNull().default('api'),
    /** planned | pending_approval | applying | applied | partial | failed | invalid | noop | discarded | superseded */
    status: text('status').notNull().default('planned'),
    trigger: text('trigger'),
    commit: text('commit'),
    commitMessage: text('commit_message'),
    commitAuthor: text('commit_author'),
    ref: text('ref'),
    prune: boolean('prune').notNull().default(false),
    /** Kinds a prune may delete from (empty = every kind). */
    pruneKinds: jsonArr<string>('prune_kinds'),
    summary: jsonObj<Record<string, number>>('summary'),
    /** Parsed documents as JSON sealed with sealValue (they may hold literal secrets). */
    documents: text('documents'),
    changes: jsonArr<Record<string, unknown>>('changes'),
    errors: jsonArr<Record<string, unknown>>('errors'),
    warnings: jsonArr<Record<string, unknown>>('warnings'),
    results: jsonArr<Record<string, unknown>>('results'),
    error: text('error'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    appliedBy: uuid('applied_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    appliedAt: ts('applied_at'),
  },
  (t) => [index('gitops_plans_source_idx').on(t.sourceId, t.createdAt), index('gitops_plans_created_idx').on(t.createdAt)],
);


// ---------------------------------------------------------------- errors
// Unified error tracking (telemetry/errors): one issue inbox over APM, RUM, logs, mobile and SDK errors.

/** An error issue: events grouped by fingerprint, across every source. */
export const etIssues = pgTable(
  'et_issues',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Short human id (ERR-<n>). */
    shortId: serial('short_id').notNull().unique(),
    /** Group fingerprint the issue was created with. */
    fingerprint: text('fingerprint').notNull(),
    service: text('service').notNull().default(''),
    title: text('title').notNull(),
    errorType: text('error_type'),
    message: text('message'),
    /** Where it happened: the top in-app frame, the resource or the logger. */
    culprit: text('culprit'),
    platform: text('platform'),
    /** fatal | error | warning */
    level: text('level').notNull().default('error'),
    /** Sources that reported events: apm, rum, logs, mobile, sdk. */
    sources: jsonArr<string>('sources'),
    /** Environments that reported events. */
    envs: jsonArr<string>('envs'),
    /** unresolved | resolved | ignored | archived */
    status: text('status').notNull().default('unresolved'),
    /** now | next_release | in_version (set while resolved). */
    resolveMode: text('resolve_mode'),
    /** Release that contains the fix: events from it or newer reopen the issue as a regression. */
    resolvedInRelease: text('resolved_in_release'),
    /** Newest release when it was resolved: events from older releases never reopen it. */
    resolveBaseRelease: text('resolve_base_release'),
    resolvedAt: ts('resolved_at'),
    /** Ignore conditions {count?, users?, until?, baseCount, baseUsers}; null = until changed by hand. */
    ignoreUntil: jsonb('ignore_until').$type<{ count?: number; users?: number; until?: string; baseCount: number; baseUsers: number } | null>(),
    /** user:<uuid> | team:<name> */
    assignee: text('assignee'),
    /** high | medium | low */
    priority: text('priority').notNull().default('medium'),
    /** Set when someone chose the priority (automatic scoring then leaves it alone). */
    priorityManual: boolean('priority_manual').notNull().default(false),
    count: bigint('count', { mode: 'number' }).notNull().default(0),
    userCount: integer('user_count').notNull().default(0),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    firstRelease: text('first_release'),
    lastRelease: text('last_release'),
    regressedAt: ts('regressed_at'),
    regressedInRelease: text('regressed_in_release'),
    /** Newest event snapshot for lists: frames, request, tags. */
    sample: jsonObj<Record<string, unknown>>('sample'),
    /** Linked cases, incidents and external tickets: [{kind, id, url, title}]. */
    links: jsonArr<{ kind: string; id: string; url: string; title?: string }>('links'),
    /** Set while merged into another issue (hidden from the inbox until unmerged). */
    mergedIntoId: uuid('merged_into_id'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('et_issues_seen_idx').on(t.lastSeenAt),
    index('et_issues_service_idx').on(t.service, t.lastSeenAt),
    index('et_issues_merged_idx').on(t.mergedIntoId),
  ],
);

/** Group fingerprints of an issue (an issue has several after a merge). */
export const etFingerprints = pgTable(
  'et_fingerprints',
  {
    fingerprint: text('fingerprint').primaryKey(),
    issueId: uuid('issue_id')
      .notNull()
      .references(() => etIssues.id, { onDelete: 'cascade' }),
    /** Issue the fingerprint created: unmerge moves it back there. */
    originIssueId: uuid('origin_issue_id'),
    createdAt: createdAt(),
  },
  (t) => [index('et_fingerprints_issue_idx').on(t.issueId)],
);

/** Source-specific issue keys (APM fingerprint, "<appId>:<fingerprint>" for RUM) mapped to group fingerprints. */
export const etAliases = pgTable(
  'et_aliases',
  {
    source: text('source').notNull(),
    ref: text('ref').notNull(),
    fingerprint: text('fingerprint').notNull(),
  },
  (t) => [primaryKey({ columns: [t.source, t.ref, t.fingerprint] }), index('et_aliases_fp_idx').on(t.fingerprint)],
);

/** Error events (occurrences), trimmed per issue and by age; counts live in et_stats. */
export const etEvents = pgTable(
  'et_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Client event id (Sentry event_id) or a derived one (deduplicates retries). */
    eventId: text('event_id').notNull(),
    issueId: uuid('issue_id')
      .notNull()
      .references(() => etIssues.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    ts: ts('ts').notNull(),
    receivedAt: ts('received_at').notNull().defaultNow(),
    /** apm | rum | logs | mobile | sdk */
    source: text('source').notNull(),
    service: text('service').notNull().default(''),
    env: text('env').notNull().default(''),
    release: text('release'),
    platform: text('platform'),
    level: text('level').notNull().default('error'),
    errorType: text('error_type'),
    message: text('message'),
    culprit: text('culprit'),
    handled: boolean('handled'),
    userKey: text('user_key'),
    sessionId: text('session_id'),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    url: text('url'),
    tags: jsonObj<Record<string, string>>('tags'),
    /** Frames, exception chain, breadcrumbs, contexts, request and user. */
    data: jsonObj<Record<string, unknown>>('data'),
  },
  (t) => [
    uniqueIndex('et_events_event_id_idx').on(t.eventId),
    // One occurrence per span: the same exception reported by a span, a log line and an SDK counts once.
    uniqueIndex('et_events_span_idx').on(t.fingerprint, t.traceId, t.spanId).where(sql`span_id is not null`),
    index('et_events_issue_ts_idx').on(t.issueId, t.ts),
    index('et_events_ts_idx').on(t.ts),
  ],
);

/** Event counts per group fingerprint, minute (or coarser bucket), env and release. */
export const etStats = pgTable(
  'et_stats',
  {
    fingerprint: text('fingerprint').notNull(),
    ts: ts('ts').notNull(),
    env: text('env').notNull().default(''),
    release: text('release').notNull().default(''),
    issueId: uuid('issue_id')
      .notNull()
      .references(() => etIssues.id, { onDelete: 'cascade' }),
    count: integer('count').notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.fingerprint, t.ts, t.env, t.release] }),
    index('et_stats_issue_ts_idx').on(t.issueId, t.ts),
    index('et_stats_ts_idx').on(t.ts),
  ],
);

/** Users affected per group fingerprint. */
export const etIssueUsers = pgTable(
  'et_issue_users',
  {
    fingerprint: text('fingerprint').notNull(),
    userKey: text('user_key').notNull(),
    issueId: uuid('issue_id')
      .notNull()
      .references(() => etIssues.id, { onDelete: 'cascade' }),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.fingerprint, t.userKey] }), index('et_issue_users_issue_idx').on(t.issueId, t.lastSeenAt)],
);

/** Releases per service: from deployment change events and event versions. */
export const etReleases = pgTable(
  'et_releases',
  {
    service: text('service').notNull(),
    version: text('version').notNull(),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    deployedAt: ts('deployed_at'),
    envs: jsonArr<string>('envs'),
    /** Commits in the release: [{sha, message, author, files?, url?, ts?}]. */
    commits: jsonArr<{ sha: string; message?: string; author?: string; files?: string[]; url?: string; ts?: string }>('commits'),
    repoUrl: text('repo_url'),
    meta: jsonObj<Record<string, unknown>>('meta'),
  },
  (t) => [primaryKey({ columns: [t.service, t.version] }), index('et_releases_seen_idx').on(t.firstSeenAt)],
);

/** SDK release-health sessions (Sentry session and sessions items) per service, env, release and hour. */
export const etSessions = pgTable(
  'et_sessions',
  {
    service: text('service').notNull(),
    env: text('env').notNull().default(''),
    release: text('release').notNull().default(''),
    ts: ts('ts').notNull(),
    total: integer('total').notNull().default(0),
    errored: integer('errored').notNull().default(0),
    crashed: integer('crashed').notNull().default(0),
    abnormal: integer('abnormal').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.service, t.env, t.release, t.ts] }), index('et_sessions_ts_idx').on(t.ts)],
);

/** Distinct session users per release (crash-free users). */
export const etSessionUsers = pgTable(
  'et_session_users',
  {
    service: text('service').notNull(),
    env: text('env').notNull().default(''),
    release: text('release').notNull().default(''),
    userKey: text('user_key').notNull(),
    crashed: boolean('crashed').notNull().default(false),
    lastSeenAt: ts('last_seen_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.service, t.env, t.release, t.userKey] }), index('et_session_users_seen_idx').on(t.lastSeenAt)],
);

/** Custom grouping: events matching every matcher get the rule's fingerprint. */
export const etFingerprintRules = pgTable('et_fingerprint_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  position: integer('position').notNull().default(0),
  /** [{field: type|message|module|path|function|service|env|source|platform|tag.<key>, pattern (glob)}] */
  matchers: jsonArr<{ field: string; pattern: string }>('matchers'),
  /** Group key template: text with {{ default }}, {{ type }}, {{ message }}, {{ service }}, {{ function }}, {{ module }}. */
  fingerprint: text('fingerprint').notNull(),
  /** Optional issue title template (same variables). */
  title: text('title'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Ownership rules (manual or from an uploaded CODEOWNERS file): first match assigns new issues. */
export const etOwnershipRules = pgTable('et_ownership_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  position: integer('position').notNull().default(0),
  /** path | module | service | url | type | tag.<key> */
  kind: text('kind').notNull(),
  pattern: text('pattern').notNull(),
  /** user:<email or id> | team:<name> */
  owners: jsonArr<string>('owners'),
  /** manual | codeowners */
  source: text('source').notNull().default('manual'),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: createdAt(),
});

/** Issue alert rules: page or notify on new, regressed, spiking or widespread issues. */
export const etAlertRules = pgTable('et_alert_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** new_issue | regression | spike | users | frequency */
  trigger: text('trigger').notNull(),
  /** users: at least N users; frequency: at least N events; spike: N times the baseline. */
  threshold: doublePrecision('threshold'),
  windowMinutes: integer('window_minutes').notNull().default(60),
  /** {services?, envs?, teams?, sources?, levels?, query?} */
  filters: jsonObj<{ services?: string[]; envs?: string[]; teams?: string[]; sources?: string[]; levels?: string[]; query?: string }>('filters'),
  /** Open an alert on an on-call service (dedup errors:<issueId>). */
  page: boolean('page').notNull().default(true),
  /** On-call service to page; null = the service definition's on-call service. */
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  severity: text('severity').notNull().default('high'),
  channelIds: jsonArr<string>('channel_ids'),
  /** Re-notify an issue at most this often while it keeps matching. */
  frequencyMinutes: integer('frequency_minutes').notNull().default(60),
  lastFiredAt: ts('last_fired_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** What an alert rule did for an issue: the paging alert it opened and when it last fired. */
export const etAlertState = pgTable(
  'et_alert_state',
  {
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => etAlertRules.id, { onDelete: 'cascade' }),
    issueId: uuid('issue_id')
      .notNull()
      .references(() => etIssues.id, { onDelete: 'cascade' }),
    firedAt: ts('fired_at').notNull(),
    /** The paging alert (alerts.id) when the rule pages. */
    alertId: integer('alert_id'),
    serviceId: uuid('service_id'),
    open: boolean('open').notNull().default(true),
    resolvedAt: ts('resolved_at'),
    lastValue: doublePrecision('last_value'),
  },
  (t) => [primaryKey({ columns: [t.ruleId, t.issueId] }), index('et_alert_state_issue_idx').on(t.issueId)],
);

/** Issue timeline: lifecycle changes, assignments, alerts, links and comments. */
export const etActivity = pgTable(
  'et_activity',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    issueId: uuid('issue_id')
      .notNull()
      .references(() => etIssues.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull().defaultNow(),
    /** first_seen | regression | resolved | unresolved | ignored | unignored | archived | assigned | priority | merged | unmerged | alert | link | comment | release */
    kind: text('kind').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    actor: text('actor').notNull().default('Opsvorn'),
    text: text('text').notNull().default(''),
    data: jsonObj<Record<string, unknown>>('data'),
    editedAt: ts('edited_at'),
  },
  (t) => [index('et_activity_issue_idx').on(t.issueId, t.ts)],
);

/** Sentry-compatible projects: the DSN public key maps to an ingest key (deleting the key revokes the DSN). */
export const etProjects = pgTable('et_projects', {
  /** Numeric, because Sentry SDKs require a numeric project id in the DSN. */
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  /** Telemetry service of events without a "service" tag. */
  service: text('service').notNull(),
  env: text('env'),
  platform: text('platform'),
  publicKey: text('public_key').notNull().unique(),
  ingestKeyId: uuid('ingest_key_id').references(() => ingestKeys.id, { onDelete: 'set null' }),
  eventCount: bigint('event_count', { mode: 'number' }).notNull().default(0),
  lastEventAt: ts('last_event_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

/** Saved inbox searches. */
export const etSavedFilters = pgTable('et_saved_filters', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  query: text('query').notNull().default(''),
  sort: text('sort').notNull().default('last_seen'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
});

/** Outgoing webhooks on issue events (signed with HMAC-SHA256 when a secret is set). */
export const etWebhooks = pgTable('et_webhooks', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  /** Sealed with the instance secret. */
  secret: text('secret'),
  /** issue.created | issue.regressed | issue.resolved | issue.assigned | issue.alert */
  events: jsonArr<string>('events'),
  enabled: boolean('enabled').notNull().default(true),
  lastStatus: integer('last_status'),
  lastError: text('last_error'),
  lastDeliveryAt: ts('last_delivery_at'),
  createdAt: createdAt(),
});

/** Uploaded JavaScript source maps per service, release and minified file. */
export const etSourceMaps = pgTable(
  'et_source_maps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    service: text('service').notNull(),
    release: text('release').notNull(),
    /** Minified file name or URL path (matched by suffix). */
    file: text('file').notNull(),
    map: text('map').notNull(),
    size: integer('size').notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('et_source_maps_file_idx').on(t.service, t.release, t.file)],
);

/** Cursors of the error source consumers (logs, pull sources, change events). */
export const etCursors = pgTable('et_cursors', {
  name: text('name').primaryKey(),
  value: text('value').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- slo

/**
 * Precomputed SLI counts: per minute (res 60) for the last two days, rolled up hourly (res 3600)
 * before that. grp is '' for the whole SLO, or the group key of a grouped SLO.
 */
export const sloSliPoints = pgTable(
  'slo_sli_points',
  {
    sloId: uuid('slo_id')
      .notNull()
      .references(() => slos.id, { onDelete: 'cascade' }),
    grp: text('grp').notNull().default(''),
    res: integer('res').notNull(),
    ts: ts('ts').notNull(),
    good: doublePrecision('good').notNull().default(0),
    total: doublePrecision('total').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.sloId, t.grp, t.res, t.ts] }), index('slo_sli_points_slo_ts_idx').on(t.sloId, t.ts)],
);

/** Time excluded from an SLO: one-off, recurring (cron + duration) or a maintenance window's occurrences. */
export const sloCorrections = pgTable(
  'slo_corrections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sloId: uuid('slo_id')
      .notNull()
      .references(() => slos.id, { onDelete: 'cascade' }),
    description: text('description').notNull().default(''),
    /** scheduled_maintenance | outside_business_hours | deployment | other */
    category: text('category').notNull().default('scheduled_maintenance'),
    /** once | recurring | maintenance */
    kind: text('kind').notNull().default('once'),
    startsAt: ts('starts_at'),
    endsAt: ts('ends_at'),
    cron: text('cron'),
    durationMinutes: integer('duration_minutes'),
    timezone: text('timezone').notNull().default('UTC'),
    maintenanceWindowId: uuid('maintenance_window_id').references(() => maintenanceWindows.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('slo_corrections_slo_idx').on(t.sloId)],
);

/** Latest evaluated status per SLO and group (grp '' = the whole SLO), so lists stay cheap. */
export const sloStatus = pgTable(
  'slo_status',
  {
    sloId: uuid('slo_id')
      .notNull()
      .references(() => slos.id, { onDelete: 'cascade' }),
    grp: text('grp').notNull().default(''),
    computedAt: ts('computed_at').notNull(),
    sli: doublePrecision('sli'),
    good: doublePrecision('good').notNull().default(0),
    total: doublePrecision('total').notNull().default(0),
    budgetRemaining: doublePrecision('budget_remaining'),
    /** Burn rate per window ("5m", "1h"…); null where the window has no data. */
    burn: jsonObj<Record<string, number | null>>('burn'),
    /** ok | warning | breached | no_data */
    state: text('state').notNull().default('no_data'),
    extras: jsonObj<Record<string, unknown>>('extras'),
  },
  (t) => [primaryKey({ columns: [t.sloId, t.grp] })],
);

/** Firing state of each alert and budget policy (per group for per-group policies). */
export const sloPolicyState = pgTable(
  'slo_policy_state',
  {
    sloId: uuid('slo_id')
      .notNull()
      .references(() => slos.id, { onDelete: 'cascade' }),
    policyId: text('policy_id').notNull(),
    grp: text('grp').notNull().default(''),
    /** ok | firing */
    state: text('state').notNull().default('ok'),
    since: ts('since').notNull().defaultNow(),
    alertId: integer('alert_id'),
    incidentId: uuid('incident_id'),
    lastValue: jsonObj<Record<string, unknown>>('last_value'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.sloId, t.policyId, t.grp] })],
);

/** Release freezes set by error-budget policies or by hand; active while ended_at is null (and ends_at is ahead). */
export const sloFreezes = pgTable(
  'slo_freezes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sloId: uuid('slo_id').references(() => slos.id, { onDelete: 'set null' }),
    serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
    /** Lower-cased names this freeze applies to (on-call service, telemetry services, service: tags). */
    services: jsonArr<string>('services'),
    reason: text('reason').notNull().default(''),
    /** policy | manual */
    source: text('source').notNull().default('manual'),
    policyId: text('policy_id'),
    startedAt: ts('started_at').notNull().defaultNow(),
    endsAt: ts('ends_at'),
    endedAt: ts('ended_at'),
    endedBy: text('ended_by'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [index('slo_freezes_active_idx').on(t.endedAt), index('slo_freezes_slo_idx').on(t.sloId)],
);

/** SLO timeline: state changes, policy fires and recoveries, corrections, freezes. */
export const sloEvents = pgTable(
  'slo_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    sloId: uuid('slo_id')
      .notNull()
      .references(() => slos.id, { onDelete: 'cascade' }),
    ts: ts('ts').notNull().defaultNow(),
    /** state | policy_fired | policy_resolved | budget_policy | correction | freeze | definition */
    kind: text('kind').notNull(),
    message: text('message').notNull(),
    meta: jsonObj<Record<string, unknown>>('meta'),
  },
  (t) => [index('slo_events_slo_ts_idx').on(t.sloId, t.ts)],
);

/** Scheduled SLO compliance reports per service, team or tag. */
export const sloReports = pgTable('slo_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** Which SLOs: { serviceId?, team?, tags?, sloIds? } (empty = every SLO). */
  scope: jsonObj<import('../shared/slo').SloReportScope>('scope'),
  /** weekly | monthly */
  schedule: text('schedule').notNull().default('monthly'),
  channelIds: jsonArr<string>('channel_ids'),
  timezone: text('timezone').notNull().default('UTC'),
  enabled: boolean('enabled').notNull().default(true),
  lastRunAt: ts('last_run_at'),
  nextRunAt: ts('next_run_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
});

export const sloReportRuns = pgTable(
  'slo_report_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    reportId: uuid('report_id')
      .notNull()
      .references(() => sloReports.id, { onDelete: 'cascade' }),
    periodFrom: ts('period_from').notNull(),
    periodTo: ts('period_to').notNull(),
    data: jsonObj<import('../shared/slo').SloReportData>('data'),
    createdAt: createdAt(),
  },
  (t) => [index('slo_report_runs_report_idx').on(t.reportId, t.createdAt)],
);


// ---------------------------------------------------------------- fleet
// Fleet automation (src/fleet, docs/fleet.md): everything that sends data to Opsvorn, its remote
// configuration, staged rollouts and fleet alert rules.

type FleetSelectorJson = import('../shared/fleet').FleetSelector;

export const fleetConfigs = pgTable('fleet_configs', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  /** collector | runner | sdk */
  kind: text('kind').notNull(),
  /** Which agents get this configuration when they first appear. */
  selector: jsonObj<FleetSelectorJson>('selector'),
  /** Variables of the current version (each version keeps its own copy). */
  variables: jsonObj<Record<string, string>>('variables'),
  /** When several configurations match a new agent, the highest priority wins. */
  priority: integer('priority').notNull().default(0),
  currentVersion: integer('current_version').notNull().default(1),
  /** The version the last completed rollout shipped; new agents get it automatically. */
  deployedVersion: integer('deployed_version'),
  deployedAt: ts('deployed_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const fleetConfigVersions = pgTable(
  'fleet_config_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    configId: uuid('config_id')
      .notNull()
      .references(() => fleetConfigs.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** The YAML template. */
    body: text('body').notNull(),
    variables: jsonObj<Record<string, string>>('variables'),
    /** sha256 of the template and its variables. */
    hash: text('hash').notNull(),
    message: text('message').notNull().default(''),
    valid: boolean('valid').notNull().default(true),
    issues: jsonArr<import('../shared/fleet').FleetConfigIssue>('issues'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('fleet_config_versions_config_version_idx').on(t.configId, t.version)],
);

export const fleetAgents = pgTable(
  'fleet_agents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** opamp:<uid hex> | runner:<location id> | sdk:<service>|<env> | shipper:<host>|<product> */
    key: text('key').notNull().unique(),
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    instanceUid: text('instance_uid'),
    name: text('name').notNull(),
    version: text('version'),
    host: text('host'),
    os: text('os'),
    arch: text('arch'),
    env: text('env'),
    service: text('service'),
    tags: jsonObj<Record<string, string>>('tags'),
    attributes: jsonObj<Record<string, string>>('attributes'),
    /** OpAMP AgentCapabilities bits. */
    capabilities: bigint('capabilities', { mode: 'number' }).notNull().default(0),
    /** Self-reported health (OpAMP ComponentHealth.healthy); null when not reported. */
    healthy: boolean('healthy'),
    health: jsonObj<import('../shared/fleet').FleetHealthReport>('health'),
    /** The health the last evaluation computed, for change events and alert timing. */
    healthState: text('health_state').notNull().default('unknown'),
    healthChangedAt: ts('health_changed_at'),
    effectiveConfig: text('effective_config'),
    effectiveConfigHash: text('effective_config_hash'),
    /** The effective config hash right after Opsvorn's config was applied (drift baseline). */
    baselineEffectiveHash: text('baseline_effective_hash'),
    desiredVersionId: uuid('desired_version_id').references(() => fleetConfigVersions.id, { onDelete: 'set null' }),
    /** Hash of the configuration rendered for this agent. */
    desiredHash: text('desired_hash'),
    desiredAt: ts('desired_at'),
    offeredHash: text('offered_hash'),
    offeredAt: ts('offered_at'),
    /** unset | applying | applied | failed, as the agent reported it. */
    remoteStatus: text('remote_status'),
    remoteHash: text('remote_hash'),
    remoteError: text('remote_error'),
    packages: jsonObj<Record<string, import('../shared/fleet').FleetPackageStatus>>('packages'),
    signals: jsonObj<import('../shared/fleet').FleetSignals>('signals'),
    lastDataAt: ts('last_data_at'),
    sequenceNum: bigint('sequence_num', { mode: 'number' }).notNull().default(0),
    /** A command waiting for the next OpAMP poll (restart). */
    pendingCommand: text('pending_command'),
    ingestKeyId: uuid('ingest_key_id').references(() => ingestKeys.id, { onDelete: 'set null' }),
    connected: boolean('connected').notNull().default(false),
    disconnectedAt: ts('disconnected_at'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('fleet_agents_kind_idx').on(t.kind),
    index('fleet_agents_last_seen_idx').on(t.lastSeenAt),
    index('fleet_agents_instance_uid_idx').on(t.instanceUid),
  ],
);

export const fleetRollouts = pgTable(
  'fleet_rollouts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    configId: uuid('config_id')
      .notNull()
      .references(() => fleetConfigs.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    fromVersion: integer('from_version'),
    selector: jsonObj<FleetSelectorJson>('selector'),
    strategy: jsonObj<import('../shared/fleet').FleetRolloutStrategy>('strategy'),
    /** running | paused | completed | rolled_back */
    status: text('status').notNull().default('running'),
    currentBatch: integer('current_batch').notNull().default(0),
    batchCount: integer('batch_count').notNull().default(0),
    batchStartedAt: ts('batch_started_at'),
    pausedReason: text('paused_reason'),
    /** Failures already accepted by resuming a paused rollout. */
    acceptedFailures: integer('accepted_failures').notNull().default(0),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    finishedAt: ts('finished_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('fleet_rollouts_status_idx').on(t.status), index('fleet_rollouts_config_idx').on(t.configId)],
);

export const fleetRolloutTargets = pgTable(
  'fleet_rollout_targets',
  {
    rolloutId: uuid('rollout_id')
      .notNull()
      .references(() => fleetRollouts.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => fleetAgents.id, { onDelete: 'cascade' }),
    batch: integer('batch').notNull(),
    /** pending | applying | verifying | succeeded | failed | rolled_back | skipped */
    status: text('status').notNull().default('pending'),
    hash: text('hash'),
    /** What the agent ran before, for rollback. */
    previousVersionId: uuid('previous_version_id'),
    previousHash: text('previous_hash'),
    /** The agent was sending data when its batch started. */
    hadData: boolean('had_data').notNull().default(false),
    /** Its health when its batch started (a degraded agent is not failed for staying degraded). */
    healthAtStart: text('health_at_start'),
    error: text('error'),
    startedAt: ts('started_at'),
    appliedAt: ts('applied_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [primaryKey({ columns: [t.rolloutId, t.agentId] }), index('fleet_rollout_targets_agent_idx').on(t.agentId)],
);

export const fleetEvents = pgTable(
  'fleet_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: ts('at').notNull().defaultNow(),
    agentId: uuid('agent_id').references(() => fleetAgents.id, { onDelete: 'cascade' }),
    rolloutId: uuid('rollout_id').references(() => fleetRollouts.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    message: text('message').notNull(),
    actor: text('actor'),
    meta: jsonObj<Record<string, unknown>>('meta'),
  },
  (t) => [
    index('fleet_events_at_idx').on(t.at),
    index('fleet_events_agent_idx').on(t.agentId, t.at),
    index('fleet_events_rollout_idx').on(t.rolloutId, t.at),
  ],
);

/** Upgrade targets: the version each kind (or SDK language / shipper product) should run. */
export const fleetTargets = pgTable('fleet_targets', {
  key: text('key').primaryKey(),
  version: text('version').notNull(),
  notes: text('notes').notNull().default(''),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const fleetAlertRules = pgTable('fleet_alert_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** unhealthy | silent | version_drift | config_drift | config_failed */
  type: text('type').notNull(),
  selector: jsonObj<FleetSelectorJson>('selector'),
  threshold: integer('threshold').notNull().default(0),
  /** page | notify */
  action: text('action').notNull().default('notify'),
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  channelIds: jsonArr<string>('channel_ids'),
  severity: text('severity').notNull().default('warning'),
  enabled: boolean('enabled').notNull().default(true),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const fleetAlertStates = pgTable(
  'fleet_alert_states',
  {
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => fleetAlertRules.id, { onDelete: 'cascade' }),
    agentId: uuid('agent_id')
      .notNull()
      .references(() => fleetAgents.id, { onDelete: 'cascade' }),
    since: ts('since').notNull().defaultNow(),
    firedAt: ts('fired_at'),
    alertId: integer('alert_id'),
    message: text('message').notNull().default(''),
  },
  (t) => [primaryKey({ columns: [t.ruleId, t.agentId] })],
);

/** Telemetry counted by the ingest tap, per sender and 5-minute bucket (kept for two hours). */
export const fleetSignalBuckets = pgTable(
  'fleet_signal_buckets',
  {
    /** The fleet agent key the data is attributed to (sdk:<service>|<env>). */
    key: text('key').notNull(),
    bucket: ts('bucket').notNull(),
    spans: bigint('spans', { mode: 'number' }).notNull().default(0),
    logs: bigint('logs', { mode: 'number' }).notNull().default(0),
    metrics: bigint('metrics', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.key, t.bucket] })],
);


// ---------------------------------------------------------------- metering

/**
 * Opsvorn's own usage per billable product and hour, attributed to the ingest key, service, env,
 * team and the configured attribution tags. Empty strings stand for "unattributed".
 */
export const usageHourly = pgTable(
  'usage_hourly',
  {
    hour: ts('hour').notNull(),
    /** Product id from the metering catalog (`shared/metering.ts`) or a registered usage source. */
    product: text('product').notNull(),
    /** Ingest key id. */
    ingestKey: text('ingest_key').notNull().default(''),
    service: text('service').notNull().default(''),
    env: text('env').notNull().default(''),
    team: text('team').notNull().default(''),
    /** Values of the configured attribution tags (for example `cost-center`). */
    tags: jsonObj<Record<string, string>>('tags'),
    /** Canonical form of `tags`, part of the key. */
    tagsKey: text('tags_key').notNull().default(''),
    /** In the product's raw unit (hosts, series, bytes, events, sessions, runs). */
    quantity: doublePrecision('quantity').notNull().default(0),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.hour, t.product, t.ingestKey, t.service, t.env, t.team, t.tagsKey] }),
    index('usage_hourly_product_hour_idx').on(t.product, t.hour),
    index('usage_hourly_hour_idx').on(t.hour),
  ],
);

/** Monthly rollup of `usage_hourly`, kept after the hourly rows expire. */
export const usageMonthly = pgTable(
  'usage_monthly',
  {
    /** YYYY-MM (UTC). */
    month: text('month').notNull(),
    product: text('product').notNull(),
    ingestKey: text('ingest_key').notNull().default(''),
    service: text('service').notNull().default(''),
    env: text('env').notNull().default(''),
    team: text('team').notNull().default(''),
    tags: jsonObj<Record<string, string>>('tags'),
    tagsKey: text('tags_key').notNull().default(''),
    /** Sum of the hourly quantities (host-hours and series-hours for gauge-like products). */
    total: doublePrecision('total').notNull().default(0),
    /** Highest hourly quantity. */
    peak: doublePrecision('peak').notNull().default(0),
    /** Hours with usage. */
    hours: integer('hours').notNull().default(0),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.month, t.product, t.ingestKey, t.service, t.env, t.team, t.tagsKey] }),
    index('usage_monthly_product_idx').on(t.product, t.month),
  ],
);

/** Editable price list: price per billing block, monthly commitment and on-demand rate. */
export const usagePrices = pgTable('usage_prices', {
  product: text('product').primaryKey(),
  /** Price per block (for example per 100 custom metrics) under the commitment. */
  unitPrice: doublePrecision('unit_price').notNull(),
  /** Price per block above the commitment; null uses `unit_price`. */
  onDemandPrice: doublePrecision('on_demand_price'),
  /** Committed blocks per month, billed even when unused. */
  committed: doublePrecision('committed').notNull().default(0),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Monthly usage or cost budgets with soft (notify) and hard (page) limits. */
export const usageBudgets = pgTable('usage_budgets', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** Product id, or `*` for every product (cost budgets only). */
  product: text('product').notNull().default('*'),
  /** cost | quantity (quantity is in the product's billing blocks, as priced). */
  measure: text('measure').notNull().default('cost'),
  /** '' (everything) | team | service | env | ingest_key | tag:<key> */
  dimension: text('dimension').notNull().default(''),
  dimensionValue: text('dimension_value').notNull().default(''),
  softLimit: doublePrecision('soft_limit'),
  hardLimit: doublePrecision('hard_limit'),
  /** Warn when the month-end forecast crosses a limit. */
  forecastWarning: boolean('forecast_warning').notNull().default(true),
  /** Alert on sudden hourly spikes (`anomaly_factor` times the usual hour). */
  anomalyDetection: boolean('anomaly_detection').notNull().default(true),
  anomalyFactor: doublePrecision('anomaly_factor').notNull().default(3),
  channelIds: jsonArr<string>('channel_ids'),
  /** Service paged (through an alert) on hard-limit breaches and anomalies. */
  pageServiceId: uuid('page_service_id').references(() => services.id, { onDelete: 'set null' }),
  enabled: boolean('enabled').notNull().default(true),
  /** ok | forecast | soft | hard */
  status: text('status').notNull().default('ok'),
  lastValue: doublePrecision('last_value'),
  lastForecast: doublePrecision('last_forecast'),
  /** Day of the month the forecast crosses the lowest limit. */
  projectedDay: integer('projected_day'),
  lastEvaluatedAt: ts('last_evaluated_at'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Budget breaches, usage anomalies, cardinality spikes and series cap hits. */
export const usageEvents = pgTable(
  'usage_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** budget_soft | budget_hard | budget_forecast | usage_anomaly | cardinality_spike | cap_hit */
    kind: text('kind').notNull(),
    /** info | warning | critical */
    severity: text('severity').notNull().default('warning'),
    title: text('title').notNull(),
    product: text('product'),
    metric: text('metric'),
    budgetId: uuid('budget_id').references(() => usageBudgets.id, { onDelete: 'set null' }),
    capId: uuid('cap_id'),
    details: jsonObj<Record<string, unknown>>('details'),
    /** One event per breach and period. */
    dedupKey: text('dedup_key').notNull().unique(),
    alertId: integer('alert_id'),
    createdAt: createdAt(),
  },
  (t) => [index('usage_events_created_idx').on(t.createdAt)],
);

/** Collector progress (row ids and timestamps already counted). */
export const usageCursors = pgTable('usage_cursors', {
  name: text('name').primaryKey(),
  value: text('value').notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Metering settings (attribution tags, cardinality alerting). */
export const usageSettings = pgTable('usage_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').$type<unknown>().notNull(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Metrics without Limits: which tags of a metric are indexed, and which aggregations are kept. */
export const metricTagConfigs = pgTable('metric_tag_configs', {
  metric: text('metric').primaryKey(),
  /** allow (index only `tags`) | block (index everything except `tags`) */
  mode: text('mode').notNull().default('allow'),
  tags: jsonArr<string>('tags'),
  /** Distributions: keep percentile sketches (false stores count, sum, min and max only). */
  percentiles: boolean('percentiles').notNull().default(true),
  enabled: boolean('enabled').notNull().default(true),
  /** Active series when the configuration was applied, and the estimate after it. */
  seriesBefore: integer('series_before'),
  seriesAfter: integer('series_after'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Active-series limits per metric or per ingest key (`*` is the default for every key). */
export const metricSeriesCaps = pgTable(
  'metric_series_caps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** metric | key */
    scope: text('scope').notNull(),
    target: text('target').notNull(),
    maxSeries: integer('max_series').notNull(),
    /** drop (refuse new series) | aggregate (fold them into one overflow series) */
    policy: text('policy').notNull().default('drop'),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('metric_series_caps_target_idx').on(t.scope, t.target)],
);

/** Samples refused or folded by a series cap, per hour. */
export const metricCapHits = pgTable(
  'metric_cap_hits',
  {
    capId: uuid('cap_id')
      .notNull()
      .references(() => metricSeriesCaps.id, { onDelete: 'cascade' }),
    hour: ts('hour').notNull(),
    dropped: bigint('dropped', { mode: 'number' }).notNull().default(0),
    aggregated: bigint('aggregated', { mode: 'number' }).notNull().default(0),
    /** New series refused (approximate distinct count). */
    blockedSeries: integer('blocked_series').notNull().default(0),
    /** Samples per metric name (top names only). */
    metrics: jsonObj<Record<string, number>>('metrics'),
    /** A few refused tag sets. */
    examples: jsonArr<Record<string, string>>('examples'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.capId, t.hour] })],
);

/** Which metrics, tags and aggregations queries used, per day (from the query path hook). */
export const metricQueryUsage = pgTable(
  'metric_query_usage',
  {
    day: date('day', { mode: 'string' }).notNull(),
    metric: text('metric').notNull(),
    queries: bigint('queries', { mode: 'number' }).notNull().default(0),
    /** Tag key -> queries that filtered or grouped by it. */
    tags: jsonObj<Record<string, number>>('tags'),
    /** Space aggregator -> queries. */
    aggregations: jsonObj<Record<string, number>>('aggregations'),
    lastQueriedAt: ts('last_queried_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.day, t.metric] }), index('metric_query_usage_metric_idx').on(t.metric)],
);

/** Sampled metric points per ingest key and day (which key a metric comes from). */
export const metricKeyUsage = pgTable(
  'metric_key_usage',
  {
    day: date('day', { mode: 'string' }).notNull(),
    metric: text('metric').notNull(),
    ingestKey: text('ingest_key').notNull(),
    /** Estimated points (sampled count times the sampling stride). */
    points: bigint('points', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.metric, t.ingestKey] })],
);

/** Daily cardinality snapshot per metric, for growth charts and spike detection. */
export const metricCardinalityDaily = pgTable(
  'metric_cardinality_daily',
  {
    day: date('day', { mode: 'string' }).notNull(),
    metric: text('metric').notNull(),
    /** Series active that day. */
    series: integer('series').notNull().default(0),
    /** Series first seen that day. */
    newSeries: integer('new_series').notNull().default(0),
    /** Distinct values per tag key (largest metrics only). */
    tagValues: jsonObj<Record<string, number>>('tag_values'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.day, t.metric] }), index('metric_cardinality_daily_metric_idx').on(t.metric, t.day)],
);


// ---------------------------------------------------------------- workload


// ---------------------------------------------------------------- quality


// ---------------------------------------------------------------- codesec
// Code security (security/code): repositories, scans, findings with their lifecycle, rule settings.
// Uploaded source is never stored; secrets are kept as a masked preview and a keyed hash only.

export const codesecRepos = pgTable(
  'codesec_repos',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** owner/name */
    name: text('name').notNull(),
    url: text('url'),
    defaultBranch: text('default_branch').notNull().default('main'),
    /** Telemetry services mapped by hand. */
    services: jsonArr<string>('services'),
    /** Services found through service definitions (repo_url) and span git.repository_url tags. */
    autoServices: jsonArr<string>('auto_services'),
    team: text('team'),
    contextAt: ts('context_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('codesec_repos_name_idx').on(t.name)],
);

export const codesecScans = pgTable(
  'codesec_scans',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => codesecRepos.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    commit: text('commit'),
    baseBranch: text('base_branch'),
    baseCommit: text('base_commit'),
    pr: integer('pr'),
    prTitle: text('pr_title'),
    /** sast | sarif */
    kind: text('kind').notNull().default('sast'),
    /** opsvorn, or the imported tool (semgrep, codeql, gitleaks…). */
    tool: text('tool').notNull().default('opsvorn'),
    /** queued | running | completed | failed */
    status: text('status').notNull().default('queued'),
    error: text('error'),
    /** api | cli | ci | upload | demo | local */
    source: text('source').notNull().default('api'),
    /** CodeScanStats */
    stats: jsonObj<Record<string, unknown>>('stats'),
    /** CodeScanCounts */
    counts: jsonObj<Record<string, unknown>>('counts'),
    /** GateResult of the scan (null until evaluated). */
    gate: jsonb('gate').$type<Record<string, unknown> | null>(),
    /** Routes found in the scanned tree (RouteDef), matched against APM resources. */
    routes: jsonArr<Record<string, unknown>>('routes'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('codesec_scans_repo_idx').on(t.repoId, t.createdAt),
    index('codesec_scans_commit_idx').on(t.repoId, t.commit),
    index('codesec_scans_branch_idx').on(t.repoId, t.branch, t.tool, t.createdAt),
  ],
);

export const codesecFindings = pgTable(
  'codesec_findings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repoId: uuid('repo_id')
      .notNull()
      .references(() => codesecRepos.id, { onDelete: 'cascade' }),
    branch: text('branch').notNull(),
    fingerprint: text('fingerprint').notNull(),
    /** sast | secret */
    kind: text('kind').notNull().default('sast'),
    tool: text('tool').notNull().default('opsvorn'),
    ruleId: text('rule_id').notNull(),
    ruleName: text('rule_name').notNull(),
    title: text('title').notNull(),
    message: text('message').notNull().default(''),
    /** Effective severity (rule overrides applied). */
    severity: text('severity').notNull(),
    /** Severity reported by the rule or tool. */
    baseSeverity: text('base_severity').notNull(),
    cwe: jsonArr<string>('cwe'),
    owasp: text('owasp'),
    language: text('language').notNull().default('other'),
    path: text('path').notNull(),
    line: integer('line').notNull(),
    endLine: integer('end_line').notNull(),
    col: integer('col').notNull().default(1),
    endCol: integer('end_col').notNull().default(1),
    /** Redacted source line. */
    snippet: text('snippet').notNull().default(''),
    /** CodeExcerpt (redacted). */
    excerpt: jsonb('excerpt').$type<{ startLine: number; lines: string[] } | null>(),
    /** FlowStep[] */
    flow: jsonArr<Record<string, unknown>>('flow'),
    fix: text('fix'),
    autofix: text('autofix'),
    help: text('help').notNull().default(''),
    helpUri: text('help_uri'),
    reducedFidelity: boolean('reduced_fidelity').notNull().default(false),
    /** SecretInfo: masked preview, length and keyed hash; never the value. */
    secret: jsonb('secret').$type<Record<string, unknown> | null>(),
    secretHash: text('secret_hash'),
    /** new | open | fixed | reopened | ignored */
    state: text('state').notNull().default('new'),
    /** Reported by the latest scan of its branch and tool. */
    present: boolean('present').notNull().default(true),
    /** false_positive | accepted_risk | used_in_tests | revoked | inline */
    ignoreReason: text('ignore_reason'),
    ignoreComment: text('ignore_comment'),
    ignoredUntil: ts('ignored_until'),
    ignoredBy: uuid('ignored_by').references(() => users.id, { onDelete: 'set null' }),
    assigneeId: uuid('assignee_id').references(() => users.id, { onDelete: 'set null' }),
    /** ProductionContext */
    production: jsonb('production').$type<Record<string, unknown> | null>(),
    reachable: boolean('reachable').notNull().default(false),
    priority: integer('priority').notNull().default(0),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    fixedAt: ts('fixed_at'),
    slaDueAt: ts('sla_due_at'),
    firstScanId: uuid('first_scan_id').references(() => codesecScans.id, { onDelete: 'set null' }),
    lastScanId: uuid('last_scan_id').references(() => codesecScans.id, { onDelete: 'set null' }),
    lastCommit: text('last_commit'),
    introducedPr: integer('introduced_pr'),
    introducedCommit: text('introduced_commit'),
    introducedBranch: text('introduced_branch'),
    /** On-call service paged for the finding (null when notified), alert dedup key codesec:<repoId>:<fingerprint>. */
    alertServiceId: uuid('alert_service_id'),
    alertedAt: ts('alerted_at'),
    meta: jsonObj<Record<string, unknown>>('meta'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('codesec_findings_fp_idx').on(t.repoId, t.branch, t.fingerprint),
    index('codesec_findings_state_idx').on(t.state, t.severity),
    index('codesec_findings_repo_idx').on(t.repoId, t.branch, t.tool, t.present),
    index('codesec_findings_rule_idx').on(t.ruleId),
    index('codesec_findings_secret_idx').on(t.secretHash),
  ],
);

/** Findings reported by each scan; `isNew` marks findings absent from the scan's baseline. */
export const codesecScanFindings = pgTable(
  'codesec_scan_findings',
  {
    scanId: uuid('scan_id')
      .notNull()
      .references(() => codesecScans.id, { onDelete: 'cascade' }),
    findingId: uuid('finding_id')
      .notNull()
      .references(() => codesecFindings.id, { onDelete: 'cascade' }),
    fingerprint: text('fingerprint').notNull(),
    severity: text('severity').notNull(),
    isNew: boolean('is_new').notNull().default(false),
    suppressed: boolean('suppressed').notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.scanId, t.findingId] }), index('codesec_scan_findings_finding_idx').on(t.findingId)],
);

export const codesecFindingEvents = pgTable(
  'codesec_finding_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    findingId: uuid('finding_id')
      .notNull()
      .references(() => codesecFindings.id, { onDelete: 'cascade' }),
    /** created | seen | fixed | reopened | ignored | unignored | assigned | comment | severity | alerted | expired */
    kind: text('kind').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    actor: text('actor').notNull().default('Opsvorn'),
    note: text('note'),
    scanId: uuid('scan_id').references(() => codesecScans.id, { onDelete: 'set null' }),
    commit: text('commit'),
    createdAt: createdAt(),
  },
  (t) => [index('codesec_finding_events_finding_idx').on(t.findingId, t.createdAt)],
);

/** Per-deployment rule configuration (built-in and custom rules). */
export const codesecRuleSettings = pgTable('codesec_rule_settings', {
  ruleId: text('rule_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(true),
  severityOverride: text('severity_override'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Custom rules written in YAML (one row per rule, id "custom.<id>"). */
export const codesecCustomRules = pgTable('codesec_custom_rules', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  source: text('source').notNull(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- sql

/** Saved Data explorer queries (private to the owner, or shared with everyone). */
export const explorerQueries = pgTable(
  'explorer_queries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    sql: text('sql').notNull(),
    /** Default {{param}} values. */
    params: jsonObj<Record<string, string>>('params'),
    /** Chart and view settings of the editor (chart type, axes, pivot). */
    view: jsonObj<Record<string, unknown>>('view'),
    shared: boolean('shared').notNull().default(false),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('explorer_queries_owner_idx').on(t.ownerId)],
);

/** Queries a user ran from the editor (the last 200 per user are kept). */
export const explorerHistory = pgTable(
  'explorer_history',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sql: text('sql').notNull(),
    params: jsonObj<Record<string, string>>('params'),
    status: text('status').notNull(),
    rowCount: integer('row_count').notNull().default(0),
    elapsedMs: integer('elapsed_ms').notNull().default(0),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [index('explorer_history_user_idx').on(t.userId, t.createdAt)],
);

/** User tables: uploaded CSVs (`reference.<name>`) and materialized query results (`views.<name>`). */
export const explorerReferenceTables = pgTable(
  'explorer_reference_tables',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    schema: text('schema').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    columns: jsonArr<{ name: string; type: 'number' | 'text' | 'bool' | 'timestamp' | 'json' }>('columns'),
    rowCount: integer('row_count').notNull().default(0),
    /** Views: the query, its {{param}} values and refresh interval. */
    sql: text('sql'),
    params: jsonObj<Record<string, string>>('params'),
    rangeMinutes: integer('range_minutes'),
    refreshMinutes: integer('refresh_minutes'),
    refreshedAt: ts('refreshed_at'),
    nextRefreshAt: ts('next_refresh_at'),
    lastError: text('last_error'),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('explorer_reference_tables_name_idx').on(t.schema, t.name)],
);

/** Rows of user tables: a JSON array of normalized values per row, in column order. */
export const explorerReferenceRows = pgTable(
  'explorer_reference_rows',
  {
    tableId: uuid('table_id')
      .notNull()
      .references(() => explorerReferenceTables.id, { onDelete: 'cascade' }),
    rowNum: integer('row_num').notNull(),
    data: jsonb('data').$type<unknown[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tableId, t.rowNum] })],
);

/** A saved query delivered on a cron to notification channels. */
export const explorerReports = pgTable('explorer_reports', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  queryId: uuid('query_id')
    .notNull()
    .references(() => explorerQueries.id, { onDelete: 'cascade' }),
  cron: text('cron').notNull(),
  timezone: text('timezone').notNull().default('UTC'),
  /** Time range of each run, ending at the run time. */
  rangeMinutes: integer('range_minutes').notNull().default(10_080),
  format: text('format').notNull().default('table'),
  maxRows: integer('max_rows').notNull().default(50),
  channelIds: jsonArr<string>('channel_ids'),
  params: jsonObj<Record<string, string>>('params'),
  enabled: boolean('enabled').notNull().default(true),
  ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
  nextRunAt: ts('next_run_at'),
  lastRunAt: ts('last_run_at'),
  lastStatus: text('last_status'),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const explorerReportRuns = pgTable(
  'explorer_report_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    reportId: uuid('report_id')
      .notNull()
      .references(() => explorerReports.id, { onDelete: 'cascade' }),
    status: text('status').notNull(),
    trigger: text('trigger').notNull().default('schedule'),
    rowCount: integer('row_count').notNull().default(0),
    elapsedMs: integer('elapsed_ms').notNull().default(0),
    deliveries: jsonArr<{ channelId: string; name: string; ok: boolean; skipped?: boolean; error?: string }>('deliveries'),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [index('explorer_report_runs_report_idx').on(t.reportId, t.createdAt)],
);

/** A query evaluated on an interval; a threshold on a numeric column per group pages a service. */
export const explorerMonitors = pgTable('explorer_monitors', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  sql: text('sql').notNull(),
  params: jsonObj<Record<string, string>>('params'),
  queryId: uuid('query_id').references(() => explorerQueries.id, { onDelete: 'set null' }),
  valueColumn: text('value_column').notNull(),
  groupColumns: jsonArr<string>('group_columns'),
  op: text('op').notNull().default('>'),
  threshold: doublePrecision('threshold').notNull(),
  rangeMinutes: integer('range_minutes').notNull().default(15),
  intervalSeconds: integer('interval_seconds').notNull().default(60),
  serviceId: uuid('service_id')
    .notNull()
    .references(() => services.id, { onDelete: 'cascade' }),
  severity: text('severity').notNull().default('critical'),
  enabled: boolean('enabled').notNull().default(true),
  ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
  status: text('status').notNull().default('pending'),
  /** Last evaluation: value and state per group. */
  state: jsonObj<Record<string, unknown>>('state'),
  lastRunAt: ts('last_run_at'),
  nextRunAt: ts('next_run_at'),
  lastError: text('last_error'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- rightsizing

/** One recommendation run over every cluster's workloads and nodes (telemetry/optimization/engine.ts). */
export const rightsizingRuns = pgTable(
  'rightsizing_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** schedule | manual | demo */
    trigger: text('trigger').notNull(),
    /** running | ok | failed */
    status: text('status').notNull().default('running'),
    windowDays: integer('window_days').notNull(),
    workloads: integer('workloads').notNull().default(0),
    recommendations: integer('recommendations').notNull().default(0),
    nodes: integer('nodes').notNull().default(0),
    savings: doublePrecision('savings').notNull().default(0),
    currency: text('currency').notNull().default('USD'),
    sources: jsonArr<string>('sources'),
    warnings: jsonArr<string>('warnings'),
    /** Node pool bin-packing at the time of the run. */
    pools: jsonArr<import('../shared/optimization').NodePool>('pools'),
    error: text('error'),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
  },
  (t) => [index('rightsizing_runs_started_idx').on(t.startedAt)],
);

/** Per-namespace or per-label overrides of the recommendation settings, first match by priority wins. */
export const rightsizingPolicies = pgTable('rightsizing_policies', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  priority: integer('priority').notNull().default(100),
  match: jsonObj<import('../shared/optimization').PolicyMatch>('match'),
  exclude: boolean('exclude').notNull().default(false),
  /** Mode, percentiles, headroom, minimums and CPU limit policy; null fields inherit the settings. */
  overrides: jsonObj<Record<string, unknown>>('overrides'),
  /** off | dry_run */
  autoApply: text('auto_apply').notNull().default('off'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Latest recommendation per workload; `key` is cluster/namespace/kind/name. */
export const rightsizingRecommendations = pgTable(
  'rightsizing_recommendations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: text('key').notNull(),
    runId: uuid('run_id').references(() => rightsizingRuns.id, { onDelete: 'set null' }),
    cluster: text('cluster').notNull(),
    namespace: text('namespace').notNull(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    labels: jsonObj<Record<string, string>>('labels'),
    service: text('service'),
    pool: text('pool'),
    /** downsize | upsize | resize | idle | none | insufficient_data | excluded */
    action: text('action').notNull(),
    /** open | applied | dismissed */
    status: text('status').notNull().default('open'),
    mode: text('mode').notNull(),
    policyId: uuid('policy_id').references(() => rightsizingPolicies.id, { onDelete: 'set null' }),
    policyName: text('policy_name'),
    risk: text('risk').notNull().default('low'),
    confidence: doublePrecision('confidence').notNull().default(0),
    /** Monthly saving (negative: added cost). */
    savings: doublePrecision('savings').notNull().default(0),
    efficiency: doublePrecision('efficiency'),
    dataDays: doublePrecision('data_days').notNull().default(0),
    windowDays: integer('window_days').notNull(),
    summary: text('summary').notNull().default(''),
    /** containers, scaling, idle, cost, riskReasons, sparkline (WorkloadRecommendation). */
    body: jsonObj<Record<string, unknown>>('body'),
    /** Hourly usage profile and markers for the detail chart. */
    profile: jsonb('profile').$type<Record<string, unknown>>(),
    /** Earlier runs' savings and action, newest last (trimmed). */
    history: jsonArr<{ computedAt: string; savings: number; action: string; runId: string | null }>('history'),
    computedAt: ts('computed_at').notNull().defaultNow(),
    appliedAt: ts('applied_at'),
    dismissedAt: ts('dismissed_at'),
    dismissedBy: uuid('dismissed_by').references(() => users.id, { onDelete: 'set null' }),
    dismissReason: text('dismiss_reason'),
  },
  (t) => [
    uniqueIndex('rightsizing_recommendations_key_idx').on(t.key),
    index('rightsizing_recommendations_savings_idx').on(t.savings),
  ],
);

/** Latest analysis per node (idle, underutilised, instance suggestions). */
export const rightsizingNodes = pgTable(
  'rightsizing_nodes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    runId: uuid('run_id').references(() => rightsizingRuns.id, { onDelete: 'set null' }),
    cluster: text('cluster').notNull(),
    pool: text('pool').notNull(),
    name: text('name').notNull(),
    /** idle | underutilized | ok | unknown */
    state: text('state').notNull(),
    savings: doublePrecision('savings').notNull().default(0),
    body: jsonObj<Record<string, unknown>>('body'),
    computedAt: ts('computed_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('rightsizing_nodes_key_idx').on(t.cluster, t.name)],
);

/** Applied (or proposed) resource changes and their post-apply verification. */
export const rightsizingChanges = pgTable(
  'rightsizing_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    key: text('key').notNull(),
    recommendationId: uuid('recommendation_id').references(() => rightsizingRecommendations.id, { onDelete: 'set null' }),
    cluster: text('cluster').notNull(),
    namespace: text('namespace').notNull(),
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    service: text('service'),
    /** patch | kubectl | helm | pull_request | manual | auto */
    method: text('method').notNull(),
    /** applied | proposed | reverted */
    status: text('status').notNull().default('applied'),
    containers: jsonArr<import('../shared/optimization').ContainerSpecChange>('containers'),
    replicas: jsonb('replicas').$type<{ before: number | null; after: number | null }>(),
    monthlySavings: doublePrecision('monthly_savings').notNull().default(0),
    note: text('note'),
    /** watching | ok | regressed | insufficient_data | skipped */
    verifyStatus: text('verify_status').notNull().default('watching'),
    verifyUntil: ts('verify_until'),
    verification: jsonObj<Record<string, unknown>>('verification'),
    alertId: integer('alert_id'),
    revertOf: uuid('revert_of'),
    revertedBy: uuid('reverted_by'),
    pullRequest: jsonb('pull_request').$type<import('../shared/optimization').PullRequestInfo>(),
    artifact: text('artifact'),
    appliedBy: uuid('applied_by').references(() => users.id, { onDelete: 'set null' }),
    appliedAt: ts('applied_at').notNull().defaultNow(),
  },
  (t) => [
    index('rightsizing_changes_key_idx').on(t.key, t.appliedAt),
    index('rightsizing_changes_verify_idx').on(t.verifyStatus, t.verifyUntil),
  ],
);

/** Uploaded `kubectl get -o json` inventories and repository snapshots (for pull requests). */
export const rightsizingSnapshots = pgTable(
  'rightsizing_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** manifests | repo */
    kind: text('kind').notNull(),
    name: text('name').notNull(),
    cluster: text('cluster'),
    objects: integer('objects').notNull().default(0),
    files: integer('files').notNull().default(0),
    /** manifests: { items: [...] }; repo: { files: [{ path, content }] } */
    content: jsonObj<Record<string, unknown>>('content'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [index('rightsizing_snapshots_kind_idx').on(t.kind, t.createdAt)],
);

/** Single row (id 'default'): OptSettings overrides and the sealed GitHub token. */
export const rightsizingSettings = pgTable('rightsizing_settings', {
  id: text('id').primaryKey(),
  settings: jsonObj<Record<string, unknown>>('settings'),
  /** sealValue(ctx.secret, token); never returned by the API. */
  githubToken: text('github_token'),
  updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- cloudmap

/**
 * The live infrastructure catalog (/cloud-map): one row per resource reported by the resource
 * sources (hosts, APM, cloud inventories, fixtures…) with its latest state. Deleted resources keep
 * a tombstone (`deleted_at`) until they are pruned.
 */
export const cloudResources = pgTable(
  'cloud_resources',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    type: text('type').notNull(),
    name: text('name').notNull(),
    account: text('account'),
    region: text('region'),
    zone: text('zone'),
    vpc: text('vpc'),
    subnet: text('subnet'),
    cluster: text('cluster'),
    namespace: text('namespace'),
    parentId: text('parent_id'),
    service: text('service'),
    owner: text('owner'),
    tags: jsonObj<Record<string, string>>('tags'),
    attrs: jsonObj<Record<string, unknown>>('attrs'),
    aliases: jsonArr<string>('aliases'),
    /** Sources that reported it this time (the first has priority). */
    sources: jsonArr<string>('sources'),
    /** Hash of the tracked state: a different hash is a change. */
    hash: text('hash').notNull(),
    firstSeenAt: ts('first_seen_at').notNull(),
    lastSeenAt: ts('last_seen_at').notNull(),
    changedAt: ts('changed_at').notNull(),
    deletedAt: ts('deleted_at'),
  },
  (t) => [index('cloud_resources_type_idx').on(t.type), index('cloud_resources_deleted_idx').on(t.deletedAt)],
);

/** Every state a resource had (valid_from ≤ T < valid_to): the time slider rebuilds a past snapshot. */
export const cloudResourceVersions = pgTable(
  'cloud_resource_versions',
  {
    resourceId: text('resource_id').notNull(),
    validFrom: ts('valid_from').notNull(),
    /** Null while current. */
    validTo: ts('valid_to'),
    /** The resource as stored in cloud_resources (without the seen times). */
    data: jsonObj<Record<string, unknown>>('data'),
  },
  (t) => [primaryKey({ columns: [t.resourceId, t.validFrom] }), index('cloud_resource_versions_valid_idx').on(t.validFrom, t.validTo)],
);

/** Relations between resources, each with the interval it existed in (valid_to null = current). */
export const cloudResourceEdges = pgTable(
  'cloud_resource_edges',
  {
    fromId: text('from_id').notNull(),
    toId: text('to_id').notNull(),
    /** contains | runs_on | calls | routes | uses | attached | replicates */
    kind: text('kind').notNull(),
    source: text('source').notNull(),
    attrs: jsonObj<Record<string, unknown>>('attrs'),
    validFrom: ts('valid_from').notNull(),
    validTo: ts('valid_to'),
  },
  (t) => [
    primaryKey({ columns: [t.fromId, t.toId, t.kind, t.validFrom] }),
    index('cloud_resource_edges_current_idx').on(t.validTo),
    index('cloud_resource_edges_to_idx').on(t.toId),
  ],
);

/** The diff of every created, deleted or changed resource (also sent as change events). */
export const cloudResourceChanges = pgTable(
  'cloud_resource_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    resourceId: text('resource_id').notNull(),
    at: ts('at').notNull(),
    /** created | deleted | changed */
    action: text('action').notNull(),
    type: text('type').notNull(),
    name: text('name').notNull(),
    provider: text('provider').notNull(),
    account: text('account'),
    region: text('region'),
    service: text('service'),
    source: text('source').notNull(),
    diff: jsonArr<{ path: string; before: unknown; after: unknown }>('diff'),
  },
  (t) => [index('cloud_resource_changes_at_idx').on(t.at), index('cloud_resource_changes_resource_idx').on(t.resourceId, t.at)],
);

/** Last collection of each resource source (its first non-empty collection is a silent baseline). */
export const cloudmapSources = pgTable('cloudmap_sources', {
  id: text('id').primaryKey(),
  lastRunAt: ts('last_run_at'),
  lastOkAt: ts('last_ok_at'),
  /** First successful collection that returned resources: changes before it are not reported. */
  baselineAt: ts('baseline_at'),
  error: text('error'),
  resources: integer('resources').notNull().default(0),
  edges: integer('edges').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
});

/** Uploaded inventories (ResourceGraph JSON) reported by the fixture source. */
export const cloudmapFixtures = pgTable('cloudmap_fixtures', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  data: jsonObj<{ resources: unknown[]; edges?: unknown[] }>('data'),
  resources: integer('resources').notNull().default(0),
  enabled: boolean('enabled').notNull().default(true),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Infrastructure alert rules: unmanaged changes, untagged resources, public exposure. */
export const cloudmapRules = pgTable('cloudmap_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  /** unmanaged_change | untagged | public_exposure */
  kind: text('kind').notNull(),
  config: jsonObj<Record<string, unknown>>('config'),
  /** On-call service paged with createAlert; null = only notify the channels. */
  serviceId: uuid('service_id').references(() => services.id, { onDelete: 'set null' }),
  channelIds: jsonArr<string>('channel_ids'),
  severity: text('severity').notNull().default('high'),
  /** Changes up to this time have been evaluated. */
  cursorAt: ts('cursor_at'),
  lastRunAt: ts('last_run_at'),
  lastFiredAt: ts('last_fired_at'),
  violations: integer('violations').notNull().default(0),
  /** Resources with an open alert or notice (untagged rules resolve them once fixed). */
  firing: jsonArr<string>('firing'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Saved diagrams: a view with moved nodes, notes and planned resources. */
export const cloudmapDiagrams = pgTable('cloudmap_diagrams', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  config: jsonObj<Record<string, unknown>>('config'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- ux

/** Pages and entities each user opened recently (one row per user and URL; `count` feeds ranking). */
export const searchRecents = pgTable(
  'search_recents',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    entityId: text('entity_id'),
    title: text('title').notNull(),
    subtitle: text('subtitle').notNull().default(''),
    url: text('url').notNull(),
    count: integer('count').notNull().default(1),
    visitedAt: ts('visited_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('search_recents_user_url_idx').on(t.userId, t.url),
    index('search_recents_user_visited_idx').on(t.userId, t.visitedAt),
  ],
);

/** Starred entities and pages, per user, in the user's own order. */
export const searchFavorites = pgTable(
  'search_favorites',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    entityId: text('entity_id'),
    title: text('title').notNull(),
    subtitle: text('subtitle').notNull().default(''),
    url: text('url').notNull(),
    position: integer('position').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('search_favorites_user_url_idx').on(t.userId, t.url)],
);

/** Saved views of list pages: a URL plus its filters, private or shared with teams or the whole org. */
export const searchSavedViews = pgTable(
  'search_saved_views',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    page: text('page').notNull(),
    url: text('url').notNull(),
    filters: jsonObj<Record<string, unknown>>('filters'),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    visibility: text('visibility').notNull().default('private'),
    teams: jsonArr<string>('teams'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('search_saved_views_page_idx').on(t.page),
    index('search_saved_views_owner_idx').on(t.ownerId),
  ],
);

/** Search analytics for admins: what people look for, how fast it was and whether they found it. */
export const searchQueries = pgTable(
  'search_queries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    q: text('q').notNull(),
    scope: text('scope').notNull().default(''),
    source: text('source').notNull().default('palette'),
    results: integer('results').notNull().default(0),
    tookMs: doublePrecision('took_ms').notNull().default(0),
    clickedType: text('clicked_type'),
    createdAt: createdAt(),
  },
  (t) => [index('search_queries_created_idx').on(t.createdAt)],
);

/** Per-user navigation preferences: the user's teams (until the teams model lands) and onboarding state. */
export const searchUserPrefs = pgTable('search_user_prefs', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  teams: jsonArr<string>('teams'),
  onboardingDismissedAt: ts('onboarding_dismissed_at'),
  onboardingSkipped: jsonArr<string>('onboarding_skipped'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- mobiletest


// ---------------------------------------------------------------- appbuilder

/** Internal apps built in the App builder: the editable draft and the published version number. */
export const apps = pgTable(
  'apps',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    icon: text('icon').notNull().default('AppWindow'),
    folder: text('folder').notNull().default(''),
    tags: jsonArr<string>('tags'),
    ownerId: uuid('owner_id').references(() => users.id, { onDelete: 'set null' }),
    /** Team that owns the app (shown in the list and used for filtering). */
    ownerTeamId: uuid('owner_team_id').references(() => teams.id, { onDelete: 'set null' }),
    /** AppDefinition (shared/appbuilder.ts) being edited. */
    draft: jsonb('draft').$type<Record<string, unknown>>().notNull(),
    /** Version users get; null until the first publish. */
    publishedVersion: integer('published_version'),
    /** True when the draft differs from the published version. */
    dirty: boolean('dirty').notNull().default(true),
    /** AppAccess: who may use and who may edit. */
    access: jsonb('access').$type<Record<string, unknown>>().notNull(),
    templateId: text('template_id'),
    /** Bumped by every draft save; editors send it back to detect concurrent edits. */
    revision: integer('revision').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: uuid('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('apps_folder_idx').on(t.folder)],
);

/** Immutable published versions of an app (rollback publishes an old one as a new version). */
export const appVersions = pgTable(
  'app_versions',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
    note: text('note').notNull().default(''),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.version] })],
);

/** Query and action runs: every action, and reads that failed (inputs redacted). */
export const appRuns = pgTable(
  'app_runs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    /** 0 = the draft (editor runs). */
    version: integer('version').notNull().default(0),
    queryName: text('query_name').notNull(),
    provider: text('provider').notNull(),
    /** 'query' or 'action'. */
    kind: text('kind').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
    userName: text('user_name').notNull().default(''),
    /** ok, error, denied or pending_approval. */
    status: text('status').notNull(),
    inputs: jsonb('inputs').$type<unknown>(),
    error: text('error'),
    durationMs: integer('duration_ms').notNull().default(0),
    resultBytes: integer('result_bytes').notNull().default(0),
    context: jsonb('context').$type<Record<string, unknown>>(),
    approvalId: uuid('approval_id'),
    createdAt: createdAt(),
  },
  (t) => [index('app_runs_app_idx').on(t.appId, t.createdAt), index('app_runs_time_idx').on(t.createdAt)],
);

/** Action requests waiting for (or decided by) an approver. */
export const appApprovals = pgTable(
  'app_approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    queryName: text('query_name').notNull(),
    provider: text('provider').notNull(),
    connectionId: uuid('connection_id'),
    requestedBy: uuid('requested_by').references(() => users.id, { onDelete: 'set null' }),
    requestedByName: text('requested_by_name').notNull().default(''),
    /** Redacted inputs shown to approvers. */
    inputs: jsonb('inputs').$type<unknown>(),
    /** The rendered inputs the action runs with, sealed with the instance secret. */
    sealedInputs: text('sealed_inputs').notNull(),
    approverIds: jsonArr<string>('approver_ids'),
    minRole: text('min_role'),
    channelIds: jsonArr<string>('channel_ids'),
    message: text('message').notNull().default(''),
    reason: text('reason').notNull().default(''),
    /** pending, approved, rejected, expired, cancelled or failed. */
    status: text('status').notNull().default('pending'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedByName: text('decided_by_name'),
    comment: text('comment').notNull().default(''),
    decidedAt: ts('decided_at'),
    expiresAt: ts('expires_at').notNull(),
    result: jsonb('result').$type<unknown>(),
    error: text('error'),
    context: jsonb('context').$type<Record<string, unknown>>(),
    createdAt: createdAt(),
  },
  (t) => [index('app_approvals_status_idx').on(t.status, t.expiresAt), index('app_approvals_app_idx').on(t.appId)],
);

export const appFavorites = pgTable(
  'app_favorites',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.userId] }), index('app_favorites_user_idx').on(t.userId)],
);

/** Daily usage per app and member (analytics). */
export const appUsage = pgTable(
  'app_usage',
  {
    appId: uuid('app_id')
      .notNull()
      .references(() => apps.id, { onDelete: 'cascade' }),
    day: date('day', { mode: 'string' }).notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    views: integer('views').notNull().default(0),
    queryRuns: integer('query_runs').notNull().default(0),
    queryErrors: integer('query_errors').notNull().default(0),
    actionRuns: integer('action_runs').notNull().default(0),
    actionErrors: integer('action_errors').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.appId, t.day, t.userId] }), index('app_usage_day_idx').on(t.day)],
);


// ---------------------------------------------------------------- apicatalog


// ---------------------------------------------------------------- event correlation

/** Rules that put alerts of different services into one group; the first match in order wins. */
export const correlationRules = pgTable(
  'correlation_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    enabled: boolean('enabled').notNull().default(true),
    position: integer('position').notNull().default(0),
    matchMode: text('match_mode').notNull().default('all'),
    conditions: jsonArr<import('../shared/paging').RuleCondition>('conditions'),
    /** fields | dependencies | set | time */
    link: text('link').notNull(),
    fields: jsonArr<string>('fields'),
    members: jsonArr<import('../shared/correlation').CorrelationMember>('members'),
    windowMinutes: integer('window_minutes').notNull().default(15),
    /** first | service | all */
    paging: text('paging').notNull().default('first'),
    /** manual | learned */
    source: text('source').notNull().default('manual'),
    hits: integer('hits').notNull().default(0),
    lastMatchedAt: ts('last_matched_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('correlation_rules_position_idx').on(t.position)],
);

export const correlationGroups = pgTable(
  'correlation_groups',
  {
    id: serial('id').primaryKey(),
    ruleId: uuid('rule_id').references(() => correlationRules.id, { onDelete: 'set null' }),
    /** Kept for groups whose rule was renamed or deleted. */
    ruleName: text('rule_name').notNull(),
    title: text('title').notNull(),
    startedAt: ts('started_at').notNull(),
    lastAlertAt: ts('last_alert_at').notNull(),
    /** Set once every alert of the group is resolved. */
    resolvedAt: ts('resolved_at'),
    createdAt: createdAt(),
  },
  (t) => [index('correlation_groups_started_idx').on(t.startedAt), index('correlation_groups_open_idx').on(t.resolvedAt)],
);

export const correlationMembers = pgTable(
  'correlation_members',
  {
    alertId: integer('alert_id')
      .primaryKey()
      .references(() => alerts.id, { onDelete: 'cascade' }),
    groupId: integer('group_id')
      .notNull()
      .references(() => correlationGroups.id, { onDelete: 'cascade' }),
    why: text('why').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [index('correlation_members_group_idx').on(t.groupId)],
);

/** Alerts that usually fire together, learned from the alert history. The id is a hash of the members. */
export const correlationSuggestions = pgTable('correlation_suggestions', {
  id: text('id').primaryKey(),
  /** new | accepted | dismissed */
  status: text('status').notNull().default('new'),
  members: jsonArr<import('../shared/correlation').CorrelationMember>('members'),
  stats: jsonObj<import('../shared/correlation').CorrelationPatternStats>('stats'),
  ruleId: uuid('rule_id').references(() => correlationRules.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ---------------------------------------------------------------- plugins
// Installed plugins (plugins/**). The row is the source of truth every server instance reconciles
// its loaded sandboxes with; `revision` bumps on every change. Packages (.vgp bytes) are kept per
// version for rollback. Settings are plain JSON; secret values are sealed together in `secrets`.

export const plugins = pgTable('plugins', {
  /** Manifest id: publisher.name (lowercase, at least one dot). */
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** Active version. */
  version: text('version').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
  /** Permissions an admin approved (network hosts, secret names, storage, metrics). */
  permissions: jsonObj<Record<string, unknown>>('permissions'),
  settings: jsonObj<Record<string, unknown>>('settings'),
  /** Sealed JSON object of secret values by declared name. */
  secrets: text('secrets'),
  /** Where the active version came from: {kind: upload|url|registry|dev, url?, registry?}. */
  source: jsonObj<Record<string, unknown>>('source'),
  /** Signature check of the active version: {status: trusted|untrusted|unsigned, keyId?, publisher?}. */
  signature: jsonObj<Record<string, unknown>>('signature'),
  /** Teams the plugin is enabled for (team:payments…); empty means everyone. */
  teams: jsonArr<string>('teams'),
  /** Auto-update channel: off | patch | minor | major. */
  autoUpdate: text('auto_update').notNull().default('off'),
  lastError: text('last_error'),
  lastErrorAt: ts('last_error_at'),
  revision: integer('revision').notNull().default(1),
  installedBy: uuid('installed_by'),
  installedAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const pluginVersions = pgTable(
  'plugin_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pluginId: text('plugin_id')
      .notNull()
      .references(() => plugins.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    /** sha256 of the .vgp file (hex). */
    sha256: text('sha256').notNull(),
    size: integer('size').notNull(),
    package: bytea('package').notNull(),
    manifest: jsonb('manifest').$type<Record<string, unknown>>().notNull(),
    signature: jsonObj<Record<string, unknown>>('signature'),
    source: jsonObj<Record<string, unknown>>('source'),
    installedBy: uuid('installed_by'),
    installedAt: createdAt(),
  },
  (t) => [uniqueIndex('plugin_versions_plugin_version_uq').on(t.pluginId, t.version)],
);

/** Plugin-scoped key/value storage (permission `storage`). */
export const pluginKv = pgTable(
  'plugin_kv',
  {
    pluginId: text('plugin_id')
      .notNull()
      .references(() => plugins.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    value: jsonb('value').$type<unknown>().notNull(),
    expiresAt: ts('expires_at'),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.key] })],
);

export const pluginLogs = pgTable(
  'plugin_logs',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    pluginId: text('plugin_id')
      .notNull()
      .references(() => plugins.id, { onDelete: 'cascade' }),
    level: text('level').notNull(),
    message: text('message').notNull(),
    attrs: jsonb('attrs').$type<Record<string, unknown>>(),
    /** Server instance that wrote it. */
    instance: text('instance').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [index('plugin_logs_plugin_time_idx').on(t.pluginId, t.createdAt)],
);

/** Calls per plugin contribution and hour, summed across server instances. */
export const pluginUsage = pgTable(
  'plugin_usage',
  {
    pluginId: text('plugin_id')
      .notNull()
      .references(() => plugins.id, { onDelete: 'cascade' }),
    /** kind:name, e.g. check:json-field or notifier:matrix. */
    contribution: text('contribution').notNull(),
    hour: ts('hour').notNull(),
    calls: integer('calls').notNull().default(0),
    errors: integer('errors').notNull().default(0),
    totalMs: doublePrecision('total_ms').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.pluginId, t.contribution, t.hour] })],
);


// ---------------------------------------------------------------- gpu
// GPU and AI infrastructure monitoring (telemetry/gpu). Settings and the normalizer watermark live
// in `settings` (keys gpu.settings, gpu.dcgm.watermark).

/**
 * GPU inventory: one row per physical GPU (keyed by its UUID) or MIG instance (`<uuid>/gi<n>`),
 * merged from DCGM exporter labels and the nvidia-smi intake.
 */
export const gpuDevices = pgTable(
  'gpu_devices',
  {
    uuid: text('uuid').primaryKey(),
    host: text('host').notNull(),
    gpuIndex: integer('gpu_index'),
    name: text('name').notNull().default(''),
    /** Short model key used for prices and grouping ("h100", "a100-80gb", "l4"). */
    model: text('model').notNull().default('unknown'),
    pciBusId: text('pci_bus_id'),
    driverVersion: text('driver_version'),
    cudaVersion: text('cuda_version'),
    memoryTotalBytes: bigint('memory_total_bytes', { mode: 'number' }),
    powerLimitW: doublePrecision('power_limit_w'),
    /** MIG instances: the parent GPU UUID and the profile ("1g.10gb"). */
    migParent: text('mig_parent'),
    migProfile: text('mig_profile'),
    pod: text('pod'),
    namespace: text('namespace'),
    container: text('container'),
    workload: text('workload'),
    team: text('team'),
    job: text('job'),
    cluster: text('cluster'),
    nodePool: text('node_pool'),
    instanceType: text('instance_type'),
    labels: jsonObj<Record<string, string>>('labels'),
    /** dcgm | nvidia-smi */
    sources: text('sources').array().notNull().default(sql`'{}'::text[]`),
    /** Latest snapshot (utilization, memory, clocks, throttling, ECC, XID…). */
    state: jsonObj<import('../shared/gpu').GpuDeviceState>('state'),
    /** ok | warning | critical | lost */
    health: text('health').notNull().default('ok'),
    lastXid: integer('last_xid'),
    lastXidAt: ts('last_xid_at'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
  },
  (t) => [index('gpu_devices_host_idx').on(t.host), index('gpu_devices_seen_idx').on(t.lastSeenAt)],
);

/**
 * Per-GPU usage in 5-minute buckets, accumulated additively from every sample (DCGM or
 * nvidia-smi): the basis of the cost, idle, job and heatmap reports.
 */
export const gpuUsage = pgTable(
  'gpu_usage',
  {
    uuid: text('uuid').notNull(),
    bucket: ts('bucket').notNull(),
    host: text('host').notNull(),
    model: text('model').notNull(),
    migParent: text('mig_parent'),
    migProfile: text('mig_profile'),
    pod: text('pod'),
    namespace: text('namespace'),
    team: text('team'),
    job: text('job'),
    workload: text('workload'),
    nodePool: text('node_pool'),
    samples: integer('samples').notNull().default(0),
    /** Samples taken while the GPU was allocated (a pod, a process or memory in use). */
    allocN: integer('alloc_n').notNull().default(0),
    utilSum: doublePrecision('util_sum').notNull().default(0),
    smSum: doublePrecision('sm_sum').notNull().default(0),
    smN: integer('sm_n').notNull().default(0),
    tensorSum: doublePrecision('tensor_sum').notNull().default(0),
    tensorN: integer('tensor_n').notNull().default(0),
    memUsedMax: bigint('mem_used_max', { mode: 'number' }).notNull().default(0),
    memTotal: bigint('mem_total', { mode: 'number' }).notNull().default(0),
    powerSum: doublePrecision('power_sum').notNull().default(0),
    powerN: integer('power_n').notNull().default(0),
    tempMax: doublePrecision('temp_max'),
  },
  (t) => [primaryKey({ columns: [t.uuid, t.bucket] }), index('gpu_usage_bucket_idx').on(t.bucket)],
);

/** GPU health events (XID, ECC, retired pages, row remapping, lost GPUs); one open row per rule. */
export const gpuHealthEvents = pgTable(
  'gpu_health_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    gpuUuid: text('gpu_uuid').notNull(),
    host: text('host').notNull(),
    /** xid-79, ecc-dbe, retired-pages, row-remap, lost, missing, reset-required */
    rule: text('rule').notNull(),
    code: integer('code'),
    /** critical | warning | info */
    severity: text('severity').notNull().default('warning'),
    title: text('title').notNull(),
    detail: text('detail').notNull().default(''),
    /** open | resolved */
    status: text('status').notNull().default('open'),
    count: integer('count').notNull().default(1),
    paged: boolean('paged').notNull().default(false),
    alertId: integer('alert_id'),
    meta: jsonObj<Record<string, unknown>>('meta'),
    firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    resolvedAt: ts('resolved_at'),
  },
  (t) => [
    uniqueIndex('gpu_health_events_open_idx').on(t.gpuUuid, t.rule).where(sql`status = 'open'`),
    index('gpu_health_events_seen_idx').on(t.lastSeenAt),
  ],
);

/** Compute processes per GPU from the nvidia-smi apps intake (replaced per host on each report). */
export const gpuProcesses = pgTable(
  'gpu_processes',
  {
    gpuUuid: text('gpu_uuid').notNull(),
    pid: integer('pid').notNull(),
    host: text('host').notNull(),
    name: text('name').notNull().default(''),
    usedMemoryBytes: bigint('used_memory_bytes', { mode: 'number' }),
    seenAt: ts('seen_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.gpuUuid, t.pid] }), index('gpu_processes_host_idx').on(t.host)],
);

/** Model servers (vLLM, TGI, Triton) recognized from scrape targets, one row per served model. */
export const gpuServingModels = pgTable('gpu_serving_models', {
  /** engine|target id|model */
  key: text('key').primaryKey(),
  engine: text('engine').notNull(),
  model: text('model').notNull(),
  /** Scrape target name. */
  server: text('server').notNull(),
  targetId: uuid('target_id'),
  url: text('url'),
  host: text('host'),
  namespace: text('namespace'),
  pod: text('pod'),
  /** Latest interval statistics (rates, latency quantiles, queue, KV cache). */
  stats: jsonObj<import('../shared/gpu').GpuServingStats>('stats'),
  lastError: text('last_error'),
  firstSeenAt: ts('first_seen_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
});


// ---------------------------------------------------------------- hostagent


// ---------------------------------------------------------------- notify

/**
 * One delivery attempt to a notification channel, for per-channel health: direct sends (notices,
 * tests) are recorded as they happen; escalation outcomes are copied from `notifications`.
 */
export const notifyDeliveries = pgTable(
  'notify_deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    /** 'notice', 'test' or 'escalation'. */
    source: text('source').notNull(),
    /** The message kind (alert, alert_status, monitor, notice, test ...). */
    kind: text('kind').notNull(),
    title: text('title').notNull().default(''),
    ok: boolean('ok').notNull(),
    error: text('error'),
    latencyMs: integer('latency_ms'),
    /** The escalation notification this row was copied from. */
    notificationId: uuid('notification_id'),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('notify_deliveries_channel_idx').on(t.channelId, t.at), uniqueIndex('notify_deliveries_notification_idx').on(t.notificationId)],
);


// ---------------------------------------------------------------- dashshare
// Dashboard version history, shared links and embeds, scheduled reports and graph snapshots
// (dashshare/*). Versions and links have no foreign key to dashboards: they outlive a deletion so
// the dashboard can be restored within 30 days.

/** Every saved state of a dashboard; `version` counts up per dashboard. */
export const dashboardVersions = pgTable(
  'dashboard_versions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dashboardId: uuid('dashboard_id').notNull(),
    version: integer('version').notNull(),
    /** created, baseline, edit, restore or external (changed outside the dashboard editor). */
    kind: text('kind').notNull(),
    content: jsonb('content').$type<import('../shared/dashboards').DashboardInput>().notNull(),
    /** SHA-256 of the content (stable JSON), to skip saves that change nothing. */
    hash: text('hash').notNull(),
    authorId: uuid('author_id').references(() => users.id, { onDelete: 'set null' }),
    authorName: text('author_name'),
    summary: text('summary').notNull().default(''),
    widgetCount: integer('widget_count').notNull().default(0),
    savedAt: ts('saved_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('dashboard_versions_version_idx').on(t.dashboardId, t.version), index('dashboard_versions_saved_idx').on(t.savedAt)],
);

/** Dashboards deleted in the last 30 days, restorable from their latest version. */
export const dashboardDeletions = pgTable(
  'dashboard_deletions',
  {
    dashboardId: uuid('dashboard_id').primaryKey(),
    title: text('title').notNull(),
    deletedAt: ts('deleted_at').notNull(),
    deletedById: uuid('deleted_by_id').references(() => users.id, { onDelete: 'set null' }),
    deletedByName: text('deleted_by_name'),
    purgeAt: ts('purge_at').notNull(),
  },
  (t) => [index('dashboard_deletions_purge_idx').on(t.purgeAt)],
);

/** Shared links and embeds; only the SHA-256 of the 32-byte token is stored. */
export const dashboardShareLinks = pgTable(
  'dashboard_share_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dashboardId: uuid('dashboard_id').notNull(),
    kind: text('kind').notNull().default('link'),
    name: text('name').notNull().default(''),
    /** public, password or invite. */
    mode: text('mode').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    passwordHash: text('password_hash'),
    /** Invite-only: emails and `@domain` entries. */
    invitees: jsonArr<string>('invitees'),
    options: jsonb('options').$type<import('../shared/dashshare').ShareOptions>().notNull(),
    /** Bumped on rotate and password changes: signs every viewer out. */
    accessEpoch: integer('access_epoch').notNull().default(0),
    expiresAt: ts('expires_at'),
    revokedAt: ts('revoked_at'),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    lastViewedAt: ts('last_viewed_at'),
    viewCount: integer('view_count').notNull().default(0),
  },
  (t) => [index('dashboard_share_links_dashboard_idx').on(t.dashboardId)],
);

/** One row per page view of a shared link (90 days). */
export const dashboardShareViews = pgTable(
  'dashboard_share_views',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    linkId: uuid('link_id')
      .notNull()
      .references(() => dashboardShareLinks.id, { onDelete: 'cascade' }),
    at: ts('at').notNull().defaultNow(),
    /** Salted hash of the viewer's IP address. */
    visitor: text('visitor').notNull(),
    agent: text('agent').notNull().default(''),
    email: text('email'),
  },
  (t) => [index('dashboard_share_views_link_idx').on(t.linkId, t.at)],
);

/** One-time email codes and magic links of invite-only links. */
export const dashboardShareCodes = pgTable(
  'dashboard_share_codes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    linkId: uuid('link_id')
      .notNull()
      .references(() => dashboardShareLinks.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    codeHash: text('code_hash').notNull(),
    magicHash: text('magic_hash').notNull().unique(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('dashboard_share_codes_link_idx').on(t.linkId, t.email)],
);

/** Scheduled dashboard reports (email and notification channels). */
export const dashboardReports = pgTable(
  'dashboard_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dashboardId: uuid('dashboard_id').notNull(),
    name: text('name').notNull(),
    schedule: jsonb('schedule').$type<import('../shared/dashshare').ReportSchedule>().notNull(),
    range: text('range').notNull().default('1d'),
    variables: jsonObj<Record<string, string>>('variables'),
    recipients: jsonArr<string>('recipients'),
    channelIds: jsonArr<string>('channel_ids'),
    format: text('format').notNull().default('auto'),
    enabled: boolean('enabled').notNull().default(true),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    nextRunAt: ts('next_run_at'),
    lastRunAt: ts('last_run_at'),
    lastStatus: text('last_status'),
    lastError: text('last_error'),
  },
  (t) => [index('dashboard_reports_due_idx').on(t.enabled, t.nextRunAt), index('dashboard_reports_dashboard_idx').on(t.dashboardId)],
);

export const dashboardReportDeliveries = pgTable(
  'dashboard_report_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    reportId: uuid('report_id')
      .notNull()
      .references(() => dashboardReports.id, { onDelete: 'cascade' }),
    at: ts('at').notNull().defaultNow(),
    trigger: text('trigger').notNull(),
    status: text('status').notNull(),
    renderer: text('renderer').notNull(),
    emailed: integer('emailed').notNull().default(0),
    channels: jsonArr<import('../shared/dashshare').ReportChannelResult>('channels'),
    attachments: jsonArr<string>('attachments'),
    error: text('error'),
    durationMs: integer('duration_ms').notNull().default(0),
    snapshotId: uuid('snapshot_id'),
  },
  (t) => [index('dashboard_report_deliveries_report_idx').on(t.reportId, t.at)],
);

/** Rendered graph and report images, served publicly for 30 days. */
export const dashboardSnapshots = pgTable(
  'dashboard_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    dashboardId: uuid('dashboard_id').notNull(),
    dashboardTitle: text('dashboard_title').notNull().default(''),
    widgetId: text('widget_id'),
    title: text('title').notNull(),
    /** svg or png. */
    format: text('format').notNull(),
    data: bytea('data').notNull(),
    fromMs: bigint('from_ms', { mode: 'number' }).notNull(),
    toMs: bigint('to_ms', { mode: 'number' }).notNull(),
    /** snapshot (sent from a dashboard) or report (the image of a report delivery). */
    source: text('source').notNull().default('snapshot'),
    channels: jsonArr<import('../shared/dashshare').ReportChannelResult>('channels'),
    createdById: uuid('created_by_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [index('dashboard_snapshots_expires_idx').on(t.expiresAt), index('dashboard_snapshots_dashboard_idx').on(t.dashboardId)],
);


// ---------------------------------------------------------------- widgets


// ---------------------------------------------------------------- genmetrics

/**
 * Generated metric definitions (docs/generated-metrics.md). Deleted definitions stay as tombstones
 * (deleted_at) so the metric they wrote is still recognised as theirs. The backfill job state lives
 * on the row.
 */
export const genmetricDefinitions = pgTable(
  'genmetric_definitions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** logs | spans | rum */
    source: text('source').notNull(),
    query: text('query').notNull().default(''),
    /** GenMetricMeasure (shared/genmetrics.ts) */
    measure: jsonObj<{ type: string } & Record<string, unknown>>('measure'),
    groupBy: jsonArr<string>('group_by'),
    unit: text('unit'),
    description: text('description'),
    owner: text('owner'),
    enabled: boolean('enabled').notNull().default(true),
    cardinalityLimit: integer('cardinality_limit').notNull().default(2000),
    /** Live counting covers events at or after this time, the backfill earlier ones. */
    liveFrom: ts('live_from').notNull().defaultNow(),
    /** Bumped on every change so the ingest taps reload the definition. */
    version: integer('version').notNull().default(1),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    deletedAt: ts('deleted_at'),
    /** The last time groups beyond the cardinality limit were folded into `other`. */
    overLimitAt: ts('over_limit_at'),
    /** none | pending | running | done | failed | cancelled */
    backfillState: text('backfill_state').notNull().default('none'),
    backfillFrom: ts('backfill_from'),
    backfillTo: ts('backfill_to'),
    /** Keyset position after the last row read and that row's event time (progress), so a backfill resumes. */
    backfillCursor: jsonb('backfill_cursor').$type<Record<string, unknown>>(),
    backfillRows: bigint('backfill_rows', { mode: 'number' }).notNull().default(0),
    backfillError: text('backfill_error'),
    backfillFinishedAt: ts('backfill_finished_at'),
  },
  (t) => [
    uniqueIndex('genmetric_definitions_name_uniq').on(t.name).where(sql`deleted_at is null`),
    index('genmetric_definitions_name_idx').on(t.name),
    index('genmetric_definitions_backfill_idx').on(t.backfillState).where(sql`backfill_state in ('pending', 'running')`),
  ],
);

/** Cardinality guard: groups admitted per definition and event-time hour, first come first served (seq). */
export const genmetricSeries = pgTable(
  'genmetric_series',
  {
    definitionId: uuid('definition_id').notNull(),
    /** Definition version: an edited definition starts with a fresh budget. */
    version: integer('version').notNull(),
    hour: ts('hour').notNull(),
    groupHash: text('group_hash').notNull(),
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.definitionId, t.version, t.hour, t.groupHash] }),
    index('genmetric_series_seq_idx').on(t.definitionId, t.version, t.hour, t.seq),
    index('genmetric_series_hour_idx').on(t.hour),
  ],
);

/** Hourly volume per definition: matching events, points written, series and events folded into `other`. */
export const genmetricUsage = pgTable(
  'genmetric_usage',
  {
    definitionId: uuid('definition_id')
      .notNull()
      .references(() => genmetricDefinitions.id, { onDelete: 'cascade' }),
    hour: ts('hour').notNull(),
    events: bigint('events', { mode: 'number' }).notNull().default(0),
    samples: bigint('samples', { mode: 'number' }).notNull().default(0),
    series: integer('series').notNull().default(0),
    folded: bigint('folded', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.definitionId, t.hour] }), index('genmetric_usage_hour_idx').on(t.hour)],
);

/** RUM views, sessions and vitals already counted, so updates re-sent by the SDK count once across instances. */
export const genmetricRumClaims = pgTable(
  'genmetric_rum_claims',
  {
    appId: uuid('app_id').notNull(),
    key: text('key').notNull(),
    /** view | session | lcp | inp | cls | fcp | ttfb | loading_time */
    what: text('what').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.appId, t.key, t.what] }), index('genmetric_rum_claims_created_idx').on(t.createdAt)],
);


// ---------------------------------------------------------------- promql


// ---------------------------------------------------------------- serverless


// ---------------------------------------------------------------- ddcompat


// ---------------------------------------------------------------- selfhost


// ---------------------------------------------------------------- chatops


// ---------------------------------------------------------------- ssi


// ---------------------------------------------------------------- platform

/** Custom roles: a named permission set (see shared/platform.ts). */
export const customRoles = pgTable('custom_roles', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  permissions: jsonArr<string>('permissions'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const teams = pgTable('teams', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Slug referenced elsewhere as a `team:<handle>` tag. */
  handle: text('handle').notNull().unique(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  color: text('color').notNull().default('sky'),
  /** ID in the identity provider when the team is a SCIM group. */
  externalId: text('external_id'),
  source: text('source').notNull().default('local'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const teamMembers = pgTable(
  'team_members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'admin' (manages the team) or 'member'. */
    role: text('role').notNull().default('member'),
    /** 'manual', 'scim' or 'sso' (group mappings re-sync their own memberships at each sign-in). */
    source: text('source').notNull().default('manual'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index('team_members_user_idx').on(t.userId)],
);

/** What a team owns: one owning team per entity. */
export const teamResources = pgTable(
  'team_resources',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.entityType, t.entityId] }), index('team_resources_team_idx').on(t.teamId)],
);

/** Signed-in browser sessions (the cookie carries the id; revoking deletes the row). */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** 'password', 'sso' or 'setup'. */
    method: text('method').notNull(),
    providerId: uuid('provider_id'),
    mfa: boolean('mfa').notNull().default(false),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: createdAt(),
    lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
    expiresAt: ts('expires_at').notNull(),
  },
  (t) => [index('sessions_user_idx').on(t.userId), index('sessions_expiry_idx').on(t.expiresAt)],
);

/** TOTP two-factor authentication. The secret is encrypted with the instance secret. */
export const userMfa = pgTable('user_mfa', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secret: text('secret').notNull(),
  /** Null while enrollment waits for the first valid code. */
  enabledAt: ts('enabled_at'),
  /** Last accepted 30-second step: a code is never accepted twice. */
  lastStep: bigint('last_step', { mode: 'number' }),
  /** SHA-256 hashes of the unused recovery codes. */
  recoveryCodes: jsonArr<string>('recovery_codes'),
  recoveryGeneratedAt: ts('recovery_generated_at'),
  createdAt: createdAt(),
});

export const ssoProviders = pgTable('sso_providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** 'oidc' or 'saml'. */
  kind: text('kind').notNull().default('oidc'),
  name: text('name').notNull(),
  preset: text('preset').notNull().default('generic'),
  enabled: boolean('enabled').notNull().default(true),
  /** Issuer, client, claims, provisioning and group mappings; secrets are encrypted. */
  config: jsonObj<Record<string, unknown>>('config'),
  lastLoginAt: ts('last_login_at'),
  lastError: text('last_error'),
  lastErrorAt: ts('last_error_at'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** Links an identity provider subject to a member, so renamed emails keep the same account. */
export const ssoIdentities = pgTable(
  'sso_identities',
  {
    providerId: uuid('provider_id')
      .notNull()
      .references(() => ssoProviders.id, { onDelete: 'cascade' }),
    subject: text('subject').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    email: text('email'),
    groups: jsonArr<string>('groups'),
    lastLoginAt: ts('last_login_at'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.providerId, t.subject] }), index('sso_identities_user_idx').on(t.userId)],
);

export const scimTokens = pgTable('scim_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  lastUsedAt: ts('last_used_at'),
  requestCount: bigint('request_count', { mode: 'number' }).notNull().default(0),
  createdAt: createdAt(),
});

/** Audit trail destinations (webhook or syslog), delivered in order from `cursor`. */
export const auditStreams = pgTable('audit_streams', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** 'webhook' or 'syslog'. */
  kind: text('kind').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  config: jsonObj<Record<string, unknown>>('config'),
  /** Only these actions / entity types (empty = all). */
  filter: jsonObj<{ actions?: string[]; entityTypes?: string[] }>('filter'),
  /** Last audit_log id delivered. */
  cursor: bigint('cursor', { mode: 'number' }).notNull().default(0),
  deliveredCount: bigint('delivered_count', { mode: 'number' }).notNull().default(0),
  failures: integer('failures').notNull().default(0),
  lastDeliveredAt: ts('last_delivered_at'),
  lastError: text('last_error'),
  lastErrorAt: ts('last_error_at'),
  nextAttemptAt: ts('next_attempt_at'),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

// ---- autofix ----
// Fix sessions that turn production signals into draft pull requests (src/autofix), their step log,
// and the GitHub / GitLab connections that read code and open the pull requests. The policy is the
// `autofix.policy` setting.

type AutofixInputT = import('../shared/autofix').AutofixCreateInput;
type AutofixEvidenceT = import('../shared/autofix').AutofixEvidence;
type AutofixRootCauseT = import('../shared/autofix').AutofixRootCause;
type AutofixPatchT = import('../shared/autofix').AutofixPatch;
type AutofixValidationT = import('../shared/autofix').AutofixValidation;
type AutofixPullRequestT = import('../shared/autofix').AutofixPullRequest;
type AutofixCiT = import('../shared/autofix').AutofixCi;
type AutofixProviderRefT = import('../shared/autofix').AutofixProviderRef;

export const autofixConnections = pgTable('autofix_connections', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  /** 'github' or 'gitlab'. */
  provider: text('provider').notNull(),
  apiUrl: text('api_url').notNull(),
  /** Repository globs served by this connection (empty: any). */
  repos: jsonArr<string>('repos'),
  defaultBranch: text('default_branch'),
  /** Sealed API token. */
  token: text('token'),
  enabled: boolean('enabled').notNull().default(true),
  lastUsedAt: ts('last_used_at'),
  lastError: text('last_error'),
  createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const autofixSessions = pgTable(
  'autofix_sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    source: text('source').notNull(),
    sourceRef: text('source_ref').notNull().default(''),
    problem: text('problem').notNull().default('other'),
    title: text('title').notNull(),
    service: text('service'),
    env: text('env'),
    repo: text('repo'),
    /** Commit or branch the patch is made against. */
    baseRef: text('base_ref'),
    status: text('status').notNull().default('running'),
    step: text('step').notNull().default('evidence'),
    fixer: text('fixer'),
    /** The create request (overrides and payload), kept for retries. */
    input: jsonObj<AutofixInputT>('input'),
    evidence: jsonb('evidence').$type<AutofixEvidenceT>(),
    rootCause: jsonb('root_cause').$type<AutofixRootCauseT>(),
    patch: jsonb('patch').$type<AutofixPatchT>(),
    validation: jsonb('validation').$type<AutofixValidationT>(),
    pullRequest: jsonb('pull_request').$type<AutofixPullRequestT>(),
    ci: jsonb('ci').$type<AutofixCiT>(),
    /** Assistant model that wrote the root cause or patch (null: offline fixers only). */
    provider: jsonb('provider').$type<AutofixProviderRefT>(),
    connectionId: uuid('connection_id').references(() => autofixConnections.id, { onDelete: 'set null' }),
    incidentId: uuid('incident_id').references(() => incidents.id, { onDelete: 'set null' }),
    error: text('error'),
    attempts: integer('attempts').notNull().default(0),
    additions: integer('additions'),
    deletions: integer('deletions'),
    prState: text('pr_state'),
    ciState: text('ci_state'),
    prOpenedAt: ts('pr_opened_at'),
    mergedAt: ts('merged_at'),
    closedAt: ts('closed_at'),
    revertedAt: ts('reverted_at'),
    /** When the CI and pull request watcher looks at it next. */
    nextCheckAt: ts('next_check_at'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    approvedBy: uuid('approved_by').references(() => users.id, { onDelete: 'set null' }),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('autofix_sessions_created_idx').on(t.createdAt),
    index('autofix_sessions_source_idx').on(t.source, t.sourceRef),
    index('autofix_sessions_check_idx').on(t.status, t.nextCheckAt),
  ],
);

export const autofixSteps = pgTable(
  'autofix_steps',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    sessionId: uuid('session_id')
      .notNull()
      .references(() => autofixSessions.id, { onDelete: 'cascade' }),
    step: text('step').notNull(),
    /** started, ok, warn, error, skipped or info. */
    state: text('state').notNull(),
    message: text('message').notNull(),
    detail: jsonb('detail').$type<Record<string, unknown>>(),
    durationMs: integer('duration_ms'),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('autofix_steps_session_idx').on(t.sessionId, t.id)],
);

// ---------------------------------------------------------------- quality gates and code coverage

type GateKindT = import('../shared/quality').GateKind;
type GateStageT = import('../shared/quality').GateStage;
type GateConfigT = import('../shared/quality').GateConfig[GateKindT];
type GateRunT = import('../shared/quality').GateRun;

export const qualityRules = pgTable('quality_rules', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  kind: text('kind').$type<GateKindT>().notNull(),
  stage: text('stage').$type<GateStageT>().notNull(),
  config: jsonObj<GateConfigT>('config'),
  scope: jsonObj<import('../shared/quality').GateScope>('scope'),
  blocking: boolean('blocking').notNull().default(true),
  onNoData: text('on_no_data').$type<'pass' | 'fail'>().notNull().default('pass'),
  /** After a deployment: how long the rule watches. */
  watchMinutes: integer('watch_minutes').notNull().default(15),
  workflowId: uuid('workflow_id').references(() => workflows.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const qualityRuns = pgTable(
  'quality_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    stage: text('stage').$type<GateStageT>().notNull(),
    status: text('status').$type<GateRunT['status']>().notNull().default('running'),
    repo: text('repo'),
    sha: text('sha'),
    branch: text('branch'),
    base: text('base'),
    pr: integer('pr'),
    service: text('service'),
    env: text('env'),
    version: text('version'),
    results: jsonArr<GateRunT['results'][number]>('results'),
    summary: text('summary').notNull().default(''),
    source: text('source').$type<GateRunT['source']>().notNull().default('api'),
    /** What each rule knew when the run began, e.g. the monitors that were alerting already. */
    state: jsonObj<import('../shared/quality').GateRunState>('state'),
    workflowRuns: jsonArr<GateRunT['workflowRuns'][number]>('workflow_runs'),
    deploymentId: uuid('deployment_id'),
    startedAt: ts('started_at').notNull().defaultNow(),
    watchUntil: ts('watch_until'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('quality_runs_started_idx').on(t.startedAt),
    index('quality_runs_sha_idx').on(t.sha),
    index('quality_runs_open_idx').on(t.status).where(sql`${t.status} = 'running'`),
    uniqueIndex('quality_runs_deployment_idx').on(t.deploymentId).where(sql`${t.deploymentId} is not null`),
  ],
);

export const coverageReports = pgTable(
  'coverage_reports',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    repo: text('repo').notNull(),
    repoUrl: text('repo_url'),
    sha: text('sha').notNull(),
    branch: text('branch'),
    base: text('base'),
    baseBranch: text('base_branch'),
    pr: integer('pr'),
    lines: integer('lines').notNull().default(0),
    covered: integer('covered').notNull().default(0),
    files: integer('files').notNull().default(0),
    /** Changed lines per file, as the CLI read them from git. */
    changes: jsonb('changes').$type<Record<string, import('../shared/quality').LineRanges>>(),
    patchLines: integer('patch_lines'),
    patchCovered: integer('patch_covered'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('coverage_reports_commit_idx').on(t.repo, t.sha), index('coverage_reports_created_idx').on(t.repo, t.createdAt)],
);

/** One upload per flag; the lines go after a while, the totals stay with the report. */
export const coverageParts = pgTable(
  'coverage_parts',
  {
    reportId: uuid('report_id')
      .notNull()
      .references(() => coverageReports.id, { onDelete: 'cascade' }),
    flag: text('flag').notNull(),
    lines: integer('lines').notNull(),
    covered: integer('covered').notNull(),
    /** Gzipped JSON: FileCoverage[]. */
    data: bytea('data'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.reportId, t.flag] })],
);
