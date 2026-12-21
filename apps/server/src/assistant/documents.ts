// Documents the assistant writes: notebooks saved from chat, incident summaries, postmortem drafts,
// on-call handoffs and alert-storm reports. Everyone can read them (summaries of private incidents
// only for people who can see the incident); the author and admins can edit or delete them.
import { and, desc, eq, ilike, or, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { hasRole, type AuthUser } from '../auth';
import { aiDocuments, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { loadVisible } from '../engine/incidents';
import { forbidden, notFound } from '../lib/util';
import type { AiCitation, AiDocument } from '../shared/assistant';
import { likeEscape } from './tool-kit';

export type DocumentRow = typeof aiDocuments.$inferSelect;

export const DOCUMENT_KINDS = ['notebook', 'incident_summary', 'postmortem', 'handoff', 'alert_storm'] as const;

export const documentCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  markdown: z.string().min(1).max(200_000),
  kind: z.enum(DOCUMENT_KINDS).default('notebook'),
  conversationId: z.string().uuid().nullish(),
});

export const documentPatchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  markdown: z.string().max(200_000).optional(),
});

const LIST_PREVIEW = 600;

export function toDocument(r: DocumentRow, createdBy: { id: string; name: string } | null, light = false): AiDocument {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    markdown: light && r.markdown.length > LIST_PREVIEW ? `${r.markdown.slice(0, LIST_PREVIEW)}…` : r.markdown,
    source: r.source,
    citations: light ? [] : (r.citations as unknown as AiCitation[]),
    providerName: r.providerName,
    conversationId: r.conversationId,
    createdBy,
    createdAt: r.createdAt.getTime(),
    updatedAt: r.updatedAt.getTime(),
  };
}

async function canSee(ctx: Ctx, user: AuthUser, r: DocumentRow): Promise<boolean> {
  if (hasRole(user, 'admin') || r.createdBy === user.id) return true;
  const src = r.source as { type?: unknown; ref?: unknown };
  if (src.type === 'incident' && typeof src.ref === 'string') {
    try {
      await loadVisible(ctx, src.ref, user);
    } catch {
      return false;
    }
  }
  return true;
}

const canEdit = (user: AuthUser, r: DocumentRow) => hasRole(user, 'admin') || r.createdBy === user.id;

export async function listDocuments(ctx: Ctx, user: AuthUser, f: { kind?: string; q?: string; limit?: number } = {}): Promise<AiDocument[]> {
  const conds: SQL[] = [];
  if (f.kind) conds.push(eq(aiDocuments.kind, f.kind));
  if (f.q?.trim()) conds.push(or(ilike(aiDocuments.title, `%${likeEscape(f.q.trim())}%`), ilike(aiDocuments.markdown, `%${likeEscape(f.q.trim())}%`))!);
  const list = await ctx.db
    .select({ d: aiDocuments, name: users.name })
    .from(aiDocuments)
    .leftJoin(users, eq(users.id, aiDocuments.createdBy))
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(aiDocuments.updatedAt))
    .limit(Math.min(200, f.limit ?? 100));
  const out: AiDocument[] = [];
  for (const r of list) if (await canSee(ctx, user, r.d)) out.push(toDocument(r.d, r.d.createdBy && r.name ? { id: r.d.createdBy, name: r.name } : null, true));
  return out;
}

async function load(ctx: Ctx, user: AuthUser, id: string): Promise<{ row: DocumentRow; name: string | null }> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Document');
  const [r] = await ctx.db.select({ d: aiDocuments, name: users.name }).from(aiDocuments).leftJoin(users, eq(users.id, aiDocuments.createdBy)).where(eq(aiDocuments.id, id));
  if (!r || !(await canSee(ctx, user, r.d))) throw notFound('Document');
  return { row: r.d, name: r.name };
}

const creatorOf = (row: DocumentRow, name: string | null) => (row.createdBy && name ? { id: row.createdBy, name } : null);

export async function getDocument(ctx: Ctx, user: AuthUser, id: string): Promise<AiDocument> {
  const { row, name } = await load(ctx, user, id);
  return toDocument(row, creatorOf(row, name));
}

export async function createDocument(ctx: Ctx, user: AuthUser, input: z.infer<typeof documentCreateSchema>, extra: { source?: Record<string, unknown>; citations?: AiCitation[]; providerName?: string | null } = {}): Promise<AiDocument> {
  const [row] = await ctx.db
    .insert(aiDocuments)
    .values({
      kind: input.kind,
      title: input.title,
      markdown: input.markdown,
      source: extra.source ?? { via: 'web' },
      citations: (extra.citations ?? []) as unknown as Record<string, unknown>[],
      providerName: extra.providerName ?? null,
      conversationId: input.conversationId ?? null,
      createdBy: user.id,
    })
    .returning();
  return toDocument(row!, { id: user.id, name: user.name });
}

export async function updateDocument(ctx: Ctx, user: AuthUser, id: string, patch: z.infer<typeof documentPatchSchema>): Promise<AiDocument> {
  const { row, name } = await load(ctx, user, id);
  if (!canEdit(user, row)) throw forbidden('Only the author or an admin can edit this document');
  const [next] = await ctx.db
    .update(aiDocuments)
    .set({ ...(patch.title !== undefined ? { title: patch.title } : {}), ...(patch.markdown !== undefined ? { markdown: patch.markdown } : {}), updatedAt: new Date() })
    .where(eq(aiDocuments.id, id))
    .returning();
  return toDocument(next!, creatorOf(next!, name));
}

export async function deleteDocument(ctx: Ctx, user: AuthUser, id: string): Promise<DocumentRow> {
  const { row } = await load(ctx, user, id);
  if (!canEdit(user, row)) throw forbidden('Only the author or an admin can delete this document');
  await ctx.db.delete(aiDocuments).where(eq(aiDocuments.id, id));
  return row;
}
