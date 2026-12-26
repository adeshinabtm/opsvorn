import { describe, expect, it } from 'vitest';
import type { ResultColumn } from '../src/gitops/importers/columns';
import { type ImportOptions, specProblem, TODO_ANNOTATION } from '../src/gitops/importers/common';
import { importNewRelic } from '../src/gitops/importers/newrelic';
import { readScript } from '../src/gitops/importers/newrelic-scripts';
import { translateNrql } from '../src/gitops/importers/nrql';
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

const nrql = (text: string) => translateNrql(text, { variables: new Map([['app', 'app_name']]) });
const columns = (text: string) => nrql(text).columns.map((c) => `${c.name} = ${shown(c)}`.replace(/\uE000(\w+)\uE001/g, '$$$1'));

function convert(doc: unknown, opts: ImportOptions = {}) {
  const r = importNewRelic([{ name: 'export.json', text: typeof doc === 'string' ? doc : JSON.stringify(doc) }], opts);
  for (const d of r.documents) expect(specProblem(d.kind, d.spec), JSON.stringify(d.spec).slice(0, 400)).toBeNull();
  return r;
}
const only = (doc: unknown, opts?: ImportOptions): Json => {
  const r = convert(doc, opts);
  expect(r.skipped).toEqual([]);
  expect(r.documents).toHaveLength(1);
  return r.documents[0]!;
};
const specs = (doc: unknown): Json[] => convert(doc).documents.map((d) => d.spec);
const todo = (doc: Json) => doc.metadata.annotations[TODO_ANNOTATION] ?? '';

describe('New Relic queries', () => {
  it.each([
    ["SELECT count(*) FROM Transaction WHERE appName = 'checkout'", ['Count = a | entry:true service:checkout → count']],
    ["SELECT percentile(duration, 50, 95) FROM Transaction WHERE transactionType = 'Web'", ['p50 duration = a | entry:true kind:server → p50 @duration | millisecond ×0.001', 'p95 duration = a | entry:true kind:server → p95 @duration | millisecond ×0.001']],
    ["SELECT percentage(count(*), WHERE error IS true) AS 'Error rate' FROM Transaction", ['Error rate = a | entry:true → error_rate | percent']],
    ['SELECT rate(count(*), 1 minute) FROM Transaction FACET appName TIMESERIES', ['Count per minute = per_minute(a) | entry:true → count']],
    ["SELECT filter(count(*), WHERE httpResponseCode LIKE '5%') / count(*) * 100 AS 'Failed' FROM Transaction WHERE appName LIKE 'shop-%'", ['Failed = a / b * 100 | entry:true service:shop-* http.status_code:5* → count ; entry:true service:shop-* → count']],
    ["SELECT count(*) FROM TransactionError WHERE error.class != 'NotFound' FACET error.class, appName", ['Count = a | entry:true status:error -@error.type:NotFound → count']],
    ["SELECT count(*) FROM Log WHERE level IN ('ERROR', 'fatal') AND message LIKE '%connection reset%' TIMESERIES", ['Count = a | (status:error OR status:critical) *connection\\ reset* → count']],
    ["SELECT average(cpuPercent) FROM SystemSample WHERE hostname LIKE 'web-%' FACET hostname", ['Average cpu percent = 100 - a | avg:system.cpu.idle{host:web-*} by {host} | percent']],
    ['SELECT max(diskUsedPercent) FROM StorageSample FACET hostname, mountPoint', ['Highest disk used percent = a | max:system.disk.in_use{*} by {host,mount} | fraction ×100']],
    ['SELECT rate(sum(shop.orders.count), 1 minute) FROM Metric FACET country LIMIT 5', ['Total shop orders count per minute = a * 60 | sum:shop.orders.count{*} by {country}.as_rate()']],
    ["FROM Span SELECT average(duration.ms) WHERE db.system = 'postgresql' FACET service.name", ['Average duration ms = a | @db.system:postgresql → avg @duration | millisecond']],
    [
      "SELECT count(*) FROM Transaction WHERE appName = {{app}} FACET CASES(WHERE httpResponseCode LIKE '2%' AS 'fine', WHERE httpResponseCode LIKE '5%' AS 'broken')",
      ['fine = a | entry:true service:$app_name http.status_code:2* → count', 'broken = a | entry:true service:$app_name http.status_code:5* → count'],
    ],
  ])('translates %s', (text, expected) => {
    expect(columns(text)).toEqual(expected);
  });

  it('keeps groups, the limit and the time', () => {
    expect(nrql('SELECT average(duration) FROM Transaction FACET name LIMIT 7 SINCE 30 minutes ago')).toMatchObject({ by: ['resource'], limit: 7, order: 'desc', window: 1800, overTime: false });
    expect(nrql('SELECT count(*) FROM Transaction COMPARE WITH 1 week ago TIMESERIES')).toMatchObject({ overTime: true, todos: ['It also showed the numbers of 1 week earlier, which were left out'] });
  });

  it('lists logs and counts incidents', () => {
    expect(nrql("SELECT * FROM Log WHERE level = 'ERROR' LIMIT 50").events).toMatchObject({ query: 'status:error' });
    expect(nrql("SELECT count(*) FROM NrAiIncident WHERE event = 'open'").alerts).toBe('count');
  });

  it.each([
    ['SELECT count(*) FROM MobileSession', 'it is about mobile apps'],
    ['SELECT funnel(session, WHERE a = 1) FROM PageAction', 'it is a funnel of steps'],
    ['SELECT count(* FROM Transaction', 'it can\'t be read from "FROM Transaction" on'],
  ])('says why not: %s', (text, reason) => {
    expect(() => nrql(text)).toThrow(Untranslatable);
    expect(() => nrql(text)).toThrow(reason);
  });
});

describe('New Relic alert conditions', () => {
  const term = (over: Json = {}) => ({ operator: 'ABOVE', priority: 'CRITICAL', threshold: 1.5, thresholdDuration: 300, thresholdOccurrences: 'ALL', ...over });
  const condition = (over: Json = {}): Json => ({
    id: '1', name: 'Checkout is slow', type: 'STATIC', enabled: true, policyId: '77', signal: { aggregationWindow: 60 },
    nrql: { query: "SELECT percentile(duration, 95) FROM Transaction WHERE appName = 'checkout' FACET name" }, terms: [term()], ...over,
  });

  it('converts conditions with their policy, message and runbook', () => {
    const doc = only({
      policies: [{ id: 77, name: 'Shop' }],
      nrqlConditions: [condition({ description: 'p95 of **{{tags.name}}** is high', runbookUrl: 'https://wiki.example.com/slow', terms: [term(), term({ priority: 'WARNING', threshold: 1 })] })],
    }, { channelMap: { 'policy:Shop': 'pager' } });
    expect(doc.spec).toMatchObject({
      name: 'Checkout is slow', type: 'apm', severity: 'critical', tags: ['policy:Shop', 'source:new-relic'], channels: ['pager'],
      config: {
        queries: [{ source: 'spans', query: 'entry:true service:checkout', measure: { agg: 'p95', field: '@duration' }, groupBy: ['resource'] }],
        window: 300, aggregation: 'overall', comparator: '>', thresholds: { critical: 1500, warning: 1000 }, multiAlert: true, notifyOnWarn: true,
        message: 'p95 of **{{group}}** is high\n\nRunbook: https://wiki.example.com/slow',
      },
    });
    expect(doc.metadata.annotations['opsvorn.com/imported-from']).toBe('new-relic:condition:1');
  });

  it('is only true when every value of the time was over the threshold', () => {
    const cpu = (over: Json) => only(condition({ nrql: { query: 'SELECT average(cpuPercent) FROM SystemSample FACET hostname' }, ...over })).spec.config;
    expect(cpu({ terms: [term({ threshold: 90 })] })).toMatchObject({ formula: '100 - a', aggregation: 'min', comparator: '>', thresholds: { critical: 90 } });
    expect(cpu({ terms: [term({ threshold: 90, thresholdOccurrences: 'AT_LEAST_ONCE' })] })).toMatchObject({ aggregation: 'max', comparator: '>' });
    expect(cpu({ terms: [term({ operator: 'BELOW', threshold: 5 })] })).toMatchObject({ aggregation: 'max', comparator: '<', thresholds: { critical: 5 } });
    expect(cpu({ terms: [term({ threshold: 90 })], expiration: { expirationDuration: 600, openViolationOnExpiration: true } })).toMatchObject({ noData: { action: 'alert' } });
  });

  it('turns baselines into anomaly detection', () => {
    const { spec } = only(condition({ type: 'BASELINE', enabled: false, baselineDirection: 'LOWER_ONLY', terms: [term({ threshold: 3 })] }));
    expect(spec).toMatchObject({ enabled: false, config: { detection: { mode: 'anomaly', deviations: 3, direction: 'below' } } });
  });

  it('converts conditions on hosts, and names what it can\'t', () => {
    const critical_threshold = { value: 90, duration_minutes: 5, time_function: 'all' };
    const doc = {
      infrastructureConditions: [
        { id: 9, type: 'infra_metric', name: 'Disk is full', enabled: true, event_type: 'StorageSample', select_value: 'diskUsedPercent', comparison: 'above', where_clause: "(`hostname` LIKE '%db%')", critical_threshold },
        { id: 10, type: 'infra_host_not_reporting', name: 'Host is gone', enabled: true, critical_threshold: { duration_minutes: 10 } },
        { id: 11, type: 'infra_process_running', name: 'nginx runs', enabled: true, critical_threshold },
      ],
      nrqlConditions: [condition({ name: 'Mobile crashes', nrql: { query: 'SELECT count(*) FROM MobileCrash' } })],
    };
    const found = specs(doc);
    expect(found.map((s) => [s.name, s.config.thresholds.critical, s.config.queries[0].query])).toEqual([
      ['Disk is full', 0.9, 'avg:system.disk.in_use{host:*db*} by {host,mount}'],
      ['Host is gone', 0, 'avg:system.cpu.idle{*} by {host}'],
    ]);
    expect(found[1]!.config.noData).toMatchObject({ action: 'alert' });
    expect(convert(doc).skipped.map((s) => s.name)).toEqual(['nginx runs', 'Mobile crashes']);
  });

  it('reads conditions of Terraform and the older API', () => {
    const doc = only('name: Slow\nenabled: true\ntype: static\nnrql:\n  query: SELECT average(duration) FROM Transaction\n  evaluation_offset: 3\nterms:\n  - priority: critical\n    operator: above\n    threshold: 2\n    duration: 5\n    time_function: any\n');
    expect(doc.spec).toMatchObject({ name: 'Slow', type: 'apm', config: { comparator: '>', thresholds: { critical: 2000 } } });
  });
});

describe('New Relic dashboards', () => {
  const widget = (title: string, kind: string, query: string, at: [number, number, number, number], more: Json = {}) => ({
    title, layout: { column: at[0], row: at[1], width: at[2], height: at[3] }, visualization: { id: kind }, rawConfiguration: { nrqlQueries: [{ accountId: 1, query }], ...more },
  });
  const dashboard = {
    name: 'Shop overview',
    variables: [
      { name: 'app', title: 'Application', type: 'NRQL', defaultValues: [{ value: { string: '*' } }], nrqlQuery: { query: 'SELECT uniques(appName) FROM Transaction' } },
      { name: 'country', title: 'Country', type: 'ENUM', items: [{ value: 'de' }], defaultValues: [{ value: { string: 'de' } }] },
    ],
    pages: [
      {
        name: 'Traffic',
        widgets: [
          widget('Requests', 'viz.line', 'SELECT count(*) FROM Transaction WHERE appName IN ({{app}}) FACET name LIMIT 5 TIMESERIES AUTO', [1, 1, 6, 3]),
          widget('Errors', 'viz.billboard', "SELECT percentage(count(*), WHERE error IS true) AS 'Failed' FROM Transaction", [7, 1, 3, 3], { thresholds: [{ alertSeverity: 'WARNING', value: 1 }, { alertSeverity: 'CRITICAL', value: 5 }] }),
          widget('Slowest', 'viz.table', 'SELECT count(*), average(duration) FROM Transaction FACET name LIMIT 20', [1, 4, 6, 4]),
          widget('Orders', 'viz.bar', 'SELECT sum(shop.orders.count) FROM Metric WHERE country = {{country}} FACET product', [7, 4, 6, 4]),
          { title: '', layout: { column: 1, row: 8, width: 12, height: 2 }, visualization: { id: 'viz.markdown' }, rawConfiguration: { text: '# Runbooks\n![plan](https://example.com/plan.png)' } },
        ],
      },
      {
        name: 'Rest',
        widgets: [
          widget('Errors in the logs', 'logger.log-table-widget', "SELECT * FROM Log WHERE level = 'ERROR'", [1, 1, 12, 4]),
          widget('Crashes', 'viz.line', 'SELECT count(*) FROM MobileCrash TIMESERIES', [1, 5, 6, 3]),
        ],
      },
    ],
  };

  it('makes a dashboard of every page', () => {
    const r = convert(dashboard);
    expect(r.skipped).toEqual([]);
    expect(r.documents.map((d) => [d.kind, d.spec.title])).toEqual([['Dashboard', 'Shop overview: Traffic'], ['Dashboard', 'Shop overview: Rest']]);
    const [traffic, rest] = specs(dashboard);
    expect(traffic!.variables).toMatchObject([{ name: 'app', tag: 'service', default: '*' }, { name: 'country', tag: 'country', default: 'de' }]);
    expect(rest!.variables ?? []).toEqual([]);
    expect(traffic!.widgets.map((w: Json) => [w.type, w.title, w.layout.x, w.layout.w])).toEqual([
      ['timeseries', 'Requests', 0, 6], ['query_value', 'Errors', 6, 3], ['table', 'Slowest', 0, 6], ['toplist', 'Orders', 6, 6], ['note', '', 0, 12],
    ]);
    expect(traffic!.widgets[1].options).toMatchObject({ unit: 'percent', conditionalFormats: [{ comparator: '>', value: 5, color: 'red' }, { comparator: '>', value: 1, color: 'amber' }] });
    expect(traffic!.widgets[4].options.text).toBe('# Runbooks\n[plan](https://example.com/plan.png)');
    expect(rest!.widgets.map((w: Json) => w.type)).toEqual(['log_stream', 'note']);
    expect(rest!.widgets[1].options.text).toContain('it is about mobile apps');
  });

  it('reads the answers of the API', () => {
    const doc = { ...dashboard, guid: 'MXxWSVp8REFTSEJPQVJEfDE', pages: [dashboard.pages[1]] };
    const r = convert({ data: { actor: { entity: doc } } });
    expect(r.documents.map((d) => d.spec.title)).toEqual(['Shop overview']);
    expect(convert({ data: { actor: { entitySearch: { results: { entities: [{ guid: 'x', name: 'Shop overview' }] } } } } }).skipped).toEqual([]);
  });
});

describe('New Relic scripts', () => {
  it('follows requests, values and checks', () => {
    const r = readScript(`
      const assert = require('assert');
      const base = 'https://api.example.com/v1';
      const options = { url: base + '/login', headers: { Accept: 'application/json' } };
      options.json = { user: 'probe', password: $secure.PROBE_PASSWORD };
      $http.post(options, function (err, response, body) {
        if (err) throw err;
        assert.equal(response.statusCode, 200, 'login failed');
        const token = body.token;
        $http.get({ url: \`\${base}/orders\`, qs: { limit: 5 }, headers: { Authorization: 'Bearer ' + token } }, (err, response, body) => {
          const orders = JSON.parse(body);
          assert.ok(orders.items.length > 0, 'no orders');
          assert(orders.items[0].id);
          if (response.statusCode !== 200) { throw new Error('orders failed'); }
        });
      });`);
    expect(r).toMatchObject({ secrets: ['PROBE_PASSWORD'], left: { checks: 0, actions: 0 } });
    expect(r.requests).toMatchObject([
      { method: 'POST', url: 'https://api.example.com/v1/login', headers: { Accept: 'application/json' }, body: '{"user":"probe","password":"{{PROBE_PASSWORD}}"}', checks: [{ source: 'status', operator: 'eq', target: 200 }], extract: [{ name: 'token', source: 'json', path: '$.token' }] },
      {
        method: 'GET', url: 'https://api.example.com/v1/orders', headers: { Authorization: 'Bearer {{token}}' },
        checks: [{ source: 'json', property: '$.items.length', operator: 'gt', target: 0 }, { source: 'json', property: '$.items[0].id', operator: 'exists' }, { source: 'status', operator: 'eq', target: 200 }],
      },
    ]);
  });

  it('follows newer libraries and functions of the script', () => {
    const r = readScript(`
      const got = require('got');
      async function visit(path, code = 200) {
        const response = await got('https://shop.example.com' + path, { throwHttpErrors: false });
        assert.strictEqual(response.statusCode, code);
      }
      await visit('/');
      await visit('/missing', 404);`);
    expect(r.requests.map((q) => [q.url, q.checks[0]!.target])).toEqual([['https://shop.example.com/', 200], ['https://shop.example.com/missing', 404]]);
  });

  it('follows the steps of a browser', () => {
    const r = readScript(`
      const By = $selenium.By;
      await $webDriver.get('https://shop.example.com/login');
      const email = await $webDriver.wait($selenium.until.elementLocated(By.id('email')), 10000);
      await email.sendKeys('probe@example.com');
      await $webDriver.findElement(By.css('button[type=submit]')).click();
      await $webDriver.wait($selenium.until.titleContains('My account'), 5000);
      assert.equal(await $webDriver.findElement(By.xpath('//h1')).getText(), 'Hello');`);
    // Waiting for the field isn't a step of its own: every action waits for its element.
    expect(r.steps).toEqual([
      { action: 'goto', value: 'https://shop.example.com/login' },
      { action: 'fill', selector: '[id="email"]', value: 'probe@example.com' },
      { action: 'click', selector: 'button[type=submit]' },
      { action: 'assert_title', operator: 'contains', value: 'My account' },
      { action: 'assert_text', locator: { xpath: '//h1' }, operator: 'equals', value: 'Hello' },
    ]);
  });

  it.each([
    ["for (const u of urls) { $http.get('https://a.example.com', function () {}); }", 'its script makes requests in a loop'],
    ['$http.get(where(), cb);', 'its script works out'],
  ])('says why not: %s', (source, reason) => {
    expect(() => readScript(source)).toThrow(reason);
  });
});

describe('New Relic synthetic monitors', () => {
  const monitor = (over: Json): Json => ({ guid: 'G1', name: 'Shop', monitorType: 'SIMPLE', monitoredUrl: 'https://shop.example.com/', period: 5, tags: [], ...over });

  it('converts monitors that open one address', () => {
    const tags = [{ key: 'team', values: ['storefront'] }, { key: 'responseValidationText', values: ['Welcome'] }, { key: 'publicLocation', values: ['Frankfurt, DE'] }];
    expect(only(monitor({ period: 1, tags })).spec).toMatchObject({
      type: 'http', intervalSeconds: 60, tags: ['team:storefront', 'source:new-relic'],
      config: { url: 'https://shop.example.com/', expectedStatus: '200-399', assertions: [{ source: 'body', operator: 'contains', target: 'Welcome' }] },
    });
    expect(only({ name: 'Old', type: 'SIMPLE', frequency: 10, uri: 'https://shop.example.com/old', status: 'DISABLED', options: { treatRedirectAsFailure: true } }).spec).toMatchObject({
      enabled: false, intervalSeconds: 600, config: { followRedirects: false, expectedStatus: '200-299' },
    });
    expect(only({ name: 'Certificate', monitorType: 'CERT_CHECK', domain: 'shop.example.com', period: 'EVERY_DAY', numberDaysToFailBeforeCertExpires: 21 }).spec).toMatchObject({
      type: 'tls', intervalSeconds: 86_400, config: { host: 'shop.example.com', port: 443, minDaysRemaining: 21 },
    });
    expect(only(monitor({ monitorType: 'BROWSER' })).spec).toMatchObject({ type: 'browser', config: { steps: [{ action: 'goto', value: 'https://shop.example.com/' }] } });
  });

  it('converts recorded steps', () => {
    const steps = [
      { ordinal: 1, type: 'ASSERT_TITLE', values: ['%=', 'Shop'] },
      { ordinal: 0, type: 'NAVIGATE', values: ['https://shop.example.com/'] },
      { ordinal: 2, type: 'TEXT_ENTRY', values: ['search', 'blue mug'] },
      { ordinal: 3, type: 'SECURE_TEXT_ENTRY', values: ['#password', 'SHOP_PASSWORD'] },
      { ordinal: 4, type: 'ASSERT_ELEMENT', values: ["//ul[@id='results']/li", 'visible', 'true'] },
    ];
    const doc = only(monitor({ monitorType: 'STEP_MONITOR', steps }));
    expect(doc.spec.config.steps).toEqual([
      { action: 'goto', value: 'https://shop.example.com/' },
      { action: 'assert_title', operator: 'contains', value: 'Shop' },
      { action: 'fill', selector: '[id="search"]', value: 'blue mug' },
      { action: 'fill', selector: '#password', value: '{{SHOP_PASSWORD}}' },
      { action: 'assert_visible', locator: { xpath: "//ul[@id='results']/li" } },
    ]);
    expect(todo(doc)).toContain('Create the variable SHOP_PASSWORD');
  });

  it('converts scripts to one request or to the steps of an API test', () => {
    const script = (text: string) => ({ monitorType: 'SCRIPT_API', monitoredUrl: null, script: { text } });
    expect(only(monitor(script("$http.get({ url: 'https://api.example.com/health', qs: { deep: 1 } }, function (e, r, b) { assert.equal(r.statusCode, 204); });"))).spec).toMatchObject({
      type: 'http', config: { url: 'https://api.example.com/health?deep=1', expectedStatus: '204' },
    });
    const two = only(monitor(script("$http.get('https://api.example.com/a', function (e, r, b) { const id = JSON.parse(b).id; $http.get('https://api.example.com/b/' + id, function () {}); });"))).spec;
    expect(two).toMatchObject({ type: 'api', config: { steps: [{ name: '1. GET /a', extract: [{ name: 'id', source: 'json', path: '$.id' }], assertions: [{ source: 'status', operator: 'lt', target: 400 }] }, { url: 'https://api.example.com/b/{{id}}' }] } });
  });

  it('keeps passwords out of the documents and names missing scripts', () => {
    const r = convert([
      monitor({ name: 'Signed', monitorType: 'SCRIPT_API', script: { text: "$http.get({ url: 'https://api.example.com/', headers: { 'X-Api-Key': 'abc-123' } }, function () {});" } }),
      monitor({ name: 'Unknown', monitorType: 'SCRIPT_BROWSER' }),
    ]);
    expect(JSON.stringify(r.documents)).not.toContain('abc-123');
    expect(r.skipped).toMatchObject([{ name: 'unknown', message: expect.stringContaining("doesn't contain its script") }]);
  });
});
