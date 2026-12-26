import { inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { logs, spans } from '../src/db/schema';
import { compileSearchMatcher, formatSearch, parseSearch, SearchSyntaxError, type SearchNode } from '../src/shared/search';
import { LOG_SEARCH_MATCH, LOG_SEARCH_SQL } from '../src/telemetry/logs/search';
import { compileSearchSql } from '../src/telemetry/search/sql';
import { SPAN_SEARCH_SQL } from '../src/telemetry/traces/search';
import { type LogInput, normalizeLogStatus } from '../src/telemetry/types';

const term = (field: string, value: string, wildcard = false): SearchNode => ({ type: 'term', field, value, wildcard });
const text = (value: string, phrase = false, wildcard = false): SearchNode => ({ type: 'text', value, phrase, wildcard });

describe('search parser', () => {
  it.each<[string, SearchNode]>([
    ['', { type: 'all' }],
    ['  *  ', { type: 'all' }],
    ['service:web status:error', { type: 'and', children: [term('service', 'web'), term('status', 'error')] }],
    ['@http.status_code:>=500', { type: 'compare', field: '@http.status_code', op: '>=', value: '500' }],
    ['"connection reset" -env:dev', { type: 'and', children: [text('connection reset', true), { type: 'not', child: term('env', 'dev') }] }],
    [
      'service:(web OR api) AND NOT host:db-1',
      {
        type: 'and',
        children: [
          { type: 'or', children: [term('service', 'web'), term('service', 'api')] },
          { type: 'not', child: term('host', 'db-1') },
        ],
      },
    ],
    ['a OR b c', { type: 'or', children: [text('a'), { type: 'and', children: [text('b'), text('c')] }] }],
    ['host:web-*', term('host', 'web-*', true)],
    ['@duration:[100 TO 250}', { type: 'range', field: '@duration', from: '100', to: '250', fromInclusive: true, toInclusive: false }],
    ['@duration:{* to 5s]', { type: 'range', field: '@duration', from: null, to: '5s', fromInclusive: false, toInclusive: true }],
    ['env:*', { type: 'exists', field: 'env' }],
    ['https://example.com/a', text('https://example.com/a')],
    ['foo\\:bar', text('foo:bar')],
    ['msg:"a \\"quoted\\" value"', term('msg', 'a "quoted" value')],
    ['file:a\\*b*', term('file', 'a\\*b*', true)],
    ['(a OR b) OR c', { type: 'or', children: [text('a'), text('b'), text('c')] }],
    ['ORDER and', { type: 'and', children: [text('ORDER'), text('and')] }],
  ])('parses %j', (query, expected) => {
    expect(parseSearch(query)).toEqual(expected);
  });

  it.each([
    ['(a', 2],
    ['a)', 1],
    ['service:', 8],
    ['"abc', 0],
    ['x:[1 TO', 7],
    ['a AND', 5],
    ['@a:>', 4],
  ])('rejects %j at position %i', (query, position) => {
    let error: unknown;
    try {
      parseSearch(query);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SearchSyntaxError);
    expect((error as SearchSyntaxError).position).toBe(position);
  });

  it('limits query size and nesting', () => {
    expect(() => parseSearch('('.repeat(60) + 'a' + ')'.repeat(60))).toThrow(/nested too deeply/);
    expect(() => parseSearch(Array.from({ length: 500 }, (_, i) => `t${i}`).join(' '))).toThrow(/too many terms/);
    expect(() => parseSearch('a'.repeat(5000))).toThrow(/too long/);
  });

  it.each([
    'service:web status:error',
    '@http.status_code:>=500 "connection reset" -env:dev',
    'service:(web OR api) AND NOT (host:db-1 OR host:db-2)',
    'host:web-* @duration:[100 TO *} env:*',
    'msg:"a \\"quoted\\" value" foo\\:bar file:a\\*b* -"-dash"',
    'path:/api/v1/* "OR" url:"https://x.test/?q=1"',
    'weird\\(glob* x:\\-y*',
  ])('round-trips %j through formatSearch', (query) => {
    const node = parseSearch(query);
    expect(parseSearch(formatSearch(node))).toEqual(node);
  });
});

describe('normalizeLogStatus', () => {
  it.each<[unknown, string]>([
    ['ERROR', 'error'],
    ['Warning', 'warn'],
    ['fatal', 'critical'],
    ['notice', 'info'],
    ['[debug]', 'debug'],
    [3, 'trace'],
    [9, 'info'],
    [17, 'error'],
    [24, 'critical'],
    ['3', 'error'],
    ['13', 'warn'],
    ['nonsense', 'info'],
    ['404', 'info'],
    [null, 'info'],
  ])('maps %j to %s', (raw, expected) => {
    expect(normalizeLogStatus(raw)).toBe(expected);
  });
});

describe('search SQL compiler', () => {
  let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;
  const base = Date.parse('2026-01-01T00:00:00Z');
  const records: LogInput[] = [
    { status: 'error', service: 'web', host: 'web-1', env: 'prod', message: 'Connection reset by peer', attributes: { http: { status_code: 502, method: 'GET' }, duration: 1200 }, tags: { team: 'payments', region: 'us' } },
    { status: 'info', service: 'web', host: 'web-2', env: 'prod', message: 'GET /api/users 200 OK', attributes: { 'http.status_code': 200, 'http.method': 'GET' }, tags: { team: 'payments' } },
    { status: 'warn', service: 'api', host: 'api-1', env: 'staging', message: 'Slow query took 3.2s on users table', attributes: { db: { statement: 'SELECT * FROM users' }, duration: 3200 }, tags: {} },
    { status: 'critical', service: 'api', host: 'api-1', env: 'prod', message: 'Out of memory: kill process 4242', attributes: {}, tags: { team: 'core' } },
    { status: 'debug', service: 'worker', host: null, env: 'dev', message: 'job 17 done in 250ms', attributes: { job: { id: 17, tags: ['nightly', 'Report one'], sizes: [3, 40] }, note: '[draft] one' }, tags: {} },
    { status: 'info', service: null, host: 'web-1', env: null, message: 'user@example.com logged in from 10.0.0.1', attributes: { user: { email: 'user@example.com', admin: true } }, tags: {} },
    { status: 'error', service: 'web', host: 'web-3', env: 'prod', message: 'TimeoutError: upstream timed out (connection reset)', attributes: { http: { status_code: 504 }, error: { kind: 'TimeoutError' } }, tags: { team: 'payments' } },
    { status: 'info', service: 'web', host: 'web-1', env: 'prod', message: 'health check ok', attributes: { 'http.status_code': '200.0' }, tags: {} },
  ].map((r, i) => ({ ...r, timestamp: base + i * 60_000 }) as LogInput);
  const ids: number[] = [];

  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'error' });
    const inserted = await opsvorn.ctx.db
      .insert(logs)
      .values(records.map((r) => ({ ts: new Date(r.timestamp), status: r.status, service: r.service, host: r.host, env: r.env, message: r.message, attributes: r.attributes, tags: r.tags })))
      .returning({ id: logs.id });
    ids.push(...inserted.map((r) => r.id));
    await opsvorn.ctx.db.insert(spans).values([
      { traceId: 'a'.repeat(32), spanId: '1'.repeat(16), service: 'web', name: 'http.server.request', resource: 'GET /cart', kind: 'server', startTime: new Date(base), durationMs: 1500, status: 'error', isEntry: true, httpStatus: 503, attributes: { 'http.route': '/cart' }, resourceAttributes: { 'k8s.pod.name': 'web-7d9' } },
      { traceId: 'a'.repeat(32), spanId: '2'.repeat(16), parentSpanId: '1'.repeat(16), service: 'web', name: 'pg.query', resource: 'SELECT carts', kind: 'client', startTime: new Date(base + 5), durationMs: 40, status: 'ok', peerService: 'postgres', attributes: { db: { system: 'postgresql' } } },
    ]);
  });

  afterAll(async () => {
    await opsvorn?.close();
  });

  async function sqlMatches(query: string): Promise<number[]> {
    const where = compileSearchSql(parseSearch(query), LOG_SEARCH_SQL);
    const found = await opsvorn.ctx.db.select({ id: logs.id }).from(logs).where(where);
    const set = new Set(found.map((r) => r.id));
    return ids.flatMap((id, i) => (set.has(id) ? [i + 1] : []));
  }

  function memoryMatches(query: string): number[] {
    const match = compileSearchMatcher(parseSearch(query), LOG_SEARCH_MATCH);
    return records.flatMap((r, i) => (match(r) ? [i + 1] : []));
  }

  it.each<[string, number[]]>([
    ['*', [1, 2, 3, 4, 5, 6, 7, 8]],
    ['service:web', [1, 2, 7, 8]],
    ['status:ERROR', [1, 7]],
    ['-service:web', [3, 4, 5, 6]],
    ['NOT env:prod', [3, 5, 6]],
    ['@http.status_code:>=500', [1, 7]],
    ['@http.status_code:200', [2, 8]],
    ['@http.status_code:[200 TO 502]', [1, 2, 8]],
    ['@http.status_code:{200 TO 502]', [1]],
    ['@duration:>1000', [1, 3]],
    ['host:web-*', [1, 2, 6, 7, 8]],
    ['host:*', [1, 2, 3, 4, 6, 7, 8]],
    ['-host:*', [5]],
    ['"connection reset"', [1, 7]],
    ['connection', [1, 7]],
    ['timeout*', [7]],
    ['reset OR memory', [1, 4, 7]],
    ['service:(api OR worker)', [3, 4, 5]],
    ['service:(api OR worker) -status:debug', [3, 4]],
    ['team:payments', [1, 2, 7]],
    ['-team:*', [3, 5, 6, 8]],
    ['region:us', [1]],
    ['@user.admin:true', [6]],
    ['@user.email:*@example.com', [6]],
    ['user@example.com', [6]],
    ['10.0.0.1', [6]],
    ['@db.statement:"SELECT * FROM users"', [3]],
    ['17', [5]],
    ['3.2s', [3]],
    ['status:(error OR critical) service:web', [1, 7]],
    ['message:*timed*', [7]],
    ['@error.kind:TimeoutError', [7]],
    ['service:web AND (status:error OR @http.status_code:200)', [1, 2, 7, 8]],
    ['timestamp:>=2026-01-01T00:05:00Z', [6, 7, 8]],
    ['GET', [2]],
    [':', [4, 7]],
    ['@job.tags:nightly', [5]],
    ['@job.tags:night*', [5]],
    ['@job.tags:"Report one"', [5]],
    ['-@job.tags:nightly', [1, 2, 3, 4, 6, 7, 8]],
    ['@job.tags:daily', []],
    ['@job.sizes:40', [5]],
    ['@job.sizes:>50', []],
    ['@job.sizes:[4 TO 50]', [5]],
    ['@note:"[draft] one"', [5]],
  ])('%j matches the same logs in SQL and in memory', async (query, expected) => {
    expect(await sqlMatches(query)).toEqual(expected);
    expect(memoryMatches(query)).toEqual(expected);
  });

  it.each<[string, number]>([
    ['@duration:>1s', 1],
    ['duration:<=40ms', 1],
    ['http.status_code:>=500', 1],
    ['@http.response.status_code:503', 1],
    ['k8s.pod.name:web-*', 1],
    ['@db.system:postgresql', 1],
    ['resource_name:GET*', 1],
    ['entry:true', 1],
    ['parent_id:*', 1],
    ['cart', 2],
    ['status:error kind:SERVER', 1],
  ])('span search %j', async (query, expected) => {
    const found = await opsvorn.ctx.db.select({ id: spans.spanId }).from(spans).where(compileSearchSql(parseSearch(query), SPAN_SEARCH_SQL));
    expect(found).toHaveLength(expected);
  });

  it('binds user input as parameters', async () => {
    const hostile = `x'); drop table logs; --`;
    expect(await sqlMatches(`service:"${hostile}" OR @a.b:"${hostile}" OR "${hostile}"`)).toEqual([]);
    const left = await opsvorn.ctx.db.select({ id: logs.id }).from(logs).where(inArray(logs.id, ids));
    expect(left).toHaveLength(records.length);
  });
});
