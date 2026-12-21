import { and, desc, eq, inArray, lt, lte, ne, notInArray, sql } from 'drizzle-orm';
import { gitopsPlans } from '../db/schema';
import type { Ctx } from '../engine/context';
import { conflict, notFound } from '../lib/util';
import { applyDocuments, computePlan, type ParsedInput, type PlanOptions, type Scope } from './engine';
import type { KindIO } from './io';
import { sealJson, unsealJson } from './secrets';
import type { ApplyItem, PlanChange, PlanIssue, PlanResult, PlanStatus, ResourceDocument, SourcedDocument } from './types';

export type PlanRow = typeof gitopsPlans.$inferSelect;

/** Where a run came from and which commit it describes. */
export interface RunMeta {
  /** cli | ui | api | webhook | poll | manual | drift | import */
  trigger: string;
  commit?: string | null;
  commitMessage?: string | null;
  commitAuthor?: string | null;
  ref?: string | null;
}

interface StoredDocs {
  v: 1;
  docs: Array<{ doc: ResourceDocument; file?: string; index: number }>;
  env?: Record<string, string>;
  takeOver?: boolean;
}

/** API view of a stored plan (documents are never returned; they can hold literal secrets). */
export function planView(row: PlanRow) {
  const { documents, ...rest } = row;
  return { ...rest, hasDocuments: !!documents };
}
export type PlanView = ReturnType<typeof planView>;

export const hasWork = (r: Pick<PlanResult, 'changes'>) => r.changes.some((c) => c.action !== 'noop' || c.adopt || c.renamedFrom || c.takeOver);

/** A newer plan for a Git source replaces its older unapplied plans. */
async function supersede(ctx: Ctx, sourceId: string | null, exceptId: string) {
  if (!sourceId) return;
  await ctx.db
    .update(gitopsPlans)
    .set({ status: 'superseded' })
    .where(and(eq(gitopsPlans.sourceId, sourceId), inArray(gitopsPlans.status, ['planned', 'pending_approval']), ne(gitopsPlans.id, exceptId)));
}

async function insertPlan(
  ctx: Ctx,
  scope: Scope,
  meta: RunMeta,
  input: ParsedInput,
  opts: PlanOptions,
  result: PlanResult,
  status: PlanStatus,
  extra: { results?: ApplyItem[]; error?: string | null; applied?: boolean } = {},
): Promise<PlanRow> {
  const stored: StoredDocs = {
    v: 1,
    docs: input.docs.map((d) => ({ doc: d.doc, file: d.file, index: d.index })),
    ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}),
    ...(opts.takeOver ? { takeOver: true } : {}),
  };
  const now = new Date();
  const [row] = await ctx.db
    .insert(gitopsPlans)
    .values({
      sourceId: scope.sourceId,
      origin: scope.origin,
      status,
      trigger: meta.trigger,
      commit: meta.commit ?? scope.commit ?? null,
      commitMessage: meta.commitMessage ?? null,
      commitAuthor: meta.commitAuthor ?? null,
      ref: meta.ref ?? null,
      prune: result.prune,
      pruneKinds: result.pruneKinds,
      summary: { ...result.summary },
      documents: sealJson(ctx, stored),
      changes: result.changes as unknown as Record<string, unknown>[],
      errors: result.errors as unknown as Record<string, unknown>[],
      warnings: result.warnings as unknown as Record<string, unknown>[],
      results: (extra.results ?? []) as unknown as Record<string, unknown>[],
      error: extra.error ?? null,
      createdBy: scope.userId,
      appliedBy: extra.applied ? scope.userId : null,
      createdAt: now,
      appliedAt: extra.applied ? now : null,
    })
    .returning();
  return row!;
}

/** Plans documents and stores the plan so it can be reviewed and applied later. */
export async function planAndStore(ctx: Ctx, io: KindIO, input: ParsedInput, scope: Scope, opts: PlanOptions, meta: RunMeta, { approval = false } = {}): Promise<PlanRow> {
  const run = await computePlan(ctx, io, input, scope, opts);
  const r = run.result;
  const status: PlanStatus = r.errors.length ? 'invalid' : !hasWork(r) ? 'noop' : approval ? 'pending_approval' : 'planned';
  const row = await insertPlan(ctx, scope, meta, input, opts, r, status);
  if (status === 'pending_approval' || status === 'planned') await supersede(ctx, scope.sourceId, row.id);
  return row;
}

/** Plans and applies documents in one step, storing the run in the history. */
export async function applyAndStore(ctx: Ctx, io: KindIO, input: ParsedInput, scope: Scope, opts: PlanOptions, meta: RunMeta): Promise<PlanRow> {
  const out = await applyDocuments(ctx, io, input, scope, opts);
  const { status, results, ...result } = out;
  const failures = results.filter((r) => !r.ok);
  const row = await insertPlan(ctx, scope, meta, input, opts, result, status, {
    results,
    applied: status !== 'invalid',
    error: failures.length ? failures.map((f) => `${f.kind}/${f.name}: ${f.error ?? f.skipped}`).join('; ') : null,
  });
  if (scope.sourceId && status !== 'invalid') await supersede(ctx, scope.sourceId, row.id);
  return row;
}

/** Records a sync that failed before a plan could be made (fetch errors, crashes). */
export async function recordFailedSync(ctx: Ctx, scope: Pick<Scope, 'sourceId' | 'origin' | 'userId'> & { commit?: string | null }, meta: RunMeta, error: string): Promise<PlanRow> {
  const [row] = await ctx.db
    .insert(gitopsPlans)
    .values({
      sourceId: scope.sourceId,
      origin: scope.origin,
      status: 'failed',
      trigger: meta.trigger,
      commit: meta.commit ?? scope.commit ?? null,
      commitMessage: meta.commitMessage ?? null,
      commitAuthor: meta.commitAuthor ?? null,
      ref: meta.ref ?? null,
      summary: {},
      error: error.slice(0, 4000),
      createdBy: scope.userId,
    })
    .returning();
  return row!;
}

/** The documents a stored plan was made from. */
export function storedInput(ctx: Ctx, row: PlanRow): { input: ParsedInput; env?: Record<string, string>; takeOver?: boolean } {
  const stored = unsealJson<StoredDocs | null>(ctx, row.documents, null);
  const docs: SourcedDocument[] = (stored?.docs ?? []).map((d) => ({ doc: d.doc, file: d.file, index: d.index }));
  return { input: { docs }, env: stored?.env, takeOver: stored?.takeOver };
}

export async function getPlan(ctx: Ctx, id: string): Promise<PlanRow> {
  const [row] = await ctx.db.select().from(gitopsPlans).where(eq(gitopsPlans.id, id));
  if (!row) throw notFound('Plan');
  return row;
}

/** Applies a stored plan; only changes that are still exactly as planned are applied. */
export async function applyStoredPlan(ctx: Ctx, io: KindIO, row: PlanRow, scope: Omit<Scope, 'sourceId' | 'origin' | 'commit'>): Promise<PlanRow> {
  if (row.status !== 'planned' && row.status !== 'pending_approval') throw conflict(`This plan is ${row.status.replace('_', ' ')} and cannot be applied`);
  const claimed = await ctx.db
    .update(gitopsPlans)
    .set({ status: 'applying', appliedAt: new Date() })
    .where(and(eq(gitopsPlans.id, row.id), inArray(gitopsPlans.status, ['planned', 'pending_approval'])))
    .returning({ id: gitopsPlans.id });
  if (!claimed.length) throw conflict('This plan is already being applied');
  const { input, env, takeOver } = storedInput(ctx, row);
  const full: Scope = { ...scope, sourceId: row.sourceId, origin: row.origin, commit: row.commit };
  try {
    const out = await applyDocuments(ctx, io, input, full, { prune: row.prune, pruneKinds: row.pruneKinds, env, takeOver }, row.changes as unknown as PlanChange[]);
    const failures = out.results.filter((r) => !r.ok);
    const status: PlanStatus = out.status === 'invalid' ? 'failed' : out.status;
    const [updated] = await ctx.db
      .update(gitopsPlans)
      .set({
        status,
        results: out.results as unknown as Record<string, unknown>[],
        errors: out.errors as unknown as Record<string, unknown>[],
        error: out.status === 'invalid' ? out.errors.map((e) => e.message).join('; ') : failures.length ? failures.map((f) => `${f.kind}/${f.name}: ${f.error ?? f.skipped}`).join('; ') : null,
        appliedBy: scope.userId,
        appliedAt: new Date(),
      })
      .where(eq(gitopsPlans.id, row.id))
      .returning();
    return updated!;
  } catch (err) {
    await ctx.db
      .update(gitopsPlans)
      .set({ status: 'failed', error: err instanceof Error ? err.message : String(err), appliedBy: scope.userId, appliedAt: new Date() })
      .where(eq(gitopsPlans.id, row.id));
    throw err;
  }
}

/** Plans left `applying` by a process that died mid-apply are marked failed (the claim stamps `appliedAt`). */
export async function failStaleApplying(ctx: Ctx, olderThanMs = 3_600_000): Promise<number> {
  const rows = await ctx.db
    .update(gitopsPlans)
    .set({ status: 'failed', error: 'The apply was interrupted (the server stopped before it finished)' })
    .where(and(eq(gitopsPlans.status, 'applying'), lt(gitopsPlans.appliedAt, new Date(Date.now() - olderThanMs))))
    .returning({ id: gitopsPlans.id });
  return rows.length;
}

export async function discardPlan(ctx: Ctx, row: PlanRow): Promise<PlanRow> {
  if (row.status !== 'planned' && row.status !== 'pending_approval') throw conflict(`This plan is ${row.status.replace('_', ' ')}`);
  const [updated] = await ctx.db.update(gitopsPlans).set({ status: 'discarded' }).where(eq(gitopsPlans.id, row.id)).returning();
  return updated!;
}

export async function listPlans(ctx: Ctx, opts: { sourceId?: string | null; limit: number; before?: Date | null; statuses?: string[] }) {
  const where = [];
  if (opts.sourceId === null) where.push(sql`${gitopsPlans.sourceId} is null`);
  else if (opts.sourceId) where.push(eq(gitopsPlans.sourceId, opts.sourceId));
  if (opts.before) where.push(lt(gitopsPlans.createdAt, opts.before));
  if (opts.statuses?.length) where.push(inArray(gitopsPlans.status, opts.statuses));
  const rows = await ctx.db
    .select()
    .from(gitopsPlans)
    .where(where.length ? and(...where) : undefined)
    .orderBy(desc(gitopsPlans.createdAt))
    .limit(opts.limit);
  return rows.map(planView);
}

/** The documents of the most recent successful apply for a source (used to revert drift). */
export async function lastAppliedPlan(ctx: Ctx, sourceId: string): Promise<PlanRow | null> {
  const [row] = await ctx.db
    .select()
    .from(gitopsPlans)
    .where(and(eq(gitopsPlans.sourceId, sourceId), inArray(gitopsPlans.status, ['applied', 'noop', 'partial'])))
    .orderBy(desc(gitopsPlans.createdAt))
    .limit(1);
  return row ?? null;
}

/** Keeps the history bounded: plans older than `days` go, except the latest successful one per source. */
export async function prunePlans(ctx: Ctx, days = 30, keep = 2000) {
  const cutoff = new Date(Date.now() - days * 86_400_000);
  const keepIds = new Set<string>();
  const sources = await ctx.db.selectDistinct({ sourceId: gitopsPlans.sourceId }).from(gitopsPlans);
  for (const { sourceId } of sources) {
    if (!sourceId) continue;
    const row = await lastAppliedPlan(ctx, sourceId);
    if (row) keepIds.add(row.id);
  }
  const keepList = [...keepIds];
  const notKept = keepList.length ? [notInArray(gitopsPlans.id, keepList)] : [];
  await ctx.db.delete(gitopsPlans).where(and(lt(gitopsPlans.createdAt, cutoff), ...notKept));
  const [edge] = await ctx.db.select({ createdAt: gitopsPlans.createdAt }).from(gitopsPlans).orderBy(desc(gitopsPlans.createdAt)).offset(keep).limit(1);
  if (edge) await ctx.db.delete(gitopsPlans).where(and(lte(gitopsPlans.createdAt, edge.createdAt), ...notKept));
}

export type { PlanIssue };
