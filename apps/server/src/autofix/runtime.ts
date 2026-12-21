// The autofix watcher (leader only): fails steps a restart interrupted and follows open and merged
// pull requests (CI on the head commit, merge, close and revert).

import { errorMessage } from '../lib/util';
import type { TelemetryRuntime } from '../telemetry/runtime';
import { watchSessions } from './sessions';

export const autofixRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    {
      name: 'autofix-watch',
      intervalMs: 15_000,
      leaderOnly: true,
      firstDelayMs: 5_000,
      fn: () =>
        watchSessions(ctx).catch((err: unknown) => {
          ctx.log.warn(`autofix: autofix-watch failed: ${errorMessage(err)}`);
          return null;
        }),
    },
  ],
  services: () => [],
};
