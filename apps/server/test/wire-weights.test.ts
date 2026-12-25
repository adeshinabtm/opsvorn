// Per-span sampling weights: every upstream mechanism (Opsvorn SDK attribute, OTel tracestate
// threshold, Jaeger probabilistic tags, Datadog sampling metrics) turns into an adjusted count, so
// 1,000 requests sampled at 10% still read as 1,000 requests in APM and the query seam.
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { samplingStats, spans as spansTable } from '../src/db/schema';
import { convertSpans } from '../src/telemetry/intake/otlp-convert';
import { decodeTracesJson } from '../src/telemetry/intake/otlp-json';
import type { SpanInput } from '../src/telemetry/types';
import { writeSpans } from '../src/telemetry/traces/store';
import { flushSamplingStats, samplingStatsTracker, SamplingStatsTracker } from '../src/telemetry/wire/sampling-stats';
import {
  applySampleInfo,
  datadogKeepRate,
  otelSampleInfo,
  probability,
  rateFromJaegerTags,
  rateFromTraceState,
  weightForRate,
} from '../src/telemetry/wire/weights';
import { bootIntake, type Harness, type Json } from './intake-helpers';

const MIN = 60_000;

function makeSpan(traceId: string, spanId: string, parentSpanId: string | null, extra: Partial<SpanInput> = {}): SpanInput {
  return {
    traceId,
    spanId,
    parentSpanId,
    service: 'svc',
    name: 'op',
    kind: 'internal',
    startUs: 0,
    durationUs: 1,
    status: 'unset',
    attributes: {},
    resourceAttributes: {},
    events: [],
    links: [],
    ...extra,
  };
}

describe('sampling probabilities', () => {
  it('accepts probabilities in (0, 1] only', () => {
    expect(probability(0.25)).toBe(0.25);
    expect(probability('0.5')).toBe(0.5);
    expect(probability(1)).toBe(1);
    for (const bad of [0, -0.1, 1.5, Number.NaN, 'abc', null, undefined, {}]) expect(probability(bad)).toBeUndefined();
  });

  it('turns rates into whole adjusted counts between 1 and 10,000', () => {
    expect(weightForRate(1)).toBe(1);
    expect(weightForRate(0.1)).toBe(10);
    expect(weightForRate(0.0999755859375)).toBe(10);
    expect(weightForRate(0.3)).toBe(3);
    expect(weightForRate(1e-9)).toBe(10_000);
  });

  it('reads the OpenTelemetry tracestate threshold and the older p value', () => {
    // th is the rejection threshold T = (1 - p) * 2^56, hex with trailing zeros removed.
    expect(rateFromTraceState('ot=th:0')).toBe(1);
    expect(rateFromTraceState('ot=th:8')).toBe(0.5);
    expect(rateFromTraceState('ot=th:c')).toBe(0.25);
    expect(rateFromTraceState('ot=th:e668')).toBeCloseTo(0.1, 3);
    expect(rateFromTraceState('ot=th:e6666666666668')).toBeCloseTo(0.1, 12);
    expect(rateFromTraceState('ot=th:fd70a4')).toBeCloseTo(0.01, 6);
    expect(rateFromTraceState('vendor=abc,ot=rv:abcdef01234567;th:8,other=x')).toBe(0.5);
    expect(rateFromTraceState('ot=p:3')).toBe(0.125);
    expect(rateFromTraceState('ot=p:0')).toBe(1);
    for (const bad of [undefined, null, '', 'ot=th:', 'ot=th:xyz', 'ot=th:123456789012345', 'ot=p:63', 'ot=p:-1', 'dd=s:1', 'ot=rv:1234']) {
      expect(rateFromTraceState(bad)).toBeUndefined();
    }
  });

  it('reads Jaeger probabilistic sampler tags', () => {
    expect(rateFromJaegerTags({ 'sampler.type': 'probabilistic', 'sampler.param': 0.2 })).toBe(0.2);
    expect(rateFromJaegerTags({ 'sampler.type': 'probabilistic', 'sampler.param': '0.05' })).toBe(0.05);
    expect(rateFromJaegerTags({ 'sampler.type': 'ratelimiting', 'sampler.param': 2 })).toBeUndefined();
    expect(rateFromJaegerTags({ 'sampler.type': 'const', 'sampler.param': 1 })).toBeUndefined();
    // OpenTelemetry Go's jaegerremote sampler.
    expect(rateFromJaegerTags({ 'jaeger.sampler.type': 'probabilistic', 'jaeger.sampler.param': 0.1 })).toBe(0.1);
    expect(rateFromJaegerTags({ 'jaeger.sampler.type': 'ratelimiting', 'jaeger.sampler.param': 0 })).toBeUndefined();
  });

  it('prefers the Opsvorn attribute, then the tracestate, then Jaeger tags', () => {
    const jaeger = { 'sampler.type': 'probabilistic', 'sampler.param': 0.5 };
    expect(otelSampleInfo({ 'opsvorn.sample_rate': 0.1, ...jaeger }, 'ot=th:c')).toEqual({ rate: 0.1, mechanism: 'opsvorn' });
    expect(otelSampleInfo(jaeger, 'ot=th:c')).toEqual({ rate: 0.25, mechanism: 'otel' });
    expect(otelSampleInfo(jaeger, null)).toEqual({ rate: 0.5, mechanism: 'jaeger' });
    expect(otelSampleInfo({ 'http.method': 'GET' }, '')).toBeUndefined();
  });

  it('combines the Datadog rates as the Datadog Agent does', () => {
    // Tracer-applied rates always count: the legacy client rate and the pre-sampler rate.
    expect(datadogKeepRate({ _sample_rate: 0.25 }, { droppedPriorityZero: false })).toBe(0.25);
    expect(datadogKeepRate({ _sample_rate: 0.5, '_dd1.sr.rapre': 0.5 }, { droppedPriorityZero: false })).toBe(0.25);
    // Priority sampling only drops spans when P0 traces were dropped before they reached Opsvorn.
    expect(datadogKeepRate({ '_dd.agent_psr': 0.1 }, { droppedPriorityZero: false, priority: 1 })).toBeUndefined();
    expect(datadogKeepRate({ '_dd.agent_psr': 0.1 }, { droppedPriorityZero: true, priority: 1 })).toBe(0.1);
    expect(datadogKeepRate({ '_dd.rule_psr': 0.5, '_dd.limit_psr': 0.5, '_dd.agent_psr': 0.9 }, { droppedPriorityZero: true, priority: 1 })).toBe(0.25);
    // User-kept traces (priority 2) are kept whatever the rates say.
    expect(datadogKeepRate({ '_dd.rule_psr': 0.1 }, { droppedPriorityZero: true, priority: 2 })).toBeUndefined();
    expect(datadogKeepRate({ _sample_rate: 2, '_dd.agent_psr': 0 }, { droppedPriorityZero: true })).toBeUndefined();
  });

  it('applies a trace weight to every span of the trace, the root first', () => {
    const span = (traceId: string, spanId: string, parentSpanId: string | null) => makeSpan(traceId, spanId, parentSpanId);
    const batch = [span('t1', 'a', null), span('t1', 'b', 'a'), span('t1', 'c', 'b'), span('t2', 'd', 'x'), span('t2', 'e', 'd'), span('t3', 'f', null)];
    applySampleInfo(batch, [{ rate: 0.1, mechanism: 'opsvorn' }, undefined, { rate: 0.5, mechanism: 'otel' }, undefined, { rate: 0.25, mechanism: 'jaeger' }, undefined]);
    expect(batch.map((s) => [s.spanId, s.weight, s.sampling])).toEqual([
      ['a', 10, 'opsvorn'],
      ['b', 10, 'opsvorn'],
      // A span's own rate wins over its trace's.
      ['c', 2, 'otel'],
      // No root in the batch: the first span with a rate sets the trace weight.
      ['d', 4, 'jaeger'],
      ['e', 4, 'jaeger'],
      ['f', undefined, undefined],
    ]);
    const untouched = [span('t9', 'z', null)];
    applySampleInfo(untouched, [undefined]);
    expect(untouched[0]).not.toHaveProperty('weight');
    expect(untouched[0]).not.toHaveProperty('sampling');
  });
});

describe('OTLP conversion', () => {
  const otlp = (spans: Json[], resource: Json[] = [{ key: 'service.name', value: { stringValue: 'conv' } }]) => ({
    resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ scope: { name: 't' }, spans }] }],
  });
  const base = { name: 'op', kind: 2, startTimeUnixNano: '1700000000000000000', endTimeUnixNano: '1700000000001000000' };

  it('weights spans from the tracestate and the Opsvorn attribute and leaves others alone', () => {
    const out = convertSpans(
      decodeTracesJson(
        otlp([
        { ...base, traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', traceState: 'ot=th:c' },
        { ...base, traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203332', parentSpanId: 'b7ad6b7169203331' },
        { ...base, traceId: '1af7651916cd43dd8448eb211c80319c', spanId: 'c7ad6b7169203331', attributes: [{ key: 'opsvorn.sample_rate', value: { doubleValue: 0.01 } }] },
        { ...base, traceId: '2af7651916cd43dd8448eb211c80319c', spanId: 'd7ad6b7169203331' },
        ]),
      ),
    );
    expect(out.records.map((s) => [s.weight, s.sampling])).toEqual([
      [4, 'otel'],
      [4, 'otel'],
      [100, 'opsvorn'],
      [undefined, undefined],
    ]);
    // The attribute stays on the span (documented), so the trace view shows the rate.
    expect(out.records[2]!.attributes).toMatchObject({ 'opsvorn.sample_rate': 0.01 });
  });
});

describe('sampling statistics tracker', () => {
  it('counts spans, traces, estimates and bytes per minute, service, env and mechanism', () => {
    const now = Date.UTC(2026, 11, 12, 10, 30, 30);
    const t = new SamplingStatsTracker();
    const span = (spanId: string, parent: string | null, extra: Partial<SpanInput> = {}) =>
      makeSpan('tr', spanId, parent, { service: 'api', env: 'prod', startUs: (now - 5_000) * 1000, ...extra });
    t.record([span('a', null, { weight: 10, sampling: 'opsvorn' }), span('b', 'a', { weight: 10, sampling: 'opsvorn' }), span('c', null, { keep: false, sampling: 'datadog' })], 300, now);
    // A span dated far in the past is counted in the current minute.
    t.record([span('d', null, { startUs: 1 })], 100, now);
    const rows = t.drain().sort((a, b) => a.mechanism.localeCompare(b.mechanism));
    const minute = Date.UTC(2026, 11, 12, 10, 30);
    expect(rows).toEqual([
      { ts: minute, service: 'api', env: 'prod', mechanism: 'datadog', spans: 1, keptSpans: 0, estSpans: 1, traces: 1, keptTraces: 0, estTraces: 1, bytes: 100 },
      { ts: minute, service: 'api', env: 'prod', mechanism: 'none', spans: 1, keptSpans: 1, estSpans: 1, traces: 1, keptTraces: 1, estTraces: 1, bytes: 100 },
      { ts: minute, service: 'api', env: 'prod', mechanism: 'opsvorn', spans: 2, keptSpans: 2, estSpans: 20, traces: 1, keptTraces: 1, estTraces: 10, bytes: 200 },
    ]);
    expect(t.size).toBe(0);
    t.restore(rows);
    t.restore(rows.slice(0, 1));
    expect(t.drain().find((r) => r.mechanism === 'datadog')).toMatchObject({ spans: 2, bytes: 200 });
  });
});

describe('weighted traffic end to end', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootIntake();
  });

  afterAll(async () => {
    await h.close();
  });

  const str = (key: string, v: string) => ({ key, value: { stringValue: v } });
  const num = (key: string, v: number) => ({ key, value: { doubleValue: v } });
  const int = (key: string, v: number) => ({ key, value: { intValue: String(v) } });

  interface RootExtra {
    attrs?: Json[];
    traceState?: string;
  }

  /** `traces` sampled requests (each a server span with a database child), every tenth a 500. */
  function traffic(service: string, traces: number, extra: RootExtra): Json {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const spans = Array.from({ length: traces }, (_, i) => {
      const traceId = `${createHash('md5').update(service).digest('hex').slice(0, 8)}${String(i).padStart(24, '0')}`;
      const start = nowNs - BigInt(120 - (i % 60)) * 1_000_000_000n;
      const failed = i % 10 === 0;
      return [
        {
          traceId,
          spanId: `1${String(i).padStart(15, '0')}`,
          name: 'GET /items',
          kind: 2,
          startTimeUnixNano: String(start),
          endTimeUnixNano: String(start + 20_000_000n),
          attributes: [str('http.request.method', 'GET'), str('http.route', '/items'), int('http.response.status_code', failed ? 500 : 200), ...(extra.attrs ?? [])],
          status: failed ? { code: 2, message: 'boom' } : { code: 1 },
          ...(extra.traceState ? { traceState: extra.traceState } : {}),
        },
        {
          traceId,
          spanId: `2${String(i).padStart(15, '0')}`,
          parentSpanId: `1${String(i).padStart(15, '0')}`,
          name: 'SELECT items',
          kind: 3,
          startTimeUnixNano: String(start + 1_000_000n),
          endTimeUnixNano: String(start + 5_000_000n),
          attributes: [str('db.system', 'postgresql'), str('db.name', 'shop')],
        },
      ];
    }).flat();
    return {
      resourceSpans: [{ resource: { attributes: [str('service.name', service), str('deployment.environment', 'prod')] }, scopeSpans: [{ scope: { name: 'w' }, spans }] }],
    };
  }

  async function sendTraffic(service: string, traces: number, extra: RootExtra = {}) {
    const res = await h.send('POST', '/v1/traces', JSON.stringify(traffic(service, traces, extra)), { headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);
  }

  /** Entry-span requests and errors of a service through the query seam (as dashboards and monitors ask). */
  async function seam(service: string, rangeMs: number): Promise<{ hits: number; errors: number }> {
    const to = Date.now() + MIN;
    const body = await h.api<Json>('POST', '/telemetry/query', {
      queries: [
        { name: 'hits', source: 'spans', query: `service:${service}`, entryOnly: true },
        { name: 'errors', source: 'spans', query: `service:${service} status:error`, entryOnly: true },
      ],
      from: to - rangeMs,
      to,
      step: rangeMs > 3 * 3_600_000 ? 300_000 : 60_000,
    });
    expect(body.warnings.filter((w: string) => !w.includes('bucketed'))).toEqual([]);
    const total = (q: string) =>
      (body.series.find((s: Json) => s.query === q)?.points ?? []).reduce((a: number, p: [number, number | null]) => a + (p[1] ?? 0), 0);
    return { hits: total('hits'), errors: total('errors') };
  }

  it('counts 100 requests kept at 10% as 1,000 in APM service stats and the query seam', async () => {
    await sendTraffic('weighted-opsvorn', 100, { attrs: [num('opsvorn.sample_rate', 0.1)] });

    const from = Date.now() - 30 * MIN;
    const res = await h.api<Json>('GET', `/apm/services?from=${from}&to=${Date.now() + MIN}`);
    const svc = res.services.find((s: Json) => s.service === 'weighted-opsvorn');
    expect(svc).toMatchObject({ requests: 1000, errors: 100, errorRate: 10 });
    // The database the requests call is inferred with the same weight.
    const db = res.services.find((s: Json) => s.service === 'postgresql:shop');
    expect(db?.requests).toBe(1000);

    // Short ranges read the span rows, long ranges the trace metrics: both are weighted.
    expect(await seam('weighted-opsvorn', 30 * MIN)).toEqual({ hits: 1000, errors: 100 });
    expect(await seam('weighted-opsvorn', 6 * 3_600_000)).toEqual({ hits: 1000, errors: 100 });

    // Stored spans are kept once; the database child spans inherit the weight of their trace.
    const stored = await h.opsvorn.ctx.db.select({ weight: spansTable.weight }).from(spansTable).where(eq(spansTable.service, 'weighted-opsvorn'));
    expect(stored).toHaveLength(200);
    expect(new Set(stored.map((r) => r.weight))).toEqual(new Set([10]));
  });

  it('weights OTel threshold and Jaeger sampled traffic the same way', async () => {
    // 10% as the spec encodes it with four hex digits of precision.
    await sendTraffic('weighted-otel', 50, { traceState: 'ot=th:e668' });
    await sendTraffic('weighted-jaeger', 40, { attrs: [str('sampler.type', 'probabilistic'), num('sampler.param', 0.25)] });
    const res = await h.api<Json>('GET', `/apm/services?from=${Date.now() - 30 * MIN}&to=${Date.now() + MIN}`);
    const by = Object.fromEntries(res.services.map((s: Json) => [s.service, s]));
    expect(by['weighted-otel']).toMatchObject({ requests: 500, errors: 50 });
    expect(by['weighted-jaeger']).toMatchObject({ requests: 160 });
    expect((await seam('weighted-otel', 30 * MIN)).hits).toBe(500);
  });

  it('keeps unsampled traffic unweighted and lets one batch mix weights and dropped spans', async () => {
    await sendTraffic('weighted-none', 7);
    expect((await seam('weighted-none', 30 * MIN)).hits).toBe(7);

    const now = Date.now() * 1000;
    const span = (traceId: string, spanId: string, extra: Partial<SpanInput>) =>
      makeSpan(traceId, spanId, null, { service: 'weighted-mixed', name: 'GET /mixed', kind: 'server', startUs: now - 60_000_000, durationUs: 10_000, ...extra });
    const result = await writeSpans(
      h.opsvorn.ctx,
      [
        span('aaaa0000000000000000000000000001', 'aa00000000000001', { weight: 4 }),
        span('aaaa0000000000000000000000000002', 'aa00000000000002', {}),
        span('aaaa0000000000000000000000000003', 'aa00000000000003', { keep: false, weight: 2 }),
        span('aaaa0000000000000000000000000004', 'aa00000000000004', { weight: 99_999 }),
      ],
      { weight: 3 },
    );
    expect(result.accepted).toBe(4);
    const rows = await h.opsvorn.ctx.db.select({ spanId: spansTable.spanId, weight: spansTable.weight }).from(spansTable).where(eq(spansTable.service, 'weighted-mixed'));
    // The span value wins over the batch option, clamped to 10,000; keep:false spans are not stored.
    expect(Object.fromEntries(rows.map((r) => [r.spanId, r.weight]))).toEqual({ aa00000000000001: 4, aa00000000000002: 3, aa00000000000004: 10_000 });
    const res = await h.api<Json>('GET', `/apm/services?from=${Date.now() - 30 * MIN}&to=${Date.now() + MIN}`);
    expect(res.services.find((s: Json) => s.service === 'weighted-mixed')?.requests).toBe(4 + 3 + 2 + 10_000);
  });

  it('flushes ingestion statistics additively', async () => {
    const tracker = samplingStatsTracker(h.opsvorn.ctx);
    expect(tracker.size).toBeGreaterThan(0);
    await flushSamplingStats(h.opsvorn.ctx);
    expect(tracker.size).toBe(0);
    await sendTraffic('weighted-opsvorn', 10, { attrs: [num('opsvorn.sample_rate', 0.1)] });
    await flushSamplingStats(h.opsvorn.ctx);
    const rows = await h.opsvorn.ctx.db.select().from(samplingStats).where(eq(samplingStats.service, 'weighted-opsvorn'));
    const total = (k: 'spans' | 'keptSpans' | 'estSpans' | 'traces' | 'estTraces') => rows.reduce((a, r) => a + r[k], 0);
    // 110 traces of two spans: the root carries the rate and the child inherits it.
    expect(total('traces')).toBe(110);
    expect(total('estTraces')).toBe(1100);
    expect(total('spans')).toBe(220);
    expect(total('keptSpans')).toBe(220);
    expect(total('estSpans')).toBe(2200);
    expect(new Set(rows.map((r) => r.mechanism))).toEqual(new Set(['opsvorn']));
    expect(rows.reduce((a, r) => a + r.bytes, 0)).toBeGreaterThan(0);
  });
});
