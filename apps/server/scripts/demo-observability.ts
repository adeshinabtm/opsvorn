// Query monitors and dashboards over the demo shop's telemetry (see demo-telemetry.ts), so `pnpm demo`
// shows the whole loop: metrics, logs, traces and error issues are evaluated by monitors that page
// the same services, escalation policies and on-call schedules as the uptime checks.
//
// What the story makes them do (see storyFor in demo-shop.ts):
//   - Stripe started timing out 34 minutes before the demo starts: the payments error rate, the
//     payment error logs, failed orders and the composite alert, plus a new error issue.
//   - checkout 2.15.0 shipped three hours earlier: checkout latency is up, below the page.
//   - Search has been slowing down for six hours: a warning that has not paged anyone yet.
//   - order-worker leaks memory and is OOM-killed every 2 h 10 min (last time 47 minutes before the
//     start): the restart alert is open, and the heap and consumer-lag monitors fire again later.
import { ALL_VALUES, buildWidgets, DASHBOARD_PRESETS, type DashboardInput } from '../src/shared/dashboards';

type Json = Record<string, any>;
export type DemoApi = <T = Json>(method: string, url: string, body?: unknown) => Promise<T>;

const RUNBOOKS = 'https://runbooks.example.com';

export async function seedObservability(api: DemoApi): Promise<{ monitors: number; dashboards: number }> {
  const services = await api<Json[]>('GET', '/services');
  const service = (name: string): string => {
    const found = services.find((s) => s.name === name);
    if (!found) throw new Error(`The demo service "${name}" is missing`);
    return found.id;
  };
  const storefront = service('Storefront');
  const checkout = service('Checkout');
  const payments = service('Payments');
  const search = service('Search');
  const infra = service('Infrastructure');
  const ai = service('AI assistants');

  let count = 0;
  const monitor = async (body: Json): Promise<Json> => {
    count++;
    return api('POST', '/monitors', { intervalSeconds: 60, autoResolve: true, ...body });
  };
  const metric = (query: string) => [{ name: 'a', source: 'metrics', query }];

  // ---------------------------------------------------------------- payments and checkout

  const paymentErrors = await monitor({
    type: 'apm',
    name: 'Payments error rate',
    description: 'Share of requests to the payments service that fail (APM entry spans).',
    serviceId: payments,
    severity: 'critical',
    tags: ['team:payments', 'apm', 'prod'],
    runbookUrl: `${RUNBOOKS}/payments-errors`,
    config: {
      queries: [{ name: 'a', source: 'spans', query: 'service:payments env:prod', measure: { agg: 'error_rate' }, entryOnly: true }],
      window: 300,
      aggregation: 'overall',
      thresholds: { critical: 5, warning: 2 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}{{value}}% of payments requests failed over the last {{window}} (critical above {{threshold}}%). Check the card processor status and the "stripe charge failed" logs.{{/is_alert}}' +
        '{{#is_warning}}Payments errors are at {{value}}% (warning above {{warn_threshold}}%).{{/is_warning}}' +
        '{{#is_recovery}}Payments errors are back to {{value}}%.{{/is_recovery}}\n\n{{monitor.url}}',
    },
  });
  await monitor({
    type: 'log',
    name: 'Stripe charge failures in logs',
    description: 'Error logs from the payments service.',
    serviceId: payments,
    severity: 'high',
    tags: ['team:payments', 'logs', 'prod'],
    runbookUrl: `${RUNBOOKS}/payments-errors`,
    config: {
      queries: [{ name: 'a', source: 'logs', query: 'service:payments status:error', measure: { agg: 'count' } }],
      window: 600,
      aggregation: 'sum',
      thresholds: { critical: 10, warning: 3 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}payments logged {{value}} errors in the last {{window}}.{{/is_alert}}{{#is_warning}}payments logged {{value}} errors in the last {{window}}.{{/is_warning}}' +
        '{{#is_recovery}}Payment errors are back to {{value}} in {{window}}.{{/is_recovery}}',
    },
  });
  const failedOrders = await monitor({
    type: 'metric',
    name: 'Failed orders',
    description: 'Checkouts that failed on our side, by reason (OpenTelemetry business metric acme.orders.failed). Card declines and insufficient funds are the customer\'s, so they don\'t page.',
    serviceId: checkout,
    severity: 'high',
    tags: ['team:checkout', 'business', 'prod'],
    config: {
      queries: metric('sum:acme.orders.failed{env:prod,!reason:card_declined,!reason:insufficient_funds} by {reason}.as_count()'),
      window: 600,
      aggregation: 'sum',
      thresholds: { critical: 10, warning: 5 },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}{{value}} orders failed with {{group.reason}} in the last {{window}}.{{/is_alert}}{{#is_warning}}{{value}} orders failed with {{group.reason}} in the last {{window}}.{{/is_warning}}' +
        '{{#is_recovery}}Orders failing with {{group.reason}} are back to {{value}}.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'composite',
    name: 'Checkout revenue at risk',
    description: 'Payments are failing and orders are being lost at the same time.',
    serviceId: checkout,
    severity: 'critical',
    tags: ['team:checkout', 'team:payments', 'prod'],
    runbookUrl: `${RUNBOOKS}/checkout-revenue`,
    config: {
      monitors: [
        { ref: 'a', monitorId: paymentErrors.id },
        { ref: 'b', monitorId: failedOrders.id },
      ],
      expression: 'a && b',
      message: 'Payments are failing and customers are losing orders. Consider switching card processors (feature flag payments.processor) while payments investigates.',
    },
  });
  await monitor({
    type: 'apm',
    name: 'Checkout p95 latency',
    description: '95th percentile latency of checkout requests (APM entry spans).',
    serviceId: checkout,
    severity: 'high',
    tags: ['team:checkout', 'apm', 'prod'],
    config: {
      queries: [{ name: 'a', source: 'spans', query: 'service:checkout env:prod', measure: { agg: 'p95', field: '@duration' }, entryOnly: true }],
      window: 300,
      aggregation: 'overall',
      thresholds: { critical: 1500, warning: 500 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}Checkout p95 latency is {{value}} ms (critical above {{threshold}} ms).{{/is_alert}}{{#is_warning}}Checkout p95 latency is {{value}} ms, above the {{warn_threshold}} ms warning. The trace waterfall shows which downstream call is slow.{{/is_warning}}' +
        '{{#is_recovery}}Checkout latency is back to {{value}} ms.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'error_tracking',
    name: 'New errors in checkout',
    description: 'Any error issue first seen in checkout in the last hour.',
    serviceId: storefront,
    severity: 'high',
    tags: ['errors', 'prod'],
    config: {
      query: 'service:checkout env:prod',
      trigger: 'new_issue',
      window: 3600,
      message:
        '{{#is_alert}}New error in {{group.service}}: "{{group}}", seen {{value}} times in the last {{window}}.{{/is_alert}}{{#is_recovery}}"{{group}}" in {{group.service}} is no longer a new issue.{{/is_recovery}}\n\n{{monitor.url}}',
    },
  });

  // ---------------------------------------------------------------- search

  await monitor({
    type: 'apm',
    name: 'Search p95 latency',
    description: '95th percentile latency of search requests.',
    serviceId: search,
    severity: 'high',
    tags: ['team:search', 'apm', 'prod'],
    config: {
      queries: [{ name: 'a', source: 'spans', query: 'service:search env:prod', measure: { agg: 'p95', field: '@duration' }, entryOnly: true }],
      window: 600,
      aggregation: 'overall',
      thresholds: { critical: 1000, warning: 150 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}Search p95 latency is {{value}} ms.{{/is_alert}}{{#is_warning}}Search p95 latency has crept up to {{value}} ms (warning above {{warn_threshold}} ms). Elasticsearch query time is a good place to start.{{/is_warning}}' +
        '{{#is_recovery}}Search latency is back to {{value}} ms.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Anomalous request volume',
    description: 'Requests per service compared with the same minutes in previous hours (OpenTelemetry HTTP server metrics).',
    serviceId: storefront,
    severity: 'warning',
    tags: ['traffic', 'prod'],
    config: {
      queries: metric('count:http.server.request.duration{env:prod} by {service}'),
      window: 900,
      thresholds: { critical: 50 },
      detection: { mode: 'anomaly', algorithm: 'robust', deviations: 3, seasonality: 'hourly', direction: 'both' },
      multiAlert: true,
      message:
        '{{#is_alert}}Traffic for {{group.service}} has left its usual range: {{value}} of the last {{window}} was outside the band.{{/is_alert}}{{#is_recovery}}Traffic for {{group.service}} is back to normal.{{/is_recovery}}',
    },
  });

  // ---------------------------------------------------------------- infrastructure

  await monitor({
    type: 'metric',
    name: 'Host CPU',
    description: 'User CPU per host, from the Datadog Agent.',
    serviceId: infra,
    severity: 'high',
    tags: ['team:platform', 'hosts', 'prod'],
    runbookUrl: `${RUNBOOKS}/high-cpu`,
    config: {
      queries: metric('avg:system.cpu.user{env:prod} by {host}'),
      window: 300,
      aggregation: 'avg',
      thresholds: { critical: 90, warning: 75 },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}CPU on {{group.host}} has averaged {{value}}% over the last {{window}}.{{/is_alert}}{{#is_warning}}CPU on {{group.host}} is {{value}}%.{{/is_warning}}{{#is_recovery}}CPU on {{group.host}} is back to {{value}}%.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Postgres connection pool',
    description: 'Share of max_connections in use on each Postgres server.',
    serviceId: infra,
    severity: 'high',
    tags: ['team:platform', 'postgres', 'prod'],
    config: {
      queries: [{ name: 'a', source: 'metrics', query: 'max:postgresql.percent_usage_connections{env:prod} by {host}' }],
      formula: 'a * 100',
      window: 300,
      aggregation: 'max',
      thresholds: { critical: 90, warning: 75 },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}{{group.host}} is using {{value}}% of its connections.{{/is_alert}}{{#is_warning}}{{group.host}} is using {{value}}% of its connections.{{/is_warning}}{{#is_recovery}}Connections on {{group.host}} are back to {{value}}%.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Disk will fill',
    description: 'Disk use forecast a day ahead, from the last day of data.',
    intervalSeconds: 300,
    serviceId: infra,
    severity: 'high',
    tags: ['team:platform', 'hosts', 'prod'],
    config: {
      queries: metric('max:system.disk.in_use{env:prod} by {host,device}'),
      formula: 'a * 100',
      window: 900,
      aggregation: 'max',
      thresholds: { critical: 95, warning: 85 },
      detection: { mode: 'forecast', lookbackSeconds: 86_400, horizonSeconds: 86_400 },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}{{group.device}} on {{group.host}} is forecast to reach {{value}}% within a day.{{/is_alert}}{{#is_warning}}{{group.device}} on {{group.host}} is forecast to reach {{value}}% within a day.{{/is_warning}}' +
        '{{#is_recovery}}The disk forecast for {{group.device}} on {{group.host}} is back to {{value}}%.{{/is_recovery}}',
    },
  });

  // ---------------------------------------------------------------- order-worker (memory leak)

  await monitor({
    type: 'metric',
    name: 'order-worker restarted',
    description: 'Container restarts of order-worker pods in the last hour (Kubernetes, from the Datadog Agent).',
    serviceId: checkout,
    severity: 'high',
    tags: ['team:checkout', 'kubernetes', 'prod'],
    runbookUrl: `${RUNBOOKS}/oomkilled`,
    config: {
      queries: metric('max:kubernetes.containers.restarts{kube_deployment:order-worker} by {pod_name}'),
      window: 300,
      aggregation: 'max',
      comparator: '>=',
      thresholds: { critical: 1 },
      detection: { mode: 'change', compareToSeconds: 3600, changeType: 'absolute' },
      multiAlert: true,
      message:
        '{{#is_alert}}{{group.pod_name}} restarted {{value}} times in the last hour. Its last exit was OOMKilled: check the JVM heap.{{/is_alert}}{{#is_recovery}}{{group.pod_name}} has not restarted for an hour.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'order-worker heap',
    description: 'JVM heap used as a share of the limit, per order-worker pod (OpenTelemetry runtime metrics).',
    serviceId: checkout,
    severity: 'high',
    tags: ['team:checkout', 'jvm', 'prod'],
    runbookUrl: `${RUNBOOKS}/oomkilled`,
    config: {
      queries: [
        { name: 'a', source: 'metrics', query: 'max:jvm.memory.used{service:order-worker,jvm.memory.type:heap} by {host}' },
        { name: 'b', source: 'metrics', query: 'max:jvm.memory.limit{service:order-worker,jvm.memory.type:heap} by {host}' },
      ],
      formula: 'a / b * 100',
      window: 300,
      aggregation: 'max',
      thresholds: { critical: 90, warning: 80 },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}order-worker on {{group.host}} is at {{value}}% of its heap and will be OOM-killed soon.{{/is_alert}}{{#is_warning}}order-worker on {{group.host}} is at {{value}}% of its heap.{{/is_warning}}' +
        '{{#is_recovery}}order-worker heap on {{group.host}} is back to {{value}}%.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'Order events backing up',
    description: 'Kafka consumer lag of the order-worker group on the orders topic.',
    serviceId: checkout,
    severity: 'warning',
    tags: ['team:checkout', 'kafka', 'prod'],
    config: {
      queries: metric('max:kafka.consumer_lag{consumer_group:order-worker} by {topic}'),
      window: 300,
      aggregation: 'max',
      thresholds: { critical: 100, warning: 40 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}order-worker is {{value}} messages behind on {{group.topic}}.{{/is_alert}}{{#is_warning}}order-worker is {{value}} messages behind on {{group.topic}}.{{/is_warning}}{{#is_recovery}}order-worker has caught up on {{group.topic}}.{{/is_recovery}}',
    },
  });

  // ---------------------------------------------------------------- LLM apps (llm.* metrics from LLM Observability)

  await monitor({
    type: 'metric',
    name: 'Support assistant LLM spend',
    description: 'What the support assistant spends on model calls per hour (llm.cost, emitted from its LLM traces).',
    intervalSeconds: 300,
    serviceId: ai,
    severity: 'warning',
    tags: ['team:support-ai', 'llm', 'cost', 'prod'],
    runbookUrl: `${RUNBOOKS}/llm-spend`,
    config: {
      queries: metric('sum:llm.cost{ml_app:support-assistant}'),
      window: 3600,
      aggregation: 'sum',
      thresholds: { critical: 0.45, warning: 0.3 },
      notifyOnWarn: true,
      message:
        '{{#is_alert}}The support assistant spent {{value}} on model calls in the last hour, over its {{threshold}} budget. Compare prompt template versions and models under LLM Observability.{{/is_alert}}' +
        '{{#is_warning}}The support assistant spent {{value}} on model calls in the last hour.{{/is_warning}}{{#is_recovery}}Support assistant spend is back to {{value}} an hour.{{/is_recovery}}',
    },
  });
  await monitor({
    type: 'metric',
    name: 'LLM app error rate',
    description: 'Share of model calls that fail, per LLM app (llm.errors / llm.requests).',
    serviceId: ai,
    severity: 'high',
    tags: ['team:support-ai', 'llm', 'prod'],
    config: {
      queries: [
        { name: 'a', source: 'metrics', query: 'sum:llm.errors{*} by {ml_app}' },
        { name: 'b', source: 'metrics', query: 'sum:llm.requests{*} by {ml_app}' },
      ],
      formula: 'a / b * 100',
      window: 900,
      aggregation: 'sum',
      thresholds: { critical: 10, warning: 5 },
      multiAlert: true,
      notifyOnWarn: true,
      message:
        '{{#is_alert}}{{value}}% of the model calls of {{group.ml_app}} failed in the last {{window}}. Check the provider status and rate limits.{{/is_alert}}{{#is_warning}}{{value}}% of the model calls of {{group.ml_app}} failed.{{/is_warning}}' +
        '{{#is_recovery}}Model calls of {{group.ml_app}} are back to {{value}}% errors.{{/is_recovery}}',
    },
  });

  // ---------------------------------------------------------------- dashboards

  const slos = await api<Json[]>('GET', '/slos');
  const paymentsSlo = slos.find((s) => s.name === 'Payments availability');
  let dashboards = 0;
  for (const preset of DASHBOARD_PRESETS) {
    await api('POST', '/dashboards', preset.build());
    dashboards++;
  }
  await api('POST', '/dashboards', shopOverview(paymentsSlo?.id));
  dashboards++;
  return { monitors: count, dashboards };
}

/** One screen for the shop: business metrics, golden signals per service, infrastructure and paging. */
function shopOverview(sloId: string | undefined): DashboardInput {
  const svc = 'service:$service env:$env';
  const spans = (name: string, query: string, measure: Json, extra: Json = {}) => ({ name, source: 'spans' as const, query, measure: measure as never, entryOnly: true, ...extra });
  return {
    title: 'Acme Shop overview',
    description: 'Orders, golden signals per service, infrastructure and who is being paged, from the shop\u2019s OpenTelemetry and host agent data.',
    tags: ['prod', 'overview', 'on-call'],
    defaultRange: '4h',
    variables: [
      { name: 'env', tag: 'env', source: 'spans', default: 'prod' },
      { name: 'service', tag: 'service', source: 'spans', default: ALL_VALUES },
    ],
    widgets: buildWidgets([
      {
        type: 'note',
        title: '',
        layout: [0, 0, 4, 4],
        options: {
          color: 'blue',
          text: '### Acme Shop\nEight services on Kubernetes in us-east-1. **On call**: Platform primary; payments and checkout page Payments primary.\n\n- [Runbooks](https://runbooks.example.com)\n- [Status page](/status/acme)\n- Pick a service above to filter the APM widgets.',
        },
      },
      {
        type: 'query_value',
        title: 'Orders',
        layout: [4, 0, 2, 4],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'sum:acme.orders.created{env:$env}.as_count()' }], reducer: 'sum', precision: 0, sparkline: true },
      },
      {
        type: 'query_value',
        title: 'Revenue',
        layout: [6, 0, 2, 4],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'sum:acme.orders.revenue{env:$env}.as_count()' }], reducer: 'sum', unit: 'USD', precision: 0, sparkline: true },
      },
      {
        type: 'query_value',
        title: 'Failed orders',
        layout: [8, 0, 2, 4],
        options: {
          queries: [
            { name: 'a', source: 'metrics', query: 'sum:acme.orders.failed{env:$env}.as_count()', hidden: true },
            { name: 'b', source: 'metrics', query: 'sum:acme.orders.created{env:$env}.as_count()', hidden: true },
          ],
          formulas: [{ formula: 'a / (a + b) * 100', alias: 'Failed orders' }],
          reducer: 'sum',
          unit: 'percent',
          precision: 1,
          conditionalFormats: [
            { comparator: '>', value: 5, color: 'red' },
            { comparator: '>', value: 2, color: 'amber' },
            { comparator: '<=', value: 2, color: 'green' },
          ],
        },
      },
      {
        type: 'query_value',
        title: 'Payments error rate',
        layout: [10, 0, 2, 4],
        options: {
          queries: [
            spans('a', 'service:payments env:$env status:error', { agg: 'count' }, { hidden: true }),
            spans('b', 'service:payments env:$env', { agg: 'count' }, { hidden: true }),
          ],
          formulas: [{ formula: 'a / b * 100', alias: 'Error rate' }],
          reducer: 'sum',
          unit: 'percent',
          precision: 2,
          conditionalFormats: [
            { comparator: '>', value: 5, color: 'red' },
            { comparator: '>', value: 1, color: 'amber' },
            { comparator: '<=', value: 1, color: 'green' },
          ],
        },
      },
      {
        type: 'timeseries',
        title: 'Requests by service',
        layout: [0, 4, 8, 6],
        options: { queries: [spans('a', svc, { agg: 'count' }, { groupBy: ['service'], limit: 10 })], display: 'bars', stacked: true },
      },
      {
        type: 'toplist',
        title: 'Slowest endpoints (p95)',
        layout: [8, 4, 4, 6],
        options: { queries: [spans('a', svc, { agg: 'p95', field: '@duration' }, { groupBy: ['resource'], limit: 25 })], reducer: 'avg', unit: 'millisecond' },
      },
      {
        type: 'timeseries',
        title: 'Error rate by service',
        layout: [0, 10, 6, 6],
        options: {
          queries: [spans('a', svc, { agg: 'error_rate' }, { groupBy: ['service'], limit: 10 })],
          unit: 'percent',
          markers: [{ value: 5, label: 'Pages', color: 'red' }],
        },
      },
      {
        type: 'timeseries',
        title: 'Failed orders by reason',
        layout: [6, 10, 6, 6],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'sum:acme.orders.failed{env:$env} by {reason}.as_count()' }], display: 'bars', stacked: true },
      },
      {
        type: 'timeseries',
        title: 'CPU by host',
        layout: [0, 16, 6, 6],
        options: { queries: [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{env:$env} by {host}' }], unit: 'percent', markers: [{ value: 90, label: 'Pages', color: 'red' }] },
      },
      {
        type: 'timeseries',
        title: 'order-worker heap',
        layout: [6, 16, 6, 6],
        options: {
          queries: [
            { name: 'a', source: 'metrics', query: 'max:jvm.memory.used{service:order-worker,jvm.memory.type:heap} by {host}', hidden: true },
            { name: 'b', source: 'metrics', query: 'max:jvm.memory.limit{service:order-worker,jvm.memory.type:heap} by {host}', hidden: true },
          ],
          formulas: [{ formula: 'a / b * 100', alias: 'Heap used' }],
          unit: 'percent',
          markers: [{ value: 90, label: 'Pages', color: 'red' }],
        },
      },
      { type: 'monitor_summary', title: 'Monitors', layout: [0, 22, 4, 6], options: { display: 'both' } },
      ...(sloId ? [{ type: 'slo' as const, title: 'Payments availability', layout: [4, 22, 4, 6] as [number, number, number, number], options: { sloId } }] : []),
      { type: 'alert_list', title: 'Open alerts', layout: sloId ? [8, 22, 4, 6] : [4, 22, 8, 6], options: { status: 'open', limit: 10 } },
      { type: 'log_stream', title: 'Errors', layout: [0, 28, 12, 7], options: { query: `status:error ${svc}`, columns: ['service', 'host'], limit: 100 } },
    ]),
  };
}
