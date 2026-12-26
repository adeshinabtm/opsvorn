// Checks of a commit or a deployment: which rules apply, what each of them found and how it ended.
import { and, desc, eq, gte, inArray, isNull, lt, sql, type SQL } from 'drizzle-orm';
import { devtoolsDeployments, qualityRules, qualityRuns, workflows } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage, notFound } from '../lib/util';
import { GATE_DEFAULTS, type GateRuleResult, type GateRun, type GateRunState, type GateStage, type GateSubject } from '../shared/quality';
import { writeChangeEvent } from '../telemetry/insights/events';
import { createRun, kick } from '../workflows/engine';
import { evaluateRule, monitorsOf, type RuleRow, type Verdict } from './evaluate';
import { matchingRules } from './rules';

export type RunRow = typeof qualityRuns.$inferSelect;

const MINUTE = 60_000;
/** Synthetic tests of a commit may still be running when CI asks. */
const BUILD_WAIT = 60 * MINUTE;
/** Deployments are watched when Opsvorn hears of them within this time. */
const FRESH = 20 * MINUTE;

export const presentRun = (ctx: Ctx, r: RunRow): GateRun => ({
  id: r.id,
  stage: r.stage,
  status: r.status,
  repo: r.repo,
  sha: r.sha,
  branch: r.branch,
  base: r.base,
  pr: r.pr,
  service: r.service,
  env: r.env,
  version: r.version,
  results: r.results,
  summary: r.summary,
  source: r.source,
  startedAt: r.startedAt.toISOString(),
  finishedAt: r.finishedAt?.toISOString() ?? null,
  watchUntil: r.watchUntil?.toISOString() ?? null,
  workflowRuns: r.workflowRuns,
  url: `${ctx.config.baseUrl}/quality/runs/${r.id}`,
});

/** Monitors that alert already when a deployment arrives aren't its fault. */
async function problemsBefore(ctx: Ctx, rules: RuleRow[], subject: GateSubject): Promise<GateRunState> {
  const state: GateRunState = {};
  for (const r of rules) {
    if (r.kind !== 'monitors') continue;
    const list = await monitorsOf(ctx, { ...GATE_DEFAULTS.monitors, ...(r.config as object) }, subject);
    state[r.id] = { alerting: list.filter((m) => m.alerting).map((m) => m.id) };
  }
  return state;
}

export interface StartInput {
  stage: GateStage;
  subject: GateSubject;
  source: GateRun['source'];
  deploymentId?: string;
}

export async function startRun(ctx: Ctx, input: StartInput, now = Date.now()): Promise<RunRow | null> {
  const rules = await matchingRules(ctx, input.stage, input.subject);
  const after = input.stage === 'deployment';
  const [row] = await ctx.db
    .insert(qualityRuns)
    .values({
      ...input.subject,
      stage: input.stage,
      source: input.source,
      deploymentId: input.deploymentId ?? null,
      state: after ? await problemsBefore(ctx, rules, input.subject) : {},
      startedAt: new Date(now),
      watchUntil: after && rules.length ? new Date(now + Math.max(...rules.map((r) => r.watchMinutes)) * MINUTE) : null,
    })
    .onConflictDoNothing()
    .returning();
  return row ? advanceRun(ctx, row, now) : null;
}

const subjectOf = (r: RunRow): GateSubject => ({ repo: r.repo, sha: r.sha, branch: r.branch, base: r.base, pr: r.pr, service: r.service, env: r.env, version: r.version });

function settle(rule: RuleRow, v: Verdict, over: boolean, watching: boolean): GateRuleResult['outcome'] {
  const fail = rule.blocking ? 'failed' : 'warning';
  if (v.outcome === 'failed') return fail;
  if (!over && (watching || v.outcome === 'waiting')) return 'waiting';
  if (v.outcome === 'passed') return 'passed';
  return rule.onNoData === 'fail' ? fail : 'no_data';
}

const names = (list: GateRuleResult[]) => list.map((r) => r.name).join(', ');

function summarize(results: GateRuleResult[]): string {
  const failed = results.filter((r) => r.outcome === 'failed');
  const warned = results.filter((r) => r.outcome === 'warning');
  if (failed.length) return `Failed: ${names(failed)}`;
  if (!results.length) return 'No rule applies here';
  const checked = results.filter((r) => r.outcome === 'passed').length;
  if (warned.length) return `Passed with ${warned.length === 1 ? 'a warning' : `${warned.length} warnings`}: ${names(warned)}`;
  if (!checked) return 'Passed: there was nothing to check yet';
  return checked === results.length ? (checked === 1 ? 'The rule passed' : checked === 2 ? 'Both rules passed' : `All ${checked} rules passed`) : `${checked} of ${results.length} rules passed, the others had nothing to check`;
}

/** Evaluates what is still open and ends the run when everything is known. */
export async function advanceRun(ctx: Ctx, row: RunRow, now = Date.now()): Promise<RunRow> {
  const subject = subjectOf(row);
  const rules = await matchingRules(ctx, row.stage, subject);
  const watching = row.stage === 'deployment';
  const before = new Map(row.results.map((r) => [r.ruleId, r]));
  const startedAt = row.startedAt.getTime();
  const results: GateRuleResult[] = [];
  for (const rule of rules) {
    const known = before.get(rule.id);
    if (known && known.outcome !== 'waiting') {
      results.push(known);
      continue;
    }
    let v: Verdict;
    try {
      v = await evaluateRule(ctx, rule, { subject, startedAt, now, known: row.state[rule.id] });
    } catch (err) {
      ctx.log.warn(`quality rule ${rule.id} could not be evaluated for ${row.id}: ${errorMessage(err)}`);
      v = { outcome: 'no_data', summary: 'Opsvorn could not evaluate this rule; its log has the reason', items: [], link: null };
    }
    const over = now >= startedAt + (watching ? rule.watchMinutes * MINUTE : BUILD_WAIT);
    results.push({ ruleId: rule.id, name: rule.name, kind: rule.kind, blocking: rule.blocking, ...v, outcome: settle(rule, v, over, watching) });
  }
  const failed = results.filter((r) => r.outcome === 'failed');
  const waiting = results.some((r) => r.outcome === 'waiting');
  // A deployment that failed needs an answer now; a build lists everything that is wrong with it.
  const done = !waiting || (watching && failed.length > 0);
  const [saved] = await ctx.db
    .update(qualityRuns)
    .set(done ? { results, status: failed.length ? 'failed' : 'passed', summary: summarize(results), finishedAt: new Date(now) } : { results })
    .where(and(eq(qualityRuns.id, row.id), eq(qualityRuns.status, 'running')))
    .returning();
  if (!saved) return loadRun(ctx, row.id);
  return done && failed.length ? react(ctx, saved, rules.filter((r) => failed.some((f) => f.ruleId === r.id))) : saved;
}

/** A failed deployment goes to the event timeline and starts the workflows of its rules. */
async function react(ctx: Ctx, row: RunRow, rules: RuleRow[]): Promise<RunRow> {
  if (row.stage !== 'deployment') return row;
  const run = presentRun(ctx, row);
  await writeChangeEvent(ctx, {
    ts: row.finishedAt!.getTime(),
    kind: 'custom',
    title: `Quality gate failed: ${[row.service, row.version].filter(Boolean).join(' ') || row.repo || 'deployment'}${row.env ? ` in ${row.env}` : ''}`,
    text: row.results.filter((r) => r.outcome === 'failed').map((r) => `${r.name}: ${[r.summary, ...r.items].join('\n- ')}`).join('\n\n'),
    service: row.service,
    env: row.env,
    version: row.version,
    source: 'quality-gates',
    alertType: 'error',
    url: run.url,
    dedupKey: `quality-gate:${row.id}`,
  });
  const started: RunRow['workflowRuns'] = [];
  for (const rule of rules) {
    if (!rule.workflowId) continue;
    const [workflow] = await ctx.db.select().from(workflows).where(eq(workflows.id, rule.workflowId));
    if (!workflow) continue;
    if (!workflow.enabled) {
      started.push({ workflowId: workflow.id, name: workflow.name, runId: null });
      continue;
    }
    const trigger = { event: 'manual', inputs: {}, gate: { ...run, rule: rule.name }, service: row.service ? { name: row.service } : null };
    const created = await createRun(ctx, { workflow, triggerKind: 'manual', triggerKey: `gate:${row.id}:${rule.id}`, trigger, startedBy: { id: null, name: `the quality gate "${rule.name}"` } });
    if (!created) continue;
    started.push({ workflowId: workflow.id, name: workflow.name, runId: created.id });
    void kick(ctx, created.id);
  }
  if (!started.length) return row;
  const [saved] = await ctx.db.update(qualityRuns).set({ workflowRuns: started }).where(eq(qualityRuns.id, row.id)).returning();
  return saved ?? row;
}

export async function loadRun(ctx: Pick<Ctx, 'db'>, id: string): Promise<RunRow> {
  const [row] = await ctx.db.select().from(qualityRuns).where(eq(qualityRuns.id, id)).limit(1);
  if (!row) throw notFound('Check');
  return row;
}

export async function listRuns(ctx: Ctx, q: { stage?: GateStage; status?: GateRun['status']; repo?: string; service?: string; before?: Date; limit: number }) {
  const conds: Array<SQL | undefined> = [
    q.stage && eq(qualityRuns.stage, q.stage),
    q.status && eq(qualityRuns.status, q.status),
    q.repo ? eq(qualityRuns.repo, q.repo) : undefined,
    q.service ? eq(qualityRuns.service, q.service) : undefined,
    q.before && lt(qualityRuns.startedAt, q.before),
  ];
  const list = await ctx.db.select().from(qualityRuns).where(and(...conds)).orderBy(desc(qualityRuns.startedAt)).limit(q.limit);
  return list.map((r) => presentRun(ctx, r));
}

export async function cancelRun(ctx: Ctx, id: string): Promise<RunRow> {
  const [row] = await ctx.db
    .update(qualityRuns)
    .set({ status: 'cancelled', summary: 'Cancelled', finishedAt: new Date() })
    .where(and(eq(qualityRuns.id, id), eq(qualityRuns.status, 'running')))
    .returning();
  return row ?? loadRun(ctx, id);
}

export async function advanceOpenRuns(ctx: Ctx, now = Date.now()): Promise<number> {
  const open = await ctx.db.select().from(qualityRuns).where(eq(qualityRuns.status, 'running')).orderBy(qualityRuns.startedAt).limit(200);
  for (const r of open) await advanceRun(ctx, r, now);
  return open.length;
}

/** Starts watching the deployments that just finished and that a rule applies to. */
export async function watchDeployments(ctx: Ctx, now = Date.now()): Promise<number> {
  const [any] = await ctx.db
    .select({ id: qualityRules.id })
    .from(qualityRules)
    .where(and(eq(qualityRules.stage, 'deployment'), eq(qualityRules.enabled, true)))
    .limit(1);
  if (!any) return 0;
  const D = devtoolsDeployments;
  const list = await ctx.db
    .select({ d: D })
    .from(D)
    .leftJoin(qualityRuns, eq(qualityRuns.deploymentId, D.id))
    .where(and(eq(D.status, 'success'), gte(D.statusAt, new Date(now - FRESH)), isNull(qualityRuns.id)))
    .orderBy(D.statusAt)
    .limit(100);
  let started = 0;
  for (const { d } of list) {
    const [previous] = d.previousId ? await ctx.db.select({ sha: D.sha }).from(D).where(eq(D.id, d.previousId)) : [];
    const subject: GateSubject = { repo: d.repo, sha: d.sha, branch: d.ref?.replace(/^refs\/(heads|tags)\//, '') ?? null, base: previous?.sha ?? null, pr: null, service: d.service, env: d.env, version: d.version };
    if (!(await matchingRules(ctx, 'deployment', subject)).length) continue;
    if (await startRun(ctx, { stage: 'deployment', subject, source: 'automatic', deploymentId: d.id }, now)) started++;
  }
  return started;
}

export async function cleanRuns(ctx: Pick<Ctx, 'db'>, now = Date.now()): Promise<void> {
  await ctx.db.delete(qualityRuns).where(and(lt(qualityRuns.startedAt, new Date(now - 400 * 86_400_000)), inArray(qualityRuns.status, ['passed', 'failed', 'cancelled'])));
}
