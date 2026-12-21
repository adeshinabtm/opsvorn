// Persistence helpers for feature flags: environments, row mapping, and the per-environment config
// snapshot that OFREP, the SDK config download and the stream serve. Snapshots are cached in memory
// and rebuilt when the environment's revision moves, so several instances sharing a database stay
// consistent without cross-instance messaging.
import crypto from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { featureFlags, flagEnvConfigs, flagEnvironments, flagSegments, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { notFound } from '../lib/util';
import {
  DEFAULT_GUARD,
  FLAG_TYPES,
  defaultEnvConfig,
  normalizeEnvConfig,
  type FlagDefinition,
  type FlagEnvConfig,
  type FlagEnvironment,
  type FlagGuard,
  type FlagsConfigDocument,
  type FlagType,
  type SegmentDefinition,
  type UserRef,
} from '../shared/flags';

export type FlagRow = typeof featureFlags.$inferSelect;
export type EnvConfigRow = typeof flagEnvConfigs.$inferSelect;
export type SegmentRow = typeof flagSegments.$inferSelect;
export type Tx = Parameters<Parameters<Ctx['db']['transaction']>[0]>[0];
export type Db = Ctx['db'] | Tx;

export const DEFAULT_ENVIRONMENTS: Array<Omit<FlagEnvironment, 'revision'>> = [
  { key: 'production', name: 'Production', color: '#ef4444', requireApproval: false, production: true, position: 0 },
  { key: 'staging', name: 'Staging', color: '#f59e0b', requireApproval: false, production: false, position: 1 },
  { key: 'development', name: 'Development', color: '#22c55e', requireApproval: false, production: false, position: 2 },
];

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function toEnvironment(r: typeof flagEnvironments.$inferSelect): FlagEnvironment {
  return { key: r.key, name: r.name, color: r.color, requireApproval: r.requireApproval, production: r.production, position: r.position, revision: Number(r.revision) };
}

/** Environments in display order; the defaults are created on first use. */
export async function listEnvironments(ctx: Ctx): Promise<FlagEnvironment[]> {
  let list = await ctx.db.select().from(flagEnvironments).orderBy(asc(flagEnvironments.position), asc(flagEnvironments.key));
  if (!list.length) {
    await ctx.db.insert(flagEnvironments).values(DEFAULT_ENVIRONMENTS).onConflictDoNothing();
    list = await ctx.db.select().from(flagEnvironments).orderBy(asc(flagEnvironments.position), asc(flagEnvironments.key));
  }
  return list.map(toEnvironment);
}

export async function getEnvironment(ctx: Ctx, key: string): Promise<FlagEnvironment> {
  const envs = await listEnvironments(ctx);
  const env = envs.find((e) => e.key === key);
  if (!env) throw notFound('Environment');
  return env;
}

export function flagType(r: FlagRow): FlagType {
  return (FLAG_TYPES as readonly string[]).includes(r.type) ? (r.type as FlagType) : 'boolean';
}

export function guardOf(raw: unknown): FlagGuard {
  const g = raw && typeof raw === 'object' ? (raw as Partial<FlagGuard>) : {};
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    monitorIds: ids(g.monitorIds),
    sloIds: ids(g.sloIds),
    action: g.action === 'pause' ? 'pause' : 'rollback',
    channelIds: ids(g.channelIds),
    page: g.page === true,
    errorRateDelta: typeof g.errorRateDelta === 'number' && Number.isFinite(g.errorRateDelta) && g.errorRateDelta > 0 ? g.errorRateDelta : null,
    minSamples: typeof g.minSamples === 'number' && g.minSamples >= 1 ? Math.round(g.minSamples) : DEFAULT_GUARD.minSamples,
  };
}

export function configOf(flag: FlagRow, row: Pick<EnvConfigRow, 'config'> | null | undefined): FlagEnvConfig {
  if (!row) return defaultEnvConfig(flag.defaultOnVariation, flag.defaultOffVariation);
  return normalizeEnvConfig(row.config, flag.defaultOffVariation, flag.defaultOnVariation);
}

export function definitionOf(flag: FlagRow, row: Pick<EnvConfigRow, 'config' | 'version'> | null | undefined): FlagDefinition {
  return {
    key: flag.key,
    type: flagType(flag),
    salt: flag.salt,
    version: row?.version ?? 0,
    variations: flag.variations,
    clientSide: flag.clientSide,
    ...configOf(flag, row),
  };
}

export function segmentDefinition(s: SegmentRow): SegmentDefinition {
  return { key: s.key, included: s.included, excluded: s.excluded, rules: s.rules };
}

export async function findFlag(db: Db, key: string): Promise<FlagRow | undefined> {
  const [row] = await db.select().from(featureFlags).where(eq(featureFlags.key, key));
  return row;
}

export async function loadFlag(db: Db, key: string): Promise<FlagRow> {
  const row = await findFlag(db, key);
  if (!row) throw notFound('Flag');
  return row;
}

export async function envConfigRow(db: Db, flagId: string, envKey: string): Promise<EnvConfigRow | undefined> {
  const [row] = await db
    .select()
    .from(flagEnvConfigs)
    .where(and(eq(flagEnvConfigs.flagId, flagId), eq(flagEnvConfigs.envKey, envKey)));
  return row;
}

export async function userRefs(db: Db, ids: Array<string | null | undefined>): Promise<Map<string, UserRef>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map();
  const found = await db.select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, list));
  return new Map(found.map((u) => [u.id, u]));
}

/** Marks environments as changed (all of them when `envKeys` is null). */
export async function bumpRevisions(db: Db, envKeys: string[] | null): Promise<void> {
  if (envKeys && !envKeys.length) return;
  await db
    .update(flagEnvironments)
    .set({ revision: sql`${flagEnvironments.revision} + 1` })
    .where(envKeys ? inArray(flagEnvironments.key, envKeys) : sql`true`);
}

// ------------------------------------------------------------------------------- snapshots

export interface EnvSnapshot {
  env: string;
  revision: number;
  doc: FlagsConfigDocument;
  /** Serialized `doc`, sent as is by the config endpoint. */
  body: string;
  etag: string;
  checkedAt: number;
}

const caches = new WeakMap<Ctx, Map<string, EnvSnapshot>>();
const building = new WeakMap<Ctx, Map<string, Promise<EnvSnapshot>>>();
const listeners = new WeakMap<Ctx, Set<(envKeys: string[] | null) => void>>();
/** Snapshots older than this re-check the revision (other instances may have written). */
const RECHECK_MS = 1000;

function cacheOf(ctx: Ctx): Map<string, EnvSnapshot> {
  let c = caches.get(ctx);
  if (!c) caches.set(ctx, (c = new Map()));
  return c;
}

async function buildSnapshot(ctx: Ctx, env: string, revision: number): Promise<EnvSnapshot> {
  const [list, segs] = await Promise.all([
    ctx.db
      .select({ flag: featureFlags, cfg: flagEnvConfigs })
      .from(featureFlags)
      .leftJoin(flagEnvConfigs, and(eq(flagEnvConfigs.flagId, featureFlags.id), eq(flagEnvConfigs.envKey, env)))
      .where(isNull(featureFlags.archivedAt))
      .orderBy(asc(featureFlags.key)),
    ctx.db.select().from(flagSegments).orderBy(asc(flagSegments.key)),
  ]);
  const doc: FlagsConfigDocument = {
    environment: env,
    revision,
    generatedAt: new Date().toISOString(),
    flags: Object.fromEntries(list.map(({ flag, cfg }) => [flag.key, definitionOf(flag, cfg)])),
    segments: Object.fromEntries(segs.map((s) => [s.key, segmentDefinition(s)])),
  };
  const body = JSON.stringify(doc);
  const digest = crypto.createHash('sha256').update(JSON.stringify({ f: doc.flags, s: doc.segments })).digest('base64url').slice(0, 22);
  return { env, revision, doc, body, etag: `"${env}-${revision}-${digest}"`, checkedAt: Date.now() };
}

/** The current snapshot of an environment, or null when it does not exist. */
export async function envSnapshot(ctx: Ctx, env: string): Promise<EnvSnapshot | null> {
  const cache = cacheOf(ctx);
  const hit = cache.get(env);
  const now = Date.now();
  if (hit && now - hit.checkedAt < RECHECK_MS) return hit;
  const [row] = await ctx.db.select({ revision: flagEnvironments.revision }).from(flagEnvironments).where(eq(flagEnvironments.key, env));
  if (!row) {
    cache.delete(env);
    return null;
  }
  const revision = Number(row.revision);
  if (hit && hit.revision === revision) {
    hit.checkedAt = now;
    return hit;
  }
  let inflight = building.get(ctx);
  if (!inflight) building.set(ctx, (inflight = new Map()));
  const pending = inflight.get(env);
  if (pending) return pending;
  const p = buildSnapshot(ctx, env, revision).finally(() => inflight.delete(env));
  inflight.set(env, p);
  const snap = await p;
  const current = cache.get(env);
  if (!current || current.revision <= snap.revision) cache.set(env, snap);
  return snap;
}

/** Forgets cached revisions after a local write and tells stream listeners right away. */
export function snapshotsChanged(ctx: Ctx, envKeys: string[] | null): void {
  const cache = cacheOf(ctx);
  for (const [k, s] of cache) if (!envKeys || envKeys.includes(k)) s.checkedAt = 0;
  for (const fn of listeners.get(ctx) ?? []) {
    try {
      fn(envKeys);
    } catch (err) {
      ctx.log.warn(`flag change listener failed: ${(err as Error).message}`);
    }
  }
}

export function onSnapshotsChanged(ctx: Ctx, fn: (envKeys: string[] | null) => void): () => void {
  let set = listeners.get(ctx);
  if (!set) listeners.set(ctx, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}

export function randomSalt(): string {
  return crypto.randomBytes(8).toString('hex');
}

export function shortId(): string {
  return crypto.randomBytes(6).toString('base64url');
}
