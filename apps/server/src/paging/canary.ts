// Paging canaries: scheduled test pages through real providers that prove paging works end to end.
import { and, desc, eq, gte, inArray, isNull, lte, or } from 'drizzle-orm';
import { channels, contactMethods, notifications, pagingCanaries, pagingCanaryRuns, pagingReceipts } from '../db/schema';
import type { Ctx } from '../engine/context';
import { signToken } from '../lib/crypto';
import { errorMessage } from '../lib/util';
import type { BuildOpts } from '../notify/build';
import type { OutMessage } from '../notify/messages';
import type { CanaryRun, CanaryRunStatus, ProviderHealth } from '../shared/paging';
import { raiseCanaryAlert, resolveCanaryAlert } from './health';

export type CanaryRow = typeof pagingCanaries.$inferSelect;
export type RunRow = typeof pagingCanaryRuns.$inferSelect;

const TOKEN_TTL_S = 2 * 86400;

export function canaryConfirmUrl(ctx: Pick<Ctx, 'config' | 'secret'>, runId: string): string {
  const token = signToken({ a: 'canary', r: runId, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_S }, ctx.secret);
  return `${ctx.config.baseUrl}/api/v1/paging/canary/confirm/${token}`;
}

export function canaryVoiceUrl(ctx: Pick<Ctx, 'config' | 'secret'>, runId: string): string {
  const token = signToken({ a: 'canary', r: runId, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_S }, ctx.secret);
  return `${ctx.config.baseUrl}/api/v1/twilio/voice?token=${encodeURIComponent(token)}`;
}

/** Destination type and label of a canary (a contact method or a channel). */
export async function canaryTarget(ctx: Ctx, c: Pick<CanaryRow, 'contactMethodId' | 'channelId'>): Promise<{ provider: string; label: string; userId: string | null; enabled: boolean } | null> {
  if (c.contactMethodId) {
    const [cm] = await ctx.db.select().from(contactMethods).where(eq(contactMethods.id, c.contactMethodId));
    return cm ? { provider: cm.type, label: cm.name, userId: cm.userId, enabled: cm.enabled } : null;
  }
  if (c.channelId) {
    const [ch] = await ctx.db.select().from(channels).where(eq(channels.id, c.channelId));
    return ch ? { provider: ch.type, label: ch.name, userId: null, enabled: ch.enabled } : null;
  }
  return null;
}

/** Starts a run now unless one is still in flight. The dispatcher delivers it like any other page. */
export async function runCanary(ctx: Ctx, canary: CanaryRow, opts: { force?: boolean } = {}): Promise<RunRow | null> {
  return ctx.mutex.run(`canary:${canary.id}`, async () => {
    const now = new Date();
    const [open] = await ctx.db
      .select()
      .from(pagingCanaryRuns)
      .where(and(eq(pagingCanaryRuns.canaryId, canary.id), inArray(pagingCanaryRuns.status, ['pending', 'delivered']), isNull(pagingCanaryRuns.confirmedAt)))
      .orderBy(desc(pagingCanaryRuns.startedAt))
      .limit(1);
    if (open && (open.status === 'pending' || canary.confirm === 'confirm')) {
      if (!opts.force) return null;
      await finishRun(ctx, open.id, 'failed', 'Superseded by a manual run before it finished');
    }
    const target = await canaryTarget(ctx, canary);
    const next = new Date(now.getTime() + Math.max(1, canary.intervalMinutes) * 60_000);
    await ctx.db.update(pagingCanaries).set({ lastRunAt: now, nextRunAt: next }).where(eq(pagingCanaries.id, canary.id));
    const [run] = await ctx.db
      .insert(pagingCanaryRuns)
      .values({ canaryId: canary.id, provider: target?.provider ?? 'unknown', status: 'pending', startedAt: now })
      .returning();
    if (!target || !target.enabled) {
      await finishRun(ctx, run!.id, 'failed', target ? `${target.label} is disabled` : 'The destination no longer exists');
      return (await loadRun(ctx, run!.id)) ?? run!;
    }
    const [n] = await ctx.db
      .insert(notifications)
      .values({
        kind: 'canary',
        contactMethodId: canary.contactMethodId,
        channelId: canary.contactMethodId ? null : canary.channelId,
        userId: target.userId,
        payload: { canaryId: canary.id, runId: run!.id },
        scheduledAt: now,
      })
      .returning({ id: notifications.id });
    await ctx.db.update(pagingCanaryRuns).set({ notificationId: n!.id }).where(eq(pagingCanaryRuns.id, run!.id));
    ctx.wake.dispatcher();
    return { ...run!, notificationId: n!.id };
  });
}

async function loadRun(ctx: Ctx, runId: string): Promise<RunRow | undefined> {
  const [run] = await ctx.db.select().from(pagingCanaryRuns).where(eq(pagingCanaryRuns.id, runId));
  return run;
}

/** Builds the test page for a queued canary notification; null cancels it (the run already finished). */
export async function canaryMessage(ctx: Ctx, payload: unknown, opts: BuildOpts): Promise<{ msg: OutMessage; runId: string; voiceActionUrl?: string } | null> {
  const p = (payload ?? {}) as { canaryId?: string; runId?: string };
  if (!p.runId) return null;
  const run = await loadRun(ctx, p.runId);
  if (!run || run.status !== 'pending') return null;
  const [canary] = await ctx.db.select().from(pagingCanaries).where(eq(pagingCanaries.id, run.canaryId));
  if (!canary) return null;
  const confirm = canary.confirm === 'confirm';
  const confirmUrl = confirm ? canaryConfirmUrl(ctx, run.id) : undefined;
  const sentAt = new Date().toISOString();
  const msg: OutMessage = {
    kind: 'test',
    state: 'test',
    title: `[Opsvorn] Paging canary: ${canary.name}`,
    text: confirm
      ? `This is a scheduled test page that proves paging reaches you. Please confirm you received it${confirmUrl ? `: ${confirmUrl}` : '.'}`
      : 'This is a scheduled test page that proves paging reaches you. No action is needed.',
    shortText: `Opsvorn test page "${canary.name}"${confirm ? '' : ': no action needed'}`,
    severity: 'info',
    url: `${opts.baseUrl}/routing/health`,
    confirmUrl,
    speech: `This is an Opsvorn test call for the paging canary ${canary.name}.${confirm ? '' : ' No action is needed. Goodbye.'}`,
    voiceMenu: confirm ? 'confirm' : 'none',
    fields: [
      { name: 'Canary', value: canary.name },
      { name: 'Sent at', value: sentAt },
    ],
    data: { canary: { id: canary.id, name: canary.name, ...(confirm ? { runId: run.id } : {}) } },
  };
  return { msg, runId: run.id, voiceActionUrl: confirm ? canaryVoiceUrl(ctx, run.id) : undefined };
}

/** The provider accepted (or, via a status callback, delivered) the test page. */
export async function markDelivered(ctx: Ctx, runId: string, at = new Date()): Promise<void> {
  const run = await loadRun(ctx, runId);
  if (!run || run.status !== 'pending') return;
  const [canary] = await ctx.db.select().from(pagingCanaries).where(eq(pagingCanaries.id, run.canaryId));
  const deliveryMs = Math.max(0, at.getTime() - run.startedAt.getTime());
  if (canary?.confirm === 'confirm') {
    await ctx.db
      .update(pagingCanaryRuns)
      .set({ status: 'delivered', deliveredAt: at, deliveryMs })
      .where(and(eq(pagingCanaryRuns.id, runId), eq(pagingCanaryRuns.status, 'pending')));
    return;
  }
  await finishRun(ctx, runId, 'delivered', null, { deliveredAt: at, deliveryMs });
}

/** Someone clicked, replied or pressed 1. Valid until the run times out. */
export async function confirmRun(ctx: Ctx, runId: string, via: string): Promise<{ ok: boolean; message: string }> {
  const run = await loadRun(ctx, runId);
  if (!run) return { ok: false, message: 'This test page no longer exists.' };
  if (run.status === 'confirmed' || (run.status === 'delivered' && run.confirmedAt)) return { ok: true, message: 'Already confirmed. Thank you!' };
  if (run.status === 'failed' || run.status === 'timeout') return { ok: false, message: 'This test page expired before it was confirmed.' };
  const now = new Date();
  const confirmMs = Math.max(0, now.getTime() - run.startedAt.getTime());
  await finishRun(ctx, runId, 'confirmed', null, {
    confirmedAt: now,
    confirmMs,
    deliveredAt: run.deliveredAt ?? now,
    deliveryMs: run.deliveryMs ?? confirmMs,
  });
  ctx.log.info(`paging canary run ${runId} confirmed via ${via}`);
  return { ok: true, message: 'Confirmed: paging works. Thank you!' };
}

/**
 * Closes a run and updates its canary. Failures in a row up to the threshold raise a "Paging health"
 * alert; the next success resolves it.
 */
export async function finishRun(
  ctx: Ctx,
  runId: string,
  status: CanaryRunStatus,
  error: string | null,
  extra: Partial<Pick<RunRow, 'deliveredAt' | 'deliveryMs' | 'confirmedAt' | 'confirmMs'>> = {},
): Promise<void> {
  await ctx.mutex.run(`canaryrun:${runId}`, async () => {
    const run = await loadRun(ctx, runId);
    if (!run) return;
    const open = run.status === 'pending' || (run.status === 'delivered' && !run.confirmedAt && status !== 'delivered');
    if (!open) return;
    const [canary] = await ctx.db.select().from(pagingCanaries).where(eq(pagingCanaries.id, run.canaryId));
    if (canary?.confirm === 'confirm' && status === 'delivered') return;
    await ctx.db
      .update(pagingCanaryRuns)
      .set({ status, error: error?.slice(0, 500) ?? null, ...extra })
      .where(eq(pagingCanaryRuns.id, runId));
    if (status !== 'delivered' && status !== 'confirmed' && run.notificationId) {
      await ctx.db
        .update(notifications)
        .set({ status: 'cancelled' })
        .where(and(eq(notifications.id, run.notificationId), eq(notifications.status, 'pending')));
    }
    if (!canary) return;
    const ok = status === 'delivered' || status === 'confirmed';
    const failures = ok ? 0 : canary.consecutiveFailures + 1;
    const latency = ok ? (extra.confirmMs ?? extra.deliveryMs ?? null) : null;
    await ctx.db
      .update(pagingCanaries)
      .set({ lastStatus: status, lastLatencyMs: latency, consecutiveFailures: failures })
      .where(eq(pagingCanaries.id, canary.id));
    if (!ok && failures === Math.max(1, canary.failureThreshold)) {
      await raiseCanaryAlert(ctx, { id: canary.id, name: canary.name, consecutiveFailures: failures }, run.provider, error ?? status);
    } else if (!ok && failures > canary.failureThreshold) {
      // still failing: the open alert keeps paging; nothing new to raise
    } else if (ok && canary.consecutiveFailures >= Math.max(1, canary.failureThreshold)) {
      await resolveCanaryAlert(ctx, canary, run.provider);
    }
  });
}

/** Starts due canaries and times out runs that were not delivered (or confirmed) in time. */
export async function canaryTick(ctx: Ctx, now = new Date()): Promise<void> {
  const open = await ctx.db
    .select({ run: pagingCanaryRuns, canary: pagingCanaries })
    .from(pagingCanaryRuns)
    .innerJoin(pagingCanaries, eq(pagingCanaries.id, pagingCanaryRuns.canaryId))
    .where(or(eq(pagingCanaryRuns.status, 'pending'), and(eq(pagingCanaryRuns.status, 'delivered'), isNull(pagingCanaryRuns.confirmedAt))));
  for (const { run, canary } of open) {
    if (run.status === 'delivered' && canary.confirm !== 'confirm') continue;
    if (run.startedAt.getTime() + canary.timeoutSeconds * 1000 > now.getTime()) continue;
    const why =
      run.status === 'pending'
        ? `Not delivered within ${canary.timeoutSeconds}s${run.error ? ` (last error: ${run.error})` : ''}`
        : `Delivered but not confirmed within ${canary.timeoutSeconds}s`;
    await finishRun(ctx, run.id, 'timeout', why).catch((err) => ctx.log.error(`canary timeout failed: ${errorMessage(err)}`));
  }
  const due = await ctx.db
    .select()
    .from(pagingCanaries)
    .where(and(eq(pagingCanaries.enabled, true), or(isNull(pagingCanaries.nextRunAt), lte(pagingCanaries.nextRunAt, now))));
  for (const c of due) await runCanary(ctx, c).catch((err) => ctx.log.error(`canary ${c.id} failed to start: ${errorMessage(err)}`));
}

export function presentRun(r: RunRow): CanaryRun {
  return {
    id: r.id,
    canaryId: r.canaryId,
    provider: r.provider,
    status: r.status as CanaryRunStatus,
    startedAt: r.startedAt.toISOString(),
    deliveredAt: r.deliveredAt?.toISOString() ?? null,
    confirmedAt: r.confirmedAt?.toISOString() ?? null,
    deliveryMs: r.deliveryMs,
    confirmMs: r.confirmMs,
    error: r.error,
  };
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

/** Delivery success and latency per provider over the last `days`, from real pages and canary runs. */
export async function providerHealth(ctx: Ctx, days = 7): Promise<ProviderHealth[]> {
  const since = new Date(Date.now() - days * 86400_000);
  const receipts = await ctx.db
    .select({
      provider: pagingReceipts.provider,
      status: pagingReceipts.status,
      canaryRunId: pagingReceipts.canaryRunId,
      createdAt: pagingReceipts.createdAt,
      updatedAt: pagingReceipts.updatedAt,
      scheduledAt: notifications.scheduledAt,
    })
    .from(pagingReceipts)
    .leftJoin(notifications, eq(notifications.id, pagingReceipts.notificationId))
    .where(gte(pagingReceipts.createdAt, since));
  const runs = await ctx.db.select().from(pagingCanaryRuns).where(gte(pagingCanaryRuns.startedAt, since));
  const by = new Map<string, { runs: number; ok: number; failed: number; latencies: number[]; lastAt: number }>();
  const bucket = (p: string) => {
    let b = by.get(p);
    if (!b) by.set(p, (b = { runs: 0, ok: 0, failed: 0, latencies: [], lastAt: 0 }));
    return b;
  };
  for (const r of receipts) {
    if (r.canaryRunId) continue;
    const b = bucket(r.provider);
    b.runs++;
    if (r.status === 'failed') b.failed++;
    else b.ok++;
    const end = r.status === 'delivered' ? r.updatedAt : r.createdAt;
    if (r.scheduledAt && r.status !== 'failed') b.latencies.push(Math.max(0, end.getTime() - r.scheduledAt.getTime()));
    b.lastAt = Math.max(b.lastAt, r.createdAt.getTime());
  }
  for (const r of runs) {
    if (r.status === 'pending' || (r.status === 'delivered' && !r.deliveryMs)) continue;
    const b = bucket(r.provider);
    b.runs++;
    if (r.status === 'failed' || r.status === 'timeout') b.failed++;
    else b.ok++;
    if (r.deliveryMs !== null && r.status !== 'failed' && r.status !== 'timeout') b.latencies.push(r.deliveryMs);
    b.lastAt = Math.max(b.lastAt, r.startedAt.getTime());
  }
  return [...by.entries()]
    .map(([provider, b]) => {
      const sorted = [...b.latencies].sort((x, y) => x - y);
      return {
        provider,
        runs: b.runs,
        ok: b.ok,
        failed: b.failed,
        successRate: b.runs ? b.ok / b.runs : null,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        lastAt: b.lastAt ? new Date(b.lastAt).toISOString() : null,
      } as ProviderHealth;
    })
    .sort((a, b) => b.runs - a.runs || a.provider.localeCompare(b.provider));
}
