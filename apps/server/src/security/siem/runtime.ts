// Background loops of the Cloud SIEM (leader only): rule evaluation, the audit log forwarder and
// signal retention.
import { errorMessage } from '../../lib/util';
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { runSiemOnce } from './engine';
import { forwardAuditLog } from './forwarder';
import { getSiemSettings } from './settings';
import { pruneSignals } from './signals';

export const siemRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'siem-audit-forwarder',
      intervalMs: 15_000,
      leaderOnly: true,
      firstDelayMs: 2_000,
      fn: () => forwardAuditLog(ctx),
    },
    {
      name: 'siem-rules',
      intervalMs: 30_000,
      leaderOnly: true,
      firstDelayMs: 5_000,
      fn: async () => {
        const stats = await runSiemOnce(ctx);
        if (stats.errors.length) ctx.log.warn(`siem: ${stats.errors.length} rule(s) failed: ${stats.errors.slice(0, 3).join('; ')}`);
        return stats;
      },
    },
    {
      name: 'siem-retention',
      intervalMs: 3_600_000,
      leaderOnly: true,
      firstDelayMs: 300_000,
      fn: async () => {
        const settings = await getSiemSettings(ctx);
        return pruneSignals(ctx, settings.signalRetentionDays).catch((err: unknown) => {
          ctx.log.warn(`siem: signal retention failed: ${errorMessage(err)}`);
          return 0;
        });
      },
    },
  ],
  services: () => [],
};
