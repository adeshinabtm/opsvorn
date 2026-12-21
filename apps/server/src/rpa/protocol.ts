// What the engine (rpa/engine.ts) and the task handler (rpa/handler.ts) exchange through the task
// seam (runner/tasks.ts): the payload of a run segment, its progress updates and its result.
// Everything here crosses the runner HTTP API for private locations, so it is plain JSON.
import type { RpaDatasetColumn, RpaDefinition, RpaPickedElement, RpaStepStatus } from '../shared/rpa';
import type { VaultEntryData } from './expr';

export interface RpaPayloadDataset {
  id: string;
  name: string;
  uniqueKey: string | null;
  columns: RpaDatasetColumn[];
  rows: Array<Record<string, unknown>>;
  /** More rows exist than a run may load. */
  truncated: boolean;
}

export interface RpaPayloadBot {
  id: string;
  name: string;
  slug: string;
  version: number | null;
  definition: RpaDefinition;
}

export interface RpaDecision {
  approved: boolean;
  comment: string | null;
  by: string | null;
  at: string;
}

/** How a run that paused for an approval continues. */
export interface RpaResumeState {
  /** The approval step; execution continues after it. */
  stepId: string;
  /** A step (e.g. the login group) re-run first, since the browser starts fresh. */
  resumeFrom: string | null;
  varName: string;
  decision: RpaDecision;
  vars: Record<string, unknown>;
  outputs: Record<string, unknown>;
}

export interface RpaTaskPayload {
  runId: string;
  number: number;
  attempt: number;
  trigger: string;
  segment: number;
  traceId: string;
  rootSpanId: string;
  bot: RpaPayloadBot;
  /** Sub-bots the definition may call (published versions), keyed by bot id. */
  subBots: Record<string, RpaPayloadBot>;
  inputs: Record<string, unknown>;
  /** RPA variables (non-secret settings shared by all bots, the `env` scope). */
  env: Record<string, string>;
  /** Decrypted vault entries the run may read, and which bot may read which. */
  vault: Record<string, VaultEntryData>;
  vaultAccess: Record<string, string[]>;
  datasets: Record<string, RpaPayloadDataset>;
  assets: Array<{ name: string; mime: string; data: string }>;
  settings: { stepTimeoutMs: number; screenshots: 'failures' | 'steps' | 'off'; viewport: { width: number; height: number } };
  /**
   * Debug runs stop before `untilStepId`. With `snapshot` (the element picker) the run ends by
   * inspecting the page: the one the steps left open, or `snapshot.url` when no step opened one.
   */
  debug: { untilStepId: string | null; snapshot?: { url: string | null } | null } | null;
  resume: RpaResumeState | null;
}

/** DOM snapshot of the page at the end of a picker run. */
export interface RpaPageSnapshot {
  url: string;
  title: string;
  width: number;
  height: number;
  /** Base64 JPEG of the page (null when it was too large). */
  image: string | null;
  elements: RpaPickedElement[];
}

export type RpaEffect =
  | { kind: 'notify'; channels: string[]; title: string; message: string }
  | { kind: 'metric'; name: string; value: number; metricKind: 'gauge' | 'count'; tags: Record<string, string> }
  | { kind: 'event'; title: string; text: string; alertType: 'info' | 'success' | 'warning' | 'error' }
  | { kind: 'datasetWrite'; datasetId: string; mode: 'append' | 'upsert' | 'update'; row: Record<string, unknown> };

export interface RpaStepUpdate {
  t: 'step';
  seq: number;
  stepId: string;
  label: string;
  type: string;
  depth: number;
  iteration: number | null;
  status: RpaStepStatus;
  startedAt: number;
  durationMs: number | null;
  detail: Record<string, unknown>;
  error: string | null;
  /** Base64 JPEG. */
  screenshot: string | null;
  strategy: number | null;
  strategyBy: string | null;
  spanId: string;
  parentSpanId: string;
}

export interface RpaLogUpdate {
  t: 'log';
  at: number;
  level: 'info' | 'warn' | 'error';
  message: string;
  seq: number | null;
  spanId: string | null;
}

export interface RpaEffectUpdate {
  t: 'effect';
  at: number;
  seq: number | null;
  effect: RpaEffect;
}

export type RpaProgress = RpaStepUpdate | RpaLogUpdate | RpaEffectUpdate;

export interface RpaPauseInfo {
  stepId: string;
  title: string;
  message: string;
  data: unknown;
  timeoutMinutes: number;
  onTimeout: 'reject' | 'fail';
  resumeFrom: string | null;
  channels: string[];
  varName: string;
  screenshot: string | null;
  /** Unmasked: the resumed run needs the real values (sealed at rest by the engine). */
  vars: Record<string, unknown>;
  outputs: Record<string, unknown>;
}

export interface RpaTaskResult {
  status: 'succeeded' | 'failed' | 'cancelled' | 'paused';
  message: string | null;
  error: string | null;
  errorStepId: string | null;
  outputs: Record<string, unknown>;
  /** Masked, shortened variable values at the end of the run (for debugging). */
  vars: Record<string, unknown>;
  files: Array<{ name: string; mime: string; data: string }>;
  steps: number;
  usedVault: string[];
  pause: RpaPauseInfo | null;
  snapshot?: RpaPageSnapshot | null;
}
