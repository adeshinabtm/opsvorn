// Platform drain rows: URL tokens (only the SHA-256 is stored), sealed secrets, a short-lived
// token lookup cache, and delivery stats that are kept in memory and written at most every 30 s.
import { eq } from 'drizzle-orm';
import { platformDrains } from '../../../db/schema';
import type { Ctx } from '../../../engine/context';
import { randomToken, sha256 } from '../../../lib/crypto';
import { errorMessage } from '../../../lib/util';
import {
  DEFAULT_DRAIN_CONFIG,
  DRAIN_TOKEN_PREFIX,
  type Drain,
  type DrainChange,
  type DrainConfig,
  type DrainEvent,
  type DrainPlatform,
  type DrainStats,
  type DrainStatus,
  drainPath,
  EMPTY_DRAIN_STATS,
} from '../../../shared/drains';
import { openValue, sealValue } from '../../intake/secrets';

export type DrainRow = typeof platformDrains.$inferSelect;

export interface ResolvedDrain {
  id: string;
  platform: DrainPlatform;
  name: string;
  enabled: boolean;
  config: DrainConfig;
  secrets: Record<string, string>;
  /** Set when the stored secrets cannot be decrypted (deliveries are then refused). */
  secretError: string | null;
  /** Row state at lookup time; seeds the in-memory stats. */
  stats: DrainStats;
  status: DrainStatus;
  lastReceivedAt: number | null;
}

const LOOKUP_TTL_MS = 30_000;
const FLUSH_INTERVAL_MS = 30_000;
const RECENT_MAX = 20;
const RECENT_CHANGES_MAX = 10;
const TOKEN_RE = /^vgd_[A-Za-z0-9_-]{16,64}$/;
const SECRETS_UNREADABLE = 'The stored drain secrets could not be decrypted (OPSVORN_SECRET changed?); enter them again';

export function generateDrainToken(): { token: string; prefix: string; hash: string } {
  const token = `${DRAIN_TOKEN_PREFIX}${randomToken(24)}`;
  return { token, prefix: token.slice(0, 10), hash: sha256(token) };
}

export function sealDrainSecrets(ctx: Ctx, secrets: Record<string, string>): string | null {
  return Object.keys(secrets).length ? sealValue(ctx.secret, JSON.stringify(secrets)) : null;
}

export function openDrainSecrets(ctx: Ctx, stored: string | null): Record<string, string> {
  if (!stored) return {};
  const value = JSON.parse(openValue(ctx.secret, stored)) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) if (typeof v === 'string' && v) out[k] = v;
  return out;
}

export function normalizeDrainConfig(raw: unknown): DrainConfig {
  const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Partial<DrainConfig>) : {};
  const tags: Record<string, string> = {};
  if (c.tags && typeof c.tags === 'object') for (const [k, v] of Object.entries(c.tags)) if (k && typeof v === 'string') tags[k] = v;
  return {
    service: typeof c.service === 'string' && c.service.trim() ? c.service.trim() : DEFAULT_DRAIN_CONFIG.service,
    env: typeof c.env === 'string' && c.env.trim() ? c.env.trim() : DEFAULT_DRAIN_CONFIG.env,
    derivedMetrics: typeof c.derivedMetrics === 'boolean' ? c.derivedMetrics : DEFAULT_DRAIN_CONFIG.derivedMetrics,
    tags,
  };
}

export function normalizeStats(raw: unknown): DrainStats {
  const s = raw && typeof raw === 'object' ? (raw as Partial<DrainStats>) : {};
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    deliveries: n(s.deliveries),
    logs: n(s.logs),
    metrics: n(s.metrics),
    changes: n(s.changes),
    rejected: n(s.rejected),
    bytes: n(s.bytes),
    failures: n(s.failures),
    recent: Array.isArray(s.recent) ? s.recent.slice(0, RECENT_MAX) : [],
    recentChanges: Array.isArray(s.recentChanges) ? s.recentChanges.slice(0, RECENT_CHANGES_MAX) : [],
  };
}

interface Activity {
  stats: DrainStats;
  status: DrainStatus;
  lastError: string | null;
  lastReceivedAt: number | null;
  lastFlush: number;
  dirty: boolean;
  flushing: Promise<void> | null;
}

interface DrainState {
  lookups: Map<string, { drain: ResolvedDrain | null; expires: number }>;
  inflight: Map<string, Promise<ResolvedDrain | null>>;
  generation: number;
  activity: Map<string, Activity>;
}

const states = new WeakMap<Ctx, DrainState>();

function stateFor(ctx: Ctx): DrainState {
  let s = states.get(ctx);
  if (!s) {
    s = { lookups: new Map(), inflight: new Map(), generation: 0, activity: new Map() };
    states.set(ctx, s);
  }
  return s;
}

/** Drops cached token lookups (after a drain is created, changed, rotated or deleted). */
export function invalidateDrains(ctx: Ctx, deletedId?: string): void {
  const s = stateFor(ctx);
  s.generation++;
  s.lookups.clear();
  if (deletedId) s.activity.delete(deletedId);
}

function resolve(ctx: Ctx, row: DrainRow): ResolvedDrain {
  let secrets: Record<string, string> = {};
  let secretError: string | null = null;
  try {
    secrets = openDrainSecrets(ctx, row.secrets);
  } catch {
    secretError = SECRETS_UNREADABLE;
  }
  return {
    id: row.id,
    platform: row.platform as DrainPlatform,
    name: row.name,
    enabled: row.enabled,
    config: normalizeDrainConfig(row.config),
    secrets,
    secretError,
    stats: normalizeStats(row.stats),
    status: (row.status as DrainStatus) ?? 'pending',
    lastReceivedAt: row.lastReceivedAt ? row.lastReceivedAt.getTime() : null,
  };
}

/** The drain a URL token belongs to (null when unknown, malformed or for another platform). */
export async function resolveDrain(ctx: Ctx, platform: DrainPlatform, token: string): Promise<ResolvedDrain | null> {
  if (!TOKEN_RE.test(token)) return null;
  const s = stateFor(ctx);
  const hash = sha256(token);
  const now = Date.now();
  const cached = s.lookups.get(hash);
  let drain: ResolvedDrain | null;
  if (cached && cached.expires > now) drain = cached.drain;
  else {
    let pending = s.inflight.get(hash);
    if (!pending) {
      const generation = s.generation;
      pending = ctx.db
        .select()
        .from(platformDrains)
        .where(eq(platformDrains.tokenHash, hash))
        .then(([row]) => {
          const found = row ? resolve(ctx, row) : null;
          if (generation === s.generation) {
            if (s.lookups.size > 10_000) s.lookups.clear();
            s.lookups.set(hash, { drain: found, expires: Date.now() + LOOKUP_TTL_MS });
          }
          return found;
        })
        .finally(() => s.inflight.delete(hash));
      s.inflight.set(hash, pending);
    }
    drain = await pending;
  }
  return drain && drain.platform === platform ? drain : null;
}

export interface DeliveryOutcome {
  kind: string;
  /** HTTP status returned to the platform. */
  status: number;
  logs: number;
  metrics: number;
  changes: number;
  rejected: number;
  bytes: number;
  error?: string | null;
  /** Change events the delivery produced. */
  recentChanges?: DrainChange[];
}

/** Records a delivery; writes stats/status to the row when they changed state or every 30 s. */
export function recordDrainActivity(ctx: Ctx, drain: ResolvedDrain, outcome: DeliveryOutcome, now = Date.now()): void {
  const s = stateFor(ctx);
  let a = s.activity.get(drain.id);
  if (!a) {
    a = {
      stats: normalizeStats(drain.stats),
      status: drain.status,
      lastError: null,
      lastReceivedAt: drain.lastReceivedAt,
      lastFlush: 0,
      dirty: false,
      flushing: null,
    };
    s.activity.set(drain.id, a);
  }
  const ok = outcome.status < 400;
  const st = a.stats;
  st.deliveries++;
  st.logs += outcome.logs;
  st.metrics += outcome.metrics;
  st.changes += outcome.changes;
  st.rejected += outcome.rejected;
  st.bytes += outcome.bytes;
  if (!ok) st.failures++;
  const event: DrainEvent = {
    at: new Date(now).toISOString(),
    kind: outcome.kind,
    status: outcome.status,
    logs: outcome.logs,
    metrics: outcome.metrics,
    changes: outcome.changes,
    rejected: outcome.rejected,
    bytes: outcome.bytes,
    ...(outcome.error ? { error: outcome.error.slice(0, 300) } : {}),
  };
  st.recent = [event, ...st.recent].slice(0, RECENT_MAX);
  let fresh: DrainChange[] = [];
  if (outcome.recentChanges?.length) {
    const known = new Set(st.recentChanges.map((c) => c.key).filter(Boolean));
    fresh = outcome.recentChanges.filter((c) => !c.key || !known.has(c.key));
    st.recentChanges = [...fresh, ...st.recentChanges].sort((x, y) => y.at.localeCompare(x.at)).slice(0, RECENT_CHANGES_MAX);
  }
  const status: DrainStatus = ok ? 'active' : 'error';
  const lastError = ok ? null : (outcome.error ?? `HTTP ${outcome.status}`).slice(0, 500);
  const changed = status !== a.status || lastError !== a.lastError || fresh.length > 0;
  a.status = status;
  a.lastError = lastError;
  a.lastReceivedAt = now;
  a.dirty = true;
  if (changed || now - a.lastFlush >= FLUSH_INTERVAL_MS) void flushActivity(ctx, drain.id, a, now);
}

function flushActivity(ctx: Ctx, id: string, a: Activity, now = Date.now()): Promise<void> {
  if (a.flushing) return a.flushing;
  if (!a.dirty) return Promise.resolve();
  a.dirty = false;
  a.lastFlush = now;
  const values = {
    stats: { ...a.stats, recent: [...a.stats.recent], recentChanges: [...a.stats.recentChanges] },
    status: a.status,
    lastError: a.lastError,
    lastReceivedAt: a.lastReceivedAt ? new Date(a.lastReceivedAt) : null,
  };
  a.flushing = ctx.db
    .update(platformDrains)
    .set(values)
    .where(eq(platformDrains.id, id))
    .then(() => undefined)
    .catch((err: unknown) => {
      a.dirty = true;
      ctx.log.warn(`drains: saving delivery stats failed: ${errorMessage(err)}`);
    })
    .finally(() => {
      a.flushing = null;
    });
  return a.flushing;
}

/** Writes all pending stats (shutdown, tests). */
export async function flushDrainActivity(ctx: Ctx): Promise<void> {
  const s = states.get(ctx);
  if (!s) return;
  for (const [id, a] of s.activity) {
    if (a.flushing) await a.flushing;
    await flushActivity(ctx, id, a);
  }
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** API view of a row, including stats not yet written. Secret values are never included. */
export function toDrain(ctx: Ctx, row: DrainRow): Drain {
  let secretFields: string[] = [];
  let lastError = row.lastError;
  try {
    secretFields = Object.keys(openDrainSecrets(ctx, row.secrets)).sort();
  } catch {
    lastError = SECRETS_UNREADABLE;
  }
  const live = states.get(ctx)?.activity.get(row.id);
  const platform = row.platform as DrainPlatform;
  return {
    id: row.id,
    platform,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    urlHint: `${ctx.config.baseUrl.replace(/\/+$/, '')}${drainPath(platform, `${row.tokenPrefix}…`)}`,
    enabled: row.enabled,
    status: live?.status ?? ((row.status as DrainStatus) || 'pending'),
    lastError: live ? (live.lastError ?? (lastError === SECRETS_UNREADABLE ? lastError : null)) : lastError,
    lastReceivedAt: live?.lastReceivedAt ? new Date(live.lastReceivedAt).toISOString() : iso(row.lastReceivedAt),
    config: normalizeDrainConfig(row.config),
    secretFields,
    stats: live ? normalizeStats(live.stats) : normalizeStats(row.stats ?? EMPTY_DRAIN_STATS),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
