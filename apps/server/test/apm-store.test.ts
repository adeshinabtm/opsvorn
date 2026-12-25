// Span store against the database: µs precision, idempotency, trace metrics, dependencies, error
// issues, retention and the query exports used by monitors and dashboards.
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/api/helpers';
import { errorIssues } from '../src/db/schema';
import { getTelemetryRetention, setTelemetryRetention } from '../src/telemetry/retention';
import { updateIssue } from '../src/telemetry/traces/issues';
import { apmErrorIssues } from '../src/telemetry/traces/monitor-issues';
import type { AggregateSeries } from '../src/shared/apm';
import { aggregateSpans, apmStats, listServices } from '../src/telemetry/traces/query';
import { applyTraceRetention, resolvePendingLinks } from '../src/telemetry/traces/runtime';
import { SKETCH_RELATIVE_ERROR } from '../src/telemetry/traces/sketch';
import { searchSpans } from '../src/telemetry/traces/spans';
import { DAY, HOUR, MINUTE, hourRetentionDays, loadStats, serviceMap, statWindow } from '../src/telemetry/traces/stats';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import { bootApm, newSpanId, newTraceId, span, type Session } from './apm-fixtures';

let s: Session;
const ctx = () => s.opsvorn.ctx;
/** An hour-aligned start two hours ago: every test writes inside [base, base + 1h). */
const base = Math.floor((Date.now() - 2 * HOUR) / HOUR) * HOUR;
const us = (ms: number) => ms * 1000;

async function q<T = Record<string, unknown>>(query: ReturnType<typeof sql>): Promise<T[]> {
  return rows<T>(await ctx().db.execute(query));
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeAll(async () => {
  s = await bootApm();
});
afterAll(async () => {
  await s?.opsvorn.close();
});

describe('writeSpans', () => {
  it('keeps microsecond precision and ignores re-sent spans', async () => {
    const traceId = newTraceId();
    const root = newSpanId();
    const startUs = us(base + 7 * MINUTE) + 123_457;
    const batch: SpanInput[] = [
      span({ traceId, spanId: root, service: 'precise', kind: 'server', startUs, durationUs: 1234.5, attributes: { 'http.method': 'GET', 'http.route': '/users/:id', 'http.status_code': 200 } }),
      span({ traceId, parentSpanId: root, service: 'precise', kind: 'client', startUs: startUs + 1, durationUs: 7, attributes: { 'db.system': 'postgresql', 'db.statement': "SELECT * FROM users WHERE id = 42 AND name = 'bob'" } }),
    ];
    const first = await writeSpans(ctx(), [...batch, batch[0]!, { ...batch[0]!, traceId: 'not-a-trace-id' }]);
    expect(first.accepted).toBe(3);
    expect(first.rejected).toBe(1);
    expect(first.errors?.[0]).toMatch(/invalid trace id/);

    const stored = await q<{ span_id: string; start_us: number; duration_ms: number; resource: string; statement: string; is_entry: boolean }>(sql`
      select span_id, (extract(epoch from start_time) * 1000000)::float8 as start_us, duration_ms, resource, attributes ->> 'db.statement' as statement, is_entry
      from spans where trace_id = ${traceId} order by start_time`);
    expect(stored.map((r) => Number(r.start_us))).toEqual([startUs, startUs + 1]);
    expect(Number(stored[0]!.duration_ms)).toBeCloseTo(1.2345, 9);
    expect(stored[0]).toMatchObject({ resource: 'GET /users/:id', is_entry: true });
    expect(stored[1]).toMatchObject({ resource: 'SELECT users', statement: 'SELECT * FROM users WHERE id = ? AND name = ?', is_entry: false });

    const page = await searchSpans(ctx(), { query: `trace_id:${traceId}`, from: base, to: base + HOUR });
    expect(page.spans.map((x) => Math.round(x.start * 1000))).toEqual([startUs + 1, startUs]);

    expect(await writeSpans(ctx(), batch)).toEqual({ accepted: 2, rejected: 0 });
    const [stats] = await q<{ hits: number }>(sql`select sum(hits)::int as hits from apm_stats where service = 'precise' and res = 60 and resource = ''`);
    expect(Number(stats!.hits)).toBe(1);
    const [count] = await q<{ n: number }>(sql`select count(*)::int as n from spans where trace_id = ${traceId}`);
    expect(Number(count!.n)).toBe(2);
  });

  it('records trace metrics, dependencies and errors without storing spans when keep is false', async () => {
    const traceId = newTraceId();
    const root = newSpanId();
    const startUs = us(base + 9 * MINUTE);
    const res = await writeSpans(
      ctx(),
      [
        span({ traceId, spanId: root, service: 'sampled-out', kind: 'server', startUs, durationUs: 5000, status: 'error', attributes: { 'http.method': 'GET', 'http.route': '/x', 'http.status_code': 500 }, events: [{ timeUs: startUs + 10, name: 'exception', attributes: { 'exception.type': 'SampledError', 'exception.message': 'dropped but counted' } }] }),
        span({ traceId, parentSpanId: root, service: 'sampled-out', kind: 'client', startUs: startUs + 5, durationUs: 900, attributes: { 'db.system': 'redis', 'db.statement': 'GET k' } }),
      ],
      { keep: false },
    );
    expect(res).toEqual({ accepted: 2, rejected: 0 });
    const [stored] = await q<{ n: number }>(sql`select count(*)::int as n from spans where trace_id = ${traceId}`);
    expect(Number(stored!.n)).toBe(0);
    const [stats] = await q<{ hits: number; errors: number }>(sql`select sum(hits)::int as hits, sum(errors)::int as errors from apm_stats where service = 'sampled-out' and res = 60 and resource = ''`);
    expect(stats).toMatchObject({ hits: 1, errors: 1 });
    const deps = await q<{ callee: string }>(sql`select callee from apm_deps where caller = 'sampled-out' and res = 60`);
    expect(deps.map((d) => d.callee)).toContain('redis');
    const [issue] = await q<{ count: number }>(sql`select count::int as count from error_issues where service = 'sampled-out'`);
    expect(Number(issue!.count)).toBe(1);
    const [pending] = await q<{ n: number }>(sql`select count(*)::int as n from apm_pending_links where trace_id = ${traceId}`);
    expect(Number(pending!.n)).toBe(0);
  });

  it('scales trace metrics, dependencies and error counts by the sampling weight', async () => {
    const traceId = newTraceId();
    const root = newSpanId();
    const startUs = us(base + 11 * MINUTE);
    await writeSpans(
      ctx(),
      [
        span({ traceId, spanId: root, service: 'weighted', kind: 'server', startUs, durationUs: 4000, status: 'error', attributes: { 'http.method': 'GET', 'http.route': '/w', 'http.status_code': 503 }, events: [{ timeUs: startUs + 10, name: 'exception', attributes: { 'exception.type': 'WeightedError', 'exception.message': 'one in ten' } }] }),
        span({ traceId, parentSpanId: root, service: 'weighted', kind: 'client', startUs: startUs + 5, durationUs: 1000, attributes: { 'db.system': 'redis', 'db.statement': 'GET k' } }),
      ],
      { weight: 10 },
    );
    const [stats] = await q<{ hits: number; errors: number; h5: number; dur: number }>(
      sql`select sum(hits)::int as hits, sum(errors)::int as errors, sum(http_5xx)::int as h5, sum(dur_sum)::float8 as dur from apm_stats where service = 'weighted' and res = 60 and resource = ''`,
    );
    expect(stats).toMatchObject({ hits: 10, errors: 10, h5: 10 });
    expect(Number(stats!.dur)).toBeCloseTo(40, 6);
    const [dep] = await q<{ calls: number }>(sql`select sum(calls)::int as calls from apm_deps where caller = 'weighted' and callee = 'redis' and res = 60`);
    expect(Number(dep!.calls)).toBe(10);
    const [issue] = await q<{ count: number }>(sql`select count::int as count from error_issues where service = 'weighted'`);
    expect(Number(issue!.count)).toBe(10);
    const [errs] = await q<{ n: number }>(sql`select sum(s.count)::int as n from error_stats s join error_issues i on i.fingerprint = s.fingerprint where i.service = 'weighted'`);
    expect(Number(errs!.n)).toBe(10);
    // The spans themselves are stored once.
    const [stored] = await q<{ n: number }>(sql`select count(*)::int as n from spans where trace_id = ${traceId}`);
    expect(Number(stored!.n)).toBe(2);
    const p50 = await aggregateSpans(ctx(), { query: 'service:weighted', entryOnly: true, measure: { agg: 'p50', field: '@duration' }, from: base, to: base + HOUR, source: 'metrics' });
    expect(p50.series[0]!.points[0]![1]).toBeCloseTo(4, 0);
  });

  it('merges trace metrics across batches with percentiles inside the sketch error', async () => {
    const rand = mulberry32(7);
    const minute = base + 5 * MINUTE;
    const input: SpanInput[] = [];
    const durations: number[] = [];
    let errors = 0;
    for (let i = 0; i < 1000; i++) {
      const durationUs = Math.round(Math.exp(rand() * Math.log(2000)) * 1000);
      const failed = rand() < 0.1;
      if (failed) errors++;
      durations.push(durationUs / 1000);
      input.push(
        span({
          service: 'stats-svc',
          kind: 'server',
          startUs: us(minute) + i * 1000,
          durationUs,
          version: i < 500 ? '1.0.0' : '1.1.0',
          attributes: { 'http.method': 'GET', 'http.route': '/items', 'http.status_code': failed ? 503 : 200 },
        }),
      );
    }
    // Two batches hit the same minute rows, so the second one goes through the upsert merge.
    await writeSpans(ctx(), input.slice(0, 500));
    await writeSpans(ctx(), input.slice(500));

    const sorted = [...durations].sort((a, b) => a - b);
    const rank = (p: number) => sorted[Math.max(1, Math.ceil(p * sorted.length)) - 1]!;
    const within = (got: number | null, want: number) => expect(Math.abs((got ?? NaN) - want) / want).toBeLessThanOrEqual(SKETCH_RELATIVE_ERROR + 1e-9);

    const minuteStats = await apmStats(ctx(), { service: 'stats-svc', from: base, to: base + HOUR, step: MINUTE });
    expect(minuteStats.step).toBe(MINUTE);
    expect(minuteStats.requests.find(([t]) => t === minute)?.[1]).toBe(1000);
    expect(minuteStats.requests.reduce((n, [, v]) => n + (v ?? 0), 0)).toBe(1000);
    const t = minuteStats.totals;
    expect(t.requests).toBe(1000);
    expect(t.errors).toBe(errors);
    expect(t.errorRate).toBeCloseTo((errors / 10), 9);
    expect(t.avgMs).toBeCloseTo(durations.reduce((a, b) => a + b, 0) / 1000, 6);
    expect(t.maxMs).toBeCloseTo(sorted[999]!, 9);
    expect(t.minMs).toBeCloseTo(sorted[0]!, 9);
    within(t.p50, rank(0.5));
    within(t.p90, rank(0.9));
    within(t.p95, rank(0.95));
    within(t.p99, rank(0.99));

    // The hourly rollup holds the same totals.
    const hourly = await apmStats(ctx(), { service: 'stats-svc', from: base, to: base + HOUR, step: HOUR });
    expect(hourly.requests).toEqual([[base, 1000]]);
    expect(hourly.totals.p95).toBe(t.p95);

    // Per resource and per version.
    const resource = await apmStats(ctx(), { service: 'stats-svc', resource: 'GET /items', from: base, to: base + HOUR });
    expect(resource.totals.requests).toBe(1000);
    const v1 = await apmStats(ctx(), { service: 'stats-svc', version: '1.0.0', from: base, to: base + HOUR });
    expect(v1.totals.requests).toBe(500);

    const [row] = await q<{ hits: number; h5: number; n: number }>(sql`
      select hits, http_5xx as h5, (select sum(value::int) from jsonb_each_text(hist))::int as n
      from apm_stats where service = 'stats-svc' and res = 60 and resource = '' and version = '1.1.0'`);
    expect(Number(row!.hits)).toBe(500);
    expect(Number(row!.n)).toBe(500);
    expect(Number(row!.h5)).toBe(input.slice(500).filter((x) => x.attributes['http.status_code'] === 503).length);
  });
});

describe('dependencies', () => {
  const env = 'deps-env';
  it('derives calls in a batch, resolves cross-batch links once and builds the service map', async () => {
    const traceId = newTraceId();
    const at = us(base + 10 * MINUTE);
    const ids = { web: newSpanId(), webOut: newSpanId(), gw: newSpanId(), db: newSpanId(), produce: newSpanId(), consume: newSpanId() };
    await writeSpans(ctx(), [
      span({ traceId, spanId: ids.web, service: 'web-frontend', env, kind: 'server', startUs: at, durationUs: 90_000, attributes: { 'http.method': 'GET', 'http.route': '/checkout', 'http.status_code': 200 } }),
      span({ traceId, spanId: ids.webOut, parentSpanId: ids.web, service: 'web-frontend', env, kind: 'client', startUs: at + 1000, durationUs: 80_000, attributes: { 'http.method': 'POST', 'http.url': 'http://api-gateway:8080/api/orders', 'http.status_code': 201 } }),
      span({ traceId, spanId: ids.gw, parentSpanId: ids.webOut, service: 'api-gateway', env, kind: 'server', startUs: at + 2000, durationUs: 70_000, attributes: { 'http.method': 'POST', 'http.route': '/api/orders', 'http.status_code': 201 } }),
      span({ traceId, spanId: ids.db, parentSpanId: ids.gw, service: 'api-gateway', env, kind: 'client', startUs: at + 3000, durationUs: 5000, attributes: { 'db.system': 'postgresql', 'db.name': 'shop', 'db.statement': 'INSERT INTO orders (id) VALUES (1)' } }),
      span({ traceId, spanId: ids.produce, parentSpanId: ids.gw, service: 'api-gateway', env, kind: 'producer', startUs: at + 9000, durationUs: 2000, attributes: { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders' } }),
    ]);
    // The consumer arrives in a later batch: its link to the producer is resolved in the background.
    await writeSpans(ctx(), [
      span({ traceId, spanId: ids.consume, parentSpanId: ids.produce, service: 'order-worker', env, kind: 'consumer', startUs: at + 50_000, durationUs: 30_000, attributes: { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders', 'messaging.operation': 'process' } }),
      span({ traceId, parentSpanId: ids.consume, service: 'order-worker', env, kind: 'client', startUs: at + 51_000, durationUs: 1000, attributes: { 'db.system': 'redis', 'db.statement': 'GET order:123' } }),
    ]);
    const deps = async () =>
      (await q<{ caller: string; callee: string; kind: string; peer: string; type: string; calls: number }>(sql`
        select caller, callee, kind, peer, callee_type as type, calls from apm_deps where env = ${env} and res = 60 order by caller, callee, kind`)).map((d) => ({ ...d, calls: Number(d.calls) }));
    const before = await deps();
    expect(before).toEqual([
      { caller: 'api-gateway', callee: 'kafka:orders', kind: 'peer', peer: '', type: 'queue', calls: 1 },
      { caller: 'api-gateway', callee: 'postgresql:shop', kind: 'peer', peer: '', type: 'db', calls: 1 },
      { caller: 'order-worker', callee: 'redis', kind: 'peer', peer: '', type: 'cache', calls: 1 },
      { caller: 'web-frontend', callee: 'api-gateway', kind: 'call', peer: 'api-gateway:8080', type: 'service', calls: 1 },
      { caller: 'web-frontend', callee: 'api-gateway:8080', kind: 'peer', peer: '', type: 'http', calls: 1 },
    ]);
    const pending = async () => Number((await q<{ n: number }>(sql`select count(*)::int as n from apm_pending_links where trace_id = ${traceId}`))[0]!.n);
    expect(await pending()).toBe(1);

    expect((await resolvePendingLinks(ctx())).resolved).toBeGreaterThanOrEqual(1);
    expect(await pending()).toBe(0);
    expect((await resolvePendingLinks(ctx())).resolved).toBe(0);
    const after = await deps();
    expect(after).toContainEqual({ caller: 'api-gateway', callee: 'order-worker', kind: 'async', peer: 'kafka:orders', type: 'service', calls: 1 });
    expect(after).toHaveLength(6);
    const [hourly] = await q<{ n: number }>(sql`select sum(calls)::int as n from apm_deps where env = ${env} and res = 3600 and kind = 'async'`);
    expect(Number(hourly!.n)).toBe(1);

    const map = await serviceMap(ctx(), { from: base, to: base + HOUR, env });
    expect(map.nodes.map((n) => [n.id, n.type, n.inferred])).toEqual([
      ['api-gateway', 'web', false],
      ['kafka:orders', 'queue', true],
      ['order-worker', 'queue', false],
      ['postgresql:shop', 'db', true],
      ['redis', 'cache', true],
      ['web-frontend', 'web', false],
    ]);
    expect(map.edges.map((e) => `${e.source}->${e.target}:${e.mode}:${e.calls}`)).toEqual([
      'api-gateway->kafka:orders:async:1',
      'api-gateway->postgresql:shop:sync:1',
      'kafka:orders->order-worker:async:1',
      'order-worker->redis:sync:1',
      'web-frontend->api-gateway:sync:1',
    ]);
    const gateway = map.nodes.find((n) => n.id === 'api-gateway')!;
    expect(gateway.requests).toBe(1);
    expect(map.nodes.find((n) => n.id === 'postgresql:shop')).toMatchObject({ requests: 1, avgMs: 5 });
  });

  it('gives up links whose parent never arrives', async () => {
    const traceId = newTraceId();
    await writeSpans(ctx(), [span({ traceId, parentSpanId: newSpanId(), service: 'orphan-svc', env: 'deps-orphan', kind: 'server', startUs: us(base + 11 * MINUTE) })]);
    expect((await resolvePendingLinks(ctx())).resolved).toBe(0);
    expect((await resolvePendingLinks(ctx(), Date.now() + 11 * MINUTE)).expired).toBeGreaterThanOrEqual(1);
    const [row] = await q<{ n: number }>(sql`select count(*)::int as n from apm_pending_links where trace_id = ${traceId}`);
    expect(Number(row!.n)).toBe(0);
  });

  it('works off a backlog of pending links larger than one batch', async () => {
    const env = 'deps-backlog';
    const at = us(base + 12 * MINUTE);
    const parents: SpanInput[] = [];
    const children: SpanInput[] = [];
    for (let i = 0; i < 2500; i++) {
      const traceId = newTraceId();
      const client = newSpanId();
      parents.push(span({ traceId, spanId: client, service: 'backlog-caller', env, kind: 'client', startUs: at + i, durationUs: 2000, attributes: { 'http.method': 'GET', 'http.url': 'http://backlog-callee/x' } }));
      children.push(span({ traceId, parentSpanId: client, service: 'backlog-callee', env, kind: 'server', startUs: at + i + 10, durationUs: 1000, attributes: { 'http.method': 'GET', 'http.route': '/x' } }));
    }
    // Children first (they end first), then their parents in a later batch.
    await writeSpans(ctx(), children);
    await writeSpans(ctx(), parents);
    expect((await resolvePendingLinks(ctx())).resolved).toBe(2500);
    const [row] = await q<{ n: number }>(sql`select sum(calls)::int as n from apm_deps where env = ${env} and res = 60 and kind = 'call'`);
    expect(Number(row!.n)).toBe(2500);
  });
});

describe('error tracking', () => {
  const stack = (line: number, fn = 'chargeCard') =>
    [
      `TypeError: Cannot read properties of undefined (reading 'id')`,
      `    at ${fn} (/app/src/payments/charge.ts:${line}:13)`,
      '    at processPayment (/app/src/payments/index.ts:88:5)',
      '    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)',
    ].join('\n');
  const failing = (startMs: number, opts: { type?: string; message?: string; line?: number; service?: string } = {}) =>
    span({
      service: opts.service ?? 'pay-svc',
      kind: 'server',
      startUs: us(startMs),
      attributes: { 'http.method': 'POST', 'http.route': '/pay', 'http.status_code': 500 },
      events: [
        {
          timeUs: us(startMs) + 500,
          name: 'exception',
          attributes: {
            'exception.type': opts.type ?? 'TypeError',
            'exception.message': opts.message ?? `Cannot read properties of undefined (reading 'id') for order 81723`,
            'exception.stacktrace': stack(opts.line ?? 42),
          },
        },
      ],
    });
  const issueOf = async (fingerprint: string) => (await ctx().db.select().from(errorIssues).where(eq(errorIssues.fingerprint, fingerprint)))[0]!;

  it('groups occurrences, reopens resolved issues as regressions and keeps ignored ones quiet', async () => {
    const t0 = base + 20 * MINUTE;
    const parent = newSpanId();
    const traceId = newTraceId();
    await writeSpans(ctx(), [
      failing(t0, { line: 42 }),
      failing(t0 + 1000, { line: 47, message: `Cannot read properties of undefined (reading 'id') for order 99` }),
      failing(t0 + 2000, { type: 'RangeError', message: 'Invalid array length' }),
      // A failing client call without an exception is reported by its caller's entry span.
      span({ traceId, spanId: parent, service: 'pay-svc', kind: 'server', startUs: us(t0 + 3000), status: 'error', statusMessage: 'upstream failed', attributes: { 'http.method': 'GET', 'http.route': '/refund' } }),
      span({ traceId, parentSpanId: parent, service: 'pay-svc', kind: 'client', startUs: us(t0 + 3001), status: 'error', attributes: { 'http.method': 'GET', 'http.url': 'https://api.stripe.com/v1/refunds' } }),
      // Failing synthetic checks are not error-tracking issues.
      failing(t0 + 4000, { service: 'opsvorn-synthetics' }),
    ]);
    const issues = await q<{ fingerprint: string; error_type: string; count: number; resource: string }>(sql`
      select fingerprint, error_type, count, resource from error_issues where service = 'pay-svc' order by error_type`);
    expect(issues.map((i) => [i.error_type, Number(i.count), i.resource])).toEqual([
      ['Error', 1, 'GET /refund'],
      ['RangeError', 1, 'POST /pay'],
      ['TypeError', 2, 'POST /pay'],
    ]);
    expect(await q(sql`select 1 from error_issues where service = 'opsvorn-synthetics'`)).toHaveLength(0);

    const typeError = issues.find((i) => i.error_type === 'TypeError')!;
    const fp = typeError.fingerprint;
    const tagged = await q<{ n: number }>(sql`select count(*)::int as n from spans where error_fingerprint = ${fp}`);
    expect(Number(tagged[0]!.n)).toBe(2);
    const found = await searchSpans(ctx(), { query: `error_fingerprint:${fp}`, from: base, to: base + HOUR });
    expect(found.spans).toHaveLength(2);

    // Resolve; an occurrence from before the resolution arrives late and does not reopen the issue.
    const issue = await issueOf(fp);
    await updateIssue(ctx(), issue.id, { status: 'resolved' });
    await writeSpans(ctx(), [failing(t0 + 5000)]);
    expect(await issueOf(fp)).toMatchObject({ status: 'resolved', count: 3, regressedAt: null });

    // A new occurrence after the resolution reopens it as a regression.
    await writeSpans(ctx(), [failing(Date.now() + 2000, { line: 51 })]);
    const reopened = await issueOf(fp);
    expect(reopened).toMatchObject({ status: 'open', count: 4, resolvedAt: null });
    expect(reopened.regressedAt).toBeInstanceOf(Date);

    // Ignored issues keep counting but stay ignored.
    const rangeError = await issueOf(issues.find((i) => i.error_type === 'RangeError')!.fingerprint);
    await updateIssue(ctx(), rangeError.id, { status: 'ignored' });
    await writeSpans(ctx(), [failing(Date.now() + 3000, { type: 'RangeError', message: 'Invalid array length' })]);
    expect(await issueOf(rangeError.fingerprint)).toMatchObject({ status: 'ignored', count: 2, regressedAt: null });

    const [occurrences] = await q<{ n: number }>(sql`select sum(count)::int as n from error_stats where fingerprint = ${fp}`);
    expect(Number(occurrences!.n)).toBe(4);
  });

  it('feeds error tracking monitors: search filters, in-window counts and the default provider', async () => {
    const now = Date.now();
    const boom = (ms: number, type: string, opts: { service?: string; env?: string } = {}) =>
      span({
        service: opts.service ?? 'mon-svc',
        env: opts.env ?? 'prod',
        kind: 'server',
        startUs: us(ms),
        status: 'error',
        attributes: { 'http.method': 'POST', 'http.route': '/orders' },
        events: [{ timeUs: us(ms) + 100, name: 'exception', attributes: { 'exception.type': type, 'exception.message': `${type} in handler`, 'exception.stacktrace': `${type}: x\n    at handle (/app/src/orders.ts:10:3)` } }],
      });
    await writeSpans(ctx(), [
      boom(now - 5 * MINUTE, 'TimeoutError'),
      boom(now - 4 * MINUTE, 'TimeoutError'),
      boom(now - 3 * MINUTE, 'KeyError'),
      boom(now - 3 * MINUTE, 'KeyError', { service: 'other-svc' }),
      boom(now - 3 * HOUR, 'OldError'),
    ]);
    // The newest occurrence is in staging, so the issue's env is "staging"; it must still match env:prod.
    await writeSpans(ctx(), [boom(now - MINUTE, 'TimeoutError', { env: 'staging' })]);
    const range = { from: now - HOUR, to: now + MINUTE };
    const titles = (r: Awaited<ReturnType<typeof apmErrorIssues>>) => r.issues.map((i) => `${i.title} x${i.count} ${i.env}`).sort();

    const prod = await apmErrorIssues(ctx(), { query: 'service:mon-svc env:prod', ...range });
    expect(prod.warnings).toEqual([]);
    expect(titles(prod)).toEqual(['KeyError: KeyError in handler x1 prod', 'TimeoutError: TimeoutError in handler x2 prod']);
    expect(titles(await apmErrorIssues(ctx(), { query: 'service:mon-svc @error.type:Timeout*', ...range }))).toEqual(['TimeoutError: TimeoutError in handler x3 staging']);
    expect(titles(await apmErrorIssues(ctx(), { query: 'KeyError -service:mon-svc status:error', ...range }))).toEqual(['KeyError: KeyError in handler x1 prod']);
    const unknownField = await apmErrorIssues(ctx(), { query: 'service:mon-svc host:web-1', ...range });
    expect(unknownField.issues).toEqual([]);
    expect(unknownField.warnings[0]).toMatch(/can't be filtered by host/);
    expect((await apmErrorIssues(ctx(), { query: 'service:(', ...range })).warnings[0]).toMatch(/Invalid search/);

    // Error tracking monitors use APM issues without any wiring.
    const preview = await s.ok('POST', '/monitors/preview', {
      body: { type: 'error_tracking', config: { query: 'service:mon-svc env:prod', trigger: 'high_impact', threshold: 2, window: 3600, message: '' } },
    });
    expect(preview.warnings).toEqual([]);
    expect(preview.evaluation.status).toBe('down');
    const alerting = preview.evaluation.groups.filter((g: { status: string }) => g.status === 'alert');
    expect(alerting.map((g: { label: string; value: number }) => [g.label, g.value])).toEqual([['TimeoutError: TimeoutError in handler', 2]]);
  });
});

describe('retention', () => {
  it('deletes old spans and stats in batches but keeps error issues', async () => {
    const saved = await getTelemetryRetention(ctx());
    try {
      const r = await setTelemetryRetention(ctx(), { spansDays: 1 });
      const now = Date.now();
      const svc = 'retention-svc';
      const at = (ms: number, error = false) =>
        span({
          service: svc,
          kind: 'server',
          startUs: us(ms),
          attributes: { 'http.method': 'GET', 'http.route': '/old' },
          ...(error ? { events: [{ timeUs: us(ms), name: 'exception', attributes: { 'exception.type': 'OldError', 'exception.message': 'ancient' } }] } : {}),
        });
      const veryOld = now - (hourRetentionDays(r.metricsRollupDays) + 2) * DAY;
      await writeSpans(ctx(), [at(now - 3 * DAY, true), at(now - 10 * DAY), at(veryOld), at(now - HOUR)]);
      const count = async (table: 'spans' | 'apm_stats', res?: number) =>
        Number(
          (
            await q<{ n: number }>(
              table === 'spans'
                ? sql`select count(*)::int as n from spans where service = ${svc}`
                : sql`select count(*)::int as n from apm_stats where service = ${svc} and res = ${res!} and resource = ''`,
            )
          )[0]!.n,
        );
      expect(await count('spans')).toBe(4);
      expect(await count('apm_stats', 60)).toBe(4);
      expect(await count('apm_stats', 3600)).toBe(4);

      const result = await applyTraceRetention(ctx());
      expect(result.spans).toBeGreaterThanOrEqual(3);
      expect(await count('spans')).toBe(1);
      // Minute stats keep a week, hourly stats keep max(rollup retention, 30 days).
      expect(await count('apm_stats', 60)).toBe(2);
      expect(await count('apm_stats', 3600)).toBe(3);
      expect(await q(sql`select 1 from error_issues where service = ${svc}`)).toHaveLength(1);
      expect((await applyTraceRetention(ctx())).spans).toBe(0);
    } finally {
      await setTelemetryRetention(ctx(), { spansDays: saved.spansDays });
    }
  });
});

describe('query exports', () => {
  const env = 'agg-env';
  const durations = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
  beforeAll(async () => {
    await writeSpans(
      ctx(),
      durations.map((d, i) =>
        span({
          service: 'agg-svc',
          env,
          kind: 'server',
          startUs: us(base + (i < 8 ? 30 : 31) * MINUTE + i * 1000),
          durationUs: d * 1000,
          status: i % 4 === 3 ? 'error' : 'ok',
          attributes: { 'http.method': i < 8 ? 'GET' : 'POST', 'http.route': i < 8 ? '/a' : '/b', 'http.status_code': i % 4 === 3 ? 502 : 200 },
        }),
      ),
    );
  });
  const range = { from: base, to: base + HOUR };
  const query = `service:agg-svc env:${env}`;
  const cont = (values: number[], p: number) => {
    const v = [...values].sort((a, b) => a - b);
    const pos = p * (v.length - 1);
    const lo = Math.floor(pos);
    return v[lo]! + (v[Math.min(lo + 1, v.length - 1)]! - v[lo]!) * (pos - lo);
  };

  it('aggregateSpans returns top lists and timeseries', async () => {
    expect((await aggregateSpans(ctx(), { query, ...range })).series).toEqual([{ group: {}, points: [[base, 12]], value: 12 }]);
    const byResource = await aggregateSpans(ctx(), { query, ...range, groupBy: ['resource'] });
    expect(byResource.series).toEqual([
      { group: { resource: 'GET /a' }, points: [[base, 8]], value: 8 },
      { group: { resource: 'POST /b' }, points: [[base, 4]], value: 4 },
    ]);
    const errorRate = await aggregateSpans(ctx(), { query, ...range, measure: { agg: 'error_rate' } });
    expect(errorRate.series[0]!.points[0]![1]).toBeCloseTo(25, 9);
    const p95 = await aggregateSpans(ctx(), { query, ...range, measure: { agg: 'p95' } });
    expect(p95.series[0]!.points[0]![1]).toBeCloseTo(cont(durations, 0.95), 9);
    const avgByMethod = await aggregateSpans(ctx(), { query, ...range, groupBy: ['@http.method'], measure: { agg: 'avg', field: '@duration' } });
    expect(avgByMethod.series.map((x) => [x.group['@http.method'], x.points[0]![1]])).toEqual([
      ['POST', 105],
      ['GET', 45],
    ]);
    const slow = await aggregateSpans(ctx(), { query: `${query} @duration:>50ms`, ...range });
    expect(slow.series[0]!.points[0]![1]).toBe(7);

    const series = await aggregateSpans(ctx(), { query, ...range, step: MINUTE, groupBy: ['resource'] });
    const a = series.series.find((x) => x.group.resource === 'GET /a')!;
    expect(a.points).toHaveLength(60);
    expect(a.points.find(([t]) => t === base + 30 * MINUTE)?.[1]).toBe(8);
    expect(a.points.find(([t]) => t === base + 31 * MINUTE)?.[1]).toBe(0);
    const maxSeries = await aggregateSpans(ctx(), { query, ...range, step: MINUTE, measure: { agg: 'max' } });
    expect(maxSeries.series[0]!.points.find(([t]) => t === base + 31 * MINUTE)?.[1]).toBe(120);
    expect(maxSeries.series[0]!.points.find(([t]) => t === base + 32 * MINUTE)?.[1]).toBeNull();
    expect((await aggregateSpans(ctx(), { query: 'service:nobody', ...range, groupBy: ['resource'] })).series).toEqual([]);
  });

  it('answers entry-span aggregates from the trace metrics like the span rows', async () => {
    const entry = { query, ...range, entryOnly: true };
    const sorted = (series: AggregateSeries[]) => [...series].sort((a, b) => JSON.stringify(a.group).localeCompare(JSON.stringify(b.group)));
    for (const agg of ['count', 'error_rate', 'avg', 'min', 'max'] as const) {
      for (const groupBy of [[], ['resource'], ['service', 'version'], ['env']]) {
        for (const step of [undefined, MINUTE, 10 * MINUTE]) {
          const exact = await aggregateSpans(ctx(), { ...entry, measure: { agg }, groupBy, step, source: 'spans' });
          const fast = await aggregateSpans(ctx(), { ...entry, measure: { agg }, groupBy, step, source: 'metrics' });
          expect([exact.source, fast.source]).toEqual(['spans', 'metrics']);
          expect(sorted(fast.series)).toEqual(sorted(exact.series));
        }
      }
    }
    const byResource = await aggregateSpans(ctx(), { ...entry, groupBy: ['resource'], source: 'metrics' });
    expect(byResource.series.map((x) => x.group.resource)).toEqual(['GET /a', 'POST /b']);
    for (const [agg, p] of [['p50', 0.5], ['p95', 0.95], ['p99', 0.99]] as const) {
      const rank = [...durations].sort((a, b) => a - b)[Math.ceil(p * durations.length) - 1]!;
      const v = (await aggregateSpans(ctx(), { ...entry, measure: { agg }, source: 'metrics' })).series[0]!.points[0]![1]!;
      expect(Math.abs(v - rank) / rank).toBeLessThanOrEqual(SKETCH_RELATIVE_ERROR + 1e-9);
    }

    // Long ranges use the trace metrics by default; steps of an hour or more become whole hours.
    const long = { ...entry, from: base - 4 * HOUR };
    expect(await aggregateSpans(ctx(), long)).toEqual({ source: 'metrics', series: [{ group: {}, points: [[base - 4 * HOUR, 12]], value: 12 }] });
    const coarse = await aggregateSpans(ctx(), { ...long, step: 90 * MINUTE });
    expect(coarse.series[0]!.points.every(([t]) => t % (2 * HOUR) === 0)).toBe(true);
    expect(coarse.series[0]!.points.reduce((n, [, v]) => n + (v ?? 0), 0)).toBe(12);
    // Span-level requests keep reading spans.
    expect((await aggregateSpans(ctx(), { ...long, entryOnly: false })).source).toBe('spans');
    const slow = await aggregateSpans(ctx(), { ...long, query: `${query} @duration:>50ms` });
    expect(slow).toMatchObject({ source: 'spans', series: [{ points: [[base - 4 * HOUR, 7]] }] });
    expect((await aggregateSpans(ctx(), { ...long, groupBy: ['@http.method'], source: 'metrics' })).source).toBe('spans');
    expect((await aggregateSpans(ctx(), { ...long, query: 'agg-svc', source: 'metrics' })).source).toBe('spans');
  });

  it('merges latency sketches loaded in time slices like in one query', async () => {
    const win = await statWindow(ctx(), base - HOUR, base + 2 * HOUR, { step: 10 * MINUTE });
    for (const hist of ['bucket', 'total'] as const) {
      const opts = { group: sql`service`, hist };
      const whole = await loadStats(ctx(), win, sql`true`, opts);
      expect(whole.hists.size).toBeGreaterThan(2);
      expect(await loadStats(ctx(), win, sql`true`, { ...opts, chunkRows: 1 })).toEqual(whole);
    }
    const totals = await loadStats(ctx(), await statWindow(ctx(), base, base + HOUR, { step: null }), sql`service = 'agg-svc' and resource = ''`, { hist: 'total', chunkRows: 1 });
    expect([...totals.hists.get('')!.get(0)!.values()].reduce((a, b) => a + b, 0)).toBe(12);
  });

  it('apmStats and listServices read the trace metrics', async () => {
    const stats = await apmStats(ctx(), { service: 'agg-svc', env, ...range });
    expect(stats.totals).toMatchObject({ requests: 12, errors: 3, errorRate: 25, minMs: 10, maxMs: 120 });
    expect(stats.totals.avgMs).toBeCloseTo(65, 9);
    expect(stats.requests.reduce((n, [, v]) => n + (v ?? 0), 0)).toBe(12);
    expect(stats.errorRate.filter(([, v]) => v !== null).length).toBeGreaterThan(0);
    expect((await apmStats(ctx(), { service: 'agg-svc', env, resource: 'POST /b', ...range })).totals.requests).toBe(4);
    expect((await apmStats(ctx(), { service: 'agg-svc', env: 'other', ...range })).totals.requests).toBe(0);

    const services = await listServices(ctx(), { ...range, env });
    expect(services.map((x) => x.service)).toEqual(['agg-svc']);
    expect(services[0]).toMatchObject({ type: 'web', requests: 12, errors: 3, inferred: false });
    expect(services[0]!.rps).toBeCloseTo(12 / 3600, 9);
  });
});
