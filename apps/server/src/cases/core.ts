import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { DB } from '../db/client';
import { caseActivity, caseProjects, cases, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage, notFound } from '../lib/util';
import {
  caseKey,
  DEFAULT_SLAS,
  emptySync,
  normalizeSlas,
  normalizeStatuses,
  parseCaseKey,
  type CaseProjectSummary,
  type CaseRule,
  type ProjectSync,
  type UserRef,
} from '../shared/cases';

export type CaseRow = typeof cases.$inferSelect;
export type ProjectRow = typeof caseProjects.$inferSelect;

/** Who changed a case: a person (web or API), an automation rule, or a synced system. */
export interface CaseActor {
  userId: string | null;
  name: string;
  via: 'web' | 'api' | 'rule' | 'jira' | 'servicenow' | 'slack' | 'system';
  /** Connection the change came from, so it isn't echoed back to the same ticket. */
  connectionId?: string;
}

export const SYSTEM: CaseActor = { userId: null, name: 'Opsvorn', via: 'system' };

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const keyOfCase = (project: Pick<ProjectRow, 'key'>, row: Pick<CaseRow, 'number'>) => caseKey(project.key, row.number);
export const caseUrl = (ctx: Ctx, key: string) => `${ctx.config.baseUrl.replace(/\/$/, '')}/cases/${key}`;

export interface ProjectView {
  row: ProjectRow;
  statuses: ReturnType<typeof normalizeStatuses>;
  slas: ReturnType<typeof normalizeSlas>;
  sync: ProjectSync;
  rules: CaseRule[];
}

export function projectView(row: ProjectRow): ProjectView {
  return {
    row,
    statuses: normalizeStatuses(row.statuses),
    slas: normalizeSlas(Object.keys(row.slas ?? {}).length ? row.slas : DEFAULT_SLAS),
    sync: { ...emptySync(), ...(row.sync ?? {}) },
    rules: Array.isArray(row.rules) ? row.rules : [],
  };
}

export async function loadProject(db: DB, id: string): Promise<ProjectView> {
  const [row] = await db.select().from(caseProjects).where(eq(caseProjects.id, id));
  if (!row) throw notFound('Project');
  return projectView(row);
}

/** Finds a project by id or key (OPS). */
export async function findProject(db: DB, ref: string): Promise<ProjectView | null> {
  const where = UUID_RE.test(ref) ? eq(caseProjects.id, ref) : eq(caseProjects.key, ref.trim().toUpperCase());
  const [row] = await db.select().from(caseProjects).where(where);
  return row ? projectView(row) : null;
}

/** Finds a case by id or key (OPS-12, case-insensitive). */
export async function findCase(db: DB, ref: string): Promise<{ row: CaseRow; project: ProjectView } | null> {
  let row: CaseRow | undefined;
  if (UUID_RE.test(ref)) {
    [row] = await db.select().from(cases).where(eq(cases.id, ref));
  } else {
    const k = parseCaseKey(ref);
    if (!k) return null;
    const [hit] = await db
      .select({ c: cases })
      .from(cases)
      .innerJoin(caseProjects, eq(caseProjects.id, cases.projectId))
      .where(and(eq(caseProjects.key, k.key), eq(cases.number, k.number)));
    row = hit?.c;
  }
  if (!row) return null;
  return { row, project: await loadProject(db, row.projectId) };
}

export async function requireCase(db: DB, ref: string): Promise<{ row: CaseRow; project: ProjectView }> {
  const hit = await findCase(db, ref);
  if (!hit) throw notFound('Case');
  return hit;
}

export function projectSummary(p: ProjectView, counts?: CaseProjectSummary['counts']): CaseProjectSummary {
  return {
    id: p.row.id,
    key: p.row.key,
    name: p.row.name,
    description: p.row.description,
    statuses: p.statuses,
    slas: p.slas,
    rules: p.rules,
    sync: p.sync,
    notifyChannelIds: p.row.notifyChannelIds,
    defaultAssigneeId: p.row.defaultAssigneeId,
    defaultTeam: p.row.defaultTeam,
    archived: p.row.archived,
    counts: counts ?? { open: 0, active: 0, done: 0, breached: 0 },
    createdAt: p.row.createdAt.toISOString(),
  };
}

export async function addActivity(
  db: DB,
  caseId: string,
  e: { type: string; body: string; meta?: Record<string, unknown>; actor: CaseActor; at?: Date },
): Promise<void> {
  await db.insert(caseActivity).values({
    caseId,
    type: e.type,
    body: e.body,
    meta: { ...(e.meta ?? {}), via: e.actor.via },
    actorId: e.actor.userId,
    actorName: e.actor.name,
    ...(e.at ? { createdAt: e.at } : {}),
  });
}

export async function userRefs(db: DB, ids: Array<string | null | undefined>): Promise<Map<string, UserRef>> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (!unique.length) return new Map();
  const list = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, unique));
  return new Map(list.map((u) => [u.id, u]));
}

export async function userRef(db: DB, id: string | null | undefined): Promise<UserRef | null> {
  if (!id) return null;
  return (await userRefs(db, [id])).get(id) ?? null;
}

export async function assertUser(db: DB, id: string | null | undefined): Promise<void> {
  if (!id) return;
  const [u] = await db.select({ id: users.id }).from(users).where(eq(users.id, id));
  if (!u) throw notFound('User');
}

/** Atomically takes the next case number of a project. */
export async function nextCaseNumber(db: DB, projectId: string): Promise<number> {
  const [p] = await db
    .update(caseProjects)
    .set({ nextNumber: sql`${caseProjects.nextNumber} + 1` })
    .where(eq(caseProjects.id, projectId))
    .returning({ next: caseProjects.nextNumber });
  if (!p) throw notFound('Project');
  return p.next - 1;
}

export async function listProjects(db: DB, includeArchived = true): Promise<ProjectView[]> {
  const rows = await db
    .select()
    .from(caseProjects)
    .where(includeArchived ? undefined : eq(caseProjects.archived, false))
    .orderBy(asc(caseProjects.archived), asc(caseProjects.key));
  return rows.map(projectView);
}

export async function latestCases(db: DB, limit: number): Promise<CaseRow[]> {
  return db.select().from(cases).orderBy(desc(cases.updatedAt)).limit(limit);
}

// ------------------------------------------------------------------ background work

const pending = new WeakMap<Ctx, Set<Promise<unknown>>>();

/** Runs work in the background (ticket sync, Slack and Teams calls); failures are logged. */
export function casesTrack(ctx: Ctx, label: string, work: () => Promise<unknown>): void {
  let set = pending.get(ctx);
  if (!set) pending.set(ctx, (set = new Set()));
  const p = work().catch((err: unknown) => ctx.log.warn(`cases: ${label} failed: ${errorMessage(err)}`));
  set.add(p);
  void p.finally(() => set!.delete(p));
}

/** Resolves once all background case work has finished (tests, shutdown). */
export async function casesWorkIdle(ctx: Ctx): Promise<void> {
  const set = pending.get(ctx);
  while (set?.size) await Promise.allSettled([...set]);
}
