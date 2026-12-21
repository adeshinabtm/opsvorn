// Background work of the cloud map, leader only: the resource collection (every source, then the
// snapshot diff into change events and the history pruning) and the cloud map rules.
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { collectResources } from './collect';
import { runRules } from './rules';
import { registerBuiltinSources } from './sources';

const MINUTE = 60_000;
/** How often the catalog is rebuilt from the sources. */
export const COLLECT_INTERVAL_MS = 5 * MINUTE;
export const RULES_INTERVAL_MS = MINUTE;

export const cloudMapRuntime: TelemetryRuntime = {
  loops: (ctx) => {
    registerBuiltinSources();
    return [
      { name: 'cloudmap.collect', intervalMs: COLLECT_INTERVAL_MS, leaderOnly: true, firstDelayMs: 20_000, fn: () => collectResources(ctx) },
      { name: 'cloudmap.rules', intervalMs: RULES_INTERVAL_MS, leaderOnly: true, firstDelayMs: 45_000, fn: () => runRules(ctx) },
    ];
  },
  services: () => [],
};
