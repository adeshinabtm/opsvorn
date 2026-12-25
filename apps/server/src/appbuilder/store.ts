// App storage: drafts saved with optimistic concurrency, immutable published versions (a rollback
// publishes an old one again), access rules, favorites, usage counters, import/export, the
// "Open in app" launchers and the presenters the API returns.
import { and, asc, desc, eq, gte, ilike, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { hasRole, userCan, type AuthUser } from '../auth';
import { appFavorites, apps, appUsage, appVersions, channels, services, teamMembers, teams, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, forbidden, notFound } from '../lib/util';
import {
  appAccessFor,
  defaultAppAccess,
  emptyAppDefinition,
  lintApp,
  lintErrors,
  type AccessSubject,
  type AppAccess,
  type AppAnalytics,
  type AppDefinition,
  type AppDetail,
  type AppExport,
  type AppLauncher,
  type AppLaunchSettings,
  type AppLintIssue,
  type AppSummary,
  type AppUsageTotals,
  type AppVersionInfo,
} from '../shared/appbuilder';
import { escapeLike } from '../shared/search';
import { listConnections, providerMap } from './providers';
import { parseAccess, parseDefinition } from './schema';

export type AppRow = typeof apps.$inferSelect;

/** The signed-in member as app access rules see them. */
export interface Member extends AccessSubject {
  user: AuthUser;
}

export async function memberOf(ctx: Ctx, user: AuthUser): Promise<Member> {
  const rows = await ctx.db.select({ teamId: teamMembers.teamId }).from(teamMembers).where(eq(teamMembers.userId, user.id));
  return { id: user.id, role: user.role, teamIds: rows.map((r) => r.teamId), user };
}

export function accessOf(row: Pick<AppRow, 'access'>): AppAccess {
  try {
    return parseAccess(row.access);
  } catch {
    return defaultAppAccess();
  }
}

/** What the member may do with an app: its own rules plus the workspace permissions. */
export function rightsOf(row: Pick<AppRow, 'access' | 'ownerId' | 'ownerTeamId'>, m: Member): { use: boolean; edit: boolean } {
  const a = appAccessFor(accessOf(row), row.ownerId, m, row.ownerTeamId);
  return { edit: a.edit && userCan(m.user, 'apps.write'), use: (a.use || a.edit) && userCan(m.user, 'apps.run') };
}

export async function loadApp(ctx: Ctx, id: string): Promise<AppRow> {
  const [row] = await ctx.db.select().from(apps).where(eq(apps.id, id));
  if (!row) throw notFound('App');
  return row;
}

export function assertUse(row: AppRow, m: Member): void {
  if (!rightsOf(row, m).use) throw forbidden('You do not have access to this app');
}

export function assertEdit(row: AppRow, m: Member): void {
  if (!rightsOf(row, m).edit) throw forbidden('You cannot edit this app (ask its owner to share edit access)');
}

export const draftOf = (row: Pick<AppRow, 'draft'>): AppDefinition => row.draft as unknown as AppDefinition;
const stored = (def: AppDefinition) => def as unknown as Record<string, unknown>;

export async function versionDefinition(ctx: Ctx, appId: string, version: number): Promise<AppDefinition | null> {
  const [v] = await ctx.db
    .select({ definition: appVersions.definition })
    .from(appVersions)
    .where(and(eq(appVersions.appId, appId), eq(appVersions.version, version)));
  return v ? (v.definition as unknown as AppDefinition) : null;
}

export const publishedDefinition = (ctx: Ctx, row: Pick<AppRow, 'id' | 'publishedVersion'>) =>
  row.publishedVersion === null ? Promise.resolve(null) : versionDefinition(ctx, row.id, row.publishedVersion);

export const lintFor = (def: AppDefinition): AppLintIssue[] => lintApp(def, { providers: providerMap() });

/** JSON with sorted keys: jsonb reorders keys, so plain JSON.stringify cannot compare definitions. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : stableJson(x))).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

// ------------------------------------------------------------------ presenters

const listColumns = {
  id: apps.id,
  name: apps.name,
  description: apps.description,
  icon: apps.icon,
  folder: apps.folder,
  tags: apps.tags,
  ownerId: apps.ownerId,
  ownerTeamId: apps.ownerTeamId,
  publishedVersion: apps.publishedVersion,
  dirty: apps.dirty,
  access: apps.access,
  templateId: apps.templateId,
  revision: apps.revision,
  createdAt: apps.createdAt,
  updatedAt: apps.updatedAt,
  ownerName: users.name,
  ownerTeamName: teams.name,
  favoriteOf: appFavorites.userId,
  launch: sql<AppLaunchSettings | null>`${appVersions.definition}->'settings'->'launch'`,
};

function selectApps(ctx: Ctx, userId: string, where: SQL | undefined) {
  return ctx.db
    .select(listColumns)
    .from(apps)
    .leftJoin(users, eq(users.id, apps.ownerId))
    .leftJoin(teams, eq(teams.id, apps.ownerTeamId))
    .leftJoin(appFavorites, and(eq(appFavorites.appId, apps.id), eq(appFavorites.userId, userId)))
    .leftJoin(appVersions, and(eq(appVersions.appId, apps.id), eq(appVersions.version, apps.publishedVersion)))
    .where(where)
    .orderBy(asc(sql`lower(${apps.name})`), asc(apps.id))
    .limit(2000);
}

type ListRow = Awaited<ReturnType<typeof selectApps>>[number];

function presentSummary(r: ListRow, m: Member): AppSummary {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    icon: r.icon,
    folder: r.folder,
    tags: r.tags ?? [],
    publishedVersion: r.publishedVersion,
    hasDraftChanges: r.dirty,
    ownerId: r.ownerId,
    ownerName: r.ownerName ?? null,
    ownerTeamId: r.ownerTeamId,
    ownerTeamName: r.ownerTeamName ?? null,
    templateId: r.templateId,
    favorite: r.favoriteOf !== null,
    canEdit: rightsOf(r, m).edit,
    launch: r.launch && typeof r.launch === 'object' ? r.launch : null,
    revision: r.revision,
    updatedAt: r.updatedAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
  };
}

export interface AppListFilter {
  q?: string;
  folder?: string;
  favorites?: boolean;
  ownerId?: string;
  teamId?: string;
  /** Only apps the member can edit. */
  editable?: boolean;
}

/** Apps the member can use or edit. */
export async function listApps(ctx: Ctx, m: Member, f: AppListFilter = {}): Promise<AppSummary[]> {
  const conds: SQL[] = [];
  const q = f.q?.trim();
  if (q) {
    const like = `%${escapeLike(q)}%`;
    conds.push(or(ilike(apps.name, like), ilike(apps.description, like), ilike(apps.folder, like), sql`${apps.tags}::text ilike ${like}`)!);
  }
  if (f.folder !== undefined) conds.push(eq(apps.folder, f.folder));
  if (f.ownerId) conds.push(eq(apps.ownerId, f.ownerId));
  if (f.teamId) conds.push(eq(apps.ownerTeamId, f.teamId));
  if (f.favorites) conds.push(isNotNull(appFavorites.userId));
  const rows = await selectApps(ctx, m.id, conds.length ? and(...conds) : undefined);
  return rows
    .filter((r) => {
      const rights = rightsOf(r, m);
      // Members who cannot edit only see apps once they are published.
      return f.editable ? rights.edit : rights.edit || (rights.use && r.publishedVersion !== null);
    })
    .map((r) => presentSummary(r, m));
}

export async function appSummary(ctx: Ctx, m: Member, id: string): Promise<AppSummary> {
  const [r] = await selectApps(ctx, m.id, eq(apps.id, id));
  if (!r) throw notFound('App');
  return presentSummary(r, m);
}

/** The app as the member sees it: editors get the draft, lint and access rules; users the published version. */
export async function appDetail(ctx: Ctx, m: Member, row: AppRow): Promise<AppDetail> {
  const summary = await appSummary(ctx, m, row.id);
  const published = await publishedDefinition(ctx, row);
  if (!summary.canEdit) {
    return { ...summary, draft: published ?? emptyAppDefinition(), published, access: defaultAppAccess(), lint: [] };
  }
  const draft = draftOf(row);
  return { ...summary, draft, published, access: accessOf(row), lint: lintFor(draft) };
}

// ------------------------------------------------------------------ writes

async function assertTeam(ctx: Ctx, id: string): Promise<void> {
  const [t] = await ctx.db.select({ id: teams.id }).from(teams).where(eq(teams.id, id));
  if (!t) throw badRequest('Team not found');
}

async function assertUser(ctx: Ctx, id: string): Promise<void> {
  const [u] = await ctx.db.select({ id: users.id }).from(users).where(eq(users.id, id));
  if (!u) throw badRequest('User not found');
}

export interface AppInput {
  name: string;
  description?: string;
  icon?: string;
  folder?: string;
  tags?: string[];
  ownerTeamId?: string | null;
  definition?: unknown;
  access?: unknown;
  templateId?: string | null;
}

export async function createApp(ctx: Ctx, m: Member, input: AppInput): Promise<AppRow> {
  const definition = input.definition === undefined ? emptyAppDefinition() : parseDefinition(input.definition);
  const access = input.access === undefined ? defaultAppAccess() : parseAccess(input.access);
  if (input.ownerTeamId) await assertTeam(ctx, input.ownerTeamId);
  const [row] = await ctx.db
    .insert(apps)
    .values({
      name: input.name,
      description: input.description ?? '',
      icon: input.icon || 'AppWindow',
      folder: input.folder ?? '',
      tags: input.tags ?? [],
      ownerId: m.id,
      ownerTeamId: input.ownerTeamId ?? null,
      draft: stored(definition),
      access: access as unknown as Record<string, unknown>,
      templateId: input.templateId ?? null,
      dirty: true,
      createdBy: m.id,
      updatedBy: m.id,
    })
    .returning();
  return row!;
}

export interface AppPatch {
  /** Revision the editor loaded; a different current revision means someone else saved since. */
  revision: number;
  name?: string;
  description?: string;
  icon?: string;
  folder?: string;
  tags?: string[];
  ownerId?: string | null;
  ownerTeamId?: string | null;
  draft?: unknown;
}

/** Saves a draft or the app's details. Null when the revision is stale (someone else saved). */
export async function updateApp(ctx: Ctx, m: Member, row: AppRow, patch: AppPatch): Promise<AppRow | null> {
  let draft: AppDefinition | undefined;
  let dirty: boolean | undefined;
  if (patch.draft !== undefined) {
    draft = parseDefinition(patch.draft);
    const published = await publishedDefinition(ctx, row);
    dirty = !published || stableJson(published) !== stableJson(draft);
  }
  if (patch.ownerId !== undefined && patch.ownerId !== row.ownerId) {
    if (!(hasRole(m.user, 'admin') || row.ownerId === m.id)) throw forbidden('Only the owner or an admin can hand the app over');
    if (patch.ownerId) await assertUser(ctx, patch.ownerId);
  }
  if (patch.ownerTeamId) await assertTeam(ctx, patch.ownerTeamId);
  const [next] = await ctx.db
    .update(apps)
    .set({
      updatedAt: new Date(),
      updatedBy: m.id,
      revision: sql`${apps.revision} + 1`,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.icon !== undefined ? { icon: patch.icon || 'AppWindow' } : {}),
      ...(patch.folder !== undefined ? { folder: patch.folder } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.ownerId !== undefined ? { ownerId: patch.ownerId } : {}),
      ...(patch.ownerTeamId !== undefined ? { ownerTeamId: patch.ownerTeamId } : {}),
      ...(draft ? { draft: stored(draft), dirty } : {}),
    })
    .where(and(eq(apps.id, row.id), eq(apps.revision, patch.revision)))
    .returning();
  return next ?? null;
}

async function nextVersion(ctx: Ctx, appId: string): Promise<number> {
  const [r] = await ctx.db
    .select({ max: sql<number | null>`max(${appVersions.version})` })
    .from(appVersions)
    .where(eq(appVersions.appId, appId));
  return Number(r?.max ?? 0) + 1;
}

export type PublishResult = { version: number } | { issues: AppLintIssue[] };

/** Publishes the draft as a new immutable version (lint errors block it). */
export function publishApp(ctx: Ctx, m: Member, appId: string, note: string, revision?: number): Promise<PublishResult> {
  return ctx.mutex.run(`app:${appId}`, async () => {
    const row = await loadApp(ctx, appId);
    if (revision !== undefined && revision !== row.revision) throw conflict('The draft changed since you opened it; reload before publishing');
    const def = parseDefinition(row.draft);
    const issues = lintErrors(lintFor(def));
    if (issues.length) return { issues };
    const version = await nextVersion(ctx, appId);
    await ctx.db.insert(appVersions).values({ appId, version, definition: stored(def), note, createdBy: m.id });
    await ctx.db
      .update(apps)
      .set({ publishedVersion: version, dirty: sql`${apps.revision} <> ${row.revision}`, updatedAt: new Date(), updatedBy: m.id })
      .where(eq(apps.id, appId));
    return { version };
  });
}

/** Publishes an old version again as a new version; optionally replaces the draft with it too. */
export function rollbackApp(ctx: Ctx, m: Member, appId: string, from: number, note: string, restoreDraft: boolean): Promise<PublishResult> {
  return ctx.mutex.run(`app:${appId}`, async () => {
    const row = await loadApp(ctx, appId);
    const old = await versionDefinition(ctx, appId, from);
    if (!old) throw notFound(`Version ${from}`);
    const def = parseDefinition(old);
    const issues = lintErrors(lintFor(def));
    if (issues.length) return { issues };
    const version = await nextVersion(ctx, appId);
    await ctx.db.insert(appVersions).values({ appId, version, definition: stored(def), note: note || `Rolled back to version ${from}`, createdBy: m.id });
    const dirty = !restoreDraft && stableJson(draftOf(row)) !== stableJson(def);
    await ctx.db
      .update(apps)
      .set({
        publishedVersion: version,
        dirty,
        updatedAt: new Date(),
        updatedBy: m.id,
        ...(restoreDraft ? { draft: stored(def), revision: sql`${apps.revision} + 1` } : {}),
      })
      .where(eq(apps.id, appId));
    return { version };
  });
}

export async function listVersions(ctx: Ctx, appId: string): Promise<AppVersionInfo[]> {
  const rows = await ctx.db
    .select({ version: appVersions.version, note: appVersions.note, createdBy: appVersions.createdBy, createdByName: users.name, createdAt: appVersions.createdAt })
    .from(appVersions)
    .leftJoin(users, eq(users.id, appVersions.createdBy))
    .where(eq(appVersions.appId, appId))
    .orderBy(desc(appVersions.version))
    .limit(500);
  return rows.map((r) => ({ ...r, createdByName: r.createdByName ?? null, createdAt: r.createdAt.toISOString() }));
}

export async function deleteApp(ctx: Ctx, appId: string): Promise<void> {
  await ctx.db.delete(apps).where(eq(apps.id, appId));
}

export async function duplicateApp(ctx: Ctx, m: Member, row: AppRow, name?: string): Promise<AppRow> {
  return createApp(ctx, m, {
    name: (name?.trim() || `${row.name} (copy)`).slice(0, 120),
    description: row.description,
    icon: row.icon,
    folder: row.folder,
    tags: row.tags ?? [],
    ownerTeamId: row.ownerTeamId,
    definition: row.draft,
    access: row.access,
    templateId: row.templateId,
  });
}

export async function setAccess(ctx: Ctx, m: Member, row: AppRow, raw: unknown): Promise<AppAccess> {
  const access = parseAccess(raw);
  await ctx.db
    .update(apps)
    .set({ access: access as unknown as Record<string, unknown>, updatedAt: new Date(), updatedBy: m.id })
    .where(eq(apps.id, row.id));
  return access;
}

export async function setFavorite(ctx: Ctx, appId: string, userId: string, on: boolean): Promise<void> {
  if (on) await ctx.db.insert(appFavorites).values({ appId, userId }).onConflictDoNothing();
  else await ctx.db.delete(appFavorites).where(and(eq(appFavorites.appId, appId), eq(appFavorites.userId, userId)));
}

// ------------------------------------------------------------------ import and export

export async function exportApp(ctx: Ctx, row: AppRow, version?: number): Promise<AppExport> {
  let definition = draftOf(row);
  let sourceVersion = 0;
  if (version) {
    const def = await versionDefinition(ctx, row.id, version);
    if (!def) throw notFound(`Version ${version}`);
    definition = def;
    sourceVersion = version;
  }
  return {
    opsvornApp: 1,
    name: row.name,
    description: row.description,
    icon: row.icon,
    folder: row.folder,
    tags: row.tags ?? [],
    definition,
    sourceVersion,
    exportedAt: new Date().toISOString(),
  };
}


const zExport = z.object({
  opsvornApp: z.literal(1, { message: 'Not an Opsvorn app file (opsvornApp: 1 is missing)' }),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  icon: z.string().max(60).optional(),
  folder: z.string().max(120).optional(),
  tags: z.array(z.string().max(60)).max(30).optional(),
  definition: z.unknown(),
});

/**
 * References that only make sense on the instance the app came from (connections, approvers,
 * channels, services) are dropped when they do not exist here, with a warning for each.
 */
async function scrubReferences(ctx: Ctx, def: AppDefinition): Promise<string[]> {
  const warnings: string[] = [];
  const connectionIds = new Set((await listConnections(ctx)).map((c) => c.id));
  const userIds = new Set<string>();
  const channelIds = new Set<string>();
  for (const q of def.queries) {
    for (const id of q.approval?.approverIds ?? []) userIds.add(id);
    for (const id of q.approval?.channelIds ?? []) channelIds.add(id);
  }
  const knownUsers = userIds.size ? new Set((await ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, [...userIds]))).map((r) => r.id)) : new Set<string>();
  const knownChannels = channelIds.size ? new Set((await ctx.db.select({ id: channels.id }).from(channels).where(inArray(channels.id, [...channelIds]))).map((r) => r.id)) : new Set<string>();
  for (const q of def.queries) {
    if (q.connectionId && !connectionIds.has(q.connectionId)) {
      warnings.push(`Query "${q.id}": its connection does not exist here; choose one before running it`);
      q.connectionId = null;
    }
    if (q.approval) {
      const before = q.approval.approverIds?.length ?? 0;
      q.approval.approverIds = (q.approval.approverIds ?? []).filter((id) => knownUsers.has(id));
      if (q.approval.approverIds.length < before) warnings.push(`Query "${q.id}": approvers who are not members here were removed`);
      const chBefore = q.approval.channelIds?.length ?? 0;
      q.approval.channelIds = (q.approval.channelIds ?? []).filter((id) => knownChannels.has(id));
      if (q.approval.channelIds.length < chBefore) warnings.push(`Query "${q.id}": approval channels that do not exist here were removed`);
    }
  }
  const launch = def.settings?.launch;
  if (launch?.serviceIds?.length) {
    const known = new Set((await ctx.db.select({ id: services.id }).from(services).where(inArray(services.id, launch.serviceIds))).map((r) => r.id));
    const kept = launch.serviceIds.filter((id) => known.has(id));
    if (kept.length < launch.serviceIds.length) warnings.push('"Open in app" services that do not exist here were removed');
    launch.serviceIds = kept;
  }
  return warnings;
}

export async function importApp(ctx: Ctx, m: Member, raw: unknown, overrides: { name?: string; folder?: string } = {}): Promise<{ row: AppRow; warnings: string[] }> {
  const res = zExport.safeParse(raw);
  if (!res.success) {
    const issue = res.error.issues[0];
    throw badRequest(`Invalid app file: ${issue?.path.length ? `${issue.path.join('.')}: ` : ''}${issue?.message ?? 'invalid'}`);
  }
  const body = res.data;
  const definition = parseDefinition(body.definition);
  const warnings = await scrubReferences(ctx, definition);
  const row = await createApp(ctx, m, {
    name: overrides.name?.trim() || body.name,
    description: body.description,
    icon: body.icon,
    folder: overrides.folder ?? body.folder,
    tags: body.tags,
    definition,
  });
  return { row, warnings };
}

// ------------------------------------------------------------------ usage and analytics

const USAGE_COLUMNS = {
  views: appUsage.views,
  queryRuns: appUsage.queryRuns,
  queryErrors: appUsage.queryErrors,
  actionRuns: appUsage.actionRuns,
  actionErrors: appUsage.actionErrors,
};
export type UsageDelta = Partial<Record<keyof typeof USAGE_COLUMNS, number>>;

const today = () => new Date().toISOString().slice(0, 10);

/** Adds to today's counters of an app and member (never throws: analytics must not fail a run). */
export async function bumpUsage(ctx: Ctx, appId: string, userId: string, delta: UsageDelta): Promise<void> {
  const entries = Object.entries(delta).filter(([, n]) => n) as Array<[keyof typeof USAGE_COLUMNS, number]>;
  if (!entries.length) return;
  try {
    await ctx.db
      .insert(appUsage)
      .values({ appId, day: today(), userId, ...Object.fromEntries(entries) })
      .onConflictDoUpdate({
        target: [appUsage.appId, appUsage.day, appUsage.userId],
        set: Object.fromEntries(entries.map(([k, n]) => [k, sql`${USAGE_COLUMNS[k]} + ${n}`])),
      });
  } catch (err) {
    ctx.log.child('appbuilder').warn('could not update app usage', err instanceof Error ? err.message : err);
  }
}

const sumOf = (col: (typeof USAGE_COLUMNS)[keyof typeof USAGE_COLUMNS]) => sql<number>`coalesce(sum(${col}), 0)::int`;
const usageTotals = {
  views: sumOf(appUsage.views),
  queryRuns: sumOf(appUsage.queryRuns),
  queryErrors: sumOf(appUsage.queryErrors),
  actionRuns: sumOf(appUsage.actionRuns),
  actionErrors: sumOf(appUsage.actionErrors),
  users: sql<number>`count(distinct ${appUsage.userId})::int`,
};
const zeroTotals = (): AppUsageTotals => ({ views: 0, queryRuns: 0, queryErrors: 0, actionRuns: 0, actionErrors: 0, users: 0 });
const num = (t: AppUsageTotals): AppUsageTotals => ({
  views: Number(t.views),
  queryRuns: Number(t.queryRuns),
  queryErrors: Number(t.queryErrors),
  actionRuns: Number(t.actionRuns),
  actionErrors: Number(t.actionErrors),
  users: Number(t.users),
});

/** Daily usage of the given apps (null: all) over the last `days` days. */
export async function appAnalytics(ctx: Ctx, appIds: string[] | null, days: number): Promise<AppAnalytics> {
  const dayList: string[] = [];
  const end = Date.now();
  for (let i = days - 1; i >= 0; i--) dayList.push(new Date(end - i * 86_400_000).toISOString().slice(0, 10));
  const empty: AppAnalytics = { days: dayList.map((day) => ({ day, ...zeroTotals() })), apps: [], users: [], totals: zeroTotals() };
  if (appIds && !appIds.length) return empty;
  const cond = and(gte(appUsage.day, dayList[0]!), appIds ? inArray(appUsage.appId, appIds) : undefined);
  const [byDay, byApp, byUser, [totals]] = await Promise.all([
    ctx.db.select({ day: appUsage.day, ...usageTotals }).from(appUsage).where(cond).groupBy(appUsage.day),
    ctx.db
      .select({ appId: appUsage.appId, name: apps.name, lastUsed: sql<string | null>`max(${appUsage.day})::text`, ...usageTotals })
      .from(appUsage)
      .innerJoin(apps, eq(apps.id, appUsage.appId))
      .where(cond)
      .groupBy(appUsage.appId, apps.name),
    ctx.db
      .select({
        userId: appUsage.userId,
        name: users.name,
        views: sumOf(appUsage.views),
        runs: sql<number>`coalesce(sum(${appUsage.queryRuns} + ${appUsage.actionRuns}), 0)::int`,
      })
      .from(appUsage)
      .innerJoin(users, eq(users.id, appUsage.userId))
      .where(cond)
      .groupBy(appUsage.userId, users.name)
      .orderBy(desc(sql`coalesce(sum(${appUsage.views} + ${appUsage.queryRuns} + ${appUsage.actionRuns}), 0)`))
      .limit(20),
    ctx.db.select(usageTotals).from(appUsage).where(cond),
  ]);
  const perDay = new Map(byDay.map((d) => [String(d.day).slice(0, 10), num(d)]));
  return {
    days: dayList.map((day) => ({ day, ...(perDay.get(day) ?? zeroTotals()) })),
    apps: byApp
      .map((a) => ({ appId: a.appId, name: a.name, lastUsed: a.lastUsed ? String(a.lastUsed).slice(0, 10) : null, ...num(a) }))
      .sort((a, b) => b.views + b.queryRuns + b.actionRuns - (a.views + a.queryRuns + a.actionRuns)),
    users: byUser.map((u) => ({ userId: u.userId, name: u.name, views: Number(u.views), runs: Number(u.runs) })),
    totals: totals ? num(totals) : zeroTotals(),
  };
}

// ------------------------------------------------------------------ "Open in app"

export interface LaunchTarget {
  kind: 'alert' | 'incident';
  serviceIds: string[];
  severity: string | null;
  /** Query string the app opens with (`alertId=42`). */
  query: string;
}

export function launchMatches(launch: AppLaunchSettings | null | undefined, t: Pick<LaunchTarget, 'kind' | 'serviceIds' | 'severity'>): boolean {
  if (!launch) return false;
  if (t.kind === 'alert' ? !launch.alerts : !launch.incidents) return false;
  if (launch.serviceIds?.length && !t.serviceIds.some((id) => launch.serviceIds!.includes(id))) return false;
  if (launch.severities?.length && !(t.severity && launch.severities.includes(t.severity))) return false;
  return true;
}

/** Published apps the member can use that offer themselves for this alert or incident. */
export async function launchersFor(ctx: Ctx, m: Member, t: LaunchTarget): Promise<AppLauncher[]> {
  const rows = await selectApps(ctx, m.id, isNotNull(apps.publishedVersion));
  return rows
    .filter((r) => rightsOf(r, m).use && launchMatches(r.launch && typeof r.launch === 'object' ? r.launch : null, t))
    .slice(0, 50)
    .map((r) => ({ id: r.id, name: r.name, icon: r.icon, description: r.description, url: `/app-builder/apps/${r.id}?${t.query}` }));
}

/** Display names of members (for approvals and run records). */
export async function userNames(ctx: Ctx, ids: Array<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((x): x is string => typeof x === 'string'))];
  if (!wanted.length) return new Map();
  const rows = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, wanted));
  return new Map(rows.map((r) => [r.id, r.name]));
}
