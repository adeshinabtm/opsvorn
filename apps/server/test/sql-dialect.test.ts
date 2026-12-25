// Data explorer dialect: lexer, parser, compiler output (parameterization, time bounds, limits,
// RBAC) and execution of every catalog table, example and join on seeded data. Runs on PGlite, or
// on Postgres with OPSVORN_TEST_DATABASE_URL (then the timeout test runs too).
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditLog, changeEvents, explorerHistory, llmSpans, logs, metricPoints, metricSeries, spans } from '../src/db/schema';
import { HttpError } from '../src/lib/util';
import { TABLES, visibleTables } from '../src/telemetry/explorer/catalog';
import { compileSql, type CompileOptions } from '../src/telemetry/explorer/compiler';
import { EXAMPLES } from '../src/telemetry/explorer/examples';
import { explainSqlQuery, ExplorerError, NIL_UUID, runSqlQuery, type SqlQueryOptions } from '../src/telemetry/explorer/execute';
import { render } from '../src/telemetry/explorer/frag';
import { acquireSlot, setSlotLimits } from '../src/telemetry/explorer/limits';
import { SqlError, tokenize } from '../src/telemetry/explorer/lexer';
import { parseSql, queryParams } from '../src/telemetry/explorer/parser';
import { bootApm, type Session } from './apm-fixtures';

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

const opts = (o: Partial<CompileOptions> = {}): CompileOptions => ({ role: 'viewer', userId: NIL_UUID, now: NOW, ...o });
const compile = (text: string, o?: Partial<CompileOptions>) => compileSql(text, opts(o));
const sqlOf = (text: string, o?: Partial<CompileOptions>) => render(compile(text, o).frag);

function reject(text: string, message?: RegExp, o?: Partial<CompileOptions>): SqlError {
  try {
    compile(text, o);
  } catch (err) {
    expect(err, text).toBeInstanceOf(SqlError);
    if (message) expect((err as Error).message, text).toMatch(message);
    return err as SqlError;
  }
  throw new Error(`compiled but should be rejected: ${text}`);
}

describe('lexer', () => {
  it('tokenizes strings, quoted names, numbers, params and operators', () => {
    const t = tokenize(`SELECT 'it''s', "Weird ""Name""", 1.5e3, {{ env }}, a::text, b >= 2 -- trailing\n/* block /* nested */ */`);
    expect(t.map((x) => x.kind)).toEqual(['word', 'string', 'op', 'qident', 'op', 'number', 'op', 'param', 'op', 'word', 'op', 'word', 'op', 'word', 'op', 'number', 'eof']);
    expect(t[1]!.value).toBe("it's");
    expect(t[3]!.value).toBe('Weird "Name"');
    expect(t[7]!.value).toBe('env');
  });

  it('allows one trailing semicolon only', () => {
    expect(() => tokenize('SELECT 1;  -- done')).not.toThrow();
    expect(() => tokenize('SELECT 1; SELECT 2')).toThrow(SqlError);
  });

  it('rejects unterminated strings, names and comments with positions', () => {
    for (const [text, offset] of [
      ["SELECT 'abc", 7],
      ['SELECT "abc', 7],
      ['SELECT 1 /* open', 9],
    ] as const) {
      try {
        tokenize(text);
        throw new Error('no error');
      } catch (err) {
        expect(err, text).toBeInstanceOf(SqlError);
        expect((err as SqlError).offset, text).toBe(offset);
      }
    }
  });

  it('rejects dollar quoting, backslash escapes and E strings', () => {
    expect(() => tokenize('SELECT $$x$$')).toThrow(SqlError);
    expect(() => tokenize('SELECT $1')).toThrow(SqlError);
    expect(() => compile("SELECT E'\\x41' AS v")).toThrow(SqlError);
  });

  it('caps the query length', () => {
    expect(() => tokenize(`SELECT ${'1+'.repeat(60_000)}1`)).toThrow(/too long/);
  });
});

describe('parser', () => {
  it('parses every supported construct', () => {
    const text = `WITH recent AS (SELECT service, ts FROM logs WHERE status = 'error')
      SELECT DISTINCT l.service, count(*) AS n, CASE WHEN count(*) > 10 THEN 'hot' ELSE 'cold' END AS heat,
        CAST(avg(s.duration_ms) AS int) AS avg_ms, coalesce(max(l.host), '-') AS host,
        row_number() OVER (PARTITION BY l.service ORDER BY count(*) DESC) AS rn
      FROM recent r
      JOIN logs l ON l.service = r.service
      LEFT JOIN spans s ON s.trace_id = l.trace_id
      WHERE l.ts >= now() - interval '1 hour' AND l.message LIKE '%fail%' AND l.service IN (SELECT name FROM services)
        AND NOT l.host IS NULL AND s.duration_ms BETWEEN 1 AND 100
      GROUP BY 1, 3
      HAVING count(*) > 0
      ORDER BY n DESC NULLS LAST
      LIMIT 10 OFFSET 5`;
    const ast = parseSql(text);
    expect(ast).toBeTruthy();
    const c = compile(text);
    expect(c.columns.map((x) => x.name)).toEqual(['service', 'n', 'heat', 'avg_ms', 'host', 'rn']);
  });

  it('parses UNION ALL and subqueries in FROM', () => {
    const c = compile(`SELECT kind, count(*) AS n FROM (SELECT 'log' AS kind FROM logs UNION ALL SELECT 'span' AS kind FROM spans) x GROUP BY kind`);
    expect(c.columns.map((x) => [x.name, x.type])).toEqual([
      ['kind', 'text'],
      ['n', 'number'],
    ]);
  });

  it('lists {{params}} in order of first use', () => {
    expect(queryParams(`SELECT {{b}}, {{ a }}, '{{c}}', {{B}}`)).toEqual(['b', 'a', 'c']);
  });

  it('reports errors with line and column', () => {
    const e = reject('SELECT count(*)\nFROM logs\nWHERE nope = 1', /nope/);
    expect(e.position).toMatchObject({ line: 3, column: 7 });
    const e2 = reject('SELECT count(*) FROM logz', /logs/);
    expect(e2.position).toMatchObject({ line: 1, column: 22 });
    const e3 = reject('SELECT FROM logs');
    expect(e3.position?.line).toBe(1);
  });

  it('rejects everything outside the subset', () => {
    const bad = [
      'DELETE FROM logs',
      'UPDATE logs SET message = 1',
      "INSERT INTO logs (message) VALUES ('x')",
      'DROP TABLE logs',
      'TRUNCATE logs',
      'ALTER TABLE logs ADD COLUMN x int',
      'CREATE TABLE x (a int)',
      'GRANT ALL ON logs TO public',
      "COPY logs TO '/etc/passwd'",
      'VACUUM logs',
      'SET statement_timeout = 0',
      'SHOW ALL',
      'BEGIN',
      'EXPLAIN SELECT 1',
      'SELECT 1; DROP TABLE logs',
      'SELECT * INTO x FROM logs',
      'SELECT * FROM logs FOR UPDATE',
      'WITH x AS (DELETE FROM logs RETURNING *) SELECT * FROM x',
      'SELECT * FROM pg_catalog.pg_user',
      'SELECT * FROM pg_shadow',
      'SELECT * FROM information_schema.tables',
      'SELECT * FROM public.logs',
      'SELECT * FROM "logs"."x"',
      "SELECT pg_sleep(10)",
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT current_setting('server_version')",
      "SELECT set_config('statement_timeout', '0', false)",
      "SELECT lo_import('/etc/passwd')",
      "SELECT dblink('host=evil', 'select 1')",
      'SELECT version()',
      'SELECT txid_current()',
      "SELECT nextval('x')",
      'SELECT * FROM generate_series(1, 10)',
      'SELECT * FROM logs TABLESAMPLE SYSTEM (1)',
      'SELECT * FROM LATERAL (SELECT 1) x',
      'SELECT 1 AS a FROM logs WINDOW w AS (ORDER BY ts)',
      "SELECT message::regclass FROM logs",
      'SELECT xmin FROM logs',
      'SELECT ctid FROM logs',
      'SELECT b.message FROM logs',
      'SELECT * FROM logs, spans',
      'SELECT * FROM logs CROSS JOIN spans',
      'SELECT * FROM logs NATURAL JOIN spans',
      'SELECT * FROM logs l FULL JOIN spans s ON true',
      'SELECT 1 UNION SELECT 2',
      'SELECT 1 INTERSECT SELECT 2',
      'VALUES (1)',
      'TABLE logs',
      'SELECT $1',
      "SELECT 'a' COLLATE \"C\"",
      'SELECT ARRAY[1,2]',
      'SELECT ROW(1,2)',
      'SELECT * FROM audit_log',
    ];
    for (const text of bad) reject(text);
  });
});

describe('compiler', () => {
  it('binds every literal and keeps user text out of the statement', () => {
    const r = sqlOf(`SELECT 'Robert''); DROP TABLE logs; --' AS "x""; DROP", count(*) AS "Bobby Tables" FROM logs WHERE message = 'O''Reilly /* hi */' AND service = {{svc}} GROUP BY 1`, {
      params: { svc: "checkout'; DELETE FROM logs; --" },
    });
    for (const s of ['Robert', 'DROP', 'O\'Reilly', 'Bobby', 'checkout', '/*', '--', ';']) expect(r.text).not.toContain(s);
    expect(r.params).toContain("Robert'); DROP TABLE logs; --");
    expect(r.params).toContain("O'Reilly /* hi */");
    expect(r.params).toContain("checkout'; DELETE FROM logs; --");
  });

  it('names output columns from aliases and expressions, deduplicated', () => {
    const c = compile('SELECT service, service, count(*), count(*) AS "Count", ts AS "when" FROM logs GROUP BY 1, 5');
    expect(c.columns.map((x) => x.name)).toEqual(['service', 'service_2', 'count', 'Count', 'when']);
    expect(c.columns.map((x) => x.type)).toEqual(['text', 'text', 'number', 'number', 'timestamp']);
  });

  it('applies the default row cap and the probe row', () => {
    const c = compile('SELECT message FROM logs');
    expect(c.limit).toBe(1000);
    expect(c.probe).toBe(true);
    expect(render(c.frag).params).toContain('1001');
    const capped = compile('SELECT message FROM logs LIMIT 5');
    expect(capped.probe).toBe(false);
    const big = compile('SELECT message FROM logs LIMIT 5000', { limit: 100 });
    expect(big.limit).toBe(100);
    expect(big.warnings.join(' ')).toMatch(/row cap/);
    expect(compile('SELECT 1 AS x', { limit: 10_000_000 }).limit).toBe(100_000);
  });

  it('bounds every time-series table: WHERE, picker, else the default window', () => {
    const where = compile(`SELECT count(*) FROM logs WHERE ts > now() - interval '2 hours'`);
    expect(where.timeRanges).toEqual([expect.objectContaining({ table: 'logs', from: NOW - 2 * HOUR, to: null, source: 'where' })]);
    const between = compile(`SELECT count(*) FROM logs WHERE ts >= '2026-12-01' AND ts < '2026-12-02'`);
    expect(between.timeRanges[0]).toMatchObject({ from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 2), source: 'where' });
    const picker = compile('SELECT count(*) FROM spans', { range: { from: NOW - 6 * HOUR, to: NOW - HOUR } });
    expect(picker.timeRanges[0]).toMatchObject({ table: 'spans', from: NOW - 6 * HOUR, to: NOW - HOUR, source: 'picker' });
    const dflt = compile('SELECT count(*) FROM logs');
    expect(dflt.timeRanges[0]).toMatchObject({ from: NOW - HOUR, source: 'default' });
    // OR does not bound the table: the default window applies
    const or = compile(`SELECT count(*) FROM logs WHERE ts > now() - interval '2 hours' OR status = 'error'`);
    expect(or.timeRanges[0]!.source).not.toBe('where');
    // every join side gets its own range
    const join = compile(`SELECT count(*) FROM logs l JOIN spans s ON s.trace_id = l.trace_id WHERE l.ts > now() - interval '3 hours'`);
    expect(join.timeRanges.map((r) => [r.table, r.source])).toEqual([
      ['logs', 'where'],
      ['spans', 'default'],
    ]);
  });

  it('clamps ranges above the maximum, with a warning', () => {
    const r = compile(`SELECT count(*) FROM logs WHERE ts > now() - interval '500 days'`);
    expect(r.timeRanges[0]!.from).toBe(NOW - 400 * 24 * HOUR);
    expect(r.warnings.join('\n')).toMatch(/limited to/);
    const small = compile(`SELECT count(*) FROM logs WHERE ts > now() - interval '5 days'`, { maxRangeDays: 2 });
    expect(small.timeRanges[0]!.from).toBe(NOW - 2 * 24 * HOUR);
  });

  it('hides admin tables from other roles', () => {
    expect(visibleTables('viewer').some((t) => t.name === 'audit_log')).toBe(false);
    expect(visibleTables('admin').some((t) => t.name === 'audit_log')).toBe(true);
    reject('SELECT action FROM audit_log', /audit_log/, { role: 'responder' });
    expect(() => compile('SELECT action FROM audit_log', { role: 'admin' })).not.toThrow();
  });

  it('compiles JSON subscripts, time buckets, percentiles and count_if', () => {
    const c = compile(
      `SELECT time_bucket('5 minutes', ts) AS t, attributes['http.status_code'] AS code, p95(attributes['duration']) AS p95, count_if(status = 'error') AS errors
       FROM logs WHERE attributes['http.status_code'] >= 500 GROUP BY 1, 2 ORDER BY 1`,
    );
    expect(c.columns.map((x) => x.name)).toEqual(['t', 'code', 'p95', 'errors']);
    expect(c.columns.find((x) => x.name === 'p95')!.type).toBe('number');
  });

  it('fills {{params}} from values and refuses missing ones', () => {
    expect(() => compile('SELECT count(*) FROM logs WHERE service = {{svc}}', { params: { svc: 'checkout' } })).not.toThrow();
    reject('SELECT count(*) FROM logs WHERE service = {{svc}}', /svc/);
  });
});

// ---------------------------------------------------------------- execution on seeded data

let s: Session;
const now = Date.now();
const q = (sql: string, o: Partial<SqlQueryOptions> = {}) => runSqlQuery(s.opsvorn.ctx, { sql, role: 'owner', userId: NIL_UUID, audit: false, ...o });

async function expectCode(p: Promise<unknown>, code: string): Promise<ExplorerError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ExplorerError);
    expect((err as ExplorerError).code).toBe(code);
    return err as ExplorerError;
  }
  throw new Error(`expected ${code}`);
}

beforeAll(async () => {
  s = await bootApm();
  const db = s.opsvorn.ctx.db;
  await s.ok('POST', '/services', { body: { name: 'checkout' } });
  await s.ok('POST', '/services', { body: { name: 'payments' } });
  const rows = [];
  for (let i = 0; i < 40; i++) {
    const svc = i % 2 ? 'checkout' : 'payments';
    rows.push({
      ts: new Date(now - (i + 1) * MIN),
      status: i % 4 === 0 ? 'error' : 'info',
      service: svc,
      host: `web-${i % 3}`,
      message: i === 0 ? "it's a 'quoted' message; -- not a comment" : `request ${i} done`,
      attributes: { 'http.status_code': i % 4 === 0 ? 500 : 200, customer_id: `c${i % 5}`, duration: 10 + i, http: { method: 'GET' } },
      tags: { team: svc === 'checkout' ? 'shop' : 'money' },
      traceId: `trace-${i}`,
      spanId: `span-${i}`,
    });
  }
  rows.push({ ts: new Date(now - 3 * HOUR), status: 'error', service: 'checkout', host: 'web-0', message: 'old error', attributes: {}, tags: {}, traceId: null, spanId: null });
  await db.insert(logs).values(rows);
  await db.insert(spans).values(
    Array.from({ length: 20 }, (_, i) => ({
      traceId: `trace-${i}`,
      spanId: `span-${i}`,
      service: i % 2 ? 'checkout' : 'payments',
      name: 'http.request',
      resource: i % 3 ? 'GET /cart' : 'POST /pay',
      kind: 'server',
      startTime: new Date(now - (i + 1) * MIN),
      durationMs: 5 + i * 3,
      status: i % 5 === 0 ? 'error' : 'ok',
      isEntry: true,
      httpStatus: i % 5 === 0 ? 500 : 200,
    })),
  );
  await db.insert(llmSpans).values([
    { traceId: 'llm-1', spanId: 'l1', service: 'search', mlApp: 'search', kind: 'llm', name: 'chat', model: 'gpt-x', inputTokens: 100, outputTokens: 20, costUsd: 0.25, durationMs: 400, startTime: new Date(now - 5 * MIN), status: 'ok', convention: 'otel' },
    { traceId: 'llm-2', spanId: 'l2', service: 'search', mlApp: 'search', kind: 'llm', name: 'chat', model: 'gpt-y', inputTokens: 50, outputTokens: 10, costUsd: 0.05, durationMs: 200, startTime: new Date(now - 6 * MIN), status: 'ok', convention: 'otel' },
  ]);
  await db.insert(changeEvents).values({ ts: new Date(now - 10 * MIN), kind: 'deployment', title: 'checkout v42', service: 'checkout', version: 'v42' });
  const [series] = await db.insert(metricSeries).values({ name: 'system.cpu.user', hash: 'cpu-web-1', tags: { host: 'web-1' }, host: 'web-1' }).returning();
  await db.insert(metricPoints).values(
    Array.from({ length: 6 }, (_, i) => ({ seriesId: series!.id, ts: new Date(Math.floor((now - (i + 1) * MIN) / 10_000) * 10_000), count: 1, sum: 40 + i, min: 40 + i, max: 40 + i, last: 40 + i })),
  );
});

afterAll(async () => {
  setSlotLimits(null);
  await s?.opsvorn.close();
});

describe('execution', () => {
  it('returns columns, rows and stats', async () => {
    const r = await q(`SELECT service, count(*) AS n, count_if(status = 'error') AS errors FROM logs GROUP BY service ORDER BY service`);
    expect(r.columns).toEqual([
      { name: 'service', type: 'text' },
      { name: 'n', type: 'number' },
      { name: 'errors', type: 'number' },
    ]);
    expect(r.rows).toEqual([
      ['checkout', 20, 0],
      ['payments', 20, 10],
    ]);
    expect(r.stats).toMatchObject({ rowCount: 2, truncated: false, limit: 1000, tables: ['logs'] });
    expect(r.stats.timeRanges[0]).toMatchObject({ table: 'logs', source: 'default' });
    expect(r.stats.planCost).toBeGreaterThan(0);
  });

  it('runs every catalog table', async () => {
    for (const t of TABLES) {
      const r = await q(`SELECT * FROM ${t.name} LIMIT 3`);
      expect(r.columns.map((c) => c.name), t.name).toEqual(t.columns.map((c) => c.name));
    }
  });

  it('runs every example query', async () => {
    for (const ex of EXAMPLES) {
      const r = await q(ex.sql, { params: ex.params }).catch((err: Error) => {
        throw new Error(`example ${ex.id}: ${err.message}`);
      });
      expect(r.columns.length, ex.id).toBeGreaterThan(0);
    }
  });

  it('returns timestamps as ISO strings and JSON as values', async () => {
    const r = await q(`SELECT ts, attributes, attributes['http.method'] AS m, attributes['http']['method'] AS m2, tags['team'] AS team FROM logs WHERE trace_id = 'trace-0'`);
    expect(r.rows).toHaveLength(1);
    const [ts, attrs, , m2, team] = r.rows[0]!;
    expect(ts).toBe(new Date(now - MIN).toISOString());
    expect(attrs).toMatchObject({ 'http.status_code': 500, customer_id: 'c0' });
    expect(m2).toBe('GET');
    expect(team).toBe('money');
  });

  it('round-trips quotes and comment markers in literals', async () => {
    const msg = "it's a 'quoted' message; -- not a comment";
    const r = await q(`SELECT message, 'x''y' AS lit FROM logs WHERE message = 'it''s a ''quoted'' message; -- not a comment'`);
    expect(r.rows).toEqual([[msg, "x'y"]]);
  });

  it('filters on JSON attributes with typed coercion', async () => {
    const r = await q(`SELECT count(*) AS n FROM logs WHERE attributes['http.status_code'] >= 500`);
    expect(r.rows[0]![0]).toBe(10);
    const r2 = await q(`SELECT attributes['customer_id'] AS customer, count(*) AS n FROM logs GROUP BY 1 ORDER BY 1 LIMIT 2`);
    expect(r2.rows).toEqual([
      ['c0', 8],
      ['c1', 8],
    ]);
  });

  it('joins virtual tables', async () => {
    const r = await q(`SELECT l.service, count(*) AS n, max(s.duration_ms) AS slowest
      FROM logs l JOIN spans s ON s.trace_id = l.trace_id
      GROUP BY l.service ORDER BY l.service`);
    expect(r.rows).toEqual([
      ['checkout', 10, 62],
      ['payments', 10, 59],
    ]);
    // the default service from setup has no logs
    const left = await q(`SELECT sv.name, count(l.id) AS logs FROM services sv LEFT JOIN logs l ON l.service = sv.name GROUP BY sv.name ORDER BY logs DESC, sv.name`);
    expect(left.rows).toEqual([
      ['checkout', 20],
      ['payments', 20],
      ['Default service', 0],
    ]);
  });

  it('enforces the time range', async () => {
    const dflt = await q(`SELECT count(*) FROM logs WHERE message = 'old error'`);
    expect(dflt.rows[0]![0]).toBe(0);
    const where = await q(`SELECT count(*) FROM logs WHERE message = 'old error' AND ts > now() - interval '4 hours'`);
    expect(where.rows[0]![0]).toBe(1);
    const picker = await q(`SELECT count(*) FROM logs`, { from: now - 4 * HOUR, to: now });
    expect(picker.rows[0]![0]).toBe(41);
  });

  it('caps rows and flags truncation', async () => {
    const r = await q('SELECT message FROM logs', { limit: 10 });
    expect(r.rows).toHaveLength(10);
    expect(r.stats.truncated).toBe(true);
    const exact = await q('SELECT message FROM logs LIMIT 5');
    expect(exact.rows).toHaveLength(5);
    expect(exact.stats.truncated).toBe(false);
  });

  it('refuses queries above the cost cap', async () => {
    const e = await expectCode(q('SELECT count(*) FROM logs a JOIN logs b ON a.host = b.host', { maxCost: 1 }), 'too_costly');
    expect(e.statusCode).toBe(400);
    expect(e.message).toMatch(/too expensive/);
  });

  it('cancels', async () => {
    const ac = new AbortController();
    ac.abort();
    await expectCode(q('SELECT count(*) FROM logs', { signal: ac.signal }), 'cancelled');
  });

  it('answers 429 when the user has too many queries running', async () => {
    setSlotLimits({ perUser: 1, global: 5 });
    const user = '11111111-1111-4111-8111-111111111111';
    const release = await acquireSlot(s.opsvorn.ctx.dbKind, user);
    try {
      await expect(q('SELECT 1 AS x', { userId: user })).rejects.toSatisfy((e: unknown) => e instanceof HttpError && e.statusCode === 429);
      // background work waits for the slot instead
      const waiting = q('SELECT 1 AS x', { userId: user, queueMs: 5000 });
      setTimeout(release, 50);
      expect((await waiting).rows).toEqual([[1]]);
    } finally {
      release();
      setSlotLimits(null);
    }
  });

  it('times out on Postgres', async () => {
    if (s.opsvorn.ctx.dbKind !== 'postgres') return;
    await expectCode(q(`SELECT count(*) FROM logs a JOIN logs b ON a.message <> b.message JOIN logs c ON c.message <> b.message JOIN logs e ON e.message <> c.message JOIN spans d ON true`, { maxCost: Infinity, timeoutMs: 100, from: now - 4 * HOUR, to: now }), 'timeout');
  });

  it('maps database errors to user errors', async () => {
    // division by zero is NULL rather than an error
    expect((await q(`SELECT 1 / (count(*) - count(*)) AS boom FROM logs`)).rows).toEqual([[null]]);
    const range = await expectCode(q(`SELECT CAST(power(10, 30) AS integer) AS boom`), 'invalid');
    expect(range.message).toMatch(/out of range/);
  });

  it('keeps the audit trail and the editor history', async () => {
    const user = (await s.addUser('Ada', 'viewer')).id;
    await q(`SELECT count(*) FROM logs`, { role: 'viewer', userId: user, audit: true, history: true, source: 'editor' });
    await q(`SELECT nope FROM logs`, { role: 'viewer', userId: user, audit: true, history: true, source: 'editor' }).catch(() => null);
    const audits = await s.opsvorn.ctx.db.select().from(auditLog).where(and(eq(auditLog.action, 'explorer.query'), eq(auditLog.userId, user)));
    expect(audits).toHaveLength(2);
    const hist = await s.opsvorn.ctx.db.select().from(explorerHistory).where(eq(explorerHistory.userId, user));
    expect(hist.map((h) => h.status).sort()).toEqual(['error', 'ok']);
  });

  it('explains without running: estimates for everyone, the statement for admins', async () => {
    const viewer = await explainSqlQuery(s.opsvorn.ctx, { sql: `SELECT count(*) FROM logs WHERE service = 'checkout'`, role: 'viewer', userId: NIL_UUID });
    expect(viewer.cost).toBeGreaterThan(0);
    expect(viewer.sql).toBeUndefined();
    const admin = await explainSqlQuery(s.opsvorn.ctx, { sql: `SELECT count(*) FROM logs WHERE service = 'checkout'`, role: 'admin', userId: NIL_UUID });
    expect(admin.sql).toMatch(/^SELECT/);
    expect(admin.sql).not.toContain('checkout');
    expect(admin.plan).toBeTruthy();
  });
});
