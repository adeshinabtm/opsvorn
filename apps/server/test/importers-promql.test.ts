import { describe, expect, it } from 'vitest';
import { parsePromQL, regexGlobs } from '../src/gitops/importers/promparse';
import { type Condition, promConditions, translatePromQL } from '../src/gitops/importers/promql';
import { tryParseMetricExpression } from '../src/shared/metrics-query';

const translate = (query: string, opts: Partial<Parameters<typeof translatePromQL>[1]> = {}) => {
  const todos = new Set<string>();
  const out = translatePromQL(query, { todos, ...opts });
  const parsed = tryParseMetricExpression(out.text);
  if (!parsed.ok) throw new Error(`${out.text}: ${parsed.error}`);
  return { ...out, todos: [...todos] };
};
const text = (query: string, opts?: Parameters<typeof translate>[1]) => translate(query, opts).text;

const conditions = (query: string, forSeconds = 0): Array<Condition & { todos: string[] }> => {
  const todos = new Set<string>();
  return promConditions(parsePromQL(query), forSeconds, { todos }).map((c) => {
    const parsed = tryParseMetricExpression(c.query);
    if (!parsed.ok) throw new Error(`${c.query}: ${parsed.error}`);
    return { ...c, todos: [...todos] };
  });
};

describe('PromQL in charts', () => {
  it.each([
    ['sum(rate(http_requests_total{job="api"}[5m])) by (code)', 'sum:http_requests_total{job:api} by {code}.as_rate()'],
    ['100 - (avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)', '100 - avg:node_cpu_seconds_total{mode:idle} by {instance}.as_rate() * 100'],
    [
      '(node_memory_MemTotal_bytes - node_memory_MemAvailable_bytes) / node_memory_MemTotal_bytes * 100',
      '(avg:node_memory_MemTotal_bytes{*} by {instance} - avg:node_memory_MemAvailable_bytes{*} by {instance}) / avg:node_memory_MemTotal_bytes{*} by {instance} * 100',
    ],
    [
      'sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))',
      'sum:http_requests_total{status:5??}.as_rate() / sum:http_requests_total{*}.as_rate()',
    ],
    [
      'histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[5m])))',
      'histogram_quantile(sum:http_request_duration_seconds_bucket{*} by {le,route}.as_rate(), 0.95)',
    ],
    [
      'topk(5, sum by (pod) (rate(container_cpu_usage_seconds_total{image!=""}[5m])))',
      'top(sum:container_cpu_usage_seconds_total{image} by {pod}.as_rate(), 5)',
    ],
    ['node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"}', 'avg:node_filesystem_avail_bytes{fstype NOT IN (tmpfs, overlay)} by {instance}'],
    ['irate(node_network_receive_bytes_total{device!="lo"}[5m]) * 8', 'sum:node_network_receive_bytes_total{!device:lo} by {device}.as_rate() * 8'],
    ['time() - node_boot_time_seconds{instance="a:9100"}', 'age(avg:node_boot_time_seconds{instance:a:9100} by {instance})'],
    ['probe_ssl_earliest_cert_expiry - time()', '-1 * age(avg:probe_ssl_earliest_cert_expiry{*} by {instance})'],
    ['sum(up) or vector(0)', 'default_zero(sum:up{*})'],
    ['count(count by (instance) (node_uname_info))', 'count_not_null(count:node_uname_info{*} by {instance})'],
    ['count(up == 0)', 'count:up{*} - sum:up{*}'],
    ['count by (job) (up == 1)', 'sum:up{*} by {job}'],
    ['max(sum by (pod) (rate(x_total[1m])))', "combine(sum:x_total{*} by {pod}.as_rate(), 'max')"],
    ['avg by (instance) (sum by (instance, cpu) (rate(x_total[1m])))', "combine(sum:x_total{*} by {instance,cpu}.as_rate(), 'avg', 'instance')"],
    ['count by (job) (count by (job, cpu) (x))', "combine(count:x{*} by {job,cpu}, 'count', 'job')"],
    ['max by (ns) (sum by (ns, pod) (a) / sum by (ns, pod) (b))', "combine(sum:a{*} by {ns,pod} / sum:b{*} by {ns,pod}, 'max', 'ns')"],
    ['avg(histogram_quantile(0.9, sum by (le, pod) (rate(x_bucket[1m]))))', "combine(histogram_quantile(sum:x_bucket{*} by {le,pod}.as_rate(), 0.9), 'avg')"],
    ['count by (ns) (restarts > 5)', "combine(cutoff_min(avg:restarts{*} by {ns,instance}, 5), 'count', 'ns')"],
    ['sum(topk(3, sum by (pod) (x)))', "combine(top(sum:x{*} by {pod}, 3), 'sum')"],
    ['sum(100 * a / b)', "combine(100 * avg:a{*} by {instance} / avg:b{*} by {instance}, 'sum')"],
    ['max_over_time(process_open_fds[10m])', "moving_rollup(avg:process_open_fds{*} by {instance}, '10m', 'max')"],
    ['sum(increase(orders_total[1h]))', "moving_rollup(sum:orders_total{*}.as_count(), '1h', 'sum')"],
    ['sum(node_load1 offset 1d)', "timeshift(sum:node_load1{*}, '-1d')"],
    ['sum(a_bytes - b_bytes) by (pod)', 'sum:a_bytes{*} by {pod} - sum:b_bytes{*} by {pod}'],
    ['avg(1 - rate(node_cpu_seconds_total{mode="idle"}[1m]))', '1 - avg:node_cpu_seconds_total{mode:idle}.as_rate()'],
    ['queue_depth > 10', 'cutoff_min(avg:queue_depth{*} by {instance}, 10)'],
    ['clamp_max(up, 1)', 'clamp_max(avg:up{*} by {instance}, 1)'],
    ['deriv(queue_depth[5m])', "moving_rollup(derivative(avg:queue_depth{*} by {instance}), '5m', 'avg')"],
    ['sum(job:requests:rate5m{env="prod eu"})', 'sum:job_requests_rate5m{env:"prod eu"}'],
    ['sum(rate(x_total{a=~"b.*|c", d=~".+", e=~".*", f=""}[1m]))', 'sum:x_total{a IN (b*, c), d, !f}.as_rate()'],
    ['sum(:node_memory_MemAvailable_bytes:sum{a!~"b.*|c", e=~"x|"})', 'sum:node_memory_MemAvailable_bytes_sum{a NOT IN (b*, c), (e:x OR !e)}'],
    ['-sum(rate(tx_total[1m]))', '-1 * sum:tx_total{*}.as_rate()'],
    ['sum by (namespace) (max by (namespace, pod) (kube_pod_container_resource_requests))', "combine(max:kube_pod_container_resource_requests{*} by {namespace,pod}, 'sum', 'namespace')"],
  ])('%s', (query, expected) => {
    expect(text(query)).toBe(expected);
  });

  it('groups plain selectors by what the legend shows, or not at all for one number', () => {
    expect(text('node_load1', { hints: ['nodename'] })).toBe('avg:node_load1{*} by {nodename}');
    expect(text('node_load1', { single: true })).toBe('avg:node_load1{*}');
    expect(text('sum(rate(a_total[5m])) by (job) / b_limit')).toBe('sum:a_total{*} by {job}.as_rate() / avg:b_limit{*} by {job}');
  });

  it('leaves out joins that only add labels, and says so', () => {
    const out = translate('sum by (nodename) (rate(node_disk_read_bytes_total[5m]) * on(instance) group_left(nodename) node_uname_info)');
    expect(out.text).toBe('sum:node_disk_read_bytes_total{*} by {nodename}.as_rate()');
    expect(out.todos).toEqual([expect.stringContaining('node_uname_info')]);
  });

  it('reads the histograms that Opsvorn scrapes as distributions', () => {
    const scraped = { scraped: true };
    expect(text('histogram_quantile(0.99, sum by (le) (rate(http_seconds_bucket{job="a"}[5m])))', scraped)).toBe('p99:http_seconds{job:a}');
    expect(text('sum(rate(http_seconds_sum[5m])) / sum(rate(http_seconds_count[5m]))', scraped)).toBe('sum:http_seconds{*}.as_rate() / count:http_seconds{*}.as_rate()');
  });

  it.each([
    ['changes(x[5m])', 'changes() has no equivalent'],
    ['quantile(0.9, x)', 'quantile() over series'],
    ['a > bool 1', 'returns 0 or 1'],
    ['x % 2', 'operator %'],
    ['{__name__=~"foo.*"}', 'by a pattern'],
    ['x{a=~"(?=b)"}', 'regular expression'],
    ['x @ 1700000000', '@ modifier'],
    ['x >', 'ends too early'],
    ['vector(1)', 'fixed number'],
  ])('refuses %s', (query, reason) => {
    expect(() => translate(query)).toThrow(reason);
  });

  it('adds up a calculation in a chart, but does not alert on it', () => {
    expect(translate('sum(a / b)').todos).toEqual([expect.stringContaining('Calculated for each instance and added up')]);
    expect(() => conditions('sum(a / b) > 1')).toThrow('a calculation on each series');
  });

  it('turns regular expressions into wildcards', () => {
    expect(regexGlobs('web-(a|b)-.*')).toEqual({ globs: ['web-a-*', 'web-b-*'], approximate: false });
    expect(regexGlobs('4..|5..')).toEqual({ globs: ['4??', '5??'], approximate: false });
    expect(regexGlobs('10\\.0\\.[0-9]+\\.1')).toEqual({ globs: ['10.0.*.1'], approximate: true });
    expect(regexGlobs('https?')).toEqual({ globs: ['http', 'https'], approximate: false });
    expect(regexGlobs('[4-5]..')).toEqual({ globs: ['4??', '5??'], approximate: false });
    expect(regexGlobs('a{3}')).toEqual({ globs: ['aaa'], approximate: false });
    expect(regexGlobs('(?!x)a')).toBeNull();
  });
});

describe('PromQL alerts', () => {
  it('evaluates rates over their range, or for as long as the alert must hold', () => {
    expect(conditions('sum(rate(errors_total[5m])) by (job) / sum(rate(requests_total[5m])) by (job) > 0.05')).toEqual([
      expect.objectContaining({ query: 'sum:errors_total{*} by {job}.as_rate() / sum:requests_total{*} by {job}.as_rate()', comparator: '>', threshold: 0.05, window: 300, aggregation: 'avg' }),
    ]);
    expect(conditions('rate(errors_total[5m]) > 1', 900)[0]).toMatchObject({ window: 900, aggregation: 'avg' });
    expect(conditions('increase(restarts_total[1h]) > 3', 300)[0]).toMatchObject({ query: 'sum:restarts_total{*} by {instance}.as_count()', window: 3600, aggregation: 'sum', threshold: 3 });
  });

  it('keeps gauges beyond the threshold for the whole time', () => {
    expect(conditions('up{job="api"} == 0', 300)[0]).toMatchObject({ query: 'avg:up{job:api} by {instance}', comparator: '<=', threshold: 0, window: 300, aggregation: 'max' });
    expect(conditions('90 < node_filesystem_used_percent', 600)[0]).toMatchObject({ comparator: '>', threshold: 90, window: 600, aggregation: 'min' });
    expect(conditions('replicas != 3')[0]).toMatchObject({ query: 'abs(avg:replicas{*} by {instance} - 3)', comparator: '>', threshold: 0, window: 300, aggregation: 'last' });
    expect(conditions('replicas_ready < replicas_wanted', 600)[0]).toMatchObject({ query: 'avg:replicas_ready{*} by {instance} - avg:replicas_wanted{*} by {instance}', comparator: '<', threshold: 0 });
  });

  it('handles missing metrics, forecasts and combined conditions', () => {
    expect(conditions('absent(up{job="api"} == 1)', 600)).toHaveLength(1);
    expect(conditions('absent(up{job="api"})', 600)[0]).toMatchObject({ query: 'count_not_null(avg:up{job:api})', absent: true });
    expect(conditions('predict_linear(node_filesystem_avail_bytes[6h], 4 * 3600) < 0', 3600)[0]).toMatchObject({
      query: 'avg:node_filesystem_avail_bytes{*} by {instance}',
      forecast: { lookbackSeconds: 21_600, horizonSeconds: 14_400 },
      comparator: '<',
    });
    const both = conditions('a > 1 and b < 2 or c > 3');
    expect(both.map((c) => c.query)).toEqual(['avg:a{*} by {instance}', 'avg:c{*} by {instance}']);
    expect(both[0]!.todos).toEqual([expect.stringContaining('composite')]);
  });

  it('compares a short window with a long one inside the query', () => {
    expect(conditions('avg_over_time(latency[5m]) > 2 * avg_over_time(latency[1d])')[0]).toMatchObject({
      query: "moving_rollup(avg:latency{*} by {instance}, '5m', 'avg') - 2 * moving_rollup(avg:latency{*} by {instance}, '1d', 'avg')",
      window: 86_400,
      aggregation: 'last',
    });
  });

  it('refuses alerts without a threshold', () => {
    expect(() => conditions('ALERTS{severity="page"}')).toThrow('without comparing');
  });
});
