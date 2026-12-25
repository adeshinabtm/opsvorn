// Shared plumbing of workflow actions: what a handler receives, its error type and input coercion.
import type { Ctx } from '../../engine/context';
import { HttpError } from '../../lib/util';
import { stringify } from '../../shared/workflow-expr';
import type { ActionStep } from '../../shared/workflows';
import type { ResolvedConnection } from '../connections';

export interface RunInfo {
  id: string;
  number: number;
  workflowId: string;
  workflowName: string;
  version: number;
  /** Absolute link to the run page. */
  url: string;
  triggerKind: string;
  startedBy: string | null;
  alertId: number | null;
  incidentId: string | null;
  /** How many workflow runs led to this one (alerts paged by a run that start another run …). */
  chainDepth: number;
}

export interface ActionContext {
  ctx: Ctx;
  run: RunInfo;
  step: ActionStep;
  path: string;
  attempt: number;
  connection: ResolvedConnection | null;
  signal: AbortSignal;
  timeoutMs: number;
  log(message: string, level?: 'info' | 'warn' | 'error'): void;
}

export type ActionHandler = (inputs: Record<string, unknown>, ac: ActionContext) => Promise<unknown>;

/**
 * A failed action. `retryable` false means retrying can't help (bad input, missing object, 4xx);
 * the retry policy is skipped. `output` is kept on the step for debugging (e.g. an HTTP body).
 */
export class ActionError extends Error {
  constructor(
    message: string,
    readonly retryable = true,
    readonly output?: unknown,
  ) {
    super(message);
  }
}

export const invalid = (message: string) => new ActionError(message, false);

/** Errors of Opsvorn's own functions: 4xx are not worth retrying. */
export function fromHttpError(err: unknown): unknown {
  if (err instanceof HttpError) return new ActionError(err.message, err.statusCode >= 500 || err.statusCode === 429);
  return err;
}

export const str = (v: unknown): string => stringify(v).trim();

export function optStr(v: unknown): string | undefined {
  const s = str(v);
  return s ? s : undefined;
}

export function num(v: unknown, label: string, def?: number): number {
  if (v === undefined || v === null || v === '') {
    if (def !== undefined) return def;
    throw invalid(`${label} is required`);
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw invalid(`${label} must be a number (got "${str(v)}")`);
  return n;
}

export function bool(v: unknown, def = false): boolean {
  if (v === undefined || v === null || v === '') return def;
  if (typeof v === 'boolean') return v;
  return ['true', '1', 'yes', 'on'].includes(String(v).trim().toLowerCase());
}

/** A list input: arrays, or text split on commas and new lines. Empty entries are dropped. */
export function list(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.flatMap((x) => (Array.isArray(x) ? x : [x])) : typeof v === 'string' ? v.split(/[,\n]/) : v === undefined || v === null ? [] : [v];
  return raw.map((x) => str(x)).filter(Boolean);
}

/** A key/value input as an object (arrays of {key, value} pairs are accepted too). */
export function kv(v: unknown): Record<string, unknown> {
  if (Array.isArray(v)) {
    const out: Record<string, unknown> = {};
    for (const e of v) if (e && typeof e === 'object' && 'key' in e) out[str((e as { key: unknown }).key)] = (e as { value?: unknown }).value;
    return out;
  }
  if (v && typeof v === 'object') return { ...(v as Record<string, unknown>) };
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(v) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // fall through
    }
  }
  if (v === undefined || v === null || v === '') return {};
  throw invalid('Expected key/value pairs');
}

export const kvStrings = (v: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(kv(v))
      .filter(([k]) => k.trim())
      .map(([k, x]) => [k.trim(), str(x)]),
  );

/** Parses a JSON input that may arrive as text. */
export function jsonValue(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const t = v.trim();
  if (!t) return undefined;
  if (/^[[{"]/.test(t) || t === 'true' || t === 'false' || t === 'null' || /^-?\d/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      return v;
    }
  }
  return v;
}

export function alertNumber(v: unknown): number {
  const s = str(v).replace(/^#/, '');
  if (!s) throw invalid('Alert is required (this run was not started by an alert)');
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw invalid(`"${s}" is not an alert number`);
  return n;
}

export function requireConnection(ac: ActionContext): NonNullable<ActionContext['connection']> {
  if (!ac.connection) throw invalid('Choose a connection for this step');
  return ac.connection;
}

export const short = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);
