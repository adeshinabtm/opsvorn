import { and, asc, desc, eq, gte, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import { alerts, channels, monitors, notifications, notifyDeliveries, users } from '../../db/schema';
import { getSetting, setSetting, type Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { OutMessage } from '../messages';

// Per-channel delivery health. Direct sends (notifyChannels, tests) are recorded as they happen;
// escalation outcomes are copied from `notifications` by a leader-only loop (and before every
// health read). A channel is "failing" after N consecutive failures, which tells the admins once
// per failure streak through their other channels.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SETTINGS_KEY = 'notify_health';
const SYNC_BATCH = 500;
/** Escalation failures older than this when first copied never raise a notice (backfill). */
const NOTICE_FRESH_MS = HOUR;

export interface HealthSettings {
  /** Consecutive failed deliveries that mark a channel as failing. */
  failureThreshold: number;
  /** Channels told when another channel starts failing. */
  noticeChannelIds: string[];
  /** Also tell owners and admins through their contact methods. */
  noticeAdmins: boolean;
  /** Days of delivery history kept. */
  retentionDays: number;
}

export const HEALTH_DEFAULTS: HealthSettings = { failureThreshold: 3, noticeChannelIds: [], noticeAdmins: true, retentionDays: 30 };

export async function loadHealthSettings(ctx: Ctx): Promise<HealthSettings> {
  const stored = await getSetting<Partial<HealthSettings>>(ctx.db, SETTINGS_KEY, {});
  return { ...HEALTH_DEFAULTS, ...stored };
}

export async function saveHealthSettings(ctx: Ctx, patch: Partial<HealthSettings>): Promise<HealthSettings> {
  const next = { ...(await loadHealthSettings(ctx)), ...patch };
  await setSetting(ctx.db, SETTINGS_KEY, next);
  return next;
}

// ------------------------------------------------------------------ recording

export type DeliverySource = 'notice' | 'test' | 'escalation';

export interface DeliveryInput {
  channelId: string;
  source: DeliverySource;
  kind: string;
  title?: string;
  ok: boolean;
  error?: string | null;
  latencyMs?: number | null;
  at?: Date;
  /** Never raise a failing notice for this delivery (it was itself a health notice). */
  quiet?: boolean;
}

const pending = new Set<Promise<unknown>>();
/** Serialises streak checks per channel so each streak crosses the threshold exactly once. */
const chains = new Map<string, Promise<unknown>>();

function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return next;
}

function track(p: Promise<unknown>): void {
  const t = p.catch(() => undefined).finally(() => pending.delete(t));
  pending.add(t);
}

/** True for messages sent by the failing-channel notice, so their failures never notify again. */
export const isHealthNotice = (msg: Pick<OutMessage, 'data'>): boolean => Boolean(msg.data && (msg.data as Record<string, unknown>).notifyHealth);

/**
 * Records a delivery in the background. Never throws and never delays the send; failures to record
 * are logged at debug level only.
 */
export function recordDelivery(ctx: Ctx, input: DeliveryInput): void {
  track(
    writeDelivery(ctx, input).catch((err) => {
      ctx.log.debug(`notify: could not record delivery for channel ${input.channelId}: ${errorMessage(err)}`);
    }),
  );
}

/** The hook notifyChannels calls once per attempted channel. */
export function recordSend(ctx: Ctx, channelId: string, msg: OutMessage, result: { ok: boolean; error?: string }, latencyMs: number): void {
  recordDelivery(ctx, {
    channelId,
    source: msg.kind === 'test' ? 'test' : 'notice',
    kind: msg.kind,
    title: msg.title,
    ok: result.ok,
    error: result.error ?? null,
    latencyMs,
    quiet: isHealthNotice(msg),
  });
}

/** Waits for background delivery records and the notices they raise (tests and shutdown). */
export async function flushDeliveries(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}

async function writeDelivery(ctx: Ctx, input: DeliveryInput): Promise<void> {
  await serial(input.channelId, async () => {
    await ctx.db.insert(notifyDeliveries).values({
      channelId: input.channelId,
      source: input.source,
      kind: input.kind,
      title: (input.title ?? '').slice(0, 300),
      ok: input.ok,
      error: input.ok ? null : (input.error ?? 'failed').slice(0, 500),
      latencyMs: input.latencyMs === undefined || input.latencyMs === null ? null : Math.max(0, Math.round(input.latencyMs)),
      ...(input.at ? { at: input.at } : {}),
    });
    if (input.ok || input.quiet) return;
    const { failureThreshold } = await loadHealthSettings(ctx);
    const streak = (await streaks(ctx, [input.channelId])).get(input.channelId) ?? 0;
    if (streak === failureThreshold) track(raiseFailingNotice(ctx, input.channelId, streak, input.error ?? null));
  });
}

/** Consecutive failures since each channel's last success. */
export async function streaks(ctx: Ctx, channelIds?: string[]): Promise<Map<string, number>> {
  const d = notifyDeliveries;
  const rows = await ctx.db
    .select({ channelId: d.channelId, n: sql<number>`count(*)`.mapWith(Number) })
    .from(d)
    .where(
      and(
        eq(d.ok, false),
        channelIds ? inArray(d.channelId, channelIds) : undefined,
        sql`${d.at} > coalesce((select max(x.at) from notify_deliveries x where x.channel_id = ${d.channelId} and x.ok), '-infinity'::timestamptz)`,
      ),
    )
    .groupBy(d.channelId);
  return new Map(rows.map((r) => [r.channelId, r.n]));
}

// ------------------------------------------------------------------ escalation outcomes

function escalationTitle(kind: string, summary: string | null, monitorName: string | null, payload: Record<string, unknown> | null): string {
  const state = typeof payload?.state === 'string' ? payload.state : '';
  if (kind === 'alert') return summary ?? 'Alert';
  if (kind === 'alert_status') return `${summary ?? 'Alert'}${state ? ` (${state})` : ''}`;
  if (kind === 'monitor') return `${monitorName ?? 'Monitor'}${state ? ` is ${state}` : ''}`;
  return summary ?? kind;
}

/**
 * Copies finished escalation notifications (sent or failed for good) for channels into
 * notify_deliveries, oldest first. Returns how many rows were copied.
 */
export async function syncEscalations(ctx: Ctx, limit = SYNC_BATCH): Promise<number> {
  const n = notifications;
  const rows = await ctx.db
    .select({
      id: n.id,
      channelId: n.channelId,
      kind: n.kind,
      status: n.status,
      error: n.error,
      sentAt: n.sentAt,
      scheduledAt: n.scheduledAt,
      payload: n.payload,
      summary: alerts.summary,
      monitorName: monitors.name,
    })
    .from(n)
    .leftJoin(alerts, eq(alerts.id, n.alertId))
    .leftJoin(monitors, eq(monitors.id, n.monitorId))
    .where(
      and(
        isNotNull(n.channelId),
        inArray(n.status, ['sent', 'failed']),
        gte(n.scheduledAt, new Date(Date.now() - 7 * DAY)),
        sql`not exists (select 1 from notify_deliveries d where d.notification_id = ${n.id})`,
      ),
    )
    .orderBy(asc(n.scheduledAt))
    .limit(limit);
  if (!rows.length) return 0;

  const channelIds = [...new Set(rows.map((r) => r.channelId!))];
  const before = await streaks(ctx, channelIds);
  const inserted = await ctx.db
    .insert(notifyDeliveries)
    .values(
      rows.map((r) => ({
        channelId: r.channelId!,
        source: 'escalation',
        kind: r.kind,
        title: escalationTitle(r.kind, r.summary, r.monitorName, r.payload).slice(0, 300),
        ok: r.status === 'sent',
        error: r.status === 'sent' ? null : (r.error ?? 'failed').slice(0, 500),
        notificationId: r.id,
        at: r.sentAt ?? r.scheduledAt,
      })),
    )
    .onConflictDoNothing()
    .returning({ channelId: notifyDeliveries.channelId, ok: notifyDeliveries.ok, error: notifyDeliveries.error, at: notifyDeliveries.at });

  const failedNow = inserted.filter((r) => !r.ok && Date.now() - r.at.getTime() < NOTICE_FRESH_MS);
  if (failedNow.length) {
    const { failureThreshold } = await loadHealthSettings(ctx);
    const touched = [...new Set(failedNow.map((r) => r.channelId))];
    const after = await streaks(ctx, touched);
    for (const id of touched) {
      const was = before.get(id) ?? 0;
      const now = after.get(id) ?? 0;
      if (was < failureThreshold && now >= failureThreshold) {
        const last = failedNow.filter((r) => r.channelId === id).at(-1);
        track(raiseFailingNotice(ctx, id, now, last?.error ?? null));
      }
    }
  }
  return inserted.length;
}

// ------------------------------------------------------------------ failing notice

/** Raised once per failure streak. Never throws. */
export async function raiseFailingNotice(ctx: Ctx, channelId: string, streak: number, lastError: string | null): Promise<void> {
  try {
    const [ch] = await ctx.db.select({ id: channels.id, name: channels.name, type: channels.type }).from(channels).where(eq(channels.id, channelId));
    if (!ch) return;
    const settings = await loadHealthSettings(ctx);
    const { noticeMessage, notifyChannels } = await import('../send');
    const input = {
      title: `Notification channel "${ch.name}" is failing`,
      text: `The last ${streak} deliveries to ${ch.name} (${ch.type}) failed, so alerts sent there may not reach anyone.${lastError ? ` Latest error: ${lastError}` : ''}`,
      url: `/channels?channel=${ch.id}`,
      state: 'down' as const,
      severity: 'warning' as const,
      fields: [
        { name: 'Channel', value: ch.name },
        { name: 'Consecutive failures', value: String(streak) },
      ],
      data: { notifyHealth: true, channelId: ch.id },
      dedupKey: `notify:channel:${ch.id}`,
    };
    ctx.log.warn(`notify: channel ${ch.name} (${ch.type}) is failing after ${streak} consecutive failures`);
    const targets = settings.noticeChannelIds.filter((id) => id !== ch.id);
    if (targets.length) await notifyChannels(ctx, targets, noticeMessage(ctx, input));
    if (settings.noticeAdmins) {
      const admins = await ctx.db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.role, ['owner', 'admin']), eq(users.kind, 'human'), sql`${users.deactivatedAt} is null`));
      if (admins.length) {
        const { noticeUsers } = await import('../../oncall/notice');
        await noticeUsers(
          ctx,
          admins.map((a) => a.id),
          input,
        );
      }
    }
  } catch (err) {
    ctx.log.warn(`notify: failing-channel notice for ${channelId} failed: ${errorMessage(err)}`);
  }
}

// ------------------------------------------------------------------ reading

export type HealthStatus = 'healthy' | 'degraded' | 'failing' | 'idle';

export interface ChannelHealth {
  channelId: string;
  status: HealthStatus;
  consecutiveFailures: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  last24h: { sent: number; failed: number; successRate: number | null };
  last7d: { sent: number; failed: number; successRate: number | null };
  avgLatencyMs: number | null;
}

const rate = (sent: number, failed: number): number | null => (sent + failed ? Math.round((sent / (sent + failed)) * 1000) / 1000 : null);

export function healthStatus(h: Pick<ChannelHealth, 'consecutiveFailures' | 'last7d' | 'last24h'>, threshold: number): HealthStatus {
  if (h.consecutiveFailures >= threshold) return 'failing';
  if (h.last7d.sent + h.last7d.failed === 0) return 'idle';
  if (h.consecutiveFailures > 0 || (h.last24h.successRate !== null && h.last24h.successRate < 0.9)) return 'degraded';
  return 'healthy';
}

/** Health for every channel that exists (channels without deliveries are idle). */
export async function channelHealth(ctx: Ctx, opts: { sync?: boolean } = {}): Promise<{ threshold: number; channels: ChannelHealth[] }> {
  if (opts.sync !== false) {
    try {
      await syncEscalations(ctx);
    } catch (err) {
      ctx.log.debug(`notify: escalation sync failed: ${errorMessage(err)}`);
    }
  }
  const { failureThreshold } = await loadHealthSettings(ctx);
  const d = notifyDeliveries;
  const day = new Date(Date.now() - DAY);
  const week = new Date(Date.now() - 7 * DAY);
  const [list, agg, errs, streak] = await Promise.all([
    ctx.db.select({ id: channels.id }).from(channels),
    ctx.db
      .select({
        channelId: d.channelId,
        ok24: sql<number>`count(*) filter (where ${d.ok} and ${d.at} >= ${day})`.mapWith(Number),
        fail24: sql<number>`count(*) filter (where not ${d.ok} and ${d.at} >= ${day})`.mapWith(Number),
        ok7: sql<number>`count(*) filter (where ${d.ok} and ${d.at} >= ${week})`.mapWith(Number),
        fail7: sql<number>`count(*) filter (where not ${d.ok} and ${d.at} >= ${week})`.mapWith(Number),
        lastOk: sql<Date | null>`max(${d.at}) filter (where ${d.ok})`.mapWith(d.at),
        lastFail: sql<Date | null>`max(${d.at}) filter (where not ${d.ok})`.mapWith(d.at),
        latency: sql<number | null>`avg(${d.latencyMs}) filter (where ${d.at} >= ${week})`.mapWith(Number),
      })
      .from(d)
      .groupBy(d.channelId),
    ctx.db
      .selectDistinctOn([d.channelId], { channelId: d.channelId, error: d.error })
      .from(d)
      .where(eq(d.ok, false))
      .orderBy(d.channelId, desc(d.at), desc(d.id)),
    streaks(ctx),
  ]);
  const aggBy = new Map(agg.map((a) => [a.channelId, a]));
  const errBy = new Map(errs.map((e) => [e.channelId, e.error]));
  const iso = (v: Date | null | undefined) => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString() : null);
  return {
    threshold: failureThreshold,
    channels: list.map(({ id }) => {
      const a = aggBy.get(id);
      const h = {
        channelId: id,
        consecutiveFailures: streak.get(id) ?? 0,
        lastSuccessAt: iso(a?.lastOk),
        lastFailureAt: iso(a?.lastFail),
        lastError: errBy.get(id) ?? null,
        last24h: { sent: a?.ok24 ?? 0, failed: a?.fail24 ?? 0, successRate: rate(a?.ok24 ?? 0, a?.fail24 ?? 0) },
        last7d: { sent: a?.ok7 ?? 0, failed: a?.fail7 ?? 0, successRate: rate(a?.ok7 ?? 0, a?.fail7 ?? 0) },
        avgLatencyMs: a?.latency !== null && a?.latency !== undefined && Number.isFinite(a.latency) ? Math.round(a.latency) : null,
      };
      return { ...h, status: healthStatus(h, failureThreshold) };
    }),
  };
}

export interface DeliveryRow {
  id: number;
  source: string;
  kind: string;
  title: string;
  ok: boolean;
  error: string | null;
  latencyMs: number | null;
  at: string;
}

/** A channel's delivery log, newest first. */
export async function channelDeliveries(ctx: Ctx, channelId: string, opts: { limit?: number; before?: number; failedOnly?: boolean } = {}): Promise<DeliveryRow[]> {
  const d = notifyDeliveries;
  const rows = await ctx.db
    .select()
    .from(d)
    .where(
      and(
        eq(d.channelId, channelId),
        // Keyset cursor on (at, id), the sort order: escalation rows are copied in after the fact.
        opts.before ? sql`(${d.at}, ${d.id}) < (select c.at, c.id from ${d} c where c.id = ${opts.before})` : undefined,
        opts.failedOnly ? eq(d.ok, false) : undefined,
      ),
    )
    .orderBy(desc(d.at), desc(d.id))
    .limit(Math.min(Math.max(opts.limit ?? 100, 1), 500));
  return rows.map((r) => ({
    id: r.id,
    source: r.source,
    kind: r.kind,
    title: r.title,
    ok: r.ok,
    error: r.error,
    latencyMs: r.latencyMs,
    at: r.at.toISOString(),
  }));
}

// ------------------------------------------------------------------ retention and the loop

/** Deletes delivery rows older than the retention window. Returns how many were removed. */
export async function pruneDeliveries(ctx: Ctx, now = new Date()): Promise<number> {
  const { retentionDays } = await loadHealthSettings(ctx);
  const cutoff = new Date(now.getTime() - Math.max(7, retentionDays) * DAY);
  const gone = await ctx.db.delete(notifyDeliveries).where(lt(notifyDeliveries.at, cutoff)).returning({ id: notifyDeliveries.id });
  return gone.length;
}

export const HEALTH_LOOP_MS = MINUTE;
const PRUNE_EVERY_MS = HOUR;

/** One pass of the health loop: copy escalation outcomes, and prune once an hour. */
export async function healthTick(ctx: Ctx, state: { lastPrune: number } = { lastPrune: 0 }): Promise<void> {
  await syncEscalations(ctx);
  if (Date.now() - state.lastPrune >= PRUNE_EVERY_MS) {
    state.lastPrune = Date.now();
    await pruneDeliveries(ctx);
  }
}

/**
 * Starts the leader-only health loop for this process (from the routes module, so no engine
 * change is needed). Returns a stop function.
 */
export function startHealthLoop(ctx: Ctx, intervalMs = HEALTH_LOOP_MS): () => void {
  const state = { lastPrune: 0 };
  let running = false;
  const timer = setInterval(() => {
    if (running || !ctx.isLeader()) return;
    running = true;
    healthTick(ctx, state)
      .catch((err) => ctx.log.debug(`notify: health loop failed: ${errorMessage(err)}`))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
