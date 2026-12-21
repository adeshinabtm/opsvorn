// Personal navigation data: recently opened pages, favorites, saved views and per-user preferences.
// Everything is keyed by in-app URL so search results, the palette and the star button agree.
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { searchFavorites, searchRecents, searchSavedViews, searchUserPrefs, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, forbidden, notFound } from '../lib/util';
import { isAdmin, roleAtLeast } from './acl';
import { refreshSearchIndex, removeFromSearchIndex } from './live';
import { urlKey, type Personal } from './rank';
import { normalizeHandle, teamSource } from './teams';
import type { SearchUser } from './types';

export const MAX_RECENTS = 200;
export const MAX_FAVORITES = 100;
export const MAX_VIEWS_PER_USER = 200;
/** Visits of the same page within this window count once. */
const REVISIT_MS = 60_000;

/** An in-app path: starts with a single "/" and has no whitespace or control characters. */
export function isAppUrl(url: string): boolean {
  return /^\/(?![/\\])[^\s\u0000-\u001f]*$/.test(url);
}

export const zAppUrl = z.string().max(2048).refine(isAppUrl, 'Must be an in-app path starting with "/"');
const zType = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Invalid type');

export const zEntry = z.object({
  type: zType.default('page'),
  entityId: z.string().max(200).nullish(),
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().max(300).default(''),
  url: zAppUrl,
});
export type EntryInput = z.infer<typeof zEntry>;

// ------------------------------------------------------------------------------- personal cache

const PERSONAL_TTL_MS = 3_000;
const personalCache = new WeakMap<Ctx, Map<string, { at: number; value: Promise<Personal> }>>();

export function invalidatePersonal(ctx: Ctx, userId: string): void {
  personalCache.get(ctx)?.delete(userId);
}

/** Favorites, recent visits and teams of a user, for ranking (cached for a few seconds). */
export function personalFor(ctx: Ctx, userId: string): Promise<Personal> {
  let byUser = personalCache.get(ctx);
  if (!byUser) personalCache.set(ctx, (byUser = new Map()));
  const hit = byUser.get(userId);
  if (hit && Date.now() - hit.at < PERSONAL_TTL_MS) return hit.value;
  const value = (async (): Promise<Personal> => {
    const [favs, recents, teams] = await Promise.all([
      ctx.db.select({ url: searchFavorites.url }).from(searchFavorites).where(eq(searchFavorites.userId, userId)),
      ctx.db
        .select({ url: searchRecents.url, count: searchRecents.count, visitedAt: searchRecents.visitedAt })
        .from(searchRecents)
        .where(eq(searchRecents.userId, userId))
        .orderBy(desc(searchRecents.visitedAt))
        .limit(MAX_RECENTS),
      teamSource()
        .teamsOf(ctx, userId)
        .catch(() => [] as string[]),
    ]);
    const recentMap = new Map<string, { count: number; at: number }>();
    for (const r of recents) {
      const key = urlKey(r.url);
      if (!recentMap.has(key)) recentMap.set(key, { count: r.count, at: r.visitedAt.getTime() });
    }
    return { favorites: new Set(favs.map((f) => urlKey(f.url))), recents: recentMap, teams: new Set(teams) };
  })();
  byUser.set(userId, { at: Date.now(), value });
  value.catch(() => byUser.delete(userId));
  if (byUser.size > 500) byUser.delete(byUser.keys().next().value!);
  return value;
}

// ------------------------------------------------------------------------------------- recents

export async function listRecents(ctx: Ctx, userId: string, limit = 20) {
  return ctx.db
    .select({
      id: searchRecents.id,
      type: searchRecents.type,
      entityId: searchRecents.entityId,
      title: searchRecents.title,
      subtitle: searchRecents.subtitle,
      url: searchRecents.url,
      count: searchRecents.count,
      visitedAt: searchRecents.visitedAt,
    })
    .from(searchRecents)
    .where(eq(searchRecents.userId, userId))
    .orderBy(desc(searchRecents.visitedAt))
    .limit(limit);
}

/** The user's recent entry for the same page (same urlKey: `?t=1h` and `?t=24h` are one page), if any. */
async function samePageRecent(ctx: Ctx, userId: string, url: string): Promise<{ id: string; url: string } | undefined> {
  const path = url.replace(/[?#].*$/, '');
  const rows = await ctx.db
    .select({ id: searchRecents.id, url: searchRecents.url })
    .from(searchRecents)
    .where(
      and(
        eq(searchRecents.userId, userId),
        or(eq(searchRecents.url, path), sql`starts_with(${searchRecents.url}, ${`${path}?`})`, sql`starts_with(${searchRecents.url}, ${`${path}#`})`),
      ),
    )
    .limit(50);
  const key = urlKey(url);
  return rows.find((r) => r.url === url) ?? rows.find((r) => urlKey(r.url) === key);
}

/**
 * Records a visit: one row per user and page (by urlKey, keeping the latest URL), with a visit count
 * that feeds ranking. A plain page visit (type "page", from the browser's route tracker) keeps the
 * type and title of an entry first recorded from a search result.
 */
export async function recordRecent(ctx: Ctx, userId: string, e: EntryInput, at = new Date()) {
  const revisit = new Date(at.getTime() - REVISIT_MS).toISOString();
  const count = sql`case when ${searchRecents.visitedAt} < ${revisit}::timestamptz then ${searchRecents.count} + 1 else ${searchRecents.count} end`;
  const generic = e.type === 'page' && !e.entityId;
  const set = generic
    ? {
        title: sql`case when ${searchRecents.type} = 'page' then ${e.title} else ${searchRecents.title} end`,
        subtitle: sql`case when ${searchRecents.type} = 'page' then ${e.subtitle} else ${searchRecents.subtitle} end`,
        visitedAt: at,
        count,
      }
    : { type: e.type, entityId: e.entityId ?? null, title: e.title, subtitle: e.subtitle, visitedAt: at, count };
  const same = await samePageRecent(ctx, userId, e.url);
  let [row] = same
    ? await ctx.db
        .update(searchRecents)
        .set({ ...set, url: e.url })
        .where(and(eq(searchRecents.userId, userId), eq(searchRecents.id, same.id)))
        .returning()
    : [];
  row ??= (
    await ctx.db
      .insert(searchRecents)
      .values({ userId, type: e.type, entityId: e.entityId ?? null, title: e.title, subtitle: e.subtitle, url: e.url, count: 1, visitedAt: at })
      .onConflictDoUpdate({ target: [searchRecents.userId, searchRecents.url], set })
      .returning()
  )[0];
  await ctx.db.execute(sql`
    delete from search_recents where user_id = ${userId} and id in (
      select id from search_recents where user_id = ${userId} order by visited_at desc offset ${MAX_RECENTS}
    )`);
  invalidatePersonal(ctx, userId);
  return row!;
}

export async function deleteRecent(ctx: Ctx, userId: string, id: string): Promise<boolean> {
  const res = await ctx.db
    .delete(searchRecents)
    .where(and(eq(searchRecents.userId, userId), eq(searchRecents.id, id)))
    .returning({ id: searchRecents.id });
  invalidatePersonal(ctx, userId);
  return res.length > 0;
}

export async function clearRecents(ctx: Ctx, userId: string): Promise<number> {
  const res = await ctx.db.delete(searchRecents).where(eq(searchRecents.userId, userId)).returning({ id: searchRecents.id });
  invalidatePersonal(ctx, userId);
  return res.length;
}

// ----------------------------------------------------------------------------------- favorites

const favoriteCols = {
  id: searchFavorites.id,
  type: searchFavorites.type,
  entityId: searchFavorites.entityId,
  title: searchFavorites.title,
  subtitle: searchFavorites.subtitle,
  url: searchFavorites.url,
  position: searchFavorites.position,
  createdAt: searchFavorites.createdAt,
};

export async function listFavorites(ctx: Ctx, userId: string) {
  return ctx.db
    .select(favoriteCols)
    .from(searchFavorites)
    .where(eq(searchFavorites.userId, userId))
    .orderBy(asc(searchFavorites.position), asc(searchFavorites.createdAt));
}

/** Stars a page (idempotent: starring the same URL again updates its title). */
export async function addFavorite(ctx: Ctx, userId: string, e: EntryInput) {
  const existing = await listFavorites(ctx, userId);
  const same = existing.find((f) => f.url === e.url || urlKey(f.url) === urlKey(e.url));
  if (same) {
    const [row] = await ctx.db
      .update(searchFavorites)
      .set({ title: e.title, subtitle: e.subtitle, type: e.type, entityId: e.entityId ?? null })
      .where(eq(searchFavorites.id, same.id))
      .returning(favoriteCols);
    invalidatePersonal(ctx, userId);
    return { favorite: row!, created: false };
  }
  if (existing.length >= MAX_FAVORITES) throw badRequest(`You can star up to ${MAX_FAVORITES} pages`);
  const position = existing.reduce((m, f) => Math.max(m, f.position), -1) + 1;
  const [row] = await ctx.db
    .insert(searchFavorites)
    .values({ userId, type: e.type, entityId: e.entityId ?? null, title: e.title, subtitle: e.subtitle, url: e.url, position })
    .returning(favoriteCols);
  invalidatePersonal(ctx, userId);
  return { favorite: row!, created: true };
}

export async function renameFavorite(ctx: Ctx, userId: string, id: string, title: string) {
  const [row] = await ctx.db
    .update(searchFavorites)
    .set({ title })
    .where(and(eq(searchFavorites.userId, userId), eq(searchFavorites.id, id)))
    .returning(favoriteCols);
  if (!row) throw notFound('Favorite');
  return row;
}

export async function removeFavorite(ctx: Ctx, userId: string, by: { id?: string; url?: string }): Promise<number> {
  let ids: string[] = [];
  if (by.id) ids = [by.id];
  else if (by.url) {
    const key = urlKey(by.url);
    ids = (await listFavorites(ctx, userId)).filter((f) => f.url === by.url || urlKey(f.url) === key).map((f) => f.id);
  }
  if (!ids.length) return 0;
  const res = await ctx.db
    .delete(searchFavorites)
    .where(and(eq(searchFavorites.userId, userId), inArray(searchFavorites.id, ids)))
    .returning({ id: searchFavorites.id });
  invalidatePersonal(ctx, userId);
  return res.length;
}

/** Applies the user's order; favorites missing from `ids` keep their relative order after them. */
export async function reorderFavorites(ctx: Ctx, userId: string, ids: string[]) {
  const current = await listFavorites(ctx, userId);
  const known = new Set(current.map((f) => f.id));
  const order = [...new Set(ids.filter((id) => known.has(id)))];
  for (const f of current) if (!order.includes(f.id)) order.push(f.id);
  await ctx.db.transaction(async (tx) => {
    for (let i = 0; i < order.length; i++) {
      await tx
        .update(searchFavorites)
        .set({ position: i })
        .where(and(eq(searchFavorites.userId, userId), eq(searchFavorites.id, order[i]!)));
    }
  });
  return listFavorites(ctx, userId);
}

// --------------------------------------------------------------------------------- saved views

export const VIEW_VISIBILITY = ['private', 'teams', 'org'] as const;
export type ViewVisibility = (typeof VIEW_VISIBILITY)[number];

const zHandle = z
  .string()
  .trim()
  .transform((v, c) => {
    const h = normalizeHandle(v);
    if (!h) c.addIssue({ code: 'custom', message: `Invalid team "${v}"` });
    return h ?? '';
  });

const viewFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500),
  page: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'Invalid page'),
  url: zAppUrl,
  filters: z
    .record(z.string(), z.unknown())
    .nullish()
    .refine((f) => !f || JSON.stringify(f).length <= 8192, 'Filters are too large'),
  visibility: z.enum(VIEW_VISIBILITY),
  teams: z.array(zHandle).max(20),
};

export const zViewInput = z.object({
  ...viewFields,
  description: viewFields.description.default(''),
  visibility: viewFields.visibility.default('private'),
  teams: viewFields.teams.default([]),
});
// No defaults here: zod 4 applies defaults inside optional fields, which would reset what a patch omits.
export const zViewPatch = z.object(viewFields).partial();
export type ViewInput = z.infer<typeof zViewInput>;

const viewCols = {
  id: searchSavedViews.id,
  name: searchSavedViews.name,
  description: searchSavedViews.description,
  page: searchSavedViews.page,
  url: searchSavedViews.url,
  filters: searchSavedViews.filters,
  ownerId: searchSavedViews.ownerId,
  ownerName: users.name,
  visibility: searchSavedViews.visibility,
  teams: searchSavedViews.teams,
  createdAt: searchSavedViews.createdAt,
  updatedAt: searchSavedViews.updatedAt,
};

type ViewRow = Awaited<ReturnType<typeof selectViews>>[number];

function selectViews(ctx: Ctx, where: ReturnType<typeof and>) {
  return ctx.db
    .select(viewCols)
    .from(searchSavedViews)
    .leftJoin(users, eq(users.id, searchSavedViews.ownerId))
    .where(where)
    .orderBy(asc(searchSavedViews.name))
    .limit(1000);
}

function viewVisible(v: ViewRow, user: SearchUser, teams: Set<string>): boolean {
  if (v.ownerId === user.id || v.visibility === 'org') return true;
  if (v.visibility !== 'teams') return false;
  return isAdmin(user) || (v.teams ?? []).some((t) => teams.has(t));
}

function canEditView(v: Pick<ViewRow, 'ownerId' | 'visibility'>, user: SearchUser): boolean {
  return v.ownerId === user.id || (isAdmin(user) && v.visibility !== 'private');
}

function present(v: ViewRow, user: SearchUser) {
  return { ...v, teams: v.teams ?? [], filters: v.filters ?? {}, mine: v.ownerId === user.id, canEdit: canEditView(v, user) };
}

async function userTeams(ctx: Ctx, user: SearchUser): Promise<Set<string>> {
  return new Set(await teamSource().teamsOf(ctx, user.id).catch(() => [] as string[]));
}

export async function listViews(ctx: Ctx, user: SearchUser, page?: string) {
  const teams = await userTeams(ctx, user);
  const scope = or(eq(searchSavedViews.ownerId, user.id), inArray(searchSavedViews.visibility, ['org', 'teams']));
  const rows = await selectViews(ctx, and(scope, page ? eq(searchSavedViews.page, page) : undefined));
  return rows.filter((v) => viewVisible(v, user, teams)).map((v) => present(v, user));
}

export async function getView(ctx: Ctx, user: SearchUser, id: string) {
  const [row] = await selectViews(ctx, and(eq(searchSavedViews.id, id)));
  if (!row || !viewVisible(row, user, await userTeams(ctx, user))) throw notFound('Saved view');
  return present(row, user);
}

/** Sharing beyond yourself needs the responder role; non-admins only share with their own teams. */
async function checkSharing(ctx: Ctx, user: SearchUser, visibility: ViewVisibility, teams: string[]): Promise<string[]> {
  if (visibility === 'private') return [];
  if (!roleAtLeast(user, 'responder')) throw forbidden('Viewers can only save private views');
  if (visibility === 'org') return [];
  const uniq = [...new Set(teams.filter(Boolean))];
  if (!uniq.length) throw badRequest('Choose at least one team to share with');
  if (!isAdmin(user)) {
    const mine = await userTeams(ctx, user);
    const foreign = uniq.filter((t) => !mine.has(t));
    if (foreign.length) throw forbidden(`You are not a member of ${foreign.map((t) => `@${t}`).join(', ')}`);
  }
  return uniq;
}

/** Brings the search index up to date with a saved-view change, without holding the request long. */
async function syncViewIndex(ctx: Ctx): Promise<void> {
  await Promise.race([refreshSearchIndex(ctx, { types: ['view'] }).catch(() => undefined), new Promise((r) => setTimeout(r, 1000).unref?.())]);
}

export async function createView(ctx: Ctx, user: SearchUser, input: ViewInput) {
  const teams = await checkSharing(ctx, user, input.visibility, input.teams);
  const [{ n }] = (await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(searchSavedViews)
    .where(eq(searchSavedViews.ownerId, user.id))) as [{ n: number }];
  if (n >= MAX_VIEWS_PER_USER) throw badRequest(`You can save up to ${MAX_VIEWS_PER_USER} views`);
  const [row] = await ctx.db
    .insert(searchSavedViews)
    .values({
      name: input.name,
      description: input.description,
      page: input.page,
      url: input.url,
      filters: input.filters ?? {},
      ownerId: user.id,
      visibility: input.visibility,
      teams,
    })
    .returning({ id: searchSavedViews.id });
  await syncViewIndex(ctx);
  return getView(ctx, user, row!.id);
}

export async function updateView(ctx: Ctx, user: SearchUser, id: string, patch: z.infer<typeof zViewPatch>) {
  const current = await getView(ctx, user, id);
  if (!current.canEdit) throw forbidden('Only the owner can change this view');
  const visibility = patch.visibility ?? (current.visibility as ViewVisibility);
  const sharingChanged = patch.visibility !== undefined || patch.teams !== undefined;
  const teams = sharingChanged ? await checkSharing(ctx, user, visibility, patch.teams ?? current.teams) : current.teams;
  await ctx.db
    .update(searchSavedViews)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.page !== undefined ? { page: patch.page } : {}),
      ...(patch.url !== undefined ? { url: patch.url } : {}),
      ...(patch.filters !== undefined ? { filters: patch.filters ?? {} } : {}),
      visibility,
      teams,
      updatedAt: new Date(),
    })
    .where(eq(searchSavedViews.id, id));
  await syncViewIndex(ctx);
  return getView(ctx, user, id);
}

export async function deleteView(ctx: Ctx, user: SearchUser, id: string) {
  const current = await getView(ctx, user, id);
  if (!current.canEdit) throw forbidden('Only the owner can delete this view');
  await ctx.db.delete(searchSavedViews).where(eq(searchSavedViews.id, id));
  removeFromSearchIndex(ctx, 'view', id);
  return current;
}

// ---------------------------------------------------------------------------------------- prefs

export async function getPrefs(ctx: Ctx, userId: string) {
  const [row] = await ctx.db.select().from(searchUserPrefs).where(eq(searchUserPrefs.userId, userId));
  return {
    teams: row?.teams ?? [],
    onboardingDismissedAt: row?.onboardingDismissedAt?.toISOString() ?? null,
    onboardingSkipped: row?.onboardingSkipped ?? [],
  };
}

export async function updatePrefs(
  ctx: Ctx,
  userId: string,
  patch: { teams?: string[]; onboardingDismissedAt?: Date | null; onboardingSkipped?: string[] },
) {
  const set = {
    ...(patch.teams !== undefined ? { teams: patch.teams } : {}),
    ...(patch.onboardingDismissedAt !== undefined ? { onboardingDismissedAt: patch.onboardingDismissedAt } : {}),
    ...(patch.onboardingSkipped !== undefined ? { onboardingSkipped: patch.onboardingSkipped } : {}),
    updatedAt: new Date(),
  };
  await ctx.db
    .insert(searchUserPrefs)
    .values({ userId, teams: [], onboardingSkipped: [], ...set })
    .onConflictDoUpdate({ target: searchUserPrefs.userId, set });
  invalidatePersonal(ctx, userId);
  return getPrefs(ctx, userId);
}
