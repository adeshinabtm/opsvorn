// Paging fire drills: a clearly marked drill alert on a service goes through its real escalation policy,
// and the drill measures time-to-page and time-to-ack per responder and contact method, then resolves
// the alert on ack or after N minutes. A readiness check finds what would stop a real page from
// reaching someone: no policy, nobody on call, people without (verified) contact methods.
import { and, desc, eq, inArray, lte } from 'drizzle-orm';
import { alertLogs, alerts, channels, chaosDrillRuns, chaosDrills, contactMethods, escalationPolicies, escalationSteps, notifications, services, users } from '../db/schema';
import { createAlert, resolveAlert } from '../engine/alerts';
import { loadSystemSettings, type Ctx } from '../engine/context';
import { onCallUsers } from '../engine/escalation';
import { conflict, errorMessage, notFound } from '../lib/util';
import { setupIssue } from '../notify/providers';
import { verificationState } from '../paging/verify';
import type { DrillNotification, DrillReport, DrillResponder, ReadinessIssue } from '../shared/chaos';
import type { Severity } from '../shared/types';
import { getKillSwitch } from './orchestrator';
import { DRILL_SOURCE } from './signals';

export type DrillRow = typeof chaosDrills.$inferSelect;
export type DrillRunRow = typeof chaosDrillRuns.$inferSelect;

export const DRILL_PREFIX = '[DRILL]';

interface DrillActor {
  id: string | null;
  name: string;
}

/**
 * Whether contact methods are verified (true/false; null = unknown). By default this is paging's own
 * verification state (`contactMethods.verifiedAt`, with the account email counting as proven); methods
 * that never need verification (push, chat, webhooks) count as verified.
 */
export type ContactVerification = (ctx: Ctx, methods: Array<{ id: string; type: string; config: Record<string, unknown> }>) => Promise<Map<string, boolean | null>>;

const pagingVerification: ContactVerification = async (ctx, methods) => {
  const ids = methods.map((m) => m.id);
  const rows = ids.length
    ? await ctx.db
        .select({ id: contactMethods.id, type: contactMethods.type, config: contactMethods.config, verifiedAt: contactMethods.verifiedAt, email: users.email })
        .from(contactMethods)
        .innerJoin(users, eq(users.id, contactMethods.userId))
        .where(inArray(contactMethods.id, ids))
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  return new Map(
    methods.map((m) => {
      const row = byId.get(m.id);
      return [m.id, row ? verificationState(row, row.email) !== 'unverified' : null];
    }),
  );
};

let verification: ContactVerification = pagingVerification;

export function setContactVerification(fn: ContactVerification | null): void {
  verification = fn ?? pagingVerification;
}

type DrillListener = (ctx: Ctx, run: DrillRunRow) => void | Promise<void>;
const listeners = new Set<DrillListener>();

/** Called with the final record whenever a drill run ends. Returns an unsubscribe. */
export function onDrillFinished(fn: DrillListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emitFinished(ctx: Ctx, run: DrillRunRow): void {
  for (const fn of listeners) {
    void Promise.resolve()
      .then(() => fn(ctx, run))
      .catch((err) => ctx.log.warn(`chaos: drill listener failed: ${errorMessage(err)}`));
  }
}

// ---------------------------------------------------------------- readiness

export interface PagingReadiness {
  policyId: string | null;
  policyName: string | null;
  /** People the first escalation step would page right now. */
  firstResponders: Array<{ userId: string; name: string }>;
  issues: ReadinessIssue[];
}

/** What would keep a page on this service from reaching a person right now. */
export async function pagingReadiness(ctx: Ctx, serviceId: string, at = new Date()): Promise<PagingReadiness> {
  const [service] = await ctx.db.select().from(services).where(eq(services.id, serviceId));
  if (!service) throw notFound('Service');
  const issues: ReadinessIssue[] = [];
  const [policy] = service.escalationPolicyId ? await ctx.db.select().from(escalationPolicies).where(eq(escalationPolicies.id, service.escalationPolicyId)) : [];
  if (!policy) {
    issues.push({ severity: 'critical', kind: 'no_policy', message: `${service.name} has no escalation policy, so a page reaches nobody` });
    return { policyId: null, policyName: null, firstResponders: [], issues };
  }
  const steps = await ctx.db.select().from(escalationSteps).where(eq(escalationSteps.policyId, policy.id)).orderBy(escalationSteps.position);
  if (!steps.length) {
    issues.push({ severity: 'critical', kind: 'no_rules', message: `Escalation policy "${policy.name}" has no steps, so a page reaches nobody` });
    return { policyId: policy.id, policyName: policy.name, firstResponders: [], issues };
  }
  // The first step that reaches someone is the one that matters most.
  const userStep = new Map<string, number>();
  let firstStepChannels = 0;
  for (const [i, step] of steps.entries()) {
    const sev = i === 0 ? 'critical' : 'warning';
    for (const t of step.targets) {
      if (t.type === 'user') {
        if (!userStep.has(t.id)) userStep.set(t.id, i);
      } else if (t.type === 'schedule') {
        const oncall = await onCallUsers(ctx.db, t.id, at);
        if (!oncall) issues.push({ severity: 'warning', kind: 'nobody_on_call', message: `Step ${i + 1} pages a schedule that no longer exists` });
        else if (!oncall.users.length) issues.push({ severity: sev, kind: 'nobody_on_call', message: `Nobody is on call for "${oncall.name}" (step ${i + 1})` });
        for (const u of oncall?.users ?? []) if (!userStep.has(u)) userStep.set(u, i);
      } else if (t.type === 'channel') {
        const [ch] = await ctx.db.select({ name: channels.name, enabled: channels.enabled }).from(channels).where(eq(channels.id, t.id));
        if (!ch) issues.push({ severity: 'warning', kind: 'disabled_channel', message: `Step ${i + 1} posts to a channel that no longer exists` });
        else if (!ch.enabled) issues.push({ severity: 'warning', kind: 'disabled_channel', message: `Channel "${ch.name}" (step ${i + 1}) is disabled` });
        else if (i === 0) firstStepChannels++;
      }
    }
  }
  const ids = [...userStep.keys()];
  const people = ids.length ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  const methods = ids.length ? await ctx.db.select().from(contactMethods).where(and(inArray(contactMethods.userId, ids), eq(contactMethods.enabled, true))) : [];
  const verified = methods.length ? await verification(ctx, methods.map((m) => ({ id: m.id, type: m.type, config: m.config }))) : new Map<string, boolean | null>();
  const settings = await loadSystemSettings(ctx.db);
  const firstResponders: PagingReadiness['firstResponders'] = [];
  for (const person of people) {
    const step = userStep.get(person.id) ?? 0;
    const own = methods.filter((m) => m.userId === person.id);
    if (!own.length) {
      issues.push({ severity: step === 0 ? 'critical' : 'warning', kind: 'no_contact_methods', message: `${person.name} has no enabled contact methods`, userId: person.id });
      continue;
    }
    if (step === 0) firstResponders.push({ userId: person.id, name: person.name });
    const unverified = own.filter((m) => verified.get(m.id) === false);
    for (const m of unverified) {
      issues.push({
        severity: unverified.length === own.length && step === 0 ? 'critical' : 'warning',
        kind: 'unverified_method',
        message: `${person.name}'s ${m.type} contact method "${m.name}" is not verified`,
        userId: person.id,
      });
    }
    const confirmed = own.filter((m) => !unverified.includes(m));
    const blocked = confirmed.filter((m) => setupIssue(m.type, settings));
    for (const m of blocked) {
      issues.push({
        severity: blocked.length === confirmed.length && step === 0 ? 'critical' : 'warning',
        kind: 'not_connected',
        message: `${person.name} cannot be paged through "${m.name}": ${setupIssue(m.type, settings)}`,
        userId: person.id,
      });
    }
  }
  if (!firstResponders.length && !firstStepChannels && !issues.some((i) => i.severity === 'critical')) {
    issues.push({ severity: 'critical', kind: 'nobody_on_call', message: `The first step of "${policy.name}" pages nobody right now` });
  }
  return { policyId: policy.id, policyName: policy.name, firstResponders, issues };
}

// ---------------------------------------------------------------- reports

const secondsBetween = (from: Date | string, to: Date | string) => Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 1000));

/** The drill's paging timeline from the alert, its escalation log and its notifications. */
export async function buildDrillReport(ctx: Ctx, run: DrillRunRow, resolution: DrillReport['resolution'] = run.report?.resolution ?? null): Promise<DrillReport> {
  const base = run.report ?? ({} as Partial<DrillReport>);
  const startIssues = (base.readiness ?? []).filter((i) => i.kind !== 'unreachable');
  const empty: DrillReport = {
    alertId: run.alertId,
    policyName: base.policyName ?? null,
    createdAt: null,
    firstPageAt: null,
    ttpSec: null,
    ackedAt: null,
    ackedBy: null,
    ttaSec: null,
    resolvedAt: null,
    resolution,
    escalations: [],
    notifications: [],
    responders: [],
    readiness: startIssues,
  };
  if (!run.alertId) return empty;
  const [alert] = await ctx.db.select().from(alerts).where(eq(alerts.id, run.alertId));
  if (!alert) return empty;
  const notes = await ctx.db.select().from(notifications).where(and(eq(notifications.alertId, alert.id), eq(notifications.kind, 'alert')));
  const userIds = [...new Set([...notes.flatMap((n) => (n.userId ? [n.userId] : [])), ...(alert.acknowledgedBy ? [alert.acknowledgedBy] : [])])];
  const methodIds = [...new Set(notes.flatMap((n) => (n.contactMethodId ? [n.contactMethodId] : [])))];
  const channelIds = [...new Set(notes.flatMap((n) => (n.channelId ? [n.channelId] : [])))];
  const [people, methods, chans, logs] = await Promise.all([
    userIds.length ? ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : [],
    methodIds.length ? ctx.db.select({ id: contactMethods.id, type: contactMethods.type, name: contactMethods.name }).from(contactMethods).where(inArray(contactMethods.id, methodIds)) : [],
    channelIds.length ? ctx.db.select({ id: channels.id, type: channels.type, name: channels.name }).from(channels).where(inArray(channels.id, channelIds)) : [],
    ctx.db
      .select()
      .from(alertLogs)
      .where(and(eq(alertLogs.alertId, alert.id), inArray(alertLogs.event, ['escalated', 'escalation_stopped', 'escalation_exhausted'])))
      .orderBy(alertLogs.createdAt)
      .limit(50),
  ]);
  const nameOf = (id: string | null) => (id ? (people.find((p) => p.id === id)?.name ?? null) : null);
  const list: DrillNotification[] = notes
    .sort((a, b) => a.scheduledAt.getTime() - b.scheduledAt.getTime())
    .map((n) => {
      const m = methods.find((x) => x.id === n.contactMethodId);
      const ch = chans.find((x) => x.id === n.channelId);
      return {
        userId: n.userId,
        userName: nameOf(n.userId),
        channelId: n.channelId,
        channelName: ch?.name ?? null,
        method: m ? m.type : (ch?.type ?? null),
        status: n.status,
        scheduledAt: n.scheduledAt.toISOString(),
        sentAt: n.sentAt?.toISOString() ?? null,
        error: n.error,
        delivered: null,
      };
    });
  const sent = notes.filter((n) => n.status === 'sent' && n.sentAt).map((n) => n.sentAt!.getTime());
  const firstPageAt = sent.length ? new Date(Math.min(...sent)) : null;
  const responders: DrillResponder[] = [...new Set(notes.flatMap((n) => (n.userId ? [n.userId] : [])))].map((userId) => {
    const own = notes.filter((n) => n.userId === userId);
    const paged = own.some((n) => n.status === 'sent');
    const failed = own.filter((n) => n.status === 'failed');
    const attempted = own.filter((n) => n.status !== 'cancelled');
    return {
      userId,
      name: nameOf(userId) ?? 'Unknown user',
      paged,
      // Unreachable once every notification that was not cancelled failed.
      reachable: paged || !(failed.length && failed.length === attempted.length),
      methods: own.map((n) => ({ type: methods.find((m) => m.id === n.contactMethodId)?.type ?? 'unknown', status: n.status, error: n.error })),
      acked: alert.acknowledgedBy === userId,
    };
  });
  const unreachable: ReadinessIssue[] = responders
    .filter((r) => !r.reachable)
    .map((r) => {
      const errors = [...new Set(r.methods.filter((m) => m.status === 'failed').map((m) => `${m.type}${m.error ? `: ${m.error}` : ''}`))];
      return { severity: 'critical', kind: 'unreachable', message: `${r.name} could not be reached (${errors.join('; ') || 'every notification failed'})`, userId: r.userId };
    });
  // Methods that failed for someone who was still reached another way.
  const partial: ReadinessIssue[] = responders
    .filter((r) => r.reachable)
    .flatMap((r) =>
      r.methods
        .filter((m) => m.status === 'failed')
        .map((m) => ({ severity: 'warning' as const, kind: 'unreachable' as const, message: `${r.name} was not reachable by ${m.type}${m.error ? ` (${m.error})` : ''}`, userId: r.userId })),
    );
  return {
    alertId: alert.id,
    policyName: base.policyName ?? null,
    createdAt: alert.createdAt.toISOString(),
    firstPageAt: firstPageAt?.toISOString() ?? null,
    ttpSec: firstPageAt ? secondsBetween(alert.createdAt, firstPageAt) : null,
    ackedAt: alert.acknowledgedAt?.toISOString() ?? null,
    ackedBy: nameOf(alert.acknowledgedBy),
    ttaSec: alert.acknowledgedAt ? secondsBetween(alert.createdAt, alert.acknowledgedAt) : null,
    resolvedAt: alert.resolvedAt?.toISOString() ?? null,
    resolution,
    escalations: logs.map((l) => ({ step: Number((l.meta as { step?: number } | null)?.step ?? -1), at: l.createdAt.toISOString(), message: l.message })),
    notifications: list,
    responders,
    readiness: [...startIssues, ...unreachable, ...partial],
  };
}

// ---------------------------------------------------------------- running drills

export interface DrillStartOptions {
  trigger: 'manual' | 'schedule' | 'gameday';
  user?: DrillActor | null;
  gamedayId?: string | null;
}

/** Pages the service's escalation policy with a drill alert. */
export async function startDrill(ctx: Ctx, drillId: string, opts: DrillStartOptions): Promise<DrillRunRow> {
  return ctx.mutex.run(`chaos:drill:${drillId}`, async () => {
    const [drill] = await ctx.db.select().from(chaosDrills).where(eq(chaosDrills.id, drillId));
    if (!drill) throw notFound('Drill');
    const kill = await getKillSwitch(ctx);
    if (kill.engaged) throw conflict(`The chaos kill switch is engaged${kill.reason ? ` (${kill.reason})` : ''}`);
    const [open] = await ctx.db
      .select({ id: chaosDrillRuns.id })
      .from(chaosDrillRuns)
      .where(and(eq(chaosDrillRuns.drillId, drill.id), eq(chaosDrillRuns.status, 'running')));
    if (open) throw conflict('This drill is already running');
    const readiness = await pagingReadiness(ctx, drill.serviceId);
    const now = new Date();
    const report: DrillReport = {
      alertId: null,
      policyName: readiness.policyName,
      createdAt: null,
      firstPageAt: null,
      ttpSec: null,
      ackedAt: null,
      ackedBy: null,
      ttaSec: null,
      resolvedAt: null,
      resolution: null,
      escalations: [],
      notifications: [],
      responders: [],
      readiness: readiness.issues,
    };
    const [run] = await ctx.db
      .insert(chaosDrillRuns)
      .values({
        drillId: drill.id,
        serviceId: drill.serviceId,
        status: 'running',
        trigger: opts.trigger,
        gamedayId: opts.gamedayId ?? null,
        triggeredBy: opts.user?.id ?? null,
        resolveBy: new Date(now.getTime() + Math.max(1, drill.autoResolveMinutes) * 60_000),
        report,
        startedAt: now,
      })
      .returning();
    try {
      const { alert } = await createAlert(
        ctx,
        {
          serviceId: drill.serviceId,
          summary: `${DRILL_PREFIX} ${drill.name}`,
          details: [
            'This is a paging fire drill, not a real incident.',
            'Acknowledge it the way you would a real page; Opsvorn measures how long paging and acknowledging take.',
            drill.resolveOnAck ? 'It resolves itself once acknowledged.' : `It resolves itself after ${drill.autoResolveMinutes} minutes.`,
            ...(drill.description ? ['', drill.description] : []),
          ].join('\n'),
          severity: drill.severity as Severity,
          source: DRILL_SOURCE,
          dedupKey: `chaos:drill:${run!.id}`,
          meta: { drill: true, drillId: drill.id, drillRunId: run!.id },
        },
        opts.user ? { userId: opts.user.id, via: 'fire drill', name: opts.user.name } : { via: 'fire drill', name: 'Opsvorn fire drill' },
      );
      const [updated] = await ctx.db
        .update(chaosDrillRuns)
        .set({ alertId: alert.id, report: { ...report, alertId: alert.id } })
        .where(eq(chaosDrillRuns.id, run!.id))
        .returning();
      await ctx.db.update(chaosDrills).set({ lastRunId: run!.id, lastRunAt: now }).where(eq(chaosDrills.id, drill.id));
      return updated!;
    } catch (err) {
      const [failed] = await ctx.db
        .update(chaosDrillRuns)
        .set({ status: 'failed', endedAt: new Date(), report: { ...report, readiness: [...report.readiness, { severity: 'critical', kind: 'no_rules', message: `The drill alert could not be created: ${errorMessage(err)}` }] } })
        .where(eq(chaosDrillRuns.id, run!.id))
        .returning();
      await ctx.db.update(chaosDrills).set({ lastRunId: run!.id, lastRunAt: now }).where(eq(chaosDrills.id, drill.id));
      return failed!;
    }
  });
}

/** Ends a running drill: resolves its alert (if still open) and stores the final report. */
export async function finishDrill(
  ctx: Ctx,
  runId: string,
  status: 'completed' | 'failed' | 'cancelled',
  resolution: DrillReport['resolution'],
  actor?: DrillActor | null,
): Promise<DrillRunRow | null> {
  const result = await ctx.mutex.run(`chaos:drillrun:${runId}`, async () => {
    const [run] = await ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.id, runId));
    if (!run || run.status !== 'running') return null;
    if (run.alertId) {
      await resolveAlert(ctx, run.alertId, actor?.id ? { userId: actor.id, via: 'fire drill', decided: false } : { via: 'fire drill', name: actor?.name ?? 'Opsvorn fire drill' }).catch((err) =>
        ctx.log.warn(`chaos: resolving drill alert ${run.alertId} failed: ${errorMessage(err)}`),
      );
    }
    const report = await buildDrillReport(ctx, run, resolution);
    const [final] = await ctx.db
      .update(chaosDrillRuns)
      .set({ status, report, endedAt: new Date() })
      .where(and(eq(chaosDrillRuns.id, runId), eq(chaosDrillRuns.status, 'running')))
      .returning();
    return final ?? null;
  });
  if (result) emitFinished(ctx, result);
  return result;
}

export function stopDrill(ctx: Ctx, runId: string, actor: DrillActor): Promise<DrillRunRow | null> {
  return finishDrill(ctx, runId, 'cancelled', 'stopped', actor);
}

/** Ends every running drill (the kill switch). */
export async function stopRunningDrills(ctx: Ctx, actor: DrillActor): Promise<number> {
  const running = await ctx.db.select({ id: chaosDrillRuns.id }).from(chaosDrillRuns).where(eq(chaosDrillRuns.status, 'running'));
  let n = 0;
  for (const r of running) if (await stopDrill(ctx, r.id, actor).catch(() => null)) n++;
  return n;
}

/** Moves one running drill along: resolve on ack, on manual resolve or when its time is up. */
export async function checkDrillRun(ctx: Ctx, run: DrillRunRow, now = new Date()): Promise<void> {
  if (run.status !== 'running') return;
  if (!run.alertId) {
    await finishDrill(ctx, run.id, 'failed', null);
    return;
  }
  const [alert] = await ctx.db.select().from(alerts).where(eq(alerts.id, run.alertId));
  if (!alert) {
    await finishDrill(ctx, run.id, 'failed', null);
    return;
  }
  const [drill] = await ctx.db.select({ resolveOnAck: chaosDrills.resolveOnAck }).from(chaosDrills).where(eq(chaosDrills.id, run.drillId));
  if (alert.status === 'resolved') {
    await finishDrill(ctx, run.id, 'completed', alert.acknowledgedAt ? 'acknowledged' : 'stopped');
  } else if (alert.status === 'acknowledged' && (drill?.resolveOnAck ?? true)) {
    await finishDrill(ctx, run.id, 'completed', 'acknowledged');
  } else if (run.resolveBy && run.resolveBy <= now) {
    await finishDrill(ctx, run.id, 'completed', alert.acknowledgedAt ? 'acknowledged' : 'timed_out');
  } else {
    const report = await buildDrillReport(ctx, run, null);
    await ctx.db
      .update(chaosDrillRuns)
      .set({ report })
      .where(and(eq(chaosDrillRuns.id, run.id), eq(chaosDrillRuns.status, 'running')));
  }
}

/** Checks every running drill (the runtime calls this every few seconds and on alert changes). */
export async function drillTick(ctx: Ctx): Promise<void> {
  const running = await ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.status, 'running')).orderBy(chaosDrillRuns.startedAt).limit(100);
  for (const run of running) await checkDrillRun(ctx, run).catch((err) => ctx.log.warn(`chaos: drill run ${run.id}: ${errorMessage(err)}`));
}

/** Runs drill checks as soon as a drill alert is acknowledged or resolved. Returns an unsubscribe. */
export function watchDrillAlerts(ctx: Ctx): () => void {
  return ctx.bus.subscribe((ev) => {
    if (ev.type !== 'alert' || ev.status === 'triggered' || !ev.summary.startsWith(DRILL_PREFIX)) return;
    void ctx.db
      .select()
      .from(chaosDrillRuns)
      .where(and(eq(chaosDrillRuns.alertId, ev.alertId), eq(chaosDrillRuns.status, 'running')))
      .then(async (rows) => {
        for (const run of rows) await checkDrillRun(ctx, run);
      })
      .catch((err) => ctx.log.warn(`chaos: drill alert ${ev.alertId}: ${errorMessage(err)}`));
  });
}

/** Recent drill runs of a drill (newest first). */
export async function drillRuns(ctx: Ctx, drillId: string, limit = 20): Promise<DrillRunRow[]> {
  return ctx.db.select().from(chaosDrillRuns).where(eq(chaosDrillRuns.drillId, drillId)).orderBy(desc(chaosDrillRuns.startedAt)).limit(limit);
}

/** Drills whose schedule is due. */
export async function dueDrills(ctx: Ctx, now = new Date()): Promise<DrillRow[]> {
  return ctx.db
    .select()
    .from(chaosDrills)
    .where(and(eq(chaosDrills.scheduleEnabled, true), lte(chaosDrills.nextRunAt, now)))
    .limit(20);
}
