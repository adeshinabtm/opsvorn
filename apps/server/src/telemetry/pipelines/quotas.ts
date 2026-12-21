// Daily ingest quotas (events or bytes per UTC day, per quota and group). Each node counts locally
// and syncs its deltas every 10 seconds, getting back the cluster-wide totals, so the cluster can
// overshoot a limit by what nodes accept between two syncs. Thresholds are claimed with a
// conditional update so exactly one node notifies.
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { alerts, ingestQuotaUsage } from '../../db/schema';
import { createAlert, resolveAlert } from '../../engine/alerts';
import type { Ctx } from '../../engine/context';
import { noticeMessage, notifyChannels } from '../../notify/send';
import { type PipelineSignal, type QuotaAction, type QuotaGroupBy, type QuotaUnit, utcDay } from '../../shared/pipelines';
import { hashUnit } from '../logs/fingerprint';
import { errorText } from './destinations/queue';
import { type Matcher, PipelineConfigError, type SignalAdapter } from './fields';

export const QUOTA_OTHER_KEY = '__other__';
export const QUOTA_NONE_KEY = '(none)';
const MAX_KEYS = 1000;
const CHUNK = 500;
const MAX_REFRESH = 10_000;
export const QUOTA_DEDUP_PREFIX = 'pipelines:quota:';

export interface QuotaDef {
  id: string;
  name: string;
  signal: string;
  query: string;
  groupBy: string;
  unit: string;
  dailyLimit: number;
  warnPercent: number;
  action: string;
  samplePercent: number;
  channelIds: string[];
  serviceId: string | null;
  enabled: boolean;
}

export interface CompiledQuota<E> {
  id: string;
  name: string;
  signal: PipelineSignal;
  filter: Matcher<E> | null;
  groupBy: QuotaGroupBy;
  unit: QuotaUnit;
  limit: number;
  warnPercent: number;
  action: QuotaAction;
  samplePercent: number;
  key(e: E): string;
}

const GROUP_FIELDS: Record<Exclude<QuotaGroupBy, 'none'>, string> = { service: 'service', source: 'source', host: 'host', env: 'env' };

export function compileQuota<E>(def: QuotaDef, a: SignalAdapter<E>): CompiledQuota<E> {
  if (def.signal !== a.signal) throw new PipelineConfigError(`The quota applies to ${def.signal}, not ${a.signal}`);
  if (!(def.dailyLimit > 0)) throw new PipelineConfigError('The daily limit must be positive');
  let filter: Matcher<E> | null;
  try {
    filter = a.compile(def.query);
  } catch (err) {
    throw new PipelineConfigError(`Query: ${err instanceof Error ? err.message : String(err)}`);
  }
  const groupBy = (def.groupBy in GROUP_FIELDS ? def.groupBy : 'none') as QuotaGroupBy;
  const field = groupBy === 'none' ? null : GROUP_FIELDS[groupBy];
  const key =
    field === null
      ? () => ''
      : (e: E) => {
          const v = field === 'service' ? a.service(e) : a.read(e, field);
          const text = v === null || v === undefined ? '' : String(v).trim().slice(0, 200);
          return text || QUOTA_NONE_KEY;
        };
  return {
    id: def.id,
    name: def.name,
    signal: a.signal,
    filter,
    groupBy,
    unit: def.unit === 'bytes' ? 'bytes' : 'events',
    limit: def.dailyLimit,
    warnPercent: Math.min(100, Math.max(1, def.warnPercent || 80)),
    action: def.action === 'sample' || def.action === 'alert' ? def.action : 'drop',
    samplePercent: Math.min(100, Math.max(0, def.samplePercent)),
    key,
  };
}

interface Counts {
  events: number;
  bytes: number;
  droppedEvents: number;
  droppedBytes: number;
}

const zero = (): Counts => ({ events: 0, bytes: 0, droppedEvents: 0, droppedBytes: 0 });
const isZero = (c: Counts) => !c.events && !c.bytes && !c.droppedEvents && !c.droppedBytes;
const addTo = (a: Counts, b: Counts) => {
  a.events += b.events;
  a.bytes += b.bytes;
  a.droppedEvents += b.droppedEvents;
  a.droppedBytes += b.droppedBytes;
};

interface Cell {
  quotaId: string;
  day: string;
  key: string;
  /** Cluster-wide day totals at the last sync. */
  base: Counts;
  /** Counted here since the last sync. */
  delta: Counts;
  /** Being written by the running sync. */
  inflight: Counts;
  warned: boolean;
  exceeded: boolean;
}

const cellKey = (quotaId: string, day: string, key: string) => `${quotaId}|${day}|${key}`;

/** Settings the sync needs to notify (from the last config load). */
export interface QuotaNotice {
  name: string;
  signal: string;
  groupBy: string;
  unit: string;
  dailyLimit: number;
  warnPercent: number;
  action: string;
  samplePercent: number;
  channelIds: string[];
  serviceId: string | null;
}

export function quotaUsed(unit: string, c: { events: number; bytes: number }): number {
  return unit === 'bytes' ? c.bytes : c.events;
}

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

export class QuotaTracker {
  private cells = new Map<string, Cell>();
  private keyCounts = new Map<string, number>();
  private defs = new Map<string, QuotaNotice>();
  private syncing: Promise<void> | null = null;

  /** Replaces the quota definitions (after a config load). */
  configure(defs: Array<QuotaNotice & { id: string }>): void {
    this.defs = new Map(defs.map((d) => [d.id, d]));
    for (const [k, c] of this.cells) if (!this.defs.has(c.quotaId)) this.cells.delete(k);
  }

  get size(): number {
    return this.cells.size;
  }

  private cell(quotaId: string, day: string, key: string): Cell {
    let c = this.cells.get(cellKey(quotaId, day, key));
    if (c) return c;
    if (key !== '') {
      const countKey = `${quotaId}|${day}`;
      const n = this.keyCounts.get(countKey) ?? 0;
      if (n >= MAX_KEYS) {
        key = QUOTA_OTHER_KEY;
        c = this.cells.get(cellKey(quotaId, day, key));
        if (c) return c;
      } else this.keyCounts.set(countKey, n + 1);
    }
    c = { quotaId, day, key, base: zero(), delta: zero(), inflight: zero(), warned: false, exceeded: false };
    this.cells.set(cellKey(quotaId, day, key), c);
    return c;
  }

  /** Usage of a quota group in the quota's unit (cluster total at the last sync plus local counts). */
  used(quotaId: string, unit: string, key: string, now: number): number {
    const c = this.cells.get(cellKey(quotaId, utcDay(now), key));
    if (!c) return 0;
    return quotaUsed(unit, c.base) + quotaUsed(unit, c.inflight) + quotaUsed(unit, c.delta);
  }

  /**
   * Applies the quotas matching an event: decides first (any quota over its limit may drop it),
   * then counts it as used by every matching quota, or as dropped by the quota that dropped it.
   * Returns that quota, or null when the event is kept.
   */
  apply<E>(quotas: CompiledQuota<E>[], e: E, a: SignalAdapter<E>, now: number): CompiledQuota<E> | null {
    let matched: Array<[CompiledQuota<E>, Cell]> | null = null;
    let dropBy: CompiledQuota<E> | null = null;
    let dropCell: Cell | null = null;
    const day = utcDay(now);
    let size = -1;
    for (const q of quotas) {
      if (q.filter && !q.filter(e)) continue;
      const c = this.cell(q.id, day, q.key(e));
      (matched ??= []).push([q, c]);
      if (dropBy) continue;
      const used = quotaUsed(q.unit, c.base) + quotaUsed(q.unit, c.inflight) + quotaUsed(q.unit, c.delta);
      if (used < q.limit) continue;
      if (q.action === 'drop' || (q.action === 'sample' && hashUnit(a.content(e)) >= q.samplePercent / 100)) {
        dropBy = q;
        dropCell = c;
      }
    }
    if (!matched) return null;
    size = a.size(e);
    if (dropCell) {
      dropCell.delta.droppedEvents++;
      dropCell.delta.droppedBytes += size;
      return dropBy;
    }
    for (const [, c] of matched) {
      c.delta.events++;
      c.delta.bytes += size;
    }
    return null;
  }

  /** Writes local counts, refreshes cluster totals and notifies on thresholds. */
  sync(ctx: Ctx, now = Date.now()): Promise<void> {
    this.syncing ??= this.doSync(ctx, now).finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async doSync(ctx: Ctx, now: number): Promise<void> {
    const today = utcDay(now);
    const pending = [...this.cells.values()].filter((c) => !isZero(c.delta));
    for (const c of pending) {
      addTo(c.inflight, c.delta);
      c.delta = zero();
    }
    const touched: Cell[] = [];
    try {
      for (let i = 0; i < pending.length; i += CHUNK) {
        const part = pending.slice(i, i + CHUNK).filter((c) => this.defs.has(c.quotaId));
        if (!part.length) continue;
        const rows = await ctx.db
          .insert(ingestQuotaUsage)
          .values(part.map((c) => ({ quotaId: c.quotaId, day: c.day, key: c.key, ...c.inflight })))
          .onConflictDoUpdate({
            target: [ingestQuotaUsage.quotaId, ingestQuotaUsage.day, ingestQuotaUsage.key],
            set: {
              events: sql`${ingestQuotaUsage.events} + excluded.events`,
              bytes: sql`${ingestQuotaUsage.bytes} + excluded.bytes`,
              droppedEvents: sql`${ingestQuotaUsage.droppedEvents} + excluded.dropped_events`,
              droppedBytes: sql`${ingestQuotaUsage.droppedBytes} + excluded.dropped_bytes`,
              updatedAt: sql`now()`,
            },
          })
          .returning();
        for (const c of part) {
          const row = rows.find((r) => r.quotaId === c.quotaId && r.day === c.day && r.key === c.key);
          c.inflight = zero();
          if (!row) continue;
          c.base = { events: row.events, bytes: row.bytes, droppedEvents: row.droppedEvents, droppedBytes: row.droppedBytes };
          c.warned = row.warnedAt !== null;
          c.exceeded = row.exceededAt !== null;
          touched.push(c);
        }
      }
    } catch (err) {
      for (const c of pending) {
        addTo(c.delta, c.inflight);
        c.inflight = zero();
      }
      throw err;
    }
    // Quotas that were deleted while counting: nothing to write.
    for (const c of pending) if (!this.defs.has(c.quotaId)) c.inflight = zero();

    await this.refresh(ctx, today);
    for (const [k, c] of this.cells) {
      if (c.day < today && isZero(c.delta) && isZero(c.inflight)) {
        this.cells.delete(k);
        this.keyCounts.delete(`${c.quotaId}|${c.day}`);
      }
    }
    for (const c of touched) if (c.day === today) await this.checkThresholds(ctx, c);
  }

  /** Loads today's cluster-wide totals (groups other nodes counted, thresholds they claimed). */
  private async refresh(ctx: Ctx, day: string): Promise<void> {
    const ids = [...this.defs.keys()];
    if (!ids.length) return;
    const rows = await ctx.db
      .select()
      .from(ingestQuotaUsage)
      .where(and(eq(ingestQuotaUsage.day, day), inArray(ingestQuotaUsage.quotaId, ids)))
      .limit(MAX_REFRESH);
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(cellKey(row.quotaId, day, row.key));
      const c = this.cells.get(cellKey(row.quotaId, day, row.key)) ?? this.cell(row.quotaId, day, row.key);
      if (!isZero(c.inflight)) continue;
      c.base = { events: row.events, bytes: row.bytes, droppedEvents: row.droppedEvents, droppedBytes: row.droppedBytes };
      c.warned = row.warnedAt !== null;
      c.exceeded = row.exceededAt !== null;
    }
    // Rows deleted since (the quota's definition changed, so its count restarted): start from zero.
    if (rows.length >= MAX_REFRESH) return;
    for (const [k, c] of this.cells) {
      if (c.day !== day || seen.has(k) || !this.defs.has(c.quotaId) || !isZero(c.inflight)) continue;
      c.base = zero();
      c.warned = c.exceeded = false;
    }
  }

  private async checkThresholds(ctx: Ctx, c: Cell): Promise<void> {
    const def = this.defs.get(c.quotaId);
    if (!def) return;
    const used = quotaUsed(def.unit, c.base);
    const where = and(eq(ingestQuotaUsage.quotaId, c.quotaId), eq(ingestQuotaUsage.day, c.day), eq(ingestQuotaUsage.key, c.key));
    if (!c.exceeded && used >= def.dailyLimit) {
      const claimed = await ctx.db
        .update(ingestQuotaUsage)
        .set({ exceededAt: sql`now()`, warnedAt: sql`coalesce(${ingestQuotaUsage.warnedAt}, now())` })
        .where(and(where, isNull(ingestQuotaUsage.exceededAt)))
        .returning({ key: ingestQuotaUsage.key });
      c.exceeded = c.warned = true;
      if (claimed.length) await notifyQuota(ctx, c.quotaId, def, c.key, c.day, used, 'exceeded');
    } else if (!c.warned && used >= (def.dailyLimit * def.warnPercent) / 100) {
      const claimed = await ctx.db
        .update(ingestQuotaUsage)
        .set({ warnedAt: sql`now()` })
        .where(and(where, isNull(ingestQuotaUsage.warnedAt)))
        .returning({ key: ingestQuotaUsage.key });
      c.warned = true;
      if (claimed.length) await notifyQuota(ctx, c.quotaId, def, c.key, c.day, used, 'warning');
    }
  }
}

export const quotaDedupKey = (quotaId: string, day: string, key: string) => `${QUOTA_DEDUP_PREFIX}${quotaId}:${day}:${key}`.slice(0, 255);

const ACTION_TEXT: Record<string, (def: QuotaNotice) => string> = {
  drop: () => 'Further events are dropped until midnight UTC.',
  sample: (d) => `Only ${d.samplePercent}% of further events are kept until midnight UTC.`,
  alert: () => 'Events are still accepted (alert-only quota).',
};

async function notifyQuota(ctx: Ctx, quotaId: string, def: QuotaNotice, key: string, day: string, used: number, kind: 'warning' | 'exceeded'): Promise<void> {
  const group = key ? ` for ${def.groupBy} "${key}"` : '';
  const pct = Math.floor((used / def.dailyLimit) * 100);
  const title = kind === 'exceeded' ? `Ingest quota "${def.name}" exceeded${group}` : `Ingest quota "${def.name}" at ${pct}%${group}`;
  const text =
    `${fmt(used)} of ${fmt(def.dailyLimit)} ${def.unit} of ${def.signal} used on ${day}${group}.` +
    (kind === 'exceeded' ? ` ${(ACTION_TEXT[def.action] ?? ACTION_TEXT.drop!)(def)}` : '');
  const url = `/pipelines?tab=quotas&quota=${quotaId}`;
  const dedupKey = quotaDedupKey(quotaId, day, key);
  try {
    if (def.channelIds.length) {
      await notifyChannels(
        ctx,
        def.channelIds,
        noticeMessage(ctx, {
          title,
          text,
          url,
          state: kind === 'exceeded' ? 'triggered' : 'degraded',
          severity: kind === 'exceeded' ? 'high' : 'warning',
          fields: [
            { name: 'Quota', value: def.name },
            { name: 'Used', value: `${fmt(used)} / ${fmt(def.dailyLimit)} ${def.unit} (${pct}%)` },
            ...(key ? [{ name: def.groupBy, value: key }] : []),
          ],
          dedupKey,
        }),
      );
    }
    if (kind === 'exceeded' && def.serviceId) {
      await createAlert(ctx, {
        serviceId: def.serviceId,
        summary: title,
        details: `${text}\n\n${ctx.config.baseUrl.replace(/\/$/, '')}${url}`,
        severity: def.action === 'alert' ? 'warning' : 'high',
        source: 'pipelines',
        dedupKey,
        meta: { quotaId, day, key, used, limit: def.dailyLimit, unit: def.unit },
      });
    }
  } catch (err) {
    ctx.log.warn(`pipelines: quota ${quotaId} notification failed: ${errorText(err)}`);
  }
}

/**
 * Resolves quota alerts that no longer apply: from an earlier day (the quota reset), for a quota
 * that was deleted or disabled, or whose usage row lost its exceeded mark (the limit was raised).
 */
export async function resolveStaleQuotaAlerts(ctx: Ctx, now = Date.now()): Promise<number> {
  const open = await ctx.db
    .select({ id: alerts.id, dedupKey: alerts.dedupKey })
    .from(alerts)
    .where(and(sql`substr(${alerts.dedupKey}, 1, ${QUOTA_DEDUP_PREFIX.length}) = ${QUOTA_DEDUP_PREFIX}`, sql`${alerts.status} <> 'resolved'`))
    .limit(500);
  if (!open.length) return 0;
  const today = utcDay(now);
  let resolved = 0;
  for (const a of open) {
    const rest = a.dedupKey.slice(QUOTA_DEDUP_PREFIX.length);
    const m = /^([0-9a-f-]{36}):(\d{4}-\d{2}-\d{2}):(.*)$/.exec(rest);
    let stale = !m;
    if (m) {
      const [, quotaId, day, key] = m;
      if (day! < today) stale = true;
      else {
        const [row] = await ctx.db
          .select({ exceededAt: ingestQuotaUsage.exceededAt })
          .from(ingestQuotaUsage)
          .where(and(eq(ingestQuotaUsage.quotaId, quotaId!), eq(ingestQuotaUsage.day, day!), eq(ingestQuotaUsage.key, key!)));
        stale = !row || row.exceededAt === null;
      }
    }
    if (!stale) continue;
    try {
      await resolveAlert(ctx, a.id, { via: 'pipelines', name: 'Opsvorn' });
      resolved++;
    } catch (err) {
      ctx.log.warn(`pipelines: could not resolve quota alert ${a.id}: ${errorText(err)}`);
    }
  }
  return resolved;
}
