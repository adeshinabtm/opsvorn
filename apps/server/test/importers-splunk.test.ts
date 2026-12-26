import { describe, expect, it } from 'vitest';
import { type ImportOptions, specProblem, TODO_ANNOTATION } from '../src/gitops/importers/common';
import type { ResultColumn } from '../src/gitops/importers/columns';
import { translateSpl, type SplResult } from '../src/gitops/importers/spl';
import type { Macros } from '../src/gitops/importers/splparse';
import { importSplunk } from '../src/gitops/importers/splunk';
import { tryParseSearch } from '../src/shared/search';
import type { Json } from './gitops-helpers';

const macros: Macros = new Map([
  ['web_logs', { args: [], definition: 'index=web sourcetype=access_combined', calculated: false }],
  ['by_host(1)', { args: ['h'], definition: 'host=$h$', calculated: false }],
]);
const eventTypes = new Map([['failed_login', 'sourcetype=auth "authentication failure"']]);

function spl(text: string): SplResult {
  const r = translateSpl(text, { macros, eventTypes, maxGroups: 4 });
  const searches = [...(r.events ? [r.events] : []), ...r.columns.flatMap((c) => c.queries).filter((q) => q.source === 'logs')];
  for (const { query } of searches) expect(tryParseSearch(query).error, query).toBeFalsy();
  return r;
}

/** `name = formula | search → measure ; …` */
const shown = (c: ResultColumn) =>
  `${c.name} = ${c.formula ?? 'a'} | ${c.queries.map((q) => (q.measure ? `${q.query} → ${q.measure.agg}${q.measure.field ? ` ${q.measure.field}` : ''}` : q.query)).join(' ; ')}`;
const columns = (text: string) => spl(text).columns.map(shown);

describe('Splunk searches', () => {
  it.each([
    ['index=web sourcetype=access_combined status>=500 | stats count', 'index:web source:access_combined @status:>=500'],
    ['index=main error OR failed NOT "connection reset" | stats count', 'index:main (error OR failed) -"connection reset"'],
    ['index=web status IN (500, 502, 503) uri_path!="/health*" | stats count', 'index:web @status:(500 OR 502 OR 503) @uri_path:* -@uri_path:/health*'],
    ['source="/var/log/nginx/*.log" "GET /cart" OR "POST /cart" | stats count', '@splunk.source:/var/log/nginx/*.log ("GET /cart" OR "POST /cart")'],
    ['index=web NOT (host=web-1 OR host=web-2) user!="" | stats count', 'index:web -(host:web-1 OR host:web-2) @user:*'],
    ['index=k8s kubernetes.namespace_name=prod log.level=error | stats count', 'index:k8s @kubernetes.namespace_name:prod status:error'],
    ['`web_logs` `by_host(web-1)` | stats count', 'index:web source:access_combined host:web-1'],
    ['eventtype=failed_login | stats count', 'source:auth "authentication failure"'],
    ['index=web | where like(uri_path, "/api/%") AND match(useragent, "(?i)bot|crawler") | stats count', 'index:web @uri_path:/api/* (@useragent:*bot* OR @useragent:*crawler*)'],
    ['index=web | where match(_raw, "timeout|refused") | stats count', 'index:web (*timeout* OR *refused*)'],
  ])('searches %s', (text, query) => {
    expect(columns(text)).toEqual([`count = a | ${query} → count`]);
  });

  it('calculates with columns, flags and units', () => {
    expect(columns('index=web | eval failed=if(status>=500,1,0) | timechart sum(failed) as failures avg(failed) as ratio')).toEqual([
      'failures = a | index:web @status:>=500 → count',
      'ratio = a / b | index:web @status:>=500 → count ; index:web → count',
    ]);
    expect(columns('index=web | eval ms=response_time*1000 | stats avg(ms) as avg p95(ms) as p95')).toEqual([
      'avg = a * 1000 | index:web → avg @response_time',
      'p95 = a * 1000 | index:web → p95 @response_time',
    ]);
    expect(columns('index=os | timechart avg(eval(100-pctIdle)) as busy')).toEqual(['busy = 100 - a | index:os → avg @pctIdle']);
    expect(columns('index=web | timechart per_minute(bytes) as rate per_day(orders)')).toEqual([
      'rate = per_minute(a) | index:web → sum @bytes',
      'per_day(orders) = per_second(a) * 86400 | index:web → sum @orders',
    ]);
    expect(columns('index=web | stats sum(bytes) as bytes by host | eval MB=round(bytes/1024/1024, 1) | fields host MB')).toEqual([
      'MB = a / 1024 / 1024 | index:web → sum @bytes',
    ]);
  });

  it('turns the values of case() into one query each', () => {
    expect(columns('index=web | eval kind=case(status<400,"ok",status<500,"client",true(),"server") | timechart count by kind')).toEqual([
      'ok = a | index:web @status:<400 → count',
      'client = a | index:web @status:<500 -@status:<400 → count',
      'server = a | index:web -@status:<400 -@status:<500 → count',
    ]);
  });

  it('keeps conditions on results apart from the search', () => {
    const r = spl('index=web | stats count(eval(status>=500)) as errors, count as total by uri_path, host | eval rate=round(errors/total*100,2) | where rate > 5 AND host="web-1"');
    expect(r.by).toEqual(['@uri_path', 'host']);
    expect(r.conditions).toHaveLength(1);
    const [condition] = r.conditions[0]!;
    expect(`${shown(condition!.column).replace(/^\S+/, 'rate')} ${condition!.op} ${condition!.value}`).toBe(
      'rate = a / b * 100 | index:web @status:>=500 host:web-1 → count ; index:web host:web-1 → count > 5',
    );
  });

  it('removes the guard against a division by zero', () => {
    const r = spl('index=web | stats count as total, count(eval(like(status,"5%"))) as errors | eval availability=if(total=0, 100, (1-errors/total)*100)');
    expect(shown(r.columns[2]!)).toBe('availability = (1 - a / b) * 100 | index:web @status:5* → count ; index:web → count');
  });

  it('counts groups and distinct values', () => {
    expect(columns('index=web | stats dc(clientip) as visitors')).toEqual(['visitors = a | index:web → cardinality @clientip']);
    expect(columns('index=web | dedup clientip | stats count')).toEqual(['count = a | index:web → cardinality @clientip']);
    expect(columns('index=web | stats count by clientip | stats count')).toEqual(['count = a | index:web → cardinality @clientip']);
    const again = spl('index=web | stats count by host status | stats sum(count) as total by host');
    expect(again.by).toEqual(['host']);
    expect(again.columns.map(shown)).toEqual(['total = a | index:web → count']);
  });

  it('reads times, order, limits and the shape of the result', () => {
    expect(spl('index=web earliest=-15m@m latest=now | stats count').window).toBe(900);
    expect(spl('index=web | bin _time span=1h | stats count by _time, status')).toMatchObject({ overTime: true, span: 3600, by: ['@status'] });
    expect(spl('index=web | top limit=20 uri_path')).toMatchObject({ limit: 20, order: 'desc', by: ['@uri_path'] });
    expect(spl('index=web | table _time host status _raw').events).toEqual({ query: 'index:web', columns: ['host', '@status', 'message'] });
    expect(spl('index=web | timechart span=1h count | stats avg(count) as average max(count) as peak').columns.map((c) => c.reduce)).toEqual(['avg', 'max']);
  });

  it('reads metrics', () => {
    const r = spl('| mstats avg(cpu.usage) as cpu WHERE index=metrics host=web* span=1m BY host');
    expect(r.columns.map(shown)).toEqual(['cpu = a | avg:cpu.usage{index:metrics host:web*} by {host}']);
    expect(r.columns[0]!.queries[0]!.source).toBe('metrics');
  });

  it('says what it leaves out', () => {
    expect(spl('index=web | stats count by status | eventstats sum(count) as total | eval pct=count/total*100').todos).toEqual([
      'The column "total" was left out: it compares rows with a total (eventstats)',
      'The column "pct" was left out: it compares rows with a total (eventstats)',
    ]);
    expect(spl('index=auth | rex "from (?<src_ip>[0-9.]+)" | stats count by src_ip').todos).toEqual([
      'Add a log pipeline with a regex processor that reads src_ip from the message: from (?<src_ip>[0-9.]+)',
    ]);
  });

  it.each([
    ['index=main | transaction session_id | stats avg(duration)', 'it groups lines into transactions'],
    ['index=main [search index=other | fields id] | stats count', 'it contains another search in square brackets'],
    ['index=_internal | stats count', "it searches Splunk's own logs"],
    ['index=web | eval hour=strftime(_time,"%H") | stats count by hour', 'it calculates with times'],
    ['index=web | stats avg(response_time) as rt by host | stats max(rt)', 'it aggregates the rows of a table again'],
  ])('refuses %s', (text, reason) => {
    expect(() => spl(text)).toThrow(reason);
  });
});

type Doc = { kind: string; metadata: { name: string; annotations?: Record<string, string> }; spec: Json };

function convert(files: Record<string, string | object>, opts: ImportOptions = {}) {
  const r = importSplunk(
    Object.entries(files).map(([name, content]) => ({ name, text: typeof content === 'string' ? content : JSON.stringify(content) })),
    opts,
  );
  const documents = r.documents as Doc[];
  for (const d of documents) expect([d.metadata.name, specProblem(d.kind, { ...d.spec })]).toEqual([d.metadata.name, null]);
  return { documents, skipped: r.skipped.map((s) => s.message), of: (name: string) => documents.find((d) => d.spec.name === name || d.spec.title === name)! };
}
const todos = (d: Doc) => d.metadata.annotations?.[TODO_ANNOTATION] ?? '';

const SAVED = String.raw`
[default]
dispatch.earliest_time = -5m
dispatch.latest_time = now

# Runs every five minutes
[Checkout errors by host]
search = index=web sourcetype=access_combined status>=500 \
| stats count by host \
| where count > 10
cron_schedule = */5 * * * *
enableSched = 1
counttype = number of events
relation = greater than
quantity = 0
alert.severity = 5
alert.suppress = 1
alert.suppress.period = 30m
action.email = 1
action.email.to = oncall@example.com, sre@example.com
action.slack = 1
action.slack.param.channel = #ops
action.slack.param.message = $name$: $result.host$ has $result.count$ errors. $results_link$
description = The shop answers with server errors.

[No heartbeat]
search = index=jobs "nightly backup finished"
counttype = number of events
relation = less than
quantity = 1
dispatch.earliest_time = -1d
cron_schedule = 0 6 * * *
enableSched = 1
actions = webhook,summary_index
action.webhook.param.url = https://hooks.example.com/x

[Weekly report]
search = index=web | stats count by host
cron_schedule = 0 6 * * 1
enableSched = 1

[Login failures jump]
search = index=auth action=failure
counttype = number of events
relation = rises by
quantity = 50%
disabled = 1
enableSched = 1
cron_schedule = */15 * * * *

[Error rate]
search = index=web | stats count as total count(eval(status>=500)) as errors by service | eval rate=errors/total*100
alert_condition = search rate > 5 total > 100
enableSched = 1
cron_schedule = */10 * * * *
`;

describe('Splunk alerts', () => {
  it('turns a grouped search with a condition into a monitor for each group', () => {
    const { of } = convert({ 'savedsearches.conf': SAVED }, { channelMap: { '#ops': 'Slack ops', 'oncall@example.com': 'On-call mail' } });
    const d = of('Checkout errors by host');
    expect(d.spec).toMatchObject({
      type: 'log',
      severity: 'critical',
      renotifyMinutes: 30,
      config: { window: 300, aggregation: 'sum', comparator: '>', thresholds: { critical: 10 }, multiAlert: true },
    });
    expect(d.spec.channels).toEqual(expect.arrayContaining(['Slack ops', 'On-call mail']));
    expect(d.spec.config.queries).toEqual([{ name: 'a', source: 'logs', query: 'index:web source:access_combined @status:>=500', measure: { agg: 'count' }, groupBy: ['host'] }]);
    expect(d.spec.config.message).toBe('The shop answers with server errors.\n\n{{monitor.name}}: {{group.host}} has {{value}} errors. {{monitor.url}}');
    expect(todos(d)).toContain('sre@example.com');
    expect(todos(d)).not.toContain('oncall@example.com');
  });

  it('keeps missing events, rises and disabled alerts', () => {
    const { of, skipped } = convert({ 'savedsearches.conf': SAVED });
    expect(of('No heartbeat').spec).toMatchObject({ severity: 'warning', config: { window: 86_400, comparator: '<', thresholds: { critical: 1 } } });
    expect(todos(of('No heartbeat'))).toContain('https://hooks.example.com/x');
    expect(of('Login failures jump').spec).toMatchObject({
      enabled: false,
      config: { comparator: '>=', thresholds: { critical: 50 }, detection: { mode: 'change', compareToSeconds: 900, changeType: 'percent' } },
    });
    expect(skipped).toEqual([expect.stringMatching(/^1 saved search has no alert condition.*Weekly report/)]);
  });

  it('calculates a rate and says which second condition is left', () => {
    const d = convert({ 'savedsearches.conf': SAVED }).of('Error rate');
    expect(d.spec.config).toMatchObject({ formula: 'a / b * 100', comparator: '>', thresholds: { critical: 5 }, aggregation: 'sum', multiAlert: true });
    expect(d.spec.config.queries.map((q: Json) => q.query)).toEqual(['index:web @status:>=500', 'index:web']);
    expect(todos(d)).toContain('> 100');
  });

  it('reads the answer of the REST API, with macros and event types from other files', () => {
    const saved = {
      entry: [
        {
          name: 'Failed logins',
          id: 'https://splunk.example.com:8089/servicesNS/nobody/auth/saved/searches/Failed%20logins%20with%20macros',
          content: { search: '`auth_logs` eventtype=failed_login | stats count', 'dispatch.earliest_time': '-15m', alert_type: 'number of events', alert_comparator: 'greater than', alert_threshold: '20', is_scheduled: true, cron_schedule: '*/15 * * * *' },
        },
      ],
      paging: { total: 40, perPage: 30, offset: 0 },
    };
    const files = {
      'saved.json': saved,
      'macros.conf': '[auth_logs]\ndefinition = index=auth\n',
      'eventtypes.conf': '[failed_login]\nsearch = "authentication failure"\n',
    };
    const { of, skipped } = convert(files);
    // The number of results of a search that returns one row is always 1.
    expect(of('Failed logins')).toBeUndefined();
    expect(skipped.join('\n')).toMatch(/40/);
    saved.entry[0]!.content.search = '`auth_logs` eventtype=failed_login';
    expect(convert(files).of('Failed logins').spec.config).toMatchObject({ window: 900, thresholds: { critical: 20 }, queries: [{ query: 'index:auth "authentication failure"' }] });
  });

  it('lets the local settings of an app win over the ones it was shipped with', () => {
    const { documents, of, skipped } = convert({
      'shop/local/savedsearches.conf': '[Errors]\nquantity = 50\ndisabled = 1\n',
      'shop/local/data/ui/views/shop.xml': '<dashboard><label>Changed</label><row><panel><html>Hi</html></panel></row></dashboard>',
      'shop/default/savedsearches.conf': '[Errors]\nsearch = index=web level=error\ncounttype = number of events\nrelation = greater than\nquantity = 5\nenableSched = 1\ncron_schedule = */5 * * * *\n',
      'shop/default/data/ui/views/shop.xml': '<dashboard><label>Shipped</label><row><panel><html>Hi</html></panel></row></dashboard>',
      'shop/default/app.conf': '[launcher]\nversion = 1.0\n',
      'shop/default/data/ui/nav/default.xml': '<nav><view name="shop"/></nav>',
    });
    expect(documents.map((d) => d.spec.name ?? d.spec.title)).toEqual(['Errors', 'Changed']);
    expect(of('Errors').spec).toMatchObject({ enabled: false, config: { thresholds: { critical: 50 } } });
    expect(skipped).toEqual(['2 files hold no alerts, dashboards, macros or event types: app.conf, default.xml']);
  });

  it('says what it cannot convert', () => {
    const alert = (search: string) => `[X]\nsearch = ${search}\ncounttype = number of events\nrelation = greater than\nquantity = 0\nenableSched = 1\ncron_schedule = */5 * * * *\n`;
    expect(convert({ 'savedsearches.conf': alert('`missing_macro` | stats count by host') }).skipped.join()).toContain('`missing_macro`');
    expect(convert({ 'savedsearches.conf': alert('| inputlookup assets.csv') }).skipped).toHaveLength(1);
    expect(convert({ 'savedsearches.conf.spec': '[<stanza name>]\nsearch = <string>\ncounttype = number of events\nrelation = greater than\nquantity = <integer>\n' }).documents).toEqual([]);
  });
});

const DASHBOARD = `<form version="1.1" theme="dark">
  <label>Shop overview</label>
  <description>Requests and errors of the shop</description>
  <search id="base"><query>index=web sourcetype=access_combined host=$host$</query><earliest>$time.earliest$</earliest><latest>$time.latest$</latest></search>
  <fieldset submitButton="false">
    <input type="time" token="time"><label>Time</label><default><earliest>-24h@h</earliest><latest>now</latest></default></input>
    <input type="dropdown" token="host"><label>Host</label><choice value="*">All</choice><default>*</default><fieldForLabel>host</fieldForLabel><fieldForValue>host</fieldForValue></input>
    <input type="text" token="q"><label>Words</label><default>*</default></input>
  </fieldset>
  <row>
    <panel><title>Requests</title><single><search base="base"><query>stats count</query></search><option name="rangeValues">[1000,5000]</option><option name="rangeColors">["0xDC4E41","0xF8BE34","0x53A051"]</option><option name="useColors">1</option></single></panel>
    <panel><single><title>Error rate</title><search base="base"><query>stats count(eval(status&gt;=500)) as e count as n | eval rate=round(e/n*100,2) | fields rate</query></search><option name="unit">%</option></single></panel>
  </row>
  <row>
    <panel><title>Requests by status</title><chart><search base="base"><query>timechart span=5m count by status</query></search><option name="charting.chart">area</option><option name="charting.chart.stackMode">stacked</option></chart></panel>
    <panel><title>Slowest pages</title><table><search><query>index=web $q$ | stats avg(duration) as avg p95(duration) as p95 count by uri | sort - p95 | head 10</query><earliest>-7d</earliest><latest>now</latest></search></table></panel>
  </row>
  <row>
    <panel depends="$clicked$"><title>Details</title><event><search><query>index=web uri=$clicked$</query></search></event></panel>
    <panel><event><title>Errors on $host$</title><search><query>index=web host=$host$ | table _time host uri status</query></search></event></panel>
    <panel><html><style>.x{color:red}</style><h2>Runbook</h2><p>See <a href="https://wiki.example.com/shop">the wiki</a>.</p></html></panel>
  </row>
</form>`;

describe('Splunk dashboards', () => {
  it('converts a Simple XML form with its inputs, base search and panels', () => {
    const d = convert({ 'shop.xml': DASHBOARD }).of('Shop overview');
    expect(d.spec).toMatchObject({ description: 'Requests and errors of the shop', defaultRange: '1d' });
    expect(d.spec.variables).toEqual([
      { name: 'host', tag: 'host', source: 'logs', default: '*' },
      { name: 'q', tag: 'message', source: 'logs', default: '*' },
    ]);
    expect(d.spec.widgets.map((w: Json) => [w.type, w.title, w.layout.y])).toEqual([
      ['query_value', 'Requests', 0],
      ['query_value', 'Error rate', 0],
      ['timeseries', 'Requests by status', 3],
      ['table', 'Slowest pages', 3],
      ['log_stream', 'Errors on $host', 8],
      ['note', '', 8],
    ]);
    const [requests, rate, byStatus, pages, events, note] = d.spec.widgets.map((w: Json) => w.options);
    expect(requests.queries[0].query).toBe('index:web source:access_combined host:$host');
    expect(requests.conditionalFormats).toEqual([
      { comparator: '>', value: 5000, color: 'green' },
      { comparator: '>', value: 1000, color: 'amber' },
      { comparator: '<=', value: 1000, color: 'red' },
    ]);
    expect(rate).toMatchObject({ unit: '%', precision: 2, formulas: [{ formula: 'a / b * 100', alias: 'rate' }] });
    expect(byStatus).toMatchObject({ display: 'area', stacked: true, queries: [{ groupBy: ['@status'] }] });
    expect(pages).toMatchObject({ limit: 10, sort: { by: 'b', order: 'desc' }, aliases: { a: 'avg', b: 'p95', c: 'count' } });
    expect(events).toMatchObject({ query: 'index:web host:$host', columns: ['host', '@uri', '@status'] });
    expect(note.text).toBe('## Runbook\nSee [the wiki](https://wiki.example.com/shop).');
    expect(todos(d)).toMatch(/left out.*own time range \(1w\)/);
  });

  it('converts a dashboard of Dashboard Studio', () => {
    const studio = {
      title: 'API',
      inputs: { t: { type: 'input.timerange', options: { token: 'global_time', defaultValue: '-4h@m,now' } } },
      dataSources: {
        reqs: { type: 'ds.search', options: { query: 'index=api | timechart count by host' } },
        errors: { type: 'ds.search', options: { query: 'index=api level=error | stats count' } },
      },
      visualizations: {
        a: { type: 'splunk.line', title: 'Requests', dataSources: { primary: 'reqs' } },
        b: { type: 'splunk.singlevalue', title: 'Errors', dataSources: { primary: 'errors' } },
        c: { type: 'splunk.markdown', options: { markdown: '# On-call\nCall the platform team.' } },
      },
      layout: {
        type: 'grid',
        structure: [
          { item: 'a', type: 'block', position: { x: 0, y: 0, w: 800, h: 300 } },
          { item: 'b', type: 'block', position: { x: 800, y: 0, w: 400, h: 300 } },
          { item: 'c', type: 'block', position: { x: 0, y: 300, w: 1200, h: 200 } },
        ],
      },
    };
    const d = convert({ 'api.json': studio }).of('API');
    expect(d.spec.defaultRange).toBe('4h');
    expect(d.spec.widgets.map((w: Json) => [w.type, w.title, w.layout.x, w.layout.w])).toEqual([
      ['timeseries', 'Requests', 0, 8],
      ['query_value', 'Errors', 8, 4],
      ['note', '', 0, 12],
    ]);
    expect(d.spec.widgets[1].options.queries[0].query).toBe('index:api status:error');
  });

  it('keeps a panel it cannot convert as a note with its search', () => {
    const xml = '<dashboard><label>Assets</label><row><panel><title>Owners</title><table><search><query>| inputlookup assets.csv | stats count by owner</query></search></table></panel></row></dashboard>';
    const [w] = convert({ 'assets.xml': xml }).of('Assets').spec.widgets;
    expect(w).toMatchObject({ type: 'note', title: 'Owners' });
    expect(w.options.text).toContain('| inputlookup assets.csv');
  });
});

it('leaves backticks alone that are no macros', () => {
  expect(translateSpl('index=web | rex field=uri "^/(?<shop>[^/`]+)" | search "a`b c`d" | stats count', { macros, eventTypes, maxGroups: 4 }).columns).toHaveLength(1);
});
