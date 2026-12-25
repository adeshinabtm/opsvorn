// Applying recommendations: change records (patch, kubectl, Helm, manual), dry-run proposals,
// reverts, change events for the timeline, and pull requests against a repository snapshot
// (draft output, or a real GitHub pull request when configured).
import { and, desc, eq } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { resolveAlert } from '../../engine/alerts';
import { rightsizingChanges, rightsizingRecommendations, rightsizingSnapshots } from '../../db/schema';
import { badRequest, conflict, errorMessage, HttpError } from '../../lib/util';
import {
  displayCpu,
  displayMemory,
  type ApplyMethod,
  type ContainerSpecChange,
  type OptChange,
  type PatchFormat,
  type PullRequestInfo,
  type WorkloadRecommendation,
} from '../../shared/optimization';
import { recordChangeEvents } from '../intake/changes';
import { buildPullRequest, containerEdits, renderPatch, replicaTarget, type RepoFile } from './patch';
import { changeRow, getChange, getSettings, githubToken, recommendationRow, toChange, toRecommendation } from './store';

const HOUR = 3_600_000;
const NOT_APPLICABLE = new Set(['none', 'insufficient_data', 'excluded']);

const FORMAT_OF: Partial<Record<ApplyMethod, PatchFormat>> = { patch: 'patch', kubectl: 'kubectl', helm: 'helm', auto: 'kubectl', manual: 'kubectl' };

/** Containers whose requests or limits change. */
export function specChanges(rec: WorkloadRecommendation): ContainerSpecChange[] {
  const edits = containerEdits(rec);
  return rec.containers.filter((c) => edits[c.name]).map((c) => ({ name: c.name, before: c.current, after: c.recommended }));
}

function replicaChange(rec: WorkloadRecommendation): OptChange['replicas'] {
  const after = replicaTarget(rec);
  if (after === null) return null;
  const before = rec.scaling?.desiredReplicas ?? (rec.replicas.current === null ? null : Math.round(rec.replicas.current));
  return { before, after };
}

const describe = (c: ContainerSpecChange) =>
  `${c.name}: CPU ${displayCpu(c.before.requests.cpu)} → ${displayCpu(c.after.requests.cpu)}, memory ${displayMemory(c.before.requests.memory)} → ${displayMemory(c.after.requests.memory)}`;

async function recordEvent(ctx: Ctx, rec: { cluster: string; namespace: string; kind: string; name: string; service: string | null }, change: { id: string; containers: ContainerSpecChange[]; replicas: OptChange['replicas'] }, title: string, at: number, author: string | null) {
  const lines = change.containers.map((c) => `- ${describe(c)}`);
  if (change.replicas) lines.push(`- replicas: ${change.replicas.before ?? '?'} → ${change.replicas.after}`);
  try {
    await recordChangeEvents(ctx, [
      {
        timestamp: at,
        kind: 'config',
        title,
        text: lines.join('\n'),
        service: rec.service,
        tags: { kube_cluster_name: rec.cluster, kube_namespace: rec.namespace, kube_kind: rec.kind.toLowerCase(), kube_workload: rec.name, source: 'rightsizing' },
        source: 'rightsizing',
        url: `/optimization/changes?change=${change.id}`,
        author,
        alertType: 'info',
        dedupKey: `rightsizing:${change.id}`,
      },
    ]);
  } catch (err) {
    ctx.log.debug(`rightsizing: change event not recorded: ${errorMessage(err)}`);
  }
}

export interface ApplyInput {
  method: ApplyMethod;
  note?: string | null;
  userId: string | null;
  userName?: string | null;
  now?: number;
}

/** Records that a recommendation was applied and starts watching the workload. */
export async function applyRecommendation(ctx: Ctx, recId: string, input: ApplyInput): Promise<OptChange> {
  const row = await recommendationRow(ctx, recId);
  const rec = toRecommendation(row);
  if (NOT_APPLICABLE.has(rec.action)) throw badRequest('There is nothing to apply for this workload.');
  if (rec.status === 'applied') throw conflict('This recommendation is already applied.');
  if (input.method === 'pull_request') throw badRequest('Open a pull request instead.');
  const settings = await getSettings(ctx);
  const now = input.now ?? Date.now();
  const containers = specChanges(rec);
  const replicas = replicaChange(rec);
  const [change] = await ctx.db
    .insert(rightsizingChanges)
    .values({
      key: rec.key,
      recommendationId: rec.id,
      cluster: rec.cluster,
      namespace: rec.namespace,
      kind: rec.kind,
      name: rec.name,
      service: rec.service,
      method: input.method,
      status: 'applied',
      containers,
      replicas,
      monthlySavings: rec.cost.savings,
      note: input.note?.trim() || null,
      verifyStatus: 'watching',
      verifyUntil: new Date(now + settings.verificationHours * HOUR),
      verification: { windowHours: settings.verificationHours, checks: [], verdict: null, checkedAt: null },
      artifact: renderPatch(rec, FORMAT_OF[input.method] ?? 'kubectl'),
      appliedBy: input.userId,
      appliedAt: new Date(now),
    })
    .returning();
  await ctx.db
    .update(rightsizingRecommendations)
    .set({ status: 'applied', appliedAt: new Date(now), dismissedAt: null, dismissedBy: null, dismissReason: null })
    .where(eq(rightsizingRecommendations.id, rec.id));
  await recordEvent(ctx, rec, { id: change!.id, containers, replicas }, `Rightsized ${rec.kind} ${rec.namespace}/${rec.name}`, now, input.userName ?? null);
  return getChange(ctx, change!.id);
}

/** Dry-run auto-apply: records the change it would make (once per distinct target). */
export async function proposeChange(ctx: Ctx, rec: WorkloadRecommendation, now = Date.now()): Promise<boolean> {
  const containers = specChanges(rec);
  const replicas = replicaChange(rec);
  if (!containers.length && !replicas) return false;
  const [last] = await ctx.db
    .select({ containers: rightsizingChanges.containers, replicas: rightsizingChanges.replicas })
    .from(rightsizingChanges)
    .where(and(eq(rightsizingChanges.key, rec.key), eq(rightsizingChanges.status, 'proposed'), eq(rightsizingChanges.method, 'auto')))
    .orderBy(desc(rightsizingChanges.appliedAt))
    .limit(1);
  if (last && JSON.stringify(last.containers) === JSON.stringify(containers) && JSON.stringify(last.replicas ?? null) === JSON.stringify(replicas)) return false;
  await ctx.db.insert(rightsizingChanges).values({
    key: rec.key,
    recommendationId: rec.id,
    cluster: rec.cluster,
    namespace: rec.namespace,
    kind: rec.kind,
    name: rec.name,
    service: rec.service,
    method: 'auto',
    status: 'proposed',
    containers,
    replicas,
    monthlySavings: rec.cost.savings,
    note: 'Dry run: auto-apply would make this change. Nothing was applied.',
    verifyStatus: 'skipped',
    verification: { windowHours: 0, checks: [], verdict: 'Dry run: not applied, nothing to verify.', checkedAt: null },
    artifact: renderPatch(rec, 'kubectl'),
    appliedAt: new Date(now),
  });
  return true;
}

/** A proposed change (pull request or dry run) went live: start verification from now. */
export async function markApplied(ctx: Ctx, changeId: string, userId: string | null, now = Date.now()): Promise<OptChange> {
  const row = await changeRow(ctx, changeId);
  if (row.status !== 'proposed') throw conflict('Only proposed changes can be marked as applied.');
  const settings = await getSettings(ctx);
  await ctx.db
    .update(rightsizingChanges)
    .set({
      status: 'applied',
      appliedAt: new Date(now),
      appliedBy: userId ?? row.appliedBy,
      verifyStatus: 'watching',
      verifyUntil: new Date(now + settings.verificationHours * HOUR),
      verification: { windowHours: settings.verificationHours, checks: [], verdict: null, checkedAt: null },
    })
    .where(eq(rightsizingChanges.id, row.id));
  if (row.recommendationId) {
    await ctx.db.update(rightsizingRecommendations).set({ status: 'applied', appliedAt: new Date(now) }).where(eq(rightsizingRecommendations.id, row.recommendationId));
  }
  await recordEvent(ctx, row, { id: row.id, containers: row.containers ?? [], replicas: row.replicas ?? null }, `Rightsized ${row.kind} ${row.namespace}/${row.name}`, now, null);
  return getChange(ctx, row.id);
}

/** Rolls an applied change back: a new change with before and after swapped. */
export async function revertChange(ctx: Ctx, changeId: string, input: { userId: string | null; userName?: string | null; note?: string | null; now?: number }): Promise<OptChange> {
  const row = await changeRow(ctx, changeId);
  if (row.status !== 'applied' || row.revertOf) throw conflict('Only applied changes can be reverted.');
  const now = input.now ?? Date.now();
  const containers: ContainerSpecChange[] = (row.containers ?? []).map((c) => ({ name: c.name, before: c.after, after: c.before }));
  const replicas = row.replicas ? { before: row.replicas.after, after: row.replicas.before } : null;
  const artifact = revertArtifact(row.kind, row.namespace, row.name, containers, replicas);
  const [revert] = await ctx.db
    .insert(rightsizingChanges)
    .values({
      key: row.key,
      recommendationId: row.recommendationId,
      cluster: row.cluster,
      namespace: row.namespace,
      kind: row.kind,
      name: row.name,
      service: row.service,
      method: 'manual',
      status: 'applied',
      containers,
      replicas,
      monthlySavings: -row.monthlySavings,
      note: input.note?.trim() || `Revert of the change applied ${row.appliedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC.`,
      verifyStatus: 'skipped',
      verification: { windowHours: 0, checks: [], verdict: 'Revert: back to the previous requests and limits.', checkedAt: null },
      revertOf: row.id,
      artifact,
      appliedBy: input.userId,
      appliedAt: new Date(now),
    })
    .returning();
  const verification = (row.verification ?? {}) as Record<string, unknown>;
  await ctx.db
    .update(rightsizingChanges)
    .set({
      status: 'reverted',
      revertedBy: revert!.id,
      ...(row.verifyStatus === 'watching'
        ? { verifyStatus: 'skipped', verification: { ...verification, verdict: 'Reverted before the verification window ended.' } }
        : {}),
    })
    .where(eq(rightsizingChanges.id, row.id));
  if (row.recommendationId) {
    await ctx.db.update(rightsizingRecommendations).set({ status: 'open', appliedAt: null }).where(eq(rightsizingRecommendations.id, row.recommendationId));
  }
  if (row.alertId !== null) {
    try {
      await resolveAlert(ctx, row.alertId, { via: 'rightsizing', name: 'Opsvorn', userId: input.userId });
    } catch (err) {
      ctx.log.debug(`rightsizing: alert ${row.alertId} not resolved: ${errorMessage(err)}`);
    }
  }
  await recordEvent(ctx, row, { id: revert!.id, containers, replicas }, `Reverted rightsizing of ${row.kind} ${row.namespace}/${row.name}`, now, input.userName ?? null);
  return getChange(ctx, revert!.id);
}

const KUBE_KIND: Record<string, string> = { Deployment: 'deployment', StatefulSet: 'statefulset', DaemonSet: 'daemonset', ReplicaSet: 'replicaset', CronJob: 'cronjob', Job: 'job', Pod: 'pod' };

function revertArtifact(kind: string, ns: string, name: string, containers: ContainerSpecChange[], replicas: OptChange['replicas']): string {
  const target = `${KUBE_KIND[kind] ?? kind.toLowerCase()}/${name}`;
  const lines = containers.map((c) => {
    const req = [
      c.after.requests.cpu !== null ? `cpu=${cpuQ(c.after.requests.cpu)}` : null,
      c.after.requests.memory !== null ? `memory=${memQ(c.after.requests.memory)}` : null,
    ].filter(Boolean);
    const lim = [
      c.after.limits.cpu !== null ? `cpu=${cpuQ(c.after.limits.cpu)}` : null,
      c.after.limits.memory !== null ? `memory=${memQ(c.after.limits.memory)}` : null,
    ].filter(Boolean);
    const parts = [`kubectl -n ${ns} set resources ${target} -c ${c.name}`];
    if (req.length) parts.push(`--requests=${req.join(',')}`);
    if (lim.length) parts.push(`--limits=${lim.join(',')}`);
    return parts.join(' ');
  });
  if (replicas?.after !== null && replicas?.after !== undefined && kind !== 'DaemonSet' && kind !== 'CronJob') lines.push(`kubectl -n ${ns} scale ${target} --replicas=${replicas.after}`);
  return lines.join('\n');
}

const cpuQ = (cores: number) => {
  const milli = Math.round(cores * 1000);
  return milli % 1000 === 0 ? String(milli / 1000) : `${milli}m`;
};
const memQ = (bytes: number) => (bytes % 2 ** 30 === 0 ? `${bytes / 2 ** 30}Gi` : `${Math.ceil(bytes / 2 ** 20)}Mi`);

// ---------------------------------------------------------------- pull requests

/** Files of the newest repository snapshot. */
export async function repoFiles(ctx: Ctx): Promise<{ files: RepoFile[]; snapshot: string | null }> {
  const [snap] = await ctx.db
    .select({ id: rightsizingSnapshots.id, name: rightsizingSnapshots.name, content: rightsizingSnapshots.content })
    .from(rightsizingSnapshots)
    .where(eq(rightsizingSnapshots.kind, 'repo'))
    .orderBy(desc(rightsizingSnapshots.createdAt))
    .limit(1);
  if (!snap) return { files: [], snapshot: null };
  const raw = (snap.content as { files?: unknown }).files;
  const files = Array.isArray(raw)
    ? raw.filter((f): f is RepoFile => !!f && typeof (f as RepoFile).path === 'string' && typeof (f as RepoFile).content === 'string')
    : [];
  return { files, snapshot: snap.name };
}

/** GitHub REST calls for one pull request: branch from the base, commit each file, open the PR. */
export async function openGithubPullRequest(
  cfg: { apiUrl: string; repo: string; token: string },
  pr: PullRequestInfo,
  fetcher: typeof fetch = fetch,
): Promise<{ url: string; number: number }> {
  const api = cfg.apiUrl.replace(/\/+$/, '');
  const repo = cfg.repo.replace(/^\/+|\/+$/g, '');
  const call = async <T>(method: string, path: string, body?: unknown, allow404 = false): Promise<T | null> => {
    const res = await fetcher(`${api}/repos/${repo}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${cfg.token}`,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'Opsvorn-Rightsizing',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (allow404 && res.status === 404) return null;
    const text = await res.text();
    if (!res.ok) {
      let message = text.slice(0, 300);
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? message;
      } catch {
        // not JSON
      }
      throw new HttpError(502, `GitHub ${method} ${path.split('?')[0]} failed (${res.status}): ${message}`);
    }
    return (text ? JSON.parse(text) : {}) as T;
  };
  const enc = encodeURIComponent;
  const ref = await call<{ object: { sha: string } }>('GET', `/git/ref/heads/${pr.base.split('/').map(enc).join('/')}`);
  const sha = ref?.object?.sha;
  if (!sha) throw new HttpError(502, `GitHub: base branch ${pr.base} not found`);
  const existing = await call<{ object: { sha: string } }>('GET', `/git/ref/heads/${pr.branch.split('/').map(enc).join('/')}`, undefined, true);
  if (!existing) await call('POST', '/git/refs', { ref: `refs/heads/${pr.branch}`, sha });
  for (const f of pr.files) {
    const path = f.path.split('/').map(enc).join('/');
    const current = await call<{ sha?: string }>('GET', `/contents/${path}?ref=${enc(pr.branch)}`, undefined, true);
    await call('PUT', `/contents/${path}`, {
      message: `${pr.title}\n\n${f.path}`,
      content: Buffer.from(f.after, 'utf8').toString('base64'),
      branch: pr.branch,
      ...(current?.sha ? { sha: current.sha } : {}),
    });
  }
  const opened = await call<{ html_url: string; number: number }>('POST', '/pulls', { title: pr.title, body: pr.body, head: pr.branch, base: pr.base });
  if (!opened?.html_url) throw new HttpError(502, 'GitHub did not return the pull request');
  return { url: opened.html_url, number: opened.number };
}

let githubFetch: typeof fetch = (...args) => fetch(...args);

/** Tests swap the fetch used for GitHub. */
export function setGithubFetch(f: typeof fetch | null) {
  githubFetch = f ?? ((...args) => fetch(...args));
}

/**
 * The pull request for a recommendation. `open: false` previews it; `open: true` opens it on GitHub
 * when configured (else keeps the draft) and records a proposed change carrying it.
 */
export async function pullRequestFor(
  ctx: Ctx,
  recId: string,
  input: { open: boolean; userId: string | null; branch?: string; now?: number },
): Promise<{ pullRequest: PullRequestInfo; change: OptChange | null; snapshot: string | null }> {
  const rec = toRecommendation(await recommendationRow(ctx, recId));
  if (NOT_APPLICABLE.has(rec.action)) throw badRequest('There is nothing to change for this workload.');
  const settings = await getSettings(ctx);
  const { files, snapshot } = await repoFiles(ctx);
  const link = `${ctx.config.baseUrl.replace(/\/$/, '')}/optimization/workloads/${rec.id}`;
  const pr = buildPullRequest(rec, files, { base: settings.pullRequest.baseBranch || 'main', branch: input.branch, link });
  if (!snapshot) pr.warnings.unshift('No repository snapshot uploaded: the pull request adds a patch file. Upload your manifests or Helm values under Snapshots.');
  if (!input.open) return { pullRequest: pr, change: null, snapshot };
  if (settings.pullRequest.provider === 'github') {
    const token = await githubToken(ctx);
    if (!settings.pullRequest.repo || !token) throw badRequest('Set the GitHub repository and token in the optimization settings first.');
    const opened = await openGithubPullRequest({ apiUrl: settings.pullRequest.apiUrl, repo: settings.pullRequest.repo, token }, pr, githubFetch);
    pr.provider = 'github';
    pr.url = opened.url;
    pr.number = opened.number;
  }
  const now = input.now ?? Date.now();
  const containers = specChanges(rec);
  const [change] = await ctx.db
    .insert(rightsizingChanges)
    .values({
      key: rec.key,
      recommendationId: rec.id,
      cluster: rec.cluster,
      namespace: rec.namespace,
      kind: rec.kind,
      name: rec.name,
      service: rec.service,
      method: 'pull_request',
      status: 'proposed',
      containers,
      replicas: replicaChange(rec),
      monthlySavings: rec.cost.savings,
      note: pr.url ? `Pull request #${pr.number}: mark it applied once it has rolled out.` : 'Draft pull request: mark it applied once merged and rolled out.',
      verifyStatus: 'skipped',
      verification: { windowHours: settings.verificationHours, checks: [], verdict: 'Waiting for the pull request to be merged.', checkedAt: null },
      pullRequest: pr,
      artifact: pr.files.map((f) => `# ${f.path}\n${f.after}`).join('\n'),
      appliedBy: input.userId,
      appliedAt: new Date(now),
    })
    .returning();
  return { pullRequest: pr, change: toChange(change!), snapshot };
}

/** Dismiss or reopen a recommendation. */
export async function setDismissed(ctx: Ctx, recId: string, dismissed: boolean, input: { userId: string | null; reason?: string | null }): Promise<WorkloadRecommendation> {
  const row = await recommendationRow(ctx, recId);
  if (dismissed) {
    await ctx.db
      .update(rightsizingRecommendations)
      .set({ status: 'dismissed', dismissedAt: new Date(), dismissedBy: input.userId, dismissReason: input.reason?.trim() || null })
      .where(eq(rightsizingRecommendations.id, row.id));
  } else if (row.status === 'dismissed') {
    await ctx.db
      .update(rightsizingRecommendations)
      .set({ status: 'open', dismissedAt: null, dismissedBy: null, dismissReason: null })
      .where(eq(rightsizingRecommendations.id, row.id));
  }
  return toRecommendation(await recommendationRow(ctx, recId));
}
