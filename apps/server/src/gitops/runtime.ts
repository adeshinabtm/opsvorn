import type { Ctx } from '../engine/context';
import { errorMessage } from '../lib/util';
import type { TelemetryLoop, TelemetryRuntime } from '../telemetry/runtime';
import { checkDrift } from './drift';
import { sweepEphemeralKeys } from './io';
import { failStaleApplying, prunePlans } from './plans';
import { dueSources, syncSource } from './sources';

/** Polls every enabled source whose interval has elapsed (webhooks make most syncs immediate). */
export async function pollSources(ctx: Ctx): Promise<number> {
  let synced = 0;
  for (const src of await dueSources(ctx)) {
    try {
      await syncSource(ctx, src.id, { trigger: 'poll' });
      synced++;
    } catch (err) {
      ctx.log.warn(`gitops: polling source "${src.name}" failed: ${errorMessage(err)}`);
    }
  }
  return synced;
}

/** Bounded history, no leftover sync credentials, no plan stuck in `applying` after a crash. */
export async function gitopsHousekeeping(ctx: Ctx): Promise<void> {
  await prunePlans(ctx);
  await sweepEphemeralKeys(ctx);
  const stale = await failStaleApplying(ctx);
  if (stale) ctx.log.warn(`gitops: marked ${stale} interrupted apply${stale === 1 ? '' : 's'} as failed`);
}

export const gitopsRuntime: TelemetryRuntime = {
  loops: (ctx): TelemetryLoop[] => [
    { name: 'gitops-sync', intervalMs: 60_000, leaderOnly: true, firstDelayMs: 20_000, fn: () => pollSources(ctx) },
    { name: 'gitops-drift', intervalMs: 600_000, leaderOnly: true, firstDelayMs: 120_000, fn: () => checkDrift(ctx, { react: true }) },
    { name: 'gitops-housekeeping', intervalMs: 3_600_000, leaderOnly: true, firstDelayMs: 300_000, fn: () => gitopsHousekeeping(ctx) },
  ],
  services: () => [],
};
