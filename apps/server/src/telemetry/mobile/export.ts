// Mobile crashes for other consumers (the unified error inbox): crash events and crash groups in a
// normalized, source-agnostic shape. Read-only; see docs/mobile.md#error-inbox.
import { and, asc, desc, eq, gte, inArray, lt, type SQL } from 'drizzle-orm';
import { mobileCrashes, mobileIssues, rumApps } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { CrashKind, CrashFreeStats, MobileCrashEvent, MobileIssue } from '../../shared/mobile';
import { toMobileIssue } from './issues';
import { crashFreeStats } from './queries';

type DbCtx = Pick<Ctx, 'db'>;

export interface MobileErrorQuery {
  /** Epoch ms or Date (inclusive). */
  from: number | Date;
  /** Epoch ms or Date (exclusive). */
  to: number | Date;
  limit?: number;
  appId?: string;
  /** Mobile app service names. */
  services?: string[];
  env?: string;
  /** Include non-fatal reports (handled exceptions reported as crashes, ANRs that recovered). Default true. */
  includeNonFatal?: boolean;
  /** Newest first (default), or oldest first for cursor-driven readers that page forward in time. */
  order?: 'newest' | 'oldest';
}

export interface MobileCrashGroup {
  source: 'mobile';
  issue: MobileIssue;
  service: string;
  app: { id: string; name: string };
  platform: string;
  /** Crashes in the queried range. */
  rangeCount: number;
  url: string;
}

const MAX_LIMIT = 5000;
const MAX_FRAMES = 50;
const dateOf = (v: number | Date) => (v instanceof Date ? v : new Date(v));

type Frame = MobileCrashEvent['frames'][number];

function normalizeFrames(frames: unknown): Frame[] {
  if (!Array.isArray(frames)) return [];
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
  const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return frames.slice(0, MAX_FRAMES).map((raw) => {
    const f = (raw ?? {}) as Record<string, unknown>;
    return { function: str(f.function), file: str(f.file), line: int(f.line), column: int(f.column), module: str(f.module), inApp: f.inApp === true };
  });
}

/**
 * Crash, ANR and app hang events in a time range, newest first, in the shape the unified error
 * inbox consumes. The binding for an `ErrorEventSource`-style interface:
 * `{ name: 'mobile', list: (ctx, q) => listMobileCrashEvents(ctx, q) }`.
 */
export async function listMobileCrashEvents(ctx: DbCtx, q: MobileErrorQuery): Promise<MobileCrashEvent[]> {
  const limit = Math.max(1, Math.min(MAX_LIMIT, q.limit ?? 500));
  const where: Array<SQL | undefined> = [gte(mobileCrashes.ts, dateOf(q.from)), lt(mobileCrashes.ts, dateOf(q.to))];
  if (q.appId) where.push(eq(mobileCrashes.appId, q.appId));
  if (q.services?.length) where.push(inArray(rumApps.service, q.services));
  if (q.env) where.push(eq(mobileCrashes.env, q.env));
  if (q.includeNonFatal === false) where.push(eq(mobileCrashes.fatal, true));
  const list = await ctx.db
    .select({ crash: mobileCrashes, appName: rumApps.name, appService: rumApps.service, appEnv: rumApps.env })
    .from(mobileCrashes)
    .innerJoin(rumApps, eq(rumApps.id, mobileCrashes.appId))
    .where(and(...where))
    .orderBy(q.order === 'oldest' ? asc(mobileCrashes.ts) : desc(mobileCrashes.ts))
    .limit(limit);
  return list.map(({ crash: c, appName, appService, appEnv }) => ({
    ts: c.ts.toISOString(),
    source: 'mobile' as const,
    service: c.service || appService,
    app: { id: c.appId, name: appName },
    env: c.env ?? appEnv ?? null,
    version: c.version,
    platform: c.platform,
    errorType: c.errorType,
    message: c.message,
    frames: normalizeFrames(c.frames),
    handled: false as const,
    fatal: c.fatal,
    kind: c.kind as CrashKind,
    userId: c.userId,
    sessionId: c.sessionId,
    issueId: c.issueId ?? '',
    fingerprint: c.fingerprint,
    crashId: String(c.id),
    url: c.issueId ? `/mobile/${c.appId}/crashes/${c.issueId}?crash=${c.id}` : `/mobile/${c.appId}/crashes`,
  }));
}

/** Crash groups (issues) seen in a time range, most recent first. */
export async function listMobileCrashGroups(ctx: DbCtx, q: MobileErrorQuery, now = Date.now()): Promise<MobileCrashGroup[]> {
  const limit = Math.max(1, Math.min(MAX_LIMIT, q.limit ?? 200));
  const where: Array<SQL | undefined> = [gte(mobileIssues.lastSeenAt, dateOf(q.from)), lt(mobileIssues.firstSeenAt, dateOf(q.to))];
  if (q.appId) where.push(eq(mobileIssues.appId, q.appId));
  if (q.services?.length) where.push(inArray(rumApps.service, q.services));
  const list = await ctx.db
    .select({ issue: mobileIssues, appName: rumApps.name, appService: rumApps.service })
    .from(mobileIssues)
    .innerJoin(rumApps, eq(rumApps.id, mobileIssues.appId))
    .where(and(...where))
    .orderBy(desc(mobileIssues.lastSeenAt))
    .limit(limit);
  if (!list.length) return [];
  const ids = list.map((r) => r.issue.id);
  const counts = new Map<string, { n: number; platform: string }>();
  const crashWhere: Array<SQL | undefined> = [inArray(mobileCrashes.issueId, ids), gte(mobileCrashes.ts, dateOf(q.from)), lt(mobileCrashes.ts, dateOf(q.to))];
  if (q.env) crashWhere.push(eq(mobileCrashes.env, q.env));
  const crashes = await ctx.db
    .select({ issueId: mobileCrashes.issueId, platform: mobileCrashes.platform })
    .from(mobileCrashes)
    .where(and(...crashWhere))
    .limit(50_000);
  for (const c of crashes) {
    if (!c.issueId) continue;
    const e = counts.get(c.issueId) ?? { n: 0, platform: c.platform };
    e.n++;
    counts.set(c.issueId, e);
  }
  return list
    .filter((r) => !q.env || counts.has(r.issue.id))
    .map(({ issue, appName, appService }) => ({
      source: 'mobile' as const,
      issue: toMobileIssue(issue, {}, now),
      service: appService,
      app: { id: issue.appId, name: appName },
      platform: counts.get(issue.id)?.platform ?? 'other',
      rangeCount: counts.get(issue.id)?.n ?? 0,
      url: `/mobile/${issue.appId}/crashes/${issue.id}`,
    }));
}

/** Crash-free sessions and users of an app over a range (for SLOs and scorecards). */
export async function mobileCrashFree(ctx: DbCtx, appId: string, from: number | Date, to: number | Date, version?: string): Promise<CrashFreeStats> {
  return crashFreeStats(ctx, appId, { from: dateOf(from).getTime(), to: dateOf(to).getTime(), version });
}
