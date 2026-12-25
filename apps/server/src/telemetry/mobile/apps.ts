// Mobile apps: a mobile app is a RUM application (client token, service, env, sampling) plus its
// mobile settings. Intake resolves events to apps by client token, by Opsvorn app id or by the
// Datadog application id the SDK was configured with.
import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { mobileApps, rumApps } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { conflict, notFound } from '../../lib/util';
import { compareVersions, crashFreeRate, MOBILE_PLATFORMS, type MobileApp, type MobilePlatform } from '../../shared/mobile';
import { createRumApp, deleteRumApp, getRumAppRow, invalidateRumAppCache, rotateRumAppToken, type RumAppRow, rumAppByToken, updateRumApp } from '../rum/apps';
import { rows } from '../rum/sqlutil';

type DbCtx = Pick<Ctx, 'db'>;
export type MobileAppRow = typeof mobileApps.$inferSelect;

export interface ResolvedApp {
  rum: RumAppRow;
  /** Null for browser RUM apps (Datadog browser SDK traffic). */
  mobile: MobileAppRow | null;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_DD_IDS = 20;
const DD_ID = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9._:-]+$/, 'Application ids may contain letters, digits, ".", "_", ":" and "-"')
  .transform((s) => s.toLowerCase());

export const zMobileAppInput = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  service: z.string().trim().min(1, 'Service is required').max(100).regex(SLUG, 'Service may contain letters, digits, ".", "_", "-" and "/"'),
  env: z.string().trim().min(1).max(50).regex(SLUG, 'Env may contain letters, digits, ".", "_", "-" and "/"').optional(),
  platform: z.enum(MOBILE_PLATFORMS),
  bundleId: z.string().trim().max(200).nullish(),
  ddApplicationIds: z
    .array(DD_ID)
    .max(MAX_DD_IDS)
    .transform((v) => [...new Set(v)])
    .optional(),
  requireToken: z.boolean().optional(),
  serviceId: z
    .string()
    .regex(UUID_RE, 'Invalid service id')
    .nullish(),
  sessionSampleRate: z.number().min(0).max(100).optional(),
});
export const zMobileAppPatch = zMobileAppInput.partial();
export type MobileAppInput = z.infer<typeof zMobileAppInput>;
export type MobileAppPatch = z.infer<typeof zMobileAppPatch>;

type Stats = MobileApp['stats'];
const EMPTY: Stats = { sessions: 0, crashFreeSessions: null, crashes: 0, openIssues: 0 };

export function toMobileApp(rum: RumAppRow, mobile: MobileAppRow, stats: Stats = EMPTY, latestVersion: string | null = null): MobileApp {
  return {
    id: rum.id,
    name: rum.name,
    service: rum.service,
    env: rum.env,
    platform: (MOBILE_PLATFORMS as readonly string[]).includes(mobile.platform) ? (mobile.platform as MobilePlatform) : 'other',
    bundleId: mobile.bundleId,
    clientToken: rum.clientToken,
    ddApplicationIds: mobile.ddApplicationIds,
    requireToken: mobile.requireToken,
    serviceId: mobile.serviceId,
    createdAt: mobile.createdAt.toISOString(),
    lastEventAt: rum.lastEventAt?.toISOString() ?? null,
    latestVersion,
    stats,
  };
}

/** The highest version (numerically) among `versions`. */
export function latestOf(versions: Iterable<string>): string | null {
  let best: string | null = null;
  for (const v of versions) if (best === null || compareVersions(v, best) > 0) best = v;
  return best;
}

async function appStats(ctx: DbCtx, ids: string[] | null, from: Date): Promise<Map<string, { stats: Stats; latest: string | null }>> {
  const scope = (col: string) => (ids ? sql` and ${sql.raw(col)} in (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})` : sql``);
  const fromIso = from.toISOString();
  const [sess, crashes, issues, releases] = await Promise.all([
    ctx.db.execute(sql`select app_id, count(*)::int as n, count(*) filter (where crashed)::int as crashed
      from mobile_sessions where started_at >= ${fromIso}::timestamptz and not synthetic${scope('app_id')} group by app_id`),
    ctx.db.execute(sql`select app_id, count(*)::int as n from mobile_crashes where ts >= ${fromIso}::timestamptz and fatal${scope('app_id')} group by app_id`),
    ctx.db.execute(sql`select app_id, count(*)::int as n from mobile_issues where status = 'open'${scope('app_id')} group by app_id`),
    ctx.db.execute(sql`select app_id, version from mobile_releases where true${scope('app_id')}`),
  ]);
  const out = new Map<string, { stats: Stats; latest: string | null; versions: string[] }>();
  const of = (id: string) => {
    let e = out.get(id);
    if (!e) out.set(id, (e = { stats: { ...EMPTY }, latest: null, versions: [] }));
    return e;
  };
  for (const r of rows<{ app_id: string; n: number; crashed: number }>(sess)) {
    const e = of(r.app_id);
    e.stats.sessions = Number(r.n);
    e.stats.crashFreeSessions = crashFreeRate(Number(r.n), Number(r.crashed));
  }
  for (const r of rows<{ app_id: string; n: number }>(crashes)) of(r.app_id).stats.crashes = Number(r.n);
  for (const r of rows<{ app_id: string; n: number }>(issues)) of(r.app_id).stats.openIssues = Number(r.n);
  for (const r of rows<{ app_id: string; version: string }>(releases)) of(r.app_id).versions.push(r.version);
  for (const e of out.values()) e.latest = latestOf(e.versions);
  return out;
}

export async function listMobileApps(ctx: DbCtx, now = Date.now()): Promise<MobileApp[]> {
  const list = await ctx.db.select({ rum: rumApps, mobile: mobileApps }).from(mobileApps).innerJoin(rumApps, eq(rumApps.id, mobileApps.appId)).orderBy(asc(rumApps.name));
  const stats = await appStats(ctx, null, new Date(now - 86_400_000));
  return list.map(({ rum, mobile }) => {
    const s = stats.get(rum.id);
    return toMobileApp(rum, mobile, s?.stats, s?.latest ?? null);
  });
}

export async function getMobileAppRows(ctx: DbCtx, id: string): Promise<ResolvedApp | null> {
  if (!UUID_RE.test(id)) return null;
  const [row] = await ctx.db.select({ rum: rumApps, mobile: mobileApps }).from(mobileApps).innerJoin(rumApps, eq(rumApps.id, mobileApps.appId)).where(eq(mobileApps.appId, id));
  return row ?? null;
}

/** Throws 404 unless `id` is a mobile app. */
export async function requireMobileApp(ctx: DbCtx, id: string): Promise<{ rum: RumAppRow; mobile: MobileAppRow }> {
  const row = await getMobileAppRows(ctx, id);
  if (!row?.mobile) throw notFound('Mobile app');
  return row as { rum: RumAppRow; mobile: MobileAppRow };
}

export async function getMobileApp(ctx: DbCtx, id: string, now = Date.now()): Promise<MobileApp | null> {
  const row = await getMobileAppRows(ctx, id);
  if (!row?.mobile) return null;
  const s = (await appStats(ctx, [id], new Date(now - 86_400_000))).get(id);
  return toMobileApp(row.rum, row.mobile, s?.stats, s?.latest ?? null);
}

/** Datadog application ids already used by another app. */
async function assertIdsFree(ctx: DbCtx, ids: string[], exceptAppId?: string): Promise<void> {
  if (!ids.length) return;
  const dir = await directory(ctx, true);
  for (const id of ids) {
    const owner = dir.byAlias.get(id) ?? (dir.rum.has(id) ? id : undefined);
    if (owner && owner !== exceptAppId) throw conflict(`Application id ${id} already belongs to another app`);
  }
}

export async function createMobileApp(ctx: DbCtx, input: MobileAppInput, userId: string | null): Promise<MobileApp> {
  const ids = input.ddApplicationIds ?? [];
  await assertIdsFree(ctx, ids);
  const rum = await createRumApp(ctx, { name: input.name, service: input.service, env: input.env, sessionSampleRate: input.sessionSampleRate }, userId);
  try {
    const [mobile] = await ctx.db
      .insert(mobileApps)
      .values({
        appId: rum.id,
        platform: input.platform,
        bundleId: input.bundleId || null,
        ddApplicationIds: ids,
        requireToken: input.requireToken ?? false,
        serviceId: input.serviceId ?? null,
      })
      .returning();
    invalidateDirectory(ctx);
    return toMobileApp(rum, mobile!);
  } catch (err) {
    await deleteRumApp(ctx, rum.id);
    throw err;
  }
}

export async function updateMobileApp(ctx: DbCtx, id: string, patch: MobileAppPatch): Promise<MobileApp> {
  const current = await requireMobileApp(ctx, id);
  if (patch.ddApplicationIds) await assertIdsFree(ctx, patch.ddApplicationIds, id);
  const rumPatch = { name: patch.name, service: patch.service, env: patch.env, sessionSampleRate: patch.sessionSampleRate };
  const rumChanged = Object.fromEntries(Object.entries(rumPatch).filter(([, v]) => v !== undefined));
  const rum = Object.keys(rumChanged).length ? ((await updateRumApp(ctx, id, rumChanged)) ?? current.rum) : current.rum;
  const mobilePatch: Partial<typeof mobileApps.$inferInsert> = {};
  if (patch.platform !== undefined) mobilePatch.platform = patch.platform;
  if (patch.bundleId !== undefined) mobilePatch.bundleId = patch.bundleId || null;
  if (patch.ddApplicationIds !== undefined) mobilePatch.ddApplicationIds = patch.ddApplicationIds;
  if (patch.requireToken !== undefined) mobilePatch.requireToken = patch.requireToken;
  if (patch.serviceId !== undefined) mobilePatch.serviceId = patch.serviceId ?? null;
  let mobile = current.mobile;
  if (Object.keys(mobilePatch).length) {
    const [row] = await ctx.db
      .update(mobileApps)
      .set({ ...mobilePatch, updatedAt: new Date() })
      .where(eq(mobileApps.appId, id))
      .returning();
    mobile = row ?? mobile;
  }
  invalidateDirectory(ctx);
  return (await getMobileApp(ctx, id)) ?? toMobileApp(rum, mobile);
}

export async function rotateMobileAppToken(ctx: DbCtx, id: string): Promise<MobileApp> {
  await requireMobileApp(ctx, id);
  await rotateRumAppToken(ctx, id);
  invalidateDirectory(ctx);
  return (await getMobileApp(ctx, id))!;
}

export async function deleteMobileApp(ctx: DbCtx, id: string): Promise<MobileApp> {
  const app = await getMobileApp(ctx, id);
  if (!app) throw notFound('Mobile app');
  await deleteRumApp(ctx, id);
  invalidateDirectory(ctx);
  return app;
}

// ---------------------------------------------------------------------------- intake resolution

interface Directory {
  at: number;
  rum: Map<string, RumAppRow>;
  mobile: Map<string, MobileAppRow>;
  /** Datadog application id (lowercase) -> app id. */
  byAlias: Map<string, string>;
}

const DIRECTORY_TTL_MS = 30_000;
const DIRECTORIES = new WeakMap<object, Directory>();

async function directory(ctx: DbCtx, fresh = false, now = Date.now()): Promise<Directory> {
  const cached = DIRECTORIES.get(ctx.db);
  if (cached && !fresh && now - cached.at < DIRECTORY_TTL_MS) return cached;
  const [rum, mobile] = await Promise.all([ctx.db.select().from(rumApps), ctx.db.select().from(mobileApps)]);
  const dir: Directory = { at: now, rum: new Map(), mobile: new Map(), byAlias: new Map() };
  for (const r of rum) dir.rum.set(r.id, r);
  for (const m of mobile) {
    dir.mobile.set(m.appId, m);
    for (const alias of m.ddApplicationIds) if (!dir.byAlias.has(alias.toLowerCase())) dir.byAlias.set(alias.toLowerCase(), m.appId);
  }
  DIRECTORIES.set(ctx.db, dir);
  return dir;
}

export function invalidateDirectory(ctx: DbCtx): void {
  DIRECTORIES.delete(ctx.db);
  invalidateRumAppCache(ctx);
}

/** The app a client token (`vrc_…`) belongs to. */
export async function appByToken(ctx: DbCtx, token: string): Promise<ResolvedApp | null> {
  const rum = await rumAppByToken(ctx, token);
  if (!rum) return null;
  const dir = await directory(ctx);
  let mobile = dir.mobile.get(rum.id) ?? null;
  if (!mobile && dir.rum.has(rum.id) === false) mobile = (await directory(ctx, true)).mobile.get(rum.id) ?? null;
  return { rum, mobile };
}

/** The app with this Opsvorn id or Datadog application id. */
export async function appByApplicationId(ctx: DbCtx, applicationId: string): Promise<ResolvedApp | null> {
  const id = applicationId.trim().toLowerCase();
  if (!id) return null;
  for (const fresh of [false, true]) {
    const dir = await directory(ctx, fresh);
    const appId = dir.byAlias.get(id) ?? (dir.rum.has(id) ? id : null);
    if (appId && dir.rum.has(appId)) return { rum: dir.rum.get(appId)!, mobile: dir.mobile.get(appId) ?? null };
    if (fresh || Date.now() - dir.at < 1000) break;
  }
  return null;
}

/** Remembers the Datadog application id an SDK sent with this app's token. */
export async function recordApplicationId(ctx: DbCtx, app: ResolvedApp, applicationId: string): Promise<void> {
  const id = applicationId.trim().toLowerCase();
  if (!app.mobile || !id || id === app.rum.id || app.mobile.ddApplicationIds.includes(id) || app.mobile.ddApplicationIds.length >= MAX_DD_IDS) return;
  if (!/^[a-z0-9._:-]{1,100}$/.test(id)) return;
  const dir = await directory(ctx);
  const owner = dir.byAlias.get(id) ?? (dir.rum.has(id) ? id : null);
  if (owner && owner !== app.rum.id) return;
  app.mobile.ddApplicationIds = [...app.mobile.ddApplicationIds, id];
  await ctx.db.execute(sql`update mobile_apps set dd_application_ids = dd_application_ids || ${JSON.stringify([id])}::jsonb
    where app_id = ${app.rum.id} and not (dd_application_ids @> ${JSON.stringify([id])}::jsonb) and jsonb_array_length(dd_application_ids) < ${MAX_DD_IDS}`);
  DIRECTORIES.delete(ctx.db);
}

/** Adds mobile settings to a RUM app that starts receiving mobile SDK traffic. */
export async function ensureMobileRow(ctx: DbCtx, app: ResolvedApp, platform: MobilePlatform): Promise<MobileAppRow> {
  if (app.mobile) return app.mobile;
  await ctx.db.insert(mobileApps).values({ appId: app.rum.id, platform }).onConflictDoNothing();
  const [row] = await ctx.db.select().from(mobileApps).where(eq(mobileApps.appId, app.rum.id));
  DIRECTORIES.delete(ctx.db);
  app.mobile = row!;
  return row!;
}

/**
 * Creates an app for an unknown Datadog application id sent with an ingest or API key, named after
 * the service (made unique). Serialized per application id.
 */
export async function autoCreateApp(
  ctx: Pick<Ctx, 'db' | 'mutex'>,
  applicationId: string,
  hints: { service: string | null; env: string | null; platform: MobilePlatform; userId: string | null },
): Promise<ResolvedApp> {
  const id = applicationId.trim().toLowerCase();
  return ctx.mutex.run(`mobile-app:${id}`, async () => {
    const existing = await appByApplicationId(ctx, id);
    if (existing) return existing;
    const service = (hints.service && SLUG.test(hints.service) ? hints.service : 'mobile-app').slice(0, 100);
    const env = hints.env && SLUG.test(hints.env) ? hints.env.slice(0, 50) : undefined;
    const dir = await directory(ctx, true);
    const taken = new Set([...dir.rum.values()].map((r) => r.name.toLowerCase()));
    let name = service;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${service} (${i})`;
    const app = await createMobileApp(ctx, { name, service, env, platform: hints.platform, ddApplicationIds: UUID_RE.test(id) && dir.rum.has(id) ? [] : [id] }, hints.userId);
    const rum = await getRumAppRow(ctx, app.id);
    const [mobile] = await ctx.db.select().from(mobileApps).where(eq(mobileApps.appId, app.id));
    return { rum: rum!, mobile: mobile! };
  });
}
