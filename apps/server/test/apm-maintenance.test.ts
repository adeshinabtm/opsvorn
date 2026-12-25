// PGlite table maintenance: autovacuum-style VACUUM/ANALYZE decisions for the traces tables.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/api/helpers';
import { maintainTraceTables, maintenancePlan } from '../src/telemetry/traces/maintenance';
import { writeSpans } from '../src/telemetry/traces/store';
import { bootApm, span, type Session } from './apm-fixtures';

let s: Session;
const ctx = () => s.opsvorn.ctx;

beforeAll(async () => {
  s = await bootApm();
});
afterAll(async () => {
  await s?.opsvorn.close();
});

describe('maintenance plan', () => {
  const t = { table: 'x', reltuples: 10_000, pages: 100, deadTuples: 0, insertedSinceVacuum: 0, modifiedSinceAnalyze: 0 };
  it('uses autovacuum thresholds', () => {
    expect(maintenancePlan(t)).toEqual({ vacuum: false, analyze: false });
    expect(maintenancePlan({ ...t, deadTuples: 2051 })).toMatchObject({ vacuum: true });
    expect(maintenancePlan({ ...t, deadTuples: 2050 })).toMatchObject({ vacuum: false });
    expect(maintenancePlan({ ...t, insertedSinceVacuum: 3001 })).toMatchObject({ vacuum: true });
    expect(maintenancePlan({ ...t, modifiedSinceAnalyze: 1051 })).toMatchObject({ analyze: true });
    expect(maintenancePlan({ ...t, modifiedSinceAnalyze: 1050 })).toMatchObject({ analyze: false });
    // Never analyzed: reltuples is -1 until the first VACUUM/ANALYZE.
    expect(maintenancePlan({ ...t, reltuples: -1, pages: 3 })).toMatchObject({ analyze: true });
    expect(maintenancePlan({ ...t, reltuples: -1, pages: 0 })).toEqual({ vacuum: false, analyze: false });
  });
});

describe('maintainTraceTables', () => {
  it('vacuums and analyzes tables only when they changed enough', async () => {
    if (ctx().dbKind !== 'pglite') {
      // Postgres runs autovacuum itself.
      expect(await maintainTraceTables(ctx())).toEqual({ vacuumed: [], analyzed: [] });
      return;
    }
    const startUs = (Date.now() - 30 * 60_000) * 1000;
    await writeSpans(
      ctx(),
      Array.from({ length: 1200 }, (_, i) => span({ service: 'maint', kind: 'server', startUs: startUs + i * 1000, attributes: { 'http.method': 'GET', 'http.route': '/m' } })),
    );
    const reltuples = async () =>
      Number(rows<{ n: number }>(await ctx().db.execute(sql`select reltuples::float8 as n from pg_class where oid = 'spans'::regclass`))[0]!.n);
    expect(await reltuples()).toBeLessThan(0);

    const first = await maintainTraceTables(ctx());
    expect(first.vacuumed).toContain('spans');
    expect(first.analyzed).toEqual(expect.arrayContaining(['spans', 'apm_stats', 'apm_services']));
    expect(await reltuples()).toBe(1200);
    const [stats] = rows<{ n: number }>(await ctx().db.execute(sql`select count(*)::int as n from pg_stats where tablename = 'spans' and attname = 'service'`));
    expect(Number(stats!.n)).toBe(1);

    expect(await maintainTraceTables(ctx())).toEqual({ vacuumed: [], analyzed: [] });

    await ctx().db.execute(sql`delete from spans where service = 'maint'`);
    const third = await maintainTraceTables(ctx());
    expect(third).toEqual({ vacuumed: ['spans'], analyzed: ['spans'] });
    expect(await reltuples()).toBe(0);
  });
});
