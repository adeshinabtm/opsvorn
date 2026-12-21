// RUM applications: CRUD, client tokens and the token -> app cache used by the public intake.
import { and, asc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import { rumApps, rumEvents, rumSessions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { randomToken } from '../../lib/crypto';
import { conflict } from '../../lib/util';
import type { RumApp } from '../../shared/rum';
import { parseOriginPattern } from './cors';

export type RumAppRow = typeof rumApps.$inferSelect;

const DAY_MS = 86_400_000;

export const newClientToken = () => `vrc_${randomToken(24)}`;

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/;

const zOrigin = z
  .string()
  .trim()
  .max(200)
  .refine((v) => parseOriginPattern(v) !== null, {
    message: 'Origins look like https://shop.example.com, https://*.example.com or *',
  })
  .transform((v) => parseOriginPattern(v)!);

/** Absolute URL prefix (`https://api.example.com`, `https://example.com/api`) or wildcard origin. */
export function parseTraceOrigin(raw: string): string | null {
  const v = raw.trim().replace(/\/+$/, '');
  if (/^https?:\/\/\*\.[a-z0-9.-]+(:\d{1,5})?$/i.test(v)) return v.toLowerCase();
  const m = v.match(/^(https?:\/\/[a-z0-9.-]+(?::\d{1,5})?)(\/[^\s?#]*)?$/i);
  return m ? `${m[1]!.toLowerCase()}${m[2] ?? ''}` : null;
}

const zTraceOrigin = z
  .string()
  .trim()
  .max(300)
  .refine((v) => parseTraceOrigin(v) !== null, {
    message: 'Trace origins look like https://api.example.com or https://*.example.com',
  })
  .transform((v) => parseTraceOrigin(v)!);

const dedupe = <T>(list: T[]) => [...new Set(list)];

export const zRumAppInput = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  service: z.string().trim().min(1, 'Service is required').max(100).regex(SLUG, 'Service may contain letters, digits, ".", "_", "-" and "/"'),
  env: z.string().trim().min(1).max(50).regex(SLUG, 'Env may contain letters, digits, ".", "_", "-" and "/"').optional(),
  allowedOrigins: z.array(zOrigin).max(50).transform(dedupe).optional(),
  traceOrigins: z.array(zTraceOrigin).max(50).transform(dedupe).optional(),
  sessionSampleRate: z.number().min(0).max(100).optional(),
});
export const zRumAppPatch = zRumAppInput.partial();
export type RumAppCreate = z.infer<typeof zRumAppInput>;
export type RumAppPatch = z.infer<typeof zRumAppPatch>;

type Stats = RumApp['stats'];
const EMPTY_STATS: Stats = { sessions: 0, views: 0, errors: 0 };

export function toRumApp(row: RumAppRow, stats: Stats = EMPTY_STATS): RumApp {
  return {
    id: row.id,
    name: row.name,
    service: row.service,
    env: row.env,
    clientToken: row.clientToken,
    allowedOrigins: row.allowedOrigins,
    traceOrigins: row.traceOrigins,
    sessionSampleRate: row.sessionSampleRate,
    lastEventAt: row.lastEventAt ? row.lastEventAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    stats,
  };
}

/** Sessions, views and errors per app over the last 24 hours. */
async function appStats(ctx: Pick<Ctx, 'db'>, ids: string[], now: number): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>();
  if (!ids.length) return out;
  const since = new Date(now - DAY_MS);
  const [sessions, events] = await Promise.all([
    ctx.db
      .select({ appId: rumSessions.appId, n: sql<number>`count(*)::int` })
      .from(rumSessions)
      .where(and(inArray(rumSessions.appId, ids), gte(rumSessions.lastSeenAt, since)))
      .groupBy(rumSessions.appId),
    ctx.db
      .select({ appId: rumEvents.appId, type: rumEvents.type, n: sql<number>`count(*)::int` })
      .from(rumEvents)
      .where(and(inArray(rumEvents.type, ['view', 'error']), gte(rumEvents.ts, since), inArray(rumEvents.appId, ids)))
      .groupBy(rumEvents.appId, rumEvents.type),
  ]);
  const get = (id: string) => {
    let s = out.get(id);
    if (!s) out.set(id, (s = { ...EMPTY_STATS }));
    return s;
  };
  for (const r of sessions) get(r.appId).sessions = Number(r.n);
  for (const r of events) {
    if (r.type === 'view') get(r.appId).views = Number(r.n);
    else get(r.appId).errors = Number(r.n);
  }
  return out;
}

export async function listRumApps(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<RumApp[]> {
  const list = await ctx.db.select().from(rumApps).orderBy(asc(rumApps.name));
  const stats = await appStats(
    ctx,
    list.map((a) => a.id),
    now,
  );
  return list.map((a) => toRumApp(a, stats.get(a.id)));
}

export async function getRumAppRow(ctx: Pick<Ctx, 'db'>, id: string): Promise<RumAppRow | null> {
  const [row] = await ctx.db.select().from(rumApps).where(eq(rumApps.id, id));
  return row ?? null;
}

export async function getRumApp(ctx: Pick<Ctx, 'db'>, id: string, now = Date.now()): Promise<RumApp | null> {
  const row = await getRumAppRow(ctx, id);
  if (!row) return null;
  return toRumApp(row, (await appStats(ctx, [id], now)).get(id));
}

async function assertNameFree(ctx: Pick<Ctx, 'db'>, name: string, exceptId?: string) {
  const [dup] = await ctx.db
    .select({ id: rumApps.id })
    .from(rumApps)
    .where(and(sql`lower(${rumApps.name}) = lower(${name})`, exceptId ? ne(rumApps.id, exceptId) : undefined));
  if (dup) throw conflict(`An application named "${name}" already exists`);
}

export async function createRumApp(ctx: Pick<Ctx, 'db'>, input: RumAppCreate, userId: string | null): Promise<RumAppRow> {
  await assertNameFree(ctx, input.name);
  const [row] = await ctx.db
    .insert(rumApps)
    .values({
      name: input.name,
      service: input.service,
      env: input.env ?? 'prod',
      clientToken: newClientToken(),
      allowedOrigins: input.allowedOrigins ?? [],
      traceOrigins: input.traceOrigins ?? [],
      sessionSampleRate: input.sessionSampleRate ?? 100,
      createdBy: userId,
    })
    .returning();
  return row!;
}

export async function updateRumApp(ctx: Pick<Ctx, 'db'>, id: string, patch: RumAppPatch): Promise<RumAppRow | null> {
  if (patch.name !== undefined) await assertNameFree(ctx, patch.name, id);
  const [row] = await ctx.db
    .update(rumApps)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(rumApps.id, id))
    .returning();
  invalidateRumAppCache(ctx);
  return row ?? null;
}

export async function rotateRumAppToken(ctx: Pick<Ctx, 'db'>, id: string): Promise<RumAppRow | null> {
  const [row] = await ctx.db
    .update(rumApps)
    .set({ clientToken: newClientToken(), updatedAt: new Date() })
    .where(eq(rumApps.id, id))
    .returning();
  invalidateRumAppCache(ctx);
  return row ?? null;
}

export async function deleteRumApp(ctx: Pick<Ctx, 'db'>, id: string): Promise<RumAppRow | null> {
  const [row] = await ctx.db.delete(rumApps).where(eq(rumApps.id, id)).returning();
  invalidateRumAppCache(ctx);
  return row ?? null;
}

// ---------------------------------------------------------------- token cache

const HIT_TTL_MS = 30_000;
const MISS_TTL_MS = 10_000;
const MAX_ENTRIES = 5_000;

interface CacheEntry {
  app: RumAppRow | null;
  at: number;
}

const CACHE = new WeakMap<object, Map<string, CacheEntry>>();

function cacheFor(ctx: Pick<Ctx, 'db'>): Map<string, CacheEntry> {
  let m = CACHE.get(ctx.db);
  if (!m) CACHE.set(ctx.db, (m = new Map()));
  return m;
}

export function invalidateRumAppCache(ctx: Pick<Ctx, 'db'>): void {
  cacheFor(ctx).clear();
}

export const CLIENT_TOKEN_RE = /^vrc_[A-Za-z0-9_-]{16,64}$/;

/**
 * Resolves a client token (cached briefly; rotation and deletion clear the cache of this process,
 * other instances pick the change up within 30 seconds). The returned row is shared: ingest keeps
 * `viewRoutes` and `lastEventAt` on it up to date.
 */
export async function rumAppByToken(ctx: Pick<Ctx, 'db'>, token: string, now = Date.now()): Promise<RumAppRow | null> {
  if (!CLIENT_TOKEN_RE.test(token)) return null;
  const cache = cacheFor(ctx);
  const hit = cache.get(token);
  if (hit && now - hit.at < (hit.app ? HIT_TTL_MS : MISS_TTL_MS)) return hit.app;
  const [row] = await ctx.db.select().from(rumApps).where(eq(rumApps.clientToken, token));
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(token, { app: row ?? null, at: now });
  return row ?? null;
}
