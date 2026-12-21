// Commits and source links. Releases carry the commits that shipped in them (from deployment change
// events, the releases API, or a CommitSource such as a Git integration). Suspect commits are the
// commits of the release an issue appeared or regressed in that touched files in its stack trace.
import { and, eq, sql } from 'drizzle-orm';
import { changeEvents, etCursors, etReleases, serviceDefinitions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { onNewRelease } from './ingest';
import type { ErrorFrame } from './types';
import { isObj, normalizeRelease, repoPath, sourceLink } from './util';

export interface CommitInfo {
  sha: string;
  message?: string;
  author?: string;
  files?: string[];
  url?: string;
  ts?: string;
}

export interface ReleaseCommits {
  commits: CommitInfo[];
  repoUrl: string | null;
}

/** Where commits come from: replace with a Git provider integration (GitHub, GitLab…). */
export interface CommitSource {
  releaseCommits(ctx: Pick<Ctx, 'db'>, service: string, release: string): Promise<ReleaseCommits | null>;
}

/** Default source: commits recorded on the release (deployment events and the releases API). */
export const releaseTableCommits: CommitSource = {
  async releaseCommits(ctx, service, release) {
    const [r] = await ctx.db.select({ commits: etReleases.commits, repoUrl: etReleases.repoUrl }).from(etReleases).where(and(eq(etReleases.service, service), eq(etReleases.version, release)));
    if (!r) return null;
    return { commits: r.commits, repoUrl: r.repoUrl };
  },
};

let commitSource: CommitSource = releaseTableCommits;

/** Plugs a Git provider in (null restores the release table). */
export function setCommitSource(source: CommitSource | null): void {
  commitSource = source ?? releaseTableCommits;
}

export async function releaseCommits(ctx: Pick<Ctx, 'db'>, service: string, release: string): Promise<ReleaseCommits | null> {
  return commitSource.releaseCommits(ctx, service, release);
}

export async function repoUrlOf(ctx: Pick<Ctx, 'db'>, service: string, release?: string | null): Promise<string | null> {
  if (release) {
    const [r] = await ctx.db.select({ repoUrl: etReleases.repoUrl }).from(etReleases).where(and(eq(etReleases.service, service), eq(etReleases.version, release)));
    if (r?.repoUrl) return r.repoUrl;
  }
  const [d] = await ctx.db.select({ repoUrl: serviceDefinitions.repoUrl }).from(serviceDefinitions).where(eq(serviceDefinitions.service, service));
  return d?.repoUrl ?? null;
}

// ---------------------------------------------------------------- suspect commits

export interface SuspectCommit extends CommitInfo {
  release: string;
  /** Files of the commit that appear in the stack trace. */
  matched: Array<{ file: string; frame: number; line: number | null }>;
  score: number;
  url?: string;
}

const pathOf = (f: ErrorFrame) => repoPath(f.mapped?.file ?? f.file ?? '');

/** Whether a commit file and a frame path name the same file (suffix match on whole segments). */
export function samePath(commitFile: string, framePath: string): boolean {
  const a = commitFile.replace(/^\.?\//, '').toLowerCase();
  const b = framePath.replace(/^\.?\//, '').toLowerCase();
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** Scores commits against in-app frames: top frames weigh more; at most `limit` commits. */
export function rankSuspects(frames: ErrorFrame[], release: string, commits: CommitInfo[], repoUrl: string | null, limit = 3): SuspectCommit[] {
  const appFrames = frames.map((f, i) => ({ f, i, path: pathOf(f) })).filter((x) => x.f.inApp && x.path);
  if (!appFrames.length) return [];
  const out: SuspectCommit[] = [];
  for (const c of commits) {
    const matched: SuspectCommit['matched'] = [];
    let score = 0;
    for (const file of c.files ?? []) {
      const hit = appFrames.find((x) => samePath(file, x.path!));
      if (!hit) continue;
      matched.push({ file, frame: hit.i, line: hit.f.mapped?.line ?? hit.f.line });
      score += 1 / (1 + appFrames.indexOf(hit));
    }
    if (!matched.length) continue;
    const url = c.url ?? (repoUrl && /^[0-9a-f]{7,40}$/i.test(c.sha) ? `${repoUrl.replace(/\.git$/, '').replace(/\/+$/, '')}/commit/${c.sha}` : undefined);
    out.push({ ...c, release, matched, score: Math.round(score * 1000) / 1000, ...(url ? { url } : {}) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Suspect commits of an issue: in the release it regressed in, else the one it first appeared in. */
export async function suspectCommits(
  ctx: Pick<Ctx, 'db'>,
  issue: { service: string; firstRelease: string | null; regressedInRelease: string | null; lastRelease: string | null },
  frames: ErrorFrame[],
): Promise<SuspectCommit[]> {
  const releases = [...new Set([issue.regressedInRelease, issue.firstRelease, issue.lastRelease].filter((r): r is string => !!r))];
  for (const release of releases) {
    const rc = await releaseCommits(ctx, issue.service, release);
    if (!rc?.commits.length) continue;
    const ranked = rankSuspects(frames, release, rc.commits, rc.repoUrl ?? (await repoUrlOf(ctx, issue.service)));
    if (ranked.length) return ranked;
  }
  return [];
}

/** Repository links for frames ("open in GitHub"), at the release's commit when known. */
export async function frameLinks(ctx: Pick<Ctx, 'db'>, service: string, release: string | null, frames: ErrorFrame[]): Promise<Array<string | null>> {
  let repoUrl = await repoUrlOf(ctx, service, release);
  let ref: string | null = null;
  if (release) {
    const rc = await releaseCommits(ctx, service, release).catch(() => null);
    ref = rc?.commits[0]?.sha ?? release;
    repoUrl ??= rc?.repoUrl ?? null;
  }
  if (!repoUrl) return frames.map(() => null);
  return frames.map((f) => (f.inApp ? sourceLink(repoUrl, ref, pathOf(f), f.mapped?.line ?? f.line) : null));
}

// ---------------------------------------------------------------- releases from deployments

function commitsFromMeta(meta: Record<string, unknown>): CommitInfo[] {
  const raw = Array.isArray(meta.commits) ? meta.commits : [];
  const out: CommitInfo[] = [];
  for (const c of raw.slice(0, 500)) {
    if (!isObj(c)) continue;
    const sha = typeof c.sha === 'string' ? c.sha : typeof c.id === 'string' ? c.id : null;
    if (!sha) continue;
    const files = Array.isArray(c.files) ? c.files.filter((f): f is string => typeof f === 'string').slice(0, 500) : undefined;
    out.push({
      sha: sha.slice(0, 64),
      ...(typeof c.message === 'string' ? { message: c.message.slice(0, 2000) } : {}),
      ...(typeof c.author === 'string' ? { author: c.author.slice(0, 200) } : isObj(c.author) && typeof c.author.name === 'string' ? { author: c.author.name.slice(0, 200) } : {}),
      ...(files ? { files } : {}),
      ...(typeof c.url === 'string' ? { url: c.url.slice(0, 2000) } : {}),
      ...(typeof c.ts === 'string' ? { ts: c.ts } : typeof c.timestamp === 'string' ? { ts: c.timestamp } : {}),
    });
  }
  return out;
}

export interface ReleaseUpsert {
  service: string;
  version: string;
  deployedAt?: number | null;
  env?: string | null;
  commits?: CommitInfo[];
  repoUrl?: string | null;
  meta?: Record<string, unknown>;
}

/** Records a release (deployments, the releases API); commits replace the stored ones when given. */
export async function upsertRelease(ctx: Pick<Ctx, 'db'>, r: ReleaseUpsert): Promise<{ created: boolean }> {
  const version = normalizeRelease(r.version);
  if (!version || !r.service) return { created: false };
  const at = new Date(r.deployedAt ?? Date.now());
  const envs = r.env ? [r.env] : [];
  const created = await ctx.db
    .insert(etReleases)
    .values({ service: r.service, version, firstSeenAt: at, lastSeenAt: at, deployedAt: r.deployedAt ? at : null, envs, commits: r.commits ?? [], repoUrl: r.repoUrl ?? null, meta: r.meta ?? {} })
    .onConflictDoNothing()
    .returning({ version: etReleases.version });
  if (created.length) {
    await onNewRelease(ctx, r.service, version);
    return { created: true };
  }
  await ctx.db
    .update(etReleases)
    .set({
      ...(r.deployedAt ? { deployedAt: sql`coalesce(least(${etReleases.deployedAt}, ${at.toISOString()}::timestamptz), ${at.toISOString()}::timestamptz)` } : {}),
      firstSeenAt: sql`least(${etReleases.firstSeenAt}, ${at.toISOString()}::timestamptz)`,
      ...(envs.length ? { envs: sql`(select coalesce(jsonb_agg(distinct x order by x), '[]'::jsonb) from jsonb_array_elements_text(${etReleases.envs} || ${JSON.stringify(envs)}::jsonb) as x)` } : {}),
      ...(r.commits?.length ? { commits: r.commits } : {}),
      ...(r.repoUrl ? { repoUrl: r.repoUrl } : {}),
      ...(r.meta && Object.keys(r.meta).length ? { meta: sql`${etReleases.meta} || ${JSON.stringify(r.meta)}::jsonb` } : {}),
    })
    .where(and(eq(etReleases.service, r.service), eq(etReleases.version, version)));
  return { created: false };
}

const DEPLOY_CURSOR = 'releases:change_events';

/** Reads new deployment change events into releases (with their commits). Returns events read. */
export async function syncDeployReleases(ctx: Pick<Ctx, 'db'>, limit = 500): Promise<number> {
  const [cur] = await ctx.db.select({ value: etCursors.value }).from(etCursors).where(eq(etCursors.name, DEPLOY_CURSOR));
  const [afterTs, afterId] = (cur?.value ?? '').split('|');
  const list = await ctx.db
    .select({ id: changeEvents.id, ts: changeEvents.ts, cursor: sql<string>`${changeEvents.createdAt}::text`, service: changeEvents.service, env: changeEvents.env, version: changeEvents.version, meta: changeEvents.meta, url: changeEvents.url })
    .from(changeEvents)
    .where(
      and(
        eq(changeEvents.kind, 'deployment'),
        afterTs ? sql`(${changeEvents.createdAt}, ${changeEvents.id}) > (${afterTs}::timestamptz, ${afterId ?? '00000000-0000-0000-0000-000000000000'}::uuid)` : undefined,
      ),
    )
    .orderBy(changeEvents.createdAt, changeEvents.id)
    .limit(limit);
  for (const e of list) {
    const meta = e.meta ?? {};
    const version = e.version ?? (typeof meta.version === 'string' ? meta.version : typeof meta.release === 'string' ? meta.release : null);
    if (!e.service || !version) continue;
    const repoUrl = typeof meta.repo_url === 'string' ? meta.repo_url : typeof meta.repoUrl === 'string' ? meta.repoUrl : null;
    await upsertRelease(ctx, { service: e.service, version, env: e.env, deployedAt: e.ts.getTime(), commits: commitsFromMeta(meta), repoUrl, meta: e.url ? { deployUrl: e.url } : {} });
  }
  const last = list[list.length - 1];
  if (last) {
    const value = `${last.cursor}|${last.id}`;
    await ctx.db.insert(etCursors).values({ name: DEPLOY_CURSOR, value }).onConflictDoUpdate({ target: etCursors.name, set: { value, updatedAt: new Date() } });
  }
  return list.length;
}
