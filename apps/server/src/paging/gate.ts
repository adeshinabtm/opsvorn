// Decides, before each escalation step, whether an alert should page now: suppression, delays,
// grouping into a parent alert, and urgency against the service's support hours.
import { and, asc, desc, eq, gte, lt, ne } from 'drizzle-orm';
import type { DB } from '../db/client';
import { alertLogs, alerts, pagingAlertState, pagingServiceSettings, services } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import { correlate } from '../aiops/correlate';
import type { Ctx } from '../engine/context';
import { errorMessage, utcTime } from '../lib/util';
import { DEFAULT_SERVICE_SETTINGS, type GroupingMode, type ServicePagingSettings, type Urgency, type UrgencyMode } from '../shared/paging';
import { asText, describeWindow, formatInZone, getPath, inWindow, jaccard, nextWindowStart, summaryTokens } from './conditions';
import { decisionOf } from './routing';
import { effectiveUrgency } from './urgency';

export { effectiveUrgency };

type AlertRow = typeof alerts.$inferSelect;
type ServiceRow = typeof services.$inferSelect;
export type AlertState = typeof pagingAlertState.$inferSelect;

export type GateResult =
  | { kind: 'proceed' }
  | { kind: 'stop' }
  | { kind: 'defer'; until: Date }
  /** Low urgency: notify the first step quietly now; page for real at `until` (or never when null). */
  | { kind: 'quiet'; until: Date | null; message: string };

/** Channel and contact method types that interrupt people; low-urgency alerts skip them. */
export const LOUD_TYPES = new Set(['twilio_sms', 'twilio_voice', 'web_push', 'pushover', 'ntfy', 'pagerduty', 'opsgenie', 'gotify']);

/** The most reliable way to reach a person first. */
const FALLBACK_ORDER = ['twilio_voice', 'twilio_sms', 'web_push', 'pushover', 'ntfy', 'telegram', 'slack', 'teams', 'discord', 'email', 'webhook'];
export const fallbackRank = (type: string) => {
  const i = FALLBACK_ORDER.indexOf(type);
  return i < 0 ? FALLBACK_ORDER.length : i;
};

export async function loadServiceSettings(ctx: Ctx, serviceId: string): Promise<ServicePagingSettings> {
  const [row] = await ctx.db.select().from(pagingServiceSettings).where(eq(pagingServiceSettings.serviceId, serviceId));
  if (!row) return { ...DEFAULT_SERVICE_SETTINGS };
  return {
    groupingMode: (row.groupingMode as GroupingMode) ?? 'off',
    groupingWindowMinutes: row.groupingWindowMinutes,
    groupingFields: row.groupingFields ?? [],
    urgency: (row.urgency as UrgencyMode) ?? 'high',
    supportHours: row.supportHours ?? null,
  };
}

type GroupAlert = Pick<AlertRow, 'summary' | 'source' | 'severity' | 'meta'>;

function groupValue(a: GroupAlert, field: string): string {
  if (field.startsWith('meta.')) return asText(getPath(a.meta ?? {}, field.slice(5)));
  const v = (a as unknown as Record<string, unknown>)[field];
  return asText(v);
}

export function contentKey(a: GroupAlert, fields: string[]): string {
  const list = fields.length ? fields : ['source', 'summary'];
  return list.map((f) => `${f}=${groupValue(a, f).toLowerCase()}`).join('|').slice(0, 500);
}

/** Finds the open top-level alert this one should fold into, if grouping is on for the service. */
export async function findParent(
  ctx: Ctx,
  alert: Pick<AlertRow, 'id' | 'serviceId' | 'createdAt' | 'summary' | 'source' | 'severity' | 'meta'>,
  settings: ServicePagingSettings,
): Promise<{ parent: AlertRow; key: string | null; why: string } | null> {
  if (settings.groupingMode === 'off') return null;
  const windowMs = Math.max(1, settings.groupingWindowMinutes) * 60_000;
  const candidates = await ctx.db
    .select({ alert: alerts, state: pagingAlertState })
    .from(alerts)
    .leftJoin(pagingAlertState, eq(pagingAlertState.alertId, alerts.id))
    .where(
      and(
        eq(alerts.serviceId, alert.serviceId),
        lt(alerts.id, alert.id),
        ne(alerts.status, 'resolved'),
        gte(alerts.createdAt, new Date(alert.createdAt.getTime() - windowMs)),
      ),
    )
    .orderBy(asc(alerts.id))
    .limit(200);
  const eligible = candidates.filter(
    (c) => !(c.state?.parentAlertId || c.state?.suppressed) && decisionOf(c.alert.meta)?.suppress === undefined,
  );
  const minutes = `${settings.groupingWindowMinutes} min`;
  if (settings.groupingMode === 'time') {
    const parent = eligible[0]?.alert;
    return parent ? { parent, key: null, why: `time window of ${minutes}` } : null;
  }
  if (settings.groupingMode === 'content') {
    const key = contentKey(alert, settings.groupingFields);
    const hit = eligible.find((c) => contentKey(c.alert, settings.groupingFields) === key);
    const fields = (settings.groupingFields.length ? settings.groupingFields : ['source', 'summary']).join(', ');
    return hit ? { parent: hit.alert, key, why: `same ${fields} within ${minutes}` } : null;
  }
  const mine = summaryTokens(alert.summary);
  let best: { parent: AlertRow; score: number } | null = null;
  for (const c of eligible) {
    const score = jaccard(mine, summaryTokens(c.alert.summary));
    if (score >= 0.6 && (!best || score > best.score)) best = { parent: c.alert, score };
  }
  return best ? { parent: best.parent, key: null, why: `similar summary (${Math.round(best.score * 100)}% alike) within ${minutes}` } : null;
}

async function firstPass(ctx: Ctx, alert: AlertRow, now: Date): Promise<AlertState> {
  const settings = await loadServiceSettings(ctx, alert.serviceId);
  const decision = decisionOf(alert.meta);
  const urgency = effectiveUrgency(settings.urgency, alert.severity, decision?.urgency);
  const suppressed = decision?.suppress === 'record';
  const delayedUntil = decision?.delayMinutes ? new Date(alert.createdAt.getTime() + decision.delayMinutes * 60_000) : null;

  if (decision?.rules.length) {
    const names = decision.rules.map((r) => `"${r.name}"`).join(', ');
    await addAlertLog(ctx.db, alert.id, 'routed', `Routing rule${decision.rules.length > 1 ? 's' : ''} ${names} matched`, null, { decision });
  }
  if (decision?.routedFrom) {
    const [from] = await ctx.db.select({ name: services.name }).from(services).where(eq(services.id, decision.routedFrom));
    await addAlertLog(ctx.db, alert.id, 'rerouted', `Re-routed from service "${from?.name ?? 'unknown'}"`);
  }
  for (const note of decision?.notes ?? []) await addAlertLog(ctx.db, alert.id, 'note', note, null, { source: 'rule' });
  if (suppressed) {
    await addAlertLog(ctx.db, alert.id, 'suppressed', 'Suppressed by a routing rule: recorded without paging anyone. Escalate it to page.');
  }
  if (delayedUntil && delayedUntil > now) {
    await addAlertLog(ctx.db, alert.id, 'delayed', `Paging waits ${decision!.delayMinutes} min (until ${utcTime(delayedUntil)}). If the alert resolves before then, nobody is paged.`);
  }

  const grouped = suppressed ? null : await ctx.mutex.run(`group:${alert.serviceId}`, async () => {
    const found = await findParent(ctx, alert, settings);
    await ctx.db
      .insert(pagingAlertState)
      .values({ alertId: alert.id, parentAlertId: found?.parent.id ?? null, groupKey: found?.key ?? null, urgency, suppressed, delayedUntil, gatedAt: now })
      .onConflictDoNothing();
    return found;
  });
  if (suppressed) {
    await ctx.db.insert(pagingAlertState).values({ alertId: alert.id, urgency, suppressed, delayedUntil, gatedAt: now }).onConflictDoNothing();
  }
  if (grouped) {
    await addAlertLog(ctx.db, alert.id, 'grouped', `Grouped into alert #${grouped.parent.id} (${grouped.why}); not paged separately`, null, {
      parentAlertId: grouped.parent.id,
    });
    await addAlertLog(ctx.db, grouped.parent.id, 'group_child', `Alert #${alert.id} grouped into this alert: ${alert.summary.slice(0, 200)}`, null, {
      childAlertId: alert.id,
    });
  }
  if (!suppressed) {
    // Correlation only ever saves pages: without an answer the alert pages by itself.
    await correlate(ctx, alert.id, { urgency, parentId: grouped?.parent.id ?? null }).catch((err) => ctx.log.warn(`correlation: alert #${alert.id} was not correlated: ${errorMessage(err)}`));
  }
  const [state] = await ctx.db.select().from(pagingAlertState).where(eq(pagingAlertState.alertId, alert.id));
  return state!;
}

async function escalationRequested(ctx: Ctx, alertId: number): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: alertLogs.id })
    .from(alertLogs)
    .where(and(eq(alertLogs.alertId, alertId), eq(alertLogs.event, 'escalation_requested')))
    .orderBy(desc(alertLogs.id))
    .limit(1);
  return Boolean(row);
}

/**
 * Called by processEscalation (inside the per-alert mutex) once the alert is due and out of maintenance.
 * A manual "escalate" always pages, whatever the gate would otherwise decide.
 */
export async function pagingGate(ctx: Ctx, alert: AlertRow, service: ServiceRow, now: Date): Promise<GateResult> {
  const [existing] = await ctx.db.select().from(pagingAlertState).where(eq(pagingAlertState.alertId, alert.id));
  const state = existing ?? (await firstPass(ctx, alert, now));
  const verdict = await decide(ctx, alert, service, state, now);
  if (verdict.kind === 'proceed') return verdict;
  if (await escalationRequested(ctx, alert.id)) return { kind: 'proceed' };
  return verdict;
}

async function decide(ctx: Ctx, alert: AlertRow, service: ServiceRow, state: AlertState, now: Date): Promise<GateResult> {
  if (state.suppressed) return { kind: 'stop' };
  if (state.parentAlertId) {
    const [parent] = await ctx.db.select({ status: alerts.status }).from(alerts).where(eq(alerts.id, state.parentAlertId));
    if (parent && parent.status !== 'resolved') return { kind: 'stop' };
  }
  if (state.delayedUntil && state.delayedUntil > now) return { kind: 'defer', until: state.delayedUntil };
  if (state.urgency !== 'low') return { kind: 'proceed' };
  const settings = await loadServiceSettings(ctx, service.id);
  const hours = settings.supportHours;
  if (hours && inWindow(now, hours)) return { kind: 'proceed' };
  const until = hours ? nextWindowStart(now, hours) : null;
  if (!state.quietNotifiedAt && alert.escalationStep < 0) return { kind: 'quiet', until, message: quietMessage(until, settings) };
  return until ? { kind: 'defer', until } : { kind: 'stop' };
}

export async function markQuietNotified(ctx: { db: Pick<DB, 'update'> }, alertId: number, at: Date, until: Date | null): Promise<void> {
  await ctx.db.update(pagingAlertState).set({ quietNotifiedAt: at, quietUntil: until }).where(eq(pagingAlertState.alertId, alertId));
}

export function quietMessage(until: Date | null, settings?: ServicePagingSettings): string {
  if (!until) return 'Low urgency: responders were notified quietly (email and chat only); it will not escalate';
  const hours = settings?.supportHours ? ` (${describeWindow(settings.supportHours)})` : '';
  const resumes = formatInZone(until, settings?.supportHours?.timezone ?? 'UTC');
  return `Low urgency outside support hours${hours}: notified quietly now, paging resumes ${resumes} if still open`;
}

export async function alertState(ctx: Ctx, alertId: number): Promise<AlertState | null> {
  const [row] = await ctx.db.select().from(pagingAlertState).where(eq(pagingAlertState.alertId, alertId));
  return row ?? null;
}
