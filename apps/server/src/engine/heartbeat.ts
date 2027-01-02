import { and, eq, isNotNull } from 'drizzle-orm';
import { coreOperation } from '../db/lanes';
import { monitors } from '../db/schema';
import { errorMessage } from '../lib/util';
import { formatDuration } from '../notify/build';
import type { Ctx } from './context';
import { ingestResult } from './ingest';

export const PUSH_LOCATION = 'push';
const starts = new Map<string, number>();

export type HeartbeatKind = 'success' | 'fail' | 'start';

export interface HeartbeatReceipt {
  monitorId: string;
  name: string;
  paused: boolean;
}

/**
 * Handles a ping from a cron job / worker. `start` marks the beginning of a run so the following
 * success/fail ping can report its duration (healthchecks.io-style).
 */
export const receiveHeartbeat = coreOperation(async (
  ctx: Ctx,
  token: string,
  kind: HeartbeatKind,
  opts: { message?: string; latencyMs?: number } = {},
): Promise<HeartbeatReceipt | null> => {
  if (!token || token.length > 128) return null;
  const [m] = await ctx.db
    .select({ id: monitors.id, name: monitors.name, enabled: monitors.enabled, type: monitors.type })
    .from(monitors)
    .where(eq(monitors.heartbeatToken, token));
  if (!m || m.type !== 'heartbeat') return null;
  if (!m.enabled) return { monitorId: m.id, name: m.name, paused: true };
  if (kind === 'start') {
    starts.set(m.id, Date.now());
    if (starts.size > 10_000) starts.delete(starts.keys().next().value!);
    return { monitorId: m.id, name: m.name, paused: false };
  }
  const started = starts.get(m.id);
  starts.delete(m.id);
  const latencyMs = opts.latencyMs !== undefined && Number.isFinite(opts.latencyMs) ? opts.latencyMs : started ? Date.now() - started : 0;
  const message = (opts.message ?? '').slice(0, 500) || (kind === 'fail' ? 'Failure reported by heartbeat' : 'Heartbeat received');
  await ingestResult(ctx, {
    monitorId: m.id,
    locationId: PUSH_LOCATION,
    outcome: { status: kind === 'fail' ? 'down' : 'up', latencyMs, message },
    heartbeat: true,
  });
  return { monitorId: m.id, name: m.name, paused: false };
});

/** Marks heartbeat monitors down when their deadline (interval + grace) passes without a ping. */
export const heartbeatWatchdog = coreOperation(async (ctx: Ctx): Promise<void> => {
  const now = Date.now();
  const rows = await ctx.db
    .select()
    .from(monitors)
    .where(and(eq(monitors.type, 'heartbeat'), eq(monitors.enabled, true), isNotNull(monitors.lastHeartbeatAt)));
  for (const m of rows) {
    const intervalMs = m.intervalSeconds * 1000;
    const graceMs = Math.max(0, Number((m.config as { graceSeconds?: number }).graceSeconds ?? 0)) * 1000;
    const last = m.lastHeartbeatAt!.getTime();
    if (now < last + intervalMs + graceMs) continue;
    if (m.lastCheckAt && now - m.lastCheckAt.getTime() < intervalMs) continue;
    await ingestResult(ctx, {
      monitorId: m.id,
      locationId: PUSH_LOCATION,
      outcome: { status: 'down', latencyMs: 0, message: `No heartbeat received for ${formatDuration(now - last)}` },
    }).catch((err) => ctx.log.error(`heartbeat watchdog for "${m.name}" failed: ${errorMessage(err)}`));
  }
});
