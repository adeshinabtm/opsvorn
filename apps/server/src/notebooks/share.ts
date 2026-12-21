// Read-only share links. The token is signed with the server secret and names a share row, so a
// link stops working when the row is revoked or expires (or the notebook is deleted).
import { and, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { notebookShares, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { signToken, verifyToken } from '../lib/crypto';
import { notFound } from '../lib/util';
import type { NotebookInput, NotebookShare, NotebookShareCreated, ShareExpiry } from '../shared/notebooks';
import { normalizeContent } from './store';

export const SHARE_EXPIRY_MS: Record<ShareExpiry, number> = {
  '1h': 3_600_000,
  '1d': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
  '90d': 90 * 86_400_000,
};

interface ShareToken {
  t: 'nb';
  nb: string;
  sid: string;
  exp: number;
}

type ShareRow = typeof notebookShares.$inferSelect;

async function serialize(ctx: Ctx, list: ShareRow[]): Promise<NotebookShare[]> {
  const ids = [...new Set(list.map((s) => s.createdById).filter((x): x is string => Boolean(x)))];
  const people = ids.length ? await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, ids)) : [];
  return list.map((s) => ({
    id: s.id,
    createdBy: s.createdById ? { id: s.createdById, name: people.find((p) => p.id === s.createdById)?.name ?? 'Unknown user' } : null,
    createdAt: s.createdAt.toISOString(),
    expiresAt: s.expiresAt.toISOString(),
    revokedAt: s.revokedAt ? s.revokedAt.toISOString() : null,
    frozen: s.frozen !== null,
    views: s.views,
    lastViewedAt: s.lastViewedAt ? s.lastViewedAt.toISOString() : null,
  }));
}

export function shareUrl(ctx: Ctx, notebookId: string, s: Pick<ShareRow, 'id' | 'expiresAt'>): string {
  const token = signToken({ t: 'nb', nb: notebookId, sid: s.id, exp: Math.floor(s.expiresAt.getTime() / 1000) }, ctx.secret);
  return `${ctx.config.baseUrl.replace(/\/$/, '')}/shared/notebooks/${token}`;
}

export interface ShareOptions {
  expiresIn: ShareExpiry | number;
  createdById: string | null;
  /** Notebook content with every cell snapshotted: the link shows it instead of live data. */
  frozen?: NotebookInput | null;
  now?: number;
}

export async function createShare(ctx: Ctx, notebookId: string, o: ShareOptions): Promise<NotebookShareCreated> {
  const now = o.now ?? Date.now();
  const ms = typeof o.expiresIn === 'number' ? o.expiresIn : SHARE_EXPIRY_MS[o.expiresIn];
  const [row] = await ctx.db
    .insert(notebookShares)
    .values({ notebookId, createdById: o.createdById, createdAt: new Date(now), expiresAt: new Date(now + ms), frozen: o.frozen ? (o.frozen as unknown as Record<string, unknown>) : null })
    .returning();
  const [share] = await serialize(ctx, [row!]);
  return { ...share!, url: shareUrl(ctx, notebookId, row!) };
}

export async function listShares(ctx: Ctx, notebookId: string): Promise<NotebookShare[]> {
  const list = await ctx.db
    .select({ ...getTableColumns(notebookShares), frozen: sql<Record<string, unknown> | null>`case when ${notebookShares.frozen} is null then null else '{}'::jsonb end` })
    .from(notebookShares)
    .where(eq(notebookShares.notebookId, notebookId))
    .orderBy(desc(notebookShares.createdAt))
    .limit(200);
  return serialize(ctx, list);
}

export async function revokeShare(ctx: Ctx, notebookId: string, shareId: string): Promise<void> {
  const [row] = await ctx.db
    .update(notebookShares)
    .set({ revokedAt: sql`coalesce(${notebookShares.revokedAt}, now())` })
    .where(and(eq(notebookShares.id, shareId), eq(notebookShares.notebookId, notebookId)))
    .returning({ id: notebookShares.id });
  if (!row) throw notFound('Share link');
}

export interface VerifiedShare {
  notebookId: string;
  shareId: string;
  createdAt: Date;
  expiresAt: Date;
  createdById: string | null;
  frozen: NotebookInput | null;
}

/** The notebook and share a link opens, or null when it is invalid, revoked or expired. */
export async function verifyShare(ctx: Ctx, token: string, now = Date.now()): Promise<VerifiedShare | null> {
  const payload = verifyToken<ShareToken>(token, ctx.secret);
  if (!payload || payload.t !== 'nb' || typeof payload.nb !== 'string' || typeof payload.sid !== 'string') return null;
  if (!/^[0-9a-f-]{36}$/i.test(payload.sid)) return null;
  const [row] = await ctx.db.select().from(notebookShares).where(eq(notebookShares.id, payload.sid));
  if (!row || row.notebookId !== payload.nb || row.revokedAt || row.expiresAt.getTime() <= now) return null;
  return {
    notebookId: row.notebookId,
    shareId: row.id,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    createdById: row.createdById,
    frozen: row.frozen ? normalizeContent(row.frozen) : null,
  };
}

export async function countShareView(ctx: Ctx, shareId: string): Promise<void> {
  await ctx.db
    .update(notebookShares)
    .set({ views: sql`${notebookShares.views} + 1`, lastViewedAt: new Date() })
    .where(eq(notebookShares.id, shareId));
}

/** Deletes links that expired or were revoked more than a week ago (frozen links hold a copy of the data). */
export async function pruneShares(ctx: Ctx, now = Date.now()): Promise<number> {
  const before = new Date(now - 7 * 86_400_000);
  const gone = await ctx.db
    .delete(notebookShares)
    .where(sql`${notebookShares.expiresAt} < ${before} or ${notebookShares.revokedAt} < ${before}`)
    .returning({ id: notebookShares.id });
  return gone.length;
}
