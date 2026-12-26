import { describe, expect, it } from 'vitest';
import {
  applyTitleVariables,
  applyVariables,
  buildWidgets,
  compactLayout,
  DASHBOARD_PRESETS,
  firstFreeSpot,
  GRID_COLUMNS,
  layoutsOverlap,
  moveWidget,
  relativeRangeMs,
  scalarOutputs,
  scalarTrend,
  variableRefs,
  WIDGET_META,
  widgetQueries,
  type DataWidget,
  type LayoutItem,
  type WidgetOf,
} from '../src/shared/dashboards';
import type { QueryResponse, QueryResultSeries } from '../src/shared/query';
import { tryParseMetricExpression } from '../src/shared/metrics-query';
import { tryParseSearch } from '../src/shared/search';

const values = { env: 'prod', host: 'web-1', service: '*', all: '*', odd: 'a b"c' };

describe('template variables', () => {
  it('substitutes metric filters and drops filters whose variable is *', () => {
    const cases: Array<[string, string]> = [
      ['avg:system.cpu.user{env:$env,host:$host} by {host}', 'avg:system.cpu.user{env:prod,host:web-1} by {host}'],
      ['avg:system.cpu.user{env:$env,host:$all} by {host}', 'avg:system.cpu.user{env:prod} by {host}'],
      ['avg:system.cpu.user{env:$all,host:$all} by {host}', 'avg:system.cpu.user{*} by {host}'],
      ['avg:x{!env:$all AND host:$host}', 'avg:x{host:web-1}'],
      ['avg:x{env IN ($all, prod), host:$host}', 'avg:x{host:web-1}'],
      ['avg:x{env IN ($env, staging)}', 'avg:x{env IN (prod, staging)}'],
      ['avg:x{(env:$all OR env:dev) AND host:$host}', 'avg:x{host:web-1}'],
      ['avg:x{env:$all OR host:$host}', 'avg:x{*}'],
      ['avg:x{env:$env} / avg:y{env:$all}', 'avg:x{env:prod} / avg:y{*}'],
      ['avg:x{env:$odd}', 'avg:x{env:"a b\\"c"}'],
      ['avg:x{env:$unknown}', 'avg:x{env:$unknown}'],
    ];
    for (const [query, expected] of cases) {
      const out = applyVariables(query, 'metrics', values);
      expect(out, query).toBe(expected);
      if (!out.includes('$')) expect(tryParseMetricExpression(out).ok, out).toBe(true);
    }
  });

  it('substitutes search queries and removes terms, connectors and groups made redundant by *', () => {
    const cases: Array<[string, string]> = [
      ['service:$service env:$env', 'env:prod'],
      ['status:error service:$service env:$env', 'status:error env:prod'],
      ['service:$all', ''],
      ['-service:$all status:error', 'status:error'],
      ['NOT service:$all AND status:error', 'status:error'],
      ['(service:$all OR service:web) status:error', 'status:error'],
      ['service:($all OR web) status:error', 'status:error'],
      ['service:$all OR status:error', ''],
      ['a OR service:$all b', 'a OR b'],
      ['a AND service:$all OR b', 'a OR b'],
      ['x (a OR (service:$all OR c)) y', 'x y'],
      ['"phrase   kept" service:$all', '"phrase   kept"'],
      ['host:$odd', 'host:"a b\\"c"'],
      ['host:"$odd"', 'host:"a b\\"c"'],
      ['$env error', 'prod error'],
      ['$all error', 'error'],
      ['env:$env-*', 'env:prod-*'],
    ];
    for (const [query, expected] of cases) {
      const out = applyVariables(query, 'logs', values);
      expect(out, query).toBe(expected);
      expect(tryParseSearch(out).error, out).toBeFalsy();
    }
  });

  it('lists references and fills titles literally', () => {
    expect(variableRefs('avg:x{env:$env,host:$host} by {host} $env')).toEqual(['env', 'host']);
    expect(applyTitleVariables('CPU on $host ($env) $unknown $all', values)).toBe('CPU on web-1 (prod) $unknown *');
  });
});

describe('grid layout', () => {
  const items: LayoutItem[] = [
    { id: 'A', layout: { x: 0, y: 0, w: 6, h: 6 } },
    { id: 'B', layout: { x: 0, y: 6, w: 6, h: 6 } },
    { id: 'C', layout: { x: 6, y: 0, w: 6, h: 3 } },
  ];
  const at = (list: LayoutItem[]) => Object.fromEntries(list.map((i) => [i.id, `${i.layout.x},${i.layout.y} ${i.layout.w}x${i.layout.h}`]));

  it('floats widgets up and pushes overlapping ones down', () => {
    expect(at(compactLayout([{ id: 'X', layout: { x: 0, y: 5, w: 4, h: 2 } }, { id: 'Y', layout: { x: 2, y: 5, w: 4, h: 2 } }]))).toEqual({ X: '0,0 4x2', Y: '2,2 4x2' });
    const same = compactLayout(items);
    expect(same[0]).toBe(items[0]);
  });

  it('swaps widgets only once a drag passes the halfway point', () => {
    expect(at(moveWidget(items, 'A', { x: 0, y: 3, w: 6, h: 6 }))).toEqual(at(items));
    expect(at(moveWidget(items, 'A', { x: 0, y: 6, w: 6, h: 6 }))).toMatchObject({ A: '0,6 6x6', B: '0,0 6x6' });
    expect(at(moveWidget(items, 'B', { x: 0, y: 3, w: 6, h: 6 }))).toMatchObject({ A: '0,6 6x6', B: '0,0 6x6' });
    expect(at(moveWidget(items, 'B', { x: 6, y: 0, w: 6, h: 6 }))).toEqual({ A: '0,0 6x6', B: '6,0 6x6', C: '6,6 6x3' });
  });

  it('pushes neighbours down when a widget grows', () => {
    expect(at(moveWidget(items, 'A', { x: 0, y: 0, w: 6, h: 8 }, { resize: true }))).toMatchObject({ A: '0,0 6x8', B: '0,8 6x6' });
    const wide = moveWidget(items, 'A', { x: 0, y: 0, w: 9, h: 6 }, { resize: true });
    expect(at(wide)).toEqual({ A: '0,0 9x6', B: '0,6 6x6', C: '6,6 6x3' });
    for (const a of wide) for (const b of wide) if (a !== b) expect(layoutsOverlap(a.layout, b.layout)).toBe(false);
  });

  it('finds the first free spot that fits', () => {
    const layouts = items.map((i) => i.layout);
    expect(firstFreeSpot(layouts, 6, 3)).toEqual({ x: 6, y: 3, w: 6, h: 3 });
    expect(firstFreeSpot(layouts, 12, 2)).toEqual({ x: 0, y: 12, w: 12, h: 2 });
  });

  it('accepts relative ranges between a minute and 400 days', () => {
    expect(relativeRangeMs('15m')).toBe(900_000);
    expect(relativeRangeMs('7d')).toBe(7 * 86_400_000);
    for (const bad of ['0m', '500d', '1y', 'now-1h', '']) expect(relativeRangeMs(bad), bad).toBeNull();
  });
});

describe('presets', () => {
  it.each(DASHBOARD_PRESETS.map((p) => [p.id, p] as const))('%s builds a valid, non-overlapping dashboard', (_id, preset) => {
    const d = preset.build();
    const declared = new Set(d.variables.map((v) => v.name));
    for (const w of d.widgets) {
      const { x, y, w: width, h } = w.layout;
      expect(x + width, w.title).toBeLessThanOrEqual(GRID_COLUMNS);
      expect(width, w.title).toBeGreaterThanOrEqual(WIDGET_META[w.type].minW);
      expect(h, w.title).toBeGreaterThanOrEqual(WIDGET_META[w.type].minH);
      expect(y).toBeGreaterThanOrEqual(0);
      for (const q of widgetQueries(w)) for (const ref of variableRefs(q.query)) expect(declared.has(ref), `${w.title}: $${ref}`).toBe(true);
    }
    for (const a of d.widgets) for (const b of d.widgets) if (a !== b) expect(layoutsOverlap(a.layout, b.layout), `${a.title} / ${b.title}`).toBe(false);
    expect(compactLayout(d.widgets).map((w) => w.layout)).toEqual(d.widgets.map((w) => w.layout));
  });
});

describe('scalar widgets', () => {
  const series = (query: string, group: Record<string, string>, values: (number | null)[]): QueryResultSeries => ({
    query,
    group,
    label: query,
    points: values.map((v, i) => [i * 60_000, v]),
  });
  const response = (list: QueryResultSeries[]): QueryResponse => ({ series: list, from: 0, to: 180_000, step: 60_000, warnings: [] });
  const [table] = buildWidgets([
    {
      type: 'table',
      title: 'Endpoints',
      layout: [0, 0, 6, 4],
      options: {
        queries: [
          { name: 'a', source: 'metrics', query: 'sum:hits{*} by {route}' },
          { name: 'b', source: 'metrics', query: 'sum:errors{*} by {route}', hidden: true },
          { name: 'c', source: 'metrics', query: 'avg:latency{*} by {route}' },
        ],
        formulas: [{ formula: 'b / a * 100', alias: 'Error %' }],
        reducer: 'sum',
        reducers: { c: 'avg' },
      },
    },
  ]) as [WidgetOf<'table'>];
  const tableData = response([
    series('a', { route: '/pay' }, [100, 300, null]),
    series('a', { route: '/home' }, [50, 50, 100]),
    series('b', { route: '/pay' }, [10, 30, null]),
    series('c', { route: '/pay' }, [0.2, 0.4, null]),
    series('c', { route: '/home' }, [0.1, 0.1, 0.4]),
  ]);

  it('takes the value of the whole range from log and span queries', () => {
    const q = (name: string, agg: 'count' | 'p95', groupBy: string[] = []) => ({ name, source: 'spans' as const, query: '*', measure: { agg, field: '@duration' }, groupBy });
    const [widget] = buildWidgets([{ type: 'query_value', title: 'p95', layout: [0, 0, 2, 3], options: { queries: [q('a', 'p95'), q('b', 'count', ['host'])] } }]) as [WidgetOf<'query_value'>];
    expect(widget.options.reducer).toBe('overall');
    const data = response([
      { ...series('a', {}, [5000, 100, 100]), overall: 110 },
      { ...series('b', { host: 'x' }, [1, 20, 20]), overall: 41 },
      { ...series('b', { host: 'y' }, [2, 2, null]), overall: 4 },
    ]);
    const { outputs } = scalarOutputs(widget, data, () => 'overall', true);
    expect([outputs.a?.[0]?.value, outputs.b?.[0]?.value]).toEqual([110, 45]);
  });

  it('reduces every query over the range by its own reducer before evaluating formulas', () => {
    const { outputs, error } = scalarOutputs(table, tableData, (q) => table.options.reducers?.[q] ?? 'sum');
    expect(error).toBeNull();
    expect(outputs.a!.map((s) => [s.group.route, s.value])).toEqual([['/pay', 400], ['/home', 200]]);
    expect(outputs.c!.map((s) => s.value)).toEqual([expect.closeTo(0.3), expect.closeTo(0.2)]);
    // The error rate of the whole range, not an average of per-bucket rates; /home has no errors series.
    expect(outputs.f1!.map((s) => [s.group.route, s.value])).toEqual([['/pay', 10]]);
    expect(outputs.b).toBeUndefined();
  });

  it('merges groups into one value for a query value, and trends point by point', () => {
    const [value] = buildWidgets([
      {
        type: 'query_value',
        title: '5xx rate',
        layout: [0, 0, 3, 2],
        options: {
          queries: [
            { name: 'a', source: 'metrics', query: 'sum:hits{*} by {route}', hidden: true },
            { name: 'b', source: 'metrics', query: 'sum:errors{*} by {route}', hidden: true },
          ],
          formulas: [{ formula: 'b / a * 100' }],
          reducer: 'sum',
        },
      },
    ]) as [DataWidget];
    const { outputs } = scalarOutputs(value, tableData, () => 'sum', true);
    expect(outputs.f1).toEqual([{ group: {}, label: 'b / a * 100', value: expect.closeTo((40 / 600) * 100) }]);
    expect(scalarTrend(value, tableData, 'sum')).toEqual([
      [0, expect.closeTo((10 / 150) * 100)],
      [60_000, expect.closeTo((30 / 350) * 100)],
      [120_000, null],
    ]);
  });

  it('divides a rate by the time its queries were reduced over', () => {
    const rates = (reducer: 'sum' | 'avg') => {
      const widget = { ...table, options: { ...table.options, formulas: [{ formula: 'per_minute(a)' }] } } as DataWidget;
      return scalarOutputs(widget, tableData, () => reducer).outputs.f1!.map((o) => o.value);
    };
    // Both are requests per minute: the total over three minutes, and the average of the minutes.
    const total = scalarOutputs({ ...table, options: { ...table.options, formulas: [{ formula: 'a' }] } } as DataWidget, tableData, () => 'sum').outputs.f1!.map((o) => o.value! / 3);
    expect(rates('sum')).toEqual(total.map((v) => expect.closeTo(v)));
    expect(rates('avg').every((v) => v! > 0)).toBe(true);
  });

  it('reports formula errors instead of throwing', () => {
    const broken = { ...table, options: { ...table.options, formulas: [{ formula: 'a / z' }] } } as DataWidget;
    expect(scalarOutputs(broken, tableData, () => 'sum').error).toBe('Formula "a / z": Unknown query "z"');
  });
});
