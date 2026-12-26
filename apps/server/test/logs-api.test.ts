import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, like } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { auditLog, logs } from '../src/db/schema';
import type { LogEntry } from '../src/shared/logs';
import { aggregateLogs, aggregateLogsTotal } from '../src/telemetry/logs/aggregate';
import { logFacets, logPatterns } from '../src/telemetry/logs/query';
import { writeLogs } from '../src/telemetry/logs/store';
import { hasTailSubscribers } from '../src/telemetry/logs/tail';
import type { LogInput } from '../src/telemetry/types';

type Json = Record<string, any>;
interface Account {
  email: string;
  cookie: string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let responder: Account;
let viewer: Account;
/** Start of the seeded data; every seeded log is within the next hour. */
let base: number;
let from: number;
let to: number;

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: { body?: unknown; as?: Account } = {}) {
  return opsvorn.app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: opts.as ? { cookie: opts.as.cookie } : {},
  });
}

async function ok<T = Json>(method: string, url: string, opts: { body?: unknown; as?: Account } = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : null) as T;
}

async function status(method: string, url: string, opts: { body?: unknown; as?: Account } = {}) {
  return (await call(method, url, opts)).statusCode;
}

async function addUser(role: string): Promise<Account> {
  const email = `${role}@example.com`;
  await ok('POST', '/users', { as: owner, body: { name: `The ${role}`, email, role, password: 'correct-horse-battery' } });
  const res = await call('POST', '/auth/login', { body: { email, password: 'correct-horse-battery' } });
  expect(res.statusCode).toBe(200);
  return { email, cookie: cookieOf(res) };
}

const search = (body: Json, as: Account = viewer) => ok<{ logs: LogEntry[]; nextCursor: string | null }>('POST', '/logs/search', { as, body: { from, to, ...body } });

function rec(at: number, over: Partial<LogInput>): LogInput {
  return { timestamp: at, status: 'info', message: '', service: null, host: null, source: null, env: 'prod', attributes: {}, tags: {}, traceId: null, spanId: null, ...over };
}

/** 51 logs: web-1 (20 info), web-2 (10 errors), payments (10 warn), worker (10 debug sharing one timestamp), one traced log. */
async function seed() {
  const list: LogInput[] = [];
  for (let i = 0; i < 20; i++) {
    list.push(
      rec(base + i * MINUTE, {
        service: 'web',
        host: 'web-1',
        source: 'nginx',
        message: `GET /api/orders/${100 + i} 200 in ${i * 10}ms`,
        attributes: { http: { method: 'GET', status_code: 200 }, duration: i * 10 },
        tags: { team: 'storefront', region: 'eu' },
      }),
    );
  }
  for (let i = 0; i < 10; i++) {
    list.push(
      rec(base + 20 * MINUTE + i * MINUTE, {
        service: 'web',
        host: 'web-2',
        source: 'nginx',
        status: 'error',
        message: `GET /api/orders/${500 + i} 503 in ${1000 + i}ms`,
        attributes: { http: { method: 'GET', status_code: 503 }, duration: 1000 + i },
        tags: { team: 'storefront', region: 'us' },
      }),
    );
  }
  for (let i = 0; i < 10; i++) {
    list.push(
      rec(base + 30 * MINUTE + i * MINUTE, {
        service: 'payments',
        host: 'pay-1',
        status: 'warn',
        message: `payment ${4000 + i} declined for customer${i}@example.com`,
        attributes: { amount: (i + 1) * 10, user: { id: `u${i % 3}` } },
        tags: { team: 'payments' },
      }),
    );
  }
  for (let i = 0; i < 10; i++) {
    list.push(rec(base + 45 * MINUTE, { service: 'worker', host: 'wk-1', status: 'debug', message: `job ${i} finished`, attributes: { job: { queue: 'emails', n: i } } }));
  }
  list.push(rec(base + 50 * MINUTE, { service: 'checkout', host: 'web-1', message: 'checkout completed', traceId: TRACE, spanId: '00f067aa0ba902b7', tags: { service: 'checkout' } }));
  const res = await writeLogs(opsvorn.ctx, list);
  expect(res).toEqual({ accepted: 51, rejected: 0 });
}

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', { body: { name: 'Olive Owner', email: 'owner@example.com', password: 'correct-horse-battery', orgName: 'Acme' } });
  expect(setup.statusCode).toBeLessThan(300);
  owner = { email: 'owner@example.com', cookie: cookieOf(setup) };
  admin = await addUser('admin');
  responder = await addUser('responder');
  viewer = await addUser('viewer');
  // Aligned to the hour so that 10 and 30 minute buckets start at `base`.
  base = Math.floor((Date.now() - 3 * HOUR) / HOUR) * HOUR;
  from = base;
  to = base + HOUR;
  await seed();
});

afterAll(async () => {
  await opsvorn?.close();
});

describe('search', () => {
  it('requires a session and a valid request', async () => {
    expect(await status('POST', '/logs/search', { body: { from, to } })).toBe(401);
    expect(await status('POST', '/logs/search', { as: viewer, body: { from: 'yesterday', to } })).toBe(400);
    expect(await status('POST', '/logs/search', { as: viewer, body: { from, to, query: 'service:' } })).toBe(400);
    expect(await status('POST', '/logs/search', { as: viewer, body: { from, to, cursor: 'garbage' } })).toBe(400);
  });

  it('filters by reserved fields, attributes, tags and free text', async () => {
    const errors = await search({ query: 'service:web status:error' });
    expect(errors.logs).toHaveLength(10);
    expect(new Set(errors.logs.map((l) => l.host))).toEqual(new Set(['web-2']));
    expect(errors.nextCursor).toBeNull();

    expect((await search({ query: '@http.status_code:>=500' })).logs).toHaveLength(10);
    expect((await search({ query: '@duration:[100 TO 150]' })).logs.map((l) => Number(l.attributes.duration)).sort((a, b) => a - b)).toEqual([100, 110, 120, 130, 140, 150]);
    expect((await search({ query: 'team:payments' })).logs).toHaveLength(10);
    expect((await search({ query: 'region:eu -@duration:>50' })).logs).toHaveLength(6);
    expect((await search({ query: 'declined' })).logs).toHaveLength(10);
    // Words inside paths and URLs are searchable on their own.
    expect((await search({ query: '105' })).logs.map((l) => l.message)).toEqual(['GET /api/orders/105 200 in 50ms']);
    expect((await search({ query: 'orders' })).logs).toHaveLength(30);
    expect((await search({ query: '"declined for"' })).logs).toHaveLength(10);
    // So are the paths themselves, whole or in part.
    expect((await search({ query: '"/api/orders/105"' })).logs).toHaveLength(1);
    expect((await search({ query: '"/api/orders/"' })).logs).toHaveLength(30);
    expect((await search({ query: '"GET /api/orders"' })).logs).toHaveLength(30);
    expect((await search({ query: '"/orders/api"' })).logs).toHaveLength(0);
    expect((await search({ query: 'service:(payments OR worker) -status:debug' })).logs).toHaveLength(10);
    expect((await search({ query: 'host:web-*' })).logs).toHaveLength(31);
    expect((await search({ query: '-service:web' })).logs).toHaveLength(21);
    expect((await search({ query: 'NOT env:prod' })).logs).toHaveLength(0);

    const traced = await search({ query: `trace_id:${TRACE}` });
    expect(traced.logs).toHaveLength(1);
    expect(traced.logs[0]).toMatchObject({ service: 'checkout', message: 'checkout completed', traceId: TRACE, spanId: '00f067aa0ba902b7', status: 'info', env: 'prod' });
    expect(traced.logs[0]!.timestamp).toBe(new Date(base + 50 * MINUTE).toISOString());
    expect(traced.logs[0]!.id).toMatch(/^\d+$/);
  });

  it('honors the half-open time range', async () => {
    const res = await search({ from: base + 20 * MINUTE, to: base + 30 * MINUTE });
    expect(res.logs).toHaveLength(10);
    expect(res.logs.every((l) => l.status === 'error')).toBe(true);
  });

  it('pages with cursors in both directions without gaps or duplicates', async () => {
    for (const sort of ['desc', 'asc'] as const) {
      const seen: LogEntry[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: { logs: LogEntry[]; nextCursor: string | null } = await search({ limit: 7, sort, ...(cursor ? { cursor } : {}) });
        expect(page.logs.length).toBeLessThanOrEqual(7);
        seen.push(...page.logs);
        cursor = page.nextCursor;
        pages++;
      } while (cursor && pages < 20);
      expect(seen).toHaveLength(51);
      expect(new Set(seen.map((l) => l.id)).size).toBe(51);
      const keys = seen.map((l) => [Date.parse(l.timestamp), BigInt(l.id)] as const);
      for (let i = 1; i < keys.length; i++) {
        const [t0, id0] = keys[i - 1]!;
        const [t1, id1] = keys[i]!;
        const ordered = sort === 'desc' ? t0 > t1 || (t0 === t1 && id0 > id1) : t0 < t1 || (t0 === t1 && id0 < id1);
        expect(ordered).toBe(true);
      }
    }
    const first = await search({ limit: 3, sort: 'asc' });
    expect(first.logs[0]!.message).toBe('GET /api/orders/100 200 in 0ms');
    // A cursor only continues the search it came from.
    expect(await status('POST', '/logs/search', { as: viewer, body: { from, to, sort: 'desc', cursor: first.nextCursor } })).toBe(400);
  });

  it('clamps the page size', async () => {
    expect((await search({ limit: 0 })).logs).toHaveLength(1);
    expect((await search({ limit: 5000 })).logs).toHaveLength(51);
  });
});

describe('single logs', () => {
  it('returns a log and its surrounding logs from the same host', async () => {
    const jobs = await search({ query: 'service:worker', sort: 'asc' });
    const middle = jobs.logs[5]!;
    expect(await ok('GET', `/logs/${middle.id}`, { as: viewer })).toEqual(middle);

    const ctx = await ok<{ log: LogEntry; before: LogEntry[]; after: LogEntry[]; by: string }>('GET', `/logs/${middle.id}/context?before=3&after=50`, { as: viewer });
    expect(ctx.by).toBe('host');
    expect(ctx.log.id).toBe(middle.id);
    expect(ctx.before.map((l) => l.id)).toEqual(jobs.logs.slice(2, 5).map((l) => l.id));
    expect(ctx.after.map((l) => l.id)).toEqual(jobs.logs.slice(6).map((l) => l.id));

    for (const id of ['999999999', 'abc', '99999999999999999999', '-1']) {
      expect(await status('GET', `/logs/${id}`, { as: viewer })).toBe(404);
      expect(await status('GET', `/logs/${id}/context`, { as: viewer })).toBe(404);
    }
  });
});

describe('histogram, facets, fields and patterns', () => {
  it('counts logs per bucket and status', async () => {
    const res = await ok<Json>('POST', '/logs/histogram', { as: viewer, body: { from, to, step: 10 * MINUTE } });
    expect(res).toMatchObject({ from, to, step: 10 * MINUTE, total: 51 });
    expect(res.series.map((s: Json) => s.status)).toEqual(['error', 'warn', 'info', 'debug']);
    const byStatus = Object.fromEntries(res.series.map((s: Json) => [s.status, s.points.map((p: [number, number]) => p[1])]));
    expect(byStatus.info).toEqual([10, 10, 0, 0, 0, 1]);
    expect(byStatus.error).toEqual([0, 0, 10, 0, 0, 0]);
    expect(byStatus.debug).toEqual([0, 0, 0, 0, 10, 0]);
    expect(res.series[0].points.map((p: [number, number]) => p[0])).toEqual([0, 1, 2, 3, 4, 5].map((i) => from + i * 10 * MINUTE));

    // Automatic steps keep the bucket count bounded.
    const wide = await ok<Json>('POST', '/logs/histogram', { as: viewer, body: { from: to - 30 * 24 * HOUR, to, step: 1000 } });
    expect(wide.series[0].points.length).toBeLessThanOrEqual(300);
    expect(wide.total).toBe(51);
  });

  it('lists top facet values with numeric ranges', async () => {
    const res = await ok<Json>('POST', '/logs/facets', { as: viewer, body: { from, to, query: 'service:web', facets: ['@http.status_code', 'team', '@duration', '@http.method'] } });
    expect(res).toMatchObject({ total: 30, sampled: false, sampleFrom: null });
    const facet = (f: string) => res.facets.find((x: Json) => x.field === f);
    expect(facet('status').values).toEqual([
      { value: 'info', count: 20 },
      { value: 'error', count: 10 },
    ]);
    expect(facet('host')).toMatchObject({ distinct: 2, present: 30, numeric: null });
    expect(facet('source').values).toEqual([{ value: 'nginx', count: 30 }]);
    expect(facet('@http.status_code')).toMatchObject({ numeric: { min: 200, max: 503 }, present: 30, distinct: 2 });
    expect(facet('@duration').numeric).toEqual({ min: 0, max: 1009 });
    expect(facet('@http.method').values).toEqual([{ value: 'GET', count: 30 }]);
    expect(facet('team').values).toEqual([{ value: 'storefront', count: 30 }]);

    expect(await status('POST', '/logs/facets', { as: viewer, body: { from, to, facets: ['bad field!'] } })).toBe(400);

    const sampled = await logFacets(opsvorn.ctx, { from, to, sampleSize: 5 });
    expect(sampled).toMatchObject({ total: 5, sampled: true });
    expect(sampled.sampleFrom).toBe(base + 45 * MINUTE);
  });

  it('discovers fields with types and frequencies', async () => {
    const res = await ok<Json>('GET', `/logs/fields?from=${from}&to=${to}`, { as: viewer });
    expect(res.sampleSize).toBe(51);
    const field = (f: string) => res.fields.find((x: Json) => x.field === f);
    expect(field('service')).toMatchObject({ kind: 'reserved', frequency: 1 });
    expect(field('team')).toMatchObject({ kind: 'tag', types: ['string'] });
    expect(field('@http.status_code')).toMatchObject({ kind: 'attribute', types: ['number'] });
    expect(field('@http.status_code').frequency).toBeCloseTo(30 / 51);
    expect(field('@user.id').examples.length).toBeGreaterThan(0);
    expect(field('trace_id')).toMatchObject({ kind: 'reserved', examples: [TRACE] });
  });

  it('groups logs into patterns', async () => {
    const res = await ok<Json>('POST', '/logs/patterns', { as: viewer, body: { from, to } });
    expect(res).toMatchObject({ total: 51, sampled: false });
    const [top] = res.patterns;
    expect(top).toMatchObject({ count: 30, statuses: { info: 20, error: 10 }, services: ['web'] });
    expect(top.template).toBe('GET /api/orders/<num> <num> in <num>ms');
    expect(top.sparkline.reduce((a: number, b: number) => a + b, 0)).toBe(30);
    expect(res.patterns.map((p: Json) => p.count)).toEqual([30, 10, 10, 1]);
    const payment = res.patterns.find((p: Json) => p.services[0] === 'payments');
    expect(payment.template).toBe('payment <num> declined for <email>');

    const same = await search({ query: `fingerprint:${top.fingerprint}`, limit: 100 });
    expect(same.logs).toHaveLength(30);
    expect(same.logs.every((l) => l.fingerprint === top.fingerprint)).toBe(true);

    const sampled = await logPatterns(opsvorn.ctx, { from, to, sampleSize: 20 });
    expect(sampled).toMatchObject({ total: 20, sampled: true });
  });
});

describe('aggregate', () => {
  it('counts per group over the whole range', async () => {
    const res = await ok<Json>('POST', '/logs/aggregate', { as: viewer, body: { from, to, groupBy: ['service'] } });
    expect(res.step).toBeNull();
    expect(res.total).toBe(51);
    expect(res.series.map((s: Json) => [s.group.service, s.value])).toEqual([
      ['web', 30],
      ['payments', 10],
      ['worker', 10],
      ['checkout', 1],
    ]);
    expect(res.series[0].points).toEqual([[from, 30]]);
  });

  it('computes cardinality, averages and percentiles', async () => {
    const card = await aggregateLogs(opsvorn.ctx, { query: 'service:payments', from, to, measure: { agg: 'cardinality', field: '@user.id' } });
    expect(card.total).toBe(3);
    const avg = await aggregateLogs(opsvorn.ctx, { query: 'service:web', from, to, groupBy: ['host'], measure: { agg: 'avg', field: '@duration' } });
    expect(avg.series.map((s) => [s.group.host, s.value])).toEqual([
      ['web-2', 1004.5],
      ['web-1', 95],
    ]);
    // Only logs that carry the measured field form groups.
    const valued = await aggregateLogs(opsvorn.ctx, { from, to, step: 10 * MINUTE, groupBy: ['service'], measure: { agg: 'max', field: '@duration' } });
    expect(valued.series.map((s) => [s.group.service, s.value])).toEqual([['web', 1009]]);
    const p95 = await aggregateLogs(opsvorn.ctx, { query: 'host:web-1 service:web', from, to, measure: { agg: 'p95', field: '@duration' } });
    expect(p95.total).toBeCloseTo(180.5);
    const sum = await aggregateLogsTotal(opsvorn.ctx, { query: 'service:payments', from, to, measure: { agg: 'sum', field: '@amount' } });
    expect(sum).toBe(550);
    expect(await aggregateLogsTotal(opsvorn.ctx, { query: 'status:error', from, to })).toBe(10);
    expect(await aggregateLogsTotal(opsvorn.ctx, { query: 'service:nothing', from, to, measure: { agg: 'max', field: '@duration' } })).toBeNull();
  });

  it('buckets timeseries per group, filling empty buckets', async () => {
    const res = await ok<Json>('POST', '/logs/aggregate', { as: viewer, body: { from, to, step: 10 * MINUTE, groupBy: ['service', 'status'], limit: 2 } });
    expect(res.step).toBe(10 * MINUTE);
    expect(res.series).toHaveLength(2);
    expect(res.series[0].group).toEqual({ service: 'web', status: 'info' });
    expect(res.series[0].points.map((p: [number, number]) => p[1])).toEqual([10, 10, 0, 0, 0, 0]);
    expect(res.series[1].group).toEqual({ service: 'payments', status: 'warn' });

    const missing = await aggregateLogs(opsvorn.ctx, { from, to, groupBy: ['@http.method'] });
    expect(missing.series.map((s) => [s.group['@http.method'], s.value])).toEqual([
      ['GET', 30],
      ['(none)', 21],
    ]);

    const avg = await aggregateLogs(opsvorn.ctx, { query: 'service:web', from, to, step: 30 * MINUTE, measure: { agg: 'max', field: '@duration' } });
    expect(avg.series[0]!.points).toEqual([
      [from, 1009],
      [from + 30 * MINUTE, null],
    ]);
  });

  it('rejects bad measures and groupings', async () => {
    expect(await status('POST', '/logs/aggregate', { as: viewer, body: { from, to, measure: { agg: 'avg' } } })).toBe(400);
    expect(await status('POST', '/logs/aggregate', { as: viewer, body: { from, to, measure: { agg: 'median', field: '@duration' } } })).toBe(400);
    expect(await status('POST', '/logs/aggregate', { as: viewer, body: { from, to, groupBy: ['a', 'b', 'c', 'd'] } })).toBe(400);
  });
});

describe('live tail', () => {
  it('streams matching logs as server-sent events', async () => {
    expect(await status('GET', '/logs/tail')).toBe(401);
    expect(await status('GET', `/logs/tail?query=${encodeURIComponent('service:(')}`, { as: viewer })).toBe(400);

    await opsvorn.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = opsvorn.app.server.address() as AddressInfo;
    let received = '';
    const { req, res } = await new Promise<{ req: http.ClientRequest; res: http.IncomingMessage }>((resolve, reject) => {
      const r = http.get(
        { host: '127.0.0.1', port, path: `/api/v1/logs/tail?query=${encodeURIComponent('service:tail-test status:error')}`, headers: { cookie: viewer.cookie } },
        (response) => resolve({ req: r, res: response }),
      );
      r.on('error', reject);
    });
    try {
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/event-stream/);
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        received += chunk;
      });
      const waitFor = async (pattern: RegExp) => {
        const deadline = Date.now() + 8000;
        while (!pattern.test(received)) {
          if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}; received: ${received}`);
          await new Promise((r) => setTimeout(r, 25));
        }
      };
      await waitFor(/event: ready\n/);
      expect(received).toContain('retry: 3000');
      expect(hasTailSubscribers(opsvorn.ctx)).toBe(true);

      const now = Date.now();
      await writeLogs(opsvorn.ctx, [
        rec(now - 1000, { service: 'tail-test', status: 'error', message: 'tail me' }),
        rec(now - 900, { service: 'tail-test', status: 'info', message: 'not an error' }),
        rec(now - 800, { service: 'other', status: 'error', message: 'other service' }),
      ]);
      await waitFor(/event: logs\ndata: .*\n\n/);
      const data = /event: logs\ndata: (.*)\n\n/.exec(received)![1]!;
      const event = JSON.parse(data) as { logs: LogEntry[] };
      expect(event.logs.map((l) => l.message)).toEqual(['tail me']);
      // The streamed id is the stored log's id.
      const [row] = await opsvorn.ctx.db.select({ id: logs.id }).from(logs).where(and(eq(logs.service, 'tail-test'), like(logs.message, 'tail me')));
      expect(event.logs[0]!.id).toBe(String(row!.id));
    } finally {
      req.destroy();
    }
    const deadline = Date.now() + 3000;
    while (hasTailSubscribers(opsvorn.ctx) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    expect(hasTailSubscribers(opsvorn.ctx)).toBe(false);
  });
});

describe('pipelines API', () => {
  const grok = { type: 'grok', name: 'Parse orders', rules: ['order %{INT:order.id:int} total %{NUMBER:order.total:float}'] };

  it('manages pipelines with role checks and audit entries', async () => {
    expect(await status('GET', '/logs/pipelines', { as: viewer })).toBe(200);
    expect(await status('POST', '/logs/pipelines', { as: viewer, body: { name: 'Nope' } })).toBe(403);
    expect(await status('POST', '/logs/pipelines', { as: responder, body: { name: 'Nope' } })).toBe(403);
    expect(await status('POST', '/logs/pipelines', { as: admin, body: { name: '' } })).toBe(400);
    const invalid = await call('POST', '/logs/pipelines', { as: admin, body: { name: 'Bad', processors: [{ type: 'grok', rules: ['%{NOPE:x}'] }] } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toMatch(/NOPE/);
    expect(await status('POST', '/logs/pipelines', { as: admin, body: { name: 'Bad', filter: 'service:(' } })).toBe(400);
    expect(await status('POST', '/logs/pipelines', { as: admin, body: { name: 'Bad', processors: [{ type: 'teleport' }] } })).toBe(400);

    const checkout = await ok<Json>('POST', '/logs/pipelines', { as: admin, body: { name: 'Checkout', filter: 'service:shop', processors: [grok] } });
    expect(checkout).toMatchObject({ name: 'Checkout', filter: 'service:shop', enabled: true, position: 0, processors: [grok], stats: { processed: 0 } });
    const tags = await ok<Json>('POST', '/logs/pipelines', { as: admin, body: { name: 'Tags', processors: [{ type: 'add_tag', tags: { tier: 'gold' } }] } });
    expect(tags.position).toBe(1);

    // Applied at intake right away.
    const now = Date.now();
    await writeLogs(opsvorn.ctx, [rec(now - 500, { service: 'shop', message: 'order 77 total 19.99' })]);
    const [stored] = (await search({ query: 'service:shop', from: now - MINUTE, to: now + MINUTE })).logs;
    expect(stored!.attributes).toEqual({ order: { id: 77, total: 19.99 } });
    expect(stored!.tags).toEqual({ tier: 'gold' });
    expect((await ok<Json>('GET', `/logs/pipelines/${checkout.id}`, { as: viewer })).stats).toMatchObject({ processed: 1 });

    const patched = await ok<Json>('PATCH', `/logs/pipelines/${checkout.id}`, { as: admin, body: { enabled: false, name: 'Checkout (off)' } });
    expect(patched).toMatchObject({ enabled: false, name: 'Checkout (off)', processors: [grok] });
    expect(await status('PATCH', `/logs/pipelines/${checkout.id}`, { as: viewer, body: { enabled: true } })).toBe(403);
    expect(await status('PATCH', '/logs/pipelines/00000000-0000-4000-8000-000000000000', { as: admin, body: { enabled: true } })).toBe(404);

    const reordered = await ok<Json[]>('POST', '/logs/pipelines/reorder', { as: admin, body: { ids: [tags.id] } });
    expect(reordered.map((p) => [p.name, p.position])).toEqual([
      ['Tags', 0],
      ['Checkout (off)', 1],
    ]);
    expect(await status('POST', '/logs/pipelines/reorder', { as: admin, body: { ids: [tags.id, tags.id] } })).toBe(400);
    expect(await status('POST', '/logs/pipelines/reorder', { as: admin, body: { ids: ['00000000-0000-4000-8000-000000000000'] } })).toBe(400);

    expect(await status('DELETE', `/logs/pipelines/${tags.id}`, { as: viewer })).toBe(403);
    expect(await status('DELETE', `/logs/pipelines/${tags.id}`, { as: admin })).toBe(204);
    expect(await status('GET', `/logs/pipelines/${tags.id}`, { as: viewer })).toBe(404);
    expect((await ok<Json[]>('GET', '/logs/pipelines', { as: viewer })).map((p) => p.name)).toEqual(['Checkout (off)']);
    await ok('DELETE', `/logs/pipelines/${checkout.id}`, { as: admin });

    const actions = (await opsvorn.ctx.db.select({ action: auditLog.action }).from(auditLog).where(like(auditLog.action, 'log_pipeline.%'))).map((a) => a.action);
    expect(actions.sort()).toEqual(['log_pipeline.create', 'log_pipeline.create', 'log_pipeline.delete', 'log_pipeline.delete', 'log_pipeline.reorder', 'log_pipeline.update']);
  });

  it('previews an unsaved pipeline on sample or stored logs', async () => {
    const pipeline = {
      name: 'Draft',
      filter: 'service:web',
      processors: [
        { type: 'regex', pattern: '^(?<http__verb>[A-Z]+) (?<http__path>\\S+) (?<http__code>\\d+)' },
        { type: 'exclusion', query: '@http.code:200', rate: 0 },
        { type: 'regex', name: 'Broken', pattern: '(?<oops' },
      ],
    };
    expect(await status('POST', '/logs/pipelines/preview', { as: responder, body: { pipeline } })).toBe(403);
    const samples = await ok<Json>('POST', '/logs/pipelines/preview', {
      as: admin,
      body: { pipeline, logs: [{ message: 'GET /a 503', service: 'web', attributes: { duration: 5 } }, { message: 'GET /b 200', service: 'web' }, { message: 'nope', service: 'db' }] },
    });
    const [kept, dropped, unmatched] = samples.results;
    expect(kept).toMatchObject({ matched: true, dropped: false });
    expect(kept.output.attributes.http).toEqual({ verb: 'GET', path: '/a', code: '503' });
    expect(kept.changes).toContainEqual({ field: '@http.verb', before: null, after: 'GET' });
    expect(kept.errors).toEqual([{ processor: 2, name: 'Broken', error: expect.stringContaining('invalid configuration') }]);
    expect(dropped).toMatchObject({ matched: true, dropped: true, output: null });
    expect(unmatched).toMatchObject({ matched: false, dropped: false, changes: [] });

    const stored = await ok<Json>('POST', '/logs/pipelines/preview', { as: admin, body: { pipeline, query: 'host:web-2', from, to, limit: 3 } });
    expect(stored.results).toHaveLength(3);
    expect(stored.results.every((r: Json) => r.input.id && r.input.host === 'web-2' && r.output.attributes.http.code === '503')).toBe(true);
  });
});

describe('saved views', () => {
  it('lets responders manage team views', async () => {
    expect(await status('POST', '/logs/views', { as: viewer, body: { name: 'Mine' } })).toBe(403);
    expect(await status('POST', '/logs/views', { as: responder, body: { name: 'Bad', timeRange: 'forever' } })).toBe(400);
    const view = await ok<Json>('POST', '/logs/views', { as: responder, body: { name: 'Errors', query: 'status:error', columns: ['@http.status_code'], timeRange: '1h' } });
    expect(view).toMatchObject({ name: 'Errors', query: 'status:error', columns: ['@http.status_code'], timeRange: '1h', createdBy: 'The responder' });
    const patched = await ok<Json>('PATCH', `/logs/views/${view.id}`, { as: responder, body: { name: 'Web errors', query: 'service:web status:error' } });
    expect(patched).toMatchObject({ name: 'Web errors', query: 'service:web status:error', columns: ['@http.status_code'] });
    expect((await ok<Json[]>('GET', '/logs/views', { as: viewer })).map((v) => v.name)).toEqual(['Web errors']);
    expect(await status('DELETE', `/logs/views/${view.id}`, { as: viewer })).toBe(403);
    expect(await status('DELETE', `/logs/views/${view.id}`, { as: responder })).toBe(204);
    expect(await ok<Json[]>('GET', '/logs/views', { as: viewer })).toEqual([]);
  });
});
