// Mobile crash reporting feeds unified error tracking: crashes, ANRs and app hangs become error events
// (symbolicated, source "mobile"), and mobile sessions count toward each release's crash-free rates.
// RUM leaves these crashes out of the inbox (see rum/ingest.ts), so each one is counted once.
import { eq } from 'drizzle-orm';
import { rumApps } from '../../db/schema';
import type { MobileCrashEvent } from '../../shared/mobile';
import { registerCrashFreeProvider, type CrashFreeCounts } from '../errors/releases';
import { registerErrorSource } from '../errors/sources';
import type { ErrorEventInput } from '../errors/types';
import { listMobileCrashEvents } from './export';
import { crashFreeStats } from './queries';

export function mobileErrorEvent(c: MobileCrashEvent): ErrorEventInput {
  return {
    eventId: `mobile-${c.crashId}`,
    ts: c.ts,
    source: 'mobile',
    service: c.service,
    env: c.env,
    release: c.version,
    platform: c.platform,
    level: c.fatal ? 'fatal' : 'error',
    errorType: c.errorType,
    message: c.message,
    frames: c.frames,
    handled: false,
    user: c.userId ? { id: c.userId } : null,
    sessionId: c.sessionId,
    sourceRef: c.issueId || null,
    tags: { 'mobile.kind': c.kind, 'mobile.app': c.app.name, fatal: c.fatal },
    context: { mobile: { appId: c.app.id, crashId: c.crashId, issueId: c.issueId || null, url: c.url } },
  };
}

/** Crash-free sessions and users of one release across the mobile apps of a service. */
async function mobileCrashFreeCounts(
  ctx: Parameters<typeof crashFreeStats>[0],
  q: { service: string; release: string; env?: string | null; from: number; to: number },
): Promise<CrashFreeCounts | null> {
  const apps = await ctx.db.select({ id: rumApps.id, env: rumApps.env }).from(rumApps).where(eq(rumApps.service, q.service));
  const wanted = apps.filter((a) => !q.env || !a.env || a.env === q.env);
  if (!wanted.length) return null;
  const total: CrashFreeCounts = { sessions: 0, crashedSessions: 0, users: 0, crashedUsers: 0 };
  for (const app of wanted) {
    const s = await crashFreeStats(ctx, app.id, { from: q.from, to: q.to, version: q.release });
    total.sessions += s.sessions;
    total.crashedSessions += s.crashedSessions;
    total.users! += s.users;
    total.crashedUsers! += s.crashedUsers;
  }
  return total.sessions ? total : null;
}

registerErrorSource({
  kind: 'mobile',
  name: 'mobile',
  description: 'Mobile crashes, ANRs and app hangs (symbolicated)',
  // Oldest first: when a page is full, the poller resumes from the newest event it was given.
  list: async (ctx, q) => (await listMobileCrashEvents(ctx, { from: q.from, to: q.to, limit: q.limit, order: 'oldest' })).map(mobileErrorEvent),
});

registerCrashFreeProvider('mobile', mobileCrashFreeCounts);
