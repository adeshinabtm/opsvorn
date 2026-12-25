// Incident paging and notifications: paging escalation policies or people through the alert pipeline,
// incident rules, and incident messages sent to notification channels.
//
// A page is an ordinary alert, so it inherits everything alerts already do (escalation steps, contact
// method rules, acknowledgement by SMS/voice/links, status updates). Policy pages go to a dedicated
// "Incident paging: <policy>" service that uses the policy; direct pages to people go to a dedicated
// "Incident paging" service without one and notify the person's contact methods straight away.

import { and, asc, eq, inArray, isNull, like, ne, or, sql } from 'drizzle-orm';
import { pgErrorCode } from '../db/client';
import { alertLogs, alerts, channels, escalationPolicies, incidentAlerts, incidentResponders, incidentTimeline, incidents, services, users } from '../db/schema';
import { badRequest, errorMessage } from '../lib/util';
import type { MessageState, OutMessage } from '../notify/messages';
import { providers } from '../notify/providers';
import { SEVERITY_META, STATE_META, ruleMatches, type IncidentSeverity } from '../shared/incidents';
import { addAlertLog } from './alert-log';
import { actedText } from './alert-text';
import { createAlert, escalateAlert, resolveAlert, type Actor } from './alerts';
import { getSetting, loadSystemSettings, setSetting, type Ctx } from './context';
import {
  addTimeline,
  alertSeverityFor,
  incidentUrl,
  keyOf,
  loadRules,
  stateOf,
  track,
  userName,
  type IncidentActor,
  type IncidentRow,
} from './incident-core';
import { notifyUser } from './escalation';

export type ResponderRow = typeof incidentResponders.$inferSelect;

/**
 * Channel types that keep their own per-alert incident state (keyed on alert or monitor ids) or call a
 * phone. Incident messages aren't sent to them; page them through an escalation policy instead.
 */
export const UNSUPPORTED_INCIDENT_CHANNEL_TYPES = new Set(['pagerduty', 'opsgenie', 'twilio_voice']);

const PAGING_SERVICES_KEY = 'incident_paging_services';

const alertActor = (a: IncidentActor): Actor => ({ userId: a.userId, via: a.via, name: a.name, decided: true });

/** The dedicated service incident pages are raised on (created on first use, remembered in settings). */
async function pagingServiceId(ctx: Ctx, policy: { id: string; name: string } | null): Promise<string> {
  const slot = policy?.id ?? 'direct';
  return ctx.mutex.run('incident-paging-services', async () => {
    const map = await getSetting<Record<string, string>>(ctx.db, PAGING_SERVICES_KEY, {});
    const known = map[slot];
    if (known) {
      const [svc] = await ctx.db.select().from(services).where(eq(services.id, known));
      if (svc && (svc.escalationPolicyId ?? null) === (policy?.id ?? null)) return svc.id;
    }
    const [svc] = await ctx.db
      .insert(services)
      .values({
        name: policy ? `Incident paging: ${policy.name}` : 'Incident paging',
        description: policy
          ? `Created by Opsvorn to page the "${policy.name}" escalation policy for incidents.`
          : 'Created by Opsvorn for incident pages sent directly to people.',
        escalationPolicyId: policy?.id ?? null,
      })
      .returning({ id: services.id });
    await setSetting(ctx.db, PAGING_SERVICES_KEY, { ...map, [slot]: svc!.id });
    return svc!.id;
  });
}

const pageSummary = (row: IncidentRow) => `[${keyOf(row)} · ${SEVERITY_META[row.severity as IncidentSeverity]?.label ?? row.severity}] ${row.title}`;

/** The incident's war room (a bridge opened by an integration first), so pages carry the link. */
async function warRoom(ctx: Ctx, incidentId: string): Promise<{ url: string; bridge: boolean } | null> {
  const [l] = await ctx.db
    .select({ meta: incidentTimeline.meta })
    .from(incidentTimeline)
    .where(
      and(
        eq(incidentTimeline.incidentId, incidentId),
        eq(incidentTimeline.type, 'link'),
        sql`${incidentTimeline.meta} ->> 'kind' = 'war_room'`,
        sql`coalesce(${incidentTimeline.meta} ->> 'removed', 'false') <> 'true'`,
      ),
    )
    .orderBy(sql`(${incidentTimeline.meta} ->> 'source' = 'bridge') desc nulls last`, asc(incidentTimeline.seq))
    .limit(1);
  const meta = (l?.meta ?? {}) as { url?: unknown; source?: unknown };
  return typeof meta.url === 'string' && meta.url ? { url: meta.url, bridge: meta.source === 'bridge' } : null;
}

async function pageDetails(ctx: Ctx, row: IncidentRow, message: string, actor: IncidentActor): Promise<string> {
  const room = await warRoom(ctx, row.id);
  return [
    message.trim(),
    `${actor.name} paged you for incident ${keyOf(row)} (${SEVERITY_META[row.severity as IncidentSeverity]?.label ?? row.severity}, ${STATE_META[stateOf(row)].label}).`,
    room ? `${room.bridge ? 'Join the bridge' : 'War room'}: ${room.url}` : '',
    `Open the incident: ${incidentUrl(ctx, row)}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

const pageMeta = (ctx: Ctx, row: IncidentRow) => ({ incidentId: row.id, incident: keyOf(row), url: incidentUrl(ctx, row) });

async function responderFor(ctx: Ctx, incidentId: string, alertId: number): Promise<ResponderRow | undefined> {
  const [r] = await ctx.db
    .select()
    .from(incidentResponders)
    .where(and(eq(incidentResponders.incidentId, incidentId), eq(incidentResponders.alertId, alertId)));
  return r;
}

export async function assertPolicies(ctx: Ctx, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const found = await ctx.db.select({ id: escalationPolicies.id }).from(escalationPolicies).where(inArray(escalationPolicies.id, unique));
  if (found.length !== unique.length) throw badRequest('Escalation policy not found');
}

export async function assertChannels(ctx: Ctx, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const found = await ctx.db.select({ id: channels.id, type: channels.type, name: channels.name }).from(channels).where(inArray(channels.id, unique));
  if (found.length !== unique.length) throw badRequest('Channel not found');
  const bad = found.find((c) => UNSUPPORTED_INCIDENT_CHANNEL_TYPES.has(c.type));
  if (bad) throw badRequest(`Channel "${bad.name}" (${bad.type}) can't receive incident messages; page it through an escalation policy instead`);
}

/** Pages an escalation policy. Paging the same policy again while its page is open returns the existing responder. */
export async function pagePolicy(
  ctx: Ctx,
  row: IncidentRow,
  policyId: string,
  message: string,
  actor: IncidentActor,
): Promise<{ responder: ResponderRow; created: boolean }> {
  const [policy] = await ctx.db
    .select({ id: escalationPolicies.id, name: escalationPolicies.name })
    .from(escalationPolicies)
    .where(eq(escalationPolicies.id, policyId));
  if (!policy) throw badRequest('Escalation policy not found');
  const serviceId = await pagingServiceId(ctx, policy);
  const dedupKey = `incident:${row.id}:policy:${policy.id}`;
  const details = await pageDetails(ctx, row, message, actor);
  const result = await ctx.mutex.run(`incident-page:${dedupKey}`, async () => {
    const { alert, created } = await createAlert(
      ctx,
      {
        serviceId,
        summary: pageSummary(row),
        details,
        severity: alertSeverityFor(row.severity),
        source: 'incident',
        dedupKey,
        meta: pageMeta(ctx, row),
      },
      alertActor(actor),
    );
    if (!created) {
      const existing = await responderFor(ctx, row.id, alert.id);
      if (existing) return { responder: existing, created: false };
    }
    const [responder] = await ctx.db
      .insert(incidentResponders)
      .values({ incidentId: row.id, kind: 'policy', policyId: policy.id, alertId: alert.id, message, requestedBy: actor.userId })
      .returning();
    await addTimeline(ctx.db, row.id, {
      type: 'paged',
      body: `${actor.name} paged ${policy.name} (escalation policy)`,
      meta: { responderId: responder!.id, alertId: alert.id, policyId: policy.id, message },
      authorId: actor.userId,
    });
    return { responder: responder!, created: true };
  });
  if (result.created) await syncAlertLogs(ctx, row.id);
  return result;
}

/** Pages one person through their contact methods. */
export async function pageUser(
  ctx: Ctx,
  row: IncidentRow,
  userId: string,
  message: string,
  actor: IncidentActor,
): Promise<{ responder: ResponderRow; created: boolean }> {
  const [user] = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(eq(users.id, userId));
  if (!user) throw badRequest('User not found');
  const serviceId = await pagingServiceId(ctx, null);
  const dedupKey = `incident:${row.id}:user:${user.id}`;
  const details = await pageDetails(ctx, row, message, actor);
  return ctx.mutex.run(`incident-page:${dedupKey}`, async () => {
    const { alert, created } = await ctx.mutex.run(`dedup:${serviceId}:${dedupKey}`, async () => {
      const findOpen = async () => {
        const [open] = await ctx.db
          .select()
          .from(alerts)
          .where(and(eq(alerts.serviceId, serviceId), eq(alerts.dedupKey, dedupKey), ne(alerts.status, 'resolved')));
        return open;
      };
      const open = await findOpen();
      if (open) return { alert: open, created: false };
      const now = new Date();
      try {
        const [inserted] = await ctx.db
          .insert(alerts)
          .values({
            serviceId,
            dedupKey,
            summary: pageSummary(row),
            details,
            severity: alertSeverityFor(row.severity),
            source: 'incident',
            status: 'triggered',
            escalationStep: 0,
            // Direct pages don't escalate; the person is notified below.
            nextEscalationAt: null,
            meta: pageMeta(ctx, row),
            lastEventAt: now,
          })
          .returning();
        await addAlertLog(ctx.db, inserted!.id, 'created', `Created for the incident by ${actor.name}`, actor.userId);
        return { alert: inserted!, created: true };
      } catch (err) {
        const raced = pgErrorCode(err) === '23505' ? await findOpen() : undefined;
        if (!raced) throw err;
        return { alert: raced, created: false };
      }
    });
    if (!created) {
      const existing = await responderFor(ctx, row.id, alert.id);
      if (existing) return { responder: existing, created: false };
    }
    const notified = await notifyUser(ctx, alert.id, user.id, new Date());
    await addAlertLog(ctx.db, alert.id, 'escalated', `Paged directly for ${keyOf(row)} → ${notified}`, actor.userId, { direct: true });
    const [responder] = await ctx.db
      .insert(incidentResponders)
      .values({ incidentId: row.id, kind: 'user', userId: user.id, alertId: alert.id, message, requestedBy: actor.userId })
      .returning();
    await addTimeline(ctx.db, row.id, {
      type: 'paged',
      body: `${actor.name} paged ${notified}`,
      meta: { responderId: responder!.id, alertId: alert.id, userId: user.id, message },
      authorId: actor.userId,
    });
    if (created) {
      ctx.bus.emit({ type: 'alert', alertId: alert.id, status: 'triggered', summary: alert.summary, serviceId: alert.serviceId, at: new Date().toISOString() });
    }
    ctx.wake.dispatcher();
    return { responder: responder!, created: true };
  });
}

/** Pages a responder again: escalates an open policy page, re-notifies a person, or sends a new page when it was closed. */
export async function repage(ctx: Ctx, row: IncidentRow, responder: ResponderRow, actor: IncidentActor): Promise<ResponderRow> {
  const [alert] = responder.alertId ? await ctx.db.select().from(alerts).where(eq(alerts.id, responder.alertId)) : [];
  const message = responder.message;
  if (!alert || alert.status === 'resolved') {
    if (responder.kind === 'policy' && responder.policyId) return (await pagePolicy(ctx, row, responder.policyId, message, actor)).responder;
    if (responder.kind === 'user' && responder.userId) return (await pageUser(ctx, row, responder.userId, message, actor)).responder;
    throw badRequest('This responder no longer exists');
  }
  if (responder.kind === 'policy') {
    await escalateAlert(ctx, alert.id, alertActor(actor));
    const [policy] = responder.policyId
      ? await ctx.db.select({ name: escalationPolicies.name }).from(escalationPolicies).where(eq(escalationPolicies.id, responder.policyId))
      : [];
    await addTimeline(ctx.db, row.id, {
      type: 'paged',
      body: `${actor.name} escalated the page to ${policy?.name ?? 'a deleted policy'}`,
      meta: { responderId: responder.id, alertId: alert.id, policyId: responder.policyId },
      authorId: actor.userId,
    });
    await syncAlertLogs(ctx, row.id);
    return responder;
  }
  if (!responder.userId) throw badRequest('This responder no longer exists');
  await ctx.mutex.run(`alert:${alert.id}`, async () => {
    const now = new Date();
    await ctx.db
      .update(alerts)
      .set({ status: 'triggered', acknowledgedAt: null, acknowledgedBy: null, updatedAt: now })
      .where(and(eq(alerts.id, alert.id), ne(alerts.status, 'resolved')));
    await addAlertLog(ctx.db, alert.id, 'escalation_requested', actedText('Paged again', actor.name, actor.via), actor.userId);
    const notified = await notifyUser(ctx, alert.id, responder.userId!, now);
    await addAlertLog(ctx.db, alert.id, 'escalated', `Paged directly for ${keyOf(row)} → ${notified}`, actor.userId, { direct: true });
    await addTimeline(ctx.db, row.id, {
      type: 'paged',
      body: `${actor.name} paged ${notified} again`,
      meta: { responderId: responder.id, alertId: alert.id, userId: responder.userId },
      authorId: actor.userId,
    });
  });
  ctx.bus.emit({ type: 'alert', alertId: alert.id, status: 'triggered', summary: alert.summary, serviceId: alert.serviceId, at: new Date().toISOString() });
  ctx.wake.dispatcher();
  return responder;
}

/** Closes a responder's page (resolves its alert); paged people stop being notified. */
export async function release(ctx: Ctx, responder: ResponderRow, actor: IncidentActor): Promise<void> {
  if (!responder.alertId) return;
  await resolveAlert(ctx, responder.alertId, alertActor(actor));
}

/** Closes every open page of an incident (when it is resolved). */
export async function releaseAll(ctx: Ctx, incidentId: string, actor: IncidentActor): Promise<number> {
  const open = await ctx.db
    .select({ alertId: alerts.id })
    .from(incidentResponders)
    .innerJoin(alerts, eq(alerts.id, incidentResponders.alertId))
    .where(and(eq(incidentResponders.incidentId, incidentId), ne(alerts.status, 'resolved')));
  for (const { alertId } of open) await resolveAlert(ctx, alertId, alertActor(actor));
  return open.length;
}

// ------------------------------------------------------------------ alert log mirroring

/** Alert log events copied to the timeline for pages (responder entries). */
const PAGE_EVENTS = new Set(['escalated', 'escalation_stopped', 'escalation_exhausted', 'acknowledged', 'resolved']);
/** Alert log events copied to the timeline for linked alerts (alert entries). */
const LINKED_EVENTS = new Set([...PAGE_EVENTS, 'escalation_requested']);

/** Short label for whoever a responder page targets. */
export async function responderLabels(ctx: Ctx, list: ResponderRow[]): Promise<Map<string, string>> {
  const policyIds = [...new Set(list.map((r) => r.policyId).filter((x): x is string => Boolean(x)))];
  const userIds = [...new Set(list.map((r) => r.userId).filter((x): x is string => Boolean(x)))];
  const policyRows = policyIds.length
    ? await ctx.db.select({ id: escalationPolicies.id, name: escalationPolicies.name }).from(escalationPolicies).where(inArray(escalationPolicies.id, policyIds))
    : [];
  const userRows = userIds.length ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, userIds)) : [];
  const policyName = new Map(policyRows.map((p) => [p.id, p.name]));
  const name = new Map(userRows.map((u) => [u.id, u.name]));
  return new Map(
    list.map((r) => [
      r.id,
      r.kind === 'policy' ? (policyName.get(r.policyId ?? '') ?? 'Deleted policy') : (name.get(r.userId ?? '') ?? 'Deleted user'),
    ]),
  );
}

/**
 * Copies what happened to the incident's pages (escalation steps, acknowledgements, resolution) and to
 * its linked alerts (from when the incident was detected or the alert linked, whichever is earlier) into
 * the timeline, and records the first acknowledgement on the incident. Idempotent: entries are keyed by
 * alert log id. Runs on alert bus events, after paging, and when the timeline is read (escalation steps
 * taken by the background escalation tick don't produce bus events).
 *
 * Returns the number of entries added and whether the incident's first acknowledgement was recorded.
 */
export async function syncAlertLogs(ctx: Ctx, incidentId: string): Promise<{ added: number; acknowledged: boolean }> {
  const none = { added: 0, acknowledged: false };
  return ctx.mutex.run(`incident-sync:${incidentId}`, async () => {
    const [row] = await ctx.db.select().from(incidents).where(eq(incidents.id, incidentId));
    if (!row) return none;
    const pages = await ctx.db.select().from(incidentResponders).where(eq(incidentResponders.incidentId, incidentId));
    const linked = await ctx.db.select().from(incidentAlerts).where(eq(incidentAlerts.incidentId, incidentId));
    const alertIds = [...new Set([...pages.map((p) => p.alertId), ...linked.map((l) => l.alertId)].filter((x): x is number => x !== null))];
    if (!alertIds.length) return none;
    const logs = await ctx.db
      .select()
      .from(alertLogs)
      .where(and(inArray(alertLogs.alertId, alertIds), inArray(alertLogs.event, [...LINKED_EVENTS])))
      .orderBy(asc(alertLogs.id));
    if (!logs.length) return none;
    const have = new Set(
      (
        await ctx.db
          .select({ key: incidentTimeline.key })
          .from(incidentTimeline)
          .where(and(eq(incidentTimeline.incidentId, incidentId), like(incidentTimeline.key, 'alertlog:%')))
      ).map((r) => r.key),
    );
    const labels = await responderLabels(ctx, pages);
    const detected = (row.detectedAt ?? row.createdAt).getTime();
    let added = 0;
    let firstAck: Date | null = null;
    for (const log of logs) {
      const key = `alertlog:${log.id}`;
      if (have.has(key) || (log.meta as { direct?: boolean } | null)?.direct) continue;
      const page = pages.find((p) => p.alertId === log.alertId);
      const link = page ? undefined : linked.find((l) => l.alertId === log.alertId);
      if (page ? !PAGE_EVENTS.has(log.event) : !link || log.createdAt.getTime() < Math.min(link.linkedAt.getTime(), detected)) continue;
      const id = page
        ? await addTimeline(ctx.db, incidentId, {
            type: 'responder',
            body: `${labels.get(page.id)}: ${log.message}`,
            key,
            at: log.createdAt,
            meta: { responderId: page.id, alertId: log.alertId, event: log.event },
          })
        : await addTimeline(ctx.db, incidentId, {
            type: 'alert',
            body: `Alert #${log.alertId}: ${log.message}`,
            key,
            at: log.createdAt,
            meta: { alertId: log.alertId, event: log.event },
          });
      if (!id) continue;
      added += 1;
      if (log.event === 'acknowledged' && (!row.resolvedAt || log.createdAt <= row.resolvedAt) && (!firstAck || log.createdAt < firstAck)) {
        firstAck = log.createdAt;
      }
    }
    let acknowledged = false;
    if (firstAck && !row.acknowledgedAt) {
      // Keeps the real time, even before the declaration: on-call usually acknowledges the alert, then declares.
      const done = await ctx.db
        .update(incidents)
        .set({ acknowledgedAt: firstAck })
        .where(and(eq(incidents.id, incidentId), isNull(incidents.acknowledgedAt)))
        .returning({ id: incidents.id });
      acknowledged = done.length > 0;
    }
    return { added, acknowledged };
  });
}

// ------------------------------------------------------------------ channel messages

/** Builds the message incident rules and the declare dialog send to notification channels. */
export async function incidentMessage(ctx: Ctx, row: IncidentRow, headline: string, state: MessageState, text?: string): Promise<OutMessage> {
  const key = keyOf(row);
  const sev = SEVERITY_META[row.severity as IncidentSeverity]?.label ?? row.severity;
  const commander = await userName(ctx.db, row.commanderId);
  const svc = row.serviceIds.length
    ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, row.serviceIds))
    : [];
  const url = incidentUrl(ctx, row);
  const fields = [
    { name: 'Severity', value: sev },
    { name: 'State', value: STATE_META[stateOf(row)].label },
    { name: 'Commander', value: commander ?? 'Unassigned' },
  ];
  if (svc.length) fields.push({ name: 'Services', value: svc.map((s) => s.name).join(', ') });
  if (row.customerImpact) fields.push({ name: 'Customer impact', value: row.impactScope.trim() || 'Yes' });
  const body = (text ?? row.summary).trim() || row.title;
  return {
    kind: 'incident',
    state,
    title: `[Opsvorn] ${key} ${headline}: ${row.title}`,
    text: body.length > 1500 ? `${body.slice(0, 1499)}…` : body,
    shortText: `Opsvorn ${key} (${sev}) ${headline}: ${row.title}`.slice(0, 160),
    severity: alertSeverityFor(row.severity),
    url,
    dedupKey: `incident:${row.id}`,
    fields,
    data: {
      incident: {
        id: row.id,
        key,
        number: row.number,
        title: row.title,
        severity: row.severity,
        state: stateOf(row),
        status: row.status,
        customerImpact: row.customerImpact,
        serviceIds: row.serviceIds,
        tags: row.tags,
        url,
      },
    },
  };
}

/** Sends a message to channels in the background, recording each delivery on the timeline. */
export function sendToChannels(ctx: Ctx, row: IncidentRow, channelIds: string[], build: () => Promise<OutMessage>, reason: string): void {
  const ids = [...new Set(channelIds)];
  if (!ids.length) return;
  track(ctx, 'channel notification', async () => {
    const msg = await build();
    const list = await ctx.db.select().from(channels).where(inArray(channels.id, ids));
    const settings = await loadSystemSettings(ctx.db);
    for (const ch of list) {
      const meta = { channelId: ch.id, channelType: ch.type, reason };
      const note = (ok: boolean, body: string, error?: string) =>
        addTimeline(ctx.db, row.id, { type: 'notified', body, meta: { ...meta, ok, ...(error ? { error } : {}) } });
      const provider = providers[ch.type];
      if (!ch.enabled) {
        await note(false, `Skipped channel "${ch.name}": it is disabled (${reason})`);
        continue;
      }
      if (!provider || UNSUPPORTED_INCIDENT_CHANNEL_TYPES.has(ch.type)) {
        await note(false, `Skipped channel "${ch.name}": ${ch.type} channels can't receive incident messages (${reason})`);
        continue;
      }
      try {
        await provider.send(ch.config as Record<string, unknown>, msg, { settings, baseUrl: ctx.config.baseUrl });
        ctx.metrics.notificationsSent += 1;
        await note(true, `Notified channel "${ch.name}" (${reason})`);
      } catch (err) {
        const error = errorMessage(err).slice(0, 300);
        ctx.metrics.notificationsFailed += 1;
        await note(false, `Failed to notify channel "${ch.name}" (${reason}): ${error}`, error);
      }
    }
  });
}

// ------------------------------------------------------------------ rules

/**
 * Fires the incident rules that match the incident and haven't fired for it yet: pages their policies
 * and notifies their channels. Rules never fire for resolved incidents. Returns the fired rule ids.
 * `headline` describes what just happened ("declared", "is now SEV-1") in the channel message.
 */
export async function applyRules(ctx: Ctx, row: IncidentRow, headline = 'declared'): Promise<string[]> {
  if (stateOf(row) === 'resolved') return [];
  const rules = await loadRules(ctx.db);
  const subject = { severity: row.severity as IncidentSeverity, serviceIds: row.serviceIds, tags: row.tags, private: row.private };
  const fired: string[] = [];
  for (const rule of rules) {
    if (!ruleMatches(rule, subject)) continue;
    const entry = await addTimeline(ctx.db, row.id, {
      type: 'rule',
      key: `rule:${rule.id}`,
      body: `Rule "${rule.name}" matched`,
      meta: { ruleId: rule.id, channelIds: rule.actions.channelIds, policyIds: rule.actions.pagePolicyIds },
    });
    if (!entry) continue;
    fired.push(rule.id);
    const actor: IncidentActor = { userId: null, name: `Rule "${rule.name}"`, via: 'incident rule' };
    for (const policyId of rule.actions.pagePolicyIds) {
      try {
        await pagePolicy(ctx, row, policyId, `Paged automatically by the incident rule "${rule.name}".`, actor);
      } catch (err) {
        await addTimeline(ctx.db, row.id, { type: 'rule', body: `Rule "${rule.name}" could not page a policy: ${errorMessage(err)}`, meta: { ruleId: rule.id, policyId } });
      }
    }
    sendToChannels(ctx, row, rule.actions.channelIds, () => incidentMessage(ctx, row, headline, 'triggered'), `rule "${rule.name}"`);
  }
  return fired;
}

/**
 * Tells channels about a state or severity change: the ones notified when the incident was declared
 * and those of fired rules that opted in.
 */
export async function notifyIncidentChannels(ctx: Ctx, row: IncidentRow, headline: string, text: string): Promise<void> {
  const entries = await ctx.db
    .select({ key: incidentTimeline.key, meta: incidentTimeline.meta })
    .from(incidentTimeline)
    .where(and(eq(incidentTimeline.incidentId, row.id), or(eq(incidentTimeline.key, 'declared'), like(incidentTimeline.key, 'rule:%'))));
  const declared = entries.find((e) => e.key === 'declared')?.meta.channelIds;
  const fired = new Set(entries.filter((e) => e.key !== 'declared').map((e) => e.key!.slice(5)));
  const rules = fired.size ? (await loadRules(ctx.db)).filter((r) => r.enabled && r.actions.notifyStateChanges && fired.has(r.id)) : [];
  const channelIds = [...(Array.isArray(declared) ? declared.filter((id): id is string => typeof id === 'string') : []), ...rules.flatMap((r) => r.actions.channelIds)];
  if (!channelIds.length) return;
  const state = stateOf(row);
  const msgState: MessageState = state === 'resolved' ? 'resolved' : state === 'stable' ? 'acknowledged' : 'triggered';
  sendToChannels(ctx, row, channelIds, () => incidentMessage(ctx, row, headline, msgState, text), 'state change');
}
