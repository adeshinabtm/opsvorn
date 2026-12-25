// Pure unit tests of the APM derivations: span normalization, resources, peers, errors, SQL
// obfuscation, entry detection, the latency sketch, error fingerprints, trace trees and the
// service-map layout.
import { describe, expect, it } from 'vitest';
import { layoutGraph } from '../src/shared/apm';
import type { SpanKind } from '../src/shared/telemetry';
import {
  derivePeer,
  deriveResource,
  httpStatusOf,
  normalizePath,
  normalizeSpan,
  obfuscateSql,
  SPAN_LIMITS,
  TRUNCATION_MARKER,
  type NormalizedSpan,
} from '../src/telemetry/traces/derive';
import { fingerprintError, normalizeMessage, parseStack } from '../src/telemetry/traces/errors';
import { SKETCH_RELATIVE_ERROR, sketchAdd, sketchApdex, sketchMerge, sketchQuantiles, sketchToJson, sketchTopFloor } from '../src/telemetry/traces/sketch';
import { planBatch } from '../src/telemetry/traces/store';
import { buildTrace, coveredMs, type TraceRow } from '../src/telemetry/traces/trace';
import { newSpanId, newTraceId, span } from './apm-fixtures';

const res = (kind: SpanKind, attributes: Record<string, unknown>, name = 'op') => deriveResource({ kind, name, attributes });

function norm(p: Parameters<typeof span>[0]): NormalizedSpan {
  const r = normalizeSpan(span(p));
  if (!r.ok) throw new Error(r.error);
  return r.span;
}

describe('resources', () => {
  it('names HTTP server spans by method and route, or by the normalized path', () => {
    expect(res('server', { 'http.method': 'GET', 'http.route': '/users/:id' })).toBe('GET /users/:id');
    expect(res('server', { 'http.method': 'GET', 'http.route': '/search?q=1' })).toBe('GET /search');
    expect(res('server', { 'http.method': 'GET', 'http.route': '^articles/(?P<year>[0-9]{4})/$' })).toBe('GET ^articles/(?P<year>[0-9]{4})/$');
    expect(res('server', { 'http.method': 'GET', 'http.route': '^blog/?$' })).toBe('GET ^blog/?$');
    expect(res('server', { 'http.request.method': 'post', 'url.path': '/orders/12345/items/9f8b2c1e-1234-4a5b-8c9d-0123456789ab' })).toBe('POST /orders/?/items/?');
    // Fingerprinted file names are ids too (one resource instead of one per build).
    expect(res('server', { 'http.method': 'GET', 'http.target': '/assets/app.3f9a2c1d7e.js?v=2' })).toBe('GET /assets/?');
    expect(res('server', { 'http.method': 'GET', 'http.target': '/assets/logo.svg' })).toBe('GET /assets/logo.svg');
    expect(res('server', { 'http.method': 'GET' }, 'handler')).toBe('GET');
  });

  it('names HTTP client spans by method, host and normalized path', () => {
    expect(res('client', { 'http.method': 'GET', 'http.url': 'https://api.stripe.com:443/v1/charges/ch_3NqA9xYz12345?expand=x' })).toBe('GET api.stripe.com/v1/charges/?');
    expect(res('client', { 'http.request.method': 'PUT', 'url.full': 'http://inventory:8080/stock/42' })).toBe('PUT inventory:8080/stock/?');
    expect(res('client', { 'http.method': 'GET', 'server.address': 'inventory' })).toBe('GET inventory');
  });

  it('names database spans by operation and table', () => {
    expect(res('client', { 'db.system': 'postgresql', 'db.statement': "SELECT id, name FROM public.users WHERE id = 42 AND email = 'a@b.c'" })).toBe('SELECT public.users');
    expect(res('client', { 'db.system': 'postgresql', 'db.statement': 'insert into "orders" (id) values ($1)' })).toBe('INSERT orders');
    expect(res('client', { 'db.system': 'mysql', 'db.statement': 'UPDATE accounts SET balance = balance - 10 WHERE id = 7' })).toBe('UPDATE accounts');
    expect(res('client', { 'db.system': 'postgresql', 'db.statement': 'WITH recent AS (SELECT * FROM events) DELETE FROM sessions WHERE id IN (SELECT id FROM recent)' })).toBe(
      'DELETE sessions',
    );
    expect(res('client', { 'db.system': 'mysql', 'db.operation': 'SELECT', 'db.sql.table': 'orders' })).toBe('SELECT orders');
    expect(res('client', { 'db.system': 'mongodb', 'db.operation': 'find', 'db.mongodb.collection': 'carts' })).toBe('find carts');
    expect(res('client', { 'db.system': 'redis', 'db.statement': 'GET session:42' })).toBe('GET');
    expect(res('client', { 'db.system': 'redis', 'db.operation': 'hset' })).toBe('HSET');
  });

  it('names messaging, RPC and GraphQL spans', () => {
    expect(res('producer', { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders' })).toBe('publish orders');
    expect(res('consumer', { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders' })).toBe('process orders');
    expect(res('consumer', { 'messaging.system': 'rabbitmq', 'messaging.operation': 'receive', 'messaging.destination': 'emails' })).toBe('receive emails');
    expect(res('client', { 'rpc.system': 'grpc', 'rpc.service': 'inventory.v1.Stock', 'rpc.method': 'Reserve' })).toBe('inventory.v1.Stock/Reserve');
    expect(res('server', { 'graphql.operation.type': 'query', 'graphql.operation.name': 'Cart' })).toBe('query Cart');
    expect(res('internal', {}, 'render template')).toBe('render template');
  });

  it('keeps an explicit resource and falls back to the name', () => {
    expect(norm({ service: 'a', resource: 'custom resource', kind: 'server', attributes: { 'http.method': 'GET', 'http.route': '/x' } }).resource).toBe('custom resource');
    expect(norm({ service: 'a', name: 'job.run' }).resource).toBe('job.run');
  });

  it('normalizes URL paths', () => {
    expect(normalizePath('/users/42/orders?x=1#top')).toBe('/users/?/orders');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('/a/b/')).toBe('/a/b');
    expect(normalizePath('/files/0x1f2e3d4c5b/v2')).toBe('/files/?/v2');
    expect(normalizePath('/customers/cus_N8zxyQ2Fk1/invoices')).toBe('/customers/?/invoices');
    expect(normalizePath('/api/v1/health')).toBe('/api/v1/health');
    expect(normalizePath('/orders/ord_123/items/order-42')).toBe('/orders/?/items/?');
    expect(normalizePath('/videos/h264/x86_64')).toBe('/videos/h264/x86_64');
  });
});

describe('SQL obfuscation', () => {
  it('replaces literals and collapses lists', () => {
    expect(obfuscateSql("SELECT * FROM t WHERE a IN (1, 2, 3) AND b = 'x''y' AND c = 1.5e3")).toBe('SELECT * FROM t WHERE a IN (?) AND b = ? AND c = ?');
    expect(obfuscateSql("INSERT INTO t (a, b) VALUES (1, 'x'), (2, 'y')")).toBe('INSERT INTO t (a, b) VALUES (?, ?)');
    expect(obfuscateSql('SELECT $$secret$$, $tag$also secret$tag$')).toBe('SELECT ?, ?');
    expect(obfuscateSql("SELECT * FROM blobs WHERE data = X'deadbeef' OR id = 0xff")).toBe('SELECT * FROM blobs WHERE data = ? OR id = ?');
  });

  it('keeps identifiers, keywords and bind placeholders', () => {
    expect(obfuscateSql('UPDATE t SET a = $1 WHERE id = $2')).toBe('UPDATE t SET a = $1 WHERE id = $2');
    expect(obfuscateSql('SELECT col1, t2.c3 FROM table2 t2 WHERE x = :name AND y = ?')).toBe('SELECT col1, t2.c3 FROM table2 t2 WHERE x = :name AND y = ?');
  });

  it('stores obfuscated statements on the span', () => {
    const s = norm({ service: 'a', kind: 'client', attributes: { 'db.system': 'postgresql', 'db.statement': "SELECT * FROM users WHERE email = 'ada@example.com'" } });
    expect(s.attributes['db.statement']).toBe('SELECT * FROM users WHERE email = ?');
    const r = norm({ service: 'a', kind: 'client', attributes: { 'db.system': 'redis', 'db.statement': 'SET user:42 {"token":"abc"}' } });
    expect(r.attributes['db.statement']).toBe('SET user:42 ?');
  });
});

describe('peers and HTTP status', () => {
  const peer = (kind: SpanKind, attributes: Record<string, unknown>) => derivePeer({ kind, attributes });
  it('infers the downstream peer of client and producer spans', () => {
    expect(peer('client', { 'peer.service': 'payments-api', 'http.method': 'POST', 'http.url': 'http://10.0.0.5/pay' })).toEqual({ peer: 'payments-api', type: 'http' });
    expect(peer('client', { 'db.system': 'postgresql', 'db.name': 'shop' })).toEqual({ peer: 'postgresql:shop', type: 'db' });
    expect(peer('client', { 'db.system': 'redis', 'db.name': '0' })).toEqual({ peer: 'redis', type: 'cache' });
    expect(peer('producer', { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders' })).toEqual({ peer: 'kafka:orders', type: 'queue' });
    expect(peer('client', { 'rpc.system': 'grpc', 'rpc.service': 'inventory.v1.Stock' })).toEqual({ peer: 'inventory.v1.Stock', type: 'rpc' });
    expect(peer('client', { 'http.method': 'GET', 'http.url': 'https://API.Stripe.com/v1/charges' })).toEqual({ peer: 'api.stripe.com', type: 'http' });
    expect(peer('client', { 'http.method': 'GET', 'net.peer.name': 'search', 'server.port': 9200 })).toEqual({ peer: 'search', type: 'http' });
    expect(peer('server', { 'peer.service': 'x' })).toBeNull();
    expect(peer('internal', { 'db.system': 'postgresql' })).toBeNull();
    expect(peer('client', {})).toBeNull();
  });

  it('reads the HTTP status from old and new semantic conventions', () => {
    expect(httpStatusOf({ 'http.status_code': '503' })).toBe(503);
    expect(httpStatusOf({ 'http.response.status_code': 201 })).toBe(201);
    expect(httpStatusOf({ http: { status_code: 404 } })).toBe(404);
    expect(httpStatusOf({ 'http.status_code': 42 })).toBeNull();
    expect(httpStatusOf({ 'http.status_code': 'abc' })).toBeNull();
  });
});

describe('error inference', () => {
  it('keeps explicit error statuses', () => {
    const s = norm({ service: 'a', kind: 'internal', status: 'error', statusMessage: 'boom' });
    expect(s.status).toBe('error');
    expect(s.error).toMatchObject({ type: 'Error', message: 'boom', hasException: false });
  });

  it('flags server spans with 5xx responses, not client spans', () => {
    const server = norm({ service: 'a', kind: 'server', attributes: { 'http.method': 'GET', 'http.status_code': 502 } });
    expect(server.status).toBe('error');
    expect(server.statusMessage).toBe('HTTP 502');
    expect(server.error?.type).toBe('HTTP 502');
    expect(norm({ service: 'a', kind: 'server', attributes: { 'http.method': 'GET', 'http.status_code': 404 } }).status).toBe('unset');
    expect(norm({ service: 'a', kind: 'client', attributes: { 'http.method': 'GET', 'http.status_code': 503 } }).status).toBe('unset');
  });

  it('uses exception events for the status, message and error attributes', () => {
    const s = norm({
      service: 'a',
      kind: 'server',
      events: [
        { timeUs: Date.now() * 1000, name: 'log', attributes: {} },
        { timeUs: Date.now() * 1000, name: 'exception', attributes: { 'exception.type': 'TypeError', 'exception.message': 'x is undefined', 'exception.stacktrace': 'TypeError: x\n    at f (/app/a.js:1:2)' } },
      ],
    });
    expect(s.status).toBe('error');
    expect(s.statusMessage).toBe('x is undefined');
    expect(s.error).toMatchObject({ type: 'TypeError', message: 'x is undefined', hasException: true });
    expect(s.error?.stack).toContain('/app/a.js');
    expect(s.attributes['error.type']).toBe('TypeError');
    expect(s.attributes['error.message']).toBe('x is undefined');
  });

  it('accepts Datadog-style error attributes', () => {
    const s = norm({ service: 'a', kind: 'server', attributes: { 'error.type': 'ValueError', 'error.message': 'bad', 'error.stack': 'Traceback (most recent call last):\n  File "/app/x.py", line 3, in f' } });
    expect(s.status).toBe('error');
    expect(s.error).toMatchObject({ type: 'ValueError', message: 'bad', hasException: true });
  });

  it('does not treat a plain span as an error', () => {
    const s = norm({ service: 'a', kind: 'server', status: 'ok', attributes: { 'http.method': 'GET', 'http.status_code': 200 } });
    expect(s.status).toBe('ok');
    expect(s.error).toBeNull();
  });
});

describe('validation and limits', () => {
  it('rejects malformed ids and times', () => {
    expect(normalizeSpan(span({ service: 'a', traceId: 'xyz' })).ok).toBe(false);
    expect(normalizeSpan(span({ service: 'a', traceId: '0'.repeat(32) })).ok).toBe(false);
    expect(normalizeSpan(span({ service: 'a', spanId: '123' })).ok).toBe(false);
    expect(normalizeSpan(span({ service: 'a', startUs: Math.floor(Date.now() / 1000) })).ok).toBe(false);
    expect(normalizeSpan(span({ service: 'a', startUs: (Date.now() + 2 * 86_400_000) * 1000 })).ok).toBe(false);
    expect(normalizeSpan(span({ service: 'a', durationUs: Number.NaN })).ok).toBe(false);
    expect(normalizeSpan(null as never).ok).toBe(false);
  });

  it('lowercases ids, clamps negative durations and drops invalid parents and links', () => {
    const t = newTraceId().toUpperCase();
    const s = norm({ service: 'a', traceId: t, parentSpanId: 'not-a-span', durationUs: -5, links: [{ traceId: 'bad', spanId: 'bad', attributes: {} }], kind: 'weird' as SpanKind });
    expect(s.traceId).toBe(t.toLowerCase());
    expect(s.parentSpanId).toBeNull();
    expect(s.durationUs).toBe(0);
    expect(s.links).toEqual([]);
    expect(s.kind).toBe('internal');
  });

  it('truncates long values and caps events and links', () => {
    const long = 'x'.repeat(SPAN_LIMITS.maxStringLength + 100);
    const nowUs = Date.now() * 1000;
    const s = norm({
      service: 'a',
      name: 'n'.repeat(1000),
      attributes: { long, nested: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } },
      events: Array.from({ length: 200 }, (_, i) => ({ timeUs: nowUs + i, name: `e${i}`, attributes: {} })),
      links: Array.from({ length: 150 }, () => ({ traceId: newTraceId(), spanId: newSpanId(), attributes: {} })),
    });
    expect((s.attributes.long as string).length).toBe(SPAN_LIMITS.maxStringLength);
    expect((s.attributes.long as string).endsWith(TRUNCATION_MARKER)).toBe(true);
    expect(s.attributes['_opsvorn.truncated']).toBe(true);
    expect(JSON.stringify(s.attributes.nested)).toContain('[object]');
    expect(s.name.length).toBe(SPAN_LIMITS.maxNameLength);
    expect(s.events).toHaveLength(SPAN_LIMITS.maxEvents);
    expect(s.attributes['_opsvorn.dropped_events']).toBe(72);
    expect(s.links).toHaveLength(SPAN_LIMITS.maxLinks);
    expect(s.attributes['_opsvorn.dropped_links']).toBe(22);
  });

  it('keeps the attribute payload under the size cap', () => {
    const attributes: Record<string, unknown> = {};
    for (let i = 0; i < 40; i++) attributes[`k${i}`] = 'v'.repeat(4000);
    const s = norm({ service: 'a', attributes });
    expect(JSON.stringify(s.attributes).length).toBeLessThanOrEqual(SPAN_LIMITS.maxAttributeBytes + 100);
    expect(Object.keys(s.attributes)).toContain('k39');
  });
});

describe('entry spans', () => {
  it('marks roots, server/consumer spans and service boundaries as entries', () => {
    const t = newTraceId();
    const root = norm({ service: 'web', traceId: t, kind: 'server' });
    const internal = norm({ service: 'web', traceId: t, parentSpanId: root.spanId, kind: 'internal' });
    const client = norm({ service: 'web', traceId: t, parentSpanId: root.spanId, kind: 'client', attributes: { 'http.method': 'GET', 'http.url': 'http://api/x' } });
    const apiServer = norm({ service: 'api', traceId: t, parentSpanId: client.spanId, kind: 'server' });
    const crossInternal = norm({ service: 'worker', traceId: t, parentSpanId: apiServer.spanId, kind: 'internal' });
    const lonelyServer = norm({ service: 'billing', traceId: t, parentSpanId: newSpanId(), kind: 'server' });
    const lonelyClient = norm({ service: 'billing', traceId: t, parentSpanId: newSpanId(), kind: 'client' });
    const plan = planBatch([root, internal, client, apiServer, crossInternal, lonelyServer, lonelyClient]);
    expect(plan.map((p) => p.isEntry)).toEqual([true, false, false, true, true, true, false]);
    expect(plan.map((p) => p.linkPending)).toEqual([false, false, false, false, false, true, false]);
  });

  it('fingerprints exceptions anywhere but bare error statuses only on entry spans', () => {
    const t = newTraceId();
    const root = norm({ service: 'web', traceId: t, kind: 'server', status: 'error', statusMessage: 'failed' });
    const client = norm({ service: 'web', traceId: t, parentSpanId: root.spanId, kind: 'client', status: 'error' });
    const exc = norm({
      service: 'web',
      traceId: t,
      parentSpanId: root.spanId,
      kind: 'internal',
      events: [{ timeUs: Date.now() * 1000, name: 'exception', attributes: { 'exception.type': 'Boom' } }],
    });
    const synthetic = norm({ service: 'opsvorn-synthetics', kind: 'client', status: 'error' });
    const plan = planBatch([root, client, exc, synthetic]);
    expect(plan.map((p) => Boolean(p.fingerprint))).toEqual([true, false, true, false]);
  });
});

describe('latency sketch', () => {
  function exactQuantile(sorted: number[], q: number): number {
    return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(q * sorted.length))) - 1]!;
  }

  it('reports quantiles within the documented relative error', () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const values: number[] = [];
    for (let i = 0; i < 20_000; i++) values.push(Math.exp(rand() * 9 - 2)); // 0.13 ms … 1100 ms, log-uniform
    for (let i = 0; i < 50; i++) values.push(5000 + rand() * 20_000); // slow outliers
    const sketch = new Map<number, number>();
    for (const v of values) sketchAdd(sketch, v);
    const sorted = [...values].sort((a, b) => a - b);
    const qs = [0.01, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99, 0.999];
    const got = sketchQuantiles(sketch, qs, sorted[0], sorted[sorted.length - 1]);
    qs.forEach((q, i) => {
      const exact = exactQuantile(sorted, q);
      expect(Math.abs(got[i]! - exact) / exact).toBeLessThanOrEqual(SKETCH_RELATIVE_ERROR + 1e-9);
    });
    expect(sketchQuantiles(sketch, [0, 1], sorted[0], sorted[sorted.length - 1])).toEqual([sorted[0], sorted[sorted.length - 1]]);
  });

  it('merges by adding bin counts (like the per-minute upserts) and computes apdex', () => {
    const a = new Map<number, number>();
    const b = new Map<number, number>();
    for (let i = 1; i <= 100; i++) sketchAdd(i <= 50 ? a : b, i * 10);
    const merged = sketchMerge(sketchMerge(new Map(), sketchToJson(a)), sketchToJson(b));
    const whole = new Map<number, number>();
    for (let i = 1; i <= 100; i++) sketchAdd(whole, i * 10);
    expect(sketchToJson(merged)).toEqual(sketchToJson(whole));
    // 50 satisfied (≤ 500 ms), 50 tolerating (≤ 2 s): (50 + 25) / 100.
    expect(sketchApdex(merged, 500)).toBeCloseTo(0.75, 1);
    expect(sketchQuantiles(new Map(), [0.5])).toEqual([null]);
  });

  it('finds a floor under the n largest values', () => {
    const values = Array.from({ length: 1000 }, (_, i) => 0.05 + i * 1.7);
    const sketch = new Map<number, number>();
    for (const v of values) sketchAdd(sketch, v);
    const sorted = [...values].sort((a, b) => b - a);
    for (const n of [1, 10, 30, 999, 1000]) {
      const floor = sketchTopFloor(sketch, n)!;
      expect(sorted.filter((v) => v >= floor).length).toBeGreaterThanOrEqual(n);
      // Tight: at most one bin (≤ 1/16 of its lower bound, minus the 0.1 % edge margin) below the n-th largest value.
      expect(floor).toBeGreaterThanOrEqual((0.999 * sorted[n - 1]!) / (1 + 1 / 16) - 1e-9);
    }
    expect(sketchTopFloor(sketch, 1001)).toBeNull();
  });
});

describe('error fingerprints', () => {
  const nodeStack = (line: number, addr: string) =>
    [
      'TypeError: Cannot read properties of undefined (reading "total")',
      `    at computeTotal (/srv/app/src/cart.ts:${line}:17)`,
      `    at async checkout (/srv/app/src/checkout.ts:${line + 40}:5)`,
      `    at Layer.handle (/srv/app/node_modules/express/lib/router/layer.js:95:5)`,
      `    at process.processTicksAndRejections (node:internal/process/task_queues:${addr})`,
    ].join('\n');

  it('ignores line numbers, addresses and library frames', () => {
    const base = { service: 'checkout', type: 'TypeError', message: 'Cannot read properties of undefined', resource: 'POST /checkout' };
    const a = fingerprintError({ ...base, stack: nodeStack(10, '95:5') });
    const b = fingerprintError({ ...base, stack: nodeStack(12, '96:7'), message: 'other message' });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.culprit).toBe('computeTotal in app/src/cart.ts');
    expect(a.frames.filter((f) => f.inApp).map((f) => f.fn)).toEqual(['computeTotal', 'checkout']);
    const otherService = fingerprintError({ ...base, service: 'web', stack: nodeStack(10, '95:5') });
    expect(otherService.fingerprint).not.toBe(a.fingerprint);
    const otherFrame = fingerprintError({ ...base, stack: nodeStack(10, '95:5').replace('computeTotal', 'computeTax') });
    expect(otherFrame.fingerprint).not.toBe(a.fingerprint);
  });

  it('groups stackless errors by message pattern and resource', () => {
    const base = { service: 'payments', type: 'HTTP 502', stack: null, resource: 'POST /charge' };
    const a = fingerprintError({ ...base, message: 'upstream 10.0.0.12:443 timed out after 3000ms for order 8f14e45fceea167a' });
    const b = fingerprintError({ ...base, message: 'upstream 10.0.0.99:443 timed out after 2999ms for order 45c48cce2e2d7fbd' });
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.culprit).toBe('POST /charge');
    expect(fingerprintError({ ...base, resource: 'POST /refund', message: 'upstream 10.0.0.12:443 timed out' }).fingerprint).not.toBe(a.fingerprint);
    expect(normalizeMessage('user 42 (ada@example.com) not found: 3f2b8a4e-1d2c-4b5a-9e8f-0a1b2c3d4e5f')).toBe('user <n> (<email>) not found: <uuid>');
  });

  it('parses Python, Java and Go stacks', () => {
    const py = parseStack('Traceback (most recent call last):\n  File "/app/api.py", line 10, in handler\n    pay()\n  File "/app/pay.py", line 4, in pay\n    raise ValueError()\nValueError');
    expect(py.map((f) => f.fn)).toEqual(['pay', 'handler']);
    const wrapped = parseStack('Traceback (most recent call last):\n  File "/app/.venv/bin/gunicorn", line 8, in <module>\n  File "/usr/local/bin/celery", line 8, in <module>\n  File "/app/api.py", line 10, in handler\nValueError');
    expect(wrapped.map((f) => [f.file, f.inApp])).toEqual([
      ['/app/api.py', true],
      ['/usr/local/bin/celery', false],
      ['/app/.venv/bin/gunicorn', false],
    ]);
    const java = parseStack('java.lang.IllegalStateException: x\n\tat com.acme.Cart.total(Cart.java:42)\n\tat org.springframework.web.Servlet.run(Servlet.java:1)');
    expect(java.map((f) => [f.fn, f.inApp])).toEqual([
      ['com.acme.Cart.total', true],
      ['org.springframework.web.Servlet.run', false],
    ]);
    const go = parseStack('panic: boom\n\ngoroutine 1 [running]:\nmain.charge(0x1)\n\t/app/main.go:42 +0x1d\nmain.main()\n\t/app/main.go:10 +0x25');
    expect(go.map((f) => f.fn)).toEqual(['main.charge', 'main.main']);
    const method = parseStack('goroutine 7 [running]:\ngithub.com/acme/pay/stripe.(*Client).Charge(0xc0003a2f00, {0x1a2b3c0, 0xc000512a50})\n\t/src/stripe/client.go:118 +0x3c5');
    expect(method[0]!.fn).toBe('github.com/acme/pay/stripe.(*Client).Charge');
  });
});

describe('trace trees', () => {
  const t0 = Date.UTC(2026, 0, 1);
  const traceId = 'a'.repeat(32);
  const row = (id: string, parent: string | null, service: string, start: number, end: number, extra: Partial<TraceRow> = {}): TraceRow => ({
    traceId,
    spanId: id.padStart(16, '0'),
    parentSpanId: parent ? parent.padStart(16, '0') : null,
    service,
    name: id,
    resource: id,
    kind: 'internal',
    start: t0 + start,
    durationMs: end - start,
    status: 'unset',
    statusMessage: null,
    env: 'prod',
    host: null,
    version: null,
    httpStatus: null,
    peerService: null,
    isEntry: !parent,
    errorFingerprint: null,
    attributes: {},
    resourceAttributes: {},
    events: [],
    links: [],
    ...extra,
  });

  it('measures interval unions', () => {
    expect(coveredMs([[0, 10], [5, 20], [30, 40]], 0, 100)).toBe(30);
    expect(coveredMs([[0, 10], [5, 20]], 8, 15)).toBe(7);
    expect(coveredMs([], 0, 10)).toBe(0);
  });

  it('computes depth, self time, the critical path and the service breakdown', () => {
    const rows = [
      row('c', 'r', 'cart', 60, 70),
      row('r', null, 'web', 0, 100),
      row('a', 'r', 'auth', 5, 40),
      row('a1', 'a', 'auth', 10, 30),
      row('b', 'r', 'cart', 20, 90),
      row('b1', 'b', 'db', 25, 50, { status: 'error' }),
      row('b2', 'b', 'db', 55, 85),
    ];
    const tr = buildTrace(traceId, rows);
    const by = new Map(tr.spans.map((s) => [s.name, s]));
    expect(tr.spans.map((s) => s.name)).toEqual(['r', 'a', 'a1', 'b', 'b1', 'b2', 'c']);
    expect(tr.spans.map((s) => s.depth)).toEqual([0, 1, 2, 1, 2, 2, 1]);
    expect(tr.rootSpanId).toBe('r'.padStart(16, '0'));
    expect(tr.durationMs).toBe(100);
    expect(tr.start).toBe(t0);
    expect(by.get('r')!.selfMs).toBe(15);
    expect(by.get('b')!.selfMs).toBe(15);
    expect(by.get('a')!.selfMs).toBe(15);
    expect(by.get('b2')!.offsetMs).toBe(55);
    expect(by.get('r')!.childCount).toBe(3);
    expect(tr.spans.filter((s) => s.critical).map((s) => s.name).sort()).toEqual(['a', 'a1', 'b', 'b1', 'b2', 'r']);
    expect(by.get('c')!.critical).toBe(false);
    expect(tr.errorCount).toBe(1);
    expect(tr.orphanCount).toBe(0);
    expect(tr.truncated).toBe(false);
    const services = Object.fromEntries(tr.services.map((s) => [s.service, s]));
    expect(services.db!.timeMs).toBe(55);
    expect(services.cart!.timeMs).toBe(25);
    expect(services.web!.timeMs).toBe(15);
    expect(services.auth!.timeMs).toBe(35);
    expect(tr.services.reduce((sum, s) => sum + s.share, 0)).toBeCloseTo(100, 6);
    expect(tr.services[0]!.service).toBe('db');
  });

  it('attaches orphans to the root and reports truncation', () => {
    const rows = [row('r', null, 'web', 0, 50), row('x', 'missing', 'worker', 60, 80), row('y', 'x', 'worker', 62, 70)];
    const tr = buildTrace(traceId, rows, 25);
    expect(tr.spans.map((s) => [s.name, s.depth, s.orphan])).toEqual([
      ['r', 0, false],
      ['x', 1, true],
      ['y', 2, false],
    ]);
    expect(tr.orphanCount).toBe(1);
    expect(tr.durationMs).toBe(80);
    expect(tr.truncated).toBe(true);
    expect(tr.totalSpans).toBe(25);
  });

  it('picks a root when the true root is missing and survives parent cycles', () => {
    const rows = [row('p', 'gone', 'web', 0, 10), row('q', 'p', 'web', 1, 5), row('m', 'n', 'x', 2, 3), row('n', 'm', 'x', 2, 4)];
    const tr = buildTrace(traceId, rows);
    expect(tr.rootSpanId).toBe('p'.padStart(16, '0'));
    expect(tr.spans).toHaveLength(4);
    expect(tr.spans[0]!.orphan).toBe(true);
    expect(buildTrace(traceId, []).spans).toEqual([]);
  });

  it('exposes synthetic monitor info from the root span', () => {
    const tr = buildTrace(traceId, [row('r', null, 'opsvorn-synthetics', 0, 5, { attributes: { 'opsvorn.monitor.id': 'm1', 'opsvorn.monitor.name': 'Shop', 'opsvorn.location': 'local' } })]);
    expect(tr.synthetic).toEqual({ monitorId: 'm1', monitorName: 'Shop', location: 'local' });
  });
});

describe('service map layout', () => {
  const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a) =>
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

  it('layers nodes by the longest call path', () => {
    const l = layoutGraph(['web', 'api', 'db', 'cache'], [
      { source: 'web', target: 'api' },
      { source: 'api', target: 'db' },
      { source: 'web', target: 'db' },
      { source: 'api', target: 'cache' },
    ]);
    const layer = Object.fromEntries(l.nodes.map((n) => [n.id, n.layer]));
    expect(layer).toEqual({ web: 0, api: 1, db: 2, cache: 2 });
    const long = l.edges.find((e) => e.source === 'web' && e.target === 'db')!;
    expect(long.points.length).toBe(3); // routed through a virtual node in layer 1
    for (const e of l.edges) {
      const s = l.nodes.find((n) => n.id === e.source)!;
      const t = l.nodes.find((n) => n.id === e.target)!;
      expect(e.points[0]![0]).toBe(s.x + s.width);
      expect(e.points[e.points.length - 1]![0]).toBe(t.x);
    }
  });

  it('breaks cycles and ignores self loops, duplicates and unknown nodes', () => {
    const l = layoutGraph(['a', 'b', 'c'], [
      { source: 'a', target: 'b' },
      { source: 'b', target: 'c' },
      { source: 'c', target: 'a' },
      { source: 'a', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'a', target: 'zzz' },
    ]);
    expect(l.edges).toHaveLength(3);
    expect(l.edges.filter((e) => e.reversed)).toHaveLength(1);
    expect(new Set(l.nodes.map((n) => n.layer)).size).toBe(3);
  });

  it('never overlaps nodes, even in large random graphs', () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const ids = Array.from({ length: 40 }, (_, i) => `svc-${i}`);
    const edges = Array.from({ length: 90 }, () => ({ source: ids[Math.floor(rand() * ids.length)]!, target: ids[Math.floor(rand() * ids.length)]! }));
    const l = layoutGraph(ids, edges);
    expect(l.nodes).toHaveLength(40);
    for (let i = 0; i < l.nodes.length; i++) {
      for (let j = i + 1; j < l.nodes.length; j++) expect(overlaps(l.nodes[i]!, l.nodes[j]!)).toBe(false);
    }
    for (const n of l.nodes) {
      expect(n.x).toBeGreaterThanOrEqual(0);
      expect(n.y).toBeGreaterThanOrEqual(0);
      expect(n.x + n.width).toBeLessThanOrEqual(l.width);
      expect(n.y + n.height).toBeLessThanOrEqual(l.height + 1e-6);
    }
    // Every non-reversed edge points from a lower layer to a higher one.
    const layerOf = new Map(l.nodes.map((n) => [n.id, n.layer]));
    for (const e of l.edges) if (!e.reversed) expect(layerOf.get(e.source)!).toBeLessThan(layerOf.get(e.target)!);
  });

  it('top-aligns the drawing so fitting it leaves no empty band', () => {
    const calls: Record<string, string[]> = {
      synthetics: ['gateway'],
      frontend: ['gateway'],
      gateway: ['checkout', 'catalog', 'recommendations', 'search', 'redis', 'postgres'],
      checkout: ['postgres', 'redis', 'payments', 'kafka'],
      payments: ['postgres', 'stripe'],
      kafka: ['worker'],
      worker: ['postgres', 'sendgrid'],
      catalog: ['redis', 'postgres'],
      recommendations: ['redis', 'postgres'],
      search: ['elasticsearch', 'redis'],
    };
    const ids = [...new Set([...Object.keys(calls), ...Object.values(calls).flat()])];
    const l = layoutGraph(ids, Object.entries(calls).flatMap(([source, targets]) => targets.map((target) => ({ source, target }))));
    const ys = l.edges.flatMap((e) => e.points.map((p) => p[1]));
    expect(Math.min(...l.nodes.map((n) => n.y), ...ys.map((y) => y - 4))).toBeCloseTo(0, 6);
    expect(Math.max(...l.nodes.map((n) => n.y + n.height), ...ys.map((y) => y + 4))).toBeCloseTo(l.height, 6);
  });

  it('handles empty and edgeless graphs', () => {
    expect(layoutGraph([], [])).toMatchObject({ nodes: [], edges: [], width: 0, height: 0 });
    const l = layoutGraph(['x', 'y'], []);
    expect(l.nodes.every((n) => n.layer === 0)).toBe(true);
    expect(overlaps(l.nodes[0]!, l.nodes[1]!)).toBe(false);
  });
});
