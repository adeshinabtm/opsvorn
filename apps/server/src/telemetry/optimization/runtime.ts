// Background work of rightsizing, leader only: the scheduled recommendation run (daily by
// default, see settings.recomputeHours) and post-apply verification of watched changes.
import type { TelemetryRuntime } from '../../telemetry/runtime';
import { runIfDue } from './engine';
import { verifyChanges } from './verify';

const MINUTE = 60_000;

export const optimizationRuntime: TelemetryRuntime = {
  loops: (ctx) => [
    { name: 'rightsizing.recommend', intervalMs: 15 * MINUTE, leaderOnly: true, firstDelayMs: 75_000, fn: () => runIfDue(ctx) },
    { name: 'rightsizing.verify', intervalMs: 5 * MINUTE, leaderOnly: true, firstDelayMs: 105_000, fn: () => verifyChanges(ctx) },
  ],
  services: () => [],
};
