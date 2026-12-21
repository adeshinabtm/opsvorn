// Usage accounting: records and bytes received per hour, signal and source. Counters are
// aggregated in memory and flushed to telemetry_usage with an additive upsert every ~30 s (and
// before usage is read, and on shutdown).
import { and, gte, lt, sql } from 'drizzle-orm';
import { telemetryUsage } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { IntakeSource } from '../../shared/intake';
import type { TelemetrySignal } from '../../shared/telemetry';

const HOUR = 3_600_000;
export const USAGE_FLUSH_MS = 30_000;
/** Usage rows are kept this long (the usage page shows at most 90 days). */
export const USAGE_RETENTION_DAYS = 400;
const MAX_PENDING = 50_000;

interface Bucket {
  hour: number;
  signal: TelemetrySignal;
  source: IntakeSource;
  count: number;
  bytes: number;
  rejected: number;
  lastSeen: number;
}

export class UsageMeter {
  private pending = new Map<string, Bucket>();
  private flushing: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly ctx: Pick<Ctx, 'db' | 'log'>) {}

  /** Adds received records: `count` decoded records of which `rejected` were dropped, `bytes` of payload. */
  record(signal: TelemetrySignal, source: IntakeSource, count: number, bytes: number, rejected = 0, at = Date.now()): void {
    if (!(count > 0 || bytes > 0 || rejected > 0)) return;
    const hour = Math.floor(at / HOUR) * HOUR;
    const key = `${hour}|${signal}|${source}`;
    let b = this.pending.get(key);
    if (!b) {
      if (this.pending.size >= MAX_PENDING) return;
      b = { hour, signal, source, count: 0, bytes: 0, rejected: 0, lastSeen: at };
      this.pending.set(key, b);
    }
    b.count += Math.max(0, count);
    b.bytes += Math.max(0, bytes);
    b.rejected += Math.max(0, rejected);
    if (at > b.lastSeen) b.lastSeen = at;
    this.schedule();
  }

  get pendingBuckets(): number {
    return this.pending.size;
  }

  private schedule(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch((err: unknown) => this.ctx.log.warn(`intake: usage flush failed: ${errorMessage(err)}`));
    }, USAGE_FLUSH_MS);
    this.timer.unref();
  }

  /** Writes pending counters; on failure they are kept for the next attempt. */
  async flush(): Promise<void> {
    while (this.flushing) await this.flushing.catch(() => undefined);
    if (!this.pending.size) return;
    const batch = [...this.pending.values()];
    this.pending = new Map();
    this.flushing = this.write(batch)
      .catch((err: unknown) => {
        for (const b of batch) {
          const key = `${b.hour}|${b.signal}|${b.source}`;
          const cur = this.pending.get(key);
          if (!cur) this.pending.set(key, b);
          else {
            cur.count += b.count;
            cur.bytes += b.bytes;
            cur.rejected += b.rejected;
            cur.lastSeen = Math.max(cur.lastSeen, b.lastSeen);
          }
        }
        if (!this.closed) this.schedule();
        throw err;
      })
      .finally(() => {
        this.flushing = null;
      });
    await this.flushing;
  }

  private async write(batch: Bucket[]): Promise<void> {
    for (let i = 0; i < batch.length; i += 1000) {
      const chunk = batch.slice(i, i + 1000);
      await this.ctx.db
        .insert(telemetryUsage)
        .values(
          chunk.map((b) => ({
            hour: new Date(b.hour),
            signal: b.signal,
            source: b.source,
            count: b.count,
            bytes: b.bytes,
            rejected: b.rejected,
            lastSeenAt: new Date(b.lastSeen),
          })),
        )
        .onConflictDoUpdate({
          target: [telemetryUsage.hour, telemetryUsage.signal, telemetryUsage.source],
          set: {
            count: sql`${telemetryUsage.count} + excluded.count`,
            bytes: sql`${telemetryUsage.bytes} + excluded.bytes`,
            rejected: sql`${telemetryUsage.rejected} + excluded.rejected`,
            lastSeenAt: sql`greatest(${telemetryUsage.lastSeenAt}, excluded.last_seen_at)`,
          },
        });
    }
  }

  /** Flushes and stops the timer (pending data recorded later is flushed by the next close). */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.flush();
  }

  /** Re-enables scheduled flushes after close() (the engine service may restart). */
  open(): void {
    this.closed = false;
    if (this.pending.size) this.schedule();
  }
}

const meters = new WeakMap<Ctx, UsageMeter>();

export function usageMeter(ctx: Ctx): UsageMeter {
  let m = meters.get(ctx);
  if (!m) {
    m = new UsageMeter(ctx);
    meters.set(ctx, m);
  }
  return m;
}

/** Deletes usage rows older than USAGE_RETENTION_DAYS. */
export async function pruneUsage(ctx: Ctx): Promise<void> {
  await ctx.db.delete(telemetryUsage).where(lt(telemetryUsage.hour, new Date(Date.now() - USAGE_RETENTION_DAYS * 86_400_000)));
}

export interface UsageRow {
  t: number;
  signal: TelemetrySignal;
  source: IntakeSource;
  count: number;
  bytes: number;
  rejected: number;
}

/** Usage aggregated into `step`-sized buckets (a multiple of one hour) within [from, to). */
export async function queryUsage(ctx: Ctx, from: number, to: number, step: number): Promise<UsageRow[]> {
  const bucket = sql`(floor(extract(epoch from ${telemetryUsage.hour}) * 1000 / ${step}) * ${step})::bigint`;
  const res = await ctx.db
    .select({
      t: bucket,
      signal: telemetryUsage.signal,
      source: telemetryUsage.source,
      count: sql<string>`sum(${telemetryUsage.count})`,
      bytes: sql<string>`sum(${telemetryUsage.bytes})`,
      rejected: sql<string>`sum(${telemetryUsage.rejected})`,
    })
    .from(telemetryUsage)
    .where(and(gte(telemetryUsage.hour, new Date(Math.floor(from / HOUR) * HOUR)), lt(telemetryUsage.hour, new Date(to))))
    // By position: a repeated parameterized expression would not match the selected one.
    .groupBy(sql`1`, telemetryUsage.signal, telemetryUsage.source);
  return res.map((r) => ({
    t: Number(r.t),
    signal: r.signal as TelemetrySignal,
    source: r.source as IntakeSource,
    count: Number(r.count),
    bytes: Number(r.bytes),
    rejected: Number(r.rejected),
  }));
}

export interface SourceUsageRow {
  source: IntakeSource;
  signal: TelemetrySignal;
  lastSeenAt: Date | null;
  current: number;
  previous: number;
  day: number;
  bytesDay: number;
  rejectedDay: number;
}

/** Per source and signal: last seen (30 days) and volumes for the current/previous hour and day. */
export async function querySourceUsage(ctx: Ctx, now = Date.now()): Promise<SourceUsageRow[]> {
  const curHour = new Date(Math.floor(now / HOUR) * HOUR);
  const prevHour = new Date(curHour.getTime() - HOUR);
  const dayAgo = new Date(curHour.getTime() - 23 * HOUR);
  const res = await ctx.db
    .select({
      source: telemetryUsage.source,
      signal: telemetryUsage.signal,
      lastSeenAt: sql<string | Date | null>`max(${telemetryUsage.lastSeenAt})`,
      current: sql<string>`coalesce(sum(${telemetryUsage.count}) filter (where ${telemetryUsage.hour} >= ${curHour}), 0)`,
      previous: sql<string>`coalesce(sum(${telemetryUsage.count}) filter (where ${telemetryUsage.hour} = ${prevHour}), 0)`,
      day: sql<string>`coalesce(sum(${telemetryUsage.count}) filter (where ${telemetryUsage.hour} >= ${dayAgo}), 0)`,
      bytesDay: sql<string>`coalesce(sum(${telemetryUsage.bytes}) filter (where ${telemetryUsage.hour} >= ${dayAgo}), 0)`,
      rejectedDay: sql<string>`coalesce(sum(${telemetryUsage.rejected}) filter (where ${telemetryUsage.hour} >= ${dayAgo}), 0)`,
    })
    .from(telemetryUsage)
    .where(gte(telemetryUsage.hour, new Date(curHour.getTime() - 30 * 24 * HOUR)))
    .groupBy(telemetryUsage.source, telemetryUsage.signal);
  return res.map((r) => ({
    source: r.source as IntakeSource,
    signal: r.signal as TelemetrySignal,
    lastSeenAt: r.lastSeenAt ? new Date(r.lastSeenAt) : null,
    current: Number(r.current),
    previous: Number(r.previous),
    day: Number(r.day),
    bytesDay: Number(r.bytesDay),
    rejectedDay: Number(r.rejectedDay),
  }));
}
