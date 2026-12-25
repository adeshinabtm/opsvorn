// Which instance leads when several share one PostgreSQL. Skipped unless OPSVORN_DBM_PG_URL points at a server where
// that user may create databases (see dbm-pg.test.ts).
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';

const ADMIN = process.env.OPSVORN_DBM_PG_URL;
const name = `opsvorn_leader_${process.pid}`;
const LOCK = 0x76_69_67_69_6c;

const inDatabase = (database: string): string => {
  const url = new URL(ADMIN!.replace(/^postgres:\/\/\//, 'postgres://placeholder/'));
  url.pathname = `/${database}`;
  return url.toString().replace('postgres://placeholder/', 'postgres:///');
};

async function until(what: string, test: () => boolean, ms = 10_000): Promise<number> {
  const start = Date.now();
  while (!test()) {
    if (Date.now() - start > ms) throw new Error(`waited ${ms} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return Date.now() - start;
}

describe.skipIf(!ADMIN)('Several instances on one PostgreSQL', () => {
  const running: Opsvorn[] = [];
  const start = async () => {
    const o = await createOpsvorn({ databaseUrl: inDatabase(name), baseUrl: 'http://opsvorn.test', secret: 'leader-test', logLevel: 'silent', tickScale: 0.1 });
    await o.start();
    running.push(o);
    return o;
  };

  beforeAll(async () => {
    const admin = new pg.Client(ADMIN!);
    await admin.connect();
    await admin.query(`create database ${name}`);
    await admin.end();
  });

  afterAll(async () => {
    for (const o of running) await o.close();
    const admin = new pg.Client(ADMIN!);
    await admin.connect();
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
  });

  it('has one leader, and another takes over when it stops', async () => {
    const first = await start();
    const second = await start();
    expect(first.ctx.isLeader()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect([first.ctx.isLeader(), second.ctx.isLeader()]).toEqual([true, false]);

    running.splice(0, 1);
    await first.close();
    await until('the second to lead', () => second.ctx.isLeader());
  });

  it('takes the lock from a leader that has gone silent, but not from one that answers', async () => {
    await running.pop()!.close();
    const dead = new pg.Client(inDatabase(name));
    let disconnected = false;
    dead.on('error', () => (disconnected = true));
    dead.on('end', () => (disconnected = true));
    await dead.connect();
    await dead.query('select pg_advisory_lock($1::bigint)', [LOCK]);
    const alive = setInterval(() => void dead.query('select 1').catch(() => undefined), 200);

    const standby = await start();
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect([standby.ctx.isLeader(), disconnected]).toEqual([false, false]);

    clearInterval(alive);
    const waited = await until('the standby to lead', () => standby.ctx.isLeader());
    expect(waited).toBeGreaterThan(2000);
    expect(disconnected).toBe(true);
  });

  it('keeps running and leads again after PostgreSQL drops all connections', async () => {
    const { ctx } = running[0]!;
    const interrupted = ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select 1`);
      const admin = new pg.Client(ADMIN!);
      await admin.connect();
      const { rowCount } = await admin.query('select pg_terminate_backend(pid) from pg_stat_activity where datname = $1', [name]);
      await admin.end();
      expect(rowCount).toBeGreaterThan(1);
      await until('the leader lock to be gone', () => !ctx.isLeader());
      await tx.execute(sql`select 1`);
    });
    await expect(interrupted).rejects.toThrow();
    expect((await ctx.db.execute(sql`select 1 as ok`)).rows).toEqual([{ ok: 1 }]);
    await until('it to lead again', () => ctx.isLeader());
  });
});
