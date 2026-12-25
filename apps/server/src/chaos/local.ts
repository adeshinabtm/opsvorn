// What a chaos task running inside the Opsvorn server can reach. Task handlers get only (task, io), so
// the orchestrator registers a bridge under the task key before it enqueues the task; on a runner
// there is no bridge and the handler talks to the server over HTTP instead. Type-only imports keep
// this module (and handler.ts) free of database code, because runners load it too.
import type { Ctx } from '../engine/context';
import type { JournalEntry } from '../shared/chaos';
import type { OpenCloudAccount } from '../telemetry/cloud/registry';
import type { KubeConfig } from './k8s';
import type { FaultableProxy } from './proxy-core';

export interface LeaseReply {
  ok: boolean;
  /** Revert now: the run was halted, finished or the kill switch is on. */
  halt?: boolean;
  reason?: string;
  /** How long the lease is good for after this renewal. */
  ttlMs?: number;
}

export type StepTaskState = 'injecting' | 'active' | 'reverting' | 'reverted' | 'revert_failed' | 'failed';

/** What a chaos task reports while it runs: in-process through the bridge, from runners as task progress. */
export type ChaosTaskUpdate =
  | { t: 'journal'; entry: JournalEntry }
  | { t: 'state'; state: StepTaskState; at: string; message?: string }
  | { t: 'stats'; at: string; stats: Record<string, unknown> };

export interface ServerBridge {
  ctx: Ctx;
  checkLease(token: string): Promise<LeaseReply>;
  /** Applies an update straight away (it still lands if the task manager already gave up on the task). */
  report(taskKey: string, update: ChaosTaskUpdate): void;
  /** A running listener for a proxy route on the built-in location (started on demand). */
  proxy(routeId: string): Promise<FaultableProxy>;
  cluster(clusterId: string): Promise<KubeConfig & { namespaces: string[] }>;
  awsAccount(accountId: string): Promise<OpenCloudAccount>;
  terminateAllowed(): Promise<boolean>;
}

const bridges = new Map<string, ServerBridge>();
const running = new Map<string, { ctx: Ctx; done: Promise<unknown> }>();

export function setServerBridge(taskKey: string, bridge: ServerBridge): void {
  bridges.set(taskKey, bridge);
}

export function serverBridge(taskKey: string): ServerBridge | undefined {
  return bridges.get(taskKey);
}

export function clearServerBridge(taskKey: string): void {
  bridges.delete(taskKey);
}

/** Records a handler running in this process so shutdown can wait for its revert. */
export function trackLocalHandler(taskKey: string, ctx: Ctx, done: Promise<unknown>): void {
  running.set(taskKey, { ctx, done });
  const forget = () => {
    if (running.get(taskKey)?.done === done) running.delete(taskKey);
  };
  // then(f, f), not finally(): a derived promise that rejects would be an unhandled rejection.
  done.then(forget, forget);
}

/** The in-process handler still running (or reverting) for a task key, if any. */
export function localHandler(taskKey: string): Promise<unknown> | undefined {
  return running.get(taskKey)?.done;
}

/** Waits (at most `ms`) for this instance's in-process chaos handlers to finish reverting. */
export async function waitLocalHandlers(ctx: Ctx, ms: number): Promise<void> {
  const pending = [...running.values()].filter((r) => r.ctx === ctx).map((r) => r.done.catch(() => undefined));
  if (!pending.length) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(pending), new Promise((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}
