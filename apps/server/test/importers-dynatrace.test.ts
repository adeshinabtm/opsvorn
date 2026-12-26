import { describe, expect, it } from 'vitest';
import { extractValues } from '../src/checks/assertions';
import type { ResultColumn } from '../src/gitops/importers/columns';
import { type ImportOptions, specProblem, TODO_ANNOTATION } from '../src/gitops/importers/common';
import { translateDql } from '../src/gitops/importers/dql';
import { importDynatrace } from '../src/gitops/importers/dynatrace';
import { translateSelector } from '../src/gitops/importers/metric-selector';
import { Untranslatable } from '../src/gitops/importers/promparse';
import { tryParseMetricExpression } from '../src/shared/metrics-query';
import { tryParseSearch } from '../src/shared/search';
import type { Json } from './gitops-helpers';

/** `formula | query → measure ; … | unit ×scale` */
function shown(c: ResultColumn): string {
  for (const q of c.queries) {
    if (q.source === 'metrics') expect(tryParseMetricExpression(q.query).ok, q.query).toBe(true);
    else expect(tryParseSearch(q.query).error, q.query).toBeFalsy();
  }
  const queries = c.queries.map((q) => (q.measure ? `${q.query} → ${q.measure.agg}${q.measure.field ? ` ${q.measure.field}` : ''}` : q.query));
  return [c.formula ?? 'a', queries.join(' ; '), ...(c.unit || c.scale ? [`${c.unit ?? ''}${c.scale ? ` ×${c.scale}` : ''}`.trim()] : [])].join(' | ');
}

const selector = (text: string) => translateSelector(text).columns.map(shown);
const variables = new Map([['Country', { name: 'country' }]]);
const dql = (text: string, overTime = false) => translateDql(text, { variables, overTime });
const columns = (text: string) => dql(text).columns.map((c) => `${c.name} = ${shown(c)}`.replace(/\uE000(\w+)\uE001/g, '$$$1'));

function convert(doc: unknown, opts: ImportOptions = {}) {
  const r = importDynatrace([{ name: 'export.json', text: typeof doc === 'string' ? doc : JSON.stringify(doc) }], opts);
  for (const d of r.documents) expect(specProblem(d.kind, d.spec), JSON.stringify(d.spec).slice(0, 400)).toBeNull();
  return r;
}
const only = (doc: unknown, opts?: ImportOptions): Json => {
  const r = convert(doc, opts);
  expect(r.skipped).toEqual([]);
  expect(r.documents).toHaveLength(1);
  return r.documents[0]!;
};

describe('Dynatrace metric selectors', () => {
  it.each([
    ['builtin:host.cpu.usage:splitBy("dt.entity.host"):avg', '100 - a | avg:system.cpu.idle{*} by {host} | percent'],
    ['builtin:host.mem.usage:filter(in("dt.entity.host",entitySelector("type(host),tag(~"env:prod~")"))):splitBy():max', '1 - a | min:system.mem.pct_usable{env:prod} | fraction ×100'],
    ['builtin:service.requestCount.total:filter(in("dt.entity.service",entitySelector("type(~"SERVICE~"),entityName.equals(~"checkout~")"))):splitBy():sum', 'a | entry:true service:checkout → count'],
    ['builtin:service.requestCount.total:splitBy("dt.entity.service"):rate(1m)', 'per_minute(a) | entry:true → count'],
    ['builtin:service.errors.total.rate:splitBy("dt.entity.service")', 'a | entry:true → error_rate | percent'],
    ['builtin:service.response.time:splitBy("dt.entity.service"):percentile(95)', 'a | entry:true → p95 @duration | millisecond ×1000'],
    ['(builtin:service.errors.server.count:splitBy():sum / builtin:service.requestCount.server:splitBy():sum) * 100', 'a / b * 100 | entry:true status:error → count ; entry:true → count'],
    ['shop.orders.count:filter(and(eq(country,"de"),ne(channel,"test"))):splitBy(country):sum:rate(1m)', 'a * 60 | sum:shop.orders.count{country:de -channel:test} by {country}.as_rate()'],
    ['shop.queue.length:splitBy():max:timeshift(-1d)', "a | timeshift(max:shop.queue.length{*}, '-1d')"],
    ['builtin:kubernetes.container.cpu_usage:splitBy("k8s.namespace.name"):sum', 'a | sum:container.cpu.usage{*} by {k8s.namespace.name} | ×1000'],
  ])('translates %s', (text, column) => {
    expect(selector(text)).toEqual([column]);
  });

  it('keeps the order, the limit and the dimensions', () => {
    const r = translateSelector('builtin:host.cpu.usage:splitBy("dt.entity.host"):avg:sort(value(avg,descending)):limit(5)');
    expect(r).toMatchObject({ by: ['host'], limit: 5, order: 'desc', todos: [] });
  });

  it.each([
    ['builtin:host.cpu.usage:filter(', 'it ends too early'],
    ['builtin:apps.web.sessionDuration', 'it is about real users'],
    ['builtin:billing.ddu.metrics.total', "Dynatrace's own"],
  ])('says why not: %s', (text, reason) => {
    expect(() => selector(text)).toThrow(Untranslatable);
    expect(() => selector(text)).toThrow(reason);
  });
});

describe('Dynatrace Query Language', () => {
  it.each([
    ['fetch logs | filter loglevel == "ERROR" and service.name == "checkout" | summarize count()', ['count() = a | status:error service:checkout → count']],
    ['fetch logs | filter contains(content, "GET /cart") or matchesPhrase(content, "connection reset") | summarize hits = count()', ['hits = a | *GET\\ /cart* OR "connection reset" → count']],
    [
      'fetch logs | filter http.status >= 500 and not in(k8s.namespace.name, {"kube-system", "monitoring"}) | summarize errors = count()',
      ['errors = a | @http.status:>=500 -(k8s.namespace.name:kube-system OR k8s.namespace.name:monitoring) → count'],
    ],
    [
      'fetch spans | filter service.name == "checkout" and request.is_root_span | summarize p95 = percentile(duration, 95), by:{endpoint.name}',
      ['p95 = a | service:checkout entry:true → p95 @duration | millisecond ×1000000'],
    ],
    [
      'fetch spans | summarize total = count(), failed = countIf(request.is_failed == true), by:{service.name} | fieldsAdd rate = 100 * failed / total | fieldsRemove total, failed',
      ['rate = 100 * a / b | status:error → count ; * → count'],
    ],
    ['timeseries cpu = avg(dt.host.cpu.usage), by:{host.name}, filter:{startsWith(host.name, "web-")} | fieldsAdd cpu = arrayAvg(cpu)', ['cpu = 100 - a | avg:system.cpu.idle{host:web-*} by {host} | percent']],
    ['timeseries orders = sum(shop.orders.count, rate:1m), by:{country}, filter:{country == $Country}', ['orders = a * 60 | sum:shop.orders.count{country:$country} by {country}.as_rate()']],
  ])('translates %s', (text, expected) => {
    expect(columns(text)).toEqual(expected);
  });

  it('keeps groups, the order, the limit and the time range', () => {
    const r = dql('fetch logs, from:now()-2h | summarize errors = count(), by:{host.name, http.route} | sort errors desc | limit 5');
    expect(r).toMatchObject({ by: ['host', '@http.route'], limit: 5, order: 'desc', window: 7200, todos: [] });
  });

  it('shows lines of logs with their fields, and open problems as alerts', () => {
    const r = dql('fetch logs | filter status == "ERROR" | fields timestamp, content, host.name | sort timestamp desc | limit 50');
    expect(r).toMatchObject({ events: { query: 'status:error', columns: ['message', 'host'] }, columns: [], limit: 50 });
    expect(dql('fetch dt.davis.problems | filter event.status == "ACTIVE" | summarize count()').alerts).toBe('count');
    expect(dql('fetch dt.davis.problems | filter event.status == "ACTIVE" | sort event.start desc').alerts).toBe('list');
  });

  it.each([
    ['fetch dt.entity.host | fields entity.name, osType', 'it lists what Dynatrace has found'],
    ['data record(a = 1)', 'it shows fixed values'],
    ['fetch logs | join [fetch spans], on:{trace_id} | summarize count()', 'it joins single rows'],
    ['fetch logs | filter (', 'ends too early'],
    ['', 'ends too early'],
    [`fetch logs | filter ${'('.repeat(5000)}a == 1`, 'nested too deeply'],
    [`fetch logs | filter ${'not '.repeat(3000)}a == 1`, 'nested too deeply'],
    [`fetch logs | filter content == "${'x'.repeat(30_000)}"`, 'too long'],
  ])('says why not: %#', (text, reason) => {
    expect(() => dql(text)).toThrow(Untranslatable);
    expect(() => dql(text)).toThrow(reason);
  });
});

const event = (o: Json = {}, model: Json = {}, query: Json = {}): Json => ({
  schemaId: 'builtin:anomaly-detection.metric-events',
  objectId: 'e-1',
  value: {
    enabled: true,
    summary: 'Many failed orders',
    queryDefinition: { type: 'METRIC_SELECTOR', metricSelector: 'shop.orders.failed.count:splitBy(country):sum', ...query },
    modelProperties: { type: 'STATIC_THRESHOLD', threshold: 5, alertCondition: 'ABOVE', alertOnNoData: false, violatingSamples: 3, samples: 5, dealertingSamples: 5, ...model },
    eventTemplate: { title: 'Orders fail', description: 'Orders from {dims:country} fail: {alert_condition} {threshold}', eventType: 'ERROR', metadata: [{ metadataKey: 'team', metadataValue: 'shop' }] },
    ...o,
  },
});

describe('Dynatrace alerts', () => {
  it('adds up counts over the minutes that had to be over the threshold', () => {
    const { kind, metadata, spec } = only({ items: [event()] }, { channelMap: { default: 'everyone', 'team:shop': 'ops' } });
    expect([kind, metadata.name]).toEqual(['Monitor', 'many-failed-orders']);
    expect(spec).toMatchObject({
      type: 'metric',
      severity: 'high',
      tags: ['team:shop', 'source:dynatrace'],
      channels: ['ops'],
      config: {
        queries: [{ source: 'metrics', query: 'sum:shop.orders.failed.count{*} by {country}.as_count()' }],
        window: 180,
        aggregation: 'sum',
        comparator: '>',
        thresholds: { critical: 15 },
        multiAlert: true,
        message: 'Orders from {{group.country}} fail: above {{threshold}}',
      },
    });
  });

  it('wants a gauge to be over the threshold all the time', () => {
    const { spec } = only(event({}, { threshold: 90, violatingSamples: 5, alertOnNoData: true }, { metricSelector: 'builtin:host.cpu.usage:splitBy("dt.entity.host"):avg' }));
    expect(spec.config).toMatchObject({ formula: '100 - a', window: 300, aggregation: 'min', comparator: '>', thresholds: { critical: 90 }, noData: { action: 'alert' } });
    const below = only(event({}, { threshold: 10, alertCondition: 'BELOW' }, { metricSelector: 'shop.queue.workers:splitBy():avg' }));
    expect(below.spec.config).toMatchObject({ aggregation: 'max', comparator: '<', thresholds: { critical: 10 } });
  });

  it('learns what is usual where Dynatrace did', () => {
    const { spec } = only(event({}, { type: 'SEASONAL_BASELINE', threshold: undefined, tolerance: 4, alertCondition: 'OUTSIDE' }));
    expect(spec.config).toMatchObject({ window: 300, comparator: '>=', thresholds: { critical: 60 }, detection: { mode: 'anomaly', algorithm: 'agile', deviations: 4, seasonality: 'weekly', direction: 'both' } });
  });

  const detector = (name: string, query: string, input: Record<string, string>, properties: Record<string, string> = {}) => ({
    schemaId: 'builtin:davis.anomaly-detectors',
    objectId: 'd-1',
    value: {
      enabled: true,
      title: 'Checkout errors',
      analyzer: { name: `dt.statistics.ui.anomaly_detection.${name}AnomalyDetectionAnalyzer`, input: Object.entries({ query, ...input }).map(([key, value]) => ({ key, value })) },
      eventTemplate: { properties: Object.entries(properties).map(([key, value]) => ({ key, value })) },
    },
  });

  it('converts detectors that watch a query', () => {
    const query = 'fetch logs | filter loglevel == "ERROR" and service.name == "checkout" | makeTimeseries errors = count(), by:{host.name}, interval:1m';
    const { spec } = only(
      detector('StaticThreshold', query, { threshold: '5', alertCondition: 'ABOVE', violatingSamples: '3', slidingWindow: '5' }, { 'event.type': 'ERROR_EVENT', 'event.description': 'The {metricname} value of {dims:host.name} was {alert_condition} {threshold}', team: 'shop' }),
    );
    expect(spec).toMatchObject({
      type: 'log',
      severity: 'high',
      tags: ['team:shop', 'source:dynatrace'],
      config: {
        queries: [{ source: 'logs', query: 'status:error service:checkout', groupBy: ['host'], measure: { agg: 'count' } }],
        window: 180,
        aggregation: 'sum',
        thresholds: { critical: 15 },
        message: 'The errors value of {{group.host}} was above {{threshold}}',
      },
    });
    const learned = only(detector('AutoAdaptive', 'timeseries cpu = avg(dt.host.cpu.usage), by:{dt.entity.host}', { numberOfSignalFluctuations: '2', alertCondition: 'ABOVE', violatingSamples: '4', slidingWindow: '10' }));
    expect(learned.spec.config).toMatchObject({ formula: '100 - a', window: 600, thresholds: { critical: 40 }, detection: { algorithm: 'basic', deviations: 5, direction: 'above' } });
  });

  it('says which alerts it leaves out', () => {
    const r = convert({
      items: [
        detector('StaticThreshold', 'fetch dt.davis.problems | summarize count()', { threshold: '1' }),
        detector('StaticThreshold', 'fetch logs | filter (', { threshold: '1' }),
        detector('StaticThreshold', 'fetch logs | summarize count()', { threshold: 'many' }),
        event({}, {}, { metricSelector: 'builtin:apps.web.sessionDuration' }),
        { schemaId: 'builtin:alerting.profile', objectId: 'p', value: { name: 'Night shift' } },
      ],
    });
    expect(r.documents).toEqual([]);
    expect(r.skipped.map((s) => s.message)).toEqual([
      expect.stringContaining('Settings of the kind "builtin:alerting.profile"'),
      expect.stringContaining('it looks at the problems that Dynatrace found'),
      expect.stringContaining('its query ends too early'),
      expect.stringContaining('it has no threshold'),
      expect.stringContaining('it is about real users'),
    ]);
  });
});

describe('Dynatrace dashboards', () => {
  it('converts a classic dashboard', () => {
    const tile = (name: string, tileType: string, left: number, top: number, width: number, height: number, rest: Json = {}) => ({ name, tileType, bounds: { top, left, width, height }, ...rest });
    const { spec } = only({
      id: 'c-1',
      dashboardMetadata: { name: 'Shop', dashboardFilter: { timeframe: '-6h' }, tags: ['team:shop'] },
      tiles: [
        tile('Welcome', 'MARKDOWN', 0, 0, 1216, 114, { markdown: '## Shop' }),
        tile('CPU', 'DATA_EXPLORER', 0, 114, 608, 304, {
          queries: [{ id: 'A', metric: 'builtin:host.cpu.usage', spaceAggregation: 'AVG', splitBy: ['dt.entity.host'], enabled: true }],
          visualConfig: { type: 'GRAPH_CHART', rules: [{ matcher: 'A:', properties: { seriesType: 'LINE' } }] },
          metricExpressions: ['resolution=null&(builtin:host.cpu.usage:splitBy("dt.entity.host"):avg):limit(20):names'],
        }),
        tile('Orders', 'DATA_EXPLORER', 608, 114, 304, 152, {
          queries: [{ id: 'A', metricSelector: 'shop.orders.count:splitBy():sum', enabled: true }],
          visualConfig: { type: 'SINGLE_VALUE', thresholds: [{ rules: [{ value: 0, color: '#dc172a' }, { value: 100, color: '#7dc540' }], visible: true }] },
        }),
        tile('Problems', 'OPEN_PROBLEMS', 912, 114, 304, 152),
        tile('Goal', 'SLO', 608, 266, 304, 152),
      ],
    });
    expect(spec).toMatchObject({ title: 'Shop', defaultRange: '6h', tags: ['team:shop'] });
    expect(spec.widgets.map((w: Json) => [w.type, w.title, w.layout.x, w.layout.w])).toEqual([
      ['note', '', 0, 12],
      ['timeseries', 'CPU', 0, 6],
      ['query_value', 'Orders', 6, 3],
      ['alert_list', 'Problems', 9, 3],
      ['note', 'Goal', 6, 3],
    ]);
    expect(spec.widgets[1].options).toMatchObject({ queries: [{ query: 'avg:system.cpu.idle{*} by {host}' }], formulas: [{ formula: '100 - a' }], unit: 'percent' });
    expect(spec.widgets[2].options.conditionalFormats).toEqual([
      { comparator: '>=', value: 100, color: 'green' },
      { comparator: '>=', value: 0, color: 'red' },
    ]);
  });

  const status = (name: string, value: number, comparator = '≥') => ({ color: { Default: `var(--dt-colors-charts-status-${name}-default, #123456)` }, comparator, value });
  const document = {
    version: 18,
    variables: [
      { key: 'Service', type: 'query', input: 'fetch dt.entity.service | fields entity.name', multiple: false, defaultValue: 'checkout' },
      { key: 'Hosts', type: 'csv', input: 'web-1,web-2', multiple: true },
      { key: 'Top', type: 'text', defaultValue: '5' },
    ],
    tiles: {
      0: { type: 'markdown', content: '# Checkout\nThe service $Service' },
      1: { type: 'data', title: 'Errors of $Service', query: 'fetch logs | filter loglevel == "ERROR" and service.name == $Service | makeTimeseries errors = count(), by:{host.name}', visualization: 'barChart' },
      2: {
        type: 'data',
        title: 'Slowest answers',
        query: 'fetch spans | filter service.name == $Service | summarize p95 = percentile(duration, 95), requests = count(), by:{endpoint.name} | sort p95 desc | limit $Top',
        visualization: 'table',
        visualizationSettings: { table: { hiddenColumns: [['requests']] }, unitsOverrides: [{ identifier: 'p95', baseUnit: 'nanosecond', decimals: 1 }] },
      },
      3: {
        type: 'data',
        title: 'Memory',
        query: 'timeseries memory = avg(dt.host.memory.usage), filter:{in(host.name, $Hosts)} | fieldsAdd memory = arrayAvg(memory)',
        visualization: 'singleValue',
        visualizationSettings: { singleValue: { recordField: 'memory' }, thresholds: [{ isEnabled: true, rules: [status('ideal', 0), status('critical', 90), status('warning', 75)] }] },
      },
      4: { type: 'data', title: 'Open problems', query: 'fetch dt.davis.problems | filter event.status == "ACTIVE" | summarize count()', visualization: 'singleValue' },
      5: { type: 'code', title: 'Weather', input: 'export default async () => 1' },
      6: { type: 'data', title: 'Hosts', query: 'fetch dt.entity.host | fields entity.name', visualization: 'table' },
    },
    layouts: { 0: { x: 0, y: 0, w: 24, h: 2 }, 1: { x: 0, y: 2, w: 12, h: 6 }, 2: { x: 12, y: 2, w: 12, h: 6 }, 3: { x: 0, y: 8, w: 6, h: 4 }, 4: { x: 6, y: 8, w: 6, h: 4 }, 5: { x: 12, y: 8, w: 6, h: 4 }, 6: { x: 18, y: 8, w: 6, h: 4 } },
    settings: { defaultTimeframe: { enabled: true, value: { from: 'now()-24h', to: 'now()' } } },
  };

  it('converts a dashboard that is kept as a document', () => {
    const { spec, metadata } = only({ id: 'd-1', name: 'Checkout', type: 'dashboard', content: JSON.stringify(document) });
    expect(spec).toMatchObject({
      title: 'Checkout',
      defaultRange: '1d',
      variables: [
        { name: 'service', tag: 'service', source: 'logs', default: 'checkout' },
        { name: 'hosts', tag: 'host', source: 'metrics', default: '*' },
      ],
    });
    expect(metadata.annotations[TODO_ANNOTATION]).toContain('The variables Top change more than the value of a field');
    const [text, errors, slow, memory, problems, code, hosts] = spec.widgets as Json[];
    expect(text!.options.text).toBe('# Checkout\nThe service $service');
    expect(errors).toMatchObject({ type: 'timeseries', title: 'Errors of $service', layout: { x: 0, y: 2, w: 6, h: 6 }, options: { display: 'bars', queries: [{ query: 'status:error service:$service', groupBy: ['host'] }] } });
    expect(slow).toMatchObject({ type: 'table', options: { queries: [{ source: 'spans', query: 'service:$service', measure: { agg: 'p95', field: '@duration' } }], limit: 5, unit: 'millisecond' } });
    expect(memory).toMatchObject({
      type: 'query_value',
      options: {
        queries: [{ query: 'avg:system.mem.pct_usable{host:$hosts}' }],
        formulas: [{ formula: '1 - a' }],
        conditionalFormats: [{ comparator: '>=', value: 0.9, color: 'red' }, { comparator: '>=', value: 0.75, color: 'amber' }, { comparator: '>=', value: 0, color: 'green' }],
      },
    });
    expect(problems).toMatchObject({ type: 'monitor_summary', options: { display: 'counts' } });
    expect(code!.options.text).toContain('it runs code of its own');
    expect(hosts!.options.text).toMatch(/it lists what Dynatrace has found[\s\S]*fetch dt\.entity\.host/);
  });

  it('takes the name of the file, a byte order mark and a list of documents', () => {
    expect(only(`\uFEFF${JSON.stringify(document)}`).spec.title).toBe('export');
    expect(convert({ documents: [{ name: 'A', content: document }, { name: 'B', content: document }] }).documents.map((d) => d.spec.title)).toEqual(['A', 'B']);
    expect(convert({ name: 'Notes', type: 'notebook', content: { version: '7', sections: [] } }).skipped.map((s) => s.message)).toEqual([expect.stringContaining('Notebooks')]);
    expect(convert({ hello: 1 }).skipped.map((s) => s.message)).toEqual([expect.stringContaining('No metric events')]);
    const many = `timeseries {${Array.from({ length: 300 }, (_, i) => `a${i} = avg(shop.queue${i})`).join(', ')}}`;
    const wide = only({ name: 'Wide', content: { ...document, tiles: { 0: { type: 'data', title: 'Many', query: many, visualization: 'lineChart' } } } });
    expect(wide.spec.widgets.map((w: Json) => [w.type, w.options.queries.length])).toEqual([['timeseries', 10]]);
    expect(wide.metadata.annotations[TODO_ANNOTATION]).toContain('10');
    for (const broken of [{ ...document, layouts: null }, { ...document, variables: 'x', tiles: { 0: null, 1: 'x', 2: { type: 'data', query: 7 } } }, { ...document, settings: [] }]) convert({ name: 'Broken', content: broken });
  });
});

describe('Dynatrace synthetic monitors', () => {
  const http = (name: string, requests: Json[], rest: Json = {}) => ({ entityId: 'HTTP_CHECK-1', name, type: 'HTTP', enabled: true, frequencyMin: 5, script: { version: '1.0', requests }, ...rest });
  const good = { rules: [{ type: 'httpStatusesList', value: '>=400', passIfFound: false }] };

  it('converts one request, with its credentials kept apart', () => {
    const r = convert(
      http('Shop front page', [{ url: 'https://shop.example.com/', method: 'GET', validation: { rules: [...good.rules, { type: 'patternConstraint', value: 'Add to basket', passIfFound: true }] }, configuration: { followRedirects: true, requestHeaders: [{ name: 'X-Api-Key', value: 'abc123' }] } }], {
        tags: [{ key: 'team', value: 'shop' }],
        anomalyDetection: { outageHandling: { globalOutagePolicy: { consecutiveRuns: 2 } } },
      }),
    );
    expect(r.documents[0]!.spec).toMatchObject({
      type: 'http',
      intervalSeconds: 300,
      failureThreshold: 2,
      tags: ['team:shop', 'source:dynatrace'],
      config: { url: 'https://shop.example.com/', expectedStatus: '100-399', assertions: [{ source: 'body', operator: 'contains', target: 'Add to basket' }] },
    });
    expect(r.secrets).toEqual([{ name: 'dynatrace-import', key: 'shop-front-page.1.header.X-Api-Key', value: 'abc123' }]);
    expect(r.yaml).not.toContain('abc123');
  });

  it('passes on what a script read from an answer', () => {
    const steps = (script: string) => {
      const d = only(http('Order', [{ description: 'Sign in', url: 'https://api.example.com/login', method: 'POST', requestBody: '{}', postProcessingScript: script }, { description: 'Orders', url: 'https://api.example.com/orders?t={token}', method: 'GET', validation: good }]));
      return { steps: d.spec.config.steps as Json[], todo: d.metadata.annotations[TODO_ANNOTATION] as string | undefined };
    };
    const simple = steps('// keep it\nvar body = response.getResponseBody();\nvar data = JSON.parse(body);\napi.setValue("token", data["result"][0].token);');
    expect(simple.todo).toBeUndefined();
    expect(simple.steps[0]!.extract).toEqual([{ name: 'token', source: 'json', path: '$["result"][0].token', secure: true }]);
    expect(extractValues(simple.steps[0]!.extract, { statusCode: 200, headers: {}, body: '{"result":[{"token":"t-1"}]}', latencyMs: 1 })).toEqual({ token: 't-1' });
    expect(simple.steps[1]!.url).toBe('https://api.example.com/orders?t={{token}}');
    const complex = steps('if (response.getStatusCode() !== 200) { api.fail("no") }');
    expect(complex.todo).toContain('Scripts before and after requests were left out');
    expect(complex.steps[0]!.extract ?? []).toEqual([]);
  });

  it('converts the steps of a browser test', () => {
    const css = (value: string) => ({ locators: [{ type: 'css', value }] });
    const { spec, metadata } = only({
      name: 'Buy something',
      type: 'BROWSER',
      enabled: false,
      frequencyMin: 15,
      script: {
        type: 'clickpath',
        events: [
          { type: 'navigate', description: 'Open the shop', url: 'https://shop.example.com/', validate: [{ type: 'text_match', match: 'Welcome', failIfFound: false }] },
          { type: 'click', description: 'Click on Kettle', target: css('a.kettle') },
          { type: 'keystrokes', description: 'Type the coupon', textValue: 'SAVE10', simulateReturnKey: true, target: css('#coupon') },
          { type: 'javascript', description: 'Scroll', javaScript: 'window.scrollTo(0,500)' },
        ],
      },
    });
    expect(spec).toMatchObject({ type: 'browser', enabled: false, intervalSeconds: 900 });
    expect(spec.config.steps.map((s: Json) => [s.action, s.selector ?? s.value])).toEqual([
      ['goto', 'https://shop.example.com/'],
      ['assert_page_contains', 'Welcome'],
      ['click', 'a.kettle'],
      ['fill', '#coupon'],
      ['press', '#coupon'],
    ]);
    expect(metadata.annotations[TODO_ANNOTATION]).toContain("1 part of the recording can't be converted");
  });
});
