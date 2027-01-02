// The /api/v1/apm endpoints: auth, validation and the shape of every response.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/api/helpers';
import { writeSpans } from '../src/telemetry/traces/store';
import type { SpanInput } from '../src/telemetry/types';
import { bootApm, hexId, newSpanId, newTraceId, span, type Session } from './apm-fixtures';

let s: Session;
const MIN = 60_000;
const now = Date.now();
const base = Math.floor((now - 40 * MIN) / MIN) * MIN;
const from = base - 5 * MIN;
const to = now;
const range = `from=${from}&to=${to}`;
const traceIds: string[] = [];

const STACK = `TypeError: Cannot read properties of undefined (reading 'card')
    at chargeCard (/srv/checkout/src/pay.ts:42:17)
    at handlePay (/srv/checkout/src/routes.ts:88:5)
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)`;

/** 20 requests: web-frontend → checkout → postgres; every 5th fails in checkout with a TypeError. */
function shopTrace(i: number): SpanInput[] {
  const traceId = newTraceId();
  traceIds.push(traceId);
  const failed = i % 5 === 0;
  const t0 = (base + i * MIN) * 1000;
  const ids = [newSpanId(), newSpanId(), newSpanId(), newSpanId()];
  const dur = 20 + i * 10;
  return [
    span({
      traceId,
      spanId: ids[0],
      service: 'web-frontend',
      name: 'GET /checkout',
      kind: 'server',
      startUs: t0,
      durationUs: (dur + 10) * 1000,
      version: i < 10 ? '1.0.0' : '1.1.0',
      attributes: { 'http.method': 'GET', 'http.route': '/checkout', 'http.status_code': failed ? 500 : 200 },
    }),
    span({
      traceId,
      spanId: ids[1],
      parentSpanId: ids[0],
      service: 'web-frontend',
      name: 'POST',
      kind: 'client',
      startUs: t0 + 2000,
      durationUs: (dur + 5) * 1000,
      attributes: { 'http.method': 'POST', 'http.url': 'http://checkout:8080/api/pay', 'http.status_code': failed ? 500 : 200 },
    }),
    span({
      traceId,
      spanId: ids[2],
      parentSpanId: ids[1],
      service: 'checkout',
      name: 'POST /api/pay',
      kind: 'server',
      host: i % 2 ? 'checkout-a' : 'checkout-b',
      startUs: t0 + 3000,
      durationUs: dur * 1000,
      version: '2.0.0',
      attributes: { 'http.method': 'POST', 'http.route': '/api/pay', 'http.status_code': failed ? 500 : 200 },
      events: failed
        ? [{ timeUs: t0 + 3000 + dur * 900, name: 'exception', attributes: { 'exception.type': 'TypeError', 'exception.message': `Cannot read properties of undefined (reading 'card') #${i}`, 'exception.stacktrace': STACK } }]
        : [],
    }),
    span({
      traceId,
      spanId: ids[3],
      parentSpanId: ids[2],
      service: 'checkout',
      name: 'postgres.query',
      kind: 'client',
      host: i % 2 ? 'checkout-a' : 'checkout-b',
      startUs: t0 + 4000,
      durationUs: 5000,
      attributes: { 'db.system': 'postgresql', 'db.name': 'shop', 'db.statement': `SELECT * FROM orders WHERE id = ${i}` },
    }),
  ];
}

beforeAll(async () => {
  s = await bootApm();
  const all = Array.from({ length: 20 }, (_, i) => shopTrace(i)).flat();
  const res = await writeSpans(s.opsvorn.ctx, all);
  expect(res).toMatchObject({ accepted: 80, rejected: 0 });
});
afterAll(async () => {
  await s?.opsvorn.close();
});

describe('auth and validation', () => {
  it('requires a session', async () => {
    for (const [method, url] of [
      ['GET', '/apm/services'],
      ['GET', '/apm/envs'],
      ['POST', '/apm/spans/search'],
      ['GET', `/apm/traces/${traceIds[0]}`],
      ['PATCH', '/apm/errors/00000000-0000-0000-0000-000000000000'],
    ] as const) {
      expect((await s.call(method, url, { cookie: null, body: {} })).statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('rejects bad ranges, queries and limits', async () => {
    expect((await s.call('GET', `/apm/services?from=${to}&to=${from}`)).statusCode).toBe(400);
    expect((await s.call('POST', '/apm/spans/search', { body: { query: 'service:(checkout', from, to } })).json().error).toMatch(/Invalid query/);
    expect((await s.call('POST', '/apm/spans/search', { body: { from, to, limit: 5000 } })).statusCode).toBe(400);
    expect((await s.call('POST', '/apm/spans/aggregate', { body: { from, to, measure: { agg: 'median' } } })).statusCode).toBe(400);
    expect((await s.call('POST', '/apm/spans/aggregate', { body: { from, to, groupBy: ['a', 'b', 'c', 'd', 'e'] } })).statusCode).toBe(400);
    expect((await s.call('GET', `/apm/services/checkout/resources?${range}`)).statusCode).toBe(400);
    expect((await s.call('GET', `/apm/stats?${range}`)).statusCode).toBe(400);
  });
});

describe('services', () => {
  it('lists environments', async () => {
    expect(await s.ok('GET', '/apm/envs')).toEqual({ envs: [{ env: 'prod', services: 2, lastSeen: expect.any(Number) }] });
  });

  it('lists instrumented and inferred services with RED', async () => {
    const res = await s.ok('GET', `/apm/services?${range}&env=prod&apdexT=100`);
    expect(res).toMatchObject({ from, apdexT: 100 });
    const byName = Object.fromEntries(res.services.map((x: { service: string }) => [x.service, x]));
    expect(Object.keys(byName).sort()).toEqual(['checkout', 'postgresql:shop', 'web-frontend']);
    expect(byName.checkout).toMatchObject({ type: 'web', inferred: false, requests: 20, errors: 4, errorRate: 20, envs: ['prod'], minMs: 20, maxMs: 210 });
    expect(byName.checkout.sparkline.reduce((a: number, p: [number, number]) => a + (p[1] ?? 0), 0)).toBe(20);
    // apdex with T = 100 ms: durations 20..210 → 9 satisfied (≤100) of which 2 failed... errors count as frustrated.
    expect(byName.checkout.apdex).toBeGreaterThan(0);
    expect(byName.checkout.apdex).toBeLessThan(1);
    expect(byName['postgresql:shop']).toMatchObject({ type: 'db', inferred: true, requests: 20, avgMs: 5 });
    expect(byName['postgresql:shop'].lastSeen).toBeGreaterThanOrEqual(from);
    const plain = await s.ok('GET', `/apm/services?${range}&inferred=false`);
    expect(plain.services.map((x: { service: string }) => x.service).sort()).toEqual(['checkout', 'web-frontend']);
    expect((await s.ok('GET', `/apm/services?${range}&env=staging`)).services).toEqual([]);
  });

  it('describes a service', async () => {
    const d = await s.ok('GET', `/apm/services/checkout?${range}&env=prod&step=60000`);
    expect(d).toMatchObject({ service: 'checkout', type: 'web', inferred: false, env: 'prod', envs: ['prod'], totals: { requests: 20, errors: 4 } });
    expect(d.series.step).toBe(60_000);
    const sum = (pts: Array<[number, number | null]>) => pts.reduce((a, p) => a + (p[1] ?? 0), 0);
    expect(sum(d.series.requests)).toBe(20);
    expect(sum(d.series.status['5xx'])).toBe(4);
    expect(sum(d.series.status['2xx'])).toBe(16);
    expect(d.versions).toEqual([expect.objectContaining({ version: '2.0.0', requests: 20 })]);
    expect(d.resources).toEqual([expect.objectContaining({ resource: 'POST /api/pay', requests: 20, errors: 4, timeShare: 100 })]);
    expect(d.upstream).toEqual([expect.objectContaining({ name: 'web-frontend', calls: 20, mode: 'sync' })]);
    expect(d.downstream).toEqual([expect.objectContaining({ name: 'postgresql:shop', type: 'db', inferred: true, calls: 20, avgMs: 5 })]);
    expect(d.errors).toEqual([expect.objectContaining({ service: 'checkout', errorType: 'TypeError', count: 4, status: 'open' })]);

    const web = await s.ok('GET', `/apm/services/web-frontend?${range}&version=1.1.0`);
    expect(web.totals.requests).toBe(10);
    expect(web.versions.map((v: { version: string; requests: number }) => [v.version, v.requests])).toEqual([
      ['1.0.0', 10],
      ['1.1.0', 10],
    ]);

    const db = await s.ok('GET', `/apm/services/${encodeURIComponent('postgresql:shop')}?${range}`);
    expect(db).toMatchObject({ inferred: true, type: 'db', totals: { requests: 20 }, upstream: [expect.objectContaining({ name: 'checkout', calls: 20 })], resources: [] });

    expect((await s.call('GET', `/apm/services/nope?${range}`)).statusCode).toBe(404);
  });

  it('lists hosts', async () => {
    const { hosts } = await s.ok('GET', `/apm/services/checkout/hosts?${range}`);
    expect(hosts.map((h: { host: string; requests: number; errors: number }) => [h.host, h.requests, h.errors])).toEqual([
      ['checkout-a', 10, 2],
      ['checkout-b', 10, 2],
    ]);
  });

  it('describes a resource', async () => {
    const r = await s.ok('GET', `/apm/services/checkout/resources?${range}&resource=${encodeURIComponent('POST /api/pay')}`);
    expect(r).toMatchObject({ service: 'checkout', resource: 'POST /api/pay', totals: { requests: 20, errors: 4 }, sampledRequests: 20 });
    expect(r.latency.reduce((a: number, b: { count: number }) => a + b.count, 0)).toBe(20);
    expect(r.spanSummary.map((x: { service: string; name: string; avgSpans: number; presence: number }) => [x.service, x.name, x.avgSpans, x.presence])).toEqual([
      ['checkout', 'POST /api/pay', 1, 100],
      ['checkout', 'SELECT orders', 1, 100],
    ]);
    expect(r.spanSummary[0].execShare + r.spanSummary[1].execShare).toBeCloseTo(100);
    expect(r.slowest).toHaveLength(10);
    expect(r.slowest[0]).toMatchObject({ durationMs: 210, service: 'checkout' });
    expect(r.errors).toHaveLength(4);
    expect(r.errors.every((x: { status: string }) => x.status === 'error')).toBe(true);
  });

  it('serves service-level stats for monitors', async () => {
    const st = await s.ok('GET', `/apm/stats?${range}&service=checkout&step=60000`);
    expect(st.totals).toMatchObject({ requests: 20, errors: 4, errorRate: 20 });
    expect(st.requests.reduce((a: number, p: [number, number]) => a + (p[1] ?? 0), 0)).toBe(20);
    const one = await s.ok('GET', `/apm/stats?${range}&service=checkout&resource=${encodeURIComponent('POST /api/pay')}`);
    expect(one.totals.requests).toBe(20);
  });
});

describe('spans', () => {
  it('pages through search results with a cursor', async () => {
    const body = { query: 'service:checkout', from, to, entryOnly: true, limit: 15 };
    const first = await s.ok('POST', '/apm/spans/search', { body });
    expect(first.spans).toHaveLength(15);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await s.ok('POST', '/apm/spans/search', { body: { ...body, cursor: first.nextCursor } });
    expect(second.spans).toHaveLength(5);
    expect(second.nextCursor).toBeNull();
    const all = [...first.spans, ...second.spans];
    expect(new Set(all.map((x: { spanId: string }) => x.spanId)).size).toBe(20);
    const starts = all.map((x: { start: number }) => x.start);
    expect(starts).toEqual([...starts].sort((a, b) => b - a));

    const slow = await s.ok('POST', '/apm/spans/search', { body: { ...body, sort: 'duration', limit: 3 } });
    expect(slow.spans.map((x: { durationMs: number }) => x.durationMs)).toEqual([210, 200, 190]);
    const next = await s.ok('POST', '/apm/spans/search', { body: { ...body, sort: 'duration', limit: 3, cursor: slow.nextCursor } });
    expect(next.spans.map((x: { durationMs: number }) => x.durationMs)).toEqual([180, 170, 160]);

    const errs = await s.ok('POST', '/apm/spans/search', { body: { query: 'service:checkout status:error @duration:>100ms', from, to } });
    expect(errs.spans.map((x: { durationMs: number }) => x.durationMs).sort((a: number, b: number) => a - b)).toEqual([120, 170]);
    const db = await s.ok('POST', '/apm/spans/search', { body: { query: 'peer.service:"postgresql:shop"', from, to, limit: 1 } });
    expect(db.spans[0]).toMatchObject({ kind: 'client', resource: 'SELECT orders', peerService: 'postgresql:shop', isEntry: false });
  });

  it('computes facets', async () => {
    const f = await s.ok('POST', '/apm/spans/facets', { body: { query: 'service:checkout', from, to } });
    expect(f.total).toBe(40);
    expect(f.sampled).toBe(false);
    expect(f.facets.service).toEqual([{ value: 'checkout', count: 40 }]);
    expect(f.facets.resource).toEqual([
      { value: 'POST /api/pay', count: 20 },
      { value: 'SELECT orders', count: 20 },
    ]);
    expect(f.facets['http.status_code']).toEqual([
      { value: '200', count: 16 },
      { value: '500', count: 4 },
    ]);
    expect(f.facets.status).toEqual([
      { value: 'unset', count: 36 },
      { value: 'error', count: 4 },
    ]);
    expect(f.facets.host.map((x: { value: string }) => x.value).sort()).toEqual(['checkout-a', 'checkout-b']);
    expect(f.duration).toMatchObject({ min: 5, max: 210 });
  });

  it('aggregates spans', async () => {
    const top = await s.ok('POST', '/apm/spans/aggregate', { body: { query: 'env:prod', from, to, entryOnly: true, groupBy: ['service'], measure: { agg: 'error_rate' } } });
    expect(top.series).toEqual([
      { group: { service: 'checkout' }, points: [[from, 20]], value: 20 },
      { group: { service: 'web-frontend' }, points: [[from, 20]], value: 20 },
    ]);
    const ts = await s.ok('POST', '/apm/spans/aggregate', { body: { query: 'service:checkout', from, to, step: 600_000, entryOnly: true } });
    expect(ts.series).toHaveLength(1);
    expect(ts.series[0].points.reduce((a: number, p: [number, number]) => a + p[1], 0)).toBe(20);
    const p = await s.ok('POST', '/apm/spans/aggregate', { body: { query: 'service:checkout', from, to, entryOnly: true, measure: { agg: 'max', field: '@duration' } } });
    expect(p.series[0].points[0][1]).toBe(210);
    // Long ranges are answered from the trace metrics and are not cut to the span-scan limit.
    const longFrom = Math.floor((to - 60 * 24 * 60 * MIN) / 10_000) * 10_000 + 1234;
    const long = await s.ok('POST', '/apm/spans/aggregate', { body: { query: 'service:checkout', from: longFrom, to, entryOnly: true } });
    expect(long).toEqual({ series: [{ group: {}, points: [[longFrom, 20]], value: 20 }], source: 'metrics' });
  });
});

describe('traces', () => {
  it('returns a trace tree', async () => {
    const t = await s.ok('GET', `/apm/traces/${traceIds[5]}`);
    expect(t).toMatchObject({ traceId: traceIds[5], totalSpans: 4, truncated: false, errorCount: 2, orphanCount: 0, synthetic: null, durationMs: 80 });
    expect(t.spans.map((x: { service: string; depth: number; critical: boolean }) => [x.service, x.depth])).toEqual([
      ['web-frontend', 0],
      ['web-frontend', 1],
      ['checkout', 2],
      ['checkout', 3],
    ]);
    expect(t.rootSpanId).toBe(t.spans[0].spanId);
    expect(t.services.map((x: { service: string }) => x.service).sort()).toEqual(['checkout', 'web-frontend']);
    expect(t.spans[2].events[0]).toMatchObject({ name: 'exception' });
    expect(t.spans[3].attributes['db.statement']).toBe('SELECT * FROM orders WHERE id = ?');
    // Error spans resolve to their error-tracking issues.
    const fp = t.spans[2].errorFingerprint;
    expect(fp).toBeTruthy();
    expect(t.issues[fp]).toMatchObject({ status: 'open', errorType: 'TypeError' });
    expect(Object.keys(t.issues)).toHaveLength(2);
  });

  it('validates and pads trace ids', async () => {
    expect((await s.call('GET', '/apm/traces/not-a-trace')).statusCode).toBe(400);
    expect((await s.call('GET', `/apm/traces/${hexId(32)}`)).statusCode).toBe(404);
    const short = hexId(16);
    await writeSpans(s.opsvorn.ctx, [span({ traceId: short.padStart(32, '0'), service: 'legacy', kind: 'server' })]);
    const t = await s.ok('GET', `/apm/traces/${short.toUpperCase()}`);
    expect(t.traceId).toBe(short.padStart(32, '0'));
  });
});

describe('service map', () => {
  it('connects services and inferred dependencies', async () => {
    const m = await s.ok('GET', `/apm/service-map?${range}&env=prod`);
    const nodes = Object.fromEntries(m.nodes.map((n: { id: string }) => [n.id, n]));
    expect(nodes.checkout).toMatchObject({ type: 'web', inferred: false, requests: 20, errors: 4 });
    expect(nodes['postgresql:shop']).toMatchObject({ type: 'db', inferred: true, requests: 20 });
    expect(m.edges.map((e: { source: string; target: string; calls: number; mode: string }) => [e.source, e.target, e.calls, e.mode]).sort()).toEqual([
      ['checkout', 'postgresql:shop', 20, 'sync'],
      ['web-frontend', 'checkout', 20, 'sync'],
    ]);
  });
});

describe('error tracking', () => {
  let issueId = '';

  it('lists issues with counts per status', async () => {
    const res = await s.ok('GET', `/apm/errors?${range}&service=checkout`);
    expect(res.counts).toEqual({ open: 1, resolved: 0, ignored: 0 });
    expect(res.issues).toHaveLength(1);
    const [issue] = res.issues;
    expect(issue).toMatchObject({ service: 'checkout', env: 'prod', errorType: 'TypeError', status: 'open', count: 4, countInRange: 4, resource: 'POST /api/pay' });
    expect(issue.sparkline.reduce((a: number, p: [number, number]) => a + (p[1] ?? 0), 0)).toBe(4);
    issueId = issue.id;
    // The web-frontend 500s are tracked too (bare errors on entry spans).
    const all = await s.ok('GET', `/apm/errors?${range}&status=all`);
    expect(all.issues.map((x: { service: string }) => x.service).sort()).toEqual(['checkout', 'web-frontend']);
    expect((await s.ok('GET', `/apm/errors?${range}&q=card`)).issues).toHaveLength(1);
    expect((await s.ok('GET', `/apm/errors?${range}&status=resolved`)).issues).toHaveLength(0);
  });

  it('describes an issue', async () => {
    const d = await s.ok('GET', `/apm/errors/${issueId}?${range}`);
    expect(d.sample).toMatchObject({ type: 'TypeError', stack: STACK });
    expect(d.frames.filter((f: { inApp: boolean }) => f.inApp).map((f: { fn: string }) => f.fn)).toEqual(['chargeCard', 'handlePay']);
    expect(d.occurrences.reduce((a: number, p: [number, number]) => a + (p[1] ?? 0), 0)).toBe(4);
    expect(d.tags.host).toEqual([
      { value: 'checkout-a', count: 2 },
      { value: 'checkout-b', count: 2 },
    ]);
    expect(d.tags.resource).toEqual([{ value: 'POST /api/pay', count: 4 }]);
    expect(d.traces).toHaveLength(4);
    expect((await s.call('GET', `/apm/errors/00000000-0000-0000-0000-000000000000?${range}`)).statusCode).toBe(404);
  });

  it('triages issues', async () => {
    const viewer = await s.addUser('Vera', 'viewer');
    const responder = await s.addUser('Rex', 'responder');
    const url = `/apm/errors/${issueId}`;
    expect((await s.call('PATCH', url, { cookie: viewer.cookie, body: { status: 'resolved' } })).statusCode).toBe(403);
    expect((await s.call('PATCH', url, { cookie: responder.cookie, body: {} })).json().error).toMatch(/Nothing to update/);
    expect((await s.call('PATCH', url, { cookie: responder.cookie, body: { status: 'fixed' } })).statusCode).toBe(400);
    expect((await s.call('PATCH', url, { body: { assigneeId: '00000000-0000-0000-0000-000000000000' } })).json().error).toMatch(/Assignee not found/);
    expect((await s.call('PATCH', '/apm/errors/00000000-0000-0000-0000-000000000000', { body: { status: 'resolved' } })).statusCode).toBe(404);

    const resolved = await s.ok('PATCH', url, { cookie: responder.cookie, body: { status: 'resolved', assigneeId: responder.id } });
    expect(resolved).toMatchObject({ status: 'resolved', resolvedAt: expect.any(Number), assignee: { id: responder.id, name: 'Rex' } });
    expect((await s.ok('GET', `/apm/errors?${range}&status=resolved`)).issues.map((x: { id: string }) => x.id)).toEqual([issueId]);
    const audit = rows<{ action: string; meta: Record<string, unknown> }>(
      await s.opsvorn.ctx.db.execute(sql`select action, meta from audit_log where entity_type = 'error_issue' and entity_id = ${issueId}`),
    );
    expect(audit).toEqual([{ action: 'error_issue.update', meta: expect.objectContaining({ status: { from: 'open', to: 'resolved' }, assigneeId: { from: null, to: responder.id } }) }]);

    const reopened = await s.ok('PATCH', url, { body: { status: 'open', assigneeId: null } });
    expect(reopened).toMatchObject({ status: 'open', resolvedAt: null, assignee: null });
    // A no-op update is not audited.
    await s.ok('PATCH', url, { body: { status: 'open' } });
    expect(rows(await s.opsvorn.ctx.db.execute(sql`select 1 from audit_log where entity_type = 'error_issue'`))).toHaveLength(2);
  });
});
