// Per-application replay settings: recording on/off, a server-side cap on the share of sessions
// recorded, and the minimum privacy level the intake enforces. Read on every intake request through
// a short cache.
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { replaySettings, rumApps } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { REPLAY_PRIVACY_LEVELS, type ReplayPrivacy, type ReplaySettings } from '../../shared/replay';
import { num, rows } from '../rum/sqlutil';

export interface ReplayAppSettings {
  enabled: boolean;
  sampleRate: number;
  minPrivacy: ReplayPrivacy;
}

export const DEFAULT_REPLAY_SETTINGS: ReplayAppSettings = { enabled: true, sampleRate: 100, minPrivacy: 'mask-user-input' };

export const zReplaySettingsInput = z
  .object({
    enabled: z.boolean().optional(),
    sampleRate: z.number().finite().min(0).max(100).optional(),
    minPrivacy: z.enum(REPLAY_PRIVACY_LEVELS).optional(),
  })
  .strict();

const TTL_MS = 10_000;
const CACHE = new WeakMap<object, Map<string, { at: number; value: ReplayAppSettings }>>();

function cacheFor(ctx: Pick<Ctx, 'db'>) {
  let c = CACHE.get(ctx.db);
  if (!c) CACHE.set(ctx.db, (c = new Map()));
  return c;
}

const privacyOf = (v: unknown): ReplayPrivacy => ((REPLAY_PRIVACY_LEVELS as readonly unknown[]).includes(v) ? (v as ReplayPrivacy) : DEFAULT_REPLAY_SETTINGS.minPrivacy);

async function loadSettings(ctx: Pick<Ctx, 'db'>, appId: string): Promise<ReplayAppSettings> {
  const [row] = await ctx.db.select().from(replaySettings).where(eq(replaySettings.appId, appId)).limit(1);
  return row ? { enabled: row.enabled, sampleRate: row.sampleRate, minPrivacy: privacyOf(row.minPrivacy) } : DEFAULT_REPLAY_SETTINGS;
}

/** Settings of one application (cached for a few seconds). */
export async function replaySettingsFor(ctx: Pick<Ctx, 'db'>, appId: string, now = Date.now()): Promise<ReplayAppSettings> {
  const cache = cacheFor(ctx);
  const hit = cache.get(appId);
  if (hit && now - hit.at < TTL_MS && now >= hit.at) return hit.value;
  const value = await loadSettings(ctx, appId);
  if (cache.size > 5000) cache.clear();
  cache.set(appId, { at: now, value });
  return value;
}

/** Settings and 30-day usage of every RUM application. */
export async function listReplaySettings(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<ReplaySettings[]> {
  const since = new Date(now - 30 * 86_400_000).toISOString();
  const res = await ctx.db.execute(sql`
    select a.id, a.name, s.enabled, s.sample_rate, s.min_privacy, (extract(epoch from s.updated_at) * 1000)::float8 as updated_ms,
      coalesce(u.sessions, 0) as sessions, coalesce(u.segments, 0) as segments, coalesce(u.bytes, 0) as bytes
    from rum_apps a
    left join replay_settings s on s.app_id = a.id
    left join (
      select app_id, count(*)::int as sessions, sum(segment_count)::int as segments, sum(bytes)::float8 as bytes
      from replay_sessions where ended_at >= ${since}::timestamptz group by app_id
    ) u on u.app_id = a.id
    order by a.name`);
  return rows<Record<string, unknown>>(res).map((r) => ({
    appId: String(r.id),
    appName: String(r.name),
    enabled: r.enabled === null || r.enabled === undefined ? DEFAULT_REPLAY_SETTINGS.enabled : Boolean(r.enabled),
    sampleRate: r.sample_rate === null || r.sample_rate === undefined ? DEFAULT_REPLAY_SETTINGS.sampleRate : num(r.sample_rate),
    minPrivacy: privacyOf(r.min_privacy),
    updatedAt: r.updated_ms === null || r.updated_ms === undefined ? null : new Date(num(r.updated_ms)).toISOString(),
    usage: { sessions: num(r.sessions), segments: num(r.segments), bytes: num(r.bytes) },
  }));
}

export async function updateReplaySettings(
  ctx: Pick<Ctx, 'db'>,
  appId: string,
  input: z.infer<typeof zReplaySettingsInput>,
  userId: string | null,
): Promise<boolean> {
  const [app] = await ctx.db.select({ id: rumApps.id }).from(rumApps).where(eq(rumApps.id, appId)).limit(1);
  if (!app) return false;
  const current = await loadSettings(ctx, appId);
  const next = { ...current, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as ReplayAppSettings;
  await ctx.db
    .insert(replaySettings)
    .values({ appId, enabled: next.enabled, sampleRate: next.sampleRate, minPrivacy: next.minPrivacy, updatedBy: userId, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: replaySettings.appId,
      set: { enabled: next.enabled, sampleRate: next.sampleRate, minPrivacy: next.minPrivacy, updatedBy: userId, updatedAt: new Date() },
    });
  cacheFor(ctx).delete(appId);
  return true;
}
