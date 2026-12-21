// Comment threads on notebooks and cells, with @mentions that notify the people mentioned.
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { contactMethods, notebookComments, notebooks, users } from '../db/schema';
import { loadSystemSettings, type Ctx } from '../engine/context';
import type { Viewer } from '../engine/incidents';
import { badRequest, errorMessage, forbidden, notFound } from '../lib/util';
import { PAGING_CHANNEL_TYPES, noticeMessage } from '../notify/send';
import { providers } from '../notify/providers';
import { mentionedUsers, NOTEBOOK_LIMITS, type Cell, type NotebookComment, type NotebookMention, type NotebookUser } from '../shared/notebooks';
import { ROLE_RANK } from '../shared/types';
import type { NotebookRow } from './store';

type CommentRow = typeof notebookComments.$inferSelect;

/** Contact methods a mention never goes to: paging products and text messages are for alerts. */
const MENTION_SKIP = new Set([...PAGING_CHANNEL_TYPES, 'twilio_sms']);

async function peopleById(ctx: Ctx, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (!unique.length) return new Map();
  const list = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(list.map((u) => [u.id, u.name]));
}

function toComments(list: CommentRow[], names: Map<string, string>): NotebookComment[] {
  const user = (id: string | null): NotebookUser | null => (id ? { id, name: names.get(id) ?? 'Unknown user' } : null);
  return list.map((c) => ({
    id: c.id,
    cellId: c.cellId,
    parentId: c.parentId,
    body: c.body,
    mentions: c.mentions.map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
    author: user(c.authorId),
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
    resolvedAt: c.resolvedAt ? c.resolvedAt.toISOString() : null,
    resolvedBy: user(c.resolvedById),
  }));
}

async function serialize(ctx: Ctx, list: CommentRow[]): Promise<NotebookComment[]> {
  const names = await peopleById(ctx, list.flatMap((c) => [c.authorId, c.resolvedById, ...c.mentions]));
  return toComments(list, names);
}

/** Every comment on a notebook, oldest first (threads are grouped by the client). */
export async function listComments(ctx: Ctx, notebookId: string): Promise<NotebookComment[]> {
  const list = await ctx.db.select().from(notebookComments).where(eq(notebookComments.notebookId, notebookId)).orderBy(asc(notebookComments.createdAt)).limit(2000);
  return serialize(ctx, list);
}

export interface CommentInput {
  cellId: string | null;
  parentId: string | null;
  body: string;
  /** User ids picked in the mention menu (display-name mentions in the body are found too). */
  mentions: string[];
}

async function loadComment(ctx: Ctx, notebookId: string, id: string): Promise<CommentRow> {
  const [c] = await ctx.db
    .select()
    .from(notebookComments)
    .where(and(eq(notebookComments.id, id), eq(notebookComments.notebookId, notebookId)));
  if (!c) throw notFound('Comment');
  return c;
}

async function resolveMentions(ctx: Ctx, body: string, picked: string[]): Promise<string[]> {
  const everyone = await ctx.db.select({ id: users.id, name: users.name }).from(users).limit(5000);
  const ids = new Set(picked.filter((id) => everyone.some((u) => u.id === id)));
  for (const u of mentionedUsers(body, everyone)) ids.add(u.id);
  return [...ids].slice(0, NOTEBOOK_LIMITS.mentions);
}

export async function addComment(ctx: Ctx, nb: NotebookRow, input: CommentInput, author: NotebookUser): Promise<NotebookComment> {
  const body = input.body.trim();
  if (!body) throw badRequest('A comment needs some text');
  if (body.length > NOTEBOOK_LIMITS.comment) throw badRequest(`Comments hold at most ${NOTEBOOK_LIMITS.comment} characters`);
  let cellId = input.cellId;
  if (input.parentId) {
    const parent = await loadComment(ctx, nb.id, input.parentId);
    if (parent.parentId) throw badRequest('Reply to the first comment of a thread');
    cellId = parent.cellId;
  } else if (cellId && !(nb.cells as unknown as Cell[]).some((c) => c.id === cellId)) {
    throw badRequest('That cell is not in the notebook (it may have been deleted)');
  }
  const mentions = await resolveMentions(ctx, body, input.mentions);
  const now = new Date();
  const [row] = await ctx.db
    .insert(notebookComments)
    .values({ notebookId: nb.id, cellId, parentId: input.parentId, body, mentions, authorId: author.id, createdAt: now, updatedAt: now })
    .returning();
  if (input.parentId) {
    // A reply reopens a resolved thread.
    await ctx.db.update(notebookComments).set({ resolvedAt: null, resolvedById: null }).where(eq(notebookComments.id, input.parentId));
  }
  const others = mentions.filter((id) => id !== author.id);
  if (others.length) {
    void notifyMentions(ctx, { id: nb.id, title: nb.title }, row!, author, others).catch((err) => ctx.log.warn(`notebook mentions: ${errorMessage(err)}`));
  }
  return (await serialize(ctx, [row!]))[0]!;
}

const canModerate = (actor: Viewer) => ROLE_RANK[actor.role as keyof typeof ROLE_RANK] >= ROLE_RANK.admin;

export async function updateComment(ctx: Ctx, notebookId: string, id: string, actor: Viewer, patch: { body?: string; resolved?: boolean }): Promise<NotebookComment> {
  const c = await loadComment(ctx, notebookId, id);
  const set: Partial<typeof notebookComments.$inferInsert> = {};
  if (patch.body !== undefined) {
    if (c.authorId !== actor.id && !canModerate(actor)) throw forbidden('Only the author or an admin can edit a comment');
    const body = patch.body.trim();
    if (!body) throw badRequest('A comment needs some text');
    if (body.length > NOTEBOOK_LIMITS.comment) throw badRequest(`Comments hold at most ${NOTEBOOK_LIMITS.comment} characters`);
    set.body = body;
    set.mentions = await resolveMentions(ctx, body, c.mentions);
    set.updatedAt = new Date();
  }
  if (patch.resolved !== undefined) {
    if (c.parentId) throw badRequest('Resolve the thread from its first comment');
    set.resolvedAt = patch.resolved ? new Date() : null;
    set.resolvedById = patch.resolved ? actor.id : null;
  }
  if (!Object.keys(set).length) return (await serialize(ctx, [c]))[0]!;
  const [row] = await ctx.db.update(notebookComments).set(set).where(eq(notebookComments.id, id)).returning();
  return (await serialize(ctx, [row!]))[0]!;
}

/** Deletes a comment; deleting a thread's first comment deletes its replies. */
export async function deleteComment(ctx: Ctx, notebookId: string, id: string, actor: Viewer): Promise<CommentRow> {
  const c = await loadComment(ctx, notebookId, id);
  if (c.authorId !== actor.id && !canModerate(actor)) throw forbidden('Only the author or an admin can delete a comment');
  await ctx.db.delete(notebookComments).where(and(eq(notebookComments.notebookId, notebookId), or(eq(notebookComments.id, id), eq(notebookComments.parentId, id))));
  return c;
}

/** Comments that mention a person, newest first. */
export async function listMentions(ctx: Ctx, userId: string, limit = 50): Promise<NotebookMention[]> {
  const list = await ctx.db
    .select({ c: notebookComments, title: notebooks.title })
    .from(notebookComments)
    .innerJoin(notebooks, eq(notebooks.id, notebookComments.notebookId))
    .where(sql`${notebookComments.mentions} @> ${JSON.stringify([userId])}::jsonb`)
    .orderBy(desc(notebookComments.createdAt))
    .limit(limit);
  const names = await peopleById(
    ctx,
    list.map((r) => r.c.authorId),
  );
  return list.map((r) => ({
    commentId: r.c.id,
    notebookId: r.c.notebookId,
    notebookTitle: r.title,
    cellId: r.c.cellId,
    body: r.c.body,
    author: r.c.authorId ? { id: r.c.authorId, name: names.get(r.c.authorId) ?? 'Unknown user' } : null,
    createdAt: r.c.createdAt.toISOString(),
  }));
}

/** Tells mentioned people through their enabled contact methods (email, chat, webhooks; never pagers or SMS). */
export async function notifyMentions(ctx: Ctx, nb: { id: string; title: string }, c: Pick<CommentRow, 'id' | 'cellId' | 'body'>, author: NotebookUser, userIds: string[]): Promise<number> {
  if (!userIds.length) return 0;
  const methods = await ctx.db
    .select()
    .from(contactMethods)
    .where(and(inArray(contactMethods.userId, userIds), eq(contactMethods.enabled, true)));
  const usable = methods.filter((m) => !MENTION_SKIP.has(m.type) && providers[m.type]);
  if (!usable.length) return 0;
  const settings = await loadSystemSettings(ctx.db);
  const excerpt = c.body.length > 280 ? `${c.body.slice(0, 279)}…` : c.body;
  const msg = noticeMessage(ctx, {
    title: `${author.name} mentioned you in "${nb.title}"`,
    text: excerpt,
    url: `/notebooks/${nb.id}?${c.cellId ? `cell=${encodeURIComponent(c.cellId)}&` : ''}comment=${c.id}`,
    data: { notebookId: nb.id, commentId: c.id, cellId: c.cellId, author: author.name },
    dedupKey: `notebooks:mention:${c.id}`,
  });
  let sent = 0;
  for (const m of usable) {
    try {
      await providers[m.type]!.send(m.config, msg, { settings, baseUrl: ctx.config.baseUrl });
      ctx.metrics.notificationsSent += 1;
      sent += 1;
    } catch (err) {
      ctx.metrics.notificationsFailed += 1;
      ctx.log.warn(`notebook mention to ${m.type} contact method ${m.id} failed: ${errorMessage(err)}`);
    }
  }
  return sent;
}
