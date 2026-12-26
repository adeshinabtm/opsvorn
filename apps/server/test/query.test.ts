import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { bucketSeconds, evaluateFormula as evaluate, parseFormula, pickStep, type SeriesResult } from '../src/shared/query';
import { setTelemetryQueryOverride } from '../src/telemetry/query';
import { writeMetrics } from '../src/telemetry/metrics/store';

const s = (group: Record<string, string>, values: Array<number | null>, t0 = 0): SeriesResult => ({
  group,
  label: JSON.stringify(group),
  points: values.map((v, i) => [t0 + i * 10_000, v]),
});

const evaluateFormula = (node: Parameters<typeof evaluate>[0], results: Record<string, SeriesResult[]>, label: string) => evaluate(node, results, label, bucketSeconds({ to: 20_000, step: 10_000 }));

describe('formulas', () => {
  it('respects precedence and reports syntax errors', () => {
    const node = parseFormula('a + b * 2');
    expect(evaluateFormula(node, { a: [s({}, [1])], b: [s({}, [3])] }, 'f')[0].points).toEqual([[0, 7]]);
    expect(() => parseFormula('a +')).toThrow(/ends unexpectedly/);
    expect(() => parseFormula('foo(a)')).toThrow(/Unknown function/);
    expect(() => parseFormula('max(a)')).toThrow(/takes 2 arguments/);
  });

  it('joins grouped series by group and broadcasts ungrouped ones', () => {
    const errors = [s({ service: 'api' }, [5, 0]), s({ service: 'web' }, [1, 2])];
    const hits = [s({ service: 'api' }, [50, 0]), s({ service: 'db' }, [9, 9])];
    const total = [s({}, [100, 200])];
    const rate = evaluateFormula(parseFormula('a / b * 100'), { a: errors, b: hits }, 'rate');
    expect(rate).toHaveLength(1);
    expect(rate[0].group).toEqual({ service: 'api' });
    // Division by zero leaves a gap instead of Infinity.
    expect(rate[0].points).toEqual([
      [0, 10],
      [10_000, null],
    ]);
    const share = evaluateFormula(parseFormula('a / c'), { a: errors, c: total }, 'share');
    expect(share.map((x) => x.points[1][1])).toEqual([0, 0.01]);
    expect(evaluateFormula(parseFormula('default_zero(a) + 1'), { a: [s({}, [null])] }, 'z')[0].points).toEqual([[0, 1]]);
  });

  it('turns counts into rates by the time they were counted over', () => {
    const counts = { a: [s({}, [20, 30, 40])] };
    const rate = (formula: string, to: number) => evaluate(parseFormula(formula), counts, 'rate', bucketSeconds({ to, step: 10_000 }))[0].points.map(([, v]) => v);
    // The last interval counts as far as it has come, but never less than a tenth.
    expect(rate('per_second(a)', 30_000)).toEqual([2, 3, 4]);
    expect(rate('per_second(a)', 25_000)).toEqual([2, 3, 8]);
    expect(rate('per_second(a)', 20_001)).toEqual([2, 3, 40]);
    expect(rate('per_minute(a) + per_hour(a / 2) / 60', 30_000)).toEqual([180, 270, 360]);
    // Every query is divided by its own time, e.g. a total by the whole range.
    const own = evaluate(parseFormula('per_minute(a) / per_minute(b)'), { a: [s({}, [60])], b: [s({}, [60])] }, 'own', (q) => (q === 'a' ? 60 : 600));
    expect(own[0].points).toEqual([[0, 10]]);
    expect(() => parseFormula('per_minute(60)')).toThrow(/needs a query/);
  });

  it('picks round steps no finer than the metric resolution', () => {
    expect(pickStep(5 * 60_000)).toBe(10_000);
    expect(pickStep(24 * 3_600_000)).toBe(300_000);
    expect(pickStep(3_600_000, 300, 60_000)).toBe(60_000);
    expect(pickStep(3_600_000, 300, 1_000)).toBe(20_000);
    expect(pickStep(3_600_000, 300, 25_000)).toBe(30_000);
    expect(pickStep(86_400_000, 300, 400_000)).toBe(600_000);
  });
});

describe('POST /api/v1/telemetry/query', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  let cookie: string;

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', databaseUrl: undefined, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
    const res = await opsvorn.app.inject({
      method: 'POST',
      url: '/api/v1/auth/setup',
      payload: { name: 'Olive Owner', email: 'owner@example.com', password: 'owner-password', orgName: 'Acme' },
    });
    const raw = res.headers['set-cookie'];
    cookie = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='))!.split(';')[0];
    setTelemetryQueryOverride(async (_ctx, q, range) => ({
      series: q.source === 'logs' ? [s({ service: 'api' }, [4, 8], range.from)] : [s({}, [2, 2], range.from)],
      warnings: [],
    }));
  });

  afterAll(async () => {
    setTelemetryQueryOverride(null);
    await opsvorn?.close();
  });

  const query = (payload: unknown) => opsvorn.app.inject({ method: 'POST', url: '/api/v1/telemetry/query', payload: payload as object, headers: { cookie } });

  it('runs named queries across sources and evaluates formulas on aligned buckets', async () => {
    const res = await query({
      from: 1_000_005,
      to: 1_600_000,
      queries: [
        { name: 'a', source: 'logs', query: 'status:error', groupBy: ['service'], hidden: true },
        { name: 'b', source: 'metrics', query: 'sum:requests{*}' },
      ],
      formulas: [{ formula: 'a / b', alias: 'errors per request' }],
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.step).toBe(10_000);
    expect(body.from).toBe(1_000_000);
    expect(body.series.map((x: { query: string }) => x.query)).toEqual(['b', 'errors per request']);
    expect(body.series[1].points).toEqual([
      [1_000_000, 2],
      [1_010_000, 4],
    ]);
  });

  it('rejects bad formulas and unknown references with 400', async () => {
    const base = { from: 0, to: 60_000, queries: [{ name: 'a', source: 'spans', query: '' }] };
    expect((await query({ ...base, formulas: [{ formula: 'a *' }] })).statusCode).toBe(400);
    const unknown = await query({ ...base, formulas: [{ formula: 'a / z' }] });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json().error).toMatch(/Unknown query "z"/);
    expect((await query({ ...base, queries: [...base.queries, { name: 'a', source: 'logs', query: '' }] })).statusCode).toBe(400);
  });

  it('reads metrics from the metric store when no override is installed', async () => {
    setTelemetryQueryOverride(null);
    try {
      const t0 = Math.floor(Date.now() / 60_000) * 60_000 - 10 * 60_000;
      const samples = [0, 1, 2].flatMap((i) => [
        { name: 'seam.cpu', kind: 'gauge' as const, timestamp: t0 + i * 60_000, value: 10 + i, tags: { host: 'web-1' } },
        { name: 'seam.cpu', kind: 'gauge' as const, timestamp: t0 + i * 60_000, value: 50, tags: { host: 'web-2' } },
      ]);
      const written = await writeMetrics(opsvorn.ctx, samples);
      expect(written.accepted).toBe(6);
      const res = await query({
        from: t0,
        to: t0 + 3 * 60_000,
        step: 60_000,
        queries: [{ name: 'a', source: 'metrics', query: 'avg:seam.cpu{*} by {host}' }],
        formulas: [{ formula: 'a * 2', alias: 'doubled' }],
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      const web1 = body.series.find((x: { query: string; group: Record<string, string> }) => x.query === 'a' && x.group.host === 'web-1');
      expect(web1.points).toEqual([
        [t0, 10],
        [t0 + 60_000, 11],
        [t0 + 120_000, 12],
      ]);
      const doubled = body.series.filter((x: { query: string }) => x.query === 'doubled');
      expect(doubled).toHaveLength(2);
      expect(doubled.find((x: { group: Record<string, string> }) => x.group.host === 'web-2').points[0]).toEqual([t0, 100]);

      const bad = await query({ from: t0, to: t0 + 60_000, queries: [{ name: 'a', source: 'metrics', query: 'avg:seam.cpu{' }] });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error).toMatch(/^Query a: /);
    } finally {
      setTelemetryQueryOverride(async (_ctx, q, range) => ({
        series: q.source === 'logs' ? [s({ service: 'api' }, [4, 8], range.from)] : [s({}, [2, 2], range.from)],
        warnings: [],
      }));
    }
  });
});
