// Background loops of the RPA engine (leader only: tasks live in the leader's memory) and the regex
// sandbox worker shared by bot runs on this instance.
import type { TelemetryRuntime } from '../telemetry/runtime';
import { checkDeadlines, dispatchRuns, expireApprovals, pruneRuns } from './engine';
import { stopRegexSandbox } from './regex-sandbox';
import { fireSchedules, pollAlerts, pumpQueues, repairQueueItems } from './triggers';

export const rpaRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    // Starts queued runs (and retries whose backoff ended); new runs also dispatch at once.
    { name: 'rpa-dispatch', intervalMs: 2_000, leaderOnly: true, fn: () => dispatchRuns(ctx), firstDelayMs: 1_000 },
    { name: 'rpa-schedules', intervalMs: 5_000, leaderOnly: true, fn: () => fireSchedules(ctx), firstDelayMs: 2_000 },
    { name: 'rpa-alert-triggers', intervalMs: 15_000, leaderOnly: true, fn: () => pollAlerts(ctx), firstDelayMs: 3_000 },
    {
      name: 'rpa-queues',
      intervalMs: 5_000,
      leaderOnly: true,
      fn: async () => {
        await repairQueueItems(ctx);
        await pumpQueues(ctx);
      },
      firstDelayMs: 4_000,
    },
    { name: 'rpa-approvals', intervalMs: 30_000, leaderOnly: true, fn: () => expireApprovals(ctx), firstDelayMs: 5_000 },
    { name: 'rpa-sla', intervalMs: 60_000, leaderOnly: true, fn: () => checkDeadlines(ctx), firstDelayMs: 10_000 },
    { name: 'rpa-retention', intervalMs: 3_600_000, leaderOnly: true, fn: () => pruneRuns(ctx), firstDelayMs: 60_000 },
  ],
  services: () => [{ name: 'rpa-regex-sandbox', start: async () => undefined, stop: () => stopRegexSandbox() }],
};
