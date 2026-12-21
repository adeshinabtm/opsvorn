import { errorMessage } from '../../lib/util';
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { queueCveNotices } from './cve-notices';
import { pruneDenylist } from './denylist';
import { digestDue, getDigestState, sendDigest } from './digest';
import { expireRiskAcceptance } from './findings';
import { pruneEndpoints } from './inventory';
import { pruneSbomHistory, syncAll } from './sca';
import { pruneScannerState, runAppsecScan } from './scanner';
import { appsecSettings } from './settings';
import { autoResolveSignals, pruneAttackEvents } from './signals';

// Background work of the Application Security area (leader only): the telemetry scanner, OSV
// refresh, housekeeping and the weekly digest.
export const appsecRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'appsec-scan',
      intervalMs: 30_000,
      leaderOnly: true,
      firstDelayMs: 15_000,
      fn: () => runAppsecScan(ctx),
    },
    {
      name: 'appsec-housekeeping',
      intervalMs: 60_000,
      leaderOnly: true,
      firstDelayMs: 30_000,
      fn: async () => {
        const settings = await appsecSettings(ctx);
        const now = new Date();
        const reopened = await expireRiskAcceptance(ctx, now);
        const resolved = await autoResolveSignals(ctx, settings.detection.autoResolveHours, now);
        const unblocked = await pruneDenylist(ctx, now);
        pruneScannerState(ctx, now.getTime());
        return { reopened, resolved, unblocked };
      },
    },
    {
      name: 'appsec-retention',
      intervalMs: 3_600_000,
      leaderOnly: true,
      firstDelayMs: 300_000,
      fn: async () => {
        await pruneAttackEvents(ctx);
        await pruneEndpoints(ctx);
        await pruneSbomHistory(ctx);
      },
    },
    {
      // Refreshes OSV data for every inventoried package (new advisories open findings without a new upload).
      name: 'appsec-osv',
      intervalMs: 6 * 3_600_000,
      leaderOnly: true,
      firstDelayMs: 120_000,
      fn: async () => {
        const res = await syncAll(ctx);
        if (res.error) ctx.log.warn(`appsec: OSV refresh incomplete: ${res.error}`);
        return res;
      },
    },
    {
      name: 'appsec-cve-notices',
      intervalMs: 15 * 60_000,
      leaderOnly: true,
      firstDelayMs: 30_000,
      fn: () => queueCveNotices(ctx),
    },
    {
      name: 'appsec-digest',
      intervalMs: 15 * 60_000,
      leaderOnly: true,
      firstDelayMs: 60_000,
      fn: async () => {
        const settings = await appsecSettings(ctx);
        if (!digestDue(settings, await getDigestState(ctx))) return null;
        try {
          const { results } = await sendDigest(ctx, settings);
          const failed = results.filter((r) => !r.ok && !r.skipped);
          if (failed.length) ctx.log.warn(`appsec: weekly digest failed for ${failed.map((r) => r.name || r.channelId).join(', ')}`);
          return results;
        } catch (err) {
          ctx.log.warn(`appsec: weekly digest not sent: ${errorMessage(err)}`);
          return null;
        }
      },
    },
  ],
  services: () => [],
};
