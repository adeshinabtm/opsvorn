import type pg from 'pg';
import { withDbLane, type DbLane } from '../db/lanes';
import { errorMessage } from '../lib/util';
import { expireTasks } from '../runner/tasks';
import { telemetryLoops, telemetryServices, type TelemetryService } from '../telemetry/runtime';
import { cleanupTick } from './cleanup';
import type { Ctx } from './context';
import { dispatchOnce, recoverStuckNotifications } from './dispatcher';
import { escalationTick } from './escalation';
import { heartbeatWatchdog } from './heartbeat';
import { expireSilentMonitors } from './ingest';
import { Scheduler } from './scheduler';
import { sloTick } from './slo';
import { autovacuum } from './vacuum';

interface Loop {
  name: string;
  intervalMs: number;
  firstDelayMs: number;
  leaderOnly: boolean;
  fn: () => Promise<unknown>;
  timer?: NodeJS.Timeout;
  running: Promise<void> | null;
  again: boolean;
}

/** Arbitrary constant identifying Opsvorn's leader lock in pg_advisory_lock's bigint key space. */
const LEADER_LOCK_KEY = 0x76_69_67_69_6c;
/** The leader confirms its lock this often. */
const CONFIRM_MS = 5_000;
/** Without a confirmation for this long, a leader stops acting as one. */
const LEASE_MS = 20_000;
/** A leader that has been silent this long loses its lock. Longer than the lease, so there are never two. */
const SILENT_MS = 30_000;
const DISPATCH_BATCH = 100;
const coreLoops = new Set(['leader', 'maintenance', 'runners', 'scheduler', 'heartbeat', 'silence', 'escalation', 'dispatcher']);

/**
 * Runs the background loops. With Postgres, several Opsvorn instances can share a database: they
 * elect a single leader through an advisory lock, and only the leader schedules checks, escalates
 * and sends notifications. Every instance serves the API and UI.
 */
export class Engine {
  readonly scheduler: Scheduler;
  private loops = new Map<string, Loop>();
  private services: TelemetryService[] = [];
  private stopped = true;
  private leader = false;
  private confirmedAt = 0;
  private leadingSince = new Date();
  private lockClient: pg.PoolClient | null = null;
  private log;

  constructor(
    private ctx: Ctx,
    private pool?: pg.Pool,
  ) {
    this.log = ctx.log.child('engine');
    this.scheduler = new Scheduler(ctx);
    ctx.wake = { dispatcher: () => this.trigger('dispatcher'), scheduler: () => this.trigger('scheduler') };
    ctx.isLeader = () => this.isLeader;
  }

  get isLeader(): boolean {
    return this.leader && (!this.pool || Date.now() - this.confirmedAt < LEASE_MS * this.ctx.config.tickScale);
  }

  get running(): boolean {
    return !this.stopped;
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await withDbLane('core', false, () => this.ctx.maintenance.refresh());
    await withDbLane('core', false, () => this.elect());
    const s = this.ctx.config.tickScale;
    this.add('leader', CONFIRM_MS, false, () => this.elect());
    this.add('maintenance', 30_000, false, () => this.ctx.maintenance.refresh());
    this.add('runners', 30_000, false, async () => {
      this.ctx.runners.expire();
      expireTasks(this.ctx);
    });
    this.add('scheduler', 1_000, true, () => this.scheduler.tick());
    this.add('heartbeat', 5_000, true, () => heartbeatWatchdog(this.ctx));
    this.add('silence', 30_000, true, () => expireSilentMonitors(this.ctx, this.leadingSince));
    this.add('escalation', 5_000, true, () => escalationTick(this.ctx));
    this.add('dispatcher', 2_000, true, async () => {
      if ((await dispatchOnce(this.ctx)) >= DISPATCH_BATCH) this.trigger('dispatcher');
    });
    this.add('slo', 60_000, true, () => sloTick(this.ctx));
    this.add('cleanup', 3_600_000, true, () => cleanupTick(this.ctx), Math.min(60_000 * s, 3_600_000));
    if (this.ctx.dbKind === 'pglite') this.add('autovacuum', 600_000, true, () => autovacuum(this.ctx), Math.min(120_000 * s, 600_000));
    for (const loop of telemetryLoops(this.ctx)) this.add(loop.name, loop.intervalMs, loop.leaderOnly, loop.fn, loop.firstDelayMs ?? 0);
    for (const service of telemetryServices(this.ctx)) {
      try {
        await service.start();
        this.services.push(service);
      } catch (err) {
        this.log.error(`${service.name} failed to start: ${errorMessage(err)}`);
      }
    }
    this.log.info(`engine started (${this.ctx.dbKind}${this.leader ? ', leader' : ', standby'})`);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const loop of this.loops.values()) clearTimeout(loop.timer);
    await Promise.allSettled([...this.loops.values()].map((l) => l.running));
    await Promise.allSettled(this.services.map((svc) => svc.stop()));
    this.services = [];
    await this.scheduler.stop();
    this.ctx.runners.close();
    this.loops.clear();
    const lock = this.lockClient;
    if (lock) {
      await lock.query('select pg_advisory_unlock($1::bigint)', [LEADER_LOCK_KEY]).catch(() => undefined);
      this.releaseLock(lock, false);
    }
    this.leader = false;
  }

  /** Gives the connection that holds the leader lock back to the pool, which discards it when it is broken. */
  private releaseLock(client: pg.PoolClient, broken: boolean): void {
    if (this.lockClient !== client) return;
    this.lockClient = null;
    this.leader = false;
    client.release(broken);
  }

  /** Runs a loop as soon as possible (coalescing with a run already in progress). */
  trigger(name: string): void {
    const loop = this.loops.get(name);
    if (!loop || this.stopped) return;
    if (loop.running) {
      loop.again = true;
      return;
    }
    this.schedule(loop, 0);
  }

  private add(name: string, baseMs: number, leaderOnly: boolean, fn: () => Promise<unknown>, firstDelayMs = 0): void {
    const loop: Loop = {
      name,
      intervalMs: Math.max(10, Math.round(baseMs * this.ctx.config.tickScale)),
      firstDelayMs,
      leaderOnly,
      fn,
      running: null,
      again: false,
    };
    this.loops.set(name, loop);
    this.schedule(loop, firstDelayMs);
  }

  private schedule(loop: Loop, delayMs: number): void {
    if (this.stopped) return;
    clearTimeout(loop.timer);
    loop.timer = setTimeout(() => void this.run(loop), delayMs);
  }

  private async run(loop: Loop): Promise<void> {
    if (this.stopped) return;
    if (loop.running) {
      loop.again = true;
      return;
    }
    if (loop.leaderOnly && !this.isLeader) {
      this.schedule(loop, loop.intervalMs);
      return;
    }
    const lane: DbLane = coreLoops.has(loop.name) ? 'core' : 'background';
    loop.running = withDbLane(lane, false, () => loop.fn()).then(
      () => undefined,
      (err) => this.log.error(`${loop.name} loop failed: ${errorMessage(err)}`),
    );
    await loop.running;
    loop.running = null;
    const again = loop.again;
    loop.again = false;
    this.schedule(loop, again ? 0 : loop.intervalMs);
  }

  private async elect(): Promise<void> {
    if (this.ctx.dbKind === 'pglite' || !this.pool) {
      if (!this.leader) {
        this.leader = true;
        this.leadingSince = new Date();
        await recoverStuckNotifications(this.ctx);
      }
      return;
    }
    try {
      if (!this.lockClient) {
        const client = await this.pool.connect();
        client.on('error', (err) => {
          if (this.lockClient === client) this.log.warn(`leader lock connection lost: ${errorMessage(err)}`);
          this.releaseLock(client, true);
        });
        this.lockClient = client;
      }
      if (this.leader) {
        await this.lockClient.query({ text: 'select 1', query_timeout: CONFIRM_MS * 2 } as pg.QueryConfig);
        this.confirmedAt = Date.now();
        return;
      }
      const res = await this.lockClient.query<{ ok: boolean }>({
        text: 'select pg_try_advisory_lock($1::bigint) as ok',
        values: [LEADER_LOCK_KEY],
        query_timeout: CONFIRM_MS * 2,
      } as pg.QueryConfig);
      if (!res.rows[0]?.ok) {
        await this.evictSilentLeader(this.lockClient);
        return;
      }
      this.leader = true;
      this.confirmedAt = Date.now();
      this.leadingSince = new Date();
      this.log.info('acquired leadership: running scheduler, escalations and notifications');
      await recoverStuckNotifications(this.ctx);
      for (const name of ['scheduler', 'escalation', 'dispatcher', 'heartbeat']) this.trigger(name);
    } catch (err) {
      this.log.warn(`leader election failed: ${errorMessage(err)}`);
      this.leader = false;
      if (this.lockClient) this.releaseLock(this.lockClient, true);
    }
  }

  /**
   * Postgres keeps the lock of a leader whose machine died or froze until it notices the broken connection, which can
   * take hours. The leader confirms every few seconds, so one that has gone silent can safely be disconnected.
   */
  private async evictSilentLeader(client: pg.PoolClient): Promise<void> {
    const { rows } = await client.query<{ pid: number }>(
      `select a.pid, pg_terminate_backend(a.pid)
         from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where l.locktype = 'advisory' and l.granted and l.objsubid = 1
          and l.database = (select oid from pg_database where datname = current_database())
          and (l.classid::bigint << 32) + l.objid::bigint = $1::bigint
          and a.state_change < clock_timestamp() - make_interval(secs => $2)`,
      [LEADER_LOCK_KEY, (SILENT_MS * this.ctx.config.tickScale) / 1000],
    );
    if (!rows.length) return;
    this.log.warn('the leader stopped answering: taking over');
    this.trigger('leader');
  }
}
