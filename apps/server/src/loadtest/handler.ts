import type { TaskHandler } from '../runner/tasks';
import type { LoadTestConfig } from '../shared/loadtest';
import { runEngine, type EngineAbort } from './engine';
import type { SnapshotJson, TickPoint } from './stats';

/** What the server enqueues for each location of a run (runs.ts builds it). */
export interface LoadTaskPayload {
  runId: string;
  testId: string;
  testName: string;
  location: string;
  locationIndex: number;
  locationCount: number;
  /** The test's config with every scenario already split for this location. */
  config: LoadTestConfig;
  /** Opened secrets; the payload never leaves the leader except to the location's own runner. */
  secrets: Record<string, string>;
  allow: string[];
  limits: { maxVus: number; maxRps: number };
  maxErrorRate: number | null;
  localAbort: boolean;
  traceIdPrefix: string;
  tickHistograms: boolean;
}

export type LoadProgress =
  | { type: 'tick'; p: TickPoint; stage: string | null }
  | { type: 'snapshot'; s: SnapshotJson; elapsed: number; stage: string | null };

export interface LoadTaskResult {
  snapshot: SnapshotJson;
  abort?: EngineAbort;
  elapsed: number;
}

/** Runs one location's share of a load test run, on the server or a private location's runner. */
export const handleTask: TaskHandler = async (task, io) => {
  const p = task.payload as unknown as LoadTaskPayload;
  if (!p?.config || !Array.isArray(p.config.scenarios)) throw new Error('Invalid load test payload');
  const result = await runEngine(
    {
      runId: p.runId,
      testName: p.testName,
      location: p.location,
      segment: { index: p.locationIndex ?? 0, count: p.locationCount ?? 1 },
      config: p.config,
      secrets: p.secrets ?? {},
      allow: p.allow ?? [],
      limits: p.limits ?? { maxVus: 500, maxRps: 0 },
      maxErrorRate: p.maxErrorRate ?? null,
      localAbort: p.localAbort ?? true,
      traceIdPrefix: p.traceIdPrefix,
      tickHistograms: Boolean(p.tickHistograms),
      browserPath: io.browserPath,
    },
    {
      signal: io.signal,
      tick: (point, info) => io.progress({ type: 'tick', p: point, stage: info.stage } satisfies LoadProgress),
      snapshot: (s, info) => io.progress({ type: 'snapshot', s, elapsed: info.elapsed, stage: info.stage } satisfies LoadProgress),
      log: (message, level) => io.log(message, level),
    },
  );
  return { snapshot: result.snapshot, abort: result.abort, elapsed: result.snapshot.elapsed } satisfies LoadTaskResult;
};
