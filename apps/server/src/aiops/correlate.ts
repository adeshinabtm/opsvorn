// Puts a new alert into a group with the open alerts it belongs to, and decides whether it still pages.
import { and, eq, gte, inArray, isNull, lt, max, ne, sql } from 'drizzle-orm';
import { alerts, correlationGroups, correlationMembers, correlationRules, pagingAlertState } from '../db/schema';
import { addAlertLog } from '../engine/alert-log';
import type { Ctx } from '../engine/context';
import { decisionOf } from '../paging/routing';
import { effectiveUrgency } from '../paging/urgency';
import type { CorrelationPaging, CorrelationRule } from '../shared/correlation';
import type { Urgency, UrgencyMode } from '../shared/paging';
import { findPartner, MAX_GROUP_MS, type Candidate } from './match';
import { enabledRules } from './rules';
import { NO_TOPOLOGY, quickTopology, subjectRows, toSubject, type SubjectRow } from './subjects';

/** Serializes grouping across server instances (two alerts of one outage often arrive in the same second). */
const LOCK_KEY = 7_042_915_338;
const MAX_OPEN = 500;
/** Prefix of `groupKey` for alerts folded by a correlation rule (a service's own grouping writes other keys). */
export const FOLDED_KEY = 'correlation:';

const urgencyOf = (r: SubjectRow): Urgency =>
  (r.urgency as Urgency | null) ?? effectiveUrgency((r.serviceUrgency as UrgencyMode | null) ?? 'high', r.severity, decisionOf(r.meta)?.urgency);

/**
 * Whether an alert can stay silent under this one: somebody was paged for it and it keeps escalating, or it
 * is about to page. An urgent alert never hides behind one that only notifies quietly.
 */
function canLead(r: SubjectRow, urgency: Urgency, at: Date): boolean {
  if (r.parentAlertId || r.suppressed || r.status === 'resolved' || decisionOf(r.meta)?.suppress) return false;
  if (r.status === 'acknowledged') return true;
  if (!r.escalationPolicyId || (urgency === 'high' && urgencyOf(r) === 'low')) return false;
  if (r.quietNotifiedAt) return true;
  return r.nextEscalationAt !== null && (r.escalationStep >= 0 || r.nextEscalationAt.getTime() <= at.getTime() + 60_000);
}

export interface Correlated {
  groupId: number;
  /** The alert this one joins silently, or null when it pages by itself. */
  parentId: number | null;
}

/**
 * Runs once per alert, after its own service's grouping. `parentId` is the alert that grouping already
 * folded this one into; it then only joins that alert's group.
 */
export async function correlate(ctx: Ctx, alertId: number, own: { urgency: Urgency; parentId: number | null }): Promise<Correlated | null> {
  const rules = await enabledRules(ctx);
  if (!rules.length) return null;
  const topology = rules.some((r) => r.link === 'dependencies') ? await quickTopology(ctx) : NO_TOPOLOGY;

  const found = await ctx.db.transaction(async (tx) => {
    // Without the lock the alert pages as if there were no rules.
    await tx.execute(sql`set local lock_timeout = '3s'`);
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY}::bigint)`);
    const [row] = await subjectRows(tx, eq(alerts.id, alertId), 1);
    if (!row || row.groupId !== null) return null;
    const open = await subjectRows(tx, and(ne(alerts.status, 'resolved'), lt(alerts.id, alertId), gte(alerts.createdAt, new Date(row.createdAt.getTime() - MAX_GROUP_MS))), MAX_OPEN);
    if (!open.length) return null;
    const groupIds = [...new Set(open.map((r) => r.groupId).filter((id): id is number => id !== null))];
    const groups = new Map(
      groupIds.length ? (await tx.select().from(correlationGroups).where(inArray(correlationGroups.id, groupIds))).map((g) => [g.id, g] as const) : [],
    );
    const byId = new Map(open.map((r) => [r.id, r]));
    const subject = toSubject(row, topology);
    const candidates = open.reverse().map((r): Candidate => {
      const group = r.groupId === null ? undefined : groups.get(r.groupId);
      return {
        subject: toSubject(r, topology),
        groupId: group?.id ?? null,
        startedAt: (group?.startedAt ?? r.createdAt).getTime(),
        lastAt: (group?.lastAlertAt ?? r.createdAt).getTime(),
      };
    });

    let hit: { rule: CorrelationRule; partner: SubjectRow; groupId: number | null; why: string } | null = null;
    for (const rule of rules) {
      const partner = findPartner(rule, subject, candidates, topology.graph);
      if (!partner) continue;
      hit = { rule, partner: byId.get(partner.candidate.subject.id)!, groupId: partner.candidate.groupId, why: partner.why };
      break;
    }
    const parent = own.parentId === null ? undefined : byId.get(own.parentId);
    if (!hit) {
      // Grouped by its service: it belongs wherever the alert it joined belongs.
      if (parent?.groupId == null) return null;
      await tx.insert(correlationMembers).values({ alertId, groupId: parent.groupId, why: `joined alert #${parent.id}` }).onConflictDoNothing();
      await tx.update(correlationGroups).set({ lastAlertAt: row.createdAt }).where(eq(correlationGroups.id, parent.groupId));
      return null;
    }

    const { rule, partner, why } = hit;
    let groupId = hit.groupId;
    if (groupId === null) {
      const [group] = await tx
        .insert(correlationGroups)
        .values({ ruleId: rule.id, ruleName: rule.name, title: partner.summary, startedAt: partner.createdAt, lastAlertAt: row.createdAt })
        .returning();
      groupId = group!.id;
      await tx.insert(correlationMembers).values({ alertId: partner.id, groupId, why: 'came first' }).onConflictDoNothing();
      const lead = partner.parentAlertId === null ? undefined : byId.get(partner.parentAlertId);
      if (lead && lead.groupId === null) await tx.insert(correlationMembers).values({ alertId: lead.id, groupId, why: `leads alert #${partner.id}` }).onConflictDoNothing();
    } else {
      await tx.update(correlationGroups).set({ lastAlertAt: row.createdAt }).where(eq(correlationGroups.id, groupId));
    }
    await tx.insert(correlationMembers).values({ alertId, groupId, why }).onConflictDoNothing();
    if (parent && parent.groupId === null) await tx.insert(correlationMembers).values({ alertId: parent.id, groupId, why: `leads alert #${alertId}` }).onConflictDoNothing();
    await tx.update(correlationRules).set({ hits: sql`${correlationRules.hits} + 1`, lastMatchedAt: row.createdAt }).where(eq(correlationRules.id, rule.id));

    const members = open.filter((r) => r.id === partner.id || r.id === partner.parentAlertId || (r.groupId !== null && r.groupId === hit.groupId));
    const leader = own.parentId === null && !row.suppressed ? leaderFor(rule.paging, row, members, own.urgency) : null;
    if (leader) await tx.update(pagingAlertState).set({ parentAlertId: leader.id, groupKey: `${FOLDED_KEY}${groupId}` }).where(eq(pagingAlertState.alertId, alertId));
    return { groupId, rule, partner, why, leader };
  });
  if (!found) return null;

  const { rule, partner, why, leader } = found;
  const [me] = await ctx.db.select({ summary: alerts.summary }).from(alerts).where(eq(alerts.id, alertId));
  if (leader) {
    await addAlertLog(ctx.db, alertId, 'grouped', `Grouped into alert #${leader.id} by the correlation rule "${rule.name}" (${why}); not paged separately`, null, {
      parentAlertId: leader.id,
      correlationGroupId: found.groupId,
    });
    await addAlertLog(ctx.db, leader.id, 'group_child', `Alert #${alertId} grouped into this alert: ${(me?.summary ?? '').slice(0, 200)}`, null, { childAlertId: alertId });
  } else {
    await addAlertLog(ctx.db, alertId, 'correlated', `Related to alert #${partner.id} by the correlation rule "${rule.name}" (${why})`, null, { correlationGroupId: found.groupId });
  }
  return { groupId: found.groupId, parentId: leader?.id ?? null };
}

/** The alert of the group that already pages for this one: the oldest that can lead. */
export function leaderFor(paging: CorrelationPaging, row: SubjectRow, members: SubjectRow[], urgency: Urgency): SubjectRow | null {
  if (paging === 'all') return null;
  const possible = members.filter((r) => r.id !== row.id && canLead(r, urgency, new Date()) && (paging === 'first' || r.serviceId === row.serviceId));
  return possible.sort((a, b) => a.id - b.id)[0] ?? null;
}

/** Closes groups whose alerts are all resolved. */
export async function closeGroups(ctx: Ctx): Promise<number> {
  const done = await ctx.db
    .select({ id: correlationGroups.id, at: max(alerts.resolvedAt) })
    .from(correlationGroups)
    .innerJoin(correlationMembers, eq(correlationMembers.groupId, correlationGroups.id))
    .innerJoin(alerts, eq(alerts.id, correlationMembers.alertId))
    .where(isNull(correlationGroups.resolvedAt))
    .groupBy(correlationGroups.id)
    .having(sql`bool_and(${alerts.status} = 'resolved')`);
  for (const g of done) await ctx.db.update(correlationGroups).set({ resolvedAt: g.at ?? new Date() }).where(eq(correlationGroups.id, g.id));
  return done.length;
}
