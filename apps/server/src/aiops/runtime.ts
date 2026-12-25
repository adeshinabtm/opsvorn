import { and, lt, notExists, sql } from 'drizzle-orm';
import { correlationGroups, correlationMembers } from '../db/schema';
import type { Ctx } from '../engine/context';
import { releaseUnanswered } from '../paging/cascade';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { closeGroups } from './correlate';
import { learnTick } from './learn';
import { enabledRules } from './rules';
import { loadTopology } from './subjects';

/** Groups whose alerts were deleted (retention, removed services). */
export async function dropEmptyGroups(ctx: Ctx, now = Date.now()): Promise<number> {
  const gone = await ctx.db
    .delete(correlationGroups)
    .where(
      and(
        lt(correlationGroups.createdAt, new Date(now - 3_600_000)),
        notExists(ctx.db.select({ one: sql`1` }).from(correlationMembers).where(sql`${correlationMembers.groupId} = ${correlationGroups.id}`)),
      ),
    )
    .returning({ id: correlationGroups.id });
  return gone.length;
}

export const aiopsRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'correlation-groups',
      intervalMs: 60_000,
      leaderOnly: true,
      fn: async () => {
        await releaseUnanswered(ctx);
        await closeGroups(ctx);
      },
      firstDelayMs: 25_000,
    },
    // Every instance pages, so every instance keeps the dependency graph ready.
    {
      name: 'correlation-topology',
      intervalMs: 240_000,
      leaderOnly: false,
      fn: async () => {
        if ((await enabledRules(ctx)).some((r) => r.link === 'dependencies')) await loadTopology(ctx);
      },
      firstDelayMs: 15_000,
    },
    {
      name: 'correlation-learning',
      intervalMs: 3_600_000,
      leaderOnly: true,
      fn: async () => {
        await dropEmptyGroups(ctx);
        await learnTick(ctx);
      },
      firstDelayMs: 300_000,
    },
  ],
  services: () => [],
};
