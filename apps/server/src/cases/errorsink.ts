// "Create case" on an error tracking issue opens a case in case management: in the project whose
// default team owns the issue's service, else the oldest active project. With no case project the
// errors module falls back to declaring an incident.
import { asc, eq } from 'drizzle-orm';
import { caseProjects } from '../db/schema';
import type { CasePriority } from '../shared/cases';
import { setErrorCaseSink, type ErrorCaseInput } from '../telemetry/errors/integrations';
import { caseKey } from '../shared/cases';
import { createCase } from './store';

const PRIORITY: Record<ErrorCaseInput['priority'], CasePriority> = { high: 'P2', medium: 'P3', low: 'P4' };

setErrorCaseSink(async (ctx, input, actor) => {
  const projects = await ctx.db
    .select({ id: caseProjects.id, key: caseProjects.key, defaultTeam: caseProjects.defaultTeam })
    .from(caseProjects)
    .where(eq(caseProjects.archived, false))
    .orderBy(asc(caseProjects.createdAt));
  const project = (input.team && projects.find((p) => p.defaultTeam === input.team)) || projects[0];
  if (!project) return null;
  const row = await createCase(
    ctx,
    {
      projectId: project.id,
      title: input.title,
      description: input.description,
      priority: PRIORITY[input.priority] ?? 'P3',
      ...(input.assigneeId ? { assigneeId: input.assigneeId } : {}),
      ...(input.team ? { team: input.team } : {}),
      labels: input.labels,
      links: [{ kind: 'url', ref: input.url, title: `Error issue ${input.shortId}` }],
    },
    { userId: actor.userId, name: actor.name, via: actor.userId ? 'web' : 'system' },
  );
  const key = caseKey(project.key, row.number);
  return { kind: 'case', id: row.id, url: `/cases/${key}`, title: `${key} ${row.title}` };
});
