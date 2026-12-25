// Fix sessions: the pipeline from a production signal to a draft pull request (evidence, root cause,
// patch, validation, approval, pull request, CI), its step log, approvals and retries, and the checks
// the watcher runs on open and merged pull requests (CI, merge, close and revert).

import { and, asc, count, desc, eq, gte, ilike, inArray, lt, lte, or, type SQL } from 'drizzle-orm';
import { hasRole, type AuthUser } from '../auth';
import { redactText } from '../assistant/redact';
import { auditLog, autofixSessions, autofixSteps, ciPipelineRuns, incidents } from '../db/schema';
import type { Ctx } from '../engine/context';
import { addTimeline, userRefs } from '../engine/incident-core';
import { badRequest, conflict, errorMessage, forbidden, notFound } from '../lib/util';
import {
  AUTOFIX_ACTIVE,
  AUTOFIX_FIXER_LABELS,
  AUTOFIX_SOURCE_LABELS,
  AUTOFIX_STATUS_LABELS,
  AUTOFIX_STEP_LABELS,
  type AutofixCheckStatus,
  type AutofixCi,
  type AutofixCiCheck,
  type AutofixCiState,
  type AutofixCreateInput,
  type AutofixEvidence,
  type AutofixPatch,
  type AutofixPolicy,
  type AutofixProviderRef,
  type AutofixPullRequest,
  type AutofixRetryStep,
  type AutofixRootCause,
  type AutofixSession,
  type AutofixSessionList,
  type AutofixSessionSummary,
  type AutofixSource,
  type AutofixStatus,
  type AutofixStep,
  type AutofixStepState,
  type AutofixUserRef,
} from '../shared/autofix';
import { setQuarantined } from '../telemetry/devtools/ci-query';
import { connectionById, connectionFor, getPolicy, markConnectionUsed, repoAllowed, type ResolvedConnection } from './connections';
import { applyDiff } from './diff';
import { explain } from './explain';
import { buildPatch, runFixers } from './fixers';
import { askModel } from './llm';
import { mapToRepo, safeRepoPath } from './paths';
import { overallCi, type ScmFileWrite } from './scm';
import { gatherEvidence, restoreContext, sourceAvailable, type WorkContext } from './sources';
import { validatePatch } from './validate';

type Row = typeof autofixSessions.$inferSelect;
type RowPatch = Partial<typeof autofixSessions.$inferInsert>;

/** Who started the work: the person, or Opsvorn itself for the watcher. */
export interface Actor {
  id: string | null;
  name: string;
  via: 'web' | 'api';
}

export const actorOf = (u: Pick<AuthUser, 'id' | 'name' | 'via'>): Actor => ({ id: u.id, name: u.name, via: u.via === 'api_key' ? 'api' : 'web' });

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Merged fixes are watched this long for a revert. */
const REVERT_WINDOW_MS = 14 * 24 * HOUR;
/** A running step that has not moved for this long was interrupted (the server stopped). */
const STALE_MS = 10 * MINUTE;

export const sessionUrl = (ctx: Pick<Ctx, 'config'>, id: string) => `${ctx.config.baseUrl}/autofix/sessions/${id}`;
const absolute = (ctx: Pick<Ctx, 'config'>, url: string | null | undefined) => (!url ? null : url.startsWith('/') ? `${ctx.config.baseUrl}${url}` : url);
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sha7 = (s: string | null | undefined) => (s ? s.slice(0, 7) : '');

// ---------------------------------------------------------------- background work

const inflight = new Map<string, Promise<void>>();

/** True while a step of the session runs in this process. */
export const isBusy = (id: string) => inflight.has(id);

/** Waits for every background step (tests and shutdown). */
export async function settleAutofix(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight.values()]);
}

function launch(ctx: Ctx, id: string, job: () => Promise<void>): Promise<void> {
  const p: Promise<void> = job()
    .catch((err: unknown) => ctx.log.warn(`autofix: session ${id} failed: ${errorMessage(err)}`))
    .finally(() => {
      if (inflight.get(id) === p) inflight.delete(id);
    });
  inflight.set(id, p);
  return p;
}

// ---------------------------------------------------------------- rows and the step log

async function loadRow(ctx: Pick<Ctx, 'db'>, id: string): Promise<Row> {
  const [r] = await ctx.db.select().from(autofixSessions).where(eq(autofixSessions.id, id)).limit(1);
  if (!r) throw notFound('Autofix session');
  return r;
}

async function update(ctx: Pick<Ctx, 'db'>, id: string, set: RowPatch): Promise<void> {
  await ctx.db
    .update(autofixSessions)
    .set({ ...set, updatedAt: new Date() })
    .where(eq(autofixSessions.id, id));
}

/** Moves the session only when it is still in one of `from` (two people acting at once). */
async function claim(ctx: Pick<Ctx, 'db'>, id: string, from: readonly AutofixStatus[], set: RowPatch): Promise<Row | null> {
  const [r] = await ctx.db
    .update(autofixSessions)
    .set({ ...set, updatedAt: new Date() })
    .where(and(eq(autofixSessions.id, id), inArray(autofixSessions.status, [...from])))
    .returning();
  return r ?? null;
}

async function logStep(
  ctx: Pick<Ctx, 'db'>,
  sessionId: string,
  step: AutofixStep,
  state: AutofixStepState,
  message: string,
  o: { detail?: Record<string, unknown> | null; durationMs?: number | null; actorId?: string | null } = {},
): Promise<void> {
  await ctx.db.insert(autofixSteps).values({
    sessionId,
    step,
    state,
    message: message.slice(0, 4000),
    detail: o.detail ?? null,
    durationMs: o.durationMs === null || o.durationMs === undefined ? null : Math.round(o.durationMs),
    actorId: o.actorId ?? null,
  });
}

async function fail(ctx: Pick<Ctx, 'db'>, id: string, step: AutofixStep, err: unknown): Promise<void> {
  const message = errorMessage(err).slice(0, 2000);
  await update(ctx, id, { status: 'failed', step, error: message }).catch(() => undefined);
  await logStep(ctx, id, step, 'error', message).catch(() => undefined);
}

/** Audit entries for work that finishes in the background (no request to read the client from). */
async function auditBackground(ctx: Pick<Ctx, 'db'>, userId: string | null, action: string, id: string, meta: Record<string, unknown>): Promise<void> {
  await ctx.db
    .insert(auditLog)
    .values({ userId, action, entityType: 'autofix_session', entityId: id, meta })
    .catch(() => undefined);
}

async function incidentExists(ctx: Pick<Ctx, 'db'>, id: string): Promise<boolean> {
  const [r] = await ctx.db.select({ id: incidents.id }).from(incidents).where(eq(incidents.id, id)).limit(1);
  return !!r;
}

async function resolveConnection(ctx: Ctx, row: Pick<Row, 'connectionId' | 'repo'>): Promise<ResolvedConnection | null> {
  if (row.connectionId) {
    const c = await connectionById(ctx, row.connectionId).catch(() => null);
    if (c) return c;
  }
  return row.repo ? connectionFor(ctx, row.repo, null) : null;
}

/** Why a validated patch cannot become a pull request (null: it can). */
export function blockedReason(policy: AutofixPolicy, row: Pick<Row, 'repo'>, conn: ResolvedConnection | null): string | null {
  if (policy.suggestOnly) return 'The autofix policy is set to suggest only.';
  if (!row.repo) return 'No repository is linked to this problem: set the repository on the service definition or start the session with "repo".';
  if (!repoAllowed(policy, row.repo)) return `${row.repo} is not one of the repositories the autofix policy allows.`;
  if (!conn) return `No source control connection serves ${row.repo}: add one under Autofix, Connections.`;
  if (!conn.connection.enabled) return `The ${conn.connection.name} connection is turned off.`;
  if (!conn.client) return `The ${conn.connection.name} connection has no token.`;
  return null;
}

/** Steps a session can be retried from in its current state. */
export function retrySteps(row: Pick<Row, 'status' | 'evidence' | 'patch' | 'validation'>): AutofixRetryStep[] {
  switch (row.status as AutofixStatus) {
    case 'awaiting_approval':
      return ['evidence', 'root_cause', 'validate'];
    case 'suggested':
    case 'failed':
    case 'rejected': {
      const out: AutofixRetryStep[] = ['evidence'];
      if (row.evidence) out.push('root_cause');
      if (row.patch) out.push('validate');
      if (row.patch && row.validation?.ok) out.push('pull_request');
      return out;
    }
    case 'pr_open':
      return ['ci'];
    default:
      return [];
  }
}

// ---------------------------------------------------------------- creating

export async function createSession(ctx: Ctx, user: AuthUser, input: AutofixCreateInput, opts: { wait?: boolean } = {}): Promise<{ session: AutofixSession; created: boolean }> {
  const policy = await getPolicy(ctx);
  const label = AUTOFIX_SOURCE_LABELS[input.source];
  if (!policy.enabled) throw forbidden('Autofix is turned off in the autofix policy');
  if (!policy.sources.includes(input.source)) throw forbidden(`The autofix policy does not allow sessions from: ${label}`);
  const sourceRef = input.sourceRef?.trim() ?? '';
  const payload = input.payload ?? null;
  if (input.source === 'manual' && !payload) throw badRequest('A manual report needs a payload: the error, failing test or finding, and the files when no connection can read the repository');
  if (input.source !== 'manual' && !payload) {
    if (!sourceRef) throw badRequest(`Give the ${label.toLowerCase()} to fix (sourceRef)`);
    if (!sourceAvailable(input.source)) throw badRequest(`${label} is not available in this organization: send the evidence as a payload`);
  }
  if (input.incidentId && !(await incidentExists(ctx, input.incidentId))) throw notFound('Incident');

  if (sourceRef) {
    const [existing] = await ctx.db
      .select({ id: autofixSessions.id })
      .from(autofixSessions)
      .where(and(eq(autofixSessions.source, input.source), eq(autofixSessions.sourceRef, sourceRef), inArray(autofixSessions.status, [...AUTOFIX_ACTIVE])))
      .orderBy(desc(autofixSessions.createdAt))
      .limit(1);
    if (existing) return { session: await getSession(ctx, existing.id, user), created: false };
  }

  const stored: AutofixCreateInput = { source: input.source };
  if (sourceRef) stored.sourceRef = sourceRef;
  if (input.repo?.trim()) stored.repo = input.repo.trim();
  if (input.ref?.trim()) stored.ref = input.ref.trim();
  if (input.incidentId) stored.incidentId = input.incidentId;
  if (payload) stored.payload = payload;
  const title = (payload?.title?.trim() || `${label}${sourceRef ? ` ${sourceRef.slice(0, 12)}` : ''}`).slice(0, 300);
  const [row] = await ctx.db
    .insert(autofixSessions)
    .values({
      source: input.source,
      sourceRef,
      title,
      service: payload?.service?.trim() || null,
      env: payload?.env?.trim() || null,
      status: 'running',
      step: 'evidence',
      input: stored,
      incidentId: input.incidentId ?? null,
      attempts: 1,
      createdBy: user.id,
    })
    .returning();
  const id = row!.id;
  const actor = actorOf(user);
  const job = launch(ctx, id, () => runPipeline(ctx, id, 'evidence', actor));
  if (opts.wait) await job;
  return { session: await getSession(ctx, id, user), created: true };
}

// ---------------------------------------------------------------- the pipeline

type Stage = 'evidence' | 'root_cause' | 'validate' | 'pull_request';

/** Paths the evidence points at, for the patch's scope check. */
function scopePaths(e: AutofixEvidence, work: WorkContext | null, policy: AutofixPolicy): string[] {
  const out = new Set<string>();
  for (const f of e.frames) if (f.path) out.add(f.path);
  const add = (file: string | null | undefined) => {
    if (!file) return;
    const mapped = work?.reader.index ? (mapToRepo(file, work.reader.index, policy.pathMappings)?.path ?? null) : null;
    const p = mapped ?? safeRepoPath(file);
    if (p) out.add(p);
  };
  add(e.test?.file);
  add(e.finding?.file);
  return [...out];
}

const READER_LABEL: Record<WorkContext['reader']['kind'], string> = {
  scm: 'the repository',
  payload: 'the files sent with the request',
  snapshot: 'the uploaded manifest snapshot',
  none: 'nowhere (no code could be read)',
};

async function runPipeline(ctx: Ctx, id: string, from: Stage, actor: Actor): Promise<void> {
  let step: AutofixStep = from === 'pull_request' ? 'approval' : from;
  try {
    const policy = await getPolicy(ctx);
    let row = await loadRow(ctx, id);
    let work: WorkContext | null = null;

    if (from === 'evidence') {
      const t0 = Date.now();
      await update(ctx, id, { status: 'running', step: 'evidence' });
      const input = row.input ?? { source: row.source as AutofixSource };
      const g = await gatherEvidence(
        ctx,
        { source: row.source as AutofixSource, sourceRef: row.sourceRef, repo: input.repo ?? null, ref: input.ref ?? null, incidentId: row.incidentId, payload: input.payload ?? null },
        policy,
      );
      work = g;
      const e = g.evidence;
      const incidentId = g.incidentId && g.incidentId !== row.incidentId && (await incidentExists(ctx, g.incidentId)) ? g.incidentId : row.incidentId;
      await update(ctx, id, {
        problem: e.problem,
        title: e.title.slice(0, 300) || row.title,
        service: e.service,
        env: e.env,
        repo: e.repo,
        baseRef: e.ref,
        evidence: e,
        connectionId: g.connection?.connection.id ?? null,
        incidentId,
        rootCause: null,
        patch: null,
        validation: null,
        fixer: null,
        provider: null,
        additions: null,
        deletions: null,
        error: null,
      });
      const at = e.repo ? ` ${e.repo}${e.ref ? `@${e.ref.length >= 40 ? e.ref.slice(0, 12) : e.ref}` : ''}` : '';
      await logStep(ctx, id, 'evidence', g.notes.length ? 'warn' : 'ok', `${plural(e.items.length, 'evidence item')}; code read from ${READER_LABEL[g.reader.kind]}${at}`, {
        detail: { notes: g.notes, reader: g.reader.kind, repo: e.repo, ref: e.ref, refKind: e.refKind, frames: e.frames.length },
        durationMs: Date.now() - t0,
        actorId: actor.id,
      });
      row = await loadRow(ctx, id);
    }

    const evidence = row.evidence;
    if (!evidence) throw new Error('The evidence is missing: retry from "evidence".');
    if (!work && from !== 'pull_request') {
      const notes: string[] = [];
      work = await restoreContext(
        ctx,
        { source: row.source as AutofixSource, sourceRef: row.sourceRef, repo: row.repo, baseRef: row.baseRef, connectionId: row.connectionId, payload: row.input?.payload ?? null },
        notes,
      );
      if (notes.length) await logStep(ctx, id, step, 'warn', notes.join(' '));
    }

    if (from === 'evidence' || from === 'root_cause') {
      step = 'root_cause';
      await update(ctx, id, { status: 'running', step: 'root_cause' });
      const t1 = Date.now();
      const w = work!;
      const fixerErrors: string[] = [];
      const fix = await runFixers(
        {
          evidence,
          read: (p) => w.reader.read(p),
          index: w.reader.index,
          policy,
          now: new Date(),
          workload: w.workload,
          snapshot: w.snapshot,
          link: absolute(ctx, evidence.sourceUrl) ?? sessionUrl(ctx, id),
        },
        (f, err) => fixerErrors.push(`${AUTOFIX_FIXER_LABELS[f]}: ${errorMessage(err)}`),
      );
      let rootCause: AutofixRootCause;
      let patch: AutofixPatch | null = null;
      let provider: AutofixProviderRef | null = null;
      if (fix) {
        rootCause = explain(evidence, fix);
        patch = buildPatch(fix, 'deterministic');
        await logStep(ctx, id, 'root_cause', 'ok', rootCause.summary, { detail: { via: 'deterministic', fixer: fix.fixer, confidence: fix.confidence }, durationMs: Date.now() - t1 });
      } else if (policy.useModel) {
        step = 'root_cause';
        const m = await askModel(ctx, { evidence, reader: w.reader, policy, userId: actor.id, via: actor.via });
        provider = m.provider;
        if (m.rootCause) {
          rootCause = m.rootCause;
          await logStep(ctx, id, 'root_cause', 'ok', `${m.provider?.name ?? 'The model'}: ${rootCause.summary}`, {
            detail: { via: 'model', provider: m.provider, confidence: rootCause.confidence },
            durationMs: Date.now() - t1,
          });
          if (m.fix) patch = buildPatch(m.fix, 'model');
          else if (m.rejected) await logStep(ctx, id, 'patch', 'warn', `The model's edit was not used: ${m.rejected}`);
        } else {
          rootCause = explain(evidence, null);
          await logStep(
            ctx,
            id,
            'root_cause',
            m.skipped ? 'info' : 'warn',
            m.skipped ? `No offline fixer recognized the failure. ${m.skipped}` : `No offline fixer recognized the failure and ${m.provider?.name ?? 'the model'} failed: ${m.error}`,
            { durationMs: Date.now() - t1 },
          );
        }
      } else {
        rootCause = explain(evidence, null);
        await logStep(ctx, id, 'root_cause', 'info', 'No offline fixer recognized the failure, and the autofix policy does not use the model.', { durationMs: Date.now() - t1 });
      }
      if (fixerErrors.length) await logStep(ctx, id, 'patch', 'warn', `A fixer failed: ${fixerErrors.join('; ')}`);
      step = 'patch';
      await update(ctx, id, {
        step: 'patch',
        rootCause,
        patch,
        fixer: patch?.fixer ?? null,
        provider,
        additions: patch?.additions ?? null,
        deletions: patch?.deletions ?? null,
        validation: null,
        approvedBy: null,
        approvedAt: null,
      });
      if (!patch) {
        await logStep(ctx, id, 'patch', 'skipped', 'No safe patch: the root cause and the suggestion are for a person to act on.');
        await update(ctx, id, { status: 'suggested', step: 'patch' });
        return;
      }
      await logStep(ctx, id, 'patch', 'ok', `${AUTOFIX_FIXER_LABELS[patch.fixer]}: ${patch.summary} (+${patch.additions} −${patch.deletions} in ${plural(patch.files.length, 'file')})`, {
        detail: { files: patch.files.map((f) => f.path), via: patch.via },
      });
      row = await loadRow(ctx, id);
    }

    if (from !== 'pull_request') {
      step = 'validate';
      await update(ctx, id, { status: 'running', step: 'validate' });
      const t2 = Date.now();
      const patch = row.patch;
      if (!patch) throw new Error('There is no patch to validate.');
      const validation = await validatePatch(patch, { policy, scopePaths: scopePaths(evidence, work, policy) });
      await update(ctx, id, { validation });
      const failed = validation.checks.filter((c) => c.status === 'fail');
      const warned = validation.checks.filter((c) => c.status === 'warn');
      if (!validation.ok) {
        const message = `Validation failed: ${failed.map((c) => `${c.label}: ${c.detail ?? 'failed'}`).join('; ')}`;
        await logStep(ctx, id, 'validate', 'error', message, { detail: { checks: validation.checks }, durationMs: Date.now() - t2 });
        await update(ctx, id, { status: 'failed', step: 'validate', error: message.slice(0, 2000) });
        return;
      }
      await logStep(
        ctx,
        id,
        'validate',
        warned.length ? 'warn' : 'ok',
        warned.length ? `Passed with ${plural(warned.length, 'warning')}: ${warned.map((c) => c.detail ?? c.label).join('; ')}` : `All ${validation.checks.length} checks passed`,
        { detail: { checks: validation.checks }, durationMs: Date.now() - t2 },
      );
      row = await loadRow(ctx, id);
    }

    step = 'approval';
    const connection = work?.connection ?? (await resolveConnection(ctx, row));
    const blocked = blockedReason(policy, row, connection);
    if (blocked) {
      await update(ctx, id, { status: 'suggested', step: 'approval', connectionId: connection?.connection.id ?? row.connectionId });
      await logStep(ctx, id, 'approval', 'skipped', `No pull request: ${blocked}`);
      return;
    }
    if (policy.requireApproval && !row.approvedAt) {
      await update(ctx, id, { status: 'awaiting_approval', step: 'approval', connectionId: connection!.connection.id });
      await logStep(ctx, id, 'approval', 'info', `Waiting for ${policy.openRole === 'admin' ? 'an admin' : 'a responder'} to approve the patch before the draft pull request opens.`);
      return;
    }
    if (!policy.requireApproval) await logStep(ctx, id, 'approval', 'skipped', 'The autofix policy opens draft pull requests without approval.');
    step = 'pull_request';
    await update(ctx, id, { status: 'opening', step: 'pull_request', connectionId: connection!.connection.id });
    await openPullRequest(ctx, id, policy, actor, connection!);
  } catch (err) {
    await fail(ctx, id, step, err);
  }
}

// ---------------------------------------------------------------- pull requests

const RESULT: Record<AutofixCheckStatus, string> = { pass: 'pass', warn: 'warning', fail: 'fail', skip: 'skipped' };

function prTitle(row: Row): string {
  const raw = (row.patch?.summary || `Fix ${row.title}`).trim().replace(/\.$/, '');
  const t = redactText(raw.charAt(0).toUpperCase() + raw.slice(1));
  return t.length > 120 ? `${t.slice(0, 119)}…` : t;
}

function branchName(policy: AutofixPolicy, row: Row, title: string): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'fix';
  return `${policy.branchPrefix}${slug}-${row.id.slice(0, 8)}`;
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n+/g, ' ');

/**
 * The pull request description: root cause with citations, the change, its checks and the evidence.
 * Text from the evidence is redacted; the links Opsvorn builds are not, so they keep working when a
 * host is an IP address.
 */
export function prBody(ctx: Pick<Ctx, 'config'>, row: Row, approver: string | null): string {
  const r = redactText;
  const e = row.evidence!;
  const rc = row.rootCause!;
  const p = row.patch!;
  const label = AUTOFIX_SOURCE_LABELS[row.source as AutofixSource] ?? row.source;
  const from = e.sourceUrl ? `[${label}](${absolute(ctx, e.sourceUrl)})` : label;
  const out: string[] = [`Opsvorn autofix drafted this change for **${r(e.title)}** (${from}).`, '', '## Root cause', '', r(rc.markdown).replace(/^#{1,3} /gm, '#### ')];
  const by =
    p.via === 'model'
      ? `${AUTOFIX_FIXER_LABELS.model}${row.provider ? ` (${r(row.provider.name)}${row.provider.model ? `, ${row.provider.model}` : ''})` : ''}`
      : `the ${AUTOFIX_FIXER_LABELS[p.fixer].toLowerCase()} fixer (deterministic, no model)`;
  out.push('', '## Change', '', `${r(p.summary).replace(/\.$/, '')}.`, '', `- Written by ${by}`, `- Files: ${p.files.map((f) => `\`${f.path}\` (+${f.additions} −${f.deletions})`).join(', ')}`);
  if (e.repo && e.ref) {
    const kind = e.refKind === 'deployed_commit' ? 'the deployed commit ' : e.refKind === 'default_branch' ? 'the default branch at ' : '';
    out.push(`- Made against ${kind}\`${e.ref.length >= 40 ? e.ref.slice(0, 12) : e.ref}\``);
  }
  if (p.notes.length) out.push('', ...p.notes.map((n) => `> ${r(n)}`));
  if (row.validation) {
    out.push('', '## Checks', '', '| Check | Result | Detail |', '| --- | --- | --- |');
    for (const c of row.validation.checks) out.push(`| ${c.label} | ${RESULT[c.status]} | ${cell(r(c.detail ?? ''))} |`);
  }
  if (p.tests) out.push('', '## How to verify', '', r(p.tests));
  if (e.items.length) {
    out.push('', '## Evidence', '');
    for (const i of e.items) {
      const url = absolute(ctx, i.url);
      // A code excerpt reads badly on one line; its link opens the lines themselves.
      const first = i.kind === 'code' ? '' : (i.detail?.split('\n').find((l) => l.trim()) ?? '');
      const detail = first ? ` — ${r(first.trim()).slice(0, 200)}` : '';
      out.push(`- **[${i.id}]** ${url ? `[${r(i.title)}](${url})` : r(i.title)}${detail}`);
    }
  }
  out.push('', '---', `Opened as a draft by [Opsvorn autofix](${sessionUrl(ctx, row.id)})${approver ? ` after ${r(approver)} approved the patch` : ''}. Close it to discard the fix.`);
  return out.join('\n').slice(0, 60_000);
}

function commitMessage(ctx: Pick<Ctx, 'config'>, row: Row, title: string): string {
  return [title, '', redactText(row.rootCause?.summary ?? ''), '', `Drafted by Opsvorn autofix: ${sessionUrl(ctx, row.id)}`].join('\n');
}

async function openPullRequest(ctx: Ctx, id: string, policy: AutofixPolicy, actor: Actor, conn: ResolvedConnection): Promise<void> {
  const row = await loadRow(ctx, id);
  const t0 = Date.now();
  const patch = row.patch;
  const repo = row.repo;
  const client = conn.client;
  if (!patch || !repo || !client) throw new Error('The session has no patch, repository or connection token.');
  try {
    const info = await client.repoInfo(repo);
    const base = conn.connection.defaultBranch || info.defaultBranch;
    const head = await client.resolveRef(repo, base);
    // The patch was made at the deployed commit; apply it to the base branch as it is now.
    const current = new Map<string, string | null>();
    for (const f of patch.files) current.set(f.path, await client.readFile(repo, f.path, head));
    const same = patch.files.every((f) => current.get(f.path) === f.before);
    let writes: ScmFileWrite[];
    if (same) writes = patch.files.map((f) => ({ path: f.path, content: f.after, exists: f.before !== null }));
    else {
      let applied: Map<string, string | null>;
      try {
        applied = applyDiff(current, patch.diff);
      } catch (err) {
        throw new Error(`${base} changed since the patch was made and the patch no longer applies (${errorMessage(err)}). Retry from "evidence" to make a new patch.`);
      }
      writes = patch.files.map((f) => ({ path: f.path, content: applied.get(f.path) ?? null, exists: current.get(f.path) !== null && current.get(f.path) !== undefined }));
    }
    const title = prTitle(row);
    const approver = row.approvedBy ? ((await userRefs(ctx.db, [row.approvedBy])).get(row.approvedBy)?.name ?? null) : null;
    const branch = await client.createBranch(repo, branchName(policy, row, title), head);
    const commit = await client.commitFiles(repo, branch, head, commitMessage(ctx, row, title), writes);
    const pr = await client.openPullRequest(repo, { title, body: prBody(ctx, row, approver), head: branch, base, labels: policy.labels });
    const now = new Date();
    const pullRequest: AutofixPullRequest = {
      provider: conn.connection.provider,
      repo,
      number: pr.number,
      url: pr.url,
      branch,
      base,
      headSha: pr.headSha ?? commit,
      title: pr.title,
      draft: pr.draft,
      state: pr.state,
      openedAt: now.toISOString(),
      mergedAt: null,
      closedAt: null,
      mergeSha: null,
      revertedAt: null,
      revertSha: null,
    };
    const ci: AutofixCi = { state: 'pending', checks: [], url: null, checkedAt: null, finishedAt: null };
    await update(ctx, id, {
      status: 'pr_open',
      step: 'ci',
      pullRequest,
      prState: 'open',
      prOpenedAt: now,
      ci,
      ciState: 'pending',
      nextCheckAt: new Date(now.getTime() + 30_000),
      error: null,
      connectionId: conn.connection.id,
    });
    await logStep(ctx, id, 'pull_request', 'ok', `Opened draft pull request #${pr.number} on ${repo} (${branch} into ${base})${same ? '' : '; the patch was applied again to the latest code'}`, {
      detail: { url: pr.url, branch, base, commit },
      durationMs: Date.now() - t0,
      actorId: actor.id,
    });
    await markConnectionUsed(ctx, conn.connection.id, null);
    await auditBackground(ctx, actor.id, 'autofix.pull_request', id, { repo, number: pr.number, url: pr.url });
    if (policy.postToIncident && row.incidentId) {
      await addTimeline(ctx.db, row.incidentId, {
        type: 'link',
        key: `autofix:${id}:pr`,
        body: `Opsvorn autofix opened draft pull request ${repo}#${pr.number}: ${title}`,
        meta: { url: pr.url, title: `${repo}#${pr.number}`, kind: 'other', autofixSessionId: id },
        authorId: actor.id,
      }).catch(() => null);
    }
    const testId = row.evidence?.test?.testId;
    if (policy.quarantineFlaky && row.problem === 'flaky_test' && testId && !row.evidence?.test?.quarantined) {
      try {
        await setQuarantined(ctx, testId, true);
        await logStep(ctx, id, 'pull_request', 'info', 'Quarantined the flaky test in CI visibility while the fix is reviewed.');
      } catch (err) {
        await logStep(ctx, id, 'pull_request', 'warn', `Could not quarantine the flaky test: ${errorMessage(err)}`);
      }
    }
  } catch (err) {
    await markConnectionUsed(ctx, conn.connection.id, errorMessage(err));
    throw err;
  }
}

// ---------------------------------------------------------------- approvals and retries

export async function approveSession(ctx: Ctx, id: string, user: AuthUser, opts: { wait?: boolean } = {}): Promise<AutofixSession> {
  const policy = await getPolicy(ctx);
  if (!hasRole(user, policy.openRole)) throw forbidden(`Approving patches needs the ${policy.openRole} role`);
  if (isBusy(id)) throw conflict('The session is busy; try again when the current step finishes');
  const row = await loadRow(ctx, id);
  if (row.status !== 'awaiting_approval') throw conflict(`Only sessions awaiting approval can be approved; this one is: ${AUTOFIX_STATUS_LABELS[row.status as AutofixStatus] ?? row.status}`);
  if (!policy.enabled) throw forbidden('Autofix is turned off in the autofix policy');
  const conn = await resolveConnection(ctx, row);
  const blocked = blockedReason(policy, row, conn);
  if (blocked) throw conflict(blocked);
  const claimed = await claim(ctx, id, ['awaiting_approval'], { status: 'opening', step: 'pull_request', approvedBy: user.id, approvedAt: new Date(), error: null });
  if (!claimed) throw conflict('Someone else acted on this session first');
  await logStep(ctx, id, 'approval', 'ok', `Approved by ${user.name}`, { actorId: user.id });
  const actor = actorOf(user);
  const job = launch(ctx, id, async () => {
    try {
      await openPullRequest(ctx, id, policy, actor, conn!);
    } catch (err) {
      await fail(ctx, id, 'pull_request', err);
    }
  });
  if (opts.wait) await job;
  return getSession(ctx, id, user);
}

export async function rejectSession(ctx: Ctx, id: string, user: AuthUser, reason: string | null): Promise<AutofixSession> {
  const policy = await getPolicy(ctx);
  if (!hasRole(user, policy.openRole)) throw forbidden(`Rejecting patches needs the ${policy.openRole} role`);
  if (isBusy(id)) throw conflict('The session is busy; try again when the current step finishes');
  const row = await loadRow(ctx, id);
  if (row.status !== 'awaiting_approval') throw conflict(`Only sessions awaiting approval can be rejected; this one is: ${AUTOFIX_STATUS_LABELS[row.status as AutofixStatus] ?? row.status}`);
  const claimed = await claim(ctx, id, ['awaiting_approval'], { status: 'rejected', step: 'approval', approvedBy: null, approvedAt: null });
  if (!claimed) throw conflict('Someone else acted on this session first');
  await logStep(ctx, id, 'approval', 'warn', `Rejected by ${user.name}${reason ? `: ${reason}` : ''}`, { actorId: user.id, detail: reason ? { reason } : null });
  return getSession(ctx, id, user);
}

export async function retrySession(ctx: Ctx, id: string, user: AuthUser, requested: AutofixRetryStep | 'patch', opts: { wait?: boolean } = {}): Promise<AutofixSession> {
  if (!hasRole(user, 'responder')) throw forbidden('Retrying needs the responder role');
  if (isBusy(id)) throw conflict('The session is busy; try again when the current step finishes');
  const row = await loadRow(ctx, id);
  const step: AutofixRetryStep = requested === 'patch' ? 'root_cause' : requested;
  const offered = retrySteps(row);
  if (!offered.includes(step)) {
    const status = AUTOFIX_STATUS_LABELS[row.status as AutofixStatus] ?? row.status;
    throw conflict(offered.length ? `This session (${status}) can be retried from: ${offered.join(', ')}` : `This session (${status}) cannot be retried`);
  }
  if (step === 'ci') {
    await pollSession(ctx, id);
    return getSession(ctx, id, user);
  }
  const policy = await getPolicy(ctx);
  if (!policy.enabled) throw forbidden('Autofix is turned off in the autofix policy');
  // Retrying the pull request goes through the approval gate again; a rejected patch has no approval.
  const set: RowPatch = { status: 'running', step: step === 'pull_request' ? 'approval' : step, error: null, attempts: row.attempts + 1 };
  if (step === 'evidence' || step === 'root_cause') Object.assign(set, { approvedBy: null, approvedAt: null });
  const claimed = await claim(ctx, id, [row.status as AutofixStatus], set);
  if (!claimed) throw conflict('Someone else acted on this session first');
  await logStep(ctx, id, step === 'pull_request' ? 'approval' : step, 'info', `Retry from "${AUTOFIX_STEP_LABELS[step === 'pull_request' ? 'pull_request' : step]}" by ${user.name}`, { actorId: user.id });
  const actor = actorOf(user);
  const job = launch(ctx, id, () => runPipeline(ctx, id, step, actor));
  if (opts.wait) await job;
  return getSession(ctx, id, user);
}

export async function refreshSession(ctx: Ctx, id: string, user: AuthUser): Promise<AutofixSession> {
  if (!hasRole(user, 'responder')) throw forbidden('Refreshing needs the responder role');
  const row = await loadRow(ctx, id);
  if (row.status !== 'pr_open' && row.status !== 'merged') throw conflict('Only sessions with an open or merged pull request can be refreshed');
  await pollSession(ctx, id);
  return getSession(ctx, id, user);
}

// ---------------------------------------------------------------- CI, merge and revert

const DEVTOOLS_CI: Record<string, AutofixCiState> = { success: 'passed', skipped: 'passed', failed: 'failed', canceled: 'failed', running: 'running', blocked: 'pending' };

/** Pipeline runs reported to CI visibility for the pull request's head commit (latest per pipeline). */
async function devtoolsChecks(ctx: Pick<Ctx, 'db'>, sha: string, since: Date): Promise<AutofixCiCheck[]> {
  const runs = await ctx.db
    .select({ pipeline: ciPipelineRuns.pipeline, status: ciPipelineRuns.status, url: ciPipelineRuns.url })
    .from(ciPipelineRuns)
    .where(and(eq(ciPipelineRuns.sha, sha), gte(ciPipelineRuns.queuedAt, since)))
    .orderBy(desc(ciPipelineRuns.queuedAt))
    .limit(50)
    .catch(() => []);
  const seen = new Set<string>();
  const out: AutofixCiCheck[] = [];
  for (const r of runs) {
    if (seen.has(r.pipeline)) continue;
    seen.add(r.pipeline);
    out.push({ name: r.pipeline, state: DEVTOOLS_CI[r.status] ?? 'pending', url: r.url, source: 'devtools' });
  }
  return out;
}

/** How long until an open pull request is checked again: often at first, then every few minutes. */
const backoff = (ageMs: number) => Math.min(5 * MINUTE, Math.max(30_000, ageMs / 10));

/** Reads the pull request's state, CI on its head commit and, after the merge, looks for a revert. */
export async function pollSession(ctx: Ctx, id: string, now = new Date()): Promise<void> {
  const row = await loadRow(ctx, id);
  const prev = row.pullRequest;
  if (!prev || !row.repo || (row.status !== 'pr_open' && row.status !== 'merged')) return;
  const later = (ms: number) => new Date(now.getTime() + ms);
  const conn = await resolveConnection(ctx, row);
  if (!conn?.client) {
    await update(ctx, id, { nextCheckAt: later(15 * MINUTE), error: 'The connection that opened the pull request is gone or has no token.' });
    return;
  }
  const client = conn.client;
  let pr: AutofixPullRequest = prev;
  try {
    const cur = await client.pullRequest(row.repo, prev.number);
    pr = {
      ...prev,
      state: cur.state,
      draft: cur.draft,
      title: cur.title || prev.title,
      headSha: cur.headSha ?? prev.headSha,
      mergedAt: cur.mergedAt ?? prev.mergedAt,
      closedAt: cur.closedAt ?? prev.closedAt,
      mergeSha: cur.mergeSha ?? prev.mergeSha,
    };
  } catch (err) {
    const message = errorMessage(err);
    await markConnectionUsed(ctx, conn.connection.id, message);
    await update(ctx, id, { nextCheckAt: later(5 * MINUTE), error: `Could not read pull request #${prev.number}: ${message}`.slice(0, 2000) });
    return;
  }

  const set: RowPatch = { error: null, pullRequest: pr, prState: pr.state };
  const openedAt = row.prOpenedAt ?? new Date(prev.openedAt);

  // CI on the head commit, from the provider and from CI visibility.
  if (pr.headSha && (row.status === 'pr_open' || !row.ci || row.ci.state === 'pending' || row.ci.state === 'running')) {
    const scm = await client.ci(row.repo, pr.headSha).catch(() => null);
    const dev = await devtoolsChecks(ctx, pr.headSha, new Date(openedAt.getTime() - HOUR));
    const checks = [...(scm?.checks ?? []), ...dev];
    let state = overallCi(checks);
    if (state === 'none' && pr.state === 'open' && now.getTime() - openedAt.getTime() < 15 * MINUTE) state = 'pending';
    const finished = state === 'passed' || state === 'failed';
    const was = row.ci;
    const ci: AutofixCi = {
      state,
      checks,
      url: scm?.url ?? was?.url ?? null,
      checkedAt: now.toISOString(),
      finishedAt: finished ? (was?.state === state && was.finishedAt ? was.finishedAt : now.toISOString()) : null,
    };
    set.ci = ci;
    set.ciState = state;
    if (finished && (was?.state !== state || was.checks.map((c) => c.state).join() !== checks.map((c) => c.state).join())) {
      const bad = checks.filter((c) => c.state === 'failed').map((c) => c.name);
      await logStep(
        ctx,
        id,
        'ci',
        state === 'passed' ? 'ok' : 'error',
        state === 'passed' ? `CI passed on ${sha7(pr.headSha)} (${plural(checks.length, 'check')})` : `CI failed on ${sha7(pr.headSha)}: ${bad.join(', ')}`,
        { detail: { checks, sha: pr.headSha } },
      );
    }
  }

  if (pr.state === 'merged' && row.status !== 'merged') {
    const mergedAt = pr.mergedAt ? new Date(pr.mergedAt) : now;
    Object.assign(set, { status: 'merged', step: 'ci', mergedAt });
    await logStep(ctx, id, 'pull_request', 'ok', `Pull request #${pr.number} was merged${pr.mergeSha ? ` as ${sha7(pr.mergeSha)}` : ''}`, { detail: { mergeSha: pr.mergeSha } });
    await auditBackground(ctx, null, 'autofix.merged', id, { repo: row.repo, number: pr.number });
    const policy = await getPolicy(ctx);
    if (policy.postToIncident && row.incidentId) {
      await addTimeline(ctx.db, row.incidentId, {
        type: 'link',
        key: `autofix:${id}:merged`,
        body: `The Opsvorn autofix pull request ${row.repo}#${pr.number} was merged`,
        meta: { url: pr.url, title: `${row.repo}#${pr.number}`, kind: 'other', autofixSessionId: id },
      }).catch(() => null);
    }
  } else if (pr.state === 'closed' && row.status === 'pr_open') {
    Object.assign(set, { status: 'closed', step: 'pull_request', closedAt: pr.closedAt ? new Date(pr.closedAt) : now, nextCheckAt: null });
    await logStep(ctx, id, 'pull_request', 'warn', `Pull request #${pr.number} was closed without merging`);
  }

  // After the merge: was the fix reverted on the base branch?
  const status = (set.status ?? row.status) as AutofixStatus;
  if (status === 'merged') {
    const mergedAt = pr.mergedAt ? new Date(pr.mergedAt) : (row.mergedAt ?? now);
    const inWindow = now.getTime() - mergedAt.getTime() < REVERT_WINDOW_MS;
    if (row.status === 'merged' && !pr.revertedAt && inWindow) {
      const rev = await client.findRevert(row.repo, pr.base, { mergeSha: pr.mergeSha, title: pr.title, since: mergedAt.toISOString() }).catch(() => null);
      if (rev) {
        pr = { ...pr, revertedAt: rev.at ?? now.toISOString(), revertSha: rev.sha };
        set.pullRequest = pr;
        set.revertedAt = new Date(pr.revertedAt!);
        await logStep(ctx, id, 'pull_request', 'warn', `The fix was reverted on ${pr.base} by ${sha7(rev.sha)}`, { detail: { revertSha: rev.sha } });
        await auditBackground(ctx, null, 'autofix.reverted', id, { repo: row.repo, number: pr.number, revertSha: rev.sha });
      }
    }
    set.nextCheckAt = pr.revertedAt || !inWindow ? null : later(6 * HOUR);
  } else if (status === 'pr_open') {
    set.nextCheckAt = later(backoff(now.getTime() - openedAt.getTime()));
  }
  await update(ctx, id, set);
  await markConnectionUsed(ctx, conn.connection.id, null);
}

/** Running steps that stopped moving (the server restarted mid-step) fail so they can be retried. */
export async function sweepInterrupted(ctx: Ctx, now = new Date()): Promise<number> {
  const stale = await ctx.db
    .select({ id: autofixSessions.id, step: autofixSessions.step })
    .from(autofixSessions)
    .where(and(inArray(autofixSessions.status, ['running', 'opening']), lt(autofixSessions.updatedAt, new Date(now.getTime() - STALE_MS))))
    .limit(50);
  let n = 0;
  for (const r of stale) {
    if (isBusy(r.id)) continue;
    const message = 'Interrupted: Opsvorn stopped while this step ran. Retry it.';
    const done = await claim(ctx, r.id, ['running', 'opening'], { status: 'failed', error: message });
    if (!done) continue;
    n++;
    await logStep(ctx, r.id, r.step as AutofixStep, 'error', message);
  }
  return n;
}

/** The watcher: interrupted steps, then pull requests due for a check. */
export async function watchSessions(ctx: Ctx, now = new Date()): Promise<{ checked: number; interrupted: number }> {
  const interrupted = await sweepInterrupted(ctx, now);
  const due = await ctx.db
    .select({ id: autofixSessions.id })
    .from(autofixSessions)
    .where(and(inArray(autofixSessions.status, ['pr_open', 'merged']), lte(autofixSessions.nextCheckAt, now)))
    .orderBy(asc(autofixSessions.nextCheckAt))
    .limit(20);
  let checked = 0;
  for (const r of due) {
    if (isBusy(r.id)) continue;
    try {
      await pollSession(ctx, r.id, now);
      checked++;
    } catch (err) {
      ctx.log.warn(`autofix: checking session ${r.id} failed: ${errorMessage(err)}`);
      await update(ctx, r.id, { nextCheckAt: new Date(now.getTime() + 5 * MINUTE) }).catch(() => undefined);
    }
  }
  return { checked, interrupted };
}

// ---------------------------------------------------------------- reading

type UserMap = Map<string, { id: string; name: string }>;

const userRef = (users: UserMap, id: string | null): AutofixUserRef | null => {
  if (!id) return null;
  const u = users.get(id);
  return u ? { id: u.id, name: u.name } : { id, name: 'Deleted user' };
};

type SummaryRow = Pick<
  Row,
  | 'id'
  | 'source'
  | 'sourceRef'
  | 'problem'
  | 'title'
  | 'service'
  | 'repo'
  | 'status'
  | 'step'
  | 'fixer'
  | 'pullRequest'
  | 'prState'
  | 'ciState'
  | 'additions'
  | 'deletions'
  | 'createdBy'
  | 'createdAt'
  | 'updatedAt'
>;

function toSummary(r: SummaryRow, users: UserMap): AutofixSessionSummary {
  return {
    id: r.id,
    source: r.source as AutofixSessionSummary['source'],
    sourceRef: r.sourceRef,
    problem: r.problem as AutofixSessionSummary['problem'],
    title: r.title,
    service: r.service,
    repo: r.repo,
    status: r.status as AutofixStatus,
    step: r.step as AutofixStep,
    fixer: r.fixer as AutofixSessionSummary['fixer'],
    prUrl: r.pullRequest?.url ?? null,
    prNumber: r.pullRequest?.number ?? null,
    prState: r.prState as AutofixSessionSummary['prState'],
    ciState: r.ciState as AutofixSessionSummary['ciState'],
    additions: r.additions,
    deletions: r.deletions,
    createdBy: userRef(users, r.createdBy),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}

export async function getSession(ctx: Ctx, id: string, user: Parameters<typeof hasRole>[0]): Promise<AutofixSession> {
  const row = await loadRow(ctx, id);
  const steps = await ctx.db.select().from(autofixSteps).where(eq(autofixSteps.sessionId, id)).orderBy(asc(autofixSteps.id)).limit(500);
  const users = await userRefs(ctx.db, [row.createdBy, row.approvedBy, ...steps.map((s) => s.actorId)]);
  const policy = await getPolicy(ctx);
  const conn = row.connectionId ? await connectionById(ctx, row.connectionId).catch(() => null) : null;
  let blocked: string | null = null;
  if (['awaiting_approval', 'suggested', 'failed', 'rejected'].includes(row.status) && row.patch && row.validation?.ok) {
    blocked = blockedReason(policy, row, conn ?? (row.repo ? await connectionFor(ctx, row.repo, null) : null));
  }
  const busy = isBusy(id) || row.status === 'running' || row.status === 'opening';
  const opener = hasRole(user, policy.openRole);
  const responder = hasRole(user, 'responder');
  return {
    ...toSummary(row, users),
    env: row.env,
    baseRef: row.baseRef,
    incidentId: row.incidentId,
    evidence: row.evidence,
    rootCause: row.rootCause,
    patch: row.patch,
    validation: row.validation,
    pullRequest: row.pullRequest,
    ci: row.ci,
    provider: row.provider,
    error: row.error,
    attempts: row.attempts,
    connection: conn ? { id: conn.connection.id, name: conn.connection.name, provider: conn.connection.provider } : null,
    approvedBy: userRef(users, row.approvedBy),
    approvedAt: iso(row.approvedAt),
    steps: steps.map((s) => ({
      id: s.id,
      step: s.step as AutofixStep,
      state: s.state as AutofixStepState,
      message: s.message,
      detail: s.detail,
      durationMs: s.durationMs,
      actor: s.actorId ? (users.get(s.actorId)?.name ?? null) : null,
      at: s.at.toISOString(),
    })),
    actions: {
      approve: row.status === 'awaiting_approval' && opener && !blocked && !busy,
      reject: row.status === 'awaiting_approval' && opener && !busy,
      retry: responder && !busy ? retrySteps(row) : [],
      refresh: responder && (row.status === 'pr_open' || row.status === 'merged'),
    },
    blockedReason: blocked,
  };
}

export interface SessionQuery {
  status?: AutofixStatus[] | 'active';
  source?: AutofixSource;
  q?: string;
  limit: number;
  offset: number;
}

export async function listSessions(ctx: Ctx, q: SessionQuery): Promise<AutofixSessionList> {
  const s = autofixSessions;
  const where: SQL[] = [];
  if (q.status === 'active') where.push(inArray(s.status, [...AUTOFIX_ACTIVE]));
  else if (q.status?.length) where.push(inArray(s.status, q.status));
  if (q.source) where.push(eq(s.source, q.source));
  if (q.q?.trim()) {
    const like = `%${q.q.trim().replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    where.push(or(ilike(s.title, like), ilike(s.repo, like), ilike(s.service, like), ilike(s.sourceRef, like))!);
  }
  const cond = where.length ? and(...where) : undefined;
  const rowsOut = await ctx.db
    .select({
      id: s.id,
      source: s.source,
      sourceRef: s.sourceRef,
      problem: s.problem,
      title: s.title,
      service: s.service,
      repo: s.repo,
      status: s.status,
      step: s.step,
      fixer: s.fixer,
      pullRequest: s.pullRequest,
      prState: s.prState,
      ciState: s.ciState,
      additions: s.additions,
      deletions: s.deletions,
      createdBy: s.createdBy,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    })
    .from(s)
    .where(cond)
    .orderBy(desc(s.createdAt))
    .limit(q.limit)
    .offset(q.offset);
  const [total] = await ctx.db.select({ n: count() }).from(s).where(cond);
  const byStatus = await ctx.db.select({ status: s.status, n: count() }).from(s).groupBy(s.status);
  const users = await userRefs(
    ctx.db,
    rowsOut.map((r) => r.createdBy),
  );
  const counts: AutofixSessionList['counts'] = {};
  for (const r of byStatus) counts[r.status as AutofixStatus] = Number(r.n);
  return { sessions: rowsOut.map((r) => toSummary(r, users)), total: Number(total?.n ?? 0), counts };
}

/** Sessions started from one source item (newest first), for "Fix with Opsvorn" buttons. */
export async function sessionsFor(ctx: Pick<Ctx, 'db'>, source: AutofixSource, sourceRef: string): Promise<Array<{ id: string; status: AutofixStatus; createdAt: string }>> {
  const r = await ctx.db
    .select({ id: autofixSessions.id, status: autofixSessions.status, createdAt: autofixSessions.createdAt })
    .from(autofixSessions)
    .where(and(eq(autofixSessions.source, source), eq(autofixSessions.sourceRef, sourceRef)))
    .orderBy(desc(autofixSessions.createdAt))
    .limit(10);
  return r.map((x) => ({ id: x.id, status: x.status as AutofixStatus, createdAt: x.createdAt.toISOString() }));
}
