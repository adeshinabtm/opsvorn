// Deployments: merged from provider events (several tools often report the same rollout), linked
// to the pull requests and commits they shipped (lead time), checked for failure (status, rollback,
// hotfix, alert) and recovery, and mirrored as change events and DORA metrics.
import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import { alerts, changeEvents, devtoolsCommits, devtoolsDeploymentChanges, devtoolsDeployments, devtoolsIntegrations, devtoolsPullRequests, serviceDefinitions, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { FAILURE_REASON_LABELS, shortSha, type DeploymentStatus, type FailureReason, type LeadTimeBreakdown } from '../../shared/devtools';
import { query } from '../metrics/db';
import { recordChangeEvents } from '../intake/changes';
import { usageMeter } from '../intake/usage';
import { ingestMetrics, type MetricSampleInput } from '../metrics/store';
import { normalizeConfig, type IngestSource } from './integrations';
import type { DeploymentEvent } from './model';
import { versionLike } from './providers/common';
import { commitUrl, normalizeRepo, type RepoRef } from './repo';
import { rememberService, resolveEnv, resolveService } from './resolve';
import { doraSettings } from './settings';
import { DAY, HOUR, MINUTE, clip, median, uniq } from './util';

export type DeploymentRow = typeof devtoolsDeployments.$inferSelect;
type ChangeRow = typeof devtoolsDeploymentChanges.$inferInsert;

const MATCH_BEFORE_MS = DAY;
const MATCH_AFTER_MS = HOUR;
const MAX_CHANGES = 500;
const METRIC_OPTS = (now: number) => ({ maxPastMs: 400 * DAY, maxFutureMs: HOUR, now });

export const isTerminalDeploy = (s: string) => s === 'success' || s === 'failed' || s === 'canceled';

export interface ResolvedDeployment {
  service: string | null;
  env: string;
  repo: RepoRef | null;
  version: string | null;
  versionFromSha: boolean;
}

export async function resolveDeployment(ctx: Ctx, source: IngestSource, ev: DeploymentEvent): Promise<ResolvedDeployment> {
  const repo = normalizeRepo(ev.repoUrl);
  const service = await resolveService(ctx, source, { service: ev.service, repo: repo?.repo, hints: ev.serviceHints });
  const env = resolveEnv(source.config, ev.env, ev.envFallback);
  let version = ev.version?.trim() || versionLike(ev.ref) || null;
  let versionFromSha = false;
  if (!version && ev.sha) {
    version = ev.sha.slice(0, 7);
    versionFromSha = true;
  }
  return { service, env, repo, version, versionFromSha };
}

export function describeDeployment(r: ResolvedDeployment, status: DeploymentStatus): string {
  return `Deployment of ${r.service ?? r.repo?.repo ?? 'an unmapped repository'}${r.version ? ` ${r.version}` : ''} to ${r.env} (${status})`;
}

/** Deployments of the same thing: same service, or the same repository when the service is unknown. */
function scopeWhere(service: string | null, repo: string | null, env: string): SQL {
  const target = service ? eq(devtoolsDeployments.service, service) : and(isNull(devtoolsDeployments.service), eq(devtoolsDeployments.repo, repo ?? ''));
  return and(target, eq(devtoolsDeployments.env, env))!;
}

const scopeOf = (d: Pick<DeploymentRow, 'service' | 'repo' | 'env'>) => scopeWhere(d.service, d.repo, d.env);

/**
 * Rows an event may belong to: tools disagree on whether they know the service (a GitHub deployment
 * of acme/checkout vs. the deploy script naming the "checkout" service), so the repository also matches.
 */
function matchScope(service: string | null, repo: string | null, env: string): SQL {
  const target: SQL[] = [];
  if (service) target.push(eq(devtoolsDeployments.service, service));
  if (repo) target.push(service ? and(isNull(devtoolsDeployments.service), eq(devtoolsDeployments.repo, repo))! : eq(devtoolsDeployments.repo, repo));
  return and(or(...target), eq(devtoolsDeployments.env, env))!;
}

const shaMatch = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a)));

function sameRollout(row: DeploymentRow, ev: DeploymentEvent, r: ResolvedDeployment, provider: string): boolean {
  // The same provider reporting another id is another rollout (a redeploy of the same commit).
  if (ev.externalId && row.providers.includes(provider) && row.externalIds.length && !row.externalIds.includes(ev.externalId)) return false;
  if (ev.sha && row.sha) return shaMatch(ev.sha.toLowerCase(), row.sha);
  return Boolean(r.version && row.version && r.version === row.version);
}

async function findExisting(ctx: Ctx, ev: DeploymentEvent, r: ResolvedDeployment, provider: string): Promise<DeploymentRow | undefined> {
  if (ev.externalId) {
    const [byId] = await ctx.db
      .select()
      .from(devtoolsDeployments)
      .where(sql`${devtoolsDeployments.externalIds} @> ${JSON.stringify([ev.externalId])}::jsonb`)
      .orderBy(desc(devtoolsDeployments.startedAt))
      .limit(1);
    if (byId) return byId;
  }
  const t = ev.startedAt ?? ev.finishedAt ?? ev.eventAt;
  const candidates = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(
      and(
        matchScope(r.service, r.repo?.repo ?? null, r.env),
        gte(devtoolsDeployments.startedAt, new Date(t - MATCH_BEFORE_MS)),
        lte(devtoolsDeployments.startedAt, new Date(t + MATCH_AFTER_MS)),
      ),
    )
    .orderBy(desc(devtoolsDeployments.startedAt))
    .limit(20);
  for (const c of candidates) {
    if (sameRollout(c, ev, r, provider)) return c;
    // Another version went out since: this event is a new rollout (e.g. a rollback).
    if (c.status === 'success') return undefined;
  }
  return undefined;
}

export interface DeploymentIngestResult {
  id: string;
  created: boolean;
}

/** Records one deployment status event (creating or updating the deployment it belongs to). */
export async function ingestDeployment(ctx: Ctx, source: IngestSource, ev: DeploymentEvent, now = Date.now()): Promise<DeploymentIngestResult | null> {
  const r = await resolveDeployment(ctx, source, ev);
  if (!r.service && !r.repo) return null;
  // Per repository when known, so events naming the service and events naming only the repo serialize.
  const key = `devtools:deploy:${r.repo?.repo ?? r.service}:${r.env}`;
  return ctx.mutex.run(key, () => upsertDeployment(ctx, source, ev, r, now));
}

async function upsertDeployment(ctx: Ctx, source: IngestSource, ev: DeploymentEvent, r: ResolvedDeployment, now: number): Promise<DeploymentIngestResult> {
  const existing = await findExisting(ctx, ev, r, source.provider);
  const sha = ev.sha?.toLowerCase() ?? null;
  const evTerminal = isTerminalDeploy(ev.status);
  let row: DeploymentRow;
  let previousStatus: string | null = null;
  if (!existing) {
    const startedAt = ev.startedAt ?? ev.finishedAt ?? ev.eventAt;
    const [created] = await ctx.db
      .insert(devtoolsDeployments)
      .values({
        service: r.service,
        env: r.env,
        version: r.version,
        repo: r.repo?.repo ?? null,
        repoUrl: r.repo?.url ?? null,
        sha,
        ref: ev.ref,
        provider: source.provider,
        providers: [source.provider],
        integrationId: source.integrationId,
        externalIds: ev.externalId ? [ev.externalId] : [],
        startedAt: new Date(startedAt),
        finishedAt: evTerminal ? new Date(ev.finishedAt ?? ev.eventAt) : null,
        status: ev.status,
        statusAt: new Date(ev.eventAt),
        url: ev.url,
        author: ev.author,
        description: ev.description ? clip(ev.description, 500) : null,
        labels: uniq(ev.labels).slice(0, 50),
        rollback: ev.rollback === true,
        meta: { ...(ev.meta ?? {}), ...(r.versionFromSha ? { versionFromSha: true } : {}) },
      })
      .returning();
    row = created!;
    if (r.service) rememberService(ctx, r.service);
  } else {
    previousStatus = existing.status;
    const newer = ev.eventAt >= existing.statusAt.getTime();
    const existingTerminal = isTerminalDeploy(existing.status);
    const takeStatus = evTerminal ? newer || !existingTerminal : !existingTerminal && newer;
    const status = takeStatus ? ev.status : existing.status;
    const statusAt = takeStatus ? new Date(ev.eventAt) : existing.statusAt;
    const finishedAt = takeStatus ? (evTerminal ? new Date(ev.finishedAt ?? ev.eventAt) : null) : existing.finishedAt;
    const startedAt = ev.startedAt !== null ? new Date(Math.min(existing.startedAt.getTime(), ev.startedAt)) : existing.startedAt;
    const meta = { ...existing.meta, ...(ev.meta ?? {}) };
    let version = existing.version;
    if (r.version && (!version || (existing.meta.versionFromSha && !r.versionFromSha))) {
      version = r.version;
      if (!r.versionFromSha) delete meta.versionFromSha;
    }
    const mergedSha = existing.sha && sha ? (sha.length > existing.sha.length ? sha : existing.sha) : (existing.sha ?? sha);
    const [updated] = await ctx.db
      .update(devtoolsDeployments)
      .set({
        service: existing.service ?? r.service,
        version,
        repo: existing.repo ?? r.repo?.repo ?? null,
        repoUrl: existing.repoUrl ?? r.repo?.url ?? null,
        sha: mergedSha,
        ref: existing.ref ?? ev.ref,
        providers: uniq([...existing.providers, source.provider]),
        integrationId: existing.integrationId ?? source.integrationId,
        externalIds: uniq([...existing.externalIds, ...(ev.externalId ? [ev.externalId] : [])]).slice(-20),
        startedAt,
        finishedAt: finishedAt && finishedAt.getTime() < startedAt.getTime() ? startedAt : finishedAt,
        status,
        statusAt,
        url: existing.url ?? ev.url,
        author: existing.author ?? ev.author,
        description: existing.description ?? (ev.description ? clip(ev.description, 500) : null),
        labels: uniq([...existing.labels, ...ev.labels]).slice(0, 50),
        rollback: existing.rollback || ev.rollback === true,
        meta,
        updatedAt: new Date(now),
      })
      .where(eq(devtoolsDeployments.id, existing.id))
      .returning();
    row = updated!;
  }
  await afterChange(ctx, row, previousStatus, ev, now);
  return { id: row.id, created: !existing };
}

async function load(ctx: Ctx, id: string): Promise<DeploymentRow | undefined> {
  const [row] = await ctx.db.select().from(devtoolsDeployments).where(eq(devtoolsDeployments.id, id));
  return row;
}

async function afterChange(ctx: Ctx, row: DeploymentRow, previousStatus: string | null, ev: DeploymentEvent | null, now: number): Promise<void> {
  if (row.status !== previousStatus) {
    if (row.status === 'success') {
      // A rollout that reported a failure and then succeeded (a retried job) is not a change failure.
      if (row.failed && row.failureReason === 'status') {
        await ctx.db
          .update(devtoolsDeployments)
          .set({ failed: false, failureReason: null, failureDetail: null, recoveredAt: null, recoveryMs: null })
          .where(eq(devtoolsDeployments.id, row.id));
      }
      await computeChanges(ctx, (await load(ctx, row.id))!, ev?.commits);
      await detectFailures(ctx, (await load(ctx, row.id))!, now);
      await recoverEarlier(ctx, (await load(ctx, row.id))!, now);
    } else if (row.status === 'failed' && !row.failed) {
      await ctx.db
        .update(devtoolsDeployments)
        .set({ failed: true, failureReason: 'status', failureDetail: row.description ?? 'The deployment reported a failure' })
        .where(eq(devtoolsDeployments.id, row.id));
    }
  }
  await refresh(ctx, row.id, now);
}

/** Re-syncs the change event and DORA metrics of a deployment after any change. */
export async function refresh(ctx: Ctx, id: string, now = Date.now()): Promise<void> {
  const row = await load(ctx, id);
  if (!row) return;
  await syncDeploymentEvent(ctx, row);
  await emitDoraMetrics(ctx, (await load(ctx, id))!, now);
}

// ---------------------------------------------------------------- changes and lead time

/** When a commit reached the default branch (its push, or the merge of the pull request it closes). */
export async function landedTime(ctx: Pick<Ctx, 'db'>, repo: string | null, sha: string | null): Promise<number | null> {
  if (!repo || !sha) return null;
  const like = `${sha.toLowerCase()}%`;
  const [c] = await ctx.db
    .select({ landedAt: devtoolsCommits.landedAt })
    .from(devtoolsCommits)
    .where(and(eq(devtoolsCommits.repo, repo), sql`${devtoolsCommits.sha} like ${like}`, isNotNull(devtoolsCommits.landedAt)))
    .limit(1);
  if (c?.landedAt) return c.landedAt.getTime();
  const [pr] = await ctx.db
    .select({ mergedAt: devtoolsPullRequests.mergedAt })
    .from(devtoolsPullRequests)
    .where(and(eq(devtoolsPullRequests.repo, repo), sql`${devtoolsPullRequests.mergeSha} like ${like}`, isNotNull(devtoolsPullRequests.mergedAt)))
    .limit(1);
  return pr?.mergedAt?.getTime() ?? null;
}

/** Name of the default branch, learned from commits first seen in a default-branch push. */
export async function defaultBranchOf(ctx: Ctx, repo: string): Promise<string | null> {
  const [row] = await ctx.db
    .select({ branch: devtoolsCommits.branch })
    .from(devtoolsCommits)
    .where(and(eq(devtoolsCommits.repo, repo), isNotNull(devtoolsCommits.landedAt), sql`${devtoolsCommits.pushedAt} = ${devtoolsCommits.landedAt}`, isNotNull(devtoolsCommits.branch)))
    .orderBy(desc(devtoolsCommits.landedAt))
    .limit(1);
  return row?.branch ?? null;
}

/** The deployment that was live before this one in its service (or repository) and environment. */
export async function previousSuccess(ctx: Pick<Ctx, 'db'>, d: DeploymentRow): Promise<DeploymentRow | undefined> {
  const [prev] = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(and(scopeOf(d), eq(devtoolsDeployments.status, 'success'), lt(devtoolsDeployments.startedAt, d.startedAt), ne(devtoolsDeployments.id, d.id)))
    .orderBy(desc(devtoolsDeployments.startedAt))
    .limit(1);
  return prev;
}

type PrRow = typeof devtoolsPullRequests.$inferSelect;
type CommitRow = typeof devtoolsCommits.$inferSelect;

function prChange(d: DeploymentRow, pr: PrRow, start: number, finish: number, cutoff: number): ChangeRow {
  const first = pr.firstCommitAt?.getTime() ?? null;
  const opened = pr.openedAt?.getTime() ?? null;
  const merged = pr.mergedAt?.getTime() ?? cutoff;
  const origin = first !== null && opened !== null ? Math.min(first, opened) : (first ?? opened ?? merged);
  return {
    deploymentId: d.id,
    key: `pr:${pr.number}`,
    kind: 'pr',
    title: pr.title,
    author: pr.author,
    url: pr.url,
    sha: pr.mergeSha,
    prNumber: pr.number,
    firstCommitAt: pr.firstCommitAt,
    openedAt: pr.openedAt,
    mergedAt: pr.mergedAt,
    codingMs: opened !== null ? Math.max(0, opened - origin) : 0,
    reviewMs: opened !== null ? Math.max(0, merged - opened) : 0,
    waitingMs: Math.max(0, start - merged),
    deployingMs: Math.max(0, finish - start),
    leadTimeMs: Math.max(0, finish - origin),
    deployedAt: new Date(finish),
  };
}

function commitChange(d: DeploymentRow, c: { sha: string; message: string; author: string | null; url: string | null; authoredAt: number | null; landedAt: number | null }, start: number, finish: number, cutoff: number): ChangeRow {
  const landed = c.landedAt ?? cutoff;
  const authored = c.authoredAt !== null ? Math.min(c.authoredAt, landed) : landed;
  return {
    deploymentId: d.id,
    key: `commit:${c.sha}`,
    kind: 'commit',
    title: c.message || shortSha(c.sha),
    author: c.author,
    url: c.url ?? commitUrl(d.repoUrl, c.sha),
    sha: c.sha,
    prNumber: null,
    firstCommitAt: new Date(authored),
    openedAt: null,
    mergedAt: new Date(landed),
    codingMs: Math.max(0, landed - authored),
    reviewMs: 0,
    waitingMs: Math.max(0, start - landed),
    deployingMs: Math.max(0, finish - start),
    leadTimeMs: Math.max(0, finish - authored),
    deployedAt: new Date(finish),
  };
}

const commitInput = (c: CommitRow) => ({
  sha: c.sha,
  message: c.message,
  author: c.author,
  url: c.url,
  authoredAt: c.authoredAt?.getTime() ?? c.committedAt?.getTime() ?? null,
  landedAt: c.landedAt?.getTime() ?? null,
});

/** Links a successful deployment to what it shipped and computes its lead time. */
export async function computeChanges(ctx: Ctx, d: DeploymentRow, payloadCommits?: DeploymentEvent['commits']): Promise<void> {
  const start = d.startedAt.getTime();
  const finish = (d.finishedAt ?? d.statusAt).getTime();
  const cutoff1 = (await landedTime(ctx, d.repo, d.sha)) ?? start;
  const changes = new Map<string, ChangeRow>();
  const prCommits = new Map<number, number>();
  const addPr = (pr: PrRow) => {
    if (changes.size >= MAX_CHANGES) return;
    changes.set(`pr:${pr.number}`, prChange(d, pr, start, finish, cutoff1));
    prCommits.set(pr.number, pr.commitCount ?? 1);
  };

  if (payloadCommits?.length) {
    for (const pc of payloadCommits.slice(0, MAX_CHANGES)) {
      const sha = pc.sha.toLowerCase();
      let pr: PrRow | undefined;
      if (d.repo && pc.prNumber) [pr] = await ctx.db.select().from(devtoolsPullRequests).where(and(eq(devtoolsPullRequests.repo, d.repo), eq(devtoolsPullRequests.number, pc.prNumber)));
      if (!pr && d.repo) [pr] = await ctx.db.select().from(devtoolsPullRequests).where(and(eq(devtoolsPullRequests.repo, d.repo), eq(devtoolsPullRequests.mergeSha, sha)));
      if (pr) {
        addPr(pr);
        continue;
      }
      const [known] = d.repo ? await ctx.db.select().from(devtoolsCommits).where(and(eq(devtoolsCommits.repo, d.repo), eq(devtoolsCommits.sha, sha))) : [];
      const input = known
        ? commitInput(known)
        : { sha, message: pc.message ?? '', author: pc.author ?? null, url: null, authoredAt: pc.timestamp ?? null, landedAt: null };
      if (!input.authoredAt && pc.timestamp) input.authoredAt = pc.timestamp;
      changes.set(`commit:${sha}`, commitChange(d, input, start, finish, cutoff1));
    }
  } else if (d.repo) {
    const prev = await previousSuccess(ctx, d);
    if (prev) {
      const cutoff0 = (await landedTime(ctx, d.repo, prev.sha)) ?? prev.startedAt.getTime();
      if (cutoff0 < cutoff1) {
        const base = await defaultBranchOf(ctx, d.repo);
        const prs = await ctx.db
          .select()
          .from(devtoolsPullRequests)
          .where(
            and(
              eq(devtoolsPullRequests.repo, d.repo),
              gt(devtoolsPullRequests.mergedAt, new Date(cutoff0)),
              lte(devtoolsPullRequests.mergedAt, new Date(cutoff1)),
              base ? or(isNull(devtoolsPullRequests.baseBranch), eq(devtoolsPullRequests.baseBranch, base)) : undefined,
            ),
          )
          .orderBy(asc(devtoolsPullRequests.mergedAt))
          .limit(MAX_CHANGES);
        for (const pr of prs) addPr(pr);
        const direct = await ctx.db
          .select()
          .from(devtoolsCommits)
          .where(
            and(
              eq(devtoolsCommits.repo, d.repo),
              gt(devtoolsCommits.landedAt, new Date(cutoff0)),
              lte(devtoolsCommits.landedAt, new Date(cutoff1)),
              isNull(devtoolsCommits.prNumber),
              sql`${devtoolsCommits.pushedAt} = ${devtoolsCommits.landedAt}`,
              sql`not exists (select 1 from ${devtoolsPullRequests} p where p.repo = ${devtoolsCommits.repo} and p.merge_sha = ${devtoolsCommits.sha})`,
            ),
          )
          .orderBy(asc(devtoolsCommits.landedAt))
          .limit(MAX_CHANGES);
        for (const c of direct) if (changes.size < MAX_CHANGES) changes.set(`commit:${c.sha}`, commitChange(d, commitInput(c), start, finish, cutoff1));
      }
    } else if (d.sha) {
      // First deployment seen: only what the deployed commit itself shipped is known.
      const like = `${d.sha}%`;
      const [pr] = await ctx.db
        .select()
        .from(devtoolsPullRequests)
        .where(and(eq(devtoolsPullRequests.repo, d.repo), sql`${devtoolsPullRequests.mergeSha} like ${like}`))
        .limit(1);
      if (pr) addPr(pr);
      else {
        const [c] = await ctx.db.select().from(devtoolsCommits).where(and(eq(devtoolsCommits.repo, d.repo), sql`${devtoolsCommits.sha} like ${like}`)).limit(1);
        if (c) changes.set(`commit:${c.sha}`, commitChange(d, commitInput(c), start, finish, cutoff1));
      }
    }
  }

  const list = [...changes.values()];
  await ctx.db.delete(devtoolsDeploymentChanges).where(eq(devtoolsDeploymentChanges.deploymentId, d.id));
  if (list.length) await ctx.db.insert(devtoolsDeploymentChanges).values(list);
  const prCount = list.filter((c) => c.kind === 'pr').length;
  const commitCount = list.filter((c) => c.kind === 'commit').length + [...prCommits.values()].reduce((a, b) => a + b, 0);
  const breakdown: LeadTimeBreakdown | null = list.length
    ? {
        codingMs: median(list.map((c) => c.codingMs ?? 0))!,
        reviewMs: median(list.map((c) => c.reviewMs ?? 0))!,
        waitingMs: median(list.map((c) => c.waitingMs ?? 0))!,
        deployingMs: median(list.map((c) => c.deployingMs ?? 0))!,
        totalMs: median(list.map((c) => c.leadTimeMs ?? 0))!,
        changes: list.length,
      }
    : null;
  await ctx.db
    .update(devtoolsDeployments)
    .set({ prCount, commitCount, leadTime: breakdown, leadTimeMs: breakdown ? Math.round(breakdown.totalMs) : null })
    .where(eq(devtoolsDeployments.id, d.id));
}

// ---------------------------------------------------------------- failures and recovery

async function markFailed(
  ctx: Ctx,
  d: DeploymentRow,
  reason: FailureReason,
  detail: string,
  opts: { recoveredAt?: number | null; alertId?: number | null; failedAt?: number } = {},
): Promise<void> {
  const failedAt = opts.failedAt ?? (d.finishedAt ?? d.statusAt).getTime();
  const recoveredAt = opts.recoveredAt ?? null;
  await ctx.db
    .update(devtoolsDeployments)
    .set({
      failed: true,
      failureReason: reason,
      failureDetail: clip(detail, 500),
      alertId: opts.alertId ?? d.alertId,
      ...(recoveredAt !== null ? { recoveredAt: new Date(recoveredAt), recoveryMs: Math.max(0, recoveredAt - failedAt) } : {}),
      updatedAt: new Date(),
    })
    .where(eq(devtoolsDeployments.id, d.id));
}

const label = (d: Pick<DeploymentRow, 'version' | 'sha'>) => d.version ?? shortSha(d.sha) ?? 'unknown version';

/** Rollbacks (explicit, or an older version redeployed) and hotfixes fail the deploys they replace. */
async function detectFailures(ctx: Ctx, d: DeploymentRow, now: number): Promise<void> {
  const settings = await doraSettings(ctx);
  const windowStart = new Date(d.startedAt.getTime() - settings.rollbackWindowHours * HOUR);
  const recent = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(and(scopeOf(d), eq(devtoolsDeployments.status, 'success'), lt(devtoolsDeployments.startedAt, d.startedAt), gte(devtoolsDeployments.startedAt, windowStart), ne(devtoolsDeployments.id, d.id)))
    .orderBy(desc(devtoolsDeployments.startedAt))
    .limit(50);
  const recoveredAt = (d.finishedAt ?? d.statusAt).getTime();
  const same = (o: DeploymentRow) => (d.sha && o.sha ? shaMatch(d.sha, o.sha) : Boolean(d.version && o.version && d.version === o.version));
  // The newest earlier deploy of this version; everything after it was replaced.
  const targetIdx = recent.findIndex(same);
  let replaced: DeploymentRow[] = [];
  if (targetIdx > 0) replaced = recent.slice(0, targetIdx);
  else if (d.rollback && recent.length && targetIdx !== 0) replaced = [recent[0]!];
  if (replaced.length) {
    for (const o of replaced) {
      if (!o.failed) await markFailed(ctx, o, 'rollback', `Rolled back to ${label(d)}`, { recoveredAt });
    }
    await ctx.db.update(devtoolsDeployments).set({ rollback: true, rollbackOfId: replaced[0]!.id }).where(eq(devtoolsDeployments.id, d.id));
    for (const o of replaced) await refresh(ctx, o.id, now);
    return;
  }
  const hotfixLabels = new Set(settings.hotfixLabels.map((l) => l.toLowerCase()));
  if (!hotfixLabels.size || !recent.length) return;
  let isHotfix = d.labels.some((l) => hotfixLabels.has(l.toLowerCase()));
  if (!isHotfix && d.repo) {
    const prNumbers = (await ctx.db.select({ n: devtoolsDeploymentChanges.prNumber }).from(devtoolsDeploymentChanges).where(eq(devtoolsDeploymentChanges.deploymentId, d.id)))
      .map((r) => r.n)
      .filter((n): n is number => n !== null);
    if (prNumbers.length) {
      const prs = await ctx.db
        .select({ labels: devtoolsPullRequests.labels })
        .from(devtoolsPullRequests)
        .where(and(eq(devtoolsPullRequests.repo, d.repo), inArray(devtoolsPullRequests.number, prNumbers)));
      isHotfix = prs.some((p) => p.labels.some((l) => hotfixLabels.has(l.toLowerCase())));
    }
  }
  const prev = recent[0]!;
  if (isHotfix && !prev.failed) {
    await markFailed(ctx, prev, 'hotfix', `Fixed by hotfix deployment ${label(d)}`, { recoveredAt });
    await refresh(ctx, prev.id, now);
  }
}

/** A successful deploy recovers earlier failed deploys of the same service and environment. */
async function recoverEarlier(ctx: Ctx, d: DeploymentRow, now: number): Promise<void> {
  if (d.failed) return;
  const recoveredAt = (d.finishedAt ?? d.statusAt).getTime();
  const open = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(
      and(
        scopeOf(d),
        eq(devtoolsDeployments.failed, true),
        isNull(devtoolsDeployments.recoveredAt),
        lt(devtoolsDeployments.startedAt, d.startedAt),
        gte(devtoolsDeployments.startedAt, new Date(d.startedAt.getTime() - 30 * DAY)),
      ),
    )
    .limit(100);
  for (const o of open) {
    const failedAt = (o.finishedAt ?? o.statusAt).getTime();
    await ctx.db
      .update(devtoolsDeployments)
      .set({ recoveredAt: new Date(recoveredAt), recoveryMs: Math.max(0, recoveredAt - failedAt), updatedAt: new Date() })
      .where(eq(devtoolsDeployments.id, o.id));
    await refresh(ctx, o.id, now);
  }
}

/** On-call services whose alerts count against a telemetry service's deployments. */
async function oncallServiceIds(ctx: Ctx, service: string, map: Array<{ service: string; oncallServiceId: string }>): Promise<string[]> {
  const ids = new Set(map.filter((m) => m.service === service).map((m) => m.oncallServiceId));
  const [def] = await ctx.db.select({ id: serviceDefinitions.oncallServiceId }).from(serviceDefinitions).where(eq(serviceDefinitions.service, service));
  if (def?.id) ids.add(def.id);
  if (!ids.size) {
    const named = await ctx.db.select({ id: services.id }).from(services).where(sql`lower(${services.name}) = ${service.toLowerCase()}`);
    for (const s of named) ids.add(s.id);
  }
  return [...ids];
}

/**
 * Marks successful production deploys as failed when an alert fires on the mapped on-call service
 * within the alert window, and recovers alert-failed deploys when the alert resolves.
 */
export async function checkDeploymentAlerts(ctx: Ctx, now = Date.now()): Promise<number> {
  const settings = await doraSettings(ctx);
  const windowMs = settings.alertWindowMinutes * MINUTE;
  let changed = 0;
  const pending = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(
      and(
        eq(devtoolsDeployments.status, 'success'),
        eq(devtoolsDeployments.failed, false),
        isNull(devtoolsDeployments.alertCheckedAt),
        isNotNull(devtoolsDeployments.service),
        inArray(devtoolsDeployments.env, settings.prodEnvs.length ? settings.prodEnvs : ['prod']),
        gte(devtoolsDeployments.startedAt, new Date(now - windowMs - 2 * DAY)),
      ),
    )
    .limit(200);
  for (const d of pending) {
    const from = (d.finishedAt ?? d.statusAt).getTime();
    const until = from + windowMs;
    const ids = await oncallServiceIds(ctx, d.service!, settings.serviceMap);
    let alert: { id: number; summary: string; createdAt: Date } | undefined;
    if (ids.length) {
      [alert] = await ctx.db
        .select({ id: alerts.id, summary: alerts.summary, createdAt: alerts.createdAt })
        .from(alerts)
        .where(and(inArray(alerts.serviceId, ids), gte(alerts.createdAt, new Date(from)), lte(alerts.createdAt, new Date(Math.min(until, now)))))
        .orderBy(asc(alerts.createdAt))
        .limit(1);
    }
    if (alert) {
      const mins = Math.max(1, Math.round((alert.createdAt.getTime() - from) / MINUTE));
      await markFailed(ctx, d, 'alert', `Alert #${alert.id} "${clip(alert.summary, 200)}" fired ${mins} min after the deploy`, { alertId: alert.id });
      await ctx.db.update(devtoolsDeployments).set({ alertCheckedAt: new Date(now) }).where(eq(devtoolsDeployments.id, d.id));
      await refresh(ctx, d.id, now);
      changed++;
    } else if (now >= until) {
      await ctx.db.update(devtoolsDeployments).set({ alertCheckedAt: new Date(now) }).where(eq(devtoolsDeployments.id, d.id));
    }
  }
  const open = await ctx.db
    .select({ id: devtoolsDeployments.id, finishedAt: devtoolsDeployments.finishedAt, statusAt: devtoolsDeployments.statusAt, resolvedAt: alerts.resolvedAt })
    .from(devtoolsDeployments)
    .innerJoin(alerts, eq(alerts.id, devtoolsDeployments.alertId))
    .where(and(eq(devtoolsDeployments.failureReason, 'alert'), isNull(devtoolsDeployments.recoveredAt), isNotNull(alerts.resolvedAt)))
    .limit(200);
  for (const o of open) {
    const failedAt = (o.finishedAt ?? o.statusAt).getTime();
    const at = o.resolvedAt!.getTime();
    await ctx.db.update(devtoolsDeployments).set({ recoveredAt: new Date(at), recoveryMs: Math.max(0, at - failedAt) }).where(eq(devtoolsDeployments.id, o.id));
    await refresh(ctx, o.id, now);
    changed++;
  }
  return changed;
}

export interface IncidentInput {
  /** Sender's incident id (stable across the "started" and "resolved" reports). */
  id: string | null;
  name: string | null;
  severity: string | null;
  services: string[];
  team: string | null;
  /** Provider environment name; production environments when absent. */
  env: string | null;
  version: string | null;
  sha: string | null;
  startedAt: number;
  finishedAt: number | null;
}

const INCIDENT_LOOKBACK_MS = 7 * DAY;

/**
 * A production incident reported for services (Datadog DORA failure events) counts against the
 * deployment that most likely caused it: the deploy of the reported version or commit, else the
 * latest successful deploy of an impacted service before the incident started (within 7 days).
 * It is recovered when the incident finished; a later report of the same incident updates recovery.
 * Returns the deployment ids it was attributed to.
 */
export async function attributeIncident(ctx: Ctx, source: IngestSource, f: IncidentInput, now = Date.now()): Promise<string[]> {
  let names = uniq(f.services.map((s) => s.trim()).filter(Boolean)).slice(0, 50);
  if (!names.length && f.team) {
    const owned = await ctx.db
      .select({ service: serviceDefinitions.service })
      .from(serviceDefinitions)
      .where(sql`lower(${serviceDefinitions.team}) = ${f.team.toLowerCase()}`)
      .limit(200);
    names = owned.map((o) => o.service);
  }
  if (!names.length) return [];
  const settings = await doraSettings(ctx);
  const envs = f.env ? [resolveEnv(source.config, f.env)] : settings.prodEnvs.length ? settings.prodEnvs : ['prod'];
  const d = devtoolsDeployments;
  const rows = await ctx.db
    .select()
    .from(d)
    .where(
      and(
        inArray(d.service, names),
        inArray(d.env, envs),
        eq(d.status, 'success'),
        lte(d.startedAt, new Date(f.startedAt)),
        gte(d.startedAt, new Date(f.startedAt - INCIDENT_LOOKBACK_MS)),
      ),
    )
    .orderBy(desc(d.startedAt))
    .limit(200);
  const pinned = Boolean(f.sha || f.version);
  const cause = pinned ? rows.find((r) => (f.sha && shaMatch(f.sha.toLowerCase(), r.sha)) || (f.version && r.version === f.version)) : rows[0];
  if (!cause) return [];
  // Already counted for another reason (a rollback, an alert…): keep that explanation.
  if (cause.failed && cause.failureReason !== 'incident') return [cause.id];
  const what = f.name ? `Incident "${clip(f.name, 200)}"` : f.id ? `Incident ${clip(f.id, 128)}` : 'An incident';
  const after = Math.max(0, Math.round((f.startedAt - (cause.finishedAt ?? cause.statusAt).getTime()) / MINUTE));
  const detail = `${what}${f.severity ? ` (${clip(f.severity, 40)})` : ''} started ${after < 120 ? `${after} min` : `${Math.round(after / 60)} h`} after the deploy`;
  await markFailed(ctx, cause, 'incident', detail, { recoveredAt: f.finishedAt, failedAt: f.startedAt });
  await refresh(ctx, cause.id, now);
  return [cause.id];
}

/** Manual override from the UI: mark a deployment failed (or clear the mark). */
export async function setDeploymentFailed(ctx: Ctx, id: string, failed: boolean, detail: string | null, now = Date.now()): Promise<DeploymentRow | undefined> {
  const d = await load(ctx, id);
  if (!d) return undefined;
  if (failed) await markFailed(ctx, d, 'manual', detail?.trim() || 'Marked failed by a user');
  else
    await ctx.db
      .update(devtoolsDeployments)
      .set({ failed: false, failureReason: null, failureDetail: null, recoveredAt: null, recoveryMs: null, alertId: null, updatedAt: new Date() })
      .where(eq(devtoolsDeployments.id, id));
  await refresh(ctx, id, now);
  return load(ctx, id);
}

/**
 * The "map this repository" fix-it: adds a repository → service rule to every integration that
 * reported deployments of the repository, and assigns the service to its unmapped deployments.
 */
export async function mapRepository(ctx: Ctx, repo: string, service: string, now = Date.now()): Promise<{ deployments: number; integrations: number }> {
  const d = devtoolsDeployments;
  const sources = await ctx.db.selectDistinct({ id: d.integrationId }).from(d).where(and(eq(d.repo, repo), isNotNull(d.integrationId)));
  let integrations = 0;
  for (const { id } of sources) {
    const [row] = await ctx.db.select().from(devtoolsIntegrations).where(eq(devtoolsIntegrations.id, id!));
    if (!row) continue;
    const config = normalizeConfig(row.config);
    if (config.services.some((r) => r.match === repo && r.service === service)) continue;
    const services = [{ match: repo, service }, ...config.services.filter((r) => r.match !== repo)];
    await ctx.db.update(devtoolsIntegrations).set({ config: { ...config, services }, updatedAt: new Date(now) }).where(eq(devtoolsIntegrations.id, row.id));
    integrations++;
  }
  const updated = await ctx.db
    .update(d)
    .set({ service, updatedAt: new Date(now) })
    .where(and(eq(d.repo, repo), isNull(d.service)))
    .returning({ id: d.id });
  rememberService(ctx, service);
  for (const u of updated) await refresh(ctx, u.id, now);
  return { deployments: updated.length, integrations };
}

// ---------------------------------------------------------------- APM version reconciliation

/**
 * Deployments without an explicit version adopt the version APM saw appear during the rollout, so
 * deploy markers, version comparisons and the deployment line up.
 */
export async function reconcileVersions(ctx: Ctx, now = Date.now()): Promise<number> {
  const list = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(
      and(
        eq(devtoolsDeployments.status, 'success'),
        isNotNull(devtoolsDeployments.service),
        sql`${devtoolsDeployments.meta} ->> 'versionFromSha' = 'true'`,
        sql`${devtoolsDeployments.meta} ->> 'reconciled' is null`,
        gte(devtoolsDeployments.startedAt, new Date(now - DAY)),
      ),
    )
    .limit(100);
  let adopted = 0;
  for (const d of list) {
    const from = d.startedAt.getTime() - 5 * MINUTE;
    const until = (d.finishedAt ?? d.statusAt).getTime() + 30 * MINUTE;
    const found = await query<{ version: string }>(
      ctx,
      sql`select distinct version from apm_versions
          where service = ${d.service} and version <> '' and first_seen_at >= ${new Date(from).toISOString()}::timestamptz and first_seen_at <= ${new Date(until).toISOString()}::timestamptz
          limit 3`,
    );
    const versions = found.map((r) => r.version);
    const done = now > until;
    if (versions.length === 1) {
      const meta: Record<string, unknown> = { ...d.meta, reconciled: true, versionFromApm: true };
      delete meta.versionFromSha;
      await ctx.db.update(devtoolsDeployments).set({ version: versions[0]!, meta }).where(eq(devtoolsDeployments.id, d.id));
      await refresh(ctx, d.id, now);
      adopted++;
    } else if (done) {
      await ctx.db.update(devtoolsDeployments).set({ meta: { ...d.meta, reconciled: true } }).where(eq(devtoolsDeployments.id, d.id));
    }
  }
  return adopted;
}

// ---------------------------------------------------------------- change events

function stateHash(parts: unknown[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
}

function versionVariants(d: DeploymentRow): string[] {
  const out = new Set<string>();
  if (d.version) {
    const bare = d.version.replace(/^v/i, '');
    out.add(d.version).add(bare).add(`v${bare}`);
  }
  if (d.sha) for (const n of [7, 8, 10, 12, 40]) out.add(d.sha.slice(0, n));
  return [...out].filter(Boolean);
}

const fmtDuration = (ms: number) => {
  if (ms < MINUTE) return `${Math.round(ms / 1000)}s`;
  if (ms < HOUR) return `${Math.round(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h ${Math.round((ms % HOUR) / MINUTE)}m`;
  return `${Math.floor(ms / DAY)}d ${Math.round((ms % DAY) / HOUR)}h`;
};

export function deploymentTitle(d: Pick<DeploymentRow, 'service' | 'repo' | 'version' | 'env' | 'status' | 'rollback' | 'failed' | 'failureReason'>): string {
  const name = d.service ?? d.repo ?? 'unknown service';
  const ver = d.version ? ` ${d.version}` : '';
  let title: string;
  switch (d.status) {
    case 'pending':
      title = `Deployment of ${name}${ver} to ${d.env} queued`;
      break;
    case 'running':
      title = `Deploying ${name}${ver} to ${d.env}`;
      break;
    case 'failed':
      title = `Deployment of ${name}${ver} to ${d.env} failed`;
      break;
    case 'canceled':
      title = `Deployment of ${name}${ver} to ${d.env} canceled`;
      break;
    default:
      title = d.rollback ? `Rolled back ${name} to${ver || ' an earlier version'} in ${d.env}` : `Deployed ${name}${ver} to ${d.env}`;
  }
  if (d.status === 'success' && d.failed && d.failureReason) title += ` (${FAILURE_REASON_LABELS[d.failureReason as FailureReason] ?? 'failed'})`;
  return title;
}

async function syncDeploymentEvent(ctx: Ctx, d: DeploymentRow): Promise<void> {
  const title = deploymentTitle(d);
  const changes = await ctx.db
    .select()
    .from(devtoolsDeploymentChanges)
    .where(eq(devtoolsDeploymentChanges.deploymentId, d.id))
    .orderBy(desc(devtoolsDeploymentChanges.mergedAt))
    .limit(10);
  const lines: string[] = [];
  if (d.repo) {
    const sha = d.sha ? ` at [\`${shortSha(d.sha)}\`](${commitUrl(d.repoUrl, d.sha) ?? ''})` : '';
    lines.push(`**Repository:** ${d.repoUrl ? `[${d.repo}](${d.repoUrl})` : d.repo}${sha}`);
  }
  if (d.prCount || d.commitCount) {
    const lead = d.leadTimeMs !== null ? ` · median lead time ${fmtDuration(d.leadTimeMs)}` : '';
    lines.push(`**Changes:** ${d.prCount} pull request${d.prCount === 1 ? '' : 's'}, ${d.commitCount} commit${d.commitCount === 1 ? '' : 's'}${lead}`);
    for (const c of changes) {
      const name = c.kind === 'pr' ? `#${c.prNumber} ${c.title}` : `${shortSha(c.sha)} ${c.title}`;
      lines.push(`- ${c.url ? `[${name}](${c.url})` : name}${c.author ? ` (${c.author})` : ''}`);
    }
  }
  if (d.failed) lines.push(`**Change failure:** ${FAILURE_REASON_LABELS[d.failureReason as FailureReason] ?? 'failed'}${d.failureDetail ? ` — ${d.failureDetail}` : ''}`);
  if (d.recoveryMs !== null) lines.push(`**Recovered** after ${fmtDuration(d.recoveryMs)}`);
  if (d.description) lines.push('', d.description);
  const alertType = d.status === 'failed' ? 'error' : d.status === 'canceled' || d.failed ? 'warning' : d.status === 'success' ? 'success' : 'info';
  const tags: Record<string, string> = { deployment_id: d.id, status: d.status, provider: d.providers.join(','), env: d.env };
  if (d.service) tags.service = d.service;
  if (d.version) tags.version = d.version;
  if (d.repo) tags.repo = d.repo;
  if (d.sha) tags.sha = d.sha;
  if (d.failed && d.failureReason) tags.change_failure = d.failureReason;
  if (d.rollback) tags.rollback = 'true';
  const dedupKey = `deploy:${d.id}:${stateHash([title, d.status, d.failed, d.failureReason, d.version, d.finishedAt?.getTime() ?? null, d.prCount, d.commitCount, d.recoveryMs])}`;
  const fullKey = `${d.provider}:${dedupKey}`;
  if (fullKey === d.eventKey) return;
  if (d.eventKey) await ctx.db.delete(changeEvents).where(eq(changeEvents.dedupKey, d.eventKey));
  if (d.service && (d.status === 'success' || d.status === 'running')) {
    const variants = versionVariants(d);
    if (variants.length) {
      await ctx.db
        .delete(changeEvents)
        .where(
          and(
            eq(changeEvents.source, 'apm'),
            eq(changeEvents.kind, 'deployment'),
            eq(changeEvents.service, d.service),
            inArray(changeEvents.version, variants),
            gte(changeEvents.ts, new Date(d.startedAt.getTime() - 6 * HOUR)),
            lte(changeEvents.ts, new Date((d.finishedAt ?? d.statusAt).getTime() + 2 * HOUR)),
          ),
        );
    }
  }
  const stored = await recordChangeEvents(ctx, [
    {
      timestamp: (d.finishedAt ?? d.startedAt).getTime(),
      kind: 'deployment',
      title,
      text: lines.join('\n'),
      service: d.service,
      env: d.env,
      version: d.version,
      tags,
      source: d.provider,
      url: d.url,
      author: d.author,
      alertType,
      dedupKey,
      aggregationKey: `deploy:${d.service ?? d.repo}:${d.env}:${d.version ?? shortSha(d.sha)}`,
    },
  ]);
  await ctx.db.update(devtoolsDeployments).set({ eventKey: stored ? fullKey : null }).where(eq(devtoolsDeployments.id, d.id));
}

// ---------------------------------------------------------------- DORA metrics

async function emitDoraMetrics(ctx: Ctx, d: DeploymentRow, now: number): Promise<void> {
  const emitted = new Set(d.emitted);
  const samples: MetricSampleInput[] = [];
  const tags: Record<string, string> = { env: d.env, provider: d.provider };
  if (d.service) tags.service = d.service;
  if (d.repo) tags.repo = d.repo;
  const finishedAt = (d.finishedAt ?? d.statusAt).getTime();
  if ((d.status === 'success' || d.status === 'failed') && !emitted.has('deploy')) {
    samples.push({ name: 'dora.deployments', kind: 'count', timestamp: finishedAt, value: 1, tags: { ...tags, status: d.status } });
    emitted.add('deploy');
  }
  if (d.status === 'success' && d.leadTimeMs !== null && !emitted.has('lead_time')) {
    const lead = await ctx.db.select({ ms: devtoolsDeploymentChanges.leadTimeMs }).from(devtoolsDeploymentChanges).where(eq(devtoolsDeploymentChanges.deploymentId, d.id));
    const observations = lead.map((r) => r.ms / 1000);
    if (observations.length) {
      samples.push({ name: 'dora.lead_time', kind: 'distribution', timestamp: finishedAt, value: observations[0]!, observations, tags, unit: 'second' });
      emitted.add('lead_time');
    }
  }
  if (d.failed && !emitted.has('failure')) {
    samples.push({ name: 'dora.change_failures', kind: 'count', timestamp: Math.max(finishedAt, Math.min(now, finishedAt + DAY)), value: 1, tags: { ...tags, reason: d.failureReason ?? 'status' } });
    emitted.add('failure');
  }
  if (d.recoveryMs !== null && d.recoveredAt && !emitted.has('recovery')) {
    samples.push({ name: 'dora.recovery_time', kind: 'distribution', timestamp: d.recoveredAt.getTime(), value: d.recoveryMs / 1000, tags, unit: 'second' });
    emitted.add('recovery');
  }
  if (!samples.length) return;
  await ingestMetrics(ctx, samples, METRIC_OPTS(now));
  usageMeter(ctx).record('metrics', 'devtools', samples.length, 0, 0, now);
  await ctx.db.update(devtoolsDeployments).set({ emitted: [...emitted] }).where(eq(devtoolsDeployments.id, d.id));
}
