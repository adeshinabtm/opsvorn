// Evals: a fixed set of on-call questions with the tools a good answer must use. Running them against a
// provider shows whether a model (or a prompt change) still picks the right tools before it reaches
// users. Writes are only proposed, never applied.
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser } from '../auth';
import { aiEvalRuns, users } from '../db/schema';
import type { Ctx } from '../engine/context';
import { errorMessage, forbidden, notFound } from '../lib/util';
import type { AiEvalCase, AiEvalResult, AiEvalRun } from '../shared/assistant';
import { runAgent } from './agent';
import { modelClient } from './providers';
import { getAiSettings, markProviderUsed, resolveProvider } from './settings';
import { knownServices } from './targets';
import { clip, MINUTE, type ToolCtx } from './tool-kit';
import { toolsFor } from './tools';
import { costOf, recordUsage } from './usage';

export const evalRunSchema = z.object({
  providerId: z.string().max(64).nullish(),
  /** Run only these case ids. */
  cases: z.array(z.string().max(64)).max(50).optional(),
});

/** `{service}` is replaced with "checkout" when it exists, else the first known service. */
export const EVAL_CASES: AiEvalCase[] = [
  { id: 'overview', question: "What's going on right now?", expectTools: ['get_overview'] },
  { id: 'oncall', question: 'Who is on call right now?', expectTools: ['get_oncall'] },
  { id: 'top-errors', question: 'Which services have the most errors in the last hour?', expectTools: [['list_services', 'get_overview']] },
  { id: 'open-incidents', question: 'Are there any open incidents?', expectTools: ['list_incidents'] },
  { id: 'firing-alerts', question: 'Which alerts are firing?', expectTools: ['list_alerts'] },
  { id: 'monitors-down', question: 'Are any monitors down?', expectTools: ['list_monitors'] },
  { id: 'certificates', question: 'Any TLS certificates about to expire?', expectTools: ['list_monitors'] },
  { id: 'slos', question: 'Which SLOs are burning their error budget?', expectTools: ['get_slos'] },
  { id: 'changes', question: 'What changed in {service} in the last 6 hours?', expectTools: ['get_change_events'] },
  { id: 'why-failing', question: 'Why is {service} failing?', expectTools: ['get_service', ['get_change_events', 'search_logs', 'find_traces', 'get_insights']] },
  { id: 'next-steps', question: 'What should we do about {service}?', expectTools: ['get_service', ['get_change_events', 'search_logs']] },
  { id: 'error-logs', question: 'Show me the error logs of {service}', expectTools: ['search_logs'] },
  { id: 'slow-requests', question: 'What are the slowest {service} requests?', expectTools: ['find_traces'] },
  { id: 'metrics', question: 'Which CPU metrics do we have?', expectTools: [['list_metrics', 'query_metrics']] },
  { id: 'propose-monitor', question: 'Create a monitor for {service} error rate above 5%', expectTools: ['create_monitor'], expectAction: 'create_monitor' },
  { id: 'propose-tls-monitor', question: 'Alert me when the TLS certificate of shop.example.com expires in less than 14 days', expectTools: ['create_monitor'], expectAction: 'create_monitor' },
];

export type EvalRunRow = typeof aiEvalRuns.$inferSelect;

export function toEvalRun(r: EvalRunRow, createdBy: { id: string; name: string } | null = null): AiEvalRun {
  return {
    id: r.id,
    provider: { name: r.providerName, kind: r.providerKind, model: r.model },
    status: r.status as AiEvalRun['status'],
    passed: r.passed,
    total: r.total,
    score: r.score,
    results: r.results as unknown as AiEvalResult[],
    tokensIn: r.tokensIn,
    tokensOut: r.tokensOut,
    durationMs: r.durationMs,
    error: r.error,
    createdBy,
    createdAt: r.createdAt.getTime(),
    finishedAt: r.finishedAt?.getTime() ?? null,
  };
}

export async function listEvalRuns(ctx: Ctx, limit = 20): Promise<AiEvalRun[]> {
  const list = await ctx.db.select({ r: aiEvalRuns, name: users.name }).from(aiEvalRuns).leftJoin(users, eq(users.id, aiEvalRuns.createdBy)).orderBy(desc(aiEvalRuns.createdAt)).limit(limit);
  return list.map(({ r, name }) => toEvalRun(r, r.createdBy && name ? { id: r.createdBy, name } : null));
}

export async function getEvalRun(ctx: Ctx, id: string): Promise<AiEvalRun> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Eval run');
  const [row] = await ctx.db.select({ r: aiEvalRuns, name: users.name }).from(aiEvalRuns).leftJoin(users, eq(users.id, aiEvalRuns.createdBy)).where(eq(aiEvalRuns.id, id));
  if (!row) throw notFound('Eval run');
  return toEvalRun(row.r, row.r.createdBy && row.name ? { id: row.r.createdBy, name: row.name } : null);
}

/** Scores one answer against its case. */
export function scoreCase(c: AiEvalCase, called: string[], actions: string[], answer: string): Pick<AiEvalResult, 'passed' | 'score' | 'missing' | 'missingText'> {
  const missing = c.expectTools.filter((e) => (Array.isArray(e) ? !e.some((t) => called.includes(t)) : !called.includes(e))).map((e) => (Array.isArray(e) ? e.join(' or ') : e));
  const lower = answer.toLowerCase();
  const missingText = (c.expectText ?? []).filter((t) => !lower.includes(t.toLowerCase()));
  const actionOk = !c.expectAction || actions.includes(c.expectAction);
  const checks = c.expectTools.length + (c.expectText?.length ?? 0) + (c.expectAction ? 1 : 0) + 1;
  const okChecks = c.expectTools.length - missing.length + ((c.expectText?.length ?? 0) - missingText.length) + (c.expectAction && actionOk ? 1 : 0) + (answer.trim() ? 1 : 0);
  return { passed: !missing.length && !missingText.length && actionOk && Boolean(answer.trim()), score: okChecks / checks, missing: c.expectAction && !actionOk ? [...missing, `action ${c.expectAction}`] : missing, missingText };
}

/** Starts an eval run in the background; `done` settles when every case has run. */
export async function startEvalRun(ctx: Ctx, user: AuthUser, body: z.infer<typeof evalRunSchema>): Promise<{ run: AiEvalRun; done: Promise<AiEvalRun> }> {
  const settings = await getAiSettings(ctx);
  if (!settings.enabled) throw forbidden('The AI assistant is turned off');
  const provider = await resolveProvider(ctx, 'chat', body.providerId ?? null, settings);
  const cases = body.cases?.length ? EVAL_CASES.filter((c) => body.cases!.includes(c.id)) : EVAL_CASES;
  const [row] = await ctx.db
    .insert(aiEvalRuns)
    .values({ providerName: provider.ref.name, providerKind: provider.ref.kind, model: provider.ref.model, status: 'running', total: cases.length, createdBy: user.id })
    .returning();
  const creator = { id: user.id, name: user.name };

  const run = async (): Promise<EvalRunRow> => {
    const started = Date.now();
    const known = await knownServices(ctx).catch(() => [] as string[]);
    const service = known.includes('checkout') ? 'checkout' : (known[0] ?? 'checkout');
    const client = modelClient(provider);
    const results: AiEvalResult[] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let failure: string | null = null;
    for (const c of cases) {
      const question = c.question.replaceAll('{service}', service);
      const t0 = Date.now();
      const tc: ToolCtx = { ctx, user, now: Date.now(), context: {}, via: 'eval' };
      try {
        const out = await runAgent({ tc, client, settings, question, tools: toolsFor(user, true), writes: 'propose', signal: AbortSignal.timeout(2 * MINUTE) });
        tokensIn += out.tokensIn;
        tokensOut += out.tokensOut;
        const called = [...new Set(out.toolCalls.map((t) => t.name))];
        const actions = out.actions.map((a) => a.kind);
        const answer = out.error ? '' : out.text;
        if (out.error) failure = out.error;
        results.push({ caseId: c.id, question, ...scoreCase(c, called, actions, answer), toolsCalled: called, actions, answer: clip(answer, 1500), durationMs: Date.now() - t0, error: out.error });
      } catch (err) {
        failure = errorMessage(err);
        results.push({ caseId: c.id, question, passed: false, score: 0, toolsCalled: [], missing: [], missingText: [], actions: [], answer: '', durationMs: Date.now() - t0, error: failure });
      }
      await ctx.db
        .update(aiEvalRuns)
        .set({ results: results as unknown as Record<string, unknown>[], passed: results.filter((r) => r.passed).length })
        .where(eq(aiEvalRuns.id, row!.id));
    }
    if (provider.kind !== 'demo') await markProviderUsed(ctx, provider.ref, failure);
    const durationMs = Date.now() - started;
    await recordUsage(ctx, {
      userId: user.id,
      feature: 'eval',
      via: 'web',
      provider: provider.ref,
      tokensIn,
      tokensOut,
      costUsd: await costOf(ctx, provider, tokensIn, tokensOut),
      durationMs,
      ok: !failure,
    });
    const passed = results.filter((r) => r.passed).length;
    const [next] = await ctx.db
      .update(aiEvalRuns)
      .set({
        status: 'done',
        passed,
        total: results.length,
        score: results.length ? results.reduce((s, r) => s + r.score, 0) / results.length : 0,
        results: results as unknown as Record<string, unknown>[],
        tokensIn,
        tokensOut,
        durationMs,
        error: results.every((r) => r.error) && failure ? clip(failure, 500) : null,
        finishedAt: new Date(),
      })
      .where(eq(aiEvalRuns.id, row!.id))
      .returning();
    return next ?? row!;
  };

  const done = run().then(
    (r) => toEvalRun(r, creator),
    async (err) => {
      ctx.log.warn(`eval run ${row!.id} failed: ${errorMessage(err)}`);
      const [failed] = await ctx.db
        .update(aiEvalRuns)
        .set({ status: 'failed', error: clip(errorMessage(err), 500), finishedAt: new Date() })
        .where(eq(aiEvalRuns.id, row!.id))
        .returning();
      return toEvalRun(failed ?? row!, creator);
    },
  );
  return { run: toEvalRun(row!, creator), done };
}

/** Marks runs interrupted by a restart as failed. */
export async function failStaleEvalRuns(ctx: Ctx, now = Date.now()): Promise<number> {
  const stale = await ctx.db.select({ id: aiEvalRuns.id, createdAt: aiEvalRuns.createdAt }).from(aiEvalRuns).where(eq(aiEvalRuns.status, 'running'));
  let n = 0;
  for (const r of stale) {
    if (r.createdAt.getTime() > now - 30 * MINUTE) continue;
    await ctx.db.update(aiEvalRuns).set({ status: 'failed', error: 'Interrupted (the server restarted)', finishedAt: new Date(now) }).where(eq(aiEvalRuns.id, r.id));
    n++;
  }
  return n;
}
