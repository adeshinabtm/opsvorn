// People's work on an incident: timeline notes and pinned links, stars, and tasks / follow-ups.

import { and, asc, desc, eq, sql, type SQL } from 'drizzle-orm';
import { incidentTasks, incidentTimeline, incidents } from '../db/schema';
import { badRequest, forbidden, notFound } from '../lib/util';
import {
  guessLinkKind,
  type IncidentSeverity,
  type IncidentTask,
  type IncidentTaskWithIncident,
  type IncidentTimelineEntry,
  type LinkKind,
} from '../shared/incidents';
import { ROLE_RANK } from '../shared/types';
import type { Ctx } from './context';
import { addTimeline, keyOf, stateOf, userName, type IncidentActor, type IncidentRow } from './incident-core';
import { assertUsers, serializeTasks, serializeTimeline, touchIncident, visibilityCond, type Viewer } from './incidents';

/** Notes may be backdated, but not dated in the future (a little clock skew is fine). */
const MAX_FUTURE_MS = 60_000;

function checkAt(at: Date | undefined): void {
  if (at && at.getTime() > Date.now() + MAX_FUTURE_MS) throw badRequest('Timeline entries cannot be dated in the future');
}

async function loadEntry(ctx: Ctx, row: IncidentRow, entryId: string) {
  const [e] = await ctx.db
    .select()
    .from(incidentTimeline)
    .where(and(eq(incidentTimeline.id, entryId), eq(incidentTimeline.incidentId, row.id)));
  if (!e) throw notFound('Timeline entry');
  return e;
}

async function entryOut(ctx: Ctx, id: string): Promise<IncidentTimelineEntry> {
  const [e] = await ctx.db.select().from(incidentTimeline).where(eq(incidentTimeline.id, id));
  if (!e) throw notFound('Timeline entry');
  const [out] = await serializeTimeline(ctx, [e]);
  return out!;
}

// ------------------------------------------------------------------ notes and links

export type NoteInput =
  | { type: 'note'; body: string; at?: Date; starred?: boolean }
  | { type: 'link'; url: string; title?: string; kind?: LinkKind; body?: string; at?: Date; starred?: boolean };

/** Adds a markdown note or a pinned link (dashboards, logs, traces, runbooks, the war room ...). */
export async function addNote(ctx: Ctx, row: IncidentRow, input: NoteInput, actor: IncidentActor): Promise<IncidentTimelineEntry> {
  checkAt(input.at);
  let body: string;
  let meta: Record<string, unknown> = {};
  if (input.type === 'link') {
    const kind = input.kind ?? guessLinkKind(input.url);
    const title = input.title?.trim() || input.url;
    body = input.body?.trim() || title;
    meta = { url: input.url, title, kind };
  } else {
    body = input.body;
  }
  const id = await addTimeline(ctx.db, row.id, { type: input.type, body, meta, system: false, authorId: actor.userId, at: input.at ?? new Date() });
  if (input.starred) await ctx.db.update(incidentTimeline).set({ starred: true }).where(eq(incidentTimeline.id, id!));
  await touchIncident(ctx, row.id);
  return entryOut(ctx, id!);
}

export interface NoteEdit {
  body?: string;
  at?: Date;
  url?: string;
  title?: string;
  kind?: LinkKind;
}

/** Authors edit their own notes and links; entries written by Opsvorn can't be edited. */
export async function editNote(ctx: Ctx, row: IncidentRow, entryId: string, input: NoteEdit, viewer: Viewer): Promise<IncidentTimelineEntry> {
  const e = await loadEntry(ctx, row, entryId);
  if (e.system) throw forbidden("Entries written by Opsvorn can't be edited");
  if (e.authorId !== viewer.id) throw forbidden('Only the author can edit this entry');
  checkAt(input.at);
  const now = new Date();
  const set: Partial<typeof incidentTimeline.$inferInsert> = { updatedAt: now };
  const meta: Record<string, unknown> = { ...e.meta, editedAt: now.toISOString() };
  if (e.type === 'link') {
    if (input.url !== undefined) {
      meta.url = input.url;
      if (input.kind === undefined) meta.kind = guessLinkKind(input.url);
    }
    if (input.kind !== undefined) meta.kind = input.kind;
    if (input.title !== undefined) meta.title = input.title.trim() || String(meta.url);
    if (input.body !== undefined) set.body = input.body.trim() || String(meta.title);
    else if (input.title !== undefined) set.body = String(meta.title);
  } else if (input.body !== undefined) {
    set.body = input.body;
  }
  if (input.at) set.createdAt = input.at;
  set.meta = meta;
  await ctx.db.update(incidentTimeline).set(set).where(eq(incidentTimeline.id, e.id));
  await touchIncident(ctx, row.id);
  return entryOut(ctx, e.id);
}

/** Authors delete their own notes and links, admins anyone's; entries written by Opsvorn stay. */
export async function deleteNote(ctx: Ctx, row: IncidentRow, entryId: string, viewer: Viewer): Promise<void> {
  const e = await loadEntry(ctx, row, entryId);
  if (e.system) throw forbidden("Entries written by Opsvorn can't be deleted");
  if (e.authorId !== viewer.id && ROLE_RANK[viewer.role] < ROLE_RANK.admin) throw forbidden('Only the author or an admin can delete this entry');
  await ctx.db.delete(incidentTimeline).where(eq(incidentTimeline.id, e.id));
  await touchIncident(ctx, row.id);
}

/** Stars any entry; starred entries are highlighted and always make it into the postmortem. */
export async function starEntry(ctx: Ctx, row: IncidentRow, entryId: string, starred: boolean): Promise<IncidentTimelineEntry> {
  const e = await loadEntry(ctx, row, entryId);
  if (e.starred !== starred) {
    await ctx.db.update(incidentTimeline).set({ starred }).where(eq(incidentTimeline.id, e.id));
    await touchIncident(ctx, row.id);
  }
  return entryOut(ctx, e.id);
}

// ------------------------------------------------------------------ tasks

export interface TaskInput {
  title?: string;
  description?: string;
  followUp?: boolean;
  assigneeId?: string | null;
  dueAt?: Date | null;
  done?: boolean;
}

async function taskOut(ctx: Ctx, id: string): Promise<IncidentTask> {
  const [t] = await ctx.db.select().from(incidentTasks).where(eq(incidentTasks.id, id));
  if (!t) throw notFound('Task');
  const [out] = await serializeTasks(ctx, [t]);
  return out!;
}

async function loadTask(ctx: Ctx, row: IncidentRow, taskId: string) {
  const [t] = await ctx.db
    .select()
    .from(incidentTasks)
    .where(and(eq(incidentTasks.id, taskId), eq(incidentTasks.incidentId, row.id)));
  if (!t) throw notFound('Task');
  return t;
}

const taskWord = (followUp: boolean) => (followUp ? 'follow-up' : 'task');

export async function listTasks(ctx: Ctx, row: IncidentRow): Promise<IncidentTask[]> {
  const list = await ctx.db.select().from(incidentTasks).where(eq(incidentTasks.incidentId, row.id)).orderBy(asc(incidentTasks.createdAt));
  return serializeTasks(ctx, list);
}

export async function createTask(ctx: Ctx, row: IncidentRow, input: TaskInput & { title: string }, actor: IncidentActor): Promise<IncidentTask> {
  await assertUsers(ctx, [input.assigneeId]);
  const now = new Date();
  const done = Boolean(input.done);
  const [t] = await ctx.db
    .insert(incidentTasks)
    .values({
      incidentId: row.id,
      title: input.title,
      description: input.description ?? '',
      followUp: Boolean(input.followUp),
      assigneeId: input.assigneeId ?? null,
      dueAt: input.dueAt ?? null,
      done,
      doneAt: done ? now : null,
      doneBy: done ? actor.userId : null,
      createdBy: actor.userId,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  const assignee = await userName(ctx.db, t!.assigneeId);
  await addTimeline(ctx.db, row.id, {
    type: 'task',
    body: `${actor.name} added the ${taskWord(t!.followUp)} "${t!.title}"${assignee ? ` for ${assignee}` : ''}`,
    authorId: actor.userId,
    meta: { taskId: t!.id, action: 'created', followUp: t!.followUp },
    at: now,
  });
  await touchIncident(ctx, row.id);
  return taskOut(ctx, t!.id);
}

export async function updateTask(ctx: Ctx, row: IncidentRow, taskId: string, input: TaskInput, actor: IncidentActor): Promise<IncidentTask> {
  const cur = await loadTask(ctx, row, taskId);
  const now = new Date();
  const set: Partial<typeof incidentTasks.$inferInsert> = {};
  const notes: Array<{ body: string; action: string }> = [];
  const who = actor.name;
  const title = input.title ?? cur.title;
  if (input.title !== undefined && input.title !== cur.title) {
    set.title = input.title;
    notes.push({ body: `${who} renamed the ${taskWord(cur.followUp)} "${cur.title}" to "${input.title}"`, action: 'renamed' });
  }
  if (input.description !== undefined && input.description !== cur.description) set.description = input.description;
  if (input.dueAt !== undefined && (input.dueAt?.getTime() ?? null) !== (cur.dueAt?.getTime() ?? null)) set.dueAt = input.dueAt;
  if (input.followUp !== undefined && input.followUp !== cur.followUp) {
    set.followUp = input.followUp;
    notes.push({ body: input.followUp ? `${who} made "${title}" a follow-up` : `${who} made "${title}" an incident task`, action: 'kind' });
  }
  if (input.assigneeId !== undefined && input.assigneeId !== cur.assigneeId) {
    await assertUsers(ctx, [input.assigneeId]);
    set.assigneeId = input.assigneeId;
    const name = await userName(ctx.db, input.assigneeId);
    notes.push({ body: input.assigneeId ? `${who} assigned "${title}" to ${name}` : `${who} unassigned "${title}"`, action: 'assigned' });
  }
  if (input.done !== undefined && input.done !== cur.done) {
    set.done = input.done;
    set.doneAt = input.done ? now : null;
    set.doneBy = input.done ? actor.userId : null;
    notes.push({ body: input.done ? `${who} completed "${title}"` : `${who} reopened "${title}"`, action: input.done ? 'completed' : 'reopened' });
  }
  if (!Object.keys(set).length) return taskOut(ctx, cur.id);
  set.updatedAt = now;
  await ctx.db.update(incidentTasks).set(set).where(eq(incidentTasks.id, cur.id));
  for (const n of notes) {
    await addTimeline(ctx.db, row.id, { type: 'task', body: n.body, authorId: actor.userId, meta: { taskId: cur.id, action: n.action }, at: now });
  }
  await touchIncident(ctx, row.id);
  return taskOut(ctx, cur.id);
}

export async function deleteTask(ctx: Ctx, row: IncidentRow, taskId: string, actor: IncidentActor): Promise<void> {
  const cur = await loadTask(ctx, row, taskId);
  await ctx.db.delete(incidentTasks).where(eq(incidentTasks.id, cur.id));
  await addTimeline(ctx.db, row.id, {
    type: 'task',
    body: `${actor.name} deleted the ${taskWord(cur.followUp)} "${cur.title}"`,
    authorId: actor.userId,
    meta: { taskId: cur.id, action: 'deleted' },
  });
  await touchIncident(ctx, row.id);
}

export interface TaskQuery {
  status?: 'open' | 'done' | 'all';
  /** Only follow-ups (default) or every task. */
  followUpsOnly?: boolean;
  assigneeId?: string;
  limit?: number;
}

/** Tasks across the incidents the viewer can see: open first (overdue and soonest due first), then done. */
export async function listTasksAcross(ctx: Ctx, viewer: Viewer, q: TaskQuery): Promise<IncidentTaskWithIncident[]> {
  const conds: SQL[] = [];
  if (q.followUpsOnly ?? true) conds.push(eq(incidentTasks.followUp, true));
  if (q.status === 'open' || !q.status) conds.push(eq(incidentTasks.done, false));
  if (q.status === 'done') conds.push(eq(incidentTasks.done, true));
  if (q.assigneeId) conds.push(eq(incidentTasks.assigneeId, q.assigneeId));
  const vis = visibilityCond(viewer);
  if (vis) conds.push(vis);
  const list = await ctx.db
    .select({ task: incidentTasks, incident: incidents })
    .from(incidentTasks)
    .innerJoin(incidents, eq(incidents.id, incidentTasks.incidentId))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(asc(incidentTasks.done), sql`${incidentTasks.dueAt} asc nulls last`, desc(incidentTasks.createdAt))
    .limit(q.limit ?? 200);
  const tasks = await serializeTasks(
    ctx,
    list.map((l) => l.task),
  );
  return tasks.map((t, i) => {
    const inc = list[i]!.incident;
    return { ...t, incident: { id: inc.id, key: keyOf(inc), title: inc.title, severity: inc.severity as IncidentSeverity, state: stateOf(inc) } };
  });
}
