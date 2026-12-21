// Runs one app query with validated inputs: the connection, the provider under a deadline, the
// JavaScript transform in the sandbox and the result size cap. Shared by direct runs (run.ts) and
// actions an approver approved later (approvals.ts).
import type { Ctx } from '../engine/context';
import { HttpError } from '../lib/util';
import { APP_LIMITS, type ProviderKind } from '../shared/appbuilder';
import { ExprError } from '../shared/appbuilder-expr';
import { ProviderError, type ProviderActor, type ServerProvider } from './provider-core';
import { resolveConnection } from './providers';
import { runInSandbox, SandboxError } from './sandbox';

/** What of a query decides how it runs (kept with approvals, so the approved request runs as asked). */
export interface ExecSpec {
  provider: string;
  connectionId?: string | null;
  transform?: string;
  timeoutMs?: number;
}

export interface ExecInput {
  ctx: Ctx;
  spec: ExecSpec;
  provider: ServerProvider;
  kind: ProviderKind;
  actor: ProviderActor;
  requester: { id: string | null; name: string } | null;
  inputs: Record<string, unknown>;
  app: { id: string; name: string; version: number };
  queryId: string;
  context: { alertId: number | null; incidentId: string | null };
  /** `context` seen by the transform. */
  contextValue: unknown;
  approvalId: string | null;
  request: { ip: string | null; userAgent: string | null } | null;
}

export interface ExecResult {
  data: unknown;
  truncated: boolean;
  resultBytes: number;
  logs: string[];
}

export const TRANSFORM_TIMEOUT_MS = 2000;

export const queryTimeout = (ms: number | undefined) =>
  Math.min(APP_LIMITS.maxTimeoutMs, Math.max(1000, Math.round(Number.isFinite(ms) ? (ms as number) : APP_LIMITS.defaultTimeoutMs)));

const via = (appName: string) => `app "${appName.length > 80 ? `${appName.slice(0, 80)}…` : appName}"`;

/** Runs the provider; a deadline cancels it (an action already sent may still complete). */
async function callProvider(x: ExecInput, logs: string[]): Promise<unknown> {
  const connection = x.spec.connectionId ? await resolveConnection(x.ctx, x.spec.connectionId, x.provider.connectionKinds) : null;
  const timeoutMs = queryTimeout(x.spec.timeoutMs);
  const ac = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(
        new ProviderError(
          x.kind === 'action'
            ? `Timed out after ${timeoutMs / 1000}s; the action may still complete, check before retrying`
            : `Timed out after ${timeoutMs / 1000}s`,
        ),
      );
    }, timeoutMs);
  });
  const work = Promise.resolve().then(() =>
    x.provider.run({
      ctx: x.ctx,
      user: x.actor,
      requester: x.requester,
      inputs: x.inputs,
      connection,
      signal: ac.signal,
      timeoutMs,
      app: x.app,
      query: { id: x.queryId },
      context: x.context,
      contextValue: x.contextValue,
      logs,
      via: via(x.app.name),
      approvalId: x.approvalId,
      request: x.request,
    }),
  );
  // A provider that keeps going after the deadline must not surface as an unhandled rejection.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

const byteLength = (s: string) => Buffer.byteLength(s, 'utf8');

/** Caps a result at APP_LIMITS.resultBytes: long lists keep their first rows, anything else fails. */
export function capResult(data: unknown, maxBytes = APP_LIMITS.resultBytes): { data: unknown; truncated: boolean; bytes: number } {
  let text: string | undefined;
  try {
    text = JSON.stringify(data);
  } catch (err) {
    throw new ProviderError(`The result is not JSON: ${(err as Error).message}`);
  }
  if (text === undefined) return { data: null, truncated: false, bytes: 4 };
  const bytes = byteLength(text);
  if (bytes <= maxBytes) return { data: JSON.parse(text), truncated: false, bytes };
  if (!Array.isArray(data)) {
    throw new ProviderError(`The result is larger than ${maxBytes / 1_000_000} MB; filter it in the query or return fewer fields`);
  }
  const kept: string[] = [];
  let size = 2;
  for (const item of data) {
    const s = JSON.stringify(item) ?? 'null';
    const add = byteLength(s) + (kept.length ? 1 : 0);
    if (size + add > maxBytes) break;
    kept.push(s);
    size += add;
  }
  return { data: JSON.parse(`[${kept.join(',')}]`), truncated: true, bytes: size };
}

export async function executeQuery(x: ExecInput): Promise<ExecResult> {
  const logs: string[] = [];
  let data = await callProvider(x, logs);
  const code = x.spec.transform?.trim();
  if (code) {
    try {
      const out = await runInSandbox(code, data ?? null, {
        timeoutMs: TRANSFORM_TIMEOUT_MS,
        maxBytes: APP_LIMITS.resultBytes,
        scope: {
          inputs: x.inputs,
          currentUser: { id: x.actor.id, name: x.actor.name, email: x.actor.email, role: x.actor.role, teamIds: x.actor.teamIds },
          app: x.app,
          context: x.contextValue,
        },
      });
      data = out.value;
      logs.push(...out.logs);
    } catch (err) {
      if (err instanceof SandboxError) throw new ProviderError(`Transform failed: ${err.message}`, err.logs.length ? { logs: err.logs } : undefined);
      throw err;
    }
  }
  const capped = capResult(data);
  return { data: capped.data, truncated: capped.truncated, resultBytes: capped.bytes, logs: logs.slice(0, 100) };
}

/** The message an app user sees for a failed run (internal errors are logged, not shown). */
export function failureOf(ctx: Ctx, err: unknown): { message: string; output?: unknown } {
  if (err instanceof ProviderError) return { message: err.message, ...(err.output !== undefined ? { output: err.output } : {}) };
  if (err instanceof HttpError && err.statusCode < 500) return { message: err.message };
  if (err instanceof ExprError) return { message: err.message };
  ctx.log.child('appbuilder').error('app query failed', err);
  return { message: 'The query failed with an internal error; the server log has the details' };
}
