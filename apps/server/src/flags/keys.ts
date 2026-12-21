// SDK keys. Server keys download the full environment config and evaluate every flag; client keys
// (safe to ship in browsers and apps) only evaluate client-side flags remotely, from allowed origins.
// Keys are shown once and stored as a SHA-256 hash.
import crypto from 'node:crypto';
import { asc, desc, eq, sql } from 'drizzle-orm';
import { auditLog, flagSdkKeys } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, notFound } from '../lib/util';
import type { FlagSdkKey } from '../shared/flags';
import { parseOriginPattern } from '../telemetry/rum/cors';
import type { FlagActor } from './changes';
import { getEnvironment, iso } from './store';
import { flagStreams } from './stream';

export type SdkKeyRow = typeof flagSdkKeys.$inferSelect;
export type SdkKeyKind = 'server' | 'client';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const KEY_RE = /^vgf_(srv|cli)_[A-Za-z0-9]{32}$/;

export const hashSdkKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

export function generateSdkKey(kind: SdkKeyKind): { key: string; prefix: string; hash: string } {
  const bytes = crypto.randomBytes(32);
  let body = '';
  // 62 does not divide 256, but the bias over 32 characters is negligible for a random token.
  for (const b of bytes) body += ALPHABET[b % ALPHABET.length];
  const key = `vgf_${kind === 'server' ? 'srv' : 'cli'}_${body}`;
  return { key, prefix: key.slice(0, 12), hash: hashSdkKey(key) };
}

export function toSdkKey(r: SdkKeyRow): FlagSdkKey {
  return {
    id: r.id,
    name: r.name,
    envKey: r.envKey,
    kind: r.kind === 'client' ? 'client' : 'server',
    prefix: r.prefix,
    allowedOrigins: r.allowedOrigins,
    createdAt: r.createdAt.toISOString(),
    lastUsedAt: iso(r.lastUsedAt),
    revokedAt: iso(r.revokedAt),
  };
}

interface CachedKey {
  row: SdkKeyRow | null;
  at: number;
}

const caches = new WeakMap<Ctx, Map<string, CachedKey>>();
const CACHE_MS = 30_000;
const TOUCH_MS = 60_000;

function cacheOf(ctx: Ctx): Map<string, CachedKey> {
  let c = caches.get(ctx);
  if (!c) caches.set(ctx, (c = new Map()));
  return c;
}

/** Drops cached lookups so revocations and origin edits apply at once on this instance. */
export function forgetSdkKeys(ctx: Ctx): void {
  cacheOf(ctx).clear();
}

/** The active key row for a presented key, or null. Lookups are cached for 30 s. */
export async function verifySdkKey(ctx: Ctx, key: string): Promise<SdkKeyRow | null> {
  if (!KEY_RE.test(key)) return null;
  const hash = hashSdkKey(key);
  const cache = cacheOf(ctx);
  const now = Date.now();
  let hit = cache.get(hash);
  if (!hit || now - hit.at > CACHE_MS) {
    const [row] = await ctx.db.select().from(flagSdkKeys).where(eq(flagSdkKeys.keyHash, hash));
    if (cache.size > 5000) cache.clear();
    hit = { row: row ?? null, at: now };
    cache.set(hash, hit);
  }
  const row = hit.row;
  if (!row || row.revokedAt) return null;
  if (!row.lastUsedAt || now - row.lastUsedAt.getTime() > TOUCH_MS) {
    row.lastUsedAt = new Date(now);
    ctx.db
      .update(flagSdkKeys)
      .set({ lastUsedAt: row.lastUsedAt })
      .where(eq(flagSdkKeys.id, row.id))
      .catch((err: Error) => ctx.log.warn(`updating SDK key last use failed: ${err.message}`));
  }
  return row;
}

export async function sdkKeysInUse(ctx: Ctx, envKey: string): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(flagSdkKeys)
    .where(sql`${flagSdkKeys.envKey} = ${envKey} and ${flagSdkKeys.revokedAt} is null`);
  return row?.n ?? 0;
}

// ---------------------------------------------------------------------------- administration

export async function listSdkKeys(ctx: Ctx): Promise<FlagSdkKey[]> {
  const list = await ctx.db.select().from(flagSdkKeys).orderBy(sql`${flagSdkKeys.revokedAt} is not null`, asc(flagSdkKeys.envKey), desc(flagSdkKeys.createdAt));
  return list.map(toSdkKey);
}

function cleanOrigins(list: string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    if (!raw.trim()) continue;
    const o = parseOriginPattern(raw.trim());
    if (!o) throw badRequest(`Not an origin: ${raw.trim()} (use https://app.example.com, https://*.example.com or *)`);
    if (!out.includes(o)) out.push(o);
  }
  return out;
}

export async function createSdkKey(
  ctx: Ctx,
  input: { name: string; envKey: string; kind: SdkKeyKind; allowedOrigins: string[] },
  actor: FlagActor,
): Promise<{ key: string; sdkKey: FlagSdkKey }> {
  await getEnvironment(ctx, input.envKey);
  const origins = input.kind === 'client' ? cleanOrigins(input.allowedOrigins) : [];
  const gen = generateSdkKey(input.kind);
  const [row] = await ctx.db
    .insert(flagSdkKeys)
    .values({ name: input.name.trim() || `${input.envKey} ${input.kind}`, envKey: input.envKey, kind: input.kind, keyHash: gen.hash, prefix: gen.prefix, allowedOrigins: origins, createdBy: actor.userId })
    .returning();
  await ctx.db.insert(auditLog).values({ userId: actor.userId, action: 'flag_sdk_key.create', entityType: 'flag_sdk_key', entityId: row!.id, meta: { env: input.envKey, kind: input.kind, prefix: gen.prefix } });
  return { key: gen.key, sdkKey: toSdkKey(row!) };
}

export async function updateSdkKey(ctx: Ctx, id: string, patch: { name?: string; allowedOrigins?: string[] }, actor: FlagActor): Promise<FlagSdkKey> {
  const [row] = await ctx.db.select().from(flagSdkKeys).where(eq(flagSdkKeys.id, id));
  if (!row) throw notFound('SDK key');
  const set: Partial<typeof flagSdkKeys.$inferInsert> = {};
  if (patch.name !== undefined) set.name = patch.name.trim() || row.name;
  if (patch.allowedOrigins !== undefined) set.allowedOrigins = row.kind === 'client' ? cleanOrigins(patch.allowedOrigins) : [];
  if (!Object.keys(set).length) return toSdkKey(row);
  const [next] = await ctx.db.update(flagSdkKeys).set(set).where(eq(flagSdkKeys.id, id)).returning();
  forgetSdkKeys(ctx);
  await ctx.db.insert(auditLog).values({ userId: actor.userId, action: 'flag_sdk_key.update', entityType: 'flag_sdk_key', entityId: id, meta: { fields: Object.keys(set) } });
  return toSdkKey(next!);
}

/** Revokes a key at once on this instance (other instances within the 30 s lookup cache). */
export async function revokeSdkKey(ctx: Ctx, id: string, actor: FlagActor): Promise<FlagSdkKey> {
  const [row] = await ctx.db.select().from(flagSdkKeys).where(eq(flagSdkKeys.id, id));
  if (!row) throw notFound('SDK key');
  if (row.revokedAt) return toSdkKey(row);
  const [next] = await ctx.db.update(flagSdkKeys).set({ revokedAt: new Date() }).where(eq(flagSdkKeys.id, id)).returning();
  forgetSdkKeys(ctx);
  flagStreams(ctx).closeKey(id);
  await ctx.db.insert(auditLog).values({ userId: actor.userId, action: 'flag_sdk_key.revoke', entityType: 'flag_sdk_key', entityId: id, meta: { env: row.envKey, prefix: row.prefix } });
  return toSdkKey(next!);
}

/** Deletes a revoked key for good. */
export async function deleteSdkKey(ctx: Ctx, id: string, actor: FlagActor): Promise<void> {
  const [row] = await ctx.db.select().from(flagSdkKeys).where(eq(flagSdkKeys.id, id));
  if (!row) throw notFound('SDK key');
  if (!row.revokedAt) throw badRequest('Revoke the key before deleting it');
  await ctx.db.delete(flagSdkKeys).where(eq(flagSdkKeys.id, id));
  forgetSdkKeys(ctx);
  await ctx.db.insert(auditLog).values({ userId: actor.userId, action: 'flag_sdk_key.delete', entityType: 'flag_sdk_key', entityId: id, meta: { prefix: row.prefix } });
}
