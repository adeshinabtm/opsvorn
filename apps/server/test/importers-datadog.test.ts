// Datadog monitors, dashboards, powerpacks and synthetic tests turned into documents.
import { describe, expect, it } from 'vitest';
import { IMPORTED_FROM_ANNOTATION, type ImportOptions, specProblem, TODO_ANNOTATION } from '../src/gitops/importers/common';
import { importDatadog } from '../src/gitops/importers/datadog';
import { renderMonitorMessage, templateWarnings } from '../src/shared/monitorquery';
import type { Json } from './gitops-helpers';

const run = (value: unknown, opts: ImportOptions = {}) => importDatadog([{ name: 'export.json', text: JSON.stringify(value) }], opts);
type Result = ReturnType<typeof run>;
type Doc = Result['documents'][number] & { spec: Json };
const docs = (r: Result) => r.documents as Doc[];
const byName = (r: Result, name: string) => docs(r).find((d) => d.metadata.name === name)!;
const todosOf = (d: Doc) => d.metadata.annotations?.[TODO_ANNOTATION] ?? '';
const allValid = (r: Result) => {
  for (const d of r.documents) expect([d.metadata.name, specProblem(d.kind, { ...d.spec })]).toEqual([d.metadata.name, null]);
};

// As returned by GET /api/v1/monitor.
const monitors = [
  {
    id: 1001,
    name: 'High CPU on {{host.name}}',
    type: 'metric alert',
    query: 'avg(last_5m):avg:system.cpu.user{env:prod} by {host} > 90',
    message: '{{#is_alert}}CPU is {{value}}% on {{host.name}}{{/is_alert}} @slack-ops @pagerduty-checkout',
    tags: ['team:core', 'env:prod'],
    priority: 2,
    options: { thresholds: { critical: 90, warning: 80 }, notify_no_data: true, no_data_timeframe: 10, renotify_interval: 60, evaluation_delay: 60 },
  },
  {
    id: 1002,
    name: 'Checkout error logs',
    type: 'log alert',
    query: 'logs("service:checkout status:error").index("*").rollup("count").by("@http.status_code").last("10m") > 50',
    message: 'Too many checkout errors @slack-ops',
    tags: ['service:checkout'],
    options: { thresholds: { critical: 50, warning: 20 } },
  },
  {
    id: 1003,
    name: 'Checkout p95 latency',
    type: 'trace-analytics alert',
    query: 'trace-analytics("service:checkout @_top_level:1").rollup("pc95", "@duration").last("15m") > 2000000000',
    message: '@team-checkout@example.com',
    options: { thresholds: { critical: 2000000000 } },
  },
  { id: 1004, name: 'Checkout degraded', type: 'composite', query: '1001 && 1002', message: 'Checkout is degraded @slack-ops', priority: 1 },
  { id: 1005, name: 'Login journey', type: 'synthetics alert', query: 'synthetics.check("abc-def")', message: '' },
  { id: 1006, name: 'Disk anomaly', type: 'query alert', query: "avg(last_4h):anomalies(avg:system.disk.used{*}, 'basic', 2, direction='above', alert_window='last_15m') >= 1", message: '' },
  { id: 1007, name: 'Cluster has three members', type: 'metric alert', query: 'max(last_5m):sum:etcd.members{*} by {cluster} != 3', message: '' },
  { id: 1008, name: 'Nightly job result', type: 'metric alert', query: 'change(avg(last_5m),last_1d):avg:job.success{*} == 0', message: '' },
];

const monitor = (query: string, type = 'query alert', more: Json = {}): Doc => docs(run({ id: 1, name: 'It', type, query, message: '', ...more }))[0]!;

describe('Datadog monitors', () => {
  const result = run({ monitors }, { channelMap: { 'slack-ops': 'ops-slack' } });
  const doc = (name: string) => byName(result, name);

  it('converts metric, log, trace, anomaly and composite monitors', () => {
    expect(result.format).toBe('datadog');
    allValid(result);
    expect(result.documents.map((d) => d.metadata.name).sort()).toEqual(
      ['checkout-degraded', 'checkout-error-logs', 'checkout-p95-latency', 'cluster-has-three-members', 'disk-anomaly', 'high-cpu'].sort(),
    );

    const cpu = doc('high-cpu');
    expect(cpu.spec).toMatchObject({
      name: 'High CPU',
      type: 'metric',
      severity: 'high',
      renotifyMinutes: 60,
      channels: ['ops-slack'],
      tags: ['team:core', 'env:prod', 'source:datadog'],
      config: {
        queries: [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{env:prod} by {host}' }],
        window: 300,
        aggregation: 'avg',
        comparator: '>',
        thresholds: { critical: 90, warning: 80 },
        multiAlert: true,
        notifyOnWarn: true,
        noData: { action: 'alert', afterSeconds: 600 },
        evaluationDelaySeconds: 60,
      },
    });
    expect(cpu.spec.config.message).toBe('{{#is_alert}}CPU is {{value}}% on {{group.host}}{{/is_alert}}');
    expect(todosOf(cpu)).toMatch(/@pagerduty-checkout/);

    expect(doc('checkout-error-logs').spec.config).toMatchObject({
      queries: [{ source: 'logs', query: 'service:checkout status:error', groupBy: ['@http.status_code'] }],
      window: 600,
      aggregation: 'sum',
      thresholds: { critical: 50, warning: 20 },
    });
    // Datadog measures spans in nanoseconds, Opsvorn in milliseconds.
    expect(doc('checkout-p95-latency').spec).toMatchObject({
      type: 'apm',
      config: { queries: [{ source: 'spans', query: 'service:checkout', measure: { agg: 'p95', field: '@duration' } }], window: 900, thresholds: { critical: 2000 } },
    });
    expect(doc('disk-anomaly').spec.config).toMatchObject({ window: 900, detection: { mode: 'anomaly', algorithm: 'basic', deviations: 2, direction: 'above' }, thresholds: { critical: 100 } });
    expect(doc('checkout-degraded').spec).toMatchObject({
      type: 'composite',
      severity: 'critical',
      config: { monitors: [{ ref: 'a', monitor: 'high-cpu' }, { ref: 'b', monitor: 'checkout-error-logs' }], expression: 'a && b' },
    });
  });

  it('compares the distance when Datadog asked for equality', () => {
    const members = doc('cluster-has-three-members');
    expect(members.spec.config).toMatchObject({ queries: [{ query: 'abs((sum:etcd.members{*} by {cluster}) - 3)' }], comparator: '>', thresholds: { critical: 0 }, aggregation: 'max' });
    expect(todosOf(members)).toMatch(/distance to 3/);
    expect(monitor('avg(last_5m):avg:db.up{*} == 0').spec.config).toMatchObject({ queries: [{ query: 'abs(avg:db.up{*})' }], comparator: '<=', thresholds: { critical: 0 } });
  });

  it('skips what it cannot express, with the original query', () => {
    const skipped = result.skipped.map((s) => s.message).join('\n');
    expect(skipped).toMatch(/Login journey.*synthetic test.*synthetics\.check/);
    expect(skipped).toMatch(/Nightly job result.*"==".*change\(avg/);
    expect(result.secrets).toEqual([]);
  });

  it('rewrites the parts of the metric language that differ', () => {
    const query = (q: string) => monitor(`avg(last_5m):${q} > 1`).spec.config.queries[0].query;
    expect(query('avg:pods.ready{phase:failed or phase:unknown} by {pod}')).toBe('avg:pods.ready{phase:failed or phase:unknown} by {pod}');
    expect(query('sum:requests{*}.as_rate().rollup(60)')).toMatch(/^sum:requests\{\*\}\.as_rate\(\)\.rollup\((?:avg|sum), 60\)$/);
    expect(query('avg:cache.hits{!env:} by {host}.fill(0)')).toBe('avg:cache.hits{env:*} by {host}.fill(zero)');
    expect(query("rate(avg:net.bytes{*})")).toBe('per_second(avg:net.bytes{*})');
    expect(monitor('min(current_1h):avg:batch.age{*} > 60').spec.config.window).toBe(3600);
    expect(monitor('avg(last_5m):sum:trace.http.request.errors{service:web}.as_count() / sum:trace.http.request.hits{service:web}.as_count() > 0.1').spec.config.queries).toHaveLength(1);
  });

  it('converts service checks, events and searches grouped by several fields', () => {
    const check = monitor('"postgres.can_connect".over("env:prod").exclude("host:old").by("host","port").last(9).count_by_status()', 'service check', { options: { thresholds: { critical: 8 } } });
    expect(check.spec.config).toMatchObject({
      queries: [{ query: 'min:postgres.can_connect.status{env:prod,!host:old} by {host,port}' }],
      window: 120,
      comparator: '>=',
      thresholds: { critical: 2, warning: 1 },
      multiAlert: true,
    });
    const events = monitor('events("source:kubernetes status:error").rollup("count").by("kube_cluster_name").last("1h") > 3', 'event-v2 alert');
    expect(events.spec).toMatchObject({ type: 'event', config: { queries: [{ source: 'events', groupBy: ['kube_cluster_name'] }], window: 3600 } });
    const logs = monitor('logs("status:error").index("main").rollup("cardinality", "@usr.id").by("service,@http.method,@region,@zone").last("5m") > 10', 'log alert');
    expect(logs.spec.config.queries[0]).toMatchObject({ groupBy: ['service', '@http.method', '@region'], measure: { agg: 'cardinality', field: '@usr.id' } });
    expect(todosOf(logs)).toMatch(/at most 3 fields: @zone left out/);
    expect(todosOf(logs)).toMatch(/log index\(es\) main/);
  });

  it('keeps conditional parts of a message and names what has no equivalent', () => {
    const { spec, metadata } = monitor('avg(last_5m):avg:system.load.1{*} by {host,env} > 4', 'query alert', {
      message: [
        '{{#is_alert}}Load is {{eval "round(value, 2)"}} on {{host.name}} ({{env}}){{/is_alert}}',
        '{{^is_recovery}}Runbook: https://runbooks.example.com/load{{/is_recovery}}',
        '{{#is_alert_recovery}}Back to normal{{/is_alert_recovery}}{{#is_warning_recovery}}Calm again{{/is_warning_recovery}}',
        '{{#is_match "env.name" "prod"}}Production is affected{{/is_match}}',
        'Since {{eval "first_triggered_at_epoch-60"}}',
      ].join('\n'),
    });
    const text = (state: 'alert' | 'recovery', env: string) =>
      renderMonitorMessage(spec.config.message, { state, values: { value: '7.13', 'monitor.name': 'It' }, tags: { host: 'web-1', env } });
    expect(text('alert', 'production')).toBe('Load is 7.13 on web-1 (production)\nRunbook: https://runbooks.example.com/load\n\nProduction is affected\nSince');
    expect(text('recovery', 'staging')).toBe('Back to normal\n\nSince');
    expect(templateWarnings(spec.config.message)).toEqual([]);
    expect(metadata.annotations?.[TODO_ANNOTATION]).toMatch(/does not support: \{\{eval "first_triggered_at_epoch-60"\}\}/);
  });

  it('accepts one monitor, a list and what the API wraps them in', () => {
    expect(run(monitors[1]).counts).toEqual({ Monitor: 1 });
    expect(run(monitors.slice(0, 2)).counts).toEqual({ Monitor: 2 });
    expect(run({ data: monitors.slice(0, 2) }).counts).toEqual({ Monitor: 2 });
  });
});

const metricQuery = (query: string, more: Json = {}) => ({ response_format: 'timeseries', queries: [{ name: 'query1', data_source: 'metrics', query }], formulas: [{ formula: 'query1' }], ...more });

const dashboard = {
  id: 'abc-def-ghi',
  title: 'Checkout',
  description: 'Orders and payments',
  layout_type: 'ordered',
  reflow_type: 'fixed',
  tags: ['team:payments'],
  template_variables: [{ name: 'env', prefix: 'env', default: 'prod', available_values: ['prod', 'staging'] }],
  widgets: [
    {
      id: 1,
      layout: { x: 0, y: 0, width: 6, height: 3 },
      definition: {
        type: 'timeseries',
        title: 'Requests by service',
        requests: [{ ...metricQuery('sum:http.requests{$env} by {service}.as_rate()'), display_type: 'bars', style: { palette: 'dog_classic' } }],
        markers: [{ value: 'y = 100', display_type: 'error dashed', label: 'limit' }],
        yaxis: { min: '0' },
      },
    },
    {
      id: 2,
      layout: { x: 6, y: 0, width: 3, height: 3 },
      definition: {
        type: 'query_value',
        title: 'Error rate',
        precision: 2,
        custom_unit: '%',
        requests: [
          {
            response_format: 'scalar',
            queries: [
              { name: 'errors', data_source: 'metrics', query: 'sum:http.errors{$env}.as_count()', aggregator: 'sum' },
              { name: 'all', data_source: 'metrics', query: 'sum:http.requests{$env}.as_count()', aggregator: 'sum' },
            ],
            formulas: [{ formula: '100 * errors / all' }],
            conditional_formats: [{ comparator: '>', value: 5, palette: 'white_on_red' }, { comparator: '<=', value: 5, palette: 'white_on_green' }],
          },
        ],
      },
    },
    {
      id: 3,
      layout: { x: 9, y: 0, width: 3, height: 3 },
      definition: {
        type: 'toplist',
        title: 'Slowest endpoints',
        requests: [
          {
            response_format: 'scalar',
            queries: [
              {
                name: 'q',
                data_source: 'spans',
                search: { query: 'service:checkout $env' },
                compute: { aggregation: 'pc95', metric: '@duration' },
                group_by: [{ facet: 'resource_name', limit: 5, sort: { aggregation: 'pc95', metric: '@duration', order: 'desc' } }],
              },
            ],
            formulas: [{ formula: 'q', limit: { count: 5, order: 'desc' } }],
          },
        ],
      },
    },
    {
      id: 4,
      layout: { x: 0, y: 3, width: 12, height: 5 },
      definition: {
        type: 'group',
        title: 'Database',
        background_color: 'vivid_blue',
        widgets: [
          { id: 5, layout: { x: 0, y: 0, width: 6, height: 2 }, definition: { type: 'note', content: 'Owned by **data**', background_color: 'yellow' } },
          {
            id: 6,
            layout: { x: 6, y: 0, width: 6, height: 2 },
            definition: { type: 'query_table', title: 'Hosts', requests: [{ response_format: 'scalar', queries: [{ name: 'q', data_source: 'metrics', query: 'avg:postgresql.connections{*} by {host}', aggregator: 'avg' }], formulas: [{ formula: 'q', alias: 'Connections' }] }] },
          },
        ],
      },
    },
    { id: 7, layout: { x: 0, y: 8, width: 6, height: 3 }, definition: { type: 'log_stream', title: 'Errors', query: 'service:checkout status:error', columns: ['core_host', 'core_service', '@http.url'] } },
    { id: 8, layout: { x: 6, y: 8, width: 6, height: 3 }, definition: { type: 'alert_graph', title: 'CPU monitor', alert_id: '1001', viz_type: 'timeseries' } },
    { id: 9, layout: { x: 0, y: 11, width: 6, height: 3 }, definition: { type: 'timeseries', title: 'Spend', requests: [{ response_format: 'timeseries', queries: [{ name: 'c', data_source: 'cloud_cost', query: 'sum:aws.cost.amortized{*}' }], formulas: [{ formula: 'c' }] }] } },
    { id: 10, layout: { x: 6, y: 11, width: 6, height: 3 }, definition: { type: 'powerpack', title: 'Shared', powerpack_id: 'pp-1', template_variables: { controlled_externally: [{ name: 'env', prefix: 'env', values: [] }], controlled_by_powerpack: [{ name: 'role', prefix: 'role', values: ['db'] }] } } },
  ],
};

const powerpack = {
  data: {
    id: 'pp-1',
    type: 'powerpack',
    attributes: {
      name: 'Host basics',
      description: 'CPU of a host',
      template_variables: [{ name: 'env', prefix: 'env', defaults: ['*'] }, { name: 'role', prefix: 'role', defaults: ['web'] }],
      group_widget: {
        definition: {
          type: 'group',
          title: 'Host basics',
          layout_type: 'ordered',
          widgets: [{ layout: { x: 0, y: 0, width: 12, height: 2 }, definition: { type: 'timeseries', title: 'CPU', requests: [metricQuery('avg:system.cpu.user{$env,$role} by {host}')] } }],
        },
      },
    },
  },
};

describe('Datadog dashboards', () => {
  const result = importDatadog([
    { name: 'dashboard.json', text: JSON.stringify(dashboard) },
    { name: 'powerpack.json', text: JSON.stringify(powerpack) },
    { name: 'monitors.json', text: JSON.stringify(monitors.slice(0, 1)) },
  ]);
  const checkout = byName(result, 'checkout');
  const widget = (title: string): Json => {
    const all = (list: Json[]): Json[] => list.flatMap((w) => [w, ...all(w.options.widgets ?? [])]);
    return all(checkout.spec.widgets).find((w) => w.title === title)!;
  };

  it('keeps the title, variables and arrangement', () => {
    allValid(result);
    expect(checkout.metadata.annotations?.[IMPORTED_FROM_ANNOTATION]).toBe('datadog:dashboard:abc-def-ghi');
    expect(checkout.spec).toMatchObject({ title: 'Checkout', description: 'Orders and payments', variables: [{ name: 'env', tag: 'env', default: 'prod' }] });
    expect(checkout.spec.tags).toEqual(expect.arrayContaining(['team:payments']));
    expect([widget('Requests by service'), widget('Error rate'), widget('Slowest endpoints')].map((w) => [w.layout.x, w.layout.y, w.layout.w])).toEqual([[0, 0, 6], [6, 0, 3], [9, 0, 3]]);
  });

  it('converts graphs, single values, lists and tables with their settings', () => {
    expect(widget('Requests by service')).toMatchObject({
      type: 'timeseries',
      options: { queries: [{ source: 'metrics', query: 'sum:http.requests{env:$env} by {service}.as_rate()' }], display: 'bars', yMin: 0, markers: [{ value: 100, label: 'limit', color: 'red' }] },
    });
    expect(widget('Error rate')).toMatchObject({
      type: 'query_value',
      options: { formulas: [{ formula: '100 * a / b' }], reducer: 'sum', precision: 2, unit: '%', conditionalFormats: [{ comparator: '>', value: 5, color: 'red' }, { comparator: '<=', value: 5, color: 'green' }] },
    });
    expect(widget('Slowest endpoints')).toMatchObject({
      type: 'toplist',
      options: { queries: [{ source: 'spans', query: 'service:checkout env:$env', measure: { agg: 'p95', field: '@duration' }, groupBy: ['resource_name'] }], limit: 5 },
    });
    expect(widget('Hosts')).toMatchObject({ type: 'table', options: { queries: [{ query: 'avg:postgresql.connections{*} by {host}' }] } });
    expect(widget('Errors')).toMatchObject({ type: 'log_stream', options: { query: 'service:checkout status:error', columns: expect.arrayContaining(['host', 'service', '@http.url']) } });
  });

  it('keeps groups and notes, and draws monitors that were imported with it', () => {
    const group = widget('Database');
    expect(group).toMatchObject({ type: 'group', options: { color: 'blue' } });
    expect(group.options.widgets.map((w: Json) => w.type)).toEqual(['note', 'table']);
    expect(group.options.widgets[0].options).toMatchObject({ text: 'Owned by **data**', color: 'yellow' });
    expect(widget('CPU monitor')).toMatchObject({ type: 'timeseries', options: { queries: [{ query: 'avg:system.cpu.user{env:prod} by {host}' }] } });
  });

  it('puts a note where a graph has no equivalent and says so', () => {
    expect(widget('Spend')).toMatchObject({ type: 'note' });
    expect(widget('Spend').options.text).toContain('sum:aws.cost.amortized{*}');
    expect(todosOf(checkout)).toMatch(/cloud cost/);
  });

  it('imports powerpacks once and shows them on dashboards', () => {
    const pack = docs(result).find((d) => d.kind === 'Powerpack')!;
    expect(pack.metadata).toMatchObject({ name: 'host-basics', annotations: { [IMPORTED_FROM_ANNOTATION]: 'datadog:powerpack:pp-1' } });
    expect(pack.spec).toMatchObject({
      name: 'Host basics',
      description: 'CPU of a host',
      variables: [{ name: 'env', tag: 'env', metric: 'system.cpu.user', default: '*' }, { name: 'role', tag: 'role', default: 'web' }],
      widgets: [{ type: 'timeseries', options: { queries: [{ query: 'avg:system.cpu.user{env:$env,role:$role} by {host}' }] } }],
    });
    expect(widget('Shared')).toMatchObject({ type: 'group', options: { powerpack: 'host-basics', values: { env: '$env', role: 'db' } } });
    expect(result.documents.indexOf(pack)).toBeLessThan(result.documents.indexOf(checkout));
  });

  it('keeps a variable that only a powerpack uses, and copies powerpacks that are too large', () => {
    const [pack, small] = docs(run({ data: [powerpack.data, { title: 'Hosts', layout_type: 'ordered', template_variables: dashboard.template_variables, widgets: [dashboard.widgets[7]] }] }));
    expect(pack!.kind).toBe('Powerpack');
    expect(small!.spec.variables).toEqual([{ name: 'env', tag: 'env', source: 'metrics', metric: 'system.cpu.user', default: 'prod' }]);

    const widgets = Array.from({ length: 41 }, (_, i) => ({ definition: { type: 'note', content: `Note ${i}` } }));
    const large = { ...powerpack.data, attributes: { ...powerpack.data.attributes, group_widget: { definition: { type: 'group', title: 'Many', widgets } } } };
    const copied = run({ data: [large, { title: 'Hosts', layout_type: 'ordered', widgets: [dashboard.widgets[7]] }] });
    allValid(copied);
    expect(copied.counts).toEqual({ Dashboard: 1 });
    expect(docs(copied)[0]!.spec.widgets[0].options.widgets).toHaveLength(41);
    expect(copied.skipped.map((s) => s.message).join()).toMatch(/copies/);
  });

  it('shows requests per second from traces', () => {
    const { documents } = importDatadog([{ text: JSON.stringify({ title: 'Traffic', layout_type: 'ordered', widgets: [{ definition: { type: 'timeseries', title: 'Requests', requests: [{ q: 'sum:trace.http.request.hits{service:web} by {resource_name}.as_rate()' }] } }] }) }]);
    const [widget] = (documents[0]!.spec as { widgets: Array<{ options: object }> }).widgets;
    expect(widget!.options).toMatchObject({ queries: [{ source: 'spans', query: 'operation_name:http.request service:web', groupBy: ['resource_name'] }], formulas: [{ formula: 'per_second(a)' }] });
  });

  it('reads the older request format', () => {
    const older = run({
      title: 'Old',
      layout_type: 'free',
      widgets: [
        { layout: { x: 0, y: 0, width: 47, height: 15 }, definition: { type: 'timeseries', title: 'Load', requests: [{ q: 'avg:system.load.1{*} by {host}, avg:system.load.5{*}', display_type: 'line' }] } },
        { layout: { x: 48, y: 0, width: 47, height: 15 }, definition: { type: 'toplist', title: 'Log errors', requests: [{ log_query: { index: '*', search: { query: 'status:error' }, compute: { aggregation: 'count' }, group_by: [{ facet: 'service', limit: 10 }] } }] } },
      ],
    });
    allValid(older);
    const [load, errors] = docs(older)[0]!.spec.widgets;
    expect(load.options.queries.map((q: Json) => q.query)).toEqual(['avg:system.load.1{*} by {host}', 'avg:system.load.5{*}']);
    expect(errors.options.queries[0]).toMatchObject({ source: 'logs', query: 'status:error', groupBy: ['service'] });
    expect(errors.layout.x).toBeGreaterThanOrEqual(5);
  });
});

const test = (more: Json, config: Json, options: Json = {}): Json => ({
  public_id: 'aaa-bbb-ccc',
  name: 'Checkout is up',
  type: 'api',
  subtype: 'http',
  status: 'live',
  message: 'Checkout is down @slack-ops',
  tags: ['env:prod'],
  locations: ['aws:eu-central-1'],
  options: { tick_every: 60, retry: { count: 2, interval: 5000 }, ...options },
  config,
  ...more,
});
const only = (t: Json, opts: ImportOptions = {}): { doc: Doc; result: Result } => {
  const result = run({ tests: [t] }, opts);
  allValid(result);
  return { doc: docs(result)[0]!, result };
};

describe('Datadog synthetic tests', () => {
  it('turns a plain HTTP test into an uptime monitor and keeps credentials out of the file', () => {
    const { doc, result } = only(
      test({}, {
        request: { method: 'POST', url: 'https://shop.example.com/health', headers: { 'X-Api-Key': 'k-123456', Accept: 'application/json' }, body: '{"probe":true}', timeout: 20, basicAuth: { type: 'web', username: 'probe', password: 'hunter2' } },
        assertions: [
          { type: 'statusCode', operator: 'is', target: 200 },
          { type: 'responseTime', operator: 'lessThan', target: 1500 },
          { type: 'header', property: 'content-type', operator: 'contains', target: 'json' },
          { type: 'body', operator: 'validatesJSONPath', target: { jsonPath: '$.status', operator: 'is', targetValue: 'ok' } },
        ],
      }),
      { channelMap: { 'slack-ops': 'ops-slack' } },
    );
    expect(doc.spec).toMatchObject({
      name: 'Checkout is up',
      type: 'http',
      description: 'Checkout is down',
      intervalSeconds: 60,
      failureThreshold: 3,
      retryIntervalSeconds: 5,
      timeoutMs: 20_000,
      channels: ['ops-slack'],
      tags: ['env:prod', 'source:datadog'],
      config: {
        url: 'https://shop.example.com/health',
        method: 'POST',
        expectedStatus: '200',
        headers: { Accept: 'application/json' },
        basicAuth: { username: 'probe' },
        assertions: [
          { source: 'latency', operator: 'lt', target: 1500 },
          { source: 'header', property: 'content-type', operator: 'contains', target: 'json' },
          { source: 'json', property: '$.status', operator: 'eq', target: 'ok' },
        ],
      },
    });
    expect(result.yaml).not.toMatch(/hunter2|k-123456/);
    expect(JSON.stringify(result.secrets)).toMatch(/hunter2/);
    expect(doc.spec.config.basicAuth.password.secretRef).toMatchObject({ name: expect.any(String), key: expect.any(String) });
  });

  it('turns a multistep test into an API test that hands values on', () => {
    const { doc } = only(
      test({ subtype: 'multi', name: 'Order journey' }, {
        configVariables: [{ type: 'text', name: 'BASE', pattern: 'https://api.example.com' }, { type: 'text', name: 'PASSWORD', pattern: 's3cret', secure: true }, { type: 'global', id: 'x', name: 'TENANT' }],
        steps: [
          {
            name: 'Sign in',
            subtype: 'http',
            request: { method: 'POST', url: '{{ BASE }}/login', body: '{"password":"{{ PASSWORD }}"}' },
            assertions: [{ type: 'statusCode', operator: 'is', target: 200 }],
            extractedValues: [{ name: 'TOKEN', type: 'http_body', parser: { type: 'json_path', value: '$.token' }, secure: true }],
            retry: { count: 1, interval: 1000 },
          },
          { name: 'Pause', subtype: 'wait', value: 2 },
          { name: 'Orders', subtype: 'http', allowFailure: true, isCritical: true, request: { method: 'GET', url: '{{ BASE }}/orders', headers: { Authorization: 'Bearer {{ TOKEN }}' }, query: { limit: '5' } }, assertions: [{ type: 'body', operator: 'contains', target: 'items' }] },
        ],
      }),
    );
    expect(doc.spec).toMatchObject({
      type: 'api',
      config: {
        variables: { BASE: 'https://api.example.com', PASSWORD: { secretRef: expect.anything() } },
        steps: [
          {
            name: 'Sign in',
            method: 'POST',
            url: '{{BASE}}/login',
            bodyType: 'json',
            body: '{"password":"{{PASSWORD}}"}',
            assertions: [{ source: 'status', operator: 'eq', target: 200 }],
            extract: [{ name: 'TOKEN', source: 'json', path: '$.token', secure: true }],
            retry: { count: 1, intervalMs: 1000 },
          },
          { kind: 'wait', waitMs: 2000 },
          { name: 'Orders', url: '{{BASE}}/orders', headers: { Authorization: 'Bearer {{TOKEN}}' }, query: { limit: '5' }, continueOnFailure: true, critical: true, assertions: [{ source: 'body', operator: 'contains', target: 'items' }] },
        ],
      },
    });
    expect(todosOf(doc)).toMatch(/Create the variable TENANT/);
  });

  it('converts certificate, DNS, TCP and ping tests', () => {
    const config = (subtype: string, request: Json, assertions: Json[]) => {
      const { doc } = only(test({ subtype }, { request, assertions }));
      return { type: doc.spec.type, config: doc.spec.config };
    };
    expect(config('ssl', { host: 'shop.example.com', port: 443 }, [{ type: 'certificate', operator: 'isInMoreThan', target: 21 }])).toEqual({ type: 'tls', config: { host: 'shop.example.com', port: 443, minDaysRemaining: 21 } });
    expect(config('dns', { host: 'shop.example.com', dnsServer: '1.1.1.1' }, [{ type: 'recordSome', property: 'A', operator: 'is', target: '203.0.113.7' }])).toEqual({
      type: 'dns',
      config: { hostname: 'shop.example.com', recordType: 'A', resolver: '1.1.1.1', expected: '203.0.113.7' },
    });
    expect(config('tcp', { host: 'db.example.com', port: 5432 }, [{ type: 'connection', operator: 'is', target: 'established' }])).toEqual({ type: 'tcp', config: { host: 'db.example.com', port: 5432 } });
    expect(config('icmp', { host: 'gw.example.com', numberOfPackets: 4 }, [{ type: 'packetLossPercentage', operator: 'lessThanOrEqual', target: 0.25 }])).toEqual({ type: 'ping', config: { host: 'gw.example.com', count: 4, maxPacketLossPercent: 25 } });
  });

  it('opens the page of a browser test and lists the steps to record again', () => {
    const { doc } = only(test({ type: 'browser', subtype: undefined, status: 'paused', steps: [{ name: 'Click "Buy"', type: 'click' }, { name: 'Pay', type: 'click' }] }, { request: { method: 'GET', url: 'https://shop.example.com' }, assertions: [] }));
    expect(doc.spec).toMatchObject({ type: 'browser', enabled: false, config: { steps: [{ action: 'goto', value: 'https://shop.example.com' }] } });
    expect(todosOf(doc)).toMatch(/record the steps again.*Click "Buy"; Pay/);
  });

  it('skips tests without an equivalent', () => {
    const result = run({ tests: [test({ subtype: 'grpc' }, { request: { host: 'x', port: 1 }, assertions: [] }), test({ type: 'mobile' }, {})] });
    expect(result.documents).toEqual([]);
    expect(result.skipped.map((s) => s.message).join('\n')).toMatch(/grpc tests can't be converted[\s\S]*"mobile" test/);
  });
});

describe('Datadog files', () => {
  it('names files it cannot use without giving up on the others', () => {
    const result = importDatadog([
      { name: 'broken.json', text: '{"monitors": [' },
      { name: 'other.json', text: '{"nope": true}' },
      { name: 'list.json', text: JSON.stringify({ dashboard_lists: [], dashboards: [{ id: 'a', title: 'Only listed' }] }) },
      { name: 'good.json', text: JSON.stringify(monitors[0]) },
    ]);
    expect(result.counts).toEqual({ Monitor: 1 });
    expect(result.skipped.map((s) => [s.name, s.message])).toEqual([
      ['broken.json', expect.stringMatching(/can't be read as JSON/)],
      ['other.json', expect.stringMatching(/No monitors, dashboards or synthetic tests/)],
      [undefined, expect.stringMatching(/list of dashboards without their widgets/)],
    ]);
  });
});
