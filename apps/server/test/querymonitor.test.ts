import { describe, expect, it } from 'vitest';
import {
  compositeText,
  compositeTruth,
  defaultMonitorMessage,
  defaultQueryMonitorConfig,
  describeQueryCondition,
  evaluateComposite,
  findCompositeCycle,
  parseComposite,
  renderMonitorMessage,
  templateWarnings,
  tryParseComposite,
  validateCompositeConfig,
  validateQueryMonitorConfig,
  type Comparator,
  type Detection,
  type GroupStatus,
  type MonitorThresholds,
  type NoDataAction,
  type QueryMonitorConfig,
} from '../src/shared/monitorquery';
import {
  anomalyValue,
  changeValue,
  classifyValue,
  evaluationWindow,
  fetchRangeFor,
  monitorLevel,
  NO_DATA_KEPT_REASON,
  NO_DATA_REASON,
  outlierValues,
  reduceWindow,
  rollingWindowPoints,
  sampleGroups,
  stepGroups,
  summarizeGroups,
  templateContext,
  toEvaluatedGroup,
  worstPerBucket,
  type GroupSample,
  type GroupState,
  type StepConfig,
} from '../src/shared/monitorquery-eval';
import type { Point, SeriesResult } from '../src/shared/query';

const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;
const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

const series = (group: Record<string, string>, points: Point[]): SeriesResult => ({
  group,
  label: Object.entries(group)
    .map(([k, v]) => `${k}:${v}`)
    .join(', '),
  points,
});

/** Points every `step` over [from, to) with values from `f`. */
const pointsOf = (from: number, to: number, step: number, f: (t: number, i: number) => number | null): Point[] => {
  const out: Point[] = [];
  for (let t = from, i = 0; t < to; t += step, i++) out.push([t, f(t, i)]);
  return out;
};

const config = (patch: Partial<QueryMonitorConfig> = {}): QueryMonitorConfig => ({
  ...defaultQueryMonitorConfig('metric'),
  queries: [{ name: 'a', source: 'metrics', query: 'avg:system.cpu.user{*} by {host}' }],
  thresholds: { critical: 90 },
  ...patch,
});

describe('thresholds with hysteresis', () => {
  // [value, previous status, expected]
  const cases: Record<Comparator, { t: MonitorThresholds; steps: [number, GroupStatus | null, GroupStatus][] }> = {
    '>': {
      t: { critical: 90, warning: 70, criticalRecovery: 80, warningRecovery: 60 },
      steps: [
        [95, null, 'alert'],
        [85, 'alert', 'alert'],
        [75, 'alert', 'warn'],
        [50, 'alert', 'ok'],
        [65, 'warn', 'warn'],
        [55, 'warn', 'ok'],
        [65, 'ok', 'ok'],
        [72, 'ok', 'warn'],
        [90, 'ok', 'warn'],
      ],
    },
    '>=': {
      t: { critical: 90, criticalRecovery: 80 },
      steps: [
        [90, null, 'alert'],
        [80, 'alert', 'alert'],
        [79.9, 'alert', 'ok'],
        [85, 'ok', 'ok'],
      ],
    },
    '<': {
      t: { critical: 10, warning: 20, criticalRecovery: 15, warningRecovery: 25 },
      steps: [
        [5, null, 'alert'],
        [12, 'alert', 'alert'],
        [18, 'alert', 'warn'],
        [30, 'alert', 'ok'],
        [22, 'warn', 'warn'],
        [26, 'warn', 'ok'],
        [22, 'ok', 'ok'],
        [19, 'ok', 'warn'],
        [10, 'ok', 'warn'],
      ],
    },
    '<=': {
      t: { critical: 10 },
      steps: [
        [10, null, 'alert'],
        [10.1, 'alert', 'ok'],
        [9, 'ok', 'alert'],
      ],
    },
  };
  for (const [comparator, { t, steps }] of Object.entries(cases) as [Comparator, (typeof cases)[Comparator]][]) {
    it(`classifies values for ${comparator}`, () => {
      for (const [value, prev, expected] of steps) expect([value, prev, classifyValue(value, prev, t, comparator)]).toEqual([value, prev, expected]);
    });
  }

  it('walks a group through alert, warn and ok across evaluations', () => {
    const step: StepConfig = {
      thresholds: { critical: 90, warning: 70, criticalRecovery: 80 },
      comparator: '>',
      noData: { action: 'ignore', afterSeconds: 600 },
      windowSeconds: 300,
      grouped: true,
    };
    let groups: GroupState[] = [];
    const statuses: GroupStatus[] = [];
    for (const [i, value] of [50, 95, 85, 75, 50].entries()) {
      const res = stepGroups(step, groups, [{ key: 'host:a', group: { host: 'a' }, label: 'host:a', value, hasData: true }], NOW + i * M);
      groups = res.groups;
      statuses.push(groups[0]!.status);
    }
    expect(statuses).toEqual(['ok', 'alert', 'alert', 'warn', 'ok']);
    expect(groups[0]!.since).toBe(NOW + 4 * M);
  });
});

describe('windows and aggregation', () => {
  const pts = pointsOf(0, 100 * S, 10 * S, (_t, i) => i + 1);

  it('reduces the window with each aggregation', () => {
    const w = { from: 0, to: 100 * S };
    const got = Object.fromEntries((['avg', 'sum', 'min', 'max', 'last', 'count'] as const).map((a) => [a, reduceWindow(pts, w, 10 * S, a).value]));
    expect(got).toEqual({ avg: 5.5, sum: 55, min: 1, max: 10, last: 10, count: 10 });
    expect(reduceWindow(pts, { from: 30 * S, to: 60 * S }, 10 * S, 'sum').value).toBe(4 + 5 + 6);
    expect(
      reduceWindow(
        [
          [0, null],
          [10 * S, 4],
        ],
        w,
        10 * S,
        'avg',
      ).value,
    ).toBe(4);
    expect(reduceWindow([], w, 10 * S, 'avg')).toEqual({ value: null, hasData: false });
  });

  it('treats data that starts late as no data with requireFullWindow', () => {
    const late = pts.filter(([t]) => t >= 50 * S);
    const w = { from: 0, to: 100 * S };
    expect(reduceWindow(late, w, 10 * S, 'avg', false)).toEqual({ value: 8, hasData: true });
    expect(reduceWindow(late, w, 10 * S, 'avg', true)).toEqual({ value: null, hasData: false });
    expect(reduceWindow(pts, w, 10 * S, 'avg', true).hasData).toBe(true);
  });

  it('evaluates whole buckets before the delay', () => {
    const w = evaluationWindow({ window: 300, evaluationDelaySeconds: 60 }, NOW + 7 * S);
    expect(w.to).toBe(NOW - M);
    expect(w.to - w.from).toBe(5 * M);
    expect(w.to % w.step).toBe(0);
  });

  it('asks for 20 s buckets where pickStep would pick 15 s, which the metrics store widens', () => {
    expect(evaluationWindow({ window: 3600, evaluationDelaySeconds: 0 }, NOW).step).toBe(20 * S);
    expect(evaluationWindow({ window: 1800, evaluationDelaySeconds: 0 }, NOW).step).toBe(10 * S);
    expect(evaluationWindow({ window: 7200, evaluationDelaySeconds: 0 }, NOW).step).toBe(30 * S);
  });

  it('compares anomalies in buckets of at least a minute, the usual export interval', () => {
    const detection: Detection = { mode: 'anomaly', algorithm: 'robust', deviations: 3, seasonality: 'hourly', direction: 'both' };
    const w = evaluationWindow({ window: 900, evaluationDelaySeconds: 0, detection }, NOW + 25 * S);
    expect(w.step).toBe(M);
    expect([w.to % M, w.to - w.from]).toEqual([0, 15 * M]);
    expect(fetchRangeFor({ detection }, w).step).toBeGreaterThanOrEqual(M);
    expect(evaluationWindow({ window: 900, evaluationDelaySeconds: 0, detection: { mode: 'threshold' } }, NOW).step).toBe(10 * S);
  });

  it('charts the value each evaluation would have compared, the worst of each chart bucket', () => {
    for (const a of ['avg', 'sum', 'min', 'max', 'last', 'count'] as const) {
      const rolled = rollingWindowPoints(pts, { from: 0, to: 100 * S }, 10 * S, 30 * S, a, 10 * S);
      expect(rolled).toEqual(rolled.map(([t]) => [t, reduceWindow(pts, { from: t + 10 * S - 30 * S, to: t + 10 * S }, 10 * S, a).value]));
    }
    // The partial bucket at the end is skipped like an evaluation skips it.
    expect(rollingWindowPoints(pts, { from: 70 * S, to: 95 * S }, 10 * S, 30 * S, 'sum', 10 * S)).toEqual([
      [70 * S, 6 + 7 + 8],
      [80 * S, 7 + 8 + 9],
    ]);
    // Buckets wider than the window stand in for it: sums cover the window's length, counts are in evaluation buckets.
    const coarse: Point[] = [
      [0, 60],
      [60 * S, 120],
    ];
    expect(rollingWindowPoints(coarse, { from: 0, to: 120 * S }, 60 * S, 30 * S, 'sum', 10 * S)).toEqual([
      [0, 30],
      [60 * S, 60],
    ]);
    expect(rollingWindowPoints(coarse, { from: 0, to: 120 * S }, 60 * S, 30 * S, 'count', 10 * S)).toEqual([
      [0, 3],
      [60 * S, 3],
    ]);

    const spiky: Point[] = [
      [0, 5],
      [10 * S, 9],
      [20 * S, null],
      [30 * S, 2],
      [40 * S, 7],
      [50 * S, 1],
    ];
    expect(worstPerBucket(spiky, 30 * S, '>')).toEqual([
      [0, 9],
      [30 * S, 7],
    ]);
    expect(worstPerBucket(spiky, 30 * S, '<')).toEqual([
      [0, 5],
      [30 * S, 1],
    ]);
  });
});

describe('no data and group lifecycle', () => {
  const base = (action: NoDataAction, patch: Partial<StepConfig> = {}): StepConfig => ({
    thresholds: { critical: 90 },
    comparator: '>',
    noData: { action, afterSeconds: 300 },
    windowSeconds: 300,
    grouped: true,
    ...patch,
  });
  const state = (status: GroupStatus, silentMs: number, key = 'host:a'): GroupState => ({
    key,
    group: { host: key.slice(5) },
    label: key,
    status,
    reason: null,
    value: status === 'alert' ? 95 : 10,
    since: NOW - D,
    lastEvaluatedAt: NOW - M,
    lastDataAt: NOW - silentMs,
    lastNotifiedAt: null,
  });
  const silent = (key = 'host:a'): GroupSample => ({ key, group: { host: key.slice(5) }, label: key, value: null, hasData: false });

  it('applies each no-data action once the group is silent long enough', () => {
    const after = (action: NoDataAction, prev: GroupStatus) => {
      const g = stepGroups(base(action), [state(prev, 6 * M)], [silent()], NOW).groups[0]!;
      return [g.status, g.reason];
    };
    expect(after('alert', 'ok')).toEqual(['alert', NO_DATA_REASON]);
    expect(after('warn', 'ok')).toEqual(['warn', NO_DATA_REASON]);
    expect(after('resolve', 'alert')).toEqual(['ok', NO_DATA_REASON]);
    expect(after('ignore', 'alert')).toEqual(['alert', NO_DATA_KEPT_REASON]);
    expect(after('last', 'alert')).toEqual(['alert', NO_DATA_KEPT_REASON]);
    // Not silent for afterSeconds yet: the state is kept whatever the action.
    const early = stepGroups(base('alert'), [state('ok', 2 * M)], [silent()], NOW).groups[0]!;
    expect([early.status, early.reason]).toEqual(['ok', NO_DATA_KEPT_REASON]);
  });

  it('removes groups that stay silent, holding triggered ones with "keep the last state"', () => {
    // max(afterSeconds, 2 x window) = 10 minutes
    const ignore = stepGroups(base('ignore'), [state('alert', 11 * M), state('ok', 4 * M, 'host:b')], [], NOW);
    expect(ignore.removed.map((g) => g.key)).toEqual(['host:a']);
    expect(ignore.groups.map((g) => g.key)).toEqual(['host:b']);
    const last = stepGroups(base('last'), [state('alert', 11 * M)], [], NOW);
    expect(last.groups.map((g) => g.status)).toEqual(['alert']);
    expect(stepGroups(base('last'), [state('alert', 25 * H)], [], NOW).removed).toHaveLength(1);
    // An ungrouped monitor keeps its single group.
    const single = stepGroups(base('ignore', { grouped: false }), [{ ...state('ok', 3 * D), key: '*', group: {}, label: '' }], [], NOW);
    expect(single.groups.map((g) => g.key)).toEqual(['*']);
  });

  it('starts groups without data as no data, which makes the monitor pending', () => {
    const res = stepGroups(base('ignore', { grouped: false }), [], [{ key: '*', group: {}, label: '', value: null, hasData: false }], NOW);
    expect(res.groups.map((g) => g.status)).toEqual(['no_data']);
    expect(monitorLevel(res.groups)).toBe('no_data');
    expect(monitorLevel([...res.groups, { ...res.groups[0]!, key: 'x', status: 'ok' }])).toBe('ok');
  });

  it('drops groups of an old grouping and caps new groups', () => {
    const regrouped = stepGroups(
      base('ignore'),
      [{ ...state('alert', 0), key: '*', group: {}, label: '' }],
      [{ key: 'host:a', group: { host: 'a' }, label: 'host:a', value: 1, hasData: true }],
      NOW,
    );
    expect(regrouped.removed.map((g) => g.key)).toEqual(['*']);
    expect(regrouped.groups.map((g) => g.key)).toEqual(['host:a']);
    const many = Array.from({ length: 5 }, (_, i): GroupSample => ({ key: `host:${i}`, group: { host: String(i) }, label: `host:${i}`, value: 1, hasData: true }));
    const capped = stepGroups({ ...base('ignore'), maxGroups: 3 }, [], many, NOW);
    expect(capped.groups).toHaveLength(3);
    expect(capped.warnings[0]).toMatch(/Only 3 groups/);
  });
});

describe('detection modes', () => {
  const w = { from: NOW - 5 * M, to: NOW, step: M };

  it('change: compares the window with the same window earlier', () => {
    const c = config({ queries: [{ name: 'a', source: 'metrics', query: 'avg:req{*}' }], detection: { mode: 'change', compareToSeconds: 3600, changeType: 'percent' } });
    const now = series(
      {},
      pointsOf(w.from, w.to, M, () => 150),
    );
    const past = series(
      {},
      pointsOf(w.from - H, w.to - H, M, () => 100),
    );
    const { samples } = sampleGroups(c, { series: [now], past: [past], step: M }, w, false);
    expect(samples[0]!.value).toBe(50);
    expect(changeValue(130, 100, 'absolute')).toEqual({ value: 30 });
    expect(changeValue(0, 0, 'percent')).toEqual({ value: 0 });
    expect(changeValue(5, 0, 'percent').value).toBeNull();
    expect(changeValue(5, null, 'percent').reason).toMatch(/comparison window/);
  });

  it('anomaly: scores the share of points outside the band', () => {
    const basic: Detection & { mode: 'anomaly' } = { mode: 'anomaly', algorithm: 'basic', deviations: 2, seasonality: 'daily', direction: 'both' };
    const history = pointsOf(NOW - 3 * H, w.from, M, (_t, i) => 100 + ((i % 5) - 2));
    const spike = [...history, ...pointsOf(w.from, w.to, M, () => 200)];
    const calm = [...history, ...pointsOf(w.from, w.to, M, (_t, i) => 100 + ((i % 3) - 1))];
    expect(anomalyValue(spike, basic, M, w).value).toBe(100);
    expect(anomalyValue(calm, basic, M, w).value).toBe(0);
    expect(anomalyValue(spike, { ...basic, direction: 'below' }, M, w).value).toBe(0);

    // agile follows the daily pattern and flags a departure from it.
    const agile: Detection & { mode: 'anomaly' } = { ...basic, algorithm: 'agile' };
    const step = 10 * M;
    const ww = { from: NOW - 30 * M, to: NOW };
    const daily = (t: number) => 100 + 50 * Math.sin((2 * Math.PI * t) / D);
    const seasonal = pointsOf(NOW - 4 * D, NOW, step, (t) => daily(t) + (t % (20 * M) ? 1 : -1));
    expect(anomalyValue(seasonal, agile, step, ww).value).toBe(0);
    const shifted = seasonal.map(([t, v]): Point => [t, t >= ww.from ? (v ?? 0) + 80 : v]);
    expect(anomalyValue(shifted, agile, step, ww).value).toBe(100);
    const young = anomalyValue(
      pointsOf(NOW - H, NOW, step, () => 1),
      agile,
      step,
      ww,
    );
    expect(young).toMatchObject({ value: null, hasData: true });
    expect(young.reason).toMatch(/Not enough history/);

    // robust shrugs off one unusual season, and waits for 3 seasons of history.
    const robust: Detection & { mode: 'anomaly' } = { ...basic, algorithm: 'robust', seasonality: 'hourly' };
    const rs = 5 * M;
    const rw = { from: NOW - 15 * M, to: NOW };
    const hourly = (t: number) => 100 + 5 * Math.sin((2 * Math.PI * t) / H) + (t % (10 * M) ? 1 : -1);
    const dipped = pointsOf(NOW - 4 * H, NOW, rs, (t) => (t < NOW - 3 * H ? 10 : hourly(t)));
    expect(anomalyValue(dipped, robust, rs, rw).value).toBe(0);
    const jumped = dipped.map(([t, v]): Point => [t, t >= rw.from ? (v ?? 0) + 40 : v]);
    expect(anomalyValue(jumped, robust, rs, rw).value).toBe(100);
    const thin = anomalyValue(pointsOf(NOW - 2 * H - 20 * M, NOW, rs, hourly), robust, rs, rw);
    expect(thin).toMatchObject({ value: null, hasData: true });
    expect(thin.reason).toMatch(/at least 3 hours of history/);
  });

  it('forecast: projects the trend to the horizon', () => {
    const c = config({
      queries: [{ name: 'a', source: 'metrics', query: 'max:disk.used{*}' }],
      detection: { mode: 'forecast', lookbackSeconds: 86_400, horizonSeconds: 7 * 86_400 },
    });
    // 50% a day ago, filling 1 point per hour.
    const disk = series(
      {},
      pointsOf(NOW - D, NOW, 10 * M, (t) => 50 + (t - (NOW - D)) / H),
    );
    const { samples, bands } = sampleGroups(c, { series: [disk], step: 10 * M }, { from: NOW - 10 * M, to: NOW, step: 10 * M }, false);
    expect(samples[0]!.value).toBeCloseTo(50 + 24 + 7 * 24, 0);
    const band = bands.get('*')!;
    expect(band[0]!.t).toBe(NOW);
    expect(band[band.length - 1]!.t).toBe(NOW + 7 * D);
  });

  it('outlier: flags the group that departs from its peers', () => {
    const outlier: Detection & { mode: 'outlier' } = { mode: 'outlier', tolerance: 3, percent: 10 };
    const host = (name: string, v: number) =>
      series(
        { host: name },
        pointsOf(w.from, w.to, M, (_t, i) => v + (i % 2)),
      );
    const scores = outlierValues([host('a', 50), host('b', 50), host('c', 51), host('d', 90)], outlier, M, w);
    expect(scores.get('host:d')!.value).toBe(100);
    expect(scores.get('host:a')!.value).toBe(0);
    const pair = outlierValues([host('a', 50), host('d', 90)], outlier, M, w);
    expect(pair.get('host:d')).toMatchObject({ value: null, hasData: true });
    expect(pair.get('host:d')!.reason).toMatch(/at least 3 groups/);
  });

  it('describes the condition and summarizes the groups', () => {
    expect(describeQueryCondition(config({ queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{*}' }] }))).toBe('avg of a over the last 5m > 90');
    const step: StepConfig = { thresholds: { critical: 90, warning: 70 }, comparator: '>', noData: { action: 'ignore', afterSeconds: 600 }, windowSeconds: 300, grouped: true };
    const samples: GroupSample[] = [
      { key: 'host:a', group: { host: 'a' }, label: 'host:a', value: 97.2, hasData: true },
      { key: 'host:b', group: { host: 'b' }, label: 'host:b', value: 40, hasData: true },
      { key: 'host:c', group: { host: 'c' }, label: 'host:c', value: 75, hasData: true },
    ];
    const groups = stepGroups(step, [], samples, NOW).groups.map(toEvaluatedGroup);
    const opts = { comparator: '>' as const, thresholds: step.thresholds, detection: { mode: 'threshold' as const }, groupBy: ['host'] };
    expect(summarizeGroups(groups, opts)).toBe('1 of 3 hosts alerting; max 97.2 > 90');
    expect(
      summarizeGroups(
        groups.filter((g) => g.key === 'host:b'),
        opts,
      ),
    ).toBe('All 1 host OK; max 40');
  });
});

describe('notification templates', () => {
  const ctx = (state: 'alert' | 'warning' | 'recovery' | 'no_data', value: number | null) =>
    templateContext({
      state,
      value,
      thresholds: { critical: 90, warning: 70 },
      comparator: '>',
      detection: { mode: 'threshold' },
      monitorName: 'High CPU',
      monitorUrl: 'http://opsvorn.test/monitors/1',
      label: 'host:web-1',
      group: { host: 'web-1' },
      windowSeconds: 300,
    });

  it('renders variables and sections per state', () => {
    const tpl =
      '{{#is_alert}}ALERT {{group.host}} at {{value}} {{comparator}} {{threshold}}{{/is_alert}}{{#is_warning}}WARN {{warn_threshold}}{{/is_warning}}{{^is_alert}} [{{monitor.name}}]{{/is_alert}}{{#is_recovery}} back{{/is_recovery}}{{#is_no_data}} silent for {{window}}{{/is_no_data}}{{bogus}}';
    expect(renderMonitorMessage(tpl, ctx('alert', 95))).toBe('ALERT web-1 at 95 > 90');
    expect(renderMonitorMessage(tpl, ctx('warning', 75))).toBe('WARN 70 [High CPU]');
    expect(renderMonitorMessage(tpl, ctx('recovery', 40))).toBe('[High CPU] back');
    expect(renderMonitorMessage(tpl, ctx('no_data', null))).toBe('[High CPU] silent for 5m');
    expect(renderMonitorMessage(defaultMonitorMessage(true), ctx('alert', 95))).toBe('High CPU on host:web-1: 95 > 90 over the last 5m.');
  });

  it('renders a section only for groups with a matching value', () => {
    const tpl =
      '{{#is_match "group.env" "prod" "live"}}Page someone{{/is_match}}{{^is_match "group.env" "prod" "live"}}Tomorrow{{/is_match}}' +
      '{{#is_exact_match "group.env" "production"}} now{{/is_exact_match}}{{#is_exact_match "group.team" ""}} (no team){{/is_exact_match}}';
    const text = (tags: Record<string, string>) => renderMonitorMessage(tpl, { state: 'alert', values: {}, tags });
    expect(text({ env: 'production' })).toBe('Page someone now (no team)');
    expect(text({ env: 'pre-PROD', team: 'web' })).toBe('Page someone');
    expect(text({ env: 'staging', team: 'web' })).toBe('Tomorrow');
    expect(templateWarnings(tpl)).toEqual([]);
    expect(templateWarnings('{{#is_match}}x{{/is_match}}')).toHaveLength(1);
  });

  it('lists unknown variables and unbalanced sections', () => {
    expect(templateWarnings('{{value}} {{group.host}} {{#is_alert}}x{{/is_alert}}')).toEqual([]);
    expect(templateWarnings('{{foo}} {{#is_bogus}}x{{/is_bogus}} {{#is_alert}}')).toEqual([
      'Unknown variable {{foo}} renders empty',
      'Unknown section {{#is_bogus}}',
      'Section {{#is_alert}} is not closed',
    ]);
  });
});

describe('composite monitors', () => {
  it('parses and evaluates boolean expressions', () => {
    const node = parseComposite('a && (b || !c)');
    expect(evaluateComposite(node, { a: true, b: false, c: false })).toBe(true);
    expect(evaluateComposite(node, { a: true, b: false, c: true })).toBe(false);
    expect(evaluateComposite(node, { a: false, b: true, c: false })).toBe(false);
    expect(evaluateComposite(parseComposite('a and not b or c'), { a: true, b: true, c: false })).toBe(false);
    expect(evaluateComposite(parseComposite('a and not b or c'), { a: false, b: false, c: true })).toBe(true);
    expect(tryParseComposite('a &&')).toMatchObject({ ok: false, error: 'The expression ends unexpectedly' });
    expect(tryParseComposite('cpu && b')).toMatchObject({ ok: false, position: 0 });
    expect(tryParseComposite('a b')).toMatchObject({ ok: false, error: 'Unexpected "b"', position: 2 });
    expect(tryParseComposite('(a || b')).toMatchObject({ ok: false, error: 'Expected ")"' });
  });

  it('says what an expression means with the names of the monitors', () => {
    const name = (letter: string) => ({ a: 'Checkout API', b: 'Payments', c: 'Deploys' })[letter] ?? letter;
    expect(compositeText('a && b', name)).toBe('Checkout API and Payments are alerting');
    expect(compositeText('a || b', name)).toBe('Checkout API or Payments is alerting');
    expect(compositeText('a && !c', name)).toBe('Checkout API is alerting and Deploys is not alerting');
    const nested = compositeText('a && (b || !c)', name);
    expect(nested).toContain('Payments');
    expect(nested).toMatch(/and \(.*or.*\)/);
  });

  it('counts down monitors (and degraded ones with includeWarn) as triggered', () => {
    expect(compositeTruth('down', false)).toBe(true);
    expect(compositeTruth('degraded', false)).toBe(false);
    expect(compositeTruth('degraded', true)).toBe(true);
    for (const s of ['up', 'paused', 'maintenance', 'pending']) expect(compositeTruth(s, true)).toBe(false);
  });

  it('validates references and finds cycles', () => {
    const refs = [
      { ref: 'a', monitorId: 'm1' },
      { ref: 'b', monitorId: 'm2' },
    ];
    expect(validateCompositeConfig({ monitors: refs, expression: 'a || b', includeWarn: false, message: '' })).toEqual([]);
    const msgs = (c: Parameters<typeof validateCompositeConfig>[0], self?: string) => validateCompositeConfig(c, self).map((i) => i.message);
    expect(msgs({ monitors: refs, expression: 'a || c', includeWarn: false, message: '' })).toEqual([
      'The expression uses "c", which is not one of the monitors',
      'Monitor b is not used in the expression',
    ]);
    expect(msgs({ monitors: [...refs, { ref: 'a', monitorId: 'm3' }], expression: 'a || b', includeWarn: false, message: '' })).toEqual(['Reference "a" is used twice']);
    expect(msgs({ monitors: refs, expression: 'a || b', includeWarn: false, message: '' }, 'm2')).toEqual(['A composite monitor cannot include itself']);

    const graph: Record<string, string[]> = { A: ['B', 'x'], B: ['C'], C: ['A'], D: ['B', 'C'] };
    expect(findCompositeCycle('A', (id) => graph[id])).toEqual(['A', 'B', 'C', 'A']);
    expect(findCompositeCycle('D', (id) => graph[id])).toBeNull();
    const diamond: Record<string, string[]> = { A: ['B', 'C'], B: ['D'], C: ['D'] };
    expect(findCompositeCycle('A', (id) => diamond[id])).toBeNull();
  });
});

describe('config validation', () => {
  const issues = (c: QueryMonitorConfig, type: 'metric' | 'log' | 'apm' = 'metric') => validateQueryMonitorConfig(type, c).map((i) => i.message);

  it('accepts a valid metric monitor', () => {
    expect(issues(config())).toEqual([]);
  });

  it('rejects mismatched sources, bad formulas and bad metric expressions', () => {
    expect(issues(config({ queries: [{ name: 'a', source: 'logs', query: 'status:error' }] })).join(' ')).toMatch(/metric/i);
    expect(issues(config({ formula: 'a +' })).join(' ')).toMatch(/formula/i);
    expect(issues(config({ queries: [{ name: 'a', source: 'metrics', query: 'avg:' }] }))).not.toEqual([]);
    expect(issues(config({ detection: { mode: 'outlier', tolerance: 3, percent: 10 }, queries: [{ name: 'a', source: 'metrics', query: 'avg:cpu{*}' }] })).join(' ')).toMatch(
      /group/,
    );
  });
});
