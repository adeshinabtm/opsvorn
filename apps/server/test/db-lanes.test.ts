import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { createOpsvorn } from '../src/app';
import { openDatabase } from '../src/db/client';
import { DbTiming, LaneGate, PriorityLock, QueryAbortedError, readStatement, withDbLane } from '../src/db/lanes';
import { alerts, channels, escalationPolicies, escalationSteps, monitors, notifications, services } from '../src/db/schema';
import { receiveHeartbeat } from '../src/engine/heartbeat';
import { ingestResult } from '../src/engine/ingest';
import { requestLane } from '../src/lib/request-scope';
import { setTelemetryQueryOverride } from '../src/telemetry/query';

const url = process.env.OPSVORN_TEST_POSTGRES_URL;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};

describe('database lane guarantees', () => {
  it.runIf(Boolean(url))('treats an empty PostgreSQL pool setting as the default', async () => {
    const old = process.env.OPSVORN_DB_POOL_MAX;
    process.env.OPSVORN_DB_POOL_MAX = ' ';
    try {
      const db = await openDatabase({ databaseUrl: url, dataDir: ':memory:' });
      try { expect(db.pool?.options.max).toBe(10); }
      finally { await db.close(); }
    } finally { if (old === undefined) delete process.env.OPSVORN_DB_POOL_MAX; else process.env.OPSVORN_DB_POOL_MAX = old; }
  });

  it('counts overlapping query and connection waits only once', () => {
    const timing = new DbTiming();
    timing.query(100, 200);
    timing.query(150, 250);
    timing.wait(180, 220);
    timing.wait(210, 230);
    expect(timing.result()).toEqual({ queryMs: 100, waitMs: 50 });
  });

  it('recognizes reads with comments but never treats a data-changing CTE as a read', () => {
    expect(readStatement('/* set, insert */ select 1 -- update')).toBe(true);
    expect(readStatement('with changed as (insert into t values (1) returning *) select * from changed')).toBe(false);
    expect(readStatement("select 'delete'")).toBe(true);
  });

  it('defaults to interactive and keeps writes, paging and intake in their own lanes', () => {
    expect(requestLane('GET', '/api/v1/dashboards')).toEqual({ lane: 'interactive', read: true });
    expect(requestLane('POST', '/api/v1/telemetry/query')).toEqual({ lane: 'interactive', read: true });
    expect(requestLane('POST', '/api/v1/explorer/query')).toEqual({ lane: 'interactive', read: true });
    expect(requestLane('POST', '/api/v1/alerts')).toEqual({ lane: 'core', read: false });
    expect(requestLane('GET', '/api/v1/alerts')).toEqual({ lane: 'core', read: true });
    expect(requestLane('POST', '/_opsvorn/assignment')).toEqual({ lane: 'core', read: false });
    expect(requestLane('GET', '/api/v1/health')).toEqual({ lane: 'core', read: true });
    expect(requestLane('POST', '/api/v1/monitors')).toEqual({ lane: 'core', read: false });
    expect(requestLane('POST', '/api/v1/monitors/example/resume')).toEqual({ lane: 'core', read: false });
    expect(requestLane('POST', '/api/v1/monitors/test')).toEqual({ lane: 'interactive', read: true });
    expect(requestLane('POST', '/v1/logs')).toEqual({ lane: 'intake', read: false });
    expect(requestLane('POST', '/rum/v1/replay')).toEqual({ lane: 'intake', read: false });
    expect(requestLane('POST', '/profiling/v1/input')).toEqual({ lane: 'intake', read: false });
    expect(requestLane('POST', '/v1/profiles')).toEqual({ lane: 'intake', read: false });
    expect(requestLane('POST', '/api/v1/metrics/query')).toEqual({ lane: 'interactive', read: true });
    expect(requestLane('GET', '/api/v1/hb/example')).toEqual({ lane: 'core', read: false });
    expect(requestLane('GET', '/api/v1/integrations/example/events')).toEqual({ lane: 'core', read: false });
    expect(requestLane('GET', '/api/v1/public/status-pages/example/view')).toEqual({ lane: 'interactive', read: false });
  });

  it('keeps intake and background shares without canceling either for a higher waiter', async () => {
    const gate = new LaneGate(8);
    const leader = await gate.acquire('core');
    const interactive = await Promise.all(Array.from({ length: 4 }, () => gate.acquire('interactive')));
    const intake = await gate.acquire('intake');
    const monitor = gate.acquire('background');
    await expect(monitor).resolves.toBeDefined();
    const running = await monitor;
    const cancel = vi.fn();
    gate.query(running, true, cancel);
    const another = gate.acquire('interactive');
    const queued = gate.acquire('intake');
    await delay(300);
    expect(cancel).not.toHaveBeenCalled();
    gate.release(intake);
    const second = await queued;
    gate.release(second);
    for (const slot of interactive) gate.release(slot);
    gate.release(await another);
    gate.release(running);
    gate.release(leader);
  });

  it.each([{ max: 8, charts: 4 }, { max: 10, charts: 6 }])('serves monitors behind $charts queued charts with pool $max', async ({ max, charts }) => {
    const gate = new LaneGate(max);
    const leader = await gate.acquire('core');
    const chartSlots = await Promise.all(Array.from({ length: charts }, () => gate.acquire('interactive')));
    const queued = Array.from({ length: 24 }, () => new AbortController());
    const chartWaiters = queued.map((controller) => gate.acquire('interactive', controller.signal));
    const settled = Promise.allSettled(chartWaiters);
    let monitor: Awaited<ReturnType<LaneGate['acquire']>> | undefined;
    try {
      monitor = await Promise.race([gate.acquire('background'), delay(500).then(() => undefined)]);
      expect(monitor).toBeDefined();
      expect(chartSlots.every((slot) => slot.lane === 'interactive')).toBe(true);
    } finally {
      for (const controller of queued) controller.abort();
      await settled;
      if (monitor) gate.release(monitor);
      for (const slot of chartSlots) gate.release(slot);
      gate.release(leader);
    }
  });

  it.each([{ max: 8 }, { max: 10 }])('serves interactive reads behind 12 intake senders with pool $max', async ({ max }) => {
    const gate = new LaneGate(max);
    const leader = await gate.acquire('core');
    const senders = await Promise.all(Array.from({ length: 3 }, () => gate.acquire('intake')));
    const queued = Array.from({ length: 12 }, () => new AbortController());
    const intakeWaiters = queued.map((controller) => gate.acquire('intake', controller.signal));
    const settled = Promise.allSettled(intakeWaiters);
    let reader: Awaited<ReturnType<LaneGate['acquire']>> | undefined;
    try {
      reader = await Promise.race([gate.acquire('interactive'), delay(500).then(() => undefined)]);
      expect(reader).toBeDefined();
    } finally {
      for (const controller of queued) controller.abort();
      await settled;
      if (reader) gate.release(reader);
      for (const slot of senders) gate.release(slot);
      gate.release(leader);
    }
  });

  it.each([{ max: 8, charts: 4 }, { max: 10, charts: 6 }])('drains a queued monitor when a full chart lane cannot use the freed slot in pool $max', async ({ max, charts }) => {
    const gate = new LaneGate(max);
    const leader = await gate.acquire('core');
    const interactive = await Promise.all(Array.from({ length: charts }, () => gate.acquire('interactive')));
    const intake = await gate.acquire('intake');
    const background = await gate.acquire('background');
    const queued = Array.from({ length: 24 }, () => new AbortController());
    const chartWaiters = queued.map((controller) => gate.acquire('interactive', controller.signal));
    const monitor = gate.acquire('background');
    let held: Awaited<ReturnType<LaneGate['acquire']>> | undefined;
    try {
      gate.release(background);
      held = await Promise.race([monitor, delay(500).then(() => undefined)]);
      expect(held).toBeDefined();
    } finally {
      for (const controller of queued) controller.abort();
      await Promise.allSettled(chartWaiters);
      if (held) gate.release(held);
      for (const slot of interactive) gate.release(slot);
      gate.release(intake); gate.release(leader);
    }
  });

  it.each([{ max: 8, charts: 1, background: 2 }, { max: 10, charts: 2, background: 3 }])('drains a queued reader when a full intake lane cannot use the freed slot in pool $max', async ({ max, charts, background }) => {
    const gate = new LaneGate(max);
    const leader = await gate.acquire('core');
    const intake = await Promise.all(Array.from({ length: 3 }, () => gate.acquire('intake')));
    const interactive = await Promise.all(Array.from({ length: charts }, () => gate.acquire('interactive')));
    const monitors = await Promise.all(Array.from({ length: background }, () => gate.acquire('background')));
    const queued = Array.from({ length: 12 }, () => new AbortController());
    const intakeWaiters = queued.map((controller) => gate.acquire('intake', controller.signal));
    const reader = gate.acquire('interactive');
    let held: Awaited<ReturnType<LaneGate['acquire']>> | undefined;
    try {
      gate.release(monitors[0]!);
      held = await Promise.race([reader, delay(500).then(() => undefined)]);
      expect(held).toBeDefined();
    } finally {
      for (const controller of queued) controller.abort();
      await Promise.allSettled(intakeWaiters);
      if (held) gate.release(held);
      for (const slot of intake) gate.release(slot);
      for (const slot of interactive) gate.release(slot);
      for (const slot of monitors.slice(1)) gate.release(slot);
      gate.release(leader);
    }
  });

  it('preserves FIFO for queued work of the same lane', async () => {
    const gate = new LaneGate(8);
    const leader = await gate.acquire('core');
    const interactive = await Promise.all(Array.from({ length: 4 }, () => gate.acquire('interactive')));
    const order: number[] = [];
    const first = gate.acquire('interactive').then((slot) => { order.push(1); return slot; });
    const second = gate.acquire('interactive').then((slot) => { order.push(2); return slot; });
    gate.release(interactive[0]!);
    const a = await first;
    expect(order).toEqual([1]);
    gate.release(a);
    const b = await second;
    expect(order).toEqual([1, 2]);
    gate.release(b);
    for (const slot of interactive.slice(1)) gate.release(slot);
    gate.release(leader);
  });

  it('only preempts an interactive read after core has had no physical connection for a full second', async () => {
    const gate = new LaneGate(3);
    const leader = await gate.acquire('core');
    const read = await gate.acquire('interactive');
    const cancel = vi.fn();
    gate.query(read, true, cancel);
    const page = await gate.acquire('core');
    expect(cancel).not.toHaveBeenCalled();
    const second = gate.acquire('core');
    await delay(700);
    expect(cancel).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1), { timeout: 1000, interval: 25 });
    expect(cancel).toHaveBeenCalledTimes(1);
    gate.release(read);
    const held = await second;
    gate.release(held); gate.release(page); gate.release(leader);
  });

  it('does not cancel when a core connection frees before the full second', async () => {
    const gate = new LaneGate(3);
    const leader = await gate.acquire('core');
    const read = await gate.acquire('interactive');
    const cancel = vi.fn();
    gate.query(read, true, cancel);
    const page = await gate.acquire('core');
    const second = gate.acquire('core');
    await delay(500);
    expect(cancel).not.toHaveBeenCalled();
    gate.release(page);
    const held = await second;
    await delay(600);
    expect(cancel).not.toHaveBeenCalled();
    gate.release(read); gate.release(held); gate.release(leader);
  });

  it('preempts only one interactive read at a time while core requests wait', async () => {
    const gate = new LaneGate(4);
    const leader = await gate.acquire('core');
    const page = await gate.acquire('core');
    const first = await gate.acquire('interactive');
    const second = await gate.acquire('interactive');
    const cancelFirst = vi.fn();
    const cancelSecond = vi.fn();
    gate.query(first, true, cancelFirst);
    gate.query(second, true, cancelSecond);
    const a = gate.acquire('core');
    const b = gate.acquire('core');
    await vi.waitFor(() => expect(cancelFirst).toHaveBeenCalledTimes(1), { timeout: 1500, interval: 25 });
    expect(cancelSecond).not.toHaveBeenCalled();
    gate.release(first);
    const heldA = await a;
    await vi.waitFor(() => expect(cancelSecond).toHaveBeenCalledTimes(1), { timeout: 1500, interval: 25 });
    gate.release(second);
    const heldB = await b;
    gate.release(heldA); gate.release(heldB); gate.release(page); gate.release(leader);
  });

  it('preempts another interactive read if the first did not end after two seconds', async () => {
    const gate = new LaneGate(4);
    const leader = await gate.acquire('core');
    const page = await gate.acquire('core');
    const first = await gate.acquire('interactive');
    const second = await gate.acquire('interactive');
    const firstCancel = vi.fn(), secondCancel = vi.fn();
    gate.query(first, true, firstCancel);
    gate.query(second, true, secondCancel);
    const core = gate.acquire('core');
    await vi.waitFor(() => expect(firstCancel).toHaveBeenCalledTimes(1), { timeout: 1500, interval: 25 });
    await delay(1700);
    expect(secondCancel).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(secondCancel).toHaveBeenCalledTimes(1), { timeout: 700, interval: 25 });
    gate.release(second);
    const held = await core;
    gate.release(held); gate.release(first); gate.release(page); gate.release(leader);
  });

  it('does not cancel after the only queued core request leaves', async () => {
    const gate = new LaneGate(3);
    const leader = await gate.acquire('core');
    const read = await gate.acquire('interactive');
    const cancel = vi.fn();
    gate.query(read, true, cancel);
    const page = await gate.acquire('core');
    const controller = new AbortController();
    const queued = gate.acquire('core', controller.signal);
    const failed = expect(queued).rejects.toBeInstanceOf(QueryAbortedError);
    await delay(200);
    controller.abort();
    await failed;
    await delay(900);
    expect(cancel).not.toHaveBeenCalled();
    gate.release(read); gate.release(page); gate.release(leader);
  });

  it('does not cancel queued interactive work if core can take its reserved connection', async () => {
    const gate = new LaneGate(8);
    const leader = await gate.acquire('core');
    const interactive = await Promise.all(Array.from({ length: 4 }, () => gate.acquire('interactive')));
    const cancel = vi.fn();
    for (const slot of interactive) gate.query(slot, true, cancel);
    const queued = gate.acquire('interactive');
    const core = await gate.acquire('core');
    expect(cancel).not.toHaveBeenCalled();
    gate.release(core);
    gate.release(interactive[0]!);
    const next = await queued;
    gate.release(next);
    for (const slot of interactive.slice(1)) gate.release(slot);
    gate.release(leader);
  });

  it('keeps three viewers running without 503s during short core work', async () => {
    const gate = new LaneGate(8);
    const leader = await gate.acquire('core');
    const charts = await Promise.all(Array.from({ length: 4 }, () => gate.acquire('interactive')));
    const intake = await gate.acquire('intake');
    const background = await gate.acquire('background');
    const cancel = vi.fn();
    for (const slot of charts) gate.query(slot, true, cancel);
    const queued = Array.from({ length: 24 }, () => new AbortController());
    const waiters = queued.map((controller) => gate.acquire('interactive', controller.signal));
    const settled = Promise.allSettled(waiters);
    try {
      for (let i = 0; i < 12; i++) {
        const core = await gate.acquire('core');
        const next = gate.acquire('core');
        await delay(25);
        gate.release(core);
        const held = await next;
        await delay(25);
        gate.release(held);
      }
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      for (const controller of queued) controller.abort();
      await settled;
      for (const slot of charts) gate.release(slot);
      gate.release(intake); gate.release(background); gate.release(leader);
    }
  });

  it('removes queued reads when their viewer disconnects', async () => {
    const gate = new LaneGate(3);
    const leader = await gate.acquire('core');
    const active = await gate.acquire('interactive');
    const controller = new AbortController();
    const queued = gate.acquire('interactive', controller.signal);
    const failed = expect(queued).rejects.toBeInstanceOf(QueryAbortedError);
    controller.abort();
    await failed;
    gate.release(active);
    const next = await gate.acquire('interactive');
    gate.release(next); gate.release(leader);
  });

  it('runs embedded core first and removes queued aborted reads', async () => {
    const lock = new PriorityLock();
    const running = deferred();
    const entered = deferred();
    const active = lock.run(async () => { entered.resolve(); await running.promise; }, 'interactive');
    await entered.promise;
    const order: string[] = [];
    const background = lock.run(async () => { order.push('background'); }, 'background');
    const interactive = lock.run(async () => { order.push('interactive'); }, 'interactive');
    const abort = new AbortController();
    const queued = lock.run(async () => { order.push('aborted'); }, 'interactive', abort.signal);
    const failed = expect(queued).rejects.toBeInstanceOf(QueryAbortedError);
    const core = lock.run(async () => { order.push('core'); }, 'core');
    abort.abort();
    await failed;
    running.resolve();
    await Promise.all([active, background, interactive, core]);
    expect(order).toEqual(['core', 'interactive', 'background']);
  });
});

it.runIf(Boolean(url)).each([3, 8, 10])('keeps paging, checks and heartbeats under two seconds with pool %i', async (max) => {
  const old = process.env.OPSVORN_DB_POOL_MAX;
  process.env.OPSVORN_DB_POOL_MAX = String(max);
  let ops: Awaited<ReturnType<typeof createOpsvorn>>;
  try { ops = await createOpsvorn({ databaseUrl: url, dataDir: ':memory:', engine: false, logLevel: 'silent' }); }
  finally { if (old === undefined) delete process.env.OPSVORN_DB_POOL_MAX; else process.env.OPSVORN_DB_POOL_MAX = old; }
  const running: Array<Promise<unknown>> = [];
  const stop = deferred();
  const held = deferred();
  const cookieOf = (raw: string | string[] | undefined) => (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='))!.split(';')[0]!;
  try {
    const setup = { name: 'Lane owner', email: 'lanes-owner@example.com', password: 'owner-password', orgName: 'Lanes' };
    let auth = await ops.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: setup });
    if (auth.statusCode === 409) auth = await ops.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: setup.email, password: setup.password } });
    expect(auth.statusCode).toBe(200);
    const cookie = cookieOf(auth.headers['set-cookie']);
    const [channel] = await ops.ctx.db.insert(channels).values({ name: `Lane hook ${max}`, type: 'webhook', config: { url: 'https://example.com/hook' } }).returning();
    const [policy] = await ops.ctx.db.insert(escalationPolicies).values({ name: `Lane policy ${max}`, repeat: 0 }).returning();
    await ops.ctx.db.insert(escalationSteps).values({ policyId: policy!.id, position: 0, delayMinutes: 0, targets: [{ type: 'channel', id: channel!.id }] });
    const [service] = await ops.ctx.db.insert(services).values({ name: `Lane service ${max}`, escalationPolicyId: policy!.id }).returning();
    const [check] = await ops.ctx.db.insert(monitors).values({ name: `Lane check ${max}`, type: 'http', locations: ['local'], failureThreshold: 1 }).returning();
    const token = `lanes-heartbeat-${max}-${randomUUID()}`;
    await ops.ctx.db.insert(monitors).values({ name: `Lane heartbeat ${max}`, type: 'heartbeat', locations: [], heartbeatToken: token, failureThreshold: 1 });
    const leader = withDbLane('core', false, () => ops.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_backend_pid()`);
      held.resolve();
      await stop.promise;
    }));
    running.push(leader);
    await held.promise;
    const admin = new pg.Client({ connectionString: url });
    await admin.connect();
    const slow = (lane: 'interactive' | 'background' | 'intake', marker: string) => {
      const work = withDbLane(lane, lane !== 'intake', async () => { await ops.ctx.db.execute(sql`select pg_sleep(3) /* ${sql.raw(marker)} */`); });
      void work.catch(() => undefined);
      return work;
    };
    const background = max >= 8 ? [slow('background', 'lanes-background')] : [];
    const intake = max >= 8 ? [slow('intake', 'lanes-intake')] : [];
    running.push(...background, ...intake);
    const charts = Array.from({ length: max === 10 ? 6 : max === 8 ? 4 : 1 }, (_, i) => slow('interactive', `lanes-chart-${i}`));
    running.push(...charts);
    try {
      await vi.waitFor(async () => {
        const r = await admin.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname=current_database() and state='active' and query like 'select pg_sleep%' and query like '%lanes-%'");
        expect(r.rows[0]!.n).toBe(max === 10 ? 8 : max === 8 ? 6 : 1);
      }, { timeout: 1500, interval: 25 });
      const began = Date.now();
      const created = await ops.app.inject({ method: 'POST', url: '/api/v1/alerts', headers: { cookie }, payload: { serviceId: service!.id, summary: `Lane alert ${max}` } });
      expect(created.statusCode).toBe(200);
      const alert = created.json() as { id: number };
      const list = await ops.app.inject({ method: 'GET', url: '/api/v1/alerts', headers: { cookie } });
      expect(list.statusCode).toBe(200);
      const queued = await ops.ctx.db.select().from(notifications).where(eq(notifications.alertId, alert.id));
      expect(queued.some((n) => n.status === 'pending')).toBe(true);
      const ack = await ops.app.inject({ method: 'POST', url: `/api/v1/alerts/${alert.id}/ack`, headers: { cookie } });
      expect(ack.statusCode).toBe(200);
      const resolved = await ops.app.inject({ method: 'POST', url: `/api/v1/alerts/${alert.id}/resolve`, headers: { cookie } });
      expect(resolved.statusCode).toBe(200);
      await ingestResult(ops.ctx, { monitorId: check!.id, locationId: 'local', outcome: { status: 'up', latencyMs: 1, message: 'ok' } });
      expect(await receiveHeartbeat(ops.ctx, token, 'success')).toMatchObject({ paused: false });
      expect(Date.now() - began).toBeLessThan(2000);
      expect((await ops.ctx.db.select().from(alerts).where(eq(alerts.id, alert.id)))[0]!.status).toBe('resolved');
    } finally {
      stop.resolve();
      const settled = await Promise.allSettled(running);
      for (const result of settled) if (result.status === 'rejected') expect(result.reason).toMatchObject({ cause: { statusCode: 503 } });
      await admin.end();
    }
  } finally { await ops.close(); }
}, 30_000);

it.runIf(Boolean(url))('cancels a PostgreSQL read on disconnect and never reuses another transaction client', async () => {
  const ops = await createOpsvorn({ databaseUrl: url, dataDir: ':memory:', engine: false, logLevel: 'silent' });
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    const setup = { name: 'Lane owner', email: 'lanes-owner@example.com', password: 'owner-password', orgName: 'Lanes' };
    let auth = await ops.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: setup });
    if (auth.statusCode === 409) auth = await ops.app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: setup.email, password: setup.password } });
    expect(auth.statusCode).toBe(200);
    const raw = auth.headers['set-cookie'];
    const cookie = (Array.isArray(raw) ? raw : [raw]).find((c) => c?.startsWith('opsvorn_session='))!.split(';')[0]!;
    const a = new AbortController();
    const slow = withDbLane('interactive', true, async () => { await ops.ctx.db.execute(sql`select pg_sleep(4) /* lanes-disconnect */`); }, a.signal);
    const failed = expect(slow).rejects.toMatchObject({ cause: { statusCode: 499 } });
    await vi.waitFor(async () => {
      const r = await admin.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname=current_database() and state='active' and query like 'select pg_sleep%' and query like '%lanes-disconnect%'");
      expect(r.rows[0]!.n).toBe(1);
    }, { timeout: 1500, interval: 25 });
    const directAt = Date.now();
    a.abort();
    await failed;
    expect(Date.now() - directAt).toBeLessThan(2000);
    await vi.waitFor(async () => {
      const r = await admin.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname=current_database() and state='active' and query like 'select pg_sleep%' and query like '%lanes-disconnect%'");
      expect(r.rows[0]!.n).toBe(0);
    }, { timeout: 1500, interval: 25 });

    const origin = await ops.app.listen({ host: '127.0.0.1', port: 0 });
    setTelemetryQueryOverride(async (ctx) => {
      await ctx.db.execute(sql`select pg_sleep(4) /* lanes-http-disconnect */`);
      return { series: [], warnings: [] };
    });
    const browser = new AbortController();
    const request = fetch(`${origin}/api/v1/telemetry/query`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, signal: browser.signal,
      body: JSON.stringify({ queries: [{ name: 'a', source: 'logs', query: '' }], from: Date.now() - 60_000, to: Date.now() }),
    });
    const disconnected = expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(async () => {
      const r = await admin.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname=current_database() and state='active' and query like 'select pg_sleep%' and query like '%lanes-http-disconnect%'");
      expect(r.rows[0]!.n).toBe(1);
    }, { timeout: 1500, interval: 25 });
    const at = Date.now();
    browser.abort();
    await disconnected;
    await vi.waitFor(async () => {
      const r = await admin.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname=current_database() and state='active' and query like 'select pg_sleep%' and query like '%lanes-http-disconnect%'");
      expect(r.rows[0]!.n).toBe(0);
    }, { timeout: 1500, interval: 25 });
    expect(Date.now() - at).toBeLessThan(2000);
    setTelemetryQueryOverride(null);

    await ops.ctx.db.execute(sql`create table if not exists lane_independence(id int primary key)`);
    await ops.ctx.db.execute(sql`truncate lane_independence`);
    const bHeld = deferred(), aDone = deferred(), bDone = deferred();
    let follow: Promise<unknown> | undefined;
    const first = ops.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`insert into lane_independence values (1)`);
      follow = new Promise<void>((resolve, reject) => { aDone.promise.then(() => ops.ctx.db.transaction(async (other) => {
        await other.execute(sql`insert into lane_independence values (2)`);
      }).then(resolve, reject)); });
    });
    await first;
    const second = ops.ctx.db.transaction(async (tx) => {
      await tx.execute(sql`insert into lane_independence values (3)`);
      bHeld.resolve();
      await bDone.promise;
      throw new Error('rollback');
    });
    const secondFailed = expect(second).rejects.toThrow('rollback');
    await bHeld.promise;
    aDone.resolve();
    await follow;
    bDone.resolve();
    await secondFailed;
    const values = await ops.ctx.db.execute<{ id: number }>(sql`select id from lane_independence order by id`);
    expect(values.rows).toEqual([{ id: 1 }, { id: 2 }]);
    await ops.ctx.db.execute(sql`drop table lane_independence`);
  } finally { setTelemetryQueryOverride(null); await admin.end(); await ops.close(); }
}, 30_000);
