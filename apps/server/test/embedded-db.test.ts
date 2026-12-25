// The embedded database on its own thread behaves like the one in this thread.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase, pgErrorCode, type Database } from '../src/db/client';
import { settings } from '../src/db/schema';

const dataDir = mkdtempSync(path.join(tmpdir(), 'opsvorn-db-'));
let database: Database;

beforeAll(async () => {
  database = await openDatabase({ dataDir });
}, 60_000);
afterAll(async () => {
  await database.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const value = async (key: string) => (await database.db.select().from(settings).where(eq(settings.key, key)))[0]?.value;

describe('embedded database', () => {
  it('returns the types the rest of the server expects', async () => {
    const [row] = (
      await database.db.execute<Record<string, unknown>>(
        sql`select 1::int as i, 1.5::float8 as f, true as b, null as n, '{"a":[1]}'::jsonb as j, '\\x0102'::bytea as x, array['p','q'] as l, '2026-01-02T03:04:05Z'::timestamptz as t`,
      )
    ).rows;
    expect(row).toMatchObject({ i: 1, f: 1.5, b: true, n: null, j: { a: [1] }, l: ['p', 'q'], t: expect.stringMatching(/^2026-01-0/) });
    expect([...(row!.x as Uint8Array)]).toEqual([1, 2]);
  });

  it('keeps other queries out of a transaction and undoes it when it fails', async () => {
    const { db } = database;
    let other: Promise<unknown> | undefined;
    const failed = db.transaction(async (tx) => {
      await tx.insert(settings).values({ key: 'lost', value: 1 });
      other = db.insert(settings).values({ key: 'kept', value: 2 }).execute();
      await tx.transaction(async (inner) => {
        await inner.insert(settings).values({ key: 'nested', value: 3 });
      });
      throw new Error('changed my mind');
    });
    await expect(failed).rejects.toThrow('changed my mind');
    await other;
    expect([await value('lost'), await value('nested'), await value('kept')]).toEqual([undefined, undefined, 2]);
  });

  it('passes on database errors with their code', async () => {
    await database.db.insert(settings).values({ key: 'twice', value: 1 });
    const again = await database.db.insert(settings).values({ key: 'twice', value: 1 }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(pgErrorCode(again)).toBe('23505');
  });

  it('leaves this thread free during a slow query', async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    await database.db.execute(sql`select pg_sleep(0.3)`);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(10);
  });

  it('finds its data again after closing', async () => {
    await database.close();
    await expect(value('kept')).rejects.toThrow();
    database = await openDatabase({ dataDir });
    expect(await value('kept')).toBe(2);
  });
});
