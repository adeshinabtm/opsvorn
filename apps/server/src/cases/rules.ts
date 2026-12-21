// Per-project automation: open cases from alerts, triage new cases, react to labels, linked work
// resolving and SLA breaches. Actions taken by a rule never trigger rules again.
import crypto from 'node:crypto';
import { and, eq, inArray, isNull, max, sql } from 'drizzle-orm';
import { alerts, caseActivity, caseLinks, caseProjects, cases } from '../db/schema';
import type { Ctx } from '../engine/context';
import { assertChannels } from '../engine/incident-paging';
import { assertServices } from '../engine/incidents';
import { badRequest, errorMessage, notFound } from '../lib/util';
import {
  CASE_PRIORITIES,
  CASE_SOURCE_KINDS,
  normalizeLabels,
  priorityFromAlert,
  ruleMatches,
  RULE_TRIGGERS,
  type CasePriority,
  type CaseRule,
  type CaseRuleActions,
  type CaseRuleConditions,
  type RuleSubject,
  type RuleTrigger,
} from '../shared/cases';
import { addActivity, assertUser, caseUrl, casesTrack, keyOfCase, listProjects, loadProject, type CaseActor, type CaseRow, type ProjectView } from './core';
import { addComment, addLink, addWatchers, casesLinkedTo, createCase, linkedWorkResolved, notifyProject, updateCase } from './store';

const ruleActor = (rule: CaseRule): CaseActor => ({ userId: null, name: `Rule "${rule.name}"`, via: 'rule' });

// ------------------------------------------------------------------ validation

export interface RuleInput {
  name?: string;
  enabled?: boolean;
  trigger?: RuleTrigger;
  conditions?: CaseRuleConditions;
  actions?: CaseRuleActions;
}

export async function checkRule(ctx: Ctx, project: ProjectView, input: RuleInput, prev?: CaseRule): Promise<CaseRule> {
  const name = (input.name ?? prev?.name ?? '').trim().slice(0, 100);
  if (!name) throw badRequest('Rule name is required');
  const trigger = input.trigger ?? prev?.trigger;
  if (!trigger || !RULE_TRIGGERS.includes(trigger)) throw badRequest('Unknown trigger');
  const c = input.conditions ?? prev?.conditions ?? {};
  const conditions: CaseRuleConditions = {};
  if (c.priorities?.length) {
    if (c.priorities.some((p) => !CASE_PRIORITIES.includes(p))) throw badRequest('Unknown priority in conditions');
    conditions.priorities = [...new Set(c.priorities)];
  }
  if (c.serviceIds?.length) {
    await assertServices(ctx, c.serviceIds);
    conditions.serviceIds = [...new Set(c.serviceIds)];
  }
  if (c.labels?.length) conditions.labels = normalizeLabels(c.labels);
  if (c.text?.trim()) conditions.text = c.text.trim().slice(0, 200);
  if (c.sources?.length) {
    if (c.sources.some((s) => !CASE_SOURCE_KINDS.includes(s))) throw badRequest('Unknown source in conditions');
    conditions.sources = [...new Set(c.sources)];
  }
  if (trigger === 'labeled' && !conditions.labels?.length) throw badRequest('Pick the labels that trigger this rule');

  const a = input.actions ?? prev?.actions ?? {};
  const actions: CaseRuleActions = {};
  if (a.priority) {
    if (!CASE_PRIORITIES.includes(a.priority)) throw badRequest('Unknown priority in actions');
    actions.priority = a.priority;
  }
  if (a.assigneeId !== undefined) {
    await assertUser(ctx.db, a.assigneeId);
    actions.assigneeId = a.assigneeId;
  }
  if (a.team !== undefined) actions.team = a.team?.trim().slice(0, 80) || null;
  if (a.addLabels?.length) actions.addLabels = normalizeLabels(a.addLabels);
  if (a.status) {
    if (!project.statuses.some((s) => s.key === a.status)) throw badRequest(`Unknown status "${a.status}"`);
    actions.status = a.status;
  }
  if (a.comment?.trim()) actions.comment = a.comment.trim().slice(0, 5000);
  if (a.watcherIds?.length) {
    for (const id of a.watcherIds) await assertUser(ctx.db, id);
    actions.watcherIds = [...new Set(a.watcherIds)];
  }
  if (a.notifyChannelIds?.length) {
    await assertChannels(ctx, a.notifyChannelIds);
    actions.notifyChannelIds = [...new Set(a.notifyChannelIds)];
  }
  if (!Object.keys(actions).length && trigger !== 'alert') throw badRequest('Pick at least one action');

  return {
    id: prev?.id ?? crypto.randomUUID(),
    name,
    enabled: input.enabled ?? prev?.enabled ?? true,
    trigger,
    conditions,
    actions,
    fired: prev?.fired ?? 0,
    lastFiredAt: prev?.lastFiredAt ?? null,
  };
}

export async function saveRules(ctx: Ctx, projectId: string, edit: (rules: CaseRule[]) => CaseRule[]): Promise<CaseRule[]> {
  return ctx.mutex.run(`case-project:${projectId}`, async () => {
    const p = await loadProject(ctx.db, projectId);
    const rules = edit(p.rules.map((r) => ({ ...r })));
    await ctx.db.update(caseProjects).set({ rules, updatedAt: new Date() }).where(eq(caseProjects.id, projectId));
    return rules;
  });
}

async function countFired(ctx: Ctx, projectId: string, ruleId: string): Promise<void> {
  // Counters only: a lost increment under heavy concurrency doesn't matter.
  await saveRules(ctx, projectId, (rules) => rules.map((r) => (r.id === ruleId ? { ...r, fired: (r.fired ?? 0) + 1, lastFiredAt: new Date().toISOString() } : r))).catch(
    () => undefined,
  );
}

// ------------------------------------------------------------------ evaluation

async function subjectOf(ctx: Ctx, row: CaseRow, addedLabels?: string[]): Promise<RuleSubject> {
  const links = await ctx.db.select({ kind: caseLinks.kind, ref: caseLinks.ref }).from(caseLinks).where(eq(caseLinks.caseId, row.id));
  const serviceIds = new Set(links.filter((l) => l.kind === 'service').map((l) => l.ref));
  const alertIds = links.filter((l) => l.kind === 'alert').map((l) => Number(l.ref)).filter(Number.isInteger);
  for (const id of alertIds.slice(0, 50)) {
    const [a] = await ctx.db.select({ serviceId: alerts.serviceId }).from(alerts).where(eq(alerts.id, id));
    if (a) serviceIds.add(a.serviceId);
  }
  return {
    priority: row.priority as CasePriority,
    serviceIds: [...serviceIds],
    labels: row.labels,
    text: `${row.title}\n${row.description}`,
    source: row.source?.kind ?? 'manual',
    ...(addedLabels ? { addedLabels } : {}),
  };
}

/** Applies a rule's actions to a case. */
async function applyActions(ctx: Ctx, project: ProjectView, rule: CaseRule, caseId: string, why: string): Promise<void> {
  const actor = ruleActor(rule);
  const a = rule.actions;
  const { row } = await updateCase(
    ctx,
    caseId,
    {
      ...(a.priority ? { priority: a.priority } : {}),
      ...(a.assigneeId !== undefined ? { assigneeId: a.assigneeId } : {}),
      ...(a.team !== undefined ? { team: a.team } : {}),
      ...(a.addLabels?.length ? { addLabels: a.addLabels } : {}),
      ...(a.status ? { status: a.status } : {}),
    },
    actor,
  );
  if (a.watcherIds?.length) await addWatchers(ctx, caseId, a.watcherIds);
  if (a.comment) await addComment(ctx, row, { body: a.comment, source: 'rule', authorName: actor.name }, actor);
  await addActivity(ctx.db, caseId, { type: 'rule', body: `Rule "${rule.name}" ran (${why})`, meta: { ruleId: rule.id, trigger: rule.trigger }, actor });
  if (a.notifyChannelIds?.length) {
    const key = keyOfCase(project.row, row);
    notifyProject(ctx, a.notifyChannelIds, {
      title: `${key}: ${row.title}`,
      text: `Rule "${rule.name}" ran (${why}) in ${project.row.name}.`,
      url: caseUrl(ctx, key),
      severity: row.priority === 'P1' ? 'critical' : row.priority === 'P2' ? 'high' : 'warning',
      fields: [
        { name: 'Priority', value: row.priority },
        { name: 'Status', value: project.statuses.find((s) => s.key === row.status)?.name ?? row.status },
      ],
      dedupKey: `case:${row.id}:rule:${rule.id}`,
    });
  }
  await countFired(ctx, project.row.id, rule.id);
}

const WHY: Record<RuleTrigger, string> = {
  alert: 'an alert fired',
  created: 'the case was created',
  labeled: 'a label was added',
  links_resolved: 'all linked alerts and incidents resolved',
  sla_breached: 'an SLA was breached',
};

/** Runs the project's rules for a trigger on one case. */
export async function fireCaseRules(ctx: Ctx, caseId: string, trigger: Exclude<RuleTrigger, 'alert'>, extra: { addedLabels?: string[] }): Promise<number> {
  const [row] = await ctx.db.select().from(cases).where(eq(cases.id, caseId));
  if (!row) return 0;
  const project = await loadProject(ctx.db, row.projectId);
  const rules = project.rules.filter((r) => r.enabled && r.trigger === trigger);
  if (!rules.length) return 0;
  const subject = await subjectOf(ctx, row, extra.addedLabels);
  let fired = 0;
  for (const rule of rules) {
    if (!ruleMatches(rule.conditions, subject, trigger)) continue;
    try {
      await applyActions(ctx, project, rule, caseId, WHY[trigger]);
      fired += 1;
    } catch (err) {
      ctx.log.warn(`cases: rule "${rule.name}" failed on ${keyOfCase(project.row, row)}: ${errorMessage(err)}`);
      await addActivity(ctx.db, caseId, { type: 'rule', body: `Rule "${rule.name}" failed: ${errorMessage(err)}`, meta: { ruleId: rule.id, error: true }, actor: ruleActor(rule) });
    }
  }
  return fired;
}

/** Opens (or adds to) cases for a newly triggered alert, per matching "alert" rule. */
export async function onAlertTriggered(ctx: Ctx, alertId: number): Promise<number> {
  const [a] = await ctx.db.select().from(alerts).where(eq(alerts.id, alertId));
  if (!a || a.status !== 'triggered') return 0;
  const subject: RuleSubject = { priority: priorityFromAlert(a.severity), serviceIds: [a.serviceId], labels: [], text: a.summary, source: 'alert' };
  let opened = 0;
  for (const project of await listProjects(ctx.db, false)) {
    for (const rule of project.rules.filter((r) => r.enabled && r.trigger === 'alert')) {
      if (!ruleMatches(rule.conditions, subject, 'alert')) continue;
      await ctx.mutex.run(`case-alert:${project.row.id}:${rule.id}`, async () => {
        const already = await ctx.db
          .select({ id: cases.id })
          .from(caseLinks)
          .innerJoin(cases, eq(cases.id, caseLinks.caseId))
          .where(and(eq(caseLinks.kind, 'alert'), eq(caseLinks.ref, String(a.id)), eq(cases.projectId, project.row.id)));
        if (already.length) return;
        const group = `${a.serviceId}:${a.dedupKey}`;
        const [open] = await ctx.db
          .select()
          .from(cases)
          .where(
            and(
              eq(cases.projectId, project.row.id),
              isNull(cases.closedAt),
              sql`${cases.source} ->> 'ruleId' = ${rule.id}`,
              sql`${cases.source} ->> 'group' = ${group}`,
            ),
          )
          .limit(1);
        const actor = ruleActor(rule);
        try {
          if (open) {
            await addLink(ctx, open, { kind: 'alert', ref: String(a.id) }, actor);
            await addActivity(ctx.db, open.id, { type: 'rule', body: `Alert #${a.id} fired again: ${a.summary}`, meta: { ruleId: rule.id, alertId: a.id }, actor });
            return;
          }
          const c = await createCase(ctx, { projectId: project.row.id, source: { kind: 'alert', ref: String(a.id), ruleId: rule.id, group } }, actor);
          await applyActions(ctx, project, rule, c.id, WHY.alert);
          opened += 1;
        } catch (err) {
          ctx.log.warn(`cases: rule "${rule.name}" could not open a case for alert #${a.id}: ${errorMessage(err)}`);
        }
      });
    }
  }
  return opened;
}

/** Runs "links_resolved" rules on open cases linked to an alert or incident that just resolved. */
export async function onLinkedResolved(ctx: Ctx, kind: 'alert' | 'incident', ref: string): Promise<void> {
  const linked = await casesLinkedTo(ctx, kind, ref);
  for (const c of linked) {
    if (c.closedAt) continue;
    const project = await loadProject(ctx.db, c.projectId);
    if (!project.rules.some((r) => r.enabled && r.trigger === 'links_resolved')) continue;
    if (!(await linkedWorkResolved(ctx, c.id))) continue;
    // Incidents report "resolved" on every later touch: run once per batch of linked work.
    const [ran] = await ctx.db
      .select({ at: max(caseActivity.createdAt) })
      .from(caseActivity)
      .where(and(eq(caseActivity.caseId, c.id), eq(caseActivity.type, 'rule'), sql`${caseActivity.meta} ->> 'trigger' = 'links_resolved'`));
    const [newest] = await ctx.db
      .select({ at: max(caseLinks.createdAt) })
      .from(caseLinks)
      .where(and(eq(caseLinks.caseId, c.id), inArray(caseLinks.kind, ['alert', 'incident'])));
    if (ran?.at && newest?.at && ran.at >= newest.at) continue;
    await fireCaseRules(ctx, c.id, 'links_resolved', {});
  }
}

/** Bus listener for alert-driven automation. Returns the unsubscribe function. */
export function startCaseAutomation(ctx: Ctx): () => void {
  return ctx.bus.subscribe((e) => {
    if (e.type === 'alert') {
      if (e.status === 'triggered') casesTrack(ctx, 'alert rules', () => onAlertTriggered(ctx, e.alertId));
      else if (e.status === 'resolved') casesTrack(ctx, 'links resolved', () => onLinkedResolved(ctx, 'alert', String(e.alertId)));
    } else if (e.type === 'incident' && e.status === 'resolved') {
      casesTrack(ctx, 'links resolved', () => onLinkedResolved(ctx, 'incident', e.incidentId));
    }
  });
}

export function ruleOrThrow(project: ProjectView, ruleId: string): CaseRule {
  const r = project.rules.find((x) => x.id === ruleId);
  if (!r) throw notFound('Rule');
  return r;
}
