import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { eq, sql } from 'drizzle-orm';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createOpsvorn } from '../src/app';
import { openDatabase } from '../src/db/client';
import { coreOperation, dbScope, withDbLane, withDbTimeout } from '../src/db/lanes';
import { channels, escalationPolicies, escalationSteps, notifications, services } from '../src/db/schema';

const url = process.env.OPSVORN_TEST_POSTGRES_URL;
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

function poolSize(size: number): () => void {
  const old = process.env.OPSVORN_DB_POOL_MAX;
  process.env.OPSVORN_DB_POOL_MAX = String(size);
  return () => { if (old === undefined) delete process.env.OPSVORN_DB_POOL_MAX; else process.env.OPSVORN_DB_POOL_MAX = old; };
}

function cancelPackets(action: (n: number, socket: net.Socket, args: unknown[], original: typeof net.Socket.prototype.write) => boolean) {
  const original = net.Socket.prototype.write;
  let attempts = 0;
  const spy = vi.spyOn(net.Socket.prototype, 'write').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    const data = args[0];
    if (data instanceof Uint8Array && data.length >= 16 && Buffer.from(data).readInt32BE(0) === 16 && Buffer.from(data).readInt32BE(4) === 80877102) {
      attempts++;
      if (action(attempts, this, args, original)) return true;
    }
    return Reflect.apply(original, this, args) as boolean;
  } as typeof net.Socket.prototype.write);
  return { spy, count: () => attempts };
}

const activity = async (admin: pg.Client, marker: string) => (await admin.query<{ n: number; pid: number }>(
  "select count(*)::int as n, max(pid)::int as pid from pg_stat_activity where datname=current_database() and state='active' and query like $1", [`%${marker}%`],
)).rows[0]!;

describe('database cancellation', () => {
  it('starts thenables in lane, timeout and core scopes only when awaited', async () => {
    const calls: unknown[] = [];
    const lazy = (): PromiseLike<number> => ({ then(onfulfilled, onrejected) {
      calls.push({ lane: dbScope()?.lane, read: dbScope()?.read, timeout: dbScope()?.timeout });
      return Promise.resolve(1).then(onfulfilled, onrejected);
    } });
    const outer = withDbLane('background', true, () => withDbTimeout(321, lazy));
    expect(calls).toEqual([]);
    expect(await outer).toBe(1);
    expect(calls).toEqual([{ lane: 'background', read: true, timeout: 321 }]);
    expect(dbScope()).toBeUndefined();
    const core = coreOperation(lazy);
    expect(await withDbLane('intake', false, () => core())).toBe(1);
    expect(calls[1]).toEqual({ lane: 'core', read: false, timeout: undefined });
    expect(withDbLane('intake', false, () => dbScope()?.lane)).toBe('intake');
  });

  it.runIf(Boolean(url)).each([1700, 3000])('retries a 2 s PostgreSQL limit after a %i ms event-loop block', async (blocked) => {
    const restore = poolSize(3);
    let db: Awaited<ReturnType<typeof openDatabase>>;
    try { db = await openDatabase({ databaseUrl: url, dataDir: ':memory:', readTimeoutMs: 0 }); }
    finally { restore(); }
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const marker = `cancel-block-${randomUUID()}`;
    try {
      const began = Date.now();
      const first = withDbLane('interactive', true, () => withDbTimeout(2000, () => db.db.execute(sql`select pg_sleep(30) /* ${sql.raw(marker)} */`)));
      const failed = expect(first).rejects.toMatchObject({ cause: { statusCode: 503 } });
      await vi.waitFor(async () => expect((await activity(admin, marker)).n).toBe(1), { timeout: 5000, interval: 20 });
      let unblocked = 0;
      setTimeout(() => {
        const until = Date.now() + blocked;
        while (Date.now() < until) { /* intentionally block the event loop, not a database connection */ }
        unblocked = Date.now();
      }, Math.max(0, 1700 - (Date.now() - began)));
      await failed;
      expect(unblocked).toBeGreaterThan(0);
      expect(Date.now() - unblocked).toBeLessThan(5000);
      expect(Date.now() - began).toBeLessThan(12_000);
      await vi.waitFor(async () => expect((await activity(admin, marker)).n).toBe(0), { timeout: 5000, interval: 20 });
    } finally { await admin.end(); await db.close(); }
  }, 45_000);

  it.runIf(Boolean(url))('retries a lost cancel on a running query and never times out writes', async () => {
    const restore = poolSize(3);
    let db: Awaited<ReturnType<typeof openDatabase>>;
    try { db = await openDatabase({ databaseUrl: url, dataDir: ':memory:', readTimeoutMs: 0 }); }
    finally { restore(); }
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const marker = `cancel-retry-${randomUUID()}`;
    const packets = cancelPackets((n, socket) => { if (n !== 1) return false; socket.destroy(); return true; });
    try {
      const began = Date.now();
      const work = withDbLane('interactive', true, () => withDbTimeout(2000, () => db.db.execute(sql`select pg_sleep(30) /* ${sql.raw(marker)} */`)));
      const failed = expect(work).rejects.toMatchObject({ cause: { statusCode: 503 } });
      await vi.waitFor(async () => expect((await activity(admin, marker)).n).toBe(1), { timeout: 5000, interval: 20 });
      await failed;
      expect(packets.count()).toBeGreaterThanOrEqual(2);
      expect(Date.now() - began).toBeLessThan(12_000);
      await vi.waitFor(async () => expect((await activity(admin, marker)).n).toBe(0), { timeout: 5000, interval: 20 });
      const writes = withDbLane('intake', false, () => withDbTimeout(100, () => db.db.execute(sql`select pg_sleep(0.3)`)));
      await expect(writes).resolves.toBeDefined();
      expect(packets.count()).toBe(2);
    } finally { packets.spy.mockRestore(); await admin.end(); await db.close(); }
  }, 45_000);

  it.runIf(Boolean(url))('fences a late cancel before another query on the same physical PostgreSQL connection', async () => {
    const restore = poolSize(1);
    let db: Awaited<ReturnType<typeof openDatabase>>;
    try { db = await openDatabase({ databaseUrl: url, dataDir: ':memory:', readTimeoutMs: 0 }); }
    finally { restore(); }
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const marker = `cancel-natural-${randomUUID()}`;
    const channel = `cancel_natural_${randomUUID().replaceAll('-', '')}`;
    const packets = cancelPackets((_n, socket, args, original) => {
      setTimeout(() => { Reflect.apply(original, socket, args); }, 450);
      return true;
    });
    let notified = false;
    admin.on('notification', (n) => { if (n.channel === channel) notified = true; });
    try {
      await admin.query(`LISTEN ${channel}`);
      const initial = await withDbLane('interactive', true, () => db.db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`));
      const pid = initial.rows[0]!.pid;
      const first = withDbLane('interactive', true, () => withDbTimeout(2000, () => db.db.execute(sql`
        select pg_backend_pid() as pid, pg_sleep(2.1), pg_notify(${channel}, 'finished') /* ${sql.raw(marker)} */`)));
      const failed = expect(first).rejects.toMatchObject({ cause: { statusCode: 503 } });
      await vi.waitFor(async () => expect((await activity(admin, marker)).pid).toBe(pid), { timeout: 5000, interval: 20 });
      await failed;
      const next = await withDbLane('interactive', true, () => db.db.execute<{ pid: number; n: number }>(sql`select pg_backend_pid() as pid, 42 as n, pg_sleep(0.2)`));
      expect(next.rows[0]).toMatchObject({ pid, n: 42 });
      expect(notified).toBe(true);
      expect(packets.count()).toBe(1);
    } finally { packets.spy.mockRestore(); await admin.end(); await db.close(); }
  }, 30_000);

  it.runIf(Boolean(url))('pages when all connections are held and the first preemption cancel is lost', async () => {
    const restore = poolSize(4);
    let ops: Awaited<ReturnType<typeof createOpsvorn>>;
    try { ops = await createOpsvorn({ databaseUrl: url, dataDir: ':memory:', engine: false, logLevel: 'silent' }); }
    finally { restore(); }
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const packets = cancelPackets((n, socket) => { if (n !== 1) return false; socket.destroy(); return true; });
    const running: Array<Promise<unknown>> = [];
    const holds = [deferred(), deferred()];
    const charts = [new AbortController(), new AbortController()];
    const marker = `cancel-paging-${randomUUID()}`;
    const cookieOf = (raw: string | string[] | undefined) => (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='))!.split(';')[0]!;
    try {
      const setup = { name: 'Lane owner', email: 'lanes-owner@example.com', password: 'owner-password', orgName: 'Lanes' };
      let auth = await ops.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: setup });
      if (auth.statusCode === 409) auth = await ops.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: setup.email, password: setup.password } });
      expect(auth.statusCode).toBe(200);
      const cookie = cookieOf(auth.headers['set-cookie']);
      const [channel] = await ops.ctx.db.insert(channels).values({ name: `Cancel hook ${marker}`, type: 'webhook', config: { url: 'https://example.com/hook' } }).returning();
      const [policy] = await ops.ctx.db.insert(escalationPolicies).values({ name: `Cancel policy ${marker}`, repeat: 0 }).returning();
      await ops.ctx.db.insert(escalationSteps).values({ policyId: policy!.id, position: 0, delayMinutes: 0, targets: [{ type: 'channel', id: channel!.id }] });
      const [service] = await ops.ctx.db.insert(services).values({ name: `Cancel service ${marker}`, escalationPolicyId: policy!.id }).returning();
      const entered = [deferred(), deferred()];
      for (let i = 0; i < 2; i++) {
        const held = withDbLane('core', false, () => ops.ctx.db.transaction(async (tx) => {
          await tx.execute(sql`select pg_backend_pid()`);
          entered[i]!.resolve();
          await holds[i]!.promise;
        }));
        running.push(held);
      }
      await Promise.all(entered.map((e) => e.promise));
      for (let i = 0; i < 2; i++) {
        const chart = withDbLane('interactive', true, () => ops.ctx.db.execute(sql`select pg_sleep(30) /* ${sql.raw(`${marker}-${i}`)} */`), charts[i]!.signal);
        void chart.catch(() => undefined);
        running.push(chart);
      }
      await vi.waitFor(async () => expect((await activity(admin, marker)).n).toBe(2), { timeout: 5000, interval: 20 });
      const began = Date.now();
      const created = await ops.app.inject({ method: 'POST', url: '/api/v1/alerts', headers: { cookie }, payload: { serviceId: service!.id, summary: marker } });
      expect(created.statusCode).toBe(200);
      const alert = created.json() as { id: number };
      const queued = await ops.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
      expect(queued.some((n) => n.status === 'pending')).toBe(true);
      expect(Date.now() - began).toBeLessThan(12_000);
      expect(packets.count()).toBeGreaterThanOrEqual(2);
    } finally {
      for (const hold of holds) hold.resolve();
      for (const chart of charts) chart.abort();
      await Promise.allSettled(running);
      packets.spy.mockRestore();
      await admin.end();
      await ops.close();
    }
  }, 45_000);
});
