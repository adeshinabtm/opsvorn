import { randomUUID } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { createOpsvorn } from '../src/app';
import { dbScope, dbTransaction, withDbLane } from '../src/db/lanes';
import type { Ctx } from '../src/engine/context';
import { HttpError } from '../src/lib/util';
import { chartAttempt, chartTempFileError, CHART_GROUP_PROBE_LIMIT, CHART_GROUP_PROBE_ROWS } from '../src/telemetry/chart-groups';
import { aggregateLogs } from '../src/telemetry/logs/aggregate';
import { chartTimeout } from '../src/telemetry/search/timeout';
import { aggregateSpans } from '../src/telemetry/traces/aggregate';

const url = process.env.OPSVORN_TEST_POSTGRES_URL;
const HOUR = 3_600_000;
const GROUPS = 2_000;
const BUCKETS = 72;
const TEMP_LIMIT = '8MB';

const queryText = (query: unknown) => typeof query === 'string' ? query : new PgDialect().sqlToQuery(sql`${query}`).sql;
const probe = (query: unknown) => queryText(query).includes('chart group probe');
const rows = <T>(r: unknown): T[] => (r as { rows?: T[] }).rows ?? [];

interface Plan { 'Node Type': string; 'Actual Rows'?: number; 'Rows Removed by Filter'?: number; Filter?: string; 'Relation Name'?: string; Plans?: Plan[] }
const planNodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(planNodes)];

describe('high-cardinality chart groups', () => {
  it('falls back after a mapped storage error and keeps ties stable', async () => {
    const ops = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'silent' });
    try {
      const now = Math.floor(Date.now() / HOUR) * HOUR;
      const logs = 'chart-fallback-logs', spans = 'chart-fallback-spans';
      await ops.ctx.db.execute(sql`insert into logs(ts,status,service,source,message,attributes) values
        (${new Date(now)}::timestamptz,'info',${logs},'B','test','{"group":"B","value":3}'),
        (${new Date(now)}::timestamptz,'info',${logs},'A','test','{"group":"A","value":3}')`);
      await ops.ctx.db.execute(sql`insert into spans(trace_id,span_id,service,name,resource,start_time,duration_ms,status,env,attributes) values
        ('00000000000000000000000000000001','0000000000000001',${spans},'test','test',${new Date(now)}::timestamptz,3,'ok','B','{"group":"B"}'),
        ('00000000000000000000000000000002','0000000000000002',${spans},'test','test',${new Date(now)}::timestamptz,3,'ok','A','{"group":"A"}')`);
      const ctx = { ...ops.ctx, db: ops.ctx.db };
      const original = ctx.db.execute.bind(ctx.db);
      const failed = new Set<string>();
      const spy = vi.spyOn(ctx.db, 'execute').mockImplementation((statement, ...rest) => {
        const text = queryText(statement);
        if (text.includes('with cells as materialized') || text.includes('with grouped as materialized')) {
          const key = text.includes('with cells') ? 'logs' : 'spans';
          if (!failed.has(key)) {
            failed.add(key);
            return Promise.reject(new Error('Failed query', { cause: new HttpError(503, 'This query exceeded the workspace temporary storage limit.') })) as ReturnType<Ctx['db']['execute']>;
          }
        }
        return original(statement, ...rest);
      });
      const opts = { from: now, to: now + HOUR, step: HOUR, fresh: true };
      const log = await aggregateLogs(ctx, { ...opts, query: `service:${logs}`, groupBy: ['source'], measure: { agg: 'count' }, limit: 10 });
      expect(log.series.map((s) => s.group.source)).toEqual(['A', 'B']);
      expect(log.total).toBe(2);
      const span = await aggregateSpans(ctx, { ...opts, query: `service:${spans}`, groupBy: ['env'], source: 'spans', limit: 10 });
      expect(span.series.map((s) => s.group.env)).toEqual(['A', 'B']);
      expect(failed).toEqual(new Set(['logs', 'spans']));
      expect(spy.mock.calls.some(([statement]) => probe(statement))).toBe(false);
      await expect(chartTimeout(ctx, async () => { throw Object.assign(new Error('statement timeout'), { code: '57014' }); }))
        .rejects.toMatchObject({ statusCode: 503, message: 'This query took too long. Narrow the time range or search terms and retry; paging and uptime checks are unaffected.' });
    } finally { await ops.close(); }
  });

  it.runIf(Boolean(url))('bounds a rare-filter probe to the newest rows, then scans logs and spans once', async () => {
    const ops = await createOpsvorn({ databaseUrl: url, dataDir: ':memory:', engine: false, logLevel: 'silent' });
    const suffix = randomUUID().slice(0, 8);
    const service = `chart-rare-${suffix}`;
    const to = Math.floor(Date.now() / HOUR) * HOUR;
    const from = to - 2 * 24 * HOUR;
    const window = { from, to, step: HOUR, fresh: true };
    const date = (ms: number) => new Date(ms);
    try {
      await ops.ctx.db.execute(sql`insert into logs(ts,status,service,message,attributes)
        select ${date(to - 75_000_000)}::timestamptz + g * interval '1 second', 'info', ${service}, 'rare probe',
          jsonb_build_object('user.id',case when g < 2 then 'rare' else 'normal' end,'group',case when g < 2 then 'rare' else 'normal' end)
        from generate_series(0,74999) g`);
      await ops.ctx.db.execute(sql`insert into spans(trace_id,span_id,service,name,resource,start_time,duration_ms,status,attributes)
        select md5(${suffix} || ':' || g), lpad(g::text,16,'0'), ${service}, 'test', 'test',
          ${date(to - 75_000_000)}::timestamptz + g * interval '1 second', 1, 'ok',
          jsonb_build_object('user.id',case when g < 2 then 'rare' else 'normal' end,'group',case when g < 2 then 'rare' else 'normal' end)
        from generate_series(0,74999) g`);
      await ops.ctx.db.execute(sql`analyze logs`);
      await ops.ctx.db.execute(sql`analyze spans`);
      const statements: unknown[] = [];
      const original = ops.ctx.db.execute.bind(ops.ctx.db);
      const spy = vi.spyOn(ops.ctx.db, 'execute').mockImplementation((statement, ...rest) => {
        statements.push(statement);
        return original(statement, ...rest);
      });
      try {
        const logs = await aggregateLogs(ops.ctx, { ...window, query: `service:${service} @user.id:rare`, groupBy: ['@group'], limit: 10 });
        const spans = await aggregateSpans(ops.ctx, { ...window, query: `service:${service} @user.id:rare`, groupBy: ['@group'], source: 'spans', limit: 10 });
        expect(logs.total).toBe(2);
        expect(logs.series.map((s) => [s.group['@group'], s.value])).toEqual([['rare', 2]]);
        expect(spans.series.map((s) => [s.group['@group'], s.value])).toEqual([['rare', 2]]);
      } finally { spy.mockRestore(); }
      const probes = statements.filter(probe);
      expect(probes).toHaveLength(2);
      expect(statements.filter((s) => queryText(s).includes('with cells as materialized'))).toHaveLength(1);
      expect(statements.filter((s) => queryText(s).includes('with grouped as materialized'))).toHaveLength(1);
      for (const statement of probes) {
        const explained = rows<{ 'QUERY PLAN': Array<{ Plan: Plan }> }>(await ops.ctx.db.execute(sql`explain (analyze, format json) ${statement}`))[0]!;
        const plan = planNodes(explained['QUERY PLAN'][0]!.Plan);
        expect(plan.some((n) => n['Node Type'] === 'Limit' && n['Actual Rows'] === CHART_GROUP_PROBE_ROWS)).toBe(true);
        expect(plan.filter((n) => n['Relation Name'] === 'logs' || n['Relation Name'] === 'spans').every((n) => (n['Actual Rows'] ?? 0) <= CHART_GROUP_PROBE_ROWS)).toBe(true);
        expect(plan.some((n) => (n['Rows Removed by Filter'] ?? 0) >= CHART_GROUP_PROBE_ROWS - 2 && n.Filter?.includes('user.id'))).toBe(true);
      }
    } finally {
      await ops.ctx.db.execute(sql`delete from logs where service = ${service}`);
      await ops.ctx.db.execute(sql`delete from spans where service = ${service}`);
      await ops.close();
    }
  }, 90_000);

  it.runIf(Boolean(url))('keeps 2,000 groups × 72 buckets under a small PostgreSQL temp limit and matches three scans', async () => {
    expect([CHART_GROUP_PROBE_ROWS, CHART_GROUP_PROBE_LIMIT]).toEqual([50_000, 256]);
    const ops = await createOpsvorn({ databaseUrl: url, dataDir: ':memory:', engine: false, logLevel: 'silent' });
    const suffix = randomUUID().slice(0, 8);
    const logService = `chart-many-logs-${suffix}`, spanService = `chart-many-spans-${suffix}`;
    const to = Math.floor(Date.now() / HOUR) * HOUR;
    const from = to - BUCKETS * HOUR;
    const window = { from, to, step: HOUR, fresh: true };
    const time = (value: number) => new Date(value);
    try {
      await ops.ctx.db.execute(sql`insert into logs(ts,status,service,source,message,attributes)
        select ${time(from)}::timestamptz + (b * 3600 + 1) * interval '1 second',
          case when (g + b) % 7 = 0 then 'error' else 'info' end, ${logService}, lpad(g::text,5,'0'), 'chart cardinality',
          jsonb_build_object('group',lpad(g::text,5,'0'),'value',(g % 19) + (b % 5))
        from generate_series(0,${GROUPS - 1}) g cross join generate_series(0,${BUCKETS - 1}) b`);
      await ops.ctx.db.execute(sql`insert into spans(trace_id,span_id,service,name,resource,start_time,duration_ms,status,env,attributes)
        select md5(${suffix} || ':' || g), lpad(b::text,16,'0'), ${spanService}, 'test', 'test',
          ${time(from)}::timestamptz + (b * 3600 + 1) * interval '1 second', (g % 19) + (b % 5),
          case when (g + b) % 7 = 0 then 'error' else 'ok' end, lpad(g::text,5,'0'),
          jsonb_build_object('group',lpad(g::text,5,'0'),'value',(g % 19) + (b % 5))
        from generate_series(0,${GROUPS - 1}) g cross join generate_series(0,${BUCKETS - 1}) b`);
      await ops.ctx.db.execute(sql`analyze logs`);
      await ops.ctx.db.execute(sql`analyze spans`);

      const reference = async (ctx: Ctx, kind: 'logs' | 'spans', field: SQL, measure: 'count' | 'avg' | 'p95') => {
        const source = kind === 'logs' ? sql`${logService}` : sql`${spanService}`;
        const table = kind === 'logs' ? sql`logs` : sql`spans`;
        const service = kind === 'logs' ? sql`logs.service` : sql`spans.service`;
        const ts = kind === 'logs' ? sql`logs.ts` : sql`spans.start_time`;
        const value = kind === 'logs' ? sql`(logs.attributes->>'value')::float8` : sql`spans.duration_ms`;
        const agg = measure === 'count' ? sql`count(*)` : measure === 'avg' ? sql`avg(${value})` : sql`percentile_cont(0.95) within group (order by ${value})`;
        const where = sql`${service} = ${source} and ${ts} >= ${time(from)}::timestamptz and ${ts} < ${time(to)}::timestamptz`;
        const top = rows<{ g: string; v: number }>(await ctx.db.execute(sql`
          select ${field} as g, (${agg})::float8 as v from ${table} where ${where}
          group by ${field} order by v desc nulls last, g limit 10`));
        const total = kind === 'logs' ? rows<{ v: number }>(await ctx.db.execute(sql`select (${agg})::float8 as v from ${table} where ${where}`))[0]!.v : null;
        const keys = top.map((r) => r.g);
        const buckets = rows<{ g: string; b: number; v: number }>(await ctx.db.execute(sql`
          select ${field} as g, (extract(epoch from date_bin(interval '1 hour', ${ts}, timestamptz 'epoch')) * 1000)::float8 as b, (${agg})::float8 as v
          from ${table} where ${where} and ${field} = any(array(select jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))) group by g, b`));
        const byGroup = new Map<string, Map<number, number>>();
        for (const r of buckets) {
          if (!byGroup.has(r.g)) byGroup.set(r.g, new Map());
          byGroup.get(r.g)!.set(Number(r.b), Number(r.v));
        }
        return {
          total: total === null ? null : Number(total),
          series: top.map((r) => ({
            g: r.g, value: Number(r.v),
            points: Array.from({ length: BUCKETS }, (_, i) => [from + i * HOUR, byGroup.get(r.g)?.get(from + i * HOUR) ?? (measure === 'count' ? 0 : null)]),
          })),
        };
      };

      const withTemp = async <T>(limit: string, run: (ctx: Ctx) => Promise<T>) => ops.ctx.db.transaction(async (db) => {
        await db.execute(sql`select set_config('temp_file_limit',${limit},true), set_config('work_mem','4MB',true)`);
        return run({ ...ops.ctx, db });
      });
      const result = (series: Array<{ group: Record<string, string>; value: number | null; points: Array<[number, number | null]> }>) =>
        series.map((s) => ({ g: Object.values(s.group)[0]!, value: s.value, points: s.points }));
      const logField = sql`logs.attributes->>'group'`;
      const spanField = sql`spans.attributes->>'group'`;
      const logSource = sql`logs.source`;
      const spanEnv = sql`spans.env`;
      const tempFailure = async (ctx: Ctx, kind: 'logs' | 'spans') => {
        const table = kind === 'logs' ? sql`logs` : sql`spans`;
        const service = kind === 'logs' ? sql`logs.service` : sql`spans.service`;
        const value = kind === 'logs' ? logService : spanService;
        const field = kind === 'logs' ? logSource : spanEnv;
        const ts = kind === 'logs' ? sql`logs.ts` : sql`spans.start_time`;
        const bucket = sql`date_bin(interval '1 hour', ${ts}, timestamptz 'epoch')`;
        try {
          await chartAttempt(ctx, (c) => c.db.execute(sql`with cells as materialized (
            select ${field} as g, ${bucket} as b, count(*) as n from ${table} where ${service} = ${value}
            group by grouping sets ((${field}), (${field}, b))) select count(*) from cells`));
          return false;
        } catch (err) { return chartTempFileError(err); }
      };
      expect(await withTemp(TEMP_LIMIT, (ctx) => tempFailure(ctx, 'logs'))).toBe(true);
      expect(await withTemp(TEMP_LIMIT, (ctx) => tempFailure(ctx, 'spans'))).toBe(true);
      for (const measure of ['count', 'avg', 'p95'] as const) {
        const limit = measure === 'p95' ? '64MB' : TEMP_LIMIT;
        const expectedLogs = await withTemp(limit, (ctx) => reference(ctx, 'logs', logField, measure));
        const expectedSpans = await withTemp(limit, (ctx) => reference(ctx, 'spans', spanField, measure));
        const logs = await withTemp(limit, (ctx) => aggregateLogs(ctx, { ...window, query: `service:${logService}`, groupBy: ['@group'], measure: { agg: measure, ...(measure === 'count' ? {} : { field: '@value' }) }, limit: 10 }));
        const spans = await withTemp(limit, (ctx) => aggregateSpans(ctx, { ...window, query: `service:${spanService}`, groupBy: ['@group'], measure: { agg: measure, ...(measure === 'count' ? {} : { field: '@duration' }) }, limit: 10, source: 'spans' }));
        expect({ total: logs.total, series: result(logs.series) }).toEqual(expectedLogs);
        expect({ total: null, series: result(spans.series) }).toEqual(expectedSpans);
        expect(logs.series).toHaveLength(10);
        expect(spans.series).toHaveLength(10);
        expect(logs.series[0]!.group['@group']).toBe(measure === 'count' ? '00000' : '00018');
        expect(spans.series[0]!.group['@group']).toBe(measure === 'count' ? '00000' : '00018');
        if (measure === 'count') {
          const logFallback = await withTemp(TEMP_LIMIT, (ctx) => aggregateLogs(ctx, { ...window, query: `service:${logService}`, groupBy: ['source'], limit: 10 }));
          const spanFallback = await withTemp(TEMP_LIMIT, (ctx) => aggregateSpans(ctx, { ...window, query: `service:${spanService}`, groupBy: ['env'], limit: 10, source: 'spans' }));
          expect({ total: logFallback.total, series: result(logFallback.series) }).toEqual(await withTemp(TEMP_LIMIT, (ctx) => reference(ctx, 'logs', logSource, 'count')));
          expect({ total: null, series: result(spanFallback.series) }).toEqual(await withTemp(TEMP_LIMIT, (ctx) => reference(ctx, 'spans', spanEnv, 'count')));
        }
      }

      const original = ops.ctx.db.execute.bind(ops.ctx.db);
      let started!: () => void, release!: () => void;
      const start = new Promise<void>((resolve) => { started = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let blocked = false;
      let shared: AbortSignal | undefined;
      const spy = vi.spyOn(ops.ctx.db, 'execute').mockImplementation((statement, ...rest) => {
        const text = queryText(statement);
        const raw = original(statement, ...rest);
        if (!blocked && text.includes('with cells as materialized') && !text.includes('select 2::int as kind')) {
          blocked = true;
          expect(dbTransaction()?.active ?? false).toBe(false);
          shared = dbScope()?.signal;
          started();
          return new Proxy(raw, { get(target, key) {
            if (key === 'then') return (...args: Parameters<typeof target.then>) => gate.then(() => target.then(...args));
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          } });
        }
        return raw;
      });
      try {
        const first = new AbortController(), second = new AbortController();
        const opts = { ...window, query: `service:${logService}`, groupBy: ['@group'], fresh: false, limit: 10 };
        const a = withDbLane('interactive', true, () => chartTimeout(ops.ctx, (ctx) => aggregateLogs(ctx, opts)), first.signal);
        await start;
        const b = withDbLane('interactive', true, () => chartTimeout(ops.ctx, (ctx) => aggregateLogs(ctx, opts)), second.signal);
        await Promise.resolve();
        first.abort();
        await expect(a).rejects.toMatchObject({ statusCode: 499 });
        expect(shared?.aborted).toBe(false);
        release();
        const survivor = await b;
        expect(survivor.total).toBe(GROUPS * BUCKETS);
        expect(survivor.series[0]!.group['@group']).toBe('00000');
        expect(survivor.series[0]!.points).toHaveLength(BUCKETS);
      } finally { release(); spy.mockRestore(); }
    } finally {
      await ops.ctx.db.execute(sql`delete from logs where service = ${logService}`);
      await ops.ctx.db.execute(sql`delete from spans where service = ${spanService}`);
      await ops.close();
    }
  }, 120_000);
});
