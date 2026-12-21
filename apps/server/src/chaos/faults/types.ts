// Shared shapes for fault implementations. Faults run inside a task handler, on the server or on a
// runner, so nothing here may import database or engine code.
import type { JournalEntry } from '../../shared/chaos';
import type { ServerBridge } from '../local';

export type JournalInput = Omit<JournalEntry, 'stepId' | 'at'> & { at?: string };

export interface FaultEnv {
  runId: string;
  stepId: string;
  durationMs: number;
  signal: AbortSignal;
  where: 'server' | 'runner';
  /** Set when the task runs inside the server process. */
  bridge?: ServerBridge;
  log(message: string, level?: 'info' | 'warn' | 'error'): void;
  /** Records or updates (same id) a rollback journal entry; sent to the server right away. */
  journal(entry: JournalInput): void;
}

export interface ActiveFault {
  /** Undoes the fault; safe to call twice. Throws only when the undo failed. */
  revert(): Promise<void>;
  /** Latest statistics for the run timeline (requests delayed, MB written…). */
  stats?(): Record<string, unknown>;
  /** Called every few seconds while the step runs; throwing fails the step (and reverts). */
  poll?(): Promise<void>;
}

export class FaultError extends Error {}

export function num(params: Record<string, unknown>, key: string, fallback: number): number {
  const v = Number(params[key]);
  return Number.isFinite(v) ? v : fallback;
}

export function str(params: Record<string, unknown>, key: string, fallback = ''): string {
  const v = params[key];
  return typeof v === 'string' ? v : fallback;
}

/** Resolves after `ms`, or early when the signal aborts. */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener('abort', done, { once: true });
  });
}
