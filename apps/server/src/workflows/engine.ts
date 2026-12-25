// Workflow run engine. A run is advanced by walking its step tree from the top on every wake-up;
// finished steps replay from their durable rows, so a run resumes exactly where it stopped after a
// wait, an approval, a retry delay or a restart. Composite steps store their decision (branch,
// loop items) so a replay never evaluates it twice. One process advances a run at a time (lease).
import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { users, workflowApprovals, workflowRuns, workflowSteps, workflowVersions, workflows } from '../db/schema';
import type { Ctx } from '../engine/context';
import { badRequest, conflict, errorMessage, forbidden, HttpError, notFound, utcTime } from '../lib/util';
import { notifyChannels, noticeMessage } from '../notify/send';
import { evalExpression, renderDeep, renderTemplate, renderText, stringify, truthy, type Scope } from '../shared/workflow-expr';
import {
  ACTION_MAP,
  ACTIVE_RUN_STATUSES,
  defaultInputs,
  stepTitle,
  WORKFLOW_LIMITS,
  type ActionStep,
  type ApprovalStep,
  type ForEachStep,
  type IfStep,
  type ParallelStep,
  type RunStatus,
  type RunTriggerKind,
  type ScriptStep,
  type StepLog,
  type StepStatus,
  type StopStep,
  type SwitchStep,
  type WaitStep,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../shared/workflows';
import { ACTION_HANDLERS, ActionError, type ActionContext, type RunInfo } from './actions';
import { loadConnection } from './connections';
import { runScript } from './script';
import { track, wfState } from './state';

export type RunRow = typeof workflowRuns.$inferSelect;
export type StepRow = typeof workflowSteps.$inferSelect;
export type WorkflowRow = typeof workflows.$inferSelect;
export type ApprovalRow = typeof workflowApprovals.$inferSelect;

const LEASE_MS = 60_000;
const RENEW_MS = 20_000;
/** Waits shorter than this also get an in-process timer (the leader tick covers the rest). */
const TIMER_HORIZON_MS = 5 * 60_000;
const MAX_LOG_LINES = 200;
const MAX_LOG_CHARS = 2000;
const MAX_OUTPUT_CHARS = 512 * 1024;
const FINAL_STEP = new Set<string>(['succeeded', 'failed', 'skipped', 'cancelled', 'rejected']);
const FINAL_RUN = new Set<string>(['succeeded', 'failed', 'cancelled']);
/** Runs that started from other runs (alerts paged by a run that start another run …) stop here. */
export const MAX_CHAIN_DEPTH = 3;

type Outcome =
  | { kind: 'done' }
  | { kind: 'blocked'; wakeAt: Date | null }
  | { kind: 'failed'; error: string; status: 'failed' | 'cancelled' }
  | { kind: 'stopped'; status: 'succeeded' | 'failed' | 'cancelled'; message: string }
  | { kind: 'cancelled' };

const DONE: Outcome = { kind: 'done' };
const CANCELLED: Outcome = { kind: 'cancelled' };
const blocked = (wakeAt: Date | null): Outcome => ({ kind: 'blocked', wakeAt });
const failed = (error: string, status: 'failed' | 'cancelled' = 'failed'): Outcome => ({ kind: 'failed', error, status });

interface RunCtx {
  ctx: Ctx;
  run: RunRow;
  info: RunInfo;
  def: WorkflowDefinition;
  rows: Map<string, StepRow>;
  signal: AbortSignal;
}

// ------------------------------------------------------------------ helpers

export const runUrl = (ctx: Ctx, runId: string) => `${ctx.config.baseUrl}/workflows/runs/${runId}`;

/** A JSON-safe copy (no NUL characters, which Postgres jsonb rejects), capped in size. */
export function toJson(v: unknown, cap = MAX_OUTPUT_CHARS): unknown {
  if (v === undefined) return null;
  let text: string;
  try {
    text = JSON.stringify(v, (_k, x: unknown) => (typeof x === 'string' ? x.replace(/\u0000/g, '') : typeof x === 'bigint' ? String(x) : x)) ?? 'null';
  } catch {
    return { error: 'The value could not be stored (not JSON)' };
  }
  if (text.length > cap) return { truncated: true, size: text.length, preview: text.slice(0, 2000) };
  return JSON.parse(text) as unknown;
}

function addLog(logs: StepLog[], message: string, level: StepLog['level'] = 'info'): void {
  if (logs.length >= MAX_LOG_LINES) return;
  logs.push({ at: new Date().toISOString(), level, message: message.replace(/\u0000/g, '').slice(0, MAX_LOG_CHARS) });
}

const clip = (s: string, n = 2000) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The definition of a workflow version (versions are immutable, so they are cached). */
export async function loadDefinition(ctx: Ctx, workflowId: string, version: number): Promise<WorkflowDefinition | null> {
  const st = wfState(ctx);
  const key = `${workflowId}:${version}`;
  const hit = st.defs.get(key);
  if (hit) return hit;
  const [v] = await ctx.db
    .select({ definition: workflowVersions.definition })
    .from(workflowVersions)
    .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.version, version)));
  let def = v?.definition as WorkflowDefinition | undefined;
  if (!def) {
    const [w] = await ctx.db.select({ definition: workflows.definition, version: workflows.version }).from(workflows).where(eq(workflows.id, workflowId));
    if (w && w.version === version) def = w.definition as WorkflowDefinition;
  }
  if (!def) return null;
  if (st.defs.size > 500) st.defs.delete(st.defs.keys().next().value!);
  st.defs.set(key, def);
  return def;
}

function chainDepthOf(run: Pick<RunRow, 'trigger'>): number {
  const n = Number((run.trigger as Record<string, unknown> | null)?.chainDepth ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function runInfo(ctx: Ctx, run: RunRow, workflowName: string): RunInfo {
  return {
    id: run.id,
    number: run.number,
    workflowId: run.workflowId,
    workflowName,
    version: run.version,
    url: runUrl(ctx, run.id),
    triggerKind: run.triggerKind,
    startedBy: run.startedByName,
    alertId: run.alertId,
    incidentId: run.incidentId,
    chainDepth: chainDepthOf(run),
  };
}

function baseScope(info: RunInfo, run: RunRow): Scope {
  const trigger = (run.trigger ?? {}) as Record<string, unknown>;
  const inputs = trigger.inputs && typeof trigger.inputs === 'object' ? trigger.inputs : {};
  return {
    trigger,
    inputs,
    run: { id: info.id, number: info.number, url: info.url, triggerKind: info.triggerKind, startedBy: info.startedBy },
    workflow: { id: info.workflowId, name: info.workflowName, version: info.version },
    steps: {},
    now: new Date().toISOString(),
  };
}

function setScope(scope: Scope, stepId: string, row: Pick<StepRow, 'output' | 'status' | 'error' | 'attempt'>): void {
  (scope.steps as Record<string, unknown>)[stepId] = { output: row.output ?? null, status: row.status, error: row.error ?? null, attempt: row.attempt };
}

/** Evaluates an expression, or a template when it contains `{{ }}`. */
function evaluate(src: string, scope: Scope): unknown {
  return src.includes('{{') ? renderTemplate(src, scope) : evalExpression(src, scope);
}

// ------------------------------------------------------------------ step rows

type StepValues = Partial<Omit<typeof workflowSteps.$inferInsert, 'id' | 'runId' | 'path'>>;

async function saveStep(rc: RunCtx, path: string, step: WorkflowStep, values: StepValues): Promise<StepRow> {
  const base = { runId: rc.run.id, path, stepId: step.id, kind: step.kind, action: step.kind === 'action' ? step.action : null, name: stepTitle(step).slice(0, 200) };
  const set: StepValues = { ...values };
  const [row] = await rc.ctx.db
    .insert(workflowSteps)
    .values({ ...base, status: 'running', ...values })
    .onConflictDoUpdate({ target: [workflowSteps.runId, workflowSteps.path], set })
    .returning();
  rc.rows.set(path, row!);
  return row!;
}

/** Finishes a step unless it was finalized meanwhile (run cancelled, another attempt took over). */
async function finishStep(rc: RunCtx, path: string, attempt: number | null, values: StepValues & { status: StepStatus }): Promise<StepRow | null> {
  const now = new Date();
  const prev = rc.rows.get(path);
  const started = prev?.startedAt ?? now;
  const [row] = await rc.ctx.db
    .update(workflowSteps)
    .set({ finishedAt: values.status === 'waiting' ? null : now, durationMs: values.status === 'waiting' ? null : Math.max(0, now.getTime() - started.getTime()), ...values })
    .where(
      and(
        eq(workflowSteps.runId, rc.run.id),
        eq(workflowSteps.path, path),
        inArray(workflowSteps.status, ['running', 'waiting']),
        attempt === null ? undefined : eq(workflowSteps.attempt, attempt),
      ),
    )
    .returning();
  if (row) rc.rows.set(path, row);
  return row ?? null;
}

// ------------------------------------------------------------------ walking

async function walkList(rc: RunCtx, steps: WorkflowStep[], prefix: string, scope: Scope): Promise<Outcome> {
  for (const step of steps ?? []) {
    const o = await walkStep(rc, step, prefix ? `${prefix}/${step.id}` : step.id, scope);
    if (o.kind !== 'done') return o;
  }
  return DONE;
}

async function walkStep(rc: RunCtx, step: WorkflowStep, path: string, scope: Scope): Promise<Outcome> {
  if (rc.signal.aborted) return CANCELLED;
  scope.now = new Date().toISOString();
  const existing = rc.rows.get(path);
  if (step.disabled) {
    const row = existing ?? (await saveStep(rc, path, step, { status: 'skipped', startedAt: new Date(), finishedAt: new Date(), durationMs: 0 }));
    setScope(scope, step.id, row);
    return DONE;
  }
  if (existing && FINAL_STEP.has(existing.status)) {
    setScope(scope, step.id, existing);
    if (existing.status === 'skipped') return DONE;
    if (existing.status !== 'succeeded') {
      if (!existing.handled) return failed(existing.error ?? `${stepTitle(step)} failed`, existing.status === 'failed' ? 'failed' : 'cancelled');
      return step.onError === 'branch' ? walkErrorBranch(rc, step, path, scope, existing.error ?? '', existing.status) : DONE;
    }
    if (step.kind === 'stop') {
      const out = (existing.output ?? {}) as { status?: 'succeeded' | 'failed' | 'cancelled'; message?: string };
      return { kind: 'stopped', status: out.status ?? 'succeeded', message: out.message ?? '' };
    }
    // Composite steps walk their (finished) children again so their outputs are in scope.
    if (step.kind === 'action' || step.kind === 'wait' || step.kind === 'approval' || step.kind === 'script') return DONE;
  }

  let o: Outcome;
  try {
    o = await runStep(rc, step, path, scope, existing);
  } catch (err) {
    if (rc.signal.aborted) return CANCELLED;
    const message = errorMessage(err);
    await saveStep(rc, path, step, { status: 'failed', error: clip(message), finishedAt: new Date(), startedAt: existing?.startedAt ?? new Date() });
    o = failed(`${stepTitle(step)}: ${message}`);
  }
  if (o.kind !== 'failed') return o;
  const row = rc.rows.get(path);
  const onError = step.onError ?? 'fail';
  if (onError === 'fail' || !row) return o;
  // Approval rejections are handled like errors: "continue" goes on with output.approved = false.
  const [handled] = await rc.ctx.db
    .update(workflowSteps)
    .set({ handled: true })
    .where(and(eq(workflowSteps.runId, rc.run.id), eq(workflowSteps.path, path)))
    .returning();
  if (handled) {
    rc.rows.set(path, handled);
    setScope(scope, step.id, handled);
  }
  if (onError === 'continue') return DONE;
  // The step's own message (without its title), the same as when the run resumes later.
  return walkErrorBranch(rc, step, path, scope, (handled ?? row).error ?? o.error, row.status);
}

function walkErrorBranch(rc: RunCtx, step: WorkflowStep, path: string, scope: Scope, message: string, status: string): Promise<Outcome> {
  scope.error = { message, stepId: step.id, status };
  return walkList(rc, step.errorSteps ?? [], `${path}!`, scope);
}

function runStep(rc: RunCtx, step: WorkflowStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  switch (step.kind) {
    case 'action':
    case 'script':
      return runLeaf(rc, step, path, scope, existing);
    case 'wait':
      return runWait(rc, step, path, scope, existing);
    case 'approval':
      return runApproval(rc, step, path, scope, existing);
    case 'stop':
      return runStop(rc, step, path, scope);
    case 'if':
      return runIf(rc, step, path, scope, existing);
    case 'switch':
      return runSwitch(rc, step, path, scope, existing);
    case 'foreach':
      return runForEach(rc, step, path, scope, existing);
    case 'parallel':
      return runParallel(rc, step, path, scope, existing);
  }
}

// ------------------------------------------------------------------ leaves

/** Actions and scripts: retries with backoff (the run waits between attempts), timeouts, logs. */
async function runLeaf(rc: RunCtx, step: ActionStep | ScriptStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  const maxAttempts = 1 + Math.max(0, Math.min(WORKFLOW_LIMITS.maxRetries, Math.trunc(step.retry?.attempts ?? 0)));
  const logs: StepLog[] = Array.isArray(existing?.logs) ? [...(existing!.logs as StepLog[])] : [];
  let attempt = 1;
  if (existing?.status === 'waiting') {
    if (existing.wakeAt && existing.wakeAt.getTime() > Date.now()) return blocked(existing.wakeAt);
    attempt = existing.attempt + 1;
  } else if (existing?.status === 'running') {
    const message = 'The step was interrupted (Opsvorn restarted while it ran)';
    if (existing.attempt >= maxAttempts) {
      addLog(logs, message, 'error');
      await finishStep(rc, path, existing.attempt, { status: 'failed', error: message, logs });
      setScope(scope, step.id, { output: null, status: 'failed', error: message, attempt: existing.attempt });
      return failed(`${stepTitle(step)}: ${message}`);
    }
    addLog(logs, `Attempt ${existing.attempt} was interrupted; retrying`, 'warn');
    attempt = existing.attempt + 1;
  }

  const fail = async (message: string, output: unknown, retryable: boolean, input: unknown): Promise<Outcome> => {
    if (rc.signal.aborted) return CANCELLED;
    addLog(logs, `Attempt ${attempt} failed: ${message}`, 'error');
    if (retryable && attempt < maxAttempts) {
      const base = Math.min(WORKFLOW_LIMITS.maxBackoffSec, Math.max(0, Number(step.retry?.backoffSec ?? 0)));
      const factor = Math.min(10, Math.max(1, Number(step.retry?.factor ?? 2)));
      const delaySec = Math.min(WORKFLOW_LIMITS.maxBackoffSec, base * factor ** (attempt - 1));
      const wakeAt = new Date(Date.now() + delaySec * 1000);
      addLog(logs, `Retrying in ${delaySec < 10 ? delaySec.toFixed(1).replace(/\.0$/, '') : Math.round(delaySec)}s (attempt ${attempt + 1} of ${maxAttempts})`, 'warn');
      const row = await finishStep(rc, path, attempt, { status: 'waiting', wakeAt, error: clip(message), output: toJson(output), logs });
      return row ? blocked(wakeAt) : CANCELLED;
    }
    const row = await finishStep(rc, path, attempt, { status: 'failed', error: clip(message), output: toJson(output), input: toJson(input), logs, wakeAt: null });
    if (!row) return CANCELLED;
    setScope(scope, step.id, row);
    return failed(`${stepTitle(step)}: ${message}`);
  };

  const startedAt = existing?.startedAt ?? new Date();
  const timeoutSec =
    step.kind === 'script'
      ? Math.min(WORKFLOW_LIMITS.maxScriptSec, Math.max(0.01, Number(step.timeoutSec ?? 1)))
      : Math.min(WORKFLOW_LIMITS.maxTimeoutSec, Math.max(0.1, Number(step.timeoutSec ?? ACTION_MAP[step.action]?.timeoutSec ?? 60)));
  const timeoutMs = Math.round(timeoutSec * 1000);

  if (step.kind === 'script') {
    await saveStep(rc, path, step, { status: 'running', attempt, startedAt, error: null, wakeAt: null, input: null, logs });
    const data = { trigger: scope.trigger, inputs: scope.inputs, steps: scope.steps, run: scope.run, workflow: scope.workflow, item: scope.item, index: scope.index, error: scope.error, now: scope.now };
    let result: ReturnType<typeof runScript>;
    try {
      result = runScript(step.code, data, timeoutMs);
    } catch (err) {
      return fail(errorMessage(err), null, true, null);
    }
    for (const l of result.logs) addLog(logs, l.message, l.level);
    const row = await finishStep(rc, path, attempt, { status: 'succeeded', output: toJson(result.output), error: null, logs });
    if (!row) return CANCELLED;
    setScope(scope, step.id, row);
    return DONE;
  }

  const def = ACTION_MAP[step.action];
  const handler = ACTION_HANDLERS[step.action];
  if (!def || !handler) {
    await saveStep(rc, path, step, { status: 'running', attempt, startedAt, logs });
    return fail(`Unknown action "${step.action}"`, null, false, null);
  }
  let inputs: Record<string, unknown>;
  try {
    inputs = renderDeep({ ...defaultInputs(def), ...(step.inputs ?? {}) }, scope) as Record<string, unknown>;
  } catch (err) {
    await saveStep(rc, path, step, { status: 'running', attempt, startedAt, logs });
    return fail(`Input: ${errorMessage(err)}`, null, false, null);
  }
  const storedInput = toJson(inputs, 64 * 1024);
  await saveStep(rc, path, step, { status: 'running', attempt, startedAt, error: null, wakeAt: null, input: storedInput, logs });

  let connection = null;
  if (step.connectionId) {
    try {
      connection = await loadConnection(rc.ctx, step.connectionId, def.connection);
    } catch (err) {
      return fail(errorMessage(err), null, false, storedInput);
    }
  } else if (def.connection && !def.connectionOptional) {
    return fail(`Choose a connection for this step`, null, false, storedInput);
  }

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  rc.signal.addEventListener('abort', onAbort);
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const ac: ActionContext = {
    ctx: rc.ctx,
    run: rc.info,
    step,
    path,
    attempt,
    connection,
    signal: ctrl.signal,
    timeoutMs,
    log: (message, level = 'info') => addLog(logs, message, level),
  };
  try {
    const output = await wfState(rc.ctx).slots.run(() =>
      Promise.race([
        handler(inputs, ac),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            ctrl.abort();
            reject(new ActionError(`Timed out after ${timeoutSec}s`, true));
          }, timeoutMs);
        }),
      ]),
    );
    const row = await finishStep(rc, path, attempt, { status: 'succeeded', output: toJson(output), error: null, logs });
    if (!row) return CANCELLED;
    setScope(scope, step.id, row);
    return DONE;
  } catch (err) {
    if (rc.signal.aborted) return CANCELLED;
    const e = err instanceof ActionError ? err : new ActionError(errorMessage(err), true);
    const message = timedOut ? `Timed out after ${timeoutSec}s` : e.message;
    return fail(message, e.output ?? null, timedOut || e.retryable, storedInput);
  } finally {
    clearTimeout(timer);
    rc.signal.removeEventListener('abort', onAbort);
  }
}

function parseWakeTime(raw: unknown): Date | null {
  if (raw instanceof Date) return raw;
  const s = stringify(raw).trim();
  if (!s) return null;
  const d = new Date(/^\d+$/.test(s) ? Number(s) : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function runWait(rc: RunCtx, step: WaitStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  const now = Date.now();
  if (existing?.status === 'waiting' && existing.wakeAt) {
    if (existing.wakeAt.getTime() > now) return blocked(existing.wakeAt);
    const waitedSec = Math.round((now - (existing.startedAt?.getTime() ?? now)) / 1000);
    const row = await finishStep(rc, path, null, { status: 'succeeded', output: { waitedSec, until: existing.wakeAt.toISOString() }, wakeAt: null });
    if (!row) return CANCELLED;
    setScope(scope, step.id, row);
    return DONE;
  }
  let wakeAt: Date;
  if (step.until?.trim()) {
    const at = parseWakeTime(renderTemplate(step.until, scope));
    if (!at) throw new Error(`"${stringify(renderTemplate(step.until, scope))}" is not a date and time`);
    wakeAt = new Date(Math.min(at.getTime(), now + WORKFLOW_LIMITS.maxWaitSec * 1000));
  } else {
    const raw = typeof step.seconds === 'string' ? renderTemplate(step.seconds, scope) : step.seconds;
    const sec = Number(raw);
    if (!Number.isFinite(sec)) throw new Error(`The duration "${stringify(raw)}" is not a number`);
    wakeAt = new Date(now + Math.min(WORKFLOW_LIMITS.maxWaitSec, Math.max(0, sec)) * 1000);
  }
  if (wakeAt.getTime() <= now) {
    const row = await saveStep(rc, path, step, { status: 'succeeded', startedAt: new Date(now), finishedAt: new Date(now), durationMs: 0, output: { waitedSec: 0, until: wakeAt.toISOString() } });
    setScope(scope, step.id, row);
    return DONE;
  }
  await saveStep(rc, path, step, { status: 'waiting', startedAt: new Date(now), wakeAt, input: { until: wakeAt.toISOString() } });
  return blocked(wakeAt);
}

async function runApproval(rc: RunCtx, step: ApprovalStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  const db = rc.ctx.db;
  if (existing?.status === 'waiting') {
    const [a] = await db
      .select()
      .from(workflowApprovals)
      .where(and(eq(workflowApprovals.runId, rc.run.id), eq(workflowApprovals.path, path)));
    if (!a || a.status === 'cancelled') return CANCELLED;
    let status = a.status;
    let decided = a;
    if (status === 'pending') {
      if (a.expiresAt && a.expiresAt.getTime() > Date.now()) return blocked(a.expiresAt);
      const [expired] = await db
        .update(workflowApprovals)
        .set({ status: 'expired', decidedAt: new Date() })
        .where(and(eq(workflowApprovals.id, a.id), eq(workflowApprovals.status, 'pending')))
        .returning();
      if (!expired) return blocked(null); // decided meanwhile; the decision kicks the run again
      status = 'expired';
      decided = expired;
    }
    const approved = status === 'approved' || (status === 'expired' && decided.onTimeout === 'approve');
    const output = { approved, decision: status, decidedBy: decided.decidedByName ?? null, comment: decided.comment ?? '', timedOut: status === 'expired' };
    if (approved) {
      const row = await finishStep(rc, path, null, { status: 'succeeded', output, wakeAt: null });
      if (!row) return CANCELLED;
      setScope(scope, step.id, row);
      return DONE;
    }
    const error = status === 'expired' ? 'The approval timed out' : `Rejected by ${decided.decidedByName ?? 'an approver'}${decided.comment ? `: ${decided.comment}` : ''}`;
    const row = await finishStep(rc, path, null, { status: 'rejected', output, error: clip(error), wakeAt: null });
    if (!row) return CANCELLED;
    setScope(scope, step.id, row);
    return failed(`${stepTitle(step)}: ${error}`, 'cancelled');
  }

  const title = clip(renderText(step.title?.trim() || stepTitle(step), scope), 200);
  const message = clip(renderText(step.message ?? '', scope), 4000);
  const timeoutSec = Math.min(WORKFLOW_LIMITS.maxApprovalSec, Math.max(1, Number(step.timeoutSec ?? 3600)));
  const expiresAt = new Date(Date.now() + timeoutSec * 1000);
  const approverIds = (step.approverIds ?? []).filter((x) => typeof x === 'string');
  const channelIds = (step.channelIds ?? []).filter((x) => typeof x === 'string');
  await db
    .insert(workflowApprovals)
    .values({ runId: rc.run.id, workflowId: rc.run.workflowId, path, stepId: step.id, title, message, approverIds, channelIds, onTimeout: step.onTimeout === 'approve' ? 'approve' : 'reject', expiresAt })
    .onConflictDoNothing();
  const logs: StepLog[] = [];
  addLog(logs, `Waiting for ${approverIds.length ? `${approverIds.length} approver${approverIds.length === 1 ? '' : 's'}` : 'any responder'} until ${utcTime(expiresAt)}`);
  await saveStep(rc, path, step, { status: 'waiting', startedAt: new Date(), wakeAt: expiresAt, input: { title, message, approverIds, channelIds }, logs });
  if (channelIds.length) {
    const ctx = rc.ctx;
    const msg = noticeMessage(ctx, {
      title: `Approval needed: ${title}`,
      text: `${message}\n\n${rc.info.workflowName} · run #${rc.info.number}`,
      url: rc.info.url,
      state: 'degraded',
      severity: 'warning',
      data: { workflowId: rc.info.workflowId, workflowRunId: rc.info.id, approvalPath: path },
    });
    track(
      ctx,
      notifyChannels(ctx, channelIds, msg).then(async (results) => {
        const bad = results.filter((r) => !r.ok && !r.skipped);
        if (!bad.length) return;
        const [row] = await ctx.db.select({ logs: workflowSteps.logs }).from(workflowSteps).where(and(eq(workflowSteps.runId, rc.run.id), eq(workflowSteps.path, path)));
        const next = [...((row?.logs ?? []) as StepLog[])];
        for (const r of bad) addLog(next, `Could not notify ${r.name}: ${r.error ?? 'failed'}`, 'warn');
        await ctx.db.update(workflowSteps).set({ logs: next }).where(and(eq(workflowSteps.runId, rc.run.id), eq(workflowSteps.path, path)));
      }),
    );
  }
  return blocked(expiresAt);
}

async function runStop(rc: RunCtx, step: StopStep, path: string, scope: Scope): Promise<Outcome> {
  const status = step.status === 'failed' || step.status === 'cancelled' ? step.status : 'succeeded';
  const message = clip(renderText(step.message ?? '', scope), 2000);
  const now = new Date();
  const row = await saveStep(rc, path, step, { status: 'succeeded', startedAt: now, finishedAt: now, durationMs: 0, output: { status, message } });
  setScope(scope, step.id, row);
  return { kind: 'stopped', status, message };
}

// ------------------------------------------------------------------ composites

/** Finishes a composite step from the outcome of its children. */
async function settleComposite(rc: RunCtx, step: WorkflowStep, path: string, scope: Scope, o: Outcome, output: unknown): Promise<Outcome> {
  const row = rc.rows.get(path);
  if (o.kind === 'blocked' || o.kind === 'cancelled') return o;
  if (row && FINAL_STEP.has(row.status)) {
    setScope(scope, step.id, row);
    return o;
  }
  if (o.kind === 'failed') {
    const done = await finishStep(rc, path, null, { status: 'failed', error: clip(o.error), output: toJson(output) });
    if (done) setScope(scope, step.id, done);
    return o;
  }
  const done = await finishStep(rc, path, null, { status: 'succeeded', output: toJson(output), error: null });
  if (!done) return CANCELLED;
  setScope(scope, step.id, done);
  return o;
}

async function startComposite(rc: RunCtx, step: WorkflowStep, path: string, existing: StepRow | undefined, state: Record<string, unknown>): Promise<void> {
  if (existing) return;
  await saveStep(rc, path, step, { status: 'running', startedAt: new Date(), state });
}

async function runIf(rc: RunCtx, step: IfStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  let state = existing?.state as { branch?: 'then' | 'else'; value?: boolean } | undefined;
  if (!state?.branch) {
    let value: boolean;
    try {
      value = truthy(evaluate(step.condition, scope));
    } catch (err) {
      throw new Error(`Condition: ${errorMessage(err)}`);
    }
    state = { branch: value ? 'then' : 'else', value };
    await startComposite(rc, step, path, existing, state);
  }
  const o = await walkList(rc, state.branch === 'then' ? step.then : step.else, path, scope);
  return settleComposite(rc, step, path, scope, o, { branch: state.branch, value: state.value });
}

async function runSwitch(rc: RunCtx, step: SwitchStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  let state = existing?.state as { case?: number; value?: string } | undefined;
  if (state?.case === undefined) {
    let value: string;
    try {
      value = stringify(evaluate(step.value, scope));
    } catch (err) {
      throw new Error(`Value: ${errorMessage(err)}`);
    }
    state = { case: step.cases.findIndex((c) => c.value === value), value };
    await startComposite(rc, step, path, existing, state);
  }
  const idx = state.case ?? -1;
  const chosen = idx >= 0 ? step.cases[idx] : undefined;
  const o = await walkList(rc, chosen ? chosen.steps : step.default, path, scope);
  return settleComposite(rc, step, path, scope, o, { value: state.value, case: chosen ? chosen.label || chosen.value : 'default' });
}

function loopItems(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (v === null || v === undefined || v === '') return [];
  if (typeof v === 'string')
    return v
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
  throw new Error(`Items must be a list (got ${typeof v === 'object' ? 'an object' : `the ${typeof v} ${stringify(v)}`})`);
}

async function runForEach(rc: RunCtx, step: ForEachStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  let items = (existing?.state as { items?: unknown[] } | undefined)?.items;
  if (!Array.isArray(items)) {
    try {
      items = loopItems(evaluate(step.items, scope));
    } catch (err) {
      throw new Error(`Items: ${errorMessage(err)}`);
    }
    if (items.length > WORKFLOW_LIMITS.maxForEachItems) throw new Error(`Items: ${items.length} items (at most ${WORKFLOW_LIMITS.maxForEachItems})`);
    items = toJson(items, 4 * 1024 * 1024) as unknown[];
    if (!Array.isArray(items)) throw new Error('Items: the list is too large to store');
    await startComposite(rc, step, path, existing, { items });
  }
  const list = items;
  const concurrency = Math.min(WORKFLOW_LIMITS.maxConcurrency, Math.max(1, Math.trunc(step.concurrency ?? 1)));
  const body = (step.steps ?? []).filter((s) => !s.disabled);
  const lastId = body[body.length - 1]?.id;
  const results: Array<{ index: number; item: unknown; status: string; error: string | null; output: unknown }> = [];
  const outcomes: Outcome[] = new Array(list.length);
  let next = 0;
  let stop = false;
  const worker = async () => {
    while (!stop && next < list.length) {
      const i = next++;
      const iterScope: Scope = { ...scope, steps: { ...(scope.steps as Record<string, unknown>) }, item: list[i], index: i };
      const o = await walkList(rc, step.steps ?? [], `${path}[${i}]`, iterScope);
      outcomes[i] = o;
      const last = lastId ? ((iterScope.steps as Record<string, { output?: unknown }>)[lastId]?.output ?? null) : null;
      results[i] = { index: i, item: list[i], status: o.kind === 'done' ? 'succeeded' : o.kind === 'blocked' ? 'waiting' : o.kind === 'stopped' ? o.status : o.kind === 'failed' ? 'failed' : 'cancelled', error: o.kind === 'failed' ? o.error : null, output: last };
      if (o.kind === 'failed' || o.kind === 'stopped' || o.kind === 'cancelled') stop = true;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, list.length)) }, worker));
  const seen = outcomes.filter(Boolean);
  const done = results.filter(Boolean);
  const output = { count: list.length, succeeded: done.filter((r) => r.status === 'succeeded').length, failed: done.filter((r) => r.status === 'failed').length, results: done };
  const firstFailure = outcomes.findIndex((o) => o?.kind === 'failed');
  const o: Outcome =
    seen.find((x) => x.kind === 'cancelled') ??
    (firstFailure >= 0 ? failed(`Item ${firstFailure + 1}: ${(outcomes[firstFailure] as { error: string }).error}`) : undefined) ??
    seen.find((x) => x.kind === 'stopped') ??
    minBlocked(seen) ??
    DONE;
  return settleComposite(rc, step, path, scope, o, output);
}

function minBlocked(outcomes: Outcome[]): Outcome | undefined {
  const bl = outcomes.filter((o): o is { kind: 'blocked'; wakeAt: Date | null } => o.kind === 'blocked');
  if (!bl.length) return undefined;
  const times = bl.map((b) => b.wakeAt?.getTime()).filter((t): t is number => t !== undefined);
  return blocked(times.length ? new Date(Math.min(...times)) : null);
}

async function runParallel(rc: RunCtx, step: ParallelStep, path: string, scope: Scope, existing: StepRow | undefined): Promise<Outcome> {
  await startComposite(rc, step, path, existing, { branches: step.branches.length });
  let firstFailure: Outcome | undefined;
  const outcomes = await Promise.all(
    step.branches.map(async (b) => {
      const o = await walkList(rc, b.steps ?? [], path, scope);
      if (o.kind === 'failed' && !firstFailure) firstFailure = o;
      return o;
    }),
  );
  const output = { branches: step.branches.map((b, i) => ({ name: b.name, status: statusOf(outcomes[i]!) })) };
  const o: Outcome = outcomes.find((x) => x.kind === 'cancelled') ?? firstFailure ?? outcomes.find((x) => x.kind === 'stopped') ?? minBlocked(outcomes) ?? DONE;
  return settleComposite(rc, step, path, scope, o, output);
}

function statusOf(o: Outcome): string {
  switch (o.kind) {
    case 'done':
      return 'succeeded';
    case 'blocked':
      return 'waiting';
    case 'failed':
      return 'failed';
    case 'stopped':
      return o.status;
    case 'cancelled':
      return 'cancelled';
  }
}

// ------------------------------------------------------------------ runs

export interface CreateRunInput {
  workflow: Pick<WorkflowRow, 'id' | 'version' | 'definition'>;
  version?: number;
  triggerKind: RunTriggerKind;
  /** Idempotency key: a second run with the same key is not created. */
  triggerKey?: string | null;
  trigger: Record<string, unknown>;
  startedBy?: { id: string | null; name: string } | null;
  alertId?: number | null;
  incidentId?: string | null;
  rerunOf?: string | null;
  rerunFrom?: string | null;
}

/** Inserts a queued run (or returns null when the trigger key already started one). */
export async function createRun(ctx: Ctx, input: CreateRunInput): Promise<RunRow | null> {
  const [row] = await ctx.db
    .insert(workflowRuns)
    .values({
      workflowId: input.workflow.id,
      version: input.version ?? input.workflow.version,
      status: 'queued',
      triggerKind: input.triggerKind,
      triggerKey: input.triggerKey ?? null,
      trigger: toJson(input.trigger, 256 * 1024) as Record<string, unknown>,
      startedBy: input.startedBy?.id ?? null,
      startedByName: input.startedBy?.name ?? null,
      alertId: input.alertId ?? null,
      incidentId: input.incidentId ?? null,
      rerunOf: input.rerunOf ?? null,
      rerunFrom: input.rerunFrom ?? null,
    })
    .onConflictDoNothing({ target: [workflowRuns.workflowId, workflowRuns.triggerKey] })
    .returning();
  return row ?? null;
}

/** Advances a run in this process soon (single flight per run; a kick during an advance runs it again). */
export function kick(ctx: Ctx, runId: string): Promise<void> {
  const st = wfState(ctx);
  if (st.closed) return Promise.resolve();
  const current = st.advancing.get(runId);
  if (current) {
    st.again.add(runId);
    return current;
  }
  const p = (async () => {
    try {
      do {
        st.again.delete(runId);
        await advanceRun(ctx, runId);
      } while (st.again.has(runId) && !st.closed);
    } catch (err) {
      ctx.log.child('workflows').error(`run ${runId} failed to advance`, err);
    } finally {
      st.advancing.delete(runId);
      st.again.delete(runId);
    }
  })();
  st.advancing.set(runId, p);
  void track(ctx, p);
  return p;
}

/** Makes a waiting run due now, for this and other instances (approval decided, …). */
export async function nudgeRun(ctx: Ctx, runId: string): Promise<void> {
  await ctx.db
    .update(workflowRuns)
    .set({ wakeAt: new Date() })
    .where(and(eq(workflowRuns.id, runId), inArray(workflowRuns.status, ['running', 'waiting'])));
  void kick(ctx, runId);
}

function scheduleWake(ctx: Ctx, runId: string, wakeAt: Date | null): void {
  const st = wfState(ctx);
  const old = st.timers.get(runId);
  if (old) clearTimeout(old);
  st.timers.delete(runId);
  if (!wakeAt || st.closed) return;
  const delay = wakeAt.getTime() - Date.now();
  if (delay > TIMER_HORIZON_MS) return;
  const t = setTimeout(
    () => {
      st.timers.delete(runId);
      void kick(ctx, runId);
    },
    Math.max(0, delay) + 5,
  );
  t.unref();
  st.timers.set(runId, t);
}

/** Moves a queued run to running when the workflow has a free slot. */
async function admit(ctx: Ctx, run: RunRow, def: WorkflowDefinition): Promise<RunRow | null> {
  const max = Math.max(1, Math.min(50, Math.trunc(def.settings?.maxConcurrentRuns ?? 5)));
  return ctx.mutex.run(`wf-start:${run.workflowId}`, async () => {
    const [{ n } = { n: 0 }] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(workflowRuns)
      .where(and(eq(workflowRuns.workflowId, run.workflowId), inArray(workflowRuns.status, ['running', 'waiting'])));
    if (Number(n) >= max) return null;
    const now = new Date();
    const [started] = await ctx.db
      .update(workflowRuns)
      .set({ status: 'running', startedAt: now, updatedAt: now })
      .where(and(eq(workflowRuns.id, run.id), eq(workflowRuns.status, 'queued')))
      .returning();
    return started ?? null;
  });
}

/** Kicks the oldest queued run of a workflow (after a run finished or started). */
export async function kickQueued(ctx: Ctx, workflowId: string): Promise<void> {
  const [next] = await ctx.db
    .select({ id: workflowRuns.id })
    .from(workflowRuns)
    .where(and(eq(workflowRuns.workflowId, workflowId), eq(workflowRuns.status, 'queued')))
    .orderBy(asc(workflowRuns.createdAt), asc(workflowRuns.number))
    .limit(1);
  if (next) void kick(ctx, next.id);
}

/** Takes the run's lease, walks its steps once and records where it stands. */
export async function advanceRun(ctx: Ctx, runId: string): Promise<void> {
  const st = wfState(ctx);
  const me = st.instanceId;
  const now = new Date();
  const [leased] = await ctx.db
    .update(workflowRuns)
    .set({ leaseOwner: me, leaseUntil: new Date(now.getTime() + LEASE_MS) })
    .where(and(eq(workflowRuns.id, runId), inArray(workflowRuns.status, ACTIVE_RUN_STATUSES), or(isNull(workflowRuns.leaseOwner), eq(workflowRuns.leaseOwner, me), lt(workflowRuns.leaseUntil, now))))
    .returning();
  if (!leased) return;
  let run = leased;
  const ctrl = new AbortController();
  st.controllers.set(runId, ctrl);
  const renew = setInterval(() => {
    void ctx.db
      .update(workflowRuns)
      .set({ leaseUntil: new Date(Date.now() + LEASE_MS) })
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.leaseOwner, me), inArray(workflowRuns.status, ACTIVE_RUN_STATUSES)))
      .returning({ id: workflowRuns.id })
      .then((r) => {
        if (!r.length) ctrl.abort();
      })
      .catch(() => undefined);
  }, RENEW_MS);
  renew.unref();
  try {
    const def = await loadDefinition(ctx, run.workflowId, run.version);
    if (!def) {
      await finishRun(ctx, runId, 'failed', `Version ${run.version} of the workflow no longer exists`);
      return;
    }
    if (run.status === 'queued') {
      const started = await admit(ctx, run, def);
      if (!started) return;
      run = started;
      void kickQueued(ctx, run.workflowId);
    } else {
      const [r] = await ctx.db
        .update(workflowRuns)
        .set({ status: 'running', wakeAt: null, updatedAt: new Date() })
        .where(and(eq(workflowRuns.id, runId), inArray(workflowRuns.status, ['running', 'waiting'])))
        .returning();
      if (!r) return;
      run = r;
    }
    const [wf] = await ctx.db.select({ name: workflows.name }).from(workflows).where(eq(workflows.id, run.workflowId));
    const info = runInfo(ctx, run, wf?.name ?? 'Deleted workflow');
    const rows = await ctx.db.select().from(workflowSteps).where(eq(workflowSteps.runId, runId));
    const rc: RunCtx = { ctx, run, info, def, rows: new Map(rows.map((r) => [r.path, r])), signal: ctrl.signal };
    let o: Outcome;
    try {
      o = await walkList(rc, def.steps ?? [], '', baseScope(info, run));
    } catch (err) {
      ctx.log.child('workflows').error(`run ${runId} crashed`, err);
      o = failed(`Internal error: ${errorMessage(err)}`);
    }
    if (ctrl.signal.aborted && o.kind !== 'done') o = CANCELLED;
    switch (o.kind) {
      case 'done':
        await finishRun(ctx, runId, 'succeeded', null);
        break;
      case 'stopped':
        await finishRun(ctx, runId, o.status, o.status === 'succeeded' ? null : o.message || (o.status === 'failed' ? 'Stopped with a failure' : 'Stopped'));
        break;
      case 'failed':
        await finishRun(ctx, runId, o.status, o.error);
        break;
      case 'blocked': {
        // A wake-up requested during this advance (approval decided elsewhere) is kept.
        const at = o.wakeAt;
        const wake = at ? { wakeAt: sql`case when ${workflowRuns.wakeAt} is not null and ${workflowRuns.wakeAt} < ${at.toISOString()}::timestamptz then ${workflowRuns.wakeAt} else ${at.toISOString()}::timestamptz end` } : {};
        const [r] = await ctx.db
          .update(workflowRuns)
          .set({ status: 'waiting', ...wake, updatedAt: new Date() })
          .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.status, 'running')))
          .returning({ wakeAt: workflowRuns.wakeAt });
        if (r) {
          scheduleWake(ctx, runId, r.wakeAt);
          if (r.wakeAt && r.wakeAt.getTime() <= Date.now()) st.again.add(runId);
        }
        break;
      }
      case 'cancelled':
        break;
    }
  } finally {
    clearInterval(renew);
    st.controllers.delete(runId);
    await ctx.db
      .update(workflowRuns)
      .set({ leaseOwner: null, leaseUntil: null })
      .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.leaseOwner, me)))
      .catch(() => undefined);
  }
}

/** Records the end of a run, cancels what is still open and tells the failure channels. */
export async function finishRun(ctx: Ctx, runId: string, status: Extract<RunStatus, 'succeeded' | 'failed' | 'cancelled'>, error: string | null): Promise<RunRow | null> {
  const now = new Date();
  const [run] = await ctx.db
    .update(workflowRuns)
    .set({ status, error: error ? clip(error) : null, finishedAt: now, wakeAt: null, updatedAt: now, startedAt: sql`coalesce(${workflowRuns.startedAt}, ${now.toISOString()}::timestamptz)` })
    .where(and(eq(workflowRuns.id, runId), inArray(workflowRuns.status, ACTIVE_RUN_STATUSES)))
    .returning();
  if (!run) return null;
  await closeOpenWork(ctx, runId, now);
  const st = wfState(ctx);
  const t = st.timers.get(runId);
  if (t) clearTimeout(t);
  st.timers.delete(runId);
  if (status === 'failed') void track(ctx, notifyFailure(ctx, run));
  void kickQueued(ctx, run.workflowId);
  return run;
}

async function closeOpenWork(ctx: Ctx, runId: string, now: Date): Promise<void> {
  await ctx.db
    .update(workflowSteps)
    .set({ status: 'cancelled', finishedAt: now, wakeAt: null })
    .where(and(eq(workflowSteps.runId, runId), inArray(workflowSteps.status, ['running', 'waiting'])));
  await ctx.db
    .update(workflowApprovals)
    .set({ status: 'cancelled', decidedAt: now })
    .where(and(eq(workflowApprovals.runId, runId), eq(workflowApprovals.status, 'pending')));
}

async function notifyFailure(ctx: Ctx, run: RunRow): Promise<void> {
  const def = await loadDefinition(ctx, run.workflowId, run.version);
  const ids = def?.settings?.notifyOnFailure ?? [];
  if (!ids.length) return;
  const [wf] = await ctx.db.select({ name: workflows.name }).from(workflows).where(eq(workflows.id, run.workflowId));
  const msg = noticeMessage(ctx, {
    title: `Workflow failed: ${wf?.name ?? 'workflow'} (run #${run.number})`,
    text: run.error ?? 'The run failed',
    url: runUrl(ctx, run.id),
    state: 'down',
    severity: 'warning',
    data: { workflowId: run.workflowId, workflowRunId: run.id },
    dedupKey: `wf-failed:${run.id}`,
  });
  await notifyChannels(ctx, ids, msg);
}

/** Cancels an active run (in-flight steps are aborted; another instance notices within seconds). */
export async function cancelRun(ctx: Ctx, runId: string, by: string): Promise<RunRow> {
  const now = new Date();
  const [run] = await ctx.db
    .update(workflowRuns)
    .set({ status: 'cancelled', error: `Cancelled by ${by}`, finishedAt: now, wakeAt: null, updatedAt: now })
    .where(and(eq(workflowRuns.id, runId), inArray(workflowRuns.status, ACTIVE_RUN_STATUSES)))
    .returning();
  if (!run) {
    const [existing] = await ctx.db.select({ status: workflowRuns.status }).from(workflowRuns).where(eq(workflowRuns.id, runId));
    if (!existing) throw notFound('Run');
    throw conflict(`The run already ${existing.status === 'cancelled' ? 'was cancelled' : existing.status}`);
  }
  const st = wfState(ctx);
  st.controllers.get(runId)?.abort();
  const t = st.timers.get(runId);
  if (t) clearTimeout(t);
  st.timers.delete(runId);
  await closeOpenWork(ctx, runId, now);
  void kickQueued(ctx, run.workflowId);
  return run;
}

const underTop = (path: string, id: string) => path === id || path.startsWith(`${id}/`) || path.startsWith(`${id}[`) || path.startsWith(`${id}!`);

/**
 * Starts a new run with the trigger of a finished one. With `fromStep` (a top-level step id), the
 * steps before it are copied from the original run (they must have succeeded) and not run again.
 */
export async function rerunRun(ctx: Ctx, runId: string, opts: { fromStep?: string | null; latest?: boolean }, by: { id: string | null; name: string }): Promise<RunRow> {
  const [orig] = await ctx.db.select().from(workflowRuns).where(eq(workflowRuns.id, runId));
  if (!orig) throw notFound('Run');
  if (!FINAL_RUN.has(orig.status)) throw conflict('The run is still active; cancel it first');
  const [wf] = await ctx.db.select().from(workflows).where(eq(workflows.id, orig.workflowId));
  if (!wf) throw notFound('Workflow');
  const version = opts.latest ? wf.version : orig.version;
  const def = await loadDefinition(ctx, wf.id, version);
  if (!def) throw badRequest(`Version ${version} no longer exists`);
  let copy: StepRow[] = [];
  const from = opts.fromStep?.trim() || null;
  if (from) {
    const idx = def.steps.findIndex((s) => s.id === from);
    if (idx < 0) throw badRequest(`"${from}" is not a top-level step of version ${version}`);
    const before = def.steps.slice(0, idx);
    const rows = await ctx.db.select().from(workflowSteps).where(eq(workflowSteps.runId, orig.id));
    const byPath = new Map(rows.map((r) => [r.path, r]));
    for (const s of before) {
      if (s.disabled) continue;
      const r = byPath.get(s.id);
      if (!r || !(r.status === 'succeeded' || r.status === 'skipped' || r.handled)) throw badRequest(`"${stepTitle(s)}" did not finish in run #${orig.number}, so the run cannot restart after it`);
    }
    copy = rows.filter((r) => before.some((s) => underTop(r.path, s.id)) && FINAL_STEP.has(r.status));
  }
  const run = await createRun(ctx, {
    workflow: wf,
    version,
    triggerKind: 'rerun',
    trigger: (orig.trigger ?? {}) as Record<string, unknown>,
    startedBy: by,
    alertId: orig.alertId,
    incidentId: orig.incidentId,
    rerunOf: orig.id,
    rerunFrom: from,
  });
  if (!run) throw new HttpError(500, 'Could not create the run');
  for (let i = 0; i < copy.length; i += 500) {
    await ctx.db.insert(workflowSteps).values(
      copy.slice(i, i + 500).map((r) => ({
        runId: run.id,
        path: r.path,
        stepId: r.stepId,
        kind: r.kind,
        action: r.action,
        name: r.name,
        status: r.status,
        attempt: r.attempt,
        input: r.input,
        output: r.output,
        state: r.state,
        error: r.error,
        handled: r.handled,
        logs: [...(r.logs ?? []), { at: new Date().toISOString(), level: 'info', message: `Copied from run #${orig.number}` }],
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        durationMs: r.durationMs,
      })),
    );
  }
  void kick(ctx, run.id);
  return run;
}

export interface Decider {
  id: string;
  name: string;
  role: string;
}

const ROLE_RANK: Record<string, number> = { viewer: 0, responder: 1, admin: 2, owner: 3 };

export function canDecide(a: Pick<ApprovalRow, 'approverIds' | 'status'>, user: Decider): boolean {
  if (a.status !== 'pending') return false;
  const rank = ROLE_RANK[user.role] ?? 0;
  if (a.approverIds?.length) return a.approverIds.includes(user.id) || rank >= ROLE_RANK.admin!;
  return rank >= ROLE_RANK.responder!;
}

/** Approves or rejects a pending approval, then resumes the run. */
export async function decideApproval(ctx: Ctx, id: string, decision: 'approve' | 'reject', comment: string, user: Decider): Promise<ApprovalRow> {
  const [a] = await ctx.db.select().from(workflowApprovals).where(eq(workflowApprovals.id, id));
  if (!a) throw notFound('Approval');
  if (a.status !== 'pending') throw conflict(`The approval was already ${a.status}`);
  if (!canDecide(a, user)) throw forbidden(a.approverIds?.length ? 'Only the listed approvers (or an admin) can decide' : 'Responders and above can decide');
  const now = new Date();
  const [row] = await ctx.db
    .update(workflowApprovals)
    .set({ status: decision === 'approve' ? 'approved' : 'rejected', decidedBy: user.id, decidedByName: user.name, comment: comment.slice(0, 2000), decidedAt: now })
    .where(and(eq(workflowApprovals.id, id), eq(workflowApprovals.status, 'pending')))
    .returning();
  if (!row) throw conflict('The approval was decided meanwhile');
  await nudgeRun(ctx, a.runId);
  return row;
}

/** Names of users, for approvals and run pages. */
export async function userNames(ctx: Ctx, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const list = await ctx.db.select({ id: users.id, name: users.name }).from(users).where(inArray(users.id, unique));
  return new Map(list.map((u) => [u.id, u.name]));
}
