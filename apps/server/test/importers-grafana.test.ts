// Grafana dashboards and alert rules turned into Opsvorn documents.
import { describe, expect, it } from 'vitest';
import { IMPORTED_FROM_ANNOTATION, specProblem, TODO_ANNOTATION } from '../src/gitops/importers/common';
import { importGrafana } from '../src/gitops/importers/grafana';

const prometheus = { type: 'prometheus', uid: 'prom' };
const steps = [{ color: 'green', value: null }, { color: 'red', value: 0.05 }];

const dashboard = {
  title: 'Checkout overview',
  uid: 'chk',
  description: 'How checkout is doing',
  tags: ['team:payments'],
  time: { from: 'now-6h', to: 'now' },
  schemaVersion: 39,
  templating: {
    list: [
      { name: 'datasource', type: 'datasource', query: 'prometheus' },
      { name: 'job', type: 'query', query: { query: 'label_values(http_requests_total, job)' }, current: { text: 'checkout', value: 'checkout' } },
      { name: 'interval', type: 'interval', query: '1m,5m', current: { value: '5m' } },
    ],
  },
  panels: [
    { id: 1, type: 'row', title: 'Traffic', gridPos: { x: 0, y: 0, w: 24, h: 1 } },
    {
      id: 2,
      type: 'timeseries',
      title: 'Requests for $job',
      gridPos: { x: 0, y: 1, w: 12, h: 8 },
      datasource: { type: 'prometheus', uid: '${datasource}' },
      fieldConfig: { defaults: { unit: 'reqps', custom: { fillOpacity: 20, stacking: { mode: 'normal' } } } },
      targets: [{ refId: 'A', expr: 'sum by (code) (rate(http_requests_total{job=~"$job"}[$__rate_interval]))', legendFormat: '{{code}}' }],
    },
    {
      id: 3,
      type: 'stat',
      title: 'Errors',
      gridPos: { x: 12, y: 1, w: 6, h: 4 },
      datasource: prometheus,
      options: { reduceOptions: { calcs: ['lastNotNull'] } },
      fieldConfig: { defaults: { unit: 'percentunit', decimals: 2, thresholds: { mode: 'absolute', steps } } },
      targets: [{ refId: 'A', expr: 'sum(rate(http_requests_total{job=~"$job",code=~"5.."}[$interval])) / sum(rate(http_requests_total{job=~"$job"}[$interval]))' }],
    },
    {
      id: 4,
      type: 'row',
      title: 'Details',
      collapsed: true,
      gridPos: { x: 0, y: 9, w: 24, h: 1 },
      panels: [
        {
          id: 5,
          type: 'table',
          title: 'Slowest',
          gridPos: { x: 0, y: 10, w: 12, h: 8 },
          datasource: prometheus,
          targets: [{ refId: 'A', instant: true, format: 'table', expr: 'topk(5, histogram_quantile(0.95, sum by (le, handler) (rate(http_seconds_bucket{job=~"$job"}[5m]))))' }],
        },
        {
          id: 6,
          type: 'logs',
          title: 'Error logs',
          gridPos: { x: 12, y: 10, w: 12, h: 8 },
          datasource: { type: 'loki' },
          targets: [{ refId: 'A', expr: '{app="checkout"} |= "error" | json | status >= 500' }],
        },
        { id: 7, type: 'text', title: 'Runbook', gridPos: { x: 0, y: 18, w: 24, h: 3 }, options: { mode: 'markdown', content: 'Read the [runbook](https://runbooks.example.com).' } },
        { id: 8, type: 'timeseries', title: 'Orders', gridPos: { x: 0, y: 21, w: 12, h: 8 }, datasource: { type: 'postgres' }, targets: [{ refId: 'A', rawSql: 'select count(*) from orders' }] },
      ],
    },
  ],
};

const panel = (id: number, title: string, group: string, expr: string) => ({
  kind: 'Panel',
  spec: {
    id,
    title,
    data: { kind: 'QueryGroup', spec: { queries: [{ kind: 'PanelQuery', spec: { refId: 'A', query: { kind: 'DataQuery', group: 'prometheus', spec: { expr } } } }] } },
    vizConfig: { kind: 'VizConfig', group, spec: { options: {}, fieldConfig: { defaults: { unit: 'bytes' } } } },
  },
});
const item = (name: string, x: number, width: number) => ({ kind: 'GridLayoutItem', spec: { x, y: 0, width, height: 8, element: { kind: 'ElementReference', name } } });

const dashboardV2 = {
  apiVersion: 'dashboard.grafana.app/v2beta1',
  kind: 'Dashboard',
  metadata: { name: 'chk2' },
  spec: {
    title: 'Checkout v2',
    timeSettings: { from: 'now-1h', to: 'now' },
    variables: [{ kind: 'QueryVariable', spec: { name: 'job', query: { kind: 'DataQuery', group: 'prometheus', spec: { query: 'label_values(up, job)' } }, current: { text: 'All', value: '$__all' } } }],
    elements: { up: panel(1, 'Up', 'stat', 'sum(up{job=~"$job"})'), memory: panel(2, 'Memory', 'timeseries', 'sum by (pod) (container_memory_working_set_bytes)') },
    layout: {
      kind: 'RowsLayout',
      spec: { rows: [{ kind: 'RowsLayoutRow', spec: { title: 'Health', layout: { kind: 'GridLayout', spec: { items: [item('up', 0, 8), item('memory', 8, 16)] } } } }] },
    },
  },
};

const read = (...files: unknown[]) => importGrafana(files.map((f) => ({ name: 'export.json', text: typeof f === 'string' ? f : JSON.stringify(f) })), { channelMap: { payments: 'payments-pager' } });

describe('Grafana dashboards', () => {
  const result = read(dashboard);
  const doc = result.documents[0]! as any;
  const [traffic, details] = doc.spec.widgets;

  it('keeps the title, range, variables and rows', () => {
    expect(result.counts).toEqual({ Dashboard: 1 });
    expect(specProblem('Dashboard', { ...doc.spec })).toBeNull();
    expect(doc.metadata.annotations[IMPORTED_FROM_ANNOTATION]).toBe('grafana:chk');
    expect(doc.spec).toMatchObject({
      title: 'Checkout overview',
      description: 'How checkout is doing',
      defaultRange: '6h',
      variables: [{ name: 'job', tag: 'job', source: 'metrics', metric: 'http_requests_total', default: 'checkout' }],
    });
    expect([traffic, details].map((g) => [g.type, g.title, g.layout.w, g.options.widgets.length])).toEqual([['group', 'Traffic', 12, 2], ['group', 'Details', 12, 4]]);
  });

  it('converts panels with their units, colors and layout', () => {
    const [requests, errors] = traffic.options.widgets;
    expect(requests).toMatchObject({
      type: 'timeseries',
      title: 'Requests for $job',
      layout: { x: 0, y: 0, w: 6, h: 5 },
      options: { queries: [{ source: 'metrics', query: 'sum:http_requests_total{job:$job} by {code}.as_rate()' }], display: 'area', stacked: true, unit: 'request/second' },
    });
    expect(errors).toMatchObject({
      type: 'query_value',
      layout: { x: 6, y: 0, w: 3, h: 3 },
      options: {
        queries: [{ query: 'sum:http_requests_total{job:$job, code:5??}.as_rate() / sum:http_requests_total{job:$job}.as_rate()' }],
        reducer: 'last',
        unit: 'fraction',
        precision: 2,
        conditionalFormats: [{ comparator: '>=', value: 0.05, color: 'red' }, { comparator: '<', value: 0.05, color: 'green' }],
      },
    });
  });

  it('keeps small panels side by side and names them after their value', () => {
    const small = (id: number, x: number, w: number, panel: object) => ({ id, type: 'stat', gridPos: { x, y: 0, w, h: 2 }, datasource: prometheus, targets: [{ refId: 'A', expr: `node_load${id}` }], ...panel });
    const { documents } = importGrafana([{
      text: JSON.stringify({
        title: 'Host',
        schemaVersion: 39,
        panels: [
          small(1, 0, 3, { title: 'Load' }),
          small(5, 3, 3, { title: '', fieldConfig: { defaults: { displayName: 'Load of 5 minutes' } } }),
          small(15, 6, 3, { title: 'Load of 15 minutes' }),
          { ...small(2, 0, 24, { title: 'Below' }), type: 'timeseries', gridPos: { x: 0, y: 2, w: 24, h: 8 } },
        ],
      }),
    }]);
    const widgets = (documents[0]!.spec as { widgets: Array<{ title: string; layout: object }> }).widgets;
    expect(widgets.map((w) => [w.title, w.layout])).toEqual([
      ['Load', { x: 0, y: 0, w: 2, h: 3 }],
      ['Load of 5 minutes', { x: 2, y: 0, w: 2, h: 3 }],
      ['Load of 15 minutes', { x: 4, y: 0, w: 2, h: 3 }],
      ['Below', { x: 0, y: 3, w: 12, h: expect.any(Number) }],
    ]);
  });

  it('converts tables, logs and text in a closed row', () => {
    const [slowest, logs, note] = details.options.widgets;
    expect(slowest).toMatchObject({ type: 'table', options: { queries: [{ query: 'top(histogram_quantile(sum:http_seconds_bucket{job:$job} by {le,handler}.as_rate(), 0.95), 5)' }], reducer: 'last', sort: { by: 'a', order: 'desc' } } });
    expect(logs).toMatchObject({ type: 'log_stream', options: { query: '(service:checkout OR app:checkout) *error* @status:>=500' } });
    expect(note).toMatchObject({ type: 'note', options: { text: 'Read the [runbook](https://runbooks.example.com).' } });
  });

  it('leaves a note with the query where a panel cannot be converted', () => {
    const orders = details.options.widgets[3];
    expect(orders).toMatchObject({ type: 'note', title: 'Orders', options: { color: 'yellow' } });
    expect(orders.options.text).toMatch(/Not imported:\*\* it reads from PostgreSQL.*select count\(\*\) from orders/s);
    expect(doc.metadata.annotations[TODO_ANNOTATION]).toContain('"Orders" wasn\'t imported');
  });

  it('reads exports that wrap the dashboard, and the newer layout', () => {
    expect((read({ dashboard, meta: { slug: 'x' } }).documents[0] as any).spec.title).toBe('Checkout overview');
    const { spec } = read(dashboardV2).documents[0] as any;
    expect(specProblem('Dashboard', { ...spec })).toBeNull();
    expect(spec).toMatchObject({ title: 'Checkout v2', defaultRange: '1h', variables: [{ name: 'job', tag: 'job', default: '*' }] });
    expect(spec.widgets[0]).toMatchObject({
      type: 'group',
      title: 'Health',
      options: {
        widgets: [
          { type: 'query_value', layout: { x: 0, w: 4 }, options: { queries: [{ query: 'sum:up{job:$job}' }] } },
          { type: 'timeseries', layout: { x: 4, w: 8 }, options: { queries: [{ query: 'sum:container_memory_working_set_bytes{*} by {pod}' }], unit: 'byte' } },
        ],
      },
    });
  });

  it('reports files that hold neither dashboards nor alerts', () => {
    const { documents, skipped } = read({ hello: 'world' }, '{', '');
    expect(documents).toEqual([]);
    expect(skipped.map((s) => s.message)).toEqual([
      'No dashboards or alert rules were found in this file',
      expect.stringContaining("can't be read as JSON or YAML"),
      'No dashboards or alert rules were found in this file',
    ]);
  });
});

const threshold = (refId: string, expression: string, type: string, value: number, end?: number) => ({
  refId,
  datasourceUid: '__expr__',
  model: { refId, type: 'threshold', expression, conditions: [{ evaluator: { type, params: [value] }, ...(end === undefined ? {} : { unloadEvaluator: { type: 'lt', params: [end] } }) }] },
});
const query = (refId: string, seconds: number, expr: string) => ({ refId, relativeTimeRange: { from: seconds, to: 0 }, datasourceUid: 'prom', model: { refId, expr } });

const provisioned = {
  apiVersion: 1,
  groups: [
    {
      name: 'checkout',
      folder: 'Payments',
      rules: [
        {
          uid: 'err1',
          title: 'High error rate',
          condition: 'C',
          for: '5m',
          noDataState: 'OK',
          labels: { severity: 'critical', team: 'payments' },
          annotations: { summary: 'Errors on {{ $labels.job }} are {{ $values.B.Value }}' },
          notification_settings: { receiver: 'payments' },
          data: [
            query('A', 600, 'sum by (job) (rate(http_requests_total{code=~"5.."}[5m])) / sum by (job) (rate(http_requests_total[5m]))'),
            { refId: 'B', datasourceUid: '__expr__', model: { refId: 'B', type: 'reduce', reducer: 'mean', expression: 'A' } },
            threshold('C', 'B', 'gt', 0.05, 0.02),
          ],
        },
        {
          uid: 'pg1',
          title: 'Orders missing',
          condition: 'B',
          data: [{ refId: 'A', datasourceUid: 'pg', model: { refId: 'A', rawSql: 'select count(*) from orders', datasource: { type: 'postgres' } } }, threshold('B', 'A', 'lt', 1)],
        },
      ],
    },
  ],
};

describe('Grafana alert rules', () => {
  it('converts provisioned rules with their contact point and recovery threshold', () => {
    const { documents, skipped } = read(provisioned);
    expect(documents).toHaveLength(1);
    expect(specProblem('Monitor', { ...(documents[0]!.spec as object) })).toBeNull();
    expect(documents[0]!.spec).toMatchObject({
      name: 'High error rate',
      type: 'metric',
      severity: 'critical',
      tags: ['folder:Payments', 'team:payments'],
      channels: ['payments-pager'],
      config: {
        queries: [{ query: 'sum:http_requests_total{code:5??} by {job}.as_rate() / sum:http_requests_total{*} by {job}.as_rate()' }],
        window: 600,
        aggregation: 'avg',
        comparator: '>',
        thresholds: { critical: 0.05, criticalRecovery: 0.02 },
        noData: { action: 'resolve', afterSeconds: 300 },
        multiAlert: true,
        message: 'Errors on {{group.job}} are {{value}}',
      },
    });
    expect(skipped).toEqual([{ kind: 'Monitor', name: 'Orders missing', message: 'Not converted because it reads from PostgreSQL. Query: select count(*) from orders' }]);
  });

  it('converts rules from the ruler API, with classic conditions', () => {
    const { documents, todos } = read({
      Payments: [
        {
          name: 'checkout',
          rules: [
            {
              expr: '',
              for: '10m',
              labels: { severity: 'warning' },
              grafana_alert: {
                title: 'Queue is long',
                condition: 'B',
                no_data_state: 'Alerting',
                uid: 'q1',
                data: [
                  query('A', 300, 'max(queue_depth)'),
                  { refId: 'B', datasourceUid: '__expr__', model: { refId: 'B', type: 'classic_conditions', conditions: [{ evaluator: { type: 'gt', params: [100] }, operator: { type: 'and' }, query: { params: ['A'] }, reducer: { type: 'last' } }] } },
                ],
              },
            },
          ],
        },
      ],
    });
    expect(documents[0]!.spec).toMatchObject({
      name: 'Queue is long',
      severity: 'warning',
      config: { queries: [{ query: 'max:queue_depth{*}' }], window: 600, aggregation: 'min', comparator: '>', thresholds: { critical: 100 }, noData: { action: 'alert', afterSeconds: 600 } },
    });
    expect(todos.map((t) => t.message).join()).toMatch(/no notification channel/);
  });

  it('merges a comparison inside the query with the threshold', () => {
    const { documents } = read([
      {
        uid: 'x1',
        title: 'Pods restarting',
        ruleGroup: 'k8s',
        folderUID: 'f',
        condition: 'C',
        for: '5m',
        data: [query('A', 3600, 'sum by (namespace, pod) (increase(kube_pod_container_status_restarts_total[1h])) > 3'), threshold('C', 'A', 'gt', 0)],
      },
    ]);
    expect(documents[0]!.spec).toMatchObject({
      config: { queries: [{ query: 'sum:kube_pod_container_status_restarts_total{*} by {namespace,pod}.as_count()' }], window: 3600, aggregation: 'sum', comparator: '>', thresholds: { critical: 3 } },
    });
  });
});
