// API shapes of workflows, runs, steps and approvals.
import { and, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import { workflowApprovals, workflowRuns, workflows } from '../db/schema';
import type { Ctx } from '../engine/context';
import { allSteps, type ApprovalRecord, type RunDetail, type RunStepRecord, type RunSummary, type StepLog, type WorkflowDefinition, type WorkflowDetail, type WorkflowSummary } from '../shared/workflows';
import { canDecide, userNames, type ApprovalRow, type Decider, type RunRow, type StepRow, type WorkflowRow } from './engine';

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const DAY_MS = 86_400_000;

export const webhookUrl = (ctx: Ctx, token: string) => `${ctx.config.baseUrl}/workflows/hooks/${token}`;

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v);
}

const pick = (o: unknown, ...keys: string[]): string => str(keys.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o));

/** One line describing what started a run. */
export function triggerLabel(run: Pick<RunRow, 'triggerKind' | 'trigger' | 'startedByName'>, rerunNumber?: number | null): string {
  const t = run.trigger ?? {};
  const event = pick(t, 'event');
  switch (run.triggerKind) {
    case 'alert': {
      const summary = pick(t, 'alert', 'summary');
      return `Alert #${pick(t, 'alert', 'id')} ${event || 'created'}${summary ? `: ${summary}` : ''}`;
    }
    case 'incident': {
      const title = pick(t, 'incident', 'title');
      return `${pick(t, 'incident', 'key') || 'Incident'} ${event || 'declared'}${title ? `: ${title}` : ''}`;
    }
    case 'monitor':
      return `${pick(t, 'monitor', 'name') || 'Monitor'} is ${pick(t, 'monitor', 'status') || event}`;
    case 'schedule': {
      const tz = pick(t, 'timezone');
      return `Schedule ${pick(t, 'cron')}${tz && tz !== 'UTC' ? ` (${tz})` : ''}`;
    }
    case 'webhook':
      return 'Webhook delivery';
    case 'rerun':
      return `Re-run${rerunNumber ? ` of #${rerunNumber}` : ''}${run.startedByName ? ` by ${run.startedByName}` : ''}`;
    default: {
      const alertId = pick(t, 'alert', 'id');
      const key = pick(t, 'incident', 'key');
      const on = alertId ? ` on alert #${alertId}` : key ? ` on ${key}` : '';
      return `Manual${run.startedByName ? ` by ${run.startedByName}` : ''}${on}`;
    }
  }
}

export function presentRun(run: RunRow, workflowName: string, pendingApprovals = 0, rerunNumber?: number | null): RunSummary {
  const durationMs = run.startedAt && run.finishedAt ? Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime()) : null;
  return {
    id: run.id,
    number: run.number,
    workflowId: run.workflowId,
    workflowName,
    version: run.version,
    status: run.status as RunSummary['status'],
    triggerKind: run.triggerKind as RunSummary['triggerKind'],
    triggerLabel: triggerLabel(run, rerunNumber),
    startedBy: run.startedByName,
    error: run.error,
    alertId: run.alertId,
    incidentId: run.incidentId,
    rerunOf: run.rerunOf,
    createdAt: run.createdAt.toISOString(),
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    durationMs,
    pendingApprovals,
  };
}

/** Run summaries with workflow names and pending approval counts. */
export async function presentRuns(ctx: Ctx, runs: RunRow[], names: Map<string, string>): Promise<RunSummary[]> {
  if (!runs.length) return [];
  const ids = runs.map((r) => r.id);
  const pending = await ctx.db
    .select({ runId: workflowApprovals.runId, n: sql<number>`count(*)::int` })
    .from(workflowApprovals)
    .where(and(inArray(workflowApprovals.runId, ids), eq(workflowApprovals.status, 'pending')))
    .groupBy(workflowApprovals.runId);
  const counts = new Map(pending.map((p) => [p.runId, Number(p.n)]));
  const origIds = [...new Set(runs.map((r) => r.rerunOf).filter((x): x is string => !!x))];
  const origs = origIds.length ? await ctx.db.select({ id: workflowRuns.id, number: workflowRuns.number }).from(workflowRuns).where(inArray(workflowRuns.id, origIds)) : [];
  const numbers = new Map(origs.map((o) => [o.id, o.number]));
  return runs.map((r) => presentRun(r, names.get(r.workflowId) ?? 'Deleted workflow', counts.get(r.id) ?? 0, r.rerunOf ? (numbers.get(r.rerunOf) ?? null) : null));
}

export function presentStep(row: StepRow): RunStepRecord {
  return {
    path: row.path,
    stepId: row.stepId,
    kind: row.kind as RunStepRecord['kind'],
    action: row.action,
    name: row.name,
    status: row.status as RunStepRecord['status'],
    attempt: row.attempt,
    input: row.input ?? null,
    output: row.output ?? null,
    error: row.error,
    handled: row.handled,
    logs: (row.logs ?? []) as StepLog[],
    wakeAt: iso(row.wakeAt),
    startedAt: iso(row.startedAt),
    finishedAt: iso(row.finishedAt),
    durationMs: row.durationMs,
  };
}

export async function presentApprovals(ctx: Ctx, rows: ApprovalRow[], viewer: Decider): Promise<ApprovalRecord[]> {
  if (!rows.length) return [];
  const runIds = [...new Set(rows.map((a) => a.runId))];
  const runs = await ctx.db.select({ id: workflowRuns.id, number: workflowRuns.number }).from(workflowRuns).where(inArray(workflowRuns.id, runIds));
  const runNumbers = new Map(runs.map((r) => [r.id, r.number]));
  const wfIds = [...new Set(rows.map((a) => a.workflowId))];
  const wfNames = await workflowNames(ctx, wfIds);
  const names = await userNames(ctx, rows.flatMap((a) => a.approverIds ?? []));
  return rows.map((a) => ({
    id: a.id,
    runId: a.runId,
    runNumber: runNumbers.get(a.runId) ?? 0,
    workflowId: a.workflowId,
    workflowName: wfNames.get(a.workflowId) ?? 'Deleted workflow',
    path: a.path,
    stepId: a.stepId,
    title: a.title,
    message: a.message,
    approverIds: a.approverIds ?? [],
    approvers: (a.approverIds ?? []).map((id) => ({ id, name: names.get(id) ?? 'Unknown user' })),
    status: a.status as ApprovalRecord['status'],
    decidedBy: a.decidedByName,
    comment: a.comment,
    decidedAt: iso(a.decidedAt),
    expiresAt: iso(a.expiresAt),
    onTimeout: a.onTimeout === 'approve' ? 'approve' : 'reject',
    createdAt: a.createdAt.toISOString(),
    canDecide: canDecide(a, viewer),
  }));
}

export async function workflowNames(ctx: Ctx, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (!unique.length) return new Map();
  const list = await ctx.db.select({ id: workflows.id, name: workflows.name }).from(workflows).where(inArray(workflows.id, unique));
  return new Map(list.map((w) => [w.id, w.name]));
}

interface RunStats {
  lastRun: WorkflowSummary['lastRun'];
  runsPerDay: number[];
  stats: WorkflowSummary['stats'];
}

async function runStats(ctx: Ctx, ids: string[]): Promise<Map<string, RunStats>> {
  const out = new Map<string, RunStats>();
  for (const id of ids) out.set(id, { lastRun: null, runsPerDay: new Array(14).fill(0), stats: { runs7d: 0, succeeded7d: 0, failed7d: 0, active: 0 } });
  if (!ids.length) return out;
  const today = Math.floor(Date.now() / DAY_MS);
  const since = new Date((today - 13) * DAY_MS);
  const week = new Date(Date.now() - 7 * DAY_MS);
  const recent = await ctx.db
    .select({ workflowId: workflowRuns.workflowId, status: workflowRuns.status, createdAt: workflowRuns.createdAt })
    .from(workflowRuns)
    .where(and(inArray(workflowRuns.workflowId, ids), gte(workflowRuns.createdAt, since)));
  for (const r of recent) {
    const s = out.get(r.workflowId)!;
    const day = Math.floor(r.createdAt.getTime() / DAY_MS) - (today - 13);
    if (day >= 0 && day < 14) s.runsPerDay[day]!++;
    if (r.createdAt >= week) {
      s.stats.runs7d++;
      if (r.status === 'succeeded') s.stats.succeeded7d++;
      if (r.status === 'failed') s.stats.failed7d++;
    }
  }
  const active = await ctx.db
    .select({ workflowId: workflowRuns.workflowId, n: sql<number>`count(*)::int` })
    .from(workflowRuns)
    .where(and(inArray(workflowRuns.workflowId, ids), inArray(workflowRuns.status, ['queued', 'running', 'waiting'])))
    .groupBy(workflowRuns.workflowId);
  for (const a of active) out.get(a.workflowId)!.stats.active = Number(a.n);
  for (const id of ids) {
    const [last] = await ctx.db
      .select({ id: workflowRuns.id, number: workflowRuns.number, status: workflowRuns.status, createdAt: workflowRuns.createdAt, finishedAt: workflowRuns.finishedAt })
      .from(workflowRuns)
      .where(eq(workflowRuns.workflowId, id))
      .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.number))
      .limit(1);
    if (last) out.get(id)!.lastRun = { id: last.id, number: last.number, status: last.status as RunSummary['status'], createdAt: last.createdAt.toISOString(), finishedAt: iso(last.finishedAt) };
  }
  return out;
}

export async function presentWorkflows(ctx: Ctx, rows: WorkflowRow[]): Promise<WorkflowSummary[]> {
  const stats = await runStats(
    ctx,
    rows.map((w) => w.id),
  );
  const names = await userNames(
    ctx,
    rows.map((w) => w.createdBy).filter((x): x is string => !!x),
  );
  return rows.map((w) => {
    const def = w.definition as WorkflowDefinition;
    const s = stats.get(w.id)!;
    return {
      id: w.id,
      name: w.name,
      description: w.description,
      team: w.team,
      tags: w.tags ?? [],
      enabled: w.enabled,
      runbook: w.runbook,
      version: w.version,
      trigger: def.trigger,
      stepCount: allSteps(def).length,
      lastRun: s.lastRun,
      runsPerDay: s.runsPerDay,
      stats: s.stats,
      updatedAt: w.updatedAt.toISOString(),
      createdAt: w.createdAt.toISOString(),
      createdBy: w.createdBy ? (names.get(w.createdBy) ?? null) : null,
    };
  });
}

export async function presentWorkflow(ctx: Ctx, w: WorkflowRow): Promise<WorkflowDetail> {
  const [summary] = await presentWorkflows(ctx, [w]);
  const updatedBy = w.updatedBy ? ((await userNames(ctx, [w.updatedBy])).get(w.updatedBy) ?? null) : null;
  return {
    ...summary!,
    definition: w.definition as WorkflowDefinition,
    webhook: w.webhookToken ? { url: webhookUrl(ctx, w.webhookToken), hasSecret: !!w.webhookSecret } : null,
    nextRunAt: iso(w.nextRunAt),
    updatedBy,
  };
}

export function presentRunDetail(summary: RunSummary, run: RunRow, def: WorkflowDefinition, steps: StepRow[], approvals: ApprovalRecord[]): RunDetail {
  return {
    ...summary,
    trigger: (run.trigger ?? {}) as Record<string, unknown>,
    definition: def,
    steps: steps.map(presentStep),
    approvals,
    rerunFrom: run.rerunFrom,
  };
}
