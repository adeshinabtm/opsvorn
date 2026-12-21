// Example queries shown in the editor, and the chart settings they open with.

export type ChartKind = 'table' | 'line' | 'bar' | 'area' | 'toplist' | 'pie';

/** Editor view settings stored with a saved query (chart, axes, pivot, computed columns). */
export interface ViewSettings {
  chart?: ChartKind;
  x?: string;
  y?: string[];
  series?: string;
  stacked?: boolean;
  pivot?: { rows: string[]; cols: string[]; value: string; agg: 'sum' | 'avg' | 'count' | 'min' | 'max' } | null;
  computed?: Array<{ name: string; expr: string }>;
}

export interface ExampleQuery {
  id: string;
  group: string;
  name: string;
  description: string;
  sql: string;
  params?: Record<string, string>;
  view?: ViewSettings;
}

const sql = (s: TemplateStringsArray) => s[0]!.trim().replace(/^ {4}/gm, '');

export const EXAMPLES: ExampleQuery[] = [
  {
    id: 'error-rate-by-service',
    group: 'Logs',
    name: 'Error rate by service',
    description: 'Share of error logs per service over the selected time range.',
    sql: sql`
    SELECT service,
           count(*) AS logs,
           count_if(status IN ('error', 'critical')) AS errors,
           round(100.0 * count_if(status IN ('error', 'critical')) / count(*), 2) AS error_pct
    FROM logs
    GROUP BY service
    ORDER BY error_pct DESC`,
    view: { chart: 'bar', x: 'service', y: ['error_pct'] },
  },
  {
    id: 'errors-over-time',
    group: 'Logs',
    name: 'Errors over time',
    description: 'Error logs in 5-minute buckets, one series per service.',
    sql: sql`
    SELECT time_bucket(interval '5 minutes', ts) AS bucket, service, count(*) AS errors
    FROM logs
    WHERE status IN ('error', 'critical')
    GROUP BY bucket, service
    ORDER BY bucket`,
    view: { chart: 'line', x: 'bucket', y: ['errors'], series: 'service' },
  },
  {
    id: 'top-log-messages',
    group: 'Logs',
    name: 'Most frequent error messages',
    description: 'Group error logs by their fingerprint, with an example message.',
    sql: sql`
    SELECT fingerprint, service, count(*) AS n, min(message) AS example, max(ts) AS last_seen
    FROM logs
    WHERE status = 'error'
    GROUP BY fingerprint, service
    ORDER BY n DESC
    LIMIT 20`,
    view: { chart: 'toplist', x: 'example', y: ['n'] },
  },
  {
    id: 'endpoint-latency',
    group: 'APM',
    name: 'Endpoint latency (p50, p95, p99)',
    description: 'Latency percentiles of entry spans per service and resource.',
    sql: sql`
    SELECT service, resource, count(*) AS requests, p50(duration_ms) AS p50_ms, p95(duration_ms) AS p95_ms, p99(duration_ms) AS p99_ms
    FROM spans
    WHERE is_entry
    GROUP BY service, resource
    ORDER BY p95_ms DESC
    LIMIT 25`,
    view: { chart: 'table' },
  },
  {
    id: 'slow-traces',
    group: 'APM',
    name: 'Slowest traces with their errors',
    description: 'The slowest traces of {{service}} and how many of their spans failed.',
    sql: sql`
    SELECT trace_id, name, duration_ms, span_count, error_count, start_time
    FROM traces
    WHERE service = {{service}}
    ORDER BY duration_ms DESC
    LIMIT 50`,
    params: { service: 'checkout' },
    view: { chart: 'table' },
  },
  {
    id: 'http-status-mix',
    group: 'APM',
    name: 'HTTP status classes over time',
    description: 'Requests per status class (2xx, 4xx, 5xx) in 1-minute buckets.',
    sql: sql`
    SELECT time_bucket(interval '1 minute', start_time) AS minute,
           CASE WHEN http_status >= 500 THEN '5xx' WHEN http_status >= 400 THEN '4xx' ELSE '2xx/3xx' END AS class,
           count(*) AS requests
    FROM spans
    WHERE is_entry AND http_status IS NOT NULL
    GROUP BY minute, class
    ORDER BY minute`,
    view: { chart: 'area', x: 'minute', y: ['requests'], series: 'class', stacked: true },
  },
  {
    id: 'metric-by-host',
    group: 'Metrics',
    name: 'A metric by host',
    description: 'Average of the metric {{metric}} per host, in 1-minute buckets.',
    sql: sql`
    SELECT time_bucket(interval '1 minute', ts) AS minute, host, avg(value) AS value
    FROM metrics
    WHERE name = {{metric}}
    GROUP BY minute, host
    ORDER BY minute`,
    params: { metric: 'system.cpu.user' },
    view: { chart: 'line', x: 'minute', y: ['value'], series: 'host' },
  },
  {
    id: 'web-vitals',
    group: 'RUM',
    name: 'Core Web Vitals by route',
    description: 'p75 of LCP, INP and CLS per application route.',
    sql: sql`
    SELECT app_name, route, count(*) AS views, p75(lcp_ms) AS lcp_p75_ms, p75(inp_ms) AS inp_p75_ms, round(p75(cls), 3) AS cls_p75
    FROM rum_events
    WHERE type = 'view'
    GROUP BY app_name, route
    ORDER BY views DESC
    LIMIT 25`,
    view: { chart: 'table' },
  },
  {
    id: 'synthetic-availability',
    group: 'Synthetics',
    name: 'Monitor availability and latency',
    description: 'Uptime and p95 latency of every monitor from its check results.',
    sql: sql`
    SELECT monitor_name, monitor_type,
           round(100.0 * count_if(status = 'up') / count(*), 3) AS uptime_pct,
           p95(latency_ms) AS p95_ms,
           count(*) AS checks
    FROM monitor_results
    GROUP BY monitor_name, monitor_type
    ORDER BY uptime_pct ASC`,
    view: { chart: 'bar', x: 'monitor_name', y: ['uptime_pct'] },
  },
  {
    id: 'llm-cost-by-model',
    group: 'LLM',
    name: 'LLM cost by model',
    description: 'Calls, tokens and cost per model.',
    sql: sql`
    SELECT coalesce(model, request_model) AS model, provider,
           count(*) AS calls,
           sum(total_tokens) AS tokens,
           round(sum(cost_usd), 4) AS cost_usd,
           p95(duration_ms) AS p95_ms
    FROM llm_spans
    WHERE kind = 'llm'
    GROUP BY 1, provider
    ORDER BY cost_usd DESC`,
    view: { chart: 'pie', x: 'model', y: ['cost_usd'] },
  },
  {
    id: 'incidents-per-team',
    group: 'Incidents',
    name: 'Incidents per team, last 30 days',
    description: 'Incidents by owning team (from the service catalog) and severity.',
    sql: sql`
    SELECT coalesce(c.team, 'unowned') AS team, i.severity, count(DISTINCT i.id) AS incidents, round(avg(i.duration_seconds) / 60, 1) AS avg_minutes
    FROM incidents i
    JOIN incident_services s ON s.incident_id = i.id
    LEFT JOIN service_catalog c ON c.oncall_service_id = s.service_id
    WHERE i.created_at > now() - interval '30 days'
    GROUP BY team, i.severity
    ORDER BY incidents DESC`,
    view: { chart: 'bar', x: 'team', y: ['incidents'], series: 'severity', stacked: true },
  },
  {
    id: 'mtta-mttr',
    group: 'On-call',
    name: 'Time to acknowledge and resolve by service',
    description: 'Median and p90 minutes to acknowledge and resolve alerts.',
    sql: sql`
    SELECT service_name, count(*) AS alerts,
           round(median(ack_seconds) / 60, 1) AS mtta_min,
           round(p90(ack_seconds) / 60, 1) AS p90_tta_min,
           round(median(resolve_seconds) / 60, 1) AS mttr_min
    FROM alerts
    GROUP BY service_name
    ORDER BY alerts DESC`,
    view: { chart: 'table' },
  },
  {
    id: 'oncall-hours',
    group: 'On-call',
    name: 'On-call hours per person',
    description: 'Hours each person is on call in the selected range, per schedule.',
    sql: sql`
    SELECT user_name, schedule_name, round(sum(hours), 1) AS hours, count(*) AS shifts
    FROM oncall_shifts
    GROUP BY user_name, schedule_name
    ORDER BY hours DESC`,
    view: { chart: 'bar', x: 'user_name', y: ['hours'], series: 'schedule_name', stacked: true },
  },
  {
    id: 'error-rate-with-owner',
    group: 'On-call',
    name: 'Error rate by service with the on-call owner',
    description: 'Joins log error rates to who is on call for the service right now.',
    sql: sql`
    WITH errors AS (
      SELECT service, count(*) AS logs, count_if(status IN ('error', 'critical')) AS errors
      FROM logs
      GROUP BY service
    )
    SELECT e.service, e.errors, round(100.0 * e.errors / e.logs, 2) AS error_pct, o.user_name AS on_call, o.schedule_name
    FROM errors e
    LEFT JOIN oncall_now o ON o.service_name = e.service AND o.level = 1
    ORDER BY error_pct DESC`,
    view: { chart: 'table' },
  },
  {
    id: 'top-error-issues',
    group: 'Errors',
    name: 'Regressed and open error issues',
    description: 'Open error groups with the most events.',
    sql: sql`
    SELECT service, error_type, message, count, first_seen_at, last_seen_at, status
    FROM error_issues
    WHERE status IN ('open', 'regressed')
    ORDER BY count DESC
    LIMIT 50`,
    view: { chart: 'table' },
  },
  {
    id: 'deploy-events',
    group: 'Events',
    name: 'Deploys and changes',
    description: 'Change events (deployments, config, feature flags) per hour and service.',
    sql: sql`
    SELECT date_trunc('hour', ts) AS hour, service, count(*) AS changes, string_agg(title, '; ') AS what
    FROM events
    WHERE kind IN ('deployment', 'config', 'feature_flag', 'infrastructure')
    GROUP BY hour, service
    ORDER BY hour DESC`,
    view: { chart: 'table' },
  },
];
