import { describe, expect, it } from 'vitest';
import {
  builderFromExpr,
  builderToText,
  emptyBuilder,
  expressionRefs,
  formatDurationSeconds,
  formatMetricExpr,
  functionParams,
  metricQueries,
  parseDurationSeconds,
  parseMetricExpression,
  parseTagFilter,
  tryParseMetricExpression,
  type MetricExpr,
  type MetricQueryNode,
} from '../src/shared/metrics-query';
import { compactNumber, formatMetricValue, metricChartScale, unitFamily, unitLabel } from '../src/shared/metrics';

const query = (text: string): MetricQueryNode => {
  const e = parseMetricExpression(text);
  if (e.type !== 'query') throw new Error(`expected a query, got ${e.type}`);
  return e;
};

/** Strips positions so ASTs can be compared structurally. */
function strip(e: unknown): unknown {
  if (Array.isArray(e)) return e.map(strip);
  if (e && typeof e === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(e)) if (k !== 'start' && k !== 'end') out[k] = strip(v);
    return out;
  }
  return e;
}

describe('metric query parser', () => {
  it('parses a full query', () => {
    const q = query('avg:system.cpu.user{env:prod, !host:db-*} by {host, region}.rollup(max, 60).fill(zero)');
    expect(q).toMatchObject({
      aggregator: 'avg',
      metric: 'system.cpu.user',
      filter: {
        type: 'and',
        items: [
          { type: 'tag', key: 'env', value: 'prod' },
          { type: 'not', item: { type: 'tag', key: 'host', value: 'db-*' } },
        ],
      },
      by: ['host', 'region'],
      rollup: { method: 'max', seconds: 60 },
      fill: { mode: 'zero', limit: null },
      as: null,
    });
  });

  it('accepts optional parts and modifiers on either side of by', () => {
    expect(query('system.load.1')).toMatchObject({ aggregator: null, metric: 'system.load.1', filter: null, by: [] });
    expect(query('sum:http.requests{*}.as_rate() by {service}')).toMatchObject({ as: 'rate', by: ['service'] });
    expect(query('sum:http.requests{} by {service}.as_count()')).toMatchObject({ as: 'count', filter: null });
    expect(query('p99:http.duration{*}').aggregator).toBe('p99');
    expect(query('p99.9:http.duration{*}').aggregator).toBe('p99.9');
    expect(query('max:queue.depth{*}.rollup(avg, 5m)').rollup).toEqual({ method: 'avg', seconds: 300 });
    expect(query('avg:m{*}.fill(linear, 120)').fill).toEqual({ mode: 'linear', limit: 120 });
    expect(query('avg:m{*}.fill(none)').fill).toEqual({ mode: 'null', limit: null });
  });

  it('parses tag filter syntax', () => {
    expect(parseTagFilter('env:prod OR env:staging')).toEqual({
      type: 'or',
      items: [
        { type: 'tag', key: 'env', value: 'prod' },
        { type: 'tag', key: 'env', value: 'staging' },
      ],
    });
    expect(parseTagFilter('service IN (web, "api gateway")')).toEqual({ type: 'in', key: 'service', values: ['web', 'api gateway'] });
    expect(parseTagFilter('env NOT IN (dev,test)')).toEqual({ type: 'not', item: { type: 'in', key: 'env', values: ['dev', 'test'] } });
    expect(parseTagFilter('-env:dev AND (region:us-* OR region:eu-1)')).toEqual({
      type: 'and',
      items: [
        { type: 'not', item: { type: 'tag', key: 'env', value: 'dev' } },
        {
          type: 'or',
          items: [
            { type: 'tag', key: 'region', value: 'us-*' },
            { type: 'tag', key: 'region', value: 'eu-1' },
          ],
        },
      ],
    });
    // whitespace is an implicit AND; a bare key means "has the tag"; * matches everything
    expect(parseTagFilter('env:prod canary')).toEqual({
      type: 'and',
      items: [
        { type: 'tag', key: 'env', value: 'prod' },
        { type: 'tag', key: 'canary', value: null },
      ],
    });
    expect(parseTagFilter('*')).toBeNull();
    expect(parseTagFilter('*, env:prod')).toEqual({ type: 'tag', key: 'env', value: 'prod' });
    expect(parseTagFilter('url:http://x.io/a?b=1')).toEqual({ type: 'tag', key: 'url', value: 'http://x.io/a?b=1' });
    expect(parseTagFilter('NOT !env:prod')).toEqual({ type: 'tag', key: 'env', value: 'prod' });
    // In any case, but a tag may have a keyword's name.
    expect(parseTagFilter('env:prod or env not in (dev) and not host:a')).toEqual(parseTagFilter('env:prod OR env NOT IN (dev) AND NOT host:a'));
    expect(parseTagFilter('or:gate, in:door')).toEqual({ type: 'and', items: [{ type: 'tag', key: 'or', value: 'gate' }, { type: 'tag', key: 'in', value: 'door' }] });
  });

  it('parses arithmetic with precedence, constants and refs', () => {
    const e = parseMetricExpression('(a / b) * 100 - -2', { refs: ['a', 'b'] });
    expect(strip(e)).toEqual({
      type: 'binary',
      op: '-',
      left: {
        type: 'binary',
        op: '*',
        left: { type: 'binary', op: '/', left: { type: 'ref', name: 'a' }, right: { type: 'ref', name: 'b' } },
        right: { type: 'number', value: 100 },
      },
      right: { type: 'number', value: -2 },
    });
    expect(expressionRefs(e)).toEqual(['a', 'b']);
    // without refs, "a" is a metric name
    expect(parseMetricExpression('a').type).toBe('query');
    expect(parseMetricExpression('-sum:x{*}').type).toBe('neg');
    // in formula mode a bare unknown word is a typo for a query name, but real metric queries still parse
    expect(tryParseMetricExpression('a / c', { refs: ['a', 'b'], formula: true })).toEqual({
      ok: false,
      error: 'Unknown query "c" (this formula can use a, b)',
      position: 4,
    });
    const formula = { refs: ['a'], formula: true };
    expect(metricQueries(parseMetricExpression('a / sum:hits{*} + up {env:prod} + system.load.1', formula)).map((q) => q.metric)).toEqual([
      'hits',
      'up',
      'system.load.1',
    ]);
    const mixed = parseMetricExpression('sum:errors{*}.as_count() / sum:hits{*}.as_count() * 100');
    expect(metricQueries(mixed).map((q) => q.metric)).toEqual(['errors', 'hits']);
  });

  it('parses functions and fills parameter defaults', () => {
    const e = parseMetricExpression("top(avg:system.load.1{*} by {host}, 5, 'max', asc)");
    expect(e).toMatchObject({ type: 'call', name: 'top', params: [5, 'max', 'asc'], arg: { type: 'query', by: ['host'] } });
    expect(functionParams('top', [5])).toEqual([5, 'mean', 'desc']);
    expect(functionParams('combine', ['sum'])).toEqual(['sum', '']);
    expect(parseMetricExpression("combine(avg:m{*} by {host,env}, max, ' env , host,env')")).toMatchObject({ params: ['max', 'env,host'] });
    expect(tryParseMetricExpression("combine(avg:m{*} by {host}, 'sum', host)")).toMatchObject({ ok: false, error: expect.stringContaining('in quotes') });
    expect(parseMetricExpression("timeshift(avg:m{*}, '-1d')")).toMatchObject({ params: [-86_400] });
    expect(parseMetricExpression('timeshift(avg:m{*}, -2h)')).toMatchObject({ params: [-7200] });
    expect(parseMetricExpression("moving_rollup(avg:m{*}, '10m', 'max')")).toMatchObject({ params: [600, 'max'] });
    expect(parseMetricExpression('top5(avg:m{*} by {host}, sum)')).toMatchObject({ params: ['area'] });
    expect(parseMetricExpression('anomalies(avg:m{*}, basic, 3)')).toMatchObject({ params: ['basic', 3] });
    expect(parseMetricExpression('clamp_min(avg:m{*}, -5)')).toMatchObject({ params: [-5] });
    expect(parseMetricExpression('abs(a - b)', { refs: ['a', 'b'] })).toMatchObject({ type: 'call', arg: { type: 'binary' } });
  });

  it.each<[string, string, number]>([
    ['', 'Expected a metric query', 0],
    ['avg:', 'metric name', 4],
    ['foo:system.cpu{*}', 'Unknown aggregator "foo"', 0],
    ['avg:system.cpu{env:prod', 'Expected "}"', 23],
    ['avg:system.cpu{env:}', 'Expected a tag value', 19],
    ['avg:system.cpu{*} by host', 'Expected "{" after "by"', 21],
    ['avg:system.cpu{*} by {}', 'at least one tag key', 18],
    ['avg:system.cpu{*}.rollup(median)', 'Unknown rollup method "median"', 25],
    ['avg:system.cpu{*}.as_count().as_rate()', 'only one of', 28],
    ['avg:system.cpu{*}.bogus()', 'Unknown modifier ".bogus()"', 17],
    ['bogus(avg:m{*})', 'Unknown function "bogus"', 0],
    ['clamp_min(avg:m{*})', 'missing its "min" argument', 0],
    ["top(avg:m{*}, 5, 'biggest')", 'not a valid by', 17],
    ['top(avg:m{*}, 0)', 'between 1 and 100', 14],
    ['top(avg:m{*}, 2.5)', 'whole number', 14],
    ['abs(avg:m{*}, 3)', 'single argument', 14],
    ["timeshift(avg:m{*}, 'yesterday')", 'not a duration', 20],
    ['avg:m{*} +', 'Unexpected end', 10],
    ['(avg:m{*}', 'Expected ")"', 9],
    ['avg:m{*})', 'Unexpected ")"', 8],
    ['avg:m{env NOT (a)}', 'Expected "IN" after "NOT"', 10],
    ["avg:m{env:'prod}", 'Unterminated string', 10],
    ['avg:m{!*}', 'matches nothing', 0],
  ])('reports %j with a position', (text, message, position) => {
    const r = tryParseMetricExpression(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain(message);
    expect(r.position).toBe(position);
  });

  it('limits size and nesting', () => {
    expect(tryParseMetricExpression('x'.repeat(5000))).toMatchObject({ ok: false, error: expect.stringContaining('too long') });
    expect(tryParseMetricExpression(`${'abs('.repeat(40)}avg:m{*}${')'.repeat(40)}`)).toMatchObject({ ok: false, error: expect.stringContaining('nested too deeply') });
    expect(tryParseMetricExpression(Array.from({ length: 400 }, () => '1').join(' + '))).toMatchObject({ ok: false, error: expect.stringContaining('too complex') });
  });

  it.each([
    'avg:system.cpu.user{env:prod, !host:db-*} by {host}.rollup(max, 60)',
    'sum:http.requests{service IN (web, api), env NOT IN (dev)}.as_count()',
    'max:m{env:prod OR (region:us-1, !canary)}',
    'p95:http.duration{route:"/api/v1/x y"} by {route}.fill(linear, 300)',
    "top(avg:system.load.1{*} by {host}, 5, 'max', 'asc')",
    "timeshift(avg:m{*}, '-1d') - avg:m{*}",
    '(sum:a{*} - sum:b{*}) / (sum:c{*} * 2)',
    "moving_rollup(ewma_10(avg:m{*}), '1h', 'median')",
    "combine(max:a{*} by {host,cpu} / max:b{*} by {host,cpu}, 'avg', 'host')",
    'a - (b - c)',
    '-abs(a) / 100',
  ])('formats %j back to an equivalent expression', (text) => {
    const refs = ['a', 'b', 'c'];
    const e = parseMetricExpression(text, { refs });
    const formatted = formatMetricExpr(e);
    expect(strip(parseMetricExpression(formatted, { refs }))).toEqual(strip(e));
    expect(formatMetricExpr(parseMetricExpression(formatted, { refs }))).toBe(formatted);
  });

  it('converts between the builder state and text', () => {
    const e = parseMetricExpression("top(per_second(sum:http.requests{env:prod, service IN (a, b)} by {host}.as_count()), 5, 'max')");
    const b = builderFromExpr(e)!;
    expect(b).toEqual({
      aggregator: 'sum',
      metric: 'http.requests',
      filters: ['env:prod', 'service IN (a, b)'],
      by: ['host'],
      as: 'count',
      rollup: null,
      fill: null,
      functions: [
        { name: 'per_second', params: [] },
        { name: 'top', params: [5, 'max'] },
      ],
    });
    expect(strip(parseMetricExpression(builderToText(b)))).toEqual(strip(e));
    // OR filters and arithmetic need the code editor
    expect(builderFromExpr(parseMetricExpression('avg:m{a:1 OR b:2}'))).toBeNull();
    expect(builderFromExpr(parseMetricExpression('avg:m{*} * 2'))).toBeNull();
    // an omitted aggregator stays omitted
    expect(builderToText({ ...emptyBuilder('system.load.1'), filters: ['env:prod', 'bad:'] })).toBe('system.load.1{env:prod}');
  });

  it('parses and formats durations', () => {
    expect(parseDurationSeconds('90')).toBe(90);
    expect(parseDurationSeconds('-1d')).toBe(-86_400);
    expect(parseDurationSeconds('2w')).toBe(1_209_600);
    expect(parseDurationSeconds('1mo')).toBe(28 * 86_400);
    expect(parseDurationSeconds('soon')).toBeNull();
    expect(formatDurationSeconds(-86_400)).toBe('-1d');
    expect(formatDurationSeconds(5400)).toBe('90m');
    expect(formatDurationSeconds(61)).toBe('61s');
  });

  it('round-trips random generated expressions', () => {
    // a small deterministic generator over the grammar
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const pick = <T>(xs: readonly T[]) => xs[rnd(xs.length)]!;
    const genQuery = () => {
      const filters = ['*', 'env:prod', '!host:db-*', 'service IN (a, b)', 'env:prod OR env:dev', 'k NOT IN (x)'];
      let s = `${pick(['', 'avg:', 'sum:', 'max:', 'p90:'])}${pick(['system.cpu.user', 'http.requests', 'q.depth'])}{${pick(filters)}}`;
      if (rnd(2)) s += ` by {${pick(['host', 'host,env', 'service'])}}`;
      if (rnd(3) === 0) s += pick(['.as_count()', '.as_rate()']);
      if (rnd(3) === 0) s += `.rollup(${pick(['avg', 'max', 'last'])}${rnd(2) ? ', 60' : ''})`;
      return s;
    };
    const gen = (depth: number): string => {
      const r = depth > 2 ? 0 : rnd(5);
      if (r === 0) return genQuery();
      if (r === 1) return String(rnd(100));
      if (r === 2) return `${gen(depth + 1)} ${pick(['+', '-', '*', '/'])} ${gen(depth + 1)}`;
      if (r === 3) return `(${gen(depth + 1)})`;
      return `${pick(['abs', 'cumsum', 'ewma_5', 'diff'])}(${gen(depth + 1)})`;
    };
    for (let i = 0; i < 200; i++) {
      const text = gen(0);
      const e: MetricExpr = parseMetricExpression(text);
      const formatted = formatMetricExpr(e);
      expect(strip(parseMetricExpression(formatted)), `${text} → ${formatted}`).toEqual(strip(e));
    }
  });
});

describe('metric units', () => {
  it('formats values in their unit', () => {
    expect(formatMetricValue(1536, 'byte')).toBe('1.5 KiB');
    expect(formatMetricValue(1536, 'By')).toBe('1.5 KiB');
    expect(formatMetricValue(2, 'mebibyte')).toBe('2 MiB');
    expect(formatMetricValue(0.25, 's')).toBe('250 ms');
    expect(formatMetricValue(1500, 'ms')).toBe('1.5 s');
    expect(formatMetricValue(0.4, 'microsecond')).toBe('400 ns');
    expect(formatMetricValue(42.123, 'percent')).toBe('42.1%');
    expect(formatMetricValue(0.5, 'fraction')).toBe('50%');
    expect(formatMetricValue(12_345, 'request')).toBe('12.3k requests');
    expect(formatMetricValue(1, 'request')).toBe('1 request');
    expect(formatMetricValue(4, 'query')).toBe('4 queries');
    expect(formatMetricValue(4, 'process')).toBe('4 processes');
    expect(formatMetricValue(4, 'flush')).toBe('4 flushes');
    expect(formatMetricValue(4, 'hertz')).toBe('4 hertz');
    expect(formatMetricValue(4, 'rpm')).toBe('4 rpm');
    expect(formatMetricValue(2048, 'byte/second')).toBe('2 KiB/s');
    expect(formatMetricValue(3, '{request}/s')).toBe('3 requests/s');
    expect(formatMetricValue(0.1634, 'USD')).toBe('$0.16');
    expect(formatMetricValue(1234.5, 'USD')).toBe('$1.23k');
    expect(formatMetricValue(0.00041, 'USD')).toBe('$0.00041');
    expect(formatMetricValue(1234.5, null)).toBe('1.23k');
    expect(formatMetricValue(null, 'byte')).toBe('—');
    expect(compactNumber(0.000012)).toBe('1.2e-5');
    expect(compactNumber(0.0123)).toBe('0.0123');
    expect(unitFamily('KiBy')).toBe('bytes');
    expect(unitFamily('1')).toBeNull();
    expect(unitLabel('millisecond')).toBe('ms');
  });

  it('scales charts into one display unit with short labels', () => {
    const plot = (unit: string | null, max: number, value: number) => {
      const scale = metricChartScale(unit, max);
      return { label: scale.format(value * scale.factor).replace(/\u00a0/g, ' '), caption: scale.caption };
    };
    // ticks are computed on scaled values, so a 90 GiB chart gets round GiB ticks rather than round byte counts
    expect(metricChartScale('byte', 90 * 2 ** 30).factor).toBe(2 ** -30);
    expect(plot('byte', 90 * 2 ** 30, 25 * 2 ** 30)).toEqual({ label: '25 GiB', caption: null });
    expect(plot('kibibyte/second', 4096, 2048)).toEqual({ label: '2 MiB/s', caption: null });
    expect(plot('second', 0.8, 0.25)).toEqual({ label: '250 ms', caption: null });
    expect(plot('millisecond', 90_000, 30_000)).toEqual({ label: '30 s', caption: null });
    expect(plot('millisecond', 3 * 3_600_000, 5_400_000)).toEqual({ label: '1.5 h', caption: null });
    expect(plot('second', 0, 0)).toEqual({ label: '0 s', caption: null });
    expect(plot('fraction', 1, 0.25)).toEqual({ label: '25%', caption: null });
    expect(plot('USD', 4, 2.5)).toEqual({ label: '$2.50', caption: null });
    expect(plot('request/second', 60_000, 45_000)).toEqual({ label: '45k/s', caption: 'requests/s' });
    expect(plot('{message}', 10, 7.5)).toEqual({ label: '7.5', caption: 'messages' });
    expect(plot(null, 2000, 1250)).toEqual({ label: '1.25k', caption: null });
    expect(metricChartScale('byte', 2 ** 40).format(83.84)).not.toMatch(/ /);
  });
});
