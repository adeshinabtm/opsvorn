// The virtual tables of the Data explorer. Each table is a documented set of typed columns over the
// real schema; the compiler wraps a table's `build` output in a derived subquery, so user queries
// never name a real table and only see the columns listed here. Time-series tables have a time
// column that always gets a bounded range.
import { visibilityCond, type Viewer } from '../../engine/incidents';
import { ROLE_RANK, type Role } from '../../shared/types';
import { Frag, Param, q, raw, EMPTY } from './frag';

export type ColType = 'number' | 'text' | 'bool' | 'timestamp' | 'interval' | 'json' | 'uuid';

export interface CatalogColumn {
  name: string;
  type: ColType;
  desc: string;
  /** Trusted SQL over the table's source rows (alias `b`). */
  sql: string;
}

export interface TimeSpec {
  /** The column that carries the bounded range. */
  column: string;
  /** Window used when neither WHERE nor the time picker bounds the table. */
  defaultWindowMs: number;
  /** For future-looking tables (on-call shifts), the default window also extends past now. */
  defaultForwardMs?: number;
}

export interface BuildArgs {
  /** Select list of the columns the query uses (`<sql> AS "<name>"`), never empty. */
  list(overrides?: Record<string, string>): Frag;
  /** `expr >= lo AND expr < hi` for the table's range (`TRUE` for tables without a time column). */
  timeCond(expr: string): Frag;
  /** Lower bound of the range, a timestamptz expression. */
  lo: Frag;
  /** Upper bound of the range, or null when the range is open-ended (up to now). */
  hi: Frag | null;
  viewer: Viewer;
  /** Metrics: raw points are kept from this instant, 5-minute rollups before it. */
  metricsCutoff: Frag;
  /** Computed tables: the executor fills this with a JSON array of row objects. */
  computed: Param;
}

export interface CatalogTable {
  /** `logs`, or `reference.customers` for user tables. */
  name: string;
  group: string;
  description: string;
  columns: CatalogColumn[];
  time?: TimeSpec;
  minRole?: Role;
  /** Rows produced by the executor rather than read from a table (on-call schedules). */
  computed?: 'oncall_shifts' | 'oncall_now';
  build(a: BuildArgs): Frag;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function c(name: string, type: ColType, desc: string, sqlText?: string): CatalogColumn {
  return { name, type, desc, sql: sqlText ?? `b."${name}"` };
}

/** A table read from `from` (default: the real table of the same name, aliased `b`). */
function table(t: Omit<CatalogTable, 'build'> & { from?: string; build?: CatalogTable['build'] }): CatalogTable {
  const { from, build, ...rest } = t;
  if (build) return { ...rest, build };
  const timeExpr = t.time ? t.columns.find((col) => col.name === t.time!.column)?.sql : undefined;
  if (t.time && !timeExpr) throw new Error(`Time column of ${t.name} is not a column`);
  return {
    ...rest,
    build: (a) => q`SELECT ${a.list()} FROM ${raw(from ?? `"${t.name}" b`)}${timeExpr ? q` WHERE ${a.timeCond(timeExpr)}` : EMPTY}`,
  };
}

const json = 'json' as const;

const LOG_COLUMNS: CatalogColumn[] = [
  c('ts', 'timestamp', 'When the log was emitted'),
  c('status', 'text', 'Severity: emergency … debug, error, warn, info'),
  c('service', 'text', 'Service that emitted the log'),
  c('host', 'text', 'Host name'),
  c('source', 'text', 'Integration or log source'),
  c('env', 'text', 'Environment tag'),
  c('message', 'text', 'Log message'),
  c('attributes', json, "Structured attributes: attributes['http.status_code']"),
  c('tags', json, "Tags: tags['team']"),
  c('trace_id', 'text', 'Trace correlation id'),
  c('span_id', 'text', 'Span correlation id'),
  c('fingerprint', 'text', 'Pattern fingerprint'),
  c('observed_at', 'timestamp', 'When Opsvorn received the log'),
  c('id', 'number', 'Log id'),
];

const SPAN_COLUMNS: CatalogColumn[] = [
  c('start_time', 'timestamp', 'Span start'),
  c('end_time', 'timestamp', 'Span end', `b.start_time + b.duration_ms * interval '1 millisecond'`),
  c('trace_id', 'text', 'Trace id'),
  c('span_id', 'text', 'Span id'),
  c('parent_span_id', 'text', 'Parent span id (empty for roots)'),
  c('service', 'text', 'Service'),
  c('name', 'text', 'Operation name'),
  c('resource', 'text', 'Resource, e.g. GET /users/{id}'),
  c('kind', 'text', 'internal, server, client, producer or consumer'),
  c('duration_ms', 'number', 'Duration in milliseconds'),
  c('status', 'text', 'unset, ok or error'),
  c('status_message', 'text', 'Error message'),
  c('is_entry', 'bool', 'Service entry span'),
  c('env', 'text', 'Environment'),
  c('host', 'text', 'Host'),
  c('version', 'text', 'Service version'),
  c('http_status', 'number', 'HTTP status code'),
  c('peer_service', 'text', 'Downstream dependency of client spans'),
  c('error_fingerprint', 'text', 'Error tracking issue fingerprint'),
  c('attributes', json, "Span attributes: attributes['http.route']"),
  c('resource_attributes', json, 'Resource attributes'),
];

const ROOT_FIRST = `(b.parent_span_id IS NULL OR b.parent_span_id = '') DESC, b.start_time`;

const TRACE_COLUMNS: CatalogColumn[] = [
  c('trace_id', 'text', 'Trace id', 'b.trace_id'),
  c('start_time', 'timestamp', 'First span start', 'min(b.start_time)'),
  c('end_time', 'timestamp', 'Last span end', `max(b.start_time + b.duration_ms * interval '1 millisecond')`),
  c('duration_ms', 'number', 'Trace duration in milliseconds', `extract(epoch from max(b.start_time + b.duration_ms * interval '1 millisecond') - min(b.start_time)) * 1000`),
  c('span_count', 'number', 'Spans in the trace', 'count(*)'),
  c('error_count', 'number', 'Spans with status error', `count(*) FILTER (WHERE b.status = 'error')`),
  c('service', 'text', 'Root service', `(array_agg(b.service ORDER BY ${ROOT_FIRST}))[1]`),
  c('name', 'text', 'Root operation', `(array_agg(b.name ORDER BY ${ROOT_FIRST}))[1]`),
  c('resource', 'text', 'Root resource', `(array_agg(b.resource ORDER BY ${ROOT_FIRST}))[1]`),
  c('env', 'text', 'Root environment', `(array_agg(b.env ORDER BY ${ROOT_FIRST}))[1]`),
  c('http_status', 'number', 'Root HTTP status', `(array_agg(b.http_status ORDER BY ${ROOT_FIRST}))[1]`),
  c('services', json, 'Services in the trace (array)', 'to_jsonb(array_agg(DISTINCT b.service))'),
];

const METRIC_COLUMNS: CatalogColumn[] = [
  c('name', 'text', 'Metric name', 's.name'),
  c('ts', 'timestamp', 'Point time', 'b.ts'),
  c('value', 'number', 'Average value in the point (sum / count)', 'b.sum / nullif(b.count, 0)'),
  c('tags', json, "Series tags: tags['host']", 's.tags'),
  c('host', 'text', 'Host of the series', 's.host'),
  c('count', 'number', 'Samples in the point', 'b.count'),
  c('sum', 'number', 'Sum of samples (counters: the delta)', 'b.sum'),
  c('min', 'number', 'Minimum sample', 'b.min'),
  c('max', 'number', 'Maximum sample', 'b.max'),
  c('last', 'number', 'Last sample', 'b.last'),
  c('series_id', 'number', 'Series id', 'b.series_id'),
  c('resolution', 'text', "'raw' points, or '5m' rollups for older data", `'raw'`),
];

const RUM_COLUMNS: CatalogColumn[] = [
  c('ts', 'timestamp', 'Event time'),
  c('app_id', 'uuid', 'RUM application id'),
  c('app_name', 'text', 'RUM application', 'a.name'),
  c('service', 'text', 'Service of the application', 'a.service'),
  c('type', 'text', 'view, action, resource, error, long_task or vital'),
  c('kind', 'text', 'Sub-type'),
  c('session_id', 'text', 'Session id'),
  c('view_id', 'text', 'View id'),
  c('name', 'text', 'Event name'),
  c('url', 'text', 'URL'),
  c('host', 'text', 'URL host'),
  c('path', 'text', 'URL path'),
  c('route', 'text', 'Route pattern'),
  c('duration_ms', 'number', 'Duration'),
  c('status', 'number', 'HTTP status of resources'),
  c('size_bytes', 'number', 'Resource size'),
  c('fingerprint', 'text', 'Error fingerprint'),
  c('trace_id', 'text', 'Linked trace'),
  c('frustration', 'text', 'Frustration signal'),
  c('env', 'text', 'Environment'),
  c('version', 'text', 'Application version'),
  c('browser', 'text', 'Browser'),
  c('os', 'text', 'Operating system'),
  c('device', 'text', 'Device type'),
  c('country', 'text', 'Country'),
  c('synthetic', 'bool', 'From a synthetic test'),
  c('loading_time_ms', 'number', 'View loading time'),
  c('lcp_ms', 'number', 'Largest contentful paint'),
  c('fcp_ms', 'number', 'First contentful paint'),
  c('inp_ms', 'number', 'Interaction to next paint'),
  c('ttfb_ms', 'number', 'Time to first byte'),
  c('cls', 'number', 'Cumulative layout shift'),
  c('attributes', json, 'Custom attributes'),
  c('id', 'number', 'Event id'),
];

const LLM_COLUMNS: CatalogColumn[] = [
  c('start_time', 'timestamp', 'Call start'),
  c('trace_id', 'text', 'Trace id'),
  c('span_id', 'text', 'Span id'),
  c('parent_span_id', 'text', 'Parent span id'),
  c('service', 'text', 'Service'),
  c('ml_app', 'text', 'LLM application'),
  c('env', 'text', 'Environment'),
  c('kind', 'text', 'llm, embedding, tool, agent, workflow, retrieval…'),
  c('operation', 'text', 'Operation'),
  c('name', 'text', 'Span name'),
  c('provider', 'text', 'Model provider'),
  c('model', 'text', 'Model used'),
  c('request_model', 'text', 'Model requested'),
  c('response_model', 'text', 'Model reported by the provider'),
  c('input_tokens', 'number', 'Prompt tokens'),
  c('output_tokens', 'number', 'Completion tokens'),
  c('cache_read_tokens', 'number', 'Cached prompt tokens read'),
  c('cache_write_tokens', 'number', 'Cached prompt tokens written'),
  c('reasoning_tokens', 'number', 'Reasoning tokens'),
  c('total_tokens', 'number', 'All tokens'),
  c('cost_usd', 'number', 'Estimated cost in USD'),
  c('cost_source', 'text', 'Where the cost came from'),
  c('duration_ms', 'number', 'Duration'),
  c('ttft_ms', 'number', 'Time to first token'),
  c('status', 'text', 'ok or error'),
  c('error_type', 'text', 'Error type'),
  c('error_message', 'text', 'Error message'),
  c('finish_reason', 'text', 'Finish reason'),
  c('session_id', 'text', 'Conversation or session id'),
  c('user_id', 'text', 'End-user id'),
  c('tool_name', 'text', 'Tool name'),
  c('template_id', 'text', 'Prompt template id'),
  c('template_name', 'text', 'Prompt template'),
  c('template_version', 'text', 'Prompt template version'),
  c('input_preview', 'text', 'Truncated prompt'),
  c('output_preview', 'text', 'Truncated completion'),
  c('flags', json, 'Quality and safety flags (array)', 'to_jsonb(b.flags)'),
  c('checks', json, 'Evaluation results'),
  c('params', json, 'Request parameters'),
];

const ALERT_COLUMNS: CatalogColumn[] = [
  c('id', 'number', 'Alert number'),
  c('created_at', 'timestamp', 'When the alert opened'),
  c('status', 'text', 'triggered, acknowledged or resolved'),
  c('summary', 'text', 'Summary'),
  c('details', 'text', 'Details'),
  c('severity', 'text', 'critical, high, warning or info'),
  c('source', 'text', 'Origin: monitor, manual, api, an integration, sql_monitor…'),
  c('service_id', 'uuid', 'Paged service'),
  c('service_name', 'text', 'Paged service name', 's.name'),
  c('monitor_id', 'uuid', 'Monitor that raised it'),
  c('dedup_key', 'text', 'Deduplication key'),
  c('dedup_count', 'number', 'Duplicate events folded in'),
  c('escalation_step', 'number', 'Current escalation step'),
  c('acknowledged_by', 'uuid', 'User who acknowledged'),
  c('acknowledged_at', 'timestamp', 'Acknowledgement time'),
  c('resolved_by', 'uuid', 'User who resolved'),
  c('resolved_at', 'timestamp', 'Resolution time'),
  c('last_event_at', 'timestamp', 'Latest event'),
  c('ack_seconds', 'number', 'Seconds to acknowledge', 'extract(epoch from b.acknowledged_at - b.created_at)'),
  c('resolve_seconds', 'number', 'Seconds to resolve', 'extract(epoch from b.resolved_at - b.created_at)'),
  c('meta', json, 'Extra data'),
];

const I = '"incidents"';
const INCIDENT_COLUMNS: CatalogColumn[] = [
  c('id', 'uuid', 'Incident id', `${I}."id"`),
  c('number', 'number', 'INC number', `${I}."number"`),
  c('title', 'text', 'Title', `${I}."title"`),
  c('created_at', 'timestamp', 'Declared at', `${I}."created_at"`),
  c('state', 'text', 'Lifecycle state', `${I}."state"`),
  c('status', 'text', 'Status page status', `${I}."status"`),
  c('severity', 'text', 'SEV-1 … SEV-5 or unknown', `${I}."severity"`),
  c('impact', 'text', 'Status page impact', `${I}."impact"`),
  c('private', 'bool', 'Private incident', `${I}."private"`),
  c('summary', 'text', 'Summary', `${I}."summary"`),
  c('root_cause', 'text', 'Root cause', `${I}."root_cause"`),
  c('customer_impact', 'bool', 'Customers were impacted', `${I}."customer_impact"`),
  c('impact_scope', 'text', 'Impact scope', `${I}."impact_scope"`),
  c('service_ids', json, 'Affected service ids (array)', `${I}."service_ids"`),
  c('tags', json, 'Tags (array)', `${I}."tags"`),
  c('roles', json, 'Role holders by role', `${I}."roles"`),
  c('commander_id', 'uuid', 'Incident commander', `${I}."commander_id"`),
  c('created_by', 'uuid', 'Declared by', `${I}."created_by"`),
  c('alert_id', 'number', 'Originating alert', `${I}."alert_id"`),
  c('detected_at', 'timestamp', 'Detection time', `${I}."detected_at"`),
  c('acknowledged_at', 'timestamp', 'Acknowledgement time', `${I}."acknowledged_at"`),
  c('stabilized_at', 'timestamp', 'Stabilization time', `${I}."stabilized_at"`),
  c('resolved_at', 'timestamp', 'Resolution time', `${I}."resolved_at"`),
  c('impact_started_at', 'timestamp', 'Impact start', `${I}."impact_started_at"`),
  c('impact_ended_at', 'timestamp', 'Impact end', `${I}."impact_ended_at"`),
  c('duration_seconds', 'number', 'Declared to resolved, in seconds', `extract(epoch from ${I}."resolved_at" - ${I}."created_at")`),
];

function incidentsBuild(a: BuildArgs): Frag {
  const vis = visibilityCond(a.viewer);
  return q`SELECT ${a.list()} FROM "incidents" WHERE ${a.timeCond(`${I}."created_at"`)}${vis ? q` AND ${vis}` : EMPTY}`;
}

function incidentServicesBuild(a: BuildArgs): Frag {
  const vis = visibilityCond(a.viewer);
  return q`SELECT ${a.list()} FROM "incidents" CROSS JOIN LATERAL jsonb_array_elements_text(${raw(I)}."service_ids") AS e(service_id) LEFT JOIN "services" s ON s.id::text = e.service_id${vis ? q` WHERE ${vis}` : EMPTY}`;
}

function metricsBuild(a: BuildArgs): Frag {
  const rawLo = q`greatest(${a.lo}, ${a.metricsCutoff})`;
  const rollHi = a.hi ? q`least(${a.hi}, ${a.metricsCutoff})` : a.metricsCutoff;
  return q`SELECT ${a.list()} FROM "metric_points" b JOIN "metric_series" s ON s.id = b.series_id WHERE b.ts >= ${rawLo}${a.hi ? q` AND b.ts < ${a.hi}` : EMPTY} UNION ALL SELECT ${a.list({ resolution: `'5m'` })} FROM "metric_rollups" b JOIN "metric_series" s ON s.id = b.series_id WHERE b.ts >= ${a.lo} AND b.ts < ${rollHi}`;
}

function computedBuild(columns: CatalogColumn[]): (a: BuildArgs) => Frag {
  const PG: Record<ColType, string> = { number: 'float8', text: 'text', bool: 'boolean', timestamp: 'timestamptz', interval: 'interval', json: 'jsonb', uuid: 'uuid' };
  const def = columns.map((col) => `"${col.name}" ${PG[col.type]}`).join(', ');
  return (a) => q`SELECT ${a.list()} FROM jsonb_to_recordset((${a.computed}::text)::jsonb) AS b(${raw(def)})`;
}

const SHIFT_COLUMNS: CatalogColumn[] = [
  c('schedule_id', 'uuid', 'Schedule'),
  c('schedule_name', 'text', 'Schedule name'),
  c('team', 'text', 'Team of the schedule'),
  c('user_id', 'uuid', 'On-call user'),
  c('user_name', 'text', 'On-call user name'),
  c('user_email', 'text', 'On-call user email'),
  c('start_at', 'timestamp', 'Shift start (clipped to the range)'),
  c('end_at', 'timestamp', 'Shift end (clipped to the range)'),
  c('hours', 'number', 'Hours on call within the range'),
];

const ONCALL_NOW_COLUMNS: CatalogColumn[] = [
  c('service_id', 'uuid', 'Service'),
  c('service_name', 'text', 'Service name'),
  c('policy_id', 'uuid', 'Escalation policy'),
  c('policy_name', 'text', 'Escalation policy name'),
  c('level', 'number', 'Escalation level (1 = first paged)'),
  c('target_type', 'text', 'user, schedule or channel'),
  c('schedule_id', 'uuid', 'Schedule the user is on call for'),
  c('schedule_name', 'text', 'Schedule name'),
  c('user_id', 'uuid', 'User paged at this level now'),
  c('user_name', 'text', 'User name'),
  c('user_email', 'text', 'User email'),
];

export const TABLES: CatalogTable[] = [
  // ---------------------------------------------------------------- telemetry
  table({ name: 'logs', group: 'Telemetry', description: 'Log events', columns: LOG_COLUMNS, time: { column: 'ts', defaultWindowMs: HOUR } }),
  table({ name: 'spans', group: 'Telemetry', description: 'APM spans', columns: SPAN_COLUMNS, time: { column: 'start_time', defaultWindowMs: HOUR } }),
  table({
    name: 'traces',
    group: 'Telemetry',
    description: 'One row per trace, rolled up from the spans that start in the range',
    columns: TRACE_COLUMNS,
    time: { column: 'start_time', defaultWindowMs: HOUR },
    build: (a) => q`SELECT ${a.list()} FROM "spans" b WHERE ${a.timeCond('b.start_time')} GROUP BY b.trace_id`,
  }),
  table({
    name: 'metrics',
    group: 'Telemetry',
    description: 'Metric points: raw points for recent data, 5-minute rollups for older data',
    columns: METRIC_COLUMNS,
    time: { column: 'ts', defaultWindowMs: HOUR },
    build: metricsBuild,
  }),
  table({
    name: 'rum_events',
    group: 'Telemetry',
    description: 'Real user monitoring events (views, actions, resources, errors, vitals)',
    columns: RUM_COLUMNS,
    time: { column: 'ts', defaultWindowMs: HOUR },
    from: '"rum_events" b LEFT JOIN "rum_apps" a ON a.id = b.app_id',
  }),
  table({
    name: 'events',
    group: 'Telemetry',
    description: 'Change events: deploys, config changes, feature flags and custom events',
    columns: [
      c('ts', 'timestamp', 'Event time'),
      c('kind', 'text', 'deployment, config, feature_flag, infrastructure, alert or custom'),
      c('title', 'text', 'Title'),
      c('text', 'text', 'Body'),
      c('service', 'text', 'Service'),
      c('env', 'text', 'Environment'),
      c('version', 'text', 'Version'),
      c('source', 'text', 'Source'),
      c('author', 'text', 'Author'),
      c('url', 'text', 'Link'),
      c('alert_type', 'text', 'info, success, warning or error'),
      c('priority', 'text', 'normal or low'),
      c('host', 'text', 'Host'),
      c('tags', json, 'Tags'),
      c('meta', json, 'Extra data'),
      c('id', 'uuid', 'Event id'),
    ],
    time: { column: 'ts', defaultWindowMs: 30 * DAY },
    from: '"change_events" b',
  }),
  table({ name: 'llm_spans', group: 'Telemetry', description: 'LLM calls, tools and agent steps with tokens and cost', columns: LLM_COLUMNS, time: { column: 'start_time', defaultWindowMs: HOUR } }),
  table({
    name: 'error_issues',
    group: 'Telemetry',
    description: 'Error tracking issues (grouped exceptions)',
    columns: [
      c('id', 'uuid', 'Issue id'),
      c('fingerprint', 'text', 'Fingerprint'),
      c('service', 'text', 'Service'),
      c('env', 'text', 'Environment'),
      c('error_type', 'text', 'Exception type'),
      c('message', 'text', 'Message'),
      c('culprit', 'text', 'Top frame'),
      c('resource', 'text', 'Resource'),
      c('status', 'text', 'unresolved, resolved or ignored'),
      c('count', 'number', 'Occurrences'),
      c('first_seen_at', 'timestamp', 'First seen'),
      c('last_seen_at', 'timestamp', 'Last seen'),
      c('regressed_at', 'timestamp', 'Regression time'),
      c('resolved_at', 'timestamp', 'Resolution time'),
      c('assignee_id', 'uuid', 'Assignee'),
      c('last_trace_id', 'text', 'Latest trace'),
    ],
    time: { column: 'last_seen_at', defaultWindowMs: 30 * DAY },
  }),

  // ---------------------------------------------------------------- monitoring
  table({
    name: 'monitors',
    group: 'Monitoring',
    description: 'Uptime, synthetic and other monitors',
    columns: [
      c('id', 'uuid', 'Monitor id'),
      c('name', 'text', 'Name'),
      c('type', 'text', 'http, tcp, dns, browser, heartbeat…'),
      c('status', 'text', 'up, down, degraded, pending, paused'),
      c('enabled', 'bool', 'Enabled'),
      c('severity', 'text', 'Alert severity'),
      c('service_id', 'uuid', 'Paged service'),
      c('description', 'text', 'Description'),
      c('interval_seconds', 'number', 'Check interval'),
      c('timeout_ms', 'number', 'Check timeout'),
      c('failure_threshold', 'number', 'Failures before down'),
      c('recovery_threshold', 'number', 'Successes before up'),
      c('runbook_url', 'text', 'Runbook'),
      c('status_changed_at', 'timestamp', 'Last status change'),
      c('last_check_at', 'timestamp', 'Last check'),
      c('last_latency_ms', 'number', 'Last latency'),
      c('last_message', 'text', 'Last check message'),
      c('tags', json, 'Tags (array)'),
      c('locations', json, 'Probe locations (array)'),
      c('created_at', 'timestamp', 'Created'),
      c('updated_at', 'timestamp', 'Updated'),
    ],
  }),
  table({
    name: 'monitor_results',
    group: 'Monitoring',
    description: 'Individual monitor check results',
    columns: [
      c('ts', 'timestamp', 'Check time', 'b.created_at'),
      c('monitor_id', 'uuid', 'Monitor'),
      c('monitor_name', 'text', 'Monitor name', 'm.name'),
      c('monitor_type', 'text', 'Monitor type', 'm.type'),
      c('location', 'text', 'Probe location', 'b.location_id'),
      c('status', 'text', 'up, down or degraded'),
      c('latency_ms', 'number', 'Latency'),
      c('message', 'text', 'Result message'),
      c('trace_id', 'text', 'Trace of the check'),
      c('id', 'number', 'Result id'),
    ],
    time: { column: 'ts', defaultWindowMs: HOUR },
    from: '"check_results" b JOIN "monitors" m ON m.id = b.monitor_id',
  }),
  table({
    name: 'monitor_events',
    group: 'Monitoring',
    description: 'Monitor status changes',
    columns: [
      c('created_at', 'timestamp', 'Change time'),
      c('monitor_id', 'uuid', 'Monitor'),
      c('monitor_name', 'text', 'Monitor name', 'm.name'),
      c('from_status', 'text', 'Previous status'),
      c('to_status', 'text', 'New status'),
      c('message', 'text', 'Message'),
      c('id', 'uuid', 'Event id'),
    ],
    time: { column: 'created_at', defaultWindowMs: 30 * DAY },
    from: '"monitor_events" b JOIN "monitors" m ON m.id = b.monitor_id',
  }),
  table({
    name: 'hosts',
    group: 'Monitoring',
    description: 'Infrastructure hosts',
    columns: [
      c('name', 'text', 'Host name'),
      c('tags', json, 'Host tags'),
      c('meta', json, 'Host metadata (os, cpu, platform…)'),
      c('sources', json, 'Reporting sources (array)', 'to_jsonb(b.sources)'),
      c('first_seen_at', 'timestamp', 'First seen'),
      c('last_seen_at', 'timestamp', 'Last seen'),
      c('last_report_at', 'timestamp', 'Last agent report'),
      c('muted_until', 'timestamp', 'Muted until'),
      c('muted_reason', 'text', 'Mute reason'),
    ],
  }),

  // ---------------------------------------------------------------- on-call and incidents
  table({
    name: 'alerts',
    group: 'On-call',
    description: 'Alerts that paged services',
    columns: ALERT_COLUMNS,
    time: { column: 'created_at', defaultWindowMs: 30 * DAY },
    from: '"alerts" b LEFT JOIN "services" s ON s.id = b.service_id',
  }),
  table({ name: 'incidents', group: 'On-call', description: 'Incidents (private incidents only for the people involved)', columns: INCIDENT_COLUMNS, time: { column: 'created_at', defaultWindowMs: 30 * DAY }, build: incidentsBuild }),
  table({
    name: 'incident_services',
    group: 'On-call',
    description: 'One row per incident and affected service',
    columns: [
      c('incident_id', 'uuid', 'Incident', `${I}."id"`),
      c('incident_number', 'number', 'INC number', `${I}."number"`),
      c('service_id', 'uuid', 'Service', 's.id'),
      c('service_name', 'text', 'Service name', 's.name'),
      c('created_at', 'timestamp', 'Incident declared at', `${I}."created_at"`),
    ],
    build: incidentServicesBuild,
  }),
  table({
    name: 'services',
    group: 'On-call',
    description: 'Services that alerts page',
    columns: [
      c('id', 'uuid', 'Service id'),
      c('name', 'text', 'Name'),
      c('description', 'text', 'Description'),
      c('escalation_policy_id', 'uuid', 'Escalation policy'),
      c('escalation_policy', 'text', 'Escalation policy name', 'p.name'),
      c('maintenance_until', 'timestamp', 'In maintenance until'),
      c('created_at', 'timestamp', 'Created'),
    ],
    from: '"services" b LEFT JOIN "escalation_policies" p ON p.id = b.escalation_policy_id',
  }),
  table({
    name: 'service_catalog',
    group: 'On-call',
    description: 'Service catalog definitions: team, tier and the on-call service',
    columns: [
      c('service', 'text', 'Service name (as in telemetry)'),
      c('display_name', 'text', 'Display name'),
      c('description', 'text', 'Description'),
      c('team', 'text', 'Owning team'),
      c('tier', 'text', 'Tier'),
      c('lifecycle', 'text', 'Lifecycle'),
      c('oncall_service_id', 'uuid', 'On-call service (services.id)'),
      c('runbook_url', 'text', 'Runbook'),
      c('repo_url', 'text', 'Repository'),
      c('docs_url', 'text', 'Documentation'),
      c('chat_channel', 'text', 'Chat channel'),
      c('tags', json, 'Tags (array)'),
      c('created_at', 'timestamp', 'Created'),
      c('updated_at', 'timestamp', 'Updated'),
    ],
    from: '"service_definitions" b',
  }),
  table({
    name: 'users',
    group: 'On-call',
    description: 'Users',
    columns: [c('id', 'uuid', 'User id'), c('name', 'text', 'Name'), c('email', 'text', 'Email'), c('role', 'text', 'owner, admin, responder or viewer'), c('timezone', 'text', 'Time zone'), c('created_at', 'timestamp', 'Created')],
  }),
  table({
    name: 'schedules',
    group: 'On-call',
    description: 'On-call schedules',
    columns: [
      c('id', 'uuid', 'Schedule id'),
      c('name', 'text', 'Name'),
      c('description', 'text', 'Description'),
      c('team', 'text', 'Team'),
      c('timezone', 'text', 'Time zone'),
      c('layer_count', 'number', 'Rotation layers', 'jsonb_array_length(b.layers)'),
      c('layers', json, 'Rotation layers'),
      c('owner_ids', json, 'Owners (array)'),
      c('created_at', 'timestamp', 'Created'),
      c('updated_at', 'timestamp', 'Updated'),
    ],
  }),
  table({
    name: 'oncall_shifts',
    group: 'On-call',
    description: 'Final on-call shifts of every schedule (layers and overrides applied) in the range',
    columns: SHIFT_COLUMNS,
    time: { column: 'start_at', defaultWindowMs: 7 * DAY, defaultForwardMs: 7 * DAY },
    computed: 'oncall_shifts',
    build: computedBuild(SHIFT_COLUMNS),
  }),
  table({
    name: 'oncall_now',
    group: 'On-call',
    description: 'Who each service pages right now, per escalation level',
    columns: ONCALL_NOW_COLUMNS,
    computed: 'oncall_now',
    build: computedBuild(ONCALL_NOW_COLUMNS),
  }),
  table({
    name: 'escalation_policies',
    group: 'On-call',
    description: 'Escalation policies',
    columns: [
      c('id', 'uuid', 'Policy id'),
      c('name', 'text', 'Name'),
      c('description', 'text', 'Description'),
      c('repeat', 'number', 'Times the policy repeats'),
      c('created_at', 'timestamp', 'Created'),
    ],
  }),
  table({
    name: 'escalation_steps',
    group: 'On-call',
    description: 'Steps of escalation policies',
    columns: [
      c('policy_id', 'uuid', 'Policy'),
      c('policy_name', 'text', 'Policy name', 'p.name'),
      c('level', 'number', 'Level (1 = first)', 'b.position + 1'),
      c('delay_minutes', 'number', 'Minutes before escalating'),
      c('targets', json, "Targets: [{type: 'user'|'schedule'|'channel', id}]"),
    ],
    from: '"escalation_steps" b JOIN "escalation_policies" p ON p.id = b.policy_id',
  }),
  table({
    name: 'slos',
    group: 'On-call',
    description: 'Service level objectives',
    columns: [
      c('id', 'uuid', 'SLO id'),
      c('name', 'text', 'Name'),
      c('description', 'text', 'Description'),
      c('target', 'number', 'Target, e.g. 99.9'),
      c('window_days', 'number', 'Window in days'),
      c('service_id', 'uuid', 'Service'),
      c('monitor_ids', json, 'Monitors (array)'),
      c('burn_alert', 'bool', 'Burn-rate alerting'),
      c('created_at', 'timestamp', 'Created'),
    ],
  }),
  table({
    name: 'audit_log',
    group: 'Admin',
    description: 'Audit log of every change (admins only)',
    minRole: 'admin',
    columns: [
      c('created_at', 'timestamp', 'Time'),
      c('user_id', 'uuid', 'Actor'),
      c('action', 'text', 'Action, e.g. monitor.update'),
      c('entity_type', 'text', 'Entity type'),
      c('entity_id', 'text', 'Entity id'),
      c('meta', json, 'Details'),
      c('id', 'number', 'Entry id'),
    ],
    time: { column: 'created_at', defaultWindowMs: 30 * DAY },
  }),
];

const BY_NAME = new Map(TABLES.map((t) => [t.name, t]));

export function catalogTable(name: string): CatalogTable | undefined {
  return BY_NAME.get(name);
}

export function canSee(role: Role, t: Pick<CatalogTable, 'minRole'>): boolean {
  return !t.minRole || ROLE_RANK[role] >= ROLE_RANK[t.minRole];
}

export function visibleTables(role: Role): CatalogTable[] {
  return TABLES.filter((t) => canSee(role, t));
}

// ---------------------------------------------------------------- reference tables and views

export const USER_SCHEMAS = ['reference', 'views'] as const;
export type UserSchema = (typeof USER_SCHEMAS)[number];

export interface UserTableColumn {
  name: string;
  type: Exclude<ColType, 'interval' | 'uuid'>;
}

/** A user table: an uploaded CSV (`reference.<name>`) or a materialized view (`views.<name>`). */
export interface UserTableInfo {
  id: string;
  schema: UserSchema;
  name: string;
  description: string;
  columns: UserTableColumn[];
  rowCount: number;
}

const CAST: Record<UserTableColumn['type'], (i: number) => string> = {
  number: (i) => `(b.data->>${i})::float8`,
  text: (i) => `(b.data->>${i})`,
  bool: (i) => `(b.data->>${i})::boolean`,
  timestamp: (i) => `(b.data->>${i})::timestamptz`,
  json: (i) => `(b.data->${i})`,
};

/** Rows are stored as JSON arrays of normalized values, so each column is a typed array element. */
export function userTable(info: UserTableInfo): CatalogTable {
  const id = new Param(info.id);
  return {
    name: `${info.schema}.${info.name}`,
    group: info.schema === 'reference' ? 'Reference tables' : 'Views',
    description: info.description,
    columns: info.columns.map((col, i) => ({ name: col.name, type: col.type, desc: '', sql: CAST[col.type](i) })),
    build: (a) => q`SELECT ${a.list()} FROM "explorer_reference_rows" b WHERE b.table_id = (${id}::text)::uuid`,
  };
}
