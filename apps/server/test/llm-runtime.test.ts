import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MetricQueryResult } from '../src/shared/metrics';
import { applyLlmRetention } from '../src/telemetry/llm/retention';
import { emitLlmMetrics } from '../src/telemetry/llm/metrics';
import { runMetricQuery } from '../src/telemetry/metrics/query';
import { setTelemetryQueryOverride } from '../src/telemetry/query';
import { bootIntake, type Harness } from './intake-helpers';
import { embeddingSpan, genAiChat, otlpTraces, spanId, toolSpan, traceId, type SpanSpec } from './llm-helpers';

let h: Harness;
const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Math.floor(Date.now() / MIN) * MIN - 5 * MIN;

beforeAll(async () => {
  h = await bootIntake();
});

afterAll(async () => {
  setTelemetryQueryOverride(null);
  await h?.close();
});

async function ingest(spans: SpanSpec[], service = 'chat-api') {
  const res = await h.send('POST', '/v1/traces', JSON.stringify(otlpTraces(service, spans, { 'deployment.environment.name': 'prod' })), {
    headers: { 'content-type': 'application/json' },
  });
  expect(res.statusCode).toBe(200);
}

async function q<T = Record<string, any>>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return ((await h.opsvorn.ctx.db.execute(statement)) as unknown as { rows: T[] }).rows;
}

const metric = (query: string): Promise<MetricQueryResult> => runMetricQuery(h.opsvorn.ctx, { query, from: T0 - MIN, to: T0 + 6 * MIN, step: MIN });
const total = (res: MetricQueryResult) => res.series.reduce((n, s) => n + (s.stats.sum ?? 0), 0);

function call(t: string, at: number, model: string, tokens: [number, number] | null, error?: string): SpanSpec {
  return genAiChat({
    traceId: t,
    spanId: spanId(),
    start: at,
    durationMs: model === 'gpt-4o' ? 1200 : 400,
    model,
    messages: [{ role: 'user', content: 'hello' }],
    answer: error ? null : 'hi',
    inputTokens: tokens?.[0],
    outputTokens: tokens?.[1],
    error,
  });
}

describe('llm.* metrics', () => {
  it('emits per-minute counts, tokens, cost and latency that query back through the metrics store', async () => {
    const t = traceId();
    await ingest([
      call(t, T0 + 1000, 'gpt-4o', [1000, 100]),
      call(t, T0 + 2000, 'gpt-4o', [1000, 100]),
      call(t, T0 + MIN + 1000, 'gpt-4o', null, '429 Too Many Requests'),
      call(t, T0 + 3000, 'gpt-4o-mini', [500, 50]),
      call(t, T0 + MIN + 2000, 'gpt-4o-mini', [500, 50]),
      toolSpan({ traceId: t, spanId: spanId(), start: T0 + 5000, durationMs: 30, tool: 'lookup', args: {}, result: 'ok' }),
    ]);
    await ingest(
      [embeddingSpan({ traceId: traceId(), spanId: spanId(), start: T0 + 4000, durationMs: 80, model: 'text-embedding-3-small', inputTokens: 2000 })],
      'indexer',
    );

    const first = await emitLlmMetrics(h.opsvorn.ctx, { lagMs: 0 });
    expect(first).toMatchObject({ spans: 6, rejected: 0 });

    expect(total(await metric('sum:llm.requests{*}'))).toBe(6);
    expect(total(await metric('sum:llm.errors{*}'))).toBe(1);
    const byModel = await metric('sum:llm.requests{*} by {model}');
    expect(Object.fromEntries(byModel.series.map((s) => [s.group.model, s.stats.sum]))).toEqual({ 'gpt-4o': 3, 'gpt-4o-mini': 2, 'text-embedding-3-small': 1 });
    const perMinute = (await metric('sum:llm.requests{model:gpt-4o}')).series[0]!.points.filter(([, v]) => v);
    expect(perMinute).toEqual([
      [T0, 2],
      [T0 + MIN, 1],
    ]);

    const [cost] = await q<{ c: number }>(sql`select sum(cost_usd)::float8 as c from llm_spans where model = 'gpt-4o'`);
    expect(cost!.c).toBeCloseTo(2 * ((1000 * 2.5 + 100 * 10) / 1e6), 12);
    expect(total(await metric('sum:llm.cost{model:gpt-4o}'))).toBeCloseTo(cost!.c, 9);
    expect(total(await metric('sum:llm.tokens.input{ml_app:indexer}'))).toBe(2000);
    expect(total(await metric('sum:llm.tokens.output{env:prod,provider:openai}'))).toBe(300);
    const latency = await metric('max:llm.duration{model:gpt-4o-mini}');
    expect(Math.max(...latency.series[0]!.points.map(([, v]) => v ?? 0))).toBe(400);

    // deltas: a second run emits only what was ingested since the watermark
    expect((await emitLlmMetrics(h.opsvorn.ctx, { lagMs: 0 })).spans).toBe(0);
    await ingest([call(traceId(), T0 + 2 * MIN, 'gpt-4o', [10, 10])]);
    expect((await emitLlmMetrics(h.opsvorn.ctx, { lagMs: 0 })).spans).toBe(1);
    expect(total(await metric('sum:llm.requests{*}'))).toBe(7);
  });
});

describe('retention', () => {
  it('drops spans, content, interactions and evaluations older than llmDays', async () => {
    const old = traceId();
    const recent = traceId();
    const [oldSpan, recentSpan] = [spanId(), spanId()];
    const oldStart = Date.now() - 3 * 3600_000;
    await ingest([
      { ...call(old, oldStart, 'gpt-4o-mini', [10, 10]), spanId: oldSpan },
      call(old, oldStart + 1000, 'gpt-4o-mini', [10, 10]),
      { ...call(recent, Date.now() - MIN, 'gpt-4o-mini', [10, 10]), spanId: recentSpan },
    ]);
    const evaluations = [
      { traceId: old, spanId: oldSpan, label: 'helpfulness', metricType: 'score', value: 0.4, timestamp: oldStart + 5000 },
      { traceId: recent, spanId: recentSpan, label: 'helpfulness', metricType: 'score', value: 0.9 },
    ];
    const res = await h.send('POST', '/api/v1/llm/evaluations', JSON.stringify({ evaluations }), { headers: { 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);

    const counts = async (t: string) => {
      const [r] = await q<Record<string, string | number>>(sql`
        select (select count(*) from llm_spans where trace_id = ${t})::int as spans,
               (select count(*) from llm_span_content where trace_id = ${t})::int as content,
               (select count(*) from llm_traces where trace_id = ${t})::int as traces,
               (select count(*) from llm_evaluations where trace_id = ${t})::int as evaluations`);
      return r;
    };
    expect(await counts(old)).toEqual({ spans: 2, content: 2, traces: 1, evaluations: 1 });

    // nothing is old enough under the default 30 days
    expect(await applyLlmRetention(h.opsvorn.ctx)).toEqual({ spans: 0, content: 0, traces: 0, evaluations: 0 });
    await h.api('PUT', '/telemetry/retention', { llmDays: 1 });
    // one day later, measured from two hours ago: the three-hour-old interaction expires, the recent one stays
    expect(await applyLlmRetention(h.opsvorn.ctx, Date.now() - 2 * 3600_000 + DAY)).toEqual({ spans: 2, content: 2, traces: 1, evaluations: 1 });
    expect(await counts(old)).toEqual({ spans: 0, content: 0, traces: 0, evaluations: 0 });
    expect(await counts(recent)).toEqual({ spans: 1, content: 1, traces: 1, evaluations: 1 });
  });
});
