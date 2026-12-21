// Saved case views (filters + layout, private or shared) and case templates.
import { and, asc, eq, or } from 'drizzle-orm';
import { caseProjects, caseTemplates, caseViews, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, forbidden, notFound } from '../lib/util';
import {
  CASE_PRIORITIES,
  CASE_SORTS,
  CASE_SOURCE_KINDS,
  normalizeLabels,
  STATUS_CATEGORIES,
  type CaseFilters,
  type CasePriority,
  type CaseTemplate,
  type CaseView,
} from '../shared/cases';
import { assertUser } from './core';

// ------------------------------------------------------------------ filters

const strs = (v: unknown, max = 50): string[] =>
  Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .map((x) => x.trim().slice(0, 200))
        .slice(0, max)
    : [];

/** Keeps only known filter fields with sane values (saved views and query strings share this). */
export function cleanFilters(input: unknown): CaseFilters {
  const f = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out: CaseFilters = {};
  if (typeof f.q === 'string' && f.q.trim()) out.q = f.q.trim().slice(0, 200);
  if (typeof f.projectId === 'string' && f.projectId) out.projectId = f.projectId;
  const statuses = strs(f.statuses);
  if (statuses.length) out.statuses = statuses;
  const categories = strs(f.categories).filter((c) => STATUS_CATEGORIES.includes(c as never)) as CaseFilters['categories'];
  if (categories?.length) out.categories = categories;
  const priorities = strs(f.priorities).filter((p) => CASE_PRIORITIES.includes(p as never)) as CasePriority[];
  if (priorities.length) out.priorities = priorities;
  const assignees = strs(f.assignees);
  if (assignees.length) out.assignees = assignees;
  const teams = strs(f.teams);
  if (teams.length) out.teams = teams;
  const labels = normalizeLabels(strs(f.labels));
  if (labels.length) out.labels = labels;
  if (f.sla === 'breached' || f.sla === 'at_risk') out.sla = f.sla;
  const sources = strs(f.sources).filter((s) => CASE_SOURCE_KINDS.includes(s as never)) as CaseFilters['sources'];
  if (sources?.length) out.sources = sources;
  if (f.watching === true || f.watching === 'true' || f.watching === '1') out.watching = true;
  if (CASE_SORTS.includes(f.sort as never)) out.sort = f.sort as CaseFilters['sort'];
  return out;
}

/** Reads filters from a query string (comma separated lists). */
export function filtersFromQuery(q: Record<string, unknown>): CaseFilters {
  const list = (v: unknown) => (typeof v === 'string' ? v.split(',').map((x) => x.trim()) : Array.isArray(v) ? v : undefined);
  return cleanFilters({
    q: q.q,
    projectId: q.projectId ?? q.project,
    statuses: list(q.statuses ?? q.status),
    categories: list(q.categories ?? q.category),
    priorities: list(q.priorities ?? q.priority),
    assignees: list(q.assignees ?? q.assignee),
    teams: list(q.teams ?? q.team),
    labels: list(q.labels ?? q.label),
    sla: q.sla,
    sources: list(q.sources ?? q.source),
    watching: q.watching,
    sort: q.sort,
  });
}

// ------------------------------------------------------------------ views

type ViewRow = typeof caseViews.$inferSelect;

function viewOut(v: ViewRow, ownerName: string): CaseView {
  return {
    id: v.id,
    name: v.name,
    ownerId: v.ownerId,
    ownerName,
    shared: v.shared,
    layout: v.layout === 'board' ? 'board' : 'list',
    filters: cleanFilters(v.filters),
    createdAt: v.createdAt.toISOString(),
  };
}

export async function listViews(ctx: Ctx, userId: string): Promise<CaseView[]> {
  const rows = await ctx.db
    .select({ v: caseViews, owner: users.name })
    .from(caseViews)
    .innerJoin(users, eq(users.id, caseViews.ownerId))
    .where(or(eq(caseViews.ownerId, userId), eq(caseViews.shared, true)))
    .orderBy(asc(caseViews.name));
  return rows.map((r) => viewOut(r.v, r.owner));
}

export interface ViewInput {
  name?: string;
  shared?: boolean;
  layout?: 'list' | 'board';
  filters?: unknown;
}

const viewName = (n: string | undefined) => {
  const name = (n ?? '').trim().slice(0, 80);
  if (!name) throw badRequest('Name the view');
  return name;
};

export async function createView(ctx: Ctx, userId: string, input: ViewInput): Promise<CaseView> {
  const [row] = await ctx.db
    .insert(caseViews)
    .values({
      name: viewName(input.name),
      ownerId: userId,
      shared: Boolean(input.shared),
      layout: input.layout === 'board' ? 'board' : 'list',
      filters: cleanFilters(input.filters),
    })
    .returning();
  const [u] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, userId));
  return viewOut(row!, u?.name ?? '');
}

async function ownView(ctx: Ctx, id: string, user: { id: string; admin: boolean }): Promise<ViewRow> {
  const [row] = await ctx.db.select().from(caseViews).where(eq(caseViews.id, id));
  if (!row || (row.ownerId !== user.id && !row.shared)) throw notFound('View');
  if (row.ownerId !== user.id && !user.admin) throw forbidden('Only the owner (or an admin) can change a shared view');
  return row;
}

export async function updateView(ctx: Ctx, id: string, user: { id: string; admin: boolean }, input: ViewInput): Promise<CaseView> {
  await ownView(ctx, id, user);
  const set: Partial<typeof caseViews.$inferInsert> = { updatedAt: new Date() };
  if (input.name !== undefined) set.name = viewName(input.name);
  if (input.shared !== undefined) set.shared = Boolean(input.shared);
  if (input.layout !== undefined) set.layout = input.layout === 'board' ? 'board' : 'list';
  if (input.filters !== undefined) set.filters = cleanFilters(input.filters);
  const [row] = await ctx.db.update(caseViews).set(set).where(eq(caseViews.id, id)).returning();
  const [u] = await ctx.db.select({ name: users.name }).from(users).where(eq(users.id, row!.ownerId));
  return viewOut(row!, u?.name ?? '');
}

export async function deleteView(ctx: Ctx, id: string, user: { id: string; admin: boolean }): Promise<void> {
  await ownView(ctx, id, user);
  await ctx.db.delete(caseViews).where(eq(caseViews.id, id));
}

// ------------------------------------------------------------------ templates

type TemplateRow = typeof caseTemplates.$inferSelect;

function templateOut(t: TemplateRow): CaseTemplate {
  return {
    id: t.id,
    projectId: t.projectId,
    name: t.name,
    title: t.title,
    description: t.description,
    priority: t.priority as CasePriority,
    labels: t.labels,
    team: t.team,
    assigneeId: t.assigneeId,
    createdAt: t.createdAt.toISOString(),
  };
}

export async function listTemplates(ctx: Ctx, projectId?: string): Promise<CaseTemplate[]> {
  const rows = await ctx.db.select().from(caseTemplates).orderBy(asc(caseTemplates.name));
  return rows.filter((t) => !projectId || !t.projectId || t.projectId === projectId).map(templateOut);
}

export interface TemplateInput {
  projectId?: string | null;
  name?: string;
  title?: string;
  description?: string;
  priority?: CasePriority;
  labels?: string[];
  team?: string | null;
  assigneeId?: string | null;
}

async function checkTemplate(ctx: Ctx, input: TemplateInput, partial: boolean): Promise<Partial<typeof caseTemplates.$inferInsert>> {
  const out: Partial<typeof caseTemplates.$inferInsert> = {};
  if (input.name !== undefined || !partial) {
    const name = (input.name ?? '').trim().slice(0, 80);
    if (!name) throw badRequest('Name the template');
    out.name = name;
  }
  if (input.projectId !== undefined) {
    if (input.projectId) {
      const [p] = await ctx.db.select({ id: caseProjects.id }).from(caseProjects).where(eq(caseProjects.id, input.projectId));
      if (!p) throw notFound('Project');
    }
    out.projectId = input.projectId || null;
  }
  if (input.title !== undefined) out.title = input.title.replace(/\s+/g, ' ').trim().slice(0, 300);
  if (input.description !== undefined) {
    if (input.description.length > 50_000) throw badRequest('Description is too long');
    out.description = input.description;
  }
  if (input.priority !== undefined) {
    if (!CASE_PRIORITIES.includes(input.priority)) throw badRequest('Use a priority from P1 to P5');
    out.priority = input.priority;
  }
  if (input.labels !== undefined) out.labels = normalizeLabels(input.labels);
  if (input.team !== undefined) out.team = input.team?.trim().slice(0, 80) || null;
  if (input.assigneeId !== undefined) {
    await assertUser(ctx.db, input.assigneeId);
    out.assigneeId = input.assigneeId || null;
  }
  return out;
}

export async function createTemplate(ctx: Ctx, input: TemplateInput): Promise<CaseTemplate> {
  const values = await checkTemplate(ctx, input, false);
  const [row] = await ctx.db
    .insert(caseTemplates)
    .values(values as typeof caseTemplates.$inferInsert)
    .returning();
  return templateOut(row!);
}

export async function updateTemplate(ctx: Ctx, id: string, input: TemplateInput): Promise<CaseTemplate> {
  const set = await checkTemplate(ctx, input, true);
  const [row] = await ctx.db
    .update(caseTemplates)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(caseTemplates.id, id))
    .returning();
  if (!row) throw notFound('Template');
  return templateOut(row);
}

export async function deleteTemplate(ctx: Ctx, id: string): Promise<void> {
  const gone = await ctx.db.delete(caseTemplates).where(and(eq(caseTemplates.id, id))).returning({ id: caseTemplates.id });
  if (!gone.length) throw notFound('Template');
}
