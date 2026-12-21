// SLA breach sweep: each response/resolution breach of an open case is recorded once, announced on
// the project's notification channels and fed to "sla_breached" automation rules.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { caseProjects, cases } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import { caseSla, formatSlaDuration, statusDef } from '../shared/cases';
import { addActivity, caseUrl, keyOfCase, listProjects, SYSTEM } from './core';
import { unclaimedBreachSql } from './query';
import { fireCaseRules } from './rules';
import { notifyProject } from './store';

const CLOCK_LABEL = { response: 'response', resolution: 'resolution' } as const;

export async function checkSlaBreaches(ctx: Ctx, now = new Date(), limit = 200): Promise<number> {
  const rows = await ctx.db
    .select({ c: cases })
    .from(cases)
    .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
    .where(and(isNull(cases.closedAt), eq(caseProjects.archived, false), unclaimedBreachSql(now)))
    .orderBy(sql`${cases.createdAt} asc`)
    .limit(limit);
  if (!rows.length) return 0;
  const projects = new Map((await listProjects(ctx.db, true)).map((p) => [p.row.id, p]));
  let fired = 0;
  for (const { c } of rows) {
    const project = projects.get(c.projectId);
    if (!project) continue;
    const sla = caseSla(c, project.slas, now.getTime());
    const fresh = (['response', 'resolution'] as const).filter((k) => sla[k].state === 'breached' && !c.breaches.includes(k));
    if (!fresh.length) continue;
    // Claim the breach first so a second sweep (or another node) can't announce it again.
    const claimed = await ctx.db
      .update(cases)
      .set({ breaches: [...c.breaches, ...fresh] })
      .where(and(eq(cases.id, c.id), sql`${cases.breaches}::text = ${JSON.stringify(c.breaches)}`))
      .returning({ id: cases.id });
    if (!claimed.length) continue;
    fired += fresh.length;
    const key = keyOfCase(project.row, c);
    const status = statusDef(project.statuses, c.status);
    for (const k of fresh) {
      const clock = sla[k];
      const target = clock.targetMins ? formatSlaDuration(clock.targetMins * 60_000) : '';
      await addActivity(ctx.db, c.id, {
        type: 'sla',
        body: `The ${CLOCK_LABEL[k]} SLA (${target}) for ${c.priority} was breached`,
        meta: { clock: k, dueAt: clock.dueAt, targetMins: clock.targetMins },
        actor: SYSTEM,
      });
      notifyProject(ctx, project.row.notifyChannelIds, {
        title: `${key} breached its ${CLOCK_LABEL[k]} SLA`,
        text: `${c.title} (${c.priority}, ${status.name}) was due ${k === 'response' ? 'a first response' : 'to be closed'} within ${target}.`,
        url: caseUrl(ctx, key),
        severity: c.priority === 'P1' ? 'critical' : c.priority === 'P2' ? 'high' : 'warning',
        fields: [
          { name: 'Priority', value: c.priority },
          { name: 'Status', value: status.name },
          { name: 'Due', value: clock.dueAt ?? '' },
        ],
        dedupKey: `case:${c.id}:sla:${k}`,
      });
    }
    try {
      await fireCaseRules(ctx, c.id, 'sla_breached', {});
    } catch (err) {
      ctx.log.warn(`cases: sla_breached rules failed for ${key}: ${errorMessage(err)}`);
    }
  }
  return fired;
}
