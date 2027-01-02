import { and, asc, eq, isNull, lte, ne, or } from 'drizzle-orm';
import { runCheck } from '../checks';
import { monitors } from '../db/schema';
import { errorMessage } from '../lib/util';
import { isTelemetryMonitorType } from '../shared/monitorquery';
import type { MonitorType } from '../shared/types';
import type { Ctx } from './context';
import { ingestResult, monitorLocations, type Monitor } from './ingest';
import { Semaphore } from './pool';
import { QueryMonitorRunner } from './querymonitor';

/**
 * Picks up due monitors, runs local checks in a bounded pool, hands private-location work to runners
 * and evaluates telemetry (query) monitors.
 */
export class Scheduler {
  readonly queries: QueryMonitorRunner;
  private pool: Semaphore;
  private browserPool: Semaphore;
  private mobilePool: Semaphore;
  private inflight = new Set<string>();
  private ingesting = new Set<Promise<void>>();
  private stopped = false;

  constructor(private ctx: Ctx) {
    this.pool = new Semaphore(Math.max(1, ctx.config.maxConcurrentChecks));
    this.browserPool = new Semaphore(Math.max(1, ctx.config.maxConcurrentBrowsers));
    this.mobilePool = new Semaphore(Math.max(1, Math.min(ctx.config.maxConcurrentBrowsers, 2)));
    this.queries = new QueryMonitorRunner(ctx);
  }

  get stats() {
    const q = this.queries.stats;
    return {
      running: this.pool.running + this.browserPool.running + this.mobilePool.running + q.running,
      waiting: this.pool.waiting + this.browserPool.waiting + this.mobilePool.waiting + q.waiting,
      browsersRunning: this.browserPool.running,
      mobileRunning: this.mobilePool.running,
    };
  }

  async tick(): Promise<void> {
    const now = new Date();
    const due = await this.ctx.db
      .select()
      .from(monitors)
      .where(and(eq(monitors.enabled, true), ne(monitors.type, 'heartbeat'), or(isNull(monitors.nextRunAt), lte(monitors.nextRunAt, now))))
      .orderBy(asc(monitors.nextRunAt))
      .limit(500);
    for (const m of due) {
      if (this.stopped) return;
      if (isTelemetryMonitorType(m.type) && this.queries.active(m.id)) continue;
      const interval = Math.max(m.intervalSeconds, this.ctx.config.minIntervalSeconds);
      const [claimed] = await this.ctx.db
        .update(monitors)
        .set({ nextRunAt: new Date(now.getTime() + interval * 1000) })
        .where(and(eq(monitors.id, m.id), or(isNull(monitors.nextRunAt), lte(monitors.nextRunAt, now))))
        .returning({ id: monitors.id });
      if (claimed) this.dispatch(m);
    }
  }

  /** Runs a monitor immediately from every location, outside its normal schedule. */
  async runNow(monitorId: string): Promise<number> {
    const [m] = await this.ctx.db.select().from(monitors).where(eq(monitors.id, monitorId));
    if (!m || m.type === 'heartbeat') return 0;
    return this.dispatch(m, true);
  }

  private dispatch(m: Monitor, rerun = false): number {
    // Telemetry monitors evaluate queries in this process, not per location.
    if (isTelemetryMonitorType(m.type)) return this.queries.run(m, rerun) ? 1 : 0;
    let n = 0;
    for (const loc of monitorLocations(m, this.ctx.config.locationId)) {
      if (loc === this.ctx.config.locationId) {
        if (this.runLocal(m, loc)) n++;
      } else if (
        this.ctx.runners.enqueue(loc, { monitorId: m.id, type: m.type as MonitorType, name: m.name, config: m.config, timeoutMs: m.timeoutMs })
      ) {
        n++;
      }
    }
    return n;
  }

  private runLocal(m: Monitor, loc: string): boolean {
    const key = `${m.id}:${loc}`;
    if (this.inflight.has(key)) return false;
    this.inflight.add(key);
    const pool = m.type === 'browser' ? this.browserPool : m.type === 'mobile' ? this.mobilePool : this.pool;
    void pool
      .run(async () => {
        if (this.stopped) return;
        const outcome = await runCheck(m.type as MonitorType, m.config, {
          timeoutMs: m.timeoutMs,
          browserPath: this.ctx.config.browserExecutablePath,
          monitorId: m.id,
          locationId: loc,
        });
        if (this.stopped) return;
        const p = ingestResult(this.ctx, { monitorId: m.id, locationId: loc, outcome });
        this.ingesting.add(p);
        try {
          await p;
        } finally {
          this.ingesting.delete(p);
        }
      })
      .catch((err) => this.ctx.log.error(`check "${m.name}" failed: ${errorMessage(err)}`))
      .finally(() => this.inflight.delete(key));
    return true;
  }

  /** Stops accepting work and waits for in-progress result writes (not for slow checks) to finish. */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.allSettled([...this.ingesting, this.queries.stop()]);
  }
}
