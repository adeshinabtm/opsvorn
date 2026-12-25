import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn } from '../src/app';
import { rows } from '../src/api/helpers';
import { autovacuum, vacuumAction } from '../src/engine/vacuum';

let opsvorn: Awaited<ReturnType<typeof createOpsvorn>>;

beforeAll(async () => {
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error' });
});

afterAll(async () => {
  await opsvorn?.close();
});

const deadTuples = async () =>
  Number(rows<{ dead: number }>(await opsvorn.ctx.db.execute(sql`select n_dead_tup::float8 as dead from pg_stat_user_tables where relname = 'vacuum_probe'`))[0]?.dead ?? 0);

describe('PGlite autovacuum', () => {
  it('uses the Postgres default thresholds', () => {
    expect(vacuumAction({ live: 1000, dead: 251, modified: 0, inserted: 0 })).toBe('vacuum');
    expect(vacuumAction({ live: 1000, dead: 200, modified: 0, inserted: 0 })).toBeNull();
    expect(vacuumAction({ live: 10_000, dead: 0, modified: 0, inserted: 3001 })).toBe('vacuum');
    expect(vacuumAction({ live: 1000, dead: 0, modified: 151, inserted: 0 })).toBe('analyze');
  });

  it('vacuums tables with dead rows and leaves the rest alone', async () => {
    const db = opsvorn.ctx.db;
    await db.execute(sql`create table vacuum_probe (id serial primary key, v text)`);
    await db.execute(sql`insert into vacuum_probe (v) select repeat('x', 100) from generate_series(1, 2000)`);
    await db.execute(sql`delete from vacuum_probe where id % 2 = 0`);
    // Table statistics are flushed at most once a second.
    for (let i = 0; i < 30 && (await deadTuples()) === 0; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await deadTuples()).toBe(1000);

    expect(await autovacuum(opsvorn.ctx)).toContain('vacuum_probe');
    expect(await deadTuples()).toBe(0);
    expect(await autovacuum(opsvorn.ctx)).not.toContain('vacuum_probe');
  });
});
