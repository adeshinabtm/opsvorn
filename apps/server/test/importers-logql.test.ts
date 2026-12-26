import { describe, expect, it } from 'vitest';
import { logCondition, logSearch, translateLogQL } from '../src/gitops/importers/logql';
import { type LogSelector, parseLogQL } from '../src/gitops/importers/promparse';
import { tryParseSearch } from '../src/shared/search';

const checked = (query: string) => {
  const { error } = tryParseSearch(query);
  if (error) throw new Error(`${query}: ${error.message}`);
  return query;
};
const search = (query: string) => checked(logSearch(parseLogQL(query) as LogSelector, new Set()));
const translate = (query: string, hints?: string[]) => {
  const todos = new Set<string>();
  const out = translateLogQL(query, { todos, hints });
  out.queries.forEach((q) => checked(q.query));
  return { ...out, todos: [...todos] };
};

describe('LogQL searches', () => {
  it.each([
    ['{service_name="checkout"}', 'service:checkout'],
    ['{app="checkout", env="prod"} |= "timeout" != "health check"', '(service:checkout OR app:checkout) env:prod *timeout* -*health\\ check*'],
    ['{namespace=~"web|api", pod!~"canary-.*"}', 'namespace:(web OR api) -pod:canary-*'],
    ['{service_name="a"} | json | status_code >= 500 | level=~"err|critical"', 'service:a @status_code:>=500 status:(error OR critical)'],
    ['{service_name="a"} |~ "(?i)connection (refused|reset)"', null],
    ['{service_name="a"} |~ "timeout|refused"', 'service:a (*timeout* OR *refused*)'],
    ['{service_name="a"} |~ "failed.*payment"', 'service:a (*failed* *payment*)'],
    ['{service_name="a"} | json | (method="GET" or method="HEAD") and path!=""', 'service:a ((@method:GET OR @method:HEAD) @path:*)'],
    ['{service_name="a"} | json | line_format "{{.msg}}" | duration > 2s', 'service:a @duration:>2'],
    ['{service_name=~".+", cluster=~".*"} |= `a "b"`', 'service:* *a\\ \\"b\\"*'],
    ['{service_name="a"} |= "x" or "y"', 'service:a (*x* OR *y*)'],
  ])('%s', (query, expected) => {
    if (expected === null) expect(() => search(query)).toThrow('search for words');
    else expect(search(query)).toBe(expected);
  });
});

describe('LogQL metrics', () => {
  it('counts lines by label', () => {
    expect(translate('sum by (level, app) (count_over_time({namespace="web"} |= "x" [5m]))')).toEqual({
      queries: [{ query: 'namespace:web *x*', measure: { agg: 'count' }, groupBy: ['status', 'service'] }],
      formula: undefined,
      window: 300,
      perSecond: false,
      todos: [],
    });
    expect(translate('topk(3, sum by (path) (rate({service_name="a"} | json [1m])))').queries).toEqual([
      { query: 'service:a', measure: { agg: 'count' }, groupBy: ['@path'], limit: 3, order: 'desc' },
    ]);
  });

  it('combines counts and measures fields', () => {
    const ratio = translate('100 * sum(rate({service_name="a"} |= "error" [5m])) / sum(rate({service_name="a"}[5m]))');
    expect(ratio).toMatchObject({ formula: '100 * a / b', perSecond: false });
    expect(ratio.queries.map((q) => q.query)).toEqual(['service:a *error*', 'service:a']);
    expect(translate('quantile_over_time(0.95, {service_name="a"} | json | unwrap duration [5m]) by (route)').queries).toEqual([
      { query: 'service:a', measure: { agg: 'p95', field: '@duration' }, groupBy: ['@route'] },
    ]);
    expect(translate('sum(count_over_time({service_name="a"}[5m])) or vector(0)').formula).toBe('default_zero(a)');
  });

  it('keeps rates apart from counts', () => {
    const rate = 'sum(rate({service_name="a"}[5m]))';
    expect(translate(`60 * ${rate}`)).toMatchObject({ formula: '60 * a', perSecond: true });
    expect(translate(`${rate} + sum(count_over_time({service_name="b"}[5m]))`)).toMatchObject({ formula: 'per_second(a) + b', perSecond: false });
    expect(translate(`1 / ${rate}`)).toMatchObject({ formula: '1 / per_second(a)', perSecond: false });
  });

  it.each([
    ['sum(bytes_rate({a="b"}[5m]))', 'size of log lines'],
    ['{a="b"}', 'log lines instead of numbers'],
    ['max(count_over_time({a="b"}[5m]))', 'the max of'],
  ])('refuses %s', (query, reason) => {
    expect(() => translate(query)).toThrow(reason);
  });
});

describe('LogQL alerts', () => {
  const condition = (query: string, forSeconds = 0) => logCondition(parseLogQL(query), forSeconds, { todos: new Set() });

  it('compares counts and rates over their range', () => {
    expect(condition('sum(count_over_time({service_name="a"} |= "error" [10m])) > 5')).toMatchObject({ comparator: '>', threshold: 5, window: 600 });
    expect(condition('sum by (service_name) (rate({env="prod"} |= "error" [5m])) > 0.1')).toMatchObject({ threshold: 30, window: 300, perSecond: false });
    expect(condition('absent_over_time({service_name="a"}[15m])')).toMatchObject({ comparator: '<', threshold: 1, window: 900 });
    expect(() => condition('sum(rate({a="b"}[5m]))')).toThrow('without comparing');
  });
});
