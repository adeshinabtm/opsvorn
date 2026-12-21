import crypto from 'node:crypto';
import type { Ctx } from '../engine/context';
import type { Engine } from '../engine/engine';
import { Semaphore } from '../engine/pool';
import type { WorkflowDefinition, WorkflowTriggerType } from '../shared/workflows';

/** Per-instance (per Ctx) state of the workflow engine; nothing here is needed for correctness after a restart. */
export interface WorkflowState {
  /** Lease owner id of this process. */
  instanceId: string;
  engine: Engine | null;
  closed: boolean;
  /** Runs being advanced in this process (single flight per run). */
  advancing: Map<string, Promise<void>>;
  /** Runs kicked again while being advanced. */
  again: Set<string>;
  controllers: Map<string, AbortController>;
  /** In-process wake-ups of waiting runs (short waits and retries). */
  timers: Map<string, NodeJS.Timeout>;
  /** Background work awaited on shutdown. */
  pending: Set<Promise<unknown>>;
  /** Steps executing at once in this process. */
  slots: Semaphore;
  unsubscribe: (() => void) | null;
  /** Automatic run starts per workflow in the last minute (runaway protection). */
  recentAuto: Map<string, number[]>;
  /** Definitions of workflow versions (immutable once saved). */
  defs: Map<string, WorkflowDefinition>;
  /** Incidents declared by a workflow run (loop protection). */
  declaredBy: Map<string, { workflowId: string; chainDepth: number }>;
  /** Incident declarations in flight (their bus events wait for them). */
  declaring: Set<Promise<unknown>>;
  /** Trigger types of enabled workflows (avoids recording events nobody listens to). */
  triggerCache: { at: number; types: Set<WorkflowTriggerType> } | null;
  lastRetention: number;
  draining: Promise<number> | null;
  drainAgain: boolean;
}

const states = new WeakMap<Ctx, WorkflowState>();

export function wfState(ctx: Ctx): WorkflowState {
  let s = states.get(ctx);
  if (!s) {
    s = {
      instanceId: `${process.pid}-${crypto.randomBytes(5).toString('hex')}`,
      engine: null,
      closed: false,
      advancing: new Map(),
      again: new Set(),
      controllers: new Map(),
      timers: new Map(),
      pending: new Set(),
      slots: new Semaphore(20),
      unsubscribe: null,
      recentAuto: new Map(),
      defs: new Map(),
      declaredBy: new Map(),
      declaring: new Set(),
      triggerCache: null,
      lastRetention: 0,
      draining: null,
      drainAgain: false,
    };
    states.set(ctx, s);
  }
  return s;
}

export function setWorkflowEngine(ctx: Ctx, engine: Engine): void {
  wfState(ctx).engine = engine;
}

export function workflowEngineRef(ctx: Ctx): Engine | null {
  return wfState(ctx).engine;
}

/** Keeps a background promise alive until it settles (awaited on shutdown); never rejects. */
export function track<T>(ctx: Ctx, promise: Promise<T>): Promise<T | undefined> {
  const s = wfState(ctx);
  const p = promise.catch((err) => {
    ctx.log.child('workflows').error('background work failed', err);
    return undefined;
  });
  s.pending.add(p);
  void p.finally(() => s.pending.delete(p));
  return p;
}

export function invalidateTriggers(ctx: Ctx): void {
  wfState(ctx).triggerCache = null;
}
