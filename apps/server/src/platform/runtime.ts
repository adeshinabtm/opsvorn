import { lt, or, sql } from 'drizzle-orm';
import { sessions } from '../db/schema';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { deliverAuditStreams, pruneAudit } from './audit';
import { loadSecurityPolicy } from './settings';

// Platform background work: audit streaming, audit retention and expired-session cleanup.
export const platformRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'audit-streams', intervalMs: 5_000, leaderOnly: true, firstDelayMs: 3_000, fn: () => deliverAuditStreams(ctx) },
    { name: 'audit-retention', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 60_000, fn: () => pruneAudit(ctx) },
    {
      name: 'session-cleanup',
      intervalMs: 600_000,
      leaderOnly: true,
      firstDelayMs: 30_000,
      fn: async () => {
        const { sessionIdleMinutes } = await loadSecurityPolicy(ctx.db, true);
        const now = Date.now();
        await ctx.db
          .delete(sessions)
          .where(
            sessionIdleMinutes > 0
              ? or(lt(sessions.expiresAt, new Date(now)), lt(sessions.lastSeenAt, new Date(now - sessionIdleMinutes * 60_000)))
              : lt(sessions.expiresAt, sql`now()`),
          );
      },
    },
  ],
  services: () => [],
};
