import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { alerts, apmStats, logs, sdsFindings, spans } from '../src/db/schema';
import type { Organization } from '../src/shared/hosting';
import type { LogEntry } from '../src/shared/logs';
import type {
  ArchiveFileInfo,
  DestinationInfo,
  DestinationTestResult,
  PipelineInfo,
  PipelinesOverview,
  PipelineTestResult,
  PipelineVersionInfo,
  QuotaHistoryDay,
  QuotaInfo,
  RehydrationEstimate,
  RehydrationInfo,
  SdsFindingsSummary,
  SdsRuleInfo,
  SdsScanResult,
} from '../src/shared/pipelines';
import { writeLogs } from '../src/telemetry/logs/store';
import { writeSpans } from '../src/telemetry/traces/store';
import { runRehydrations } from '../src/telemetry/pipelines/rehydrate';
import { flushPipelines } from '../src/telemetry/pipelines/runtime';
import { pipelinesState } from '../src/telemetry/pipelines/state';
import type { LogInput, SpanInput } from '../src/telemetry/types';

type Json = Record<string, any>;
interface Account {
  email: string;
  cookie: string;
}
interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MASK = '••••••••';
const NO_SUCH_ID = '00000000-0000-4000-8000-000000000000';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
let owner: Account;
let admin: Account;
let responder: Account;
let viewer: Account;
let collector: http.Server;
let collectorUrl: string;
const received: Received[] = [];

function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const found = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='));
  if (!found) throw new Error(`no session cookie (${res.statusCode} ${res.body.slice(0, 200)})`);
  return found.split(';')[0]!;
}

function call(method: string, url: string, opts: { body?: unknown; as?: Account | null } = {}) {
  const as = opts.as === undefined ? admin : opts.as;
  return opsvorn.app.inject({
    method: method as 'GET',
    url: `/api/v1${url}`,
    payload: opts.body as string | undefined,
    headers: as ? { cookie: as.cookie } : {},
  });
}

async function ok<T = Json>(method: string, url: string, opts: { body?: unknown; as?: Account | null } = {}): Promise<T> {
  const res = await call(method, url, opts);
  if (res.statusCode >= 400) throw new Error(`${method} ${url} -> ${res.statusCode} ${res.body.slice(0, 300)}`);
  return (res.body ? res.json() : null) as T;
}

/** Status code and error message of a call expected to fail. */
async function fails(method: string, url: string, opts: { body?: unknown; as?: Account | null } = {}): Promise<{ status: number; error: string }> {
  const res = await call(method, url, opts);
  return { status: res.statusCode, error: String(res.body ? (res.json().error ?? '') : '') };
}

async function addUser(role: string): Promise<Account> {
  const email = `${role}@example.com`;
  await ok('POST', '/users', { as: owner, body: { name: `The ${role}`, email, role, password: 'correct-horse-battery' } });
  const res = await call('POST', '/auth/login', { as: null, body: { email, password: 'correct-horse-battery' } });
  expect(res.statusCode).toBe(200);
  return { email, cookie: cookieOf(res) };
}

function rec(over: Partial<LogInput>): LogInput {
  return {
    timestamp: Date.now() - MINUTE,
    status: 'info',
    message: '',
    service: null,
    host: null,
    source: null,
    env: 'prod',
    attributes: {},
    tags: {},
    traceId: null,
    spanId: null,
    ...over,
  };
}

const search = (query: string, from = Date.now() - 3 * HOUR, to = Date.now() + MINUTE) =>
  ok<{ logs: LogEntry[] }>('POST', '/logs/search', { as: viewer, body: { from, to, query, limit: 100 } });

const stored = (service: string) => opsvorn.ctx.db.select().from(logs).where(eq(logs.service, service));

beforeAll(async () => {
  collector = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url?.startsWith('/forbidden')) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('nope');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
    });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  collectorUrl = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;

  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
  const setup = await call('POST', '/auth/setup', {
    as: null,
    body: { name: 'Olive Owner', email: 'owner@example.com', password: 'correct-horse-battery', orgName: 'Acme' },
  });
  expect(setup.statusCode).toBeLessThan(300);
  owner = { email: 'owner@example.com', cookie: cookieOf(setup) };
  admin = await addUser('admin');
  responder = await addUser('responder');
  viewer = await addUser('viewer');
});

afterAll(async () => {
  await opsvorn?.close();
  collector?.closeAllConnections();
  await new Promise<void>((resolve) => (collector ? collector.close(() => resolve()) : resolve()));
});

describe('roles', () => {
  it('lets viewers read and try things, and keeps writes for admins (rehydrations for responders)', async () => {
    expect((await call('GET', '/pipelines', { as: null })).statusCode).toBe(401);
    expect((await call('GET', '/pipelines', { as: viewer })).statusCode).toBe(200);
    expect((await call('GET', '/pipelines/overview', { as: viewer })).statusCode).toBe(200);
    expect((await call('GET', '/pipelines/quotas', { as: viewer })).statusCode).toBe(200);
    expect((await call('GET', '/pipelines/destinations', { as: viewer })).statusCode).toBe(200);
    expect((await call('GET', '/pipelines/rehydrations', { as: viewer })).statusCode).toBe(200);
    expect((await call('GET', '/sensitive-data/rules', { as: viewer })).statusCode).toBe(200);
    expect((await call('GET', '/sensitive-data/findings', { as: viewer })).statusCode).toBe(200);
    expect((await call('POST', '/pipelines/test', { as: viewer, body: { pipeline: {}, events: ['hello'] } })).statusCode).toBe(200);
    expect((await call('POST', '/sensitive-data/scan', { as: viewer, body: { text: 'nothing to see' } })).statusCode).toBe(200);

    const pipeline = { name: 'Nope', processors: [] };
    expect((await call('POST', '/pipelines', { as: viewer, body: pipeline })).statusCode).toBe(403);
    expect((await call('POST', '/pipelines', { as: responder, body: pipeline })).statusCode).toBe(403);
    expect((await call('POST', '/pipelines/quotas', { as: responder, body: { name: 'Nope', dailyLimit: 1 } })).statusCode).toBe(403);
    expect((await call('POST', '/pipelines/destinations', { as: viewer, body: { name: 'Nope', type: 'http' } })).statusCode).toBe(403);
    expect((await call('POST', '/pipelines/destinations/test', { as: responder, body: { type: 'http' } })).statusCode).toBe(403);
    expect((await call('POST', '/sensitive-data/rules', { as: responder, body: { name: 'Nope', libraryId: 'email' } })).statusCode).toBe(403);
    expect((await call('POST', '/sensitive-data/rules/test', { as: responder, body: { text: 'x', rule: {} } })).statusCode).toBe(403);
    expect((await call('POST', '/pipelines/rehydrations/estimate', { as: viewer, body: { destinationId: NO_SUCH_ID, from: 0, to: 1 } })).statusCode).toBe(403);
    expect((await call('POST', '/pipelines/rehydrations', { as: viewer, body: { destinationId: NO_SUCH_ID, from: 0, to: 1 } })).statusCode).toBe(403);
    // Responders may rehydrate: past the role check, the archive does not exist.
    expect((await call('POST', '/pipelines/rehydrations/estimate', { as: responder, body: { destinationId: NO_SUCH_ID, from: 0, to: 1 } })).statusCode).toBe(404);
  });
});

describe('pipelines', () => {
  it('creates pipelines with generated processor ids and defaults, and rejects invalid ones', async () => {
    const res = await call('POST', '/pipelines', {
      body: {
        name: 'Checkout noise',
        filter: 'service:checkout',
        processors: [
          { type: 'exclusion', query: 'status:debug' },
          { type: 'add_fields', tags: { team: 'payments' } },
          { type: 'throttle', id: 'my-throttle' },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    const p = res.json() as PipelineInfo;
    expect(p).toMatchObject({ name: 'Checkout noise', signal: 'logs', filter: 'service:checkout', enabled: true, version: 1 });
    expect(p.processors[0]).toMatchObject({ type: 'exclusion', name: 'Exclusion filter', query: 'status:debug', keepPercent: 0, keepErrors: false, enabled: true });
    expect(p.processors[0]!.id).toMatch(/^exclusion-[0-9a-f]{6}$/);
    expect(p.processors[1]!.id).toMatch(/^add-fields-[0-9a-f]{6}$/);
    expect(p.processors[2]).toMatchObject({ id: 'my-throttle', type: 'throttle', limit: 100, windowSeconds: 60 });

    expect((await fails('POST', '/pipelines', { body: { name: 'Bad', filter: 'service:(' } })).error).toMatch(/^Filter: /);
    expect(
      (await fails('POST', '/pipelines', { body: { name: 'Bad', processors: [{ type: 'exclusion', id: 'a' }, { type: 'dedupe', id: 'a' }] } })).error,
    ).toMatch(/Duplicate processor id/);
    expect((await fails('POST', '/pipelines', { body: { name: 'Bad', signal: 'spans', processors: [{ type: 'truncate' }] } })).error).toMatch(
      /only apply to logs/,
    );
    expect((await fails('POST', '/pipelines', { body: { name: 'Bad', processors: [{ type: 'add_fields' }] } })).error).toMatch(/add at least one tag or attribute/);
    expect((await fails('POST', '/pipelines', { body: { name: 'Bad', processors: [{ type: 'remove_fields', fields: [] }] } })).status).toBe(400);
    expect((await fails('POST', '/pipelines', { body: { name: '' } })).status).toBe(400);

    await ok('DELETE', `/pipelines/${p.id}`);
  });

  it('versions every change, restores old versions and reorders', async () => {
    const a = await ok<PipelineInfo>('POST', '/pipelines', { body: { name: 'Alpha', filter: 'service:alpha', processors: [{ type: 'exclusion', query: 'status:debug' }] } });
    const b = await ok<PipelineInfo>('POST', '/pipelines', { body: { name: 'Beta', filter: 'service:beta' } });
    expect(b.position).toBeGreaterThan(a.position);

    const v2 = await ok<PipelineInfo>('PATCH', `/pipelines/${a.id}`, { body: { filter: 'service:alpha env:prod', note: 'narrow to prod' } });
    expect(v2).toMatchObject({ version: 2, filter: 'service:alpha env:prod' });
    expect(v2.processors[0]!.id).toBe(a.processors[0]!.id);
    const v3 = await ok<PipelineInfo>('PATCH', `/pipelines/${a.id}`, { body: { enabled: false } });
    expect(v3).toMatchObject({ version: 3, enabled: false });
    // Nothing changed: no new version.
    expect(await ok<PipelineInfo>('PATCH', `/pipelines/${a.id}`, { body: { enabled: false } })).toMatchObject({ version: 3 });

    const versions = await ok<PipelineVersionInfo[]>('GET', `/pipelines/${a.id}/versions`, { as: viewer });
    expect(versions.map((v) => [v.version, v.note])).toEqual([
      [3, 'disabled'],
      [2, 'narrow to prod'],
      [1, 'created'],
    ]);
    expect(versions[0]!.actorName).toBe('The admin');
    expect(versions[2]!.snapshot.filter).toBe('service:alpha');

    // Restoring brings the settings back but keeps the pipeline switched off.
    const v4 = await ok<PipelineInfo>('POST', `/pipelines/${a.id}/versions/1/restore`);
    expect(v4).toMatchObject({ version: 4, filter: 'service:alpha', enabled: false });
    expect(v4.processors[0]!.id).toBe(a.processors[0]!.id);
    expect((await ok<PipelineVersionInfo[]>('GET', `/pipelines/${a.id}/versions`))[0]!.note).toBe('restored v1');
    expect((await fails('POST', `/pipelines/${a.id}/versions/99/restore`)).status).toBe(404);

    const order = async () => (await ok<PipelineInfo[]>('GET', '/pipelines', { as: viewer })).map((p) => p.name);
    expect(await order()).toEqual(['Alpha', 'Beta']);
    expect((await ok<PipelineInfo[]>('POST', '/pipelines/reorder', { body: { ids: [b.id] } })).map((p) => p.name)).toEqual(['Beta', 'Alpha']);
    expect(await order()).toEqual(['Beta', 'Alpha']);
    expect((await fails('POST', '/pipelines/reorder', { body: { ids: [a.id, a.id] } })).error).toMatch(/Duplicate/);
    expect((await fails('POST', '/pipelines/reorder', { body: { ids: [NO_SUCH_ID] } })).error).toMatch(/does not exist/);

    expect((await call('DELETE', `/pipelines/${a.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/pipelines/${a.id}`)).statusCode).toBe(404);
    expect((await call('DELETE', `/pipelines/${a.id}`)).statusCode).toBe(404);
    await ok('DELETE', `/pipelines/${b.id}`);
  });
});

describe('tester', () => {
  it('runs a draft on given samples and on stored logs', async () => {
    const res = await ok<PipelineTestResult>('POST', '/pipelines/test', {
      as: viewer,
      body: {
        pipeline: { name: 'Health', processors: [{ type: 'exclusion', name: 'Drop health checks', query: '@route:health' }] },
        events: [{ message: 'GET /health 200', service: 'web', attributes: { route: 'health' } }, 'GET /orders 200'],
      },
    });
    expect(res).toMatchObject({ kept: 1, dropped: 1 });
    expect(res.events[0]).toMatchObject({ matched: true, dropped: true, droppedBy: 'Drop health checks', after: null });
    expect(res.events[1]).toMatchObject({ matched: true, dropped: false });
    expect(res.events[1]!.after).toMatchObject({ message: 'GET /orders 200' });

    expect((await fails('POST', '/pipelines/test', { as: viewer, body: { pipeline: { filter: 'service:(' }, events: ['x'] } })).status).toBe(400);

    await writeLogs(opsvorn.ctx, [
      rec({ service: 'sampler', message: 'first sample', tags: { region: 'eu' } }),
      rec({ service: 'sampler', message: 'second sample', timestamp: Date.now() - 2 * MINUTE }),
    ]);
    const samples = await ok<{ events: Json[] }>('GET', '/pipelines/samples?query=service:sampler&limit=1', { as: viewer });
    expect(samples.events).toHaveLength(1);
    expect(samples.events[0]).toMatchObject({ service: 'sampler', message: 'first sample' });
    expect(samples.events[0]).not.toHaveProperty('id');

    const onStored = await ok<PipelineTestResult>('POST', '/pipelines/test', {
      as: viewer,
      body: { pipeline: { filter: 'service:sampler', processors: [{ type: 'add_fields', tags: { team: 'core' } }] } },
    });
    expect(onStored.events).toHaveLength(2);
    expect(onStored.kept).toBe(2);
    for (const e of onStored.events) expect(e.changes).toContainEqual({ field: 'tags.team', before: null, after: 'core' });
  });
});

describe('ingestion', () => {
  it('scans, applies pipelines, and reports it in the overview and the findings', async () => {
    const rule = await ok<SdsRuleInfo>('POST', '/sensitive-data/rules', { body: { name: 'Credit card number', libraryId: 'credit_card' } });
    expect(rule).toMatchObject({ action: 'mask', pattern: '', libraryId: 'credit_card', enabled: true, findings24h: 0 });
    const pl = await ok<PipelineInfo>('POST', '/pipelines', {
      body: { name: 'Ingest noise', filter: 'service:ingest', processors: [{ type: 'exclusion', query: 'status:debug' }] },
    });
    const processorId = pl.processors[0]!.id;

    const res = await writeLogs(opsvorn.ctx, [
      rec({ service: 'ingest', status: 'debug', message: 'cache warm' }),
      rec({ service: 'ingest', message: 'charged card 4111 1111 1111 1111' }),
    ]);
    expect(res).toEqual({ accepted: 2, rejected: 0 });
    const rows = await stored('ingest');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.message).toBe('charged card **** **** **** 1111');
    expect(rows[0]!.tags).toMatchObject({ sensitive_data: 'credit_card_number' });

    await flushPipelines(opsvorn.ctx);
    const overview = await ok<PipelinesOverview>('GET', '/pipelines/overview', { as: viewer });
    expect(overview.warnings.filter((w) => w.startsWith('Could not read'))).toEqual([]);
    expect(overview.pipelines[pl.id]).toEqual({ in: 2, out: 1, dropped: 1 });
    expect(overview.processors[`${pl.id}/${processorId}`]).toEqual({ matched: 1, dropped: 1 });
    expect(overview.totals.redacted).toBeGreaterThanOrEqual(1);
    expect(overview.totals.dropped).toBeGreaterThanOrEqual(1);
    expect(overview.rules[rule.id]).toBeGreaterThanOrEqual(1);

    const now = Date.now();
    expect((await fails('GET', `/pipelines/overview?from=${now}&to=${now - 1}`)).status).toBe(400);
    expect((await fails('GET', `/pipelines/overview?from=${now - 40 * DAY}&to=${now}`)).status).toBe(400);

    const findings = await ok<SdsFindingsSummary>('GET', '/sensitive-data/findings', { as: viewer });
    expect(findings.byRule.find((r) => r.ruleId === rule.id)).toMatchObject({ ruleName: 'Credit card number', action: 'mask' });
    expect(findings.byService.map((s) => s.service)).toContain('ingest');
    expect(findings.byField.map((f) => f.field)).toContain('message');
    expect((await ok<SdsRuleInfo>('GET', `/sensitive-data/rules/${rule.id}`)).findings24h).toBeGreaterThanOrEqual(1);

    // Disabled pipelines and rules no longer apply.
    await ok('PATCH', `/pipelines/${pl.id}`, { body: { enabled: false } });
    await ok('PATCH', `/sensitive-data/rules/${rule.id}`, { body: { enabled: false } });
    await writeLogs(opsvorn.ctx, [rec({ service: 'ingest', status: 'debug', message: 'card 4111 1111 1111 1111 again' })]);
    const after = await stored('ingest');
    expect(after.map((r) => r.message)).toContain('card 4111 1111 1111 1111 again');

    await ok('DELETE', `/pipelines/${pl.id}`);
    await ok('DELETE', `/sensitive-data/rules/${rule.id}`);
  });

  it('drops spans without storing them, even ones asked to be kept, and leaves counted-only spans to the store', async () => {
    const pl = await ok<PipelineInfo>('POST', '/pipelines', {
      body: { name: 'Health checks', signal: 'spans', filter: 'service:span-noise', processors: [{ type: 'exclusion', query: 'resource:"GET /health"' }] },
    });
    const at = Date.now() - MINUTE;
    const span = (n: number, resource: string, keep: boolean): SpanInput => ({
      traceId: `${n}`.padStart(32, 'a'),
      spanId: `${n}`.padStart(16, 'b'),
      service: 'span-noise',
      name: 'http.request',
      resource,
      kind: 'server',
      startUs: (at + n) * 1000,
      durationUs: 2000,
      status: 'ok',
      attributes: {},
      resourceAttributes: {},
      events: [],
      links: [],
      keep,
    });
    // A kept health check (dropped by the pipeline), a kept order and a counted-only health check (sampled out upstream).
    const res = await writeSpans(opsvorn.ctx, [span(1, 'GET /health', true), span(2, 'GET /orders', true), span(3, 'GET /health', false)]);
    expect(res).toEqual({ accepted: 3, rejected: 0 });
    const rows = await opsvorn.ctx.db.select({ resource: spans.resource }).from(spans).where(eq(spans.service, 'span-noise'));
    expect(rows.map((r) => r.resource)).toEqual(['GET /orders']);
    const stats = await opsvorn.ctx.db
      .select({ resource: apmStats.resource, hits: apmStats.hits })
      .from(apmStats)
      .where(and(eq(apmStats.service, 'span-noise'), eq(apmStats.res, 60)));
    const hits = (resource: string) => stats.filter((s) => s.resource === resource).reduce((n, s) => n + s.hits, 0);
    expect([hits('GET /health'), hits('GET /orders')]).toEqual([2, 1]);

    await flushPipelines(opsvorn.ctx);
    const overview = await ok<PipelinesOverview>('GET', '/pipelines/overview');
    expect(overview.pipelines[pl.id]).toEqual({ in: 2, out: 1, dropped: 1 });
    await ok('DELETE', `/pipelines/${pl.id}`);
  });

  it('counts findings in the hour the event happened', async () => {
    const rule = await ok<SdsRuleInfo>('POST', '/sensitive-data/rules', { body: { name: 'Late cards', libraryId: 'credit_card' } });
    const late = Date.now() - 5 * HOUR;
    await writeLogs(opsvorn.ctx, [rec({ service: 'late', timestamp: late, message: 'card 4111 1111 1111 1111' })]);
    await flushPipelines(opsvorn.ctx);
    const rows = await opsvorn.ctx.db.select().from(sdsFindings).where(eq(sdsFindings.ruleId, rule.id));
    expect(rows.map((r) => [r.hour.getTime(), r.service, r.count])).toEqual([[Math.floor(late / HOUR) * HOUR, 'late', 1]]);
    await ok('DELETE', `/sensitive-data/rules/${rule.id}`);
  });

  it('counts events when they happened, not when they arrive', async () => {
    const pl = await ok<PipelineInfo>('POST', '/pipelines', {
      body: { name: 'Backfilled', filter: 'service:backfilled', processors: [{ type: 'exclusion', query: 'status:debug' }] },
    });
    const now = Date.now();
    await writeLogs(opsvorn.ctx, [
      rec({ service: 'backfilled', timestamp: now - 3 * HOUR, message: 'caught up' }),
      rec({ service: 'backfilled', timestamp: now - 3 * HOUR + 1000, message: 'caught up again' }),
      rec({ service: 'backfilled', timestamp: now - 4 * MINUTE, message: 'a little behind' }),
      rec({ service: 'backfilled', timestamp: now - MINUTE, message: 'on time' }),
    ]);
    await flushPipelines(opsvorn.ctx);
    const overview = (from: number, to: number) => ok<PipelinesOverview>('GET', `/pipelines/overview?from=${from}&to=${to}`, { as: viewer });
    expect((await overview(now - 4 * HOUR, now - 2 * HOUR)).pipelines[pl.id]).toEqual({ in: 2, out: 2, dropped: 0 });
    expect((await overview(now - 6 * MINUTE, now - 3 * MINUTE)).pipelines[pl.id]).toEqual({ in: 1, out: 1, dropped: 0 });
    expect((await overview(now - HOUR, Date.now())).pipelines[pl.id]).toEqual({ in: 2, out: 2, dropped: 0 });
    await ok('DELETE', `/pipelines/${pl.id}`);
  });
});

describe('quotas', () => {
  it('drops over the daily limit, raises an alert and recounts when the definition changes', async () => {
    const service = await ok<{ id: string }>('POST', '/services', { body: { name: 'Chatty' } });
    const created = await call('POST', '/pipelines/quotas', { body: { name: 'Chatty cap', query: 'service:chatty', dailyLimit: 3, serviceId: service.id } });
    expect(created.statusCode).toBe(201);
    const quota = created.json() as QuotaInfo;
    expect(quota).toMatchObject({ state: 'ok', usage: [], unit: 'events', action: 'drop', groupBy: 'none', warnPercent: 80 });

    expect((await fails('POST', '/pipelines/quotas', { body: { name: 'Bad', dailyLimit: 3, channelIds: [NO_SUCH_ID] } })).error).toMatch(/does not exist/);
    expect((await fails('POST', '/pipelines/quotas', { body: { name: 'Bad', dailyLimit: 3, serviceId: NO_SUCH_ID } })).error).toMatch(/Service .* does not exist/);
    expect((await fails('POST', '/pipelines/quotas', { body: { name: 'Bad', dailyLimit: 3, query: 'service:(' } })).status).toBe(400);
    expect((await fails('POST', '/pipelines/quotas', { body: { name: 'Bad', dailyLimit: 0 } })).status).toBe(400);

    const five = Array.from({ length: 5 }, (_, i) => rec({ service: 'chatty', message: `chatter ${i}` }));
    expect(await writeLogs(opsvorn.ctx, five)).toEqual({ accepted: 5, rejected: 0 });
    expect(await stored('chatty')).toHaveLength(3);

    await flushPipelines(opsvorn.ctx);
    const exceeded = await ok<QuotaInfo>('GET', `/pipelines/quotas/${quota.id}`, { as: viewer });
    expect(exceeded.state).toBe('exceeded');
    expect(exceeded.usage).toHaveLength(1);
    expect(exceeded.usage[0]).toMatchObject({ key: '', events: 3, droppedEvents: 2, used: 3, percent: 100 });
    expect(exceeded.usage[0]!.exceededAt).not.toBeNull();

    const raised = await opsvorn.ctx.db.select().from(alerts).where(and(eq(alerts.serviceId, service.id), eq(alerts.source, 'pipelines')));
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ summary: 'Ingest quota "Chatty cap" exceeded', severity: 'high' });

    const history = await ok<QuotaHistoryDay[]>('GET', `/pipelines/quotas/${quota.id}/history?days=3`, { as: viewer });
    expect(history).toHaveLength(3);
    expect(history[2]).toMatchObject({ used: 3, dropped: 2, peak: 3 });
    expect(history[0]).toMatchObject({ used: 0, dropped: 0 });

    const raisedLimit = await ok<QuotaInfo>('PATCH', `/pipelines/quotas/${quota.id}`, { body: { dailyLimit: 10 } });
    expect(raisedLimit.state).toBe('ok');
    expect(raisedLimit.usage[0]).toMatchObject({ used: 3, exceededAt: null });
    await writeLogs(opsvorn.ctx, [rec({ service: 'chatty', message: 'more 1' }), rec({ service: 'chatty', message: 'more 2' })]);
    expect(await stored('chatty')).toHaveLength(5);
    await flushPipelines(opsvorn.ctx);
    expect((await ok<QuotaInfo>('GET', `/pipelines/quotas/${quota.id}`)).usage[0]).toMatchObject({ used: 5 });

    // A new query counts different events: today's count restarts.
    expect((await ok<QuotaInfo>('PATCH', `/pipelines/quotas/${quota.id}`, { body: { query: 'service:chatty status:error' } })).usage).toEqual([]);

    expect((await call('DELETE', `/pipelines/quotas/${quota.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/pipelines/quotas/${quota.id}`)).statusCode).toBe(404);
  });
});

describe('forwarders', () => {
  it('sends matching events to an HTTP endpoint with secret headers', async () => {
    const url = `${collectorUrl}/ingest`;
    const created = await call('POST', '/pipelines/destinations', {
      body: {
        name: 'Collector',
        type: 'http',
        query: 'service:shipped',
        config: { url, batching: { maxWaitMs: 50 } },
        secrets: { headers: { 'x-api-key': 'k-123' } },
      },
    });
    expect(created.statusCode).toBe(201);
    const dest = created.json() as DestinationInfo;
    expect(dest).toMatchObject({ kind: 'forwarder', type: 'http', signal: 'logs', status: 'active', secrets: { headers: { 'x-api-key': MASK } } });
    expect(JSON.stringify(dest)).not.toContain('k-123');

    const bad = (body: Json) => fails('POST', '/pipelines/destinations', { body: { name: 'Bad', ...body } });
    expect((await bad({ type: 'http', config: { url }, secrets: { headers: { Host: 'evil.example' } } })).error).toMatch(/Host header cannot be set/);
    expect((await bad({ type: 'http', config: { url }, secrets: { password: 'x' } })).error).toMatch(/Unknown secret setting password/);
    expect((await bad({ type: 'datadog', signal: 'spans', secrets: { apiKey: 'x' } })).error).toMatch(/accept logs, not spans/);
    expect((await bad({ type: 'http', config: { url: 'ftp://example.com' } })).status).toBe(400);
    expect((await bad({ type: 'http', config: { url }, query: 'service:(' })).error).toMatch(/^Query: /);

    const test = await ok<DestinationTestResult>('POST', `/pipelines/destinations/${dest.id}/test`);
    expect(test.ok).toBe(true);
    expect(test.message).toMatch(/^Sent a test log to 127\.0\.0\.1:\d+$/);
    expect(received.at(-1)).toMatchObject({ method: 'POST', url: '/ingest' });
    expect(received.at(-1)!.headers['x-api-key']).toBe('k-123');

    const draft = await ok<DestinationTestResult>('POST', '/pipelines/destinations/test', { body: { type: 'http', config: { url: `${collectorUrl}/forbidden` } } });
    expect(draft.ok).toBe(false);
    expect(draft.message).toMatch(/HTTP 403/);

    const before = received.length;
    await writeLogs(opsvorn.ctx, [rec({ service: 'shipped', message: 'ship me', tags: { team: 'core' } }), rec({ service: 'kept-home', message: 'stay here' })]);
    await pipelinesState(opsvorn.ctx).destinations.flush(5000);
    const batches = received.slice(before).filter((r) => r.url === '/ingest');
    expect(batches.length).toBeGreaterThanOrEqual(1);
    expect(batches[0]!.headers['content-type']).toMatch(/application\/x-ndjson/);
    expect(batches[0]!.headers['x-api-key']).toBe('k-123');
    const lines = batches.flatMap((b) => b.body.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Json));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ service: 'shipped', message: 'ship me', status: 'info', tags: { team: 'core' } });

    await flushPipelines(opsvorn.ctx);
    const after = await ok<DestinationInfo>('GET', `/pipelines/destinations/${dest.id}`, { as: viewer });
    expect(after.stats.sentEvents).toBeGreaterThanOrEqual(1);
    expect(after.stats.lastSuccessAt).not.toBeNull();

    // Sending the mask back keeps the stored header.
    const patched = await ok<DestinationInfo>('PATCH', `/pipelines/destinations/${dest.id}`, { body: { name: 'Collector (prod)', secrets: { headers: { 'x-api-key': MASK } } } });
    expect(patched).toMatchObject({ name: 'Collector (prod)', secrets: { headers: { 'x-api-key': MASK } } });
    expect((await ok<DestinationTestResult>('POST', `/pipelines/destinations/${dest.id}/test`)).ok).toBe(true);
    expect(received.at(-1)!.headers['x-api-key']).toBe('k-123');

    expect((await call('DELETE', `/pipelines/destinations/${dest.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/pipelines/destinations/${dest.id}`)).statusCode).toBe(404);
  });
});

describe('archives and rehydration', () => {
  it('archives dropped events and loads them back on demand', async () => {
    const archive = await ok<DestinationInfo>('POST', '/pipelines/destinations', {
      body: { name: 'Cold storage', type: 'local', query: 'service:vault', includeDropped: true, config: { directory: 'cold', flushIntervalSeconds: 1 } },
    });
    expect(archive).toMatchObject({ kind: 'archive', status: 'active', archive: { files: 0, events: 0 } });
    expect(archive.archive!.location).toBe('cold (in memory)');
    const forwarder = await ok<DestinationInfo>('POST', '/pipelines/destinations', {
      body: { name: 'Not an archive', type: 'http', enabled: false, config: { url: `${collectorUrl}/ingest` } },
    });
    const noise = await ok<PipelineInfo>('POST', '/pipelines', { body: { name: 'Vault noise', filter: 'service:vault', processors: [{ type: 'exclusion', query: 'status:debug' }] } });

    const at = Date.now() - HOUR;
    const events = [
      ...Array.from({ length: 3 }, (_, i) => rec({ service: 'vault', message: `secret read ${i}`, timestamp: at + i * 1000 })),
      ...Array.from({ length: 2 }, (_, i) => rec({ service: 'vault', status: 'debug', message: `lease renewed ${i}`, timestamp: at + 10_000 + i * 1000 })),
    ];
    expect(await writeLogs(opsvorn.ctx, events)).toEqual({ accepted: 5, rejected: 0 });
    expect(await stored('vault')).toHaveLength(3);
    await pipelinesState(opsvorn.ctx).destinations.flush(5000);
    await flushPipelines(opsvorn.ctx);

    const files = await ok<ArchiveFileInfo[]>('GET', `/pipelines/destinations/${archive.id}/files`, { as: viewer });
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ events: 5 });
    expect(files[0]!.path).toMatch(/\.gz$/);
    expect(Date.parse(files[0]!.minTs)).toBe(at);
    expect((await ok<DestinationInfo>('GET', `/pipelines/destinations/${archive.id}`)).archive).toMatchObject({ files: 1, events: 5 });

    const from = Date.now() - 2 * HOUR;
    const to = Date.now();
    const estimate = await ok<RehydrationEstimate>('POST', '/pipelines/rehydrations/estimate', { as: responder, body: { destinationId: archive.id, from, to } });
    expect(estimate).toMatchObject({ files: 1, events: 5, clamped: false });
    expect((await fails('POST', '/pipelines/rehydrations/estimate', { as: responder, body: { destinationId: forwarder.id, from, to } })).error).toMatch(
      /is not an archive/,
    );
    expect(
      (await fails('POST', '/pipelines/rehydrations/estimate', { as: responder, body: { destinationId: archive.id, from: Date.now() - 400 * DAY, to: Date.now() - 399 * DAY } }))
        .error,
    ).toMatch(/older than the log retention/);
    expect((await fails('POST', '/pipelines/rehydrations/estimate', { as: responder, body: { destinationId: archive.id, from: to - 40 * DAY, to } })).status).toBe(400);

    const created = await call('POST', '/pipelines/rehydrations', {
      as: responder,
      body: { name: 'Dropped vault leases', destinationId: archive.id, from, to, onlyDropped: true },
    });
    expect(created.statusCode).toBe(201);
    const job = created.json() as RehydrationInfo;
    expect(job).toMatchObject({ status: 'queued', archiveName: 'Cold storage', onlyDropped: true, createdByName: 'The responder' });
    expect(job.logsUrl).toBe(`/logs?q=${encodeURIComponent(`rehydrated:${job.id}`)}&from=${Date.parse(job.from)}&to=${Date.parse(job.to)}`);

    for (let i = 0; i < 20 && (await runRehydrations(opsvorn.ctx, 5000)); i++);
    const done = await ok<RehydrationInfo>('GET', `/pipelines/rehydrations/${job.id}`, { as: viewer });
    expect(done).toMatchObject({ status: 'done', filesTotal: 1, filesDone: 1, scanned: 5, loaded: 2 });

    const loaded = (await search(`rehydrated:${job.id}`)).logs;
    expect(loaded).toHaveLength(2);
    for (const l of loaded) {
      expect(l.status).toBe('debug');
      expect(l.tags).toMatchObject({ rehydrated: job.id, rehydrated_from: 'Cold storage', dropped_by: 'Vault noise: Exclusion filter' });
    }

    expect((await fails('POST', `/pipelines/rehydrations/${job.id}/cancel`, { as: responder })).status).toBe(409);
    expect((await call('DELETE', `/pipelines/rehydrations/${job.id}`, { as: responder })).statusCode).toBe(204);
    expect((await search(`rehydrated:${job.id}`)).logs).toEqual([]);
    expect((await call('GET', `/pipelines/rehydrations/${job.id}`)).statusCode).toBe(404);

    const second = await ok<RehydrationInfo>('POST', '/pipelines/rehydrations', { as: responder, body: { destinationId: archive.id, from, to } });
    expect(second.name).toMatch(/^Cold storage: /);
    expect(await ok<RehydrationInfo>('POST', `/pipelines/rehydrations/${second.id}/cancel`, { as: responder })).toMatchObject({ status: 'cancelled' });
    expect((await fails('POST', `/pipelines/rehydrations/${second.id}/cancel`, { as: responder })).status).toBe(409);
    expect((await ok<RehydrationInfo[]>('GET', '/pipelines/rehydrations', { as: viewer })).map((r) => r.id)).toEqual([second.id]);

    await ok('DELETE', `/pipelines/rehydrations/${second.id}`, { as: responder });
    await ok('DELETE', `/pipelines/${noise.id}`);
    await ok('DELETE', `/pipelines/destinations/${archive.id}`);
    await ok('DELETE', `/pipelines/destinations/${forwarder.id}`);
  });
});

describe('hosted organizations', () => {
  it('archives to their own bucket, never to Opsvorn\'s disk', async () => {
    const local = { type: 'local', config: { path: 'logs' } };
    opsvorn.ctx.config.organization = { slug: 'acme' } as Organization;
    try {
      const refused = await fails('POST', '/pipelines/destinations', { body: { name: 'Disk', ...local } });
      expect(refused).toMatchObject({ status: 400, error: expect.stringMatching(/Amazon S3 or a compatible bucket/) });
      expect((await fails('POST', '/pipelines/destinations/test', { body: local })).error).toMatch(/Amazon S3 or a compatible bucket/);
    } finally {
      delete opsvorn.ctx.config.organization;
    }
  });
});

describe('sensitive data scanner rules', () => {
  it('manages library and custom rules, tries drafts and scans text', async () => {
    const library = await ok<Array<{ id: string }>>('GET', '/sensitive-data/library', { as: viewer });
    expect(library.map((l) => l.id)).toEqual(expect.arrayContaining(['credit_card', 'email', 'aws_access_key', 'jwt', 'private_key']));

    const email = await ok<SdsRuleInfo>('POST', '/sensitive-data/rules', { body: { name: 'Emails', libraryId: 'email' } });
    expect(email).toMatchObject({ action: 'hash', signals: ['logs', 'spans'], targets: { message: true } });
    const orders = await ok<SdsRuleInfo>('POST', '/sensitive-data/rules', {
      body: { name: 'Order ids', pattern: 'ORD-\\d{6}', action: 'redact', replacement: '[ORDER]', signals: ['logs'] },
    });
    expect(orders.position).toBeGreaterThan(email.position);

    const bad = (body: Json) => fails('POST', '/sensitive-data/rules', { body: { name: 'Bad', ...body } });
    expect((await bad({ libraryId: 'nope' })).error).toMatch(/Unknown library pattern/);
    expect((await bad({ pattern: 'x', targets: { message: false, attributes: 'none', tags: false } })).error).toMatch(/Scan at least one/);
    expect((await bad({ pattern: 'x', targets: { attributes: 'paths', paths: [] } })).error).toMatch(/List the attribute paths/);
    expect((await bad({ pattern: '(' })).status).toBe(400);
    expect((await bad({ pattern: '' })).status).toBe(400);
    expect((await fails('POST', '/sensitive-data/rules', { body: { libraryId: 'email' } })).status).toBe(400);

    const draft = await ok<SdsScanResult>('POST', '/sensitive-data/rules/test', {
      body: { text: 'order ORD-123456 shipped', rule: { pattern: 'ORD-\\d{6}', action: 'redact', replacement: '[ORDER]' } },
    });
    expect(draft.output).toBe('order [ORDER] shipped');
    expect(draft.matches).toEqual([expect.objectContaining({ ruleId: null, start: 6, end: 16 })]);

    const scanned = await ok<SdsScanResult>('POST', '/sensitive-data/scan', { as: viewer, body: { text: 'bob@example.com paid for ORD-654321' } });
    expect(scanned.output).toMatch(/^sha256:[0-9a-f]{16} paid for \[ORDER\]$/);
    expect(scanned.matches.map((m) => m.ruleId).sort()).toEqual([email.id, orders.id].sort());
    expect((await ok<SdsScanResult>('POST', '/sensitive-data/scan', { as: viewer, body: { text: 'bob@example.com', ruleIds: [] } })).output).toBe('bob@example.com');
    expect((await ok<SdsScanResult>('POST', '/sensitive-data/scan', { as: viewer, body: { text: 'bob@example.com ORD-000001', ruleIds: [orders.id] } })).output).toBe(
      'bob@example.com [ORDER]',
    );

    // Disabled rules are skipped by default scans.
    expect(await ok<SdsRuleInfo>('PATCH', `/sensitive-data/rules/${email.id}`, { body: { enabled: false } })).toMatchObject({ enabled: false, action: 'hash' });
    expect((await ok<SdsScanResult>('POST', '/sensitive-data/scan', { as: viewer, body: { text: 'bob@example.com' } })).output).toBe('bob@example.com');

    const reordered = await ok<SdsRuleInfo[]>('POST', '/sensitive-data/rules/reorder', { body: { ids: [orders.id, email.id] } });
    expect(reordered.map((r) => r.name)).toEqual(['Order ids', 'Emails']);
    expect((await fails('POST', '/sensitive-data/rules/reorder', { body: { ids: [NO_SUCH_ID] } })).status).toBe(400);

    expect((await call('DELETE', `/sensitive-data/rules/${email.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/sensitive-data/rules/${email.id}`)).statusCode).toBe(404);
    await ok('DELETE', `/sensitive-data/rules/${orders.id}`);
    expect(await ok<SdsRuleInfo[]>('GET', '/sensitive-data/rules', { as: viewer })).toEqual([]);
  });
});
