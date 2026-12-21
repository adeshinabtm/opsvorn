// Source-control records: commits (from pushes), pull requests and releases.
import { and, desc, eq, gte, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { devtoolsCommits, devtoolsPullRequests, devtoolsReleases } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { recordChangeEvents } from '../intake/changes';
import type { IngestSource } from './integrations';
import type { CommitRecord, PullRequestRecord, PushRecord, ReleaseRecord } from './model';
import { commitUrl, normalizeRepo, type RepoRef } from './repo';
import { resolveService } from './resolve';
import { DAY, chunks, clip, dateOrNull, globMatch } from './util';

const MAX_COMMITS_PER_PUSH = 2000;

/** True when the integration's branch filter lets this branch through (no filter, or no branch). */
export function branchAllowed(source: IngestSource, branch: string | null): boolean {
  const globs = source.config.branches;
  if (!globs.length || !branch) return true;
  return globs.some((g) => globMatch(g, branch));
}

async function upsertCommits(
  ctx: Ctx,
  repo: RepoRef,
  commits: CommitRecord[],
  opts: { pushedAt: number | null; branch: string | null; landedAt: number | null; prNumber: number | null },
): Promise<number> {
  const values = commits.slice(0, MAX_COMMITS_PER_PUSH).map((c) => ({
    repo: repo.repo,
    sha: c.sha.toLowerCase(),
    message: clip(c.message, 1000),
    author: c.author,
    authoredAt: dateOrNull(c.authoredAt),
    committedAt: dateOrNull(c.committedAt),
    pushedAt: dateOrNull(opts.pushedAt),
    branch: opts.branch,
    landedAt: dateOrNull(opts.landedAt),
    prNumber: opts.prNumber,
    url: c.url ?? commitUrl(repo.url, c.sha),
    files: c.files ?? [],
  }));
  for (const part of chunks(values, 500)) {
    await ctx.db
      .insert(devtoolsCommits)
      .values(part)
      .onConflictDoUpdate({
        target: [devtoolsCommits.repo, devtoolsCommits.sha],
        set: {
          message: sql`case when ${devtoolsCommits.message} = '' then excluded.message else ${devtoolsCommits.message} end`,
          author: sql`coalesce(${devtoolsCommits.author}, excluded.author)`,
          authoredAt: sql`coalesce(${devtoolsCommits.authoredAt}, excluded.authored_at)`,
          committedAt: sql`coalesce(${devtoolsCommits.committedAt}, excluded.committed_at)`,
          // First sighting wins: a commit first pushed to a feature branch keeps that branch and time.
          pushedAt: sql`coalesce(${devtoolsCommits.pushedAt}, excluded.pushed_at)`,
          branch: sql`coalesce(${devtoolsCommits.branch}, excluded.branch)`,
          landedAt: sql`coalesce(${devtoolsCommits.landedAt}, excluded.landed_at)`,
          prNumber: sql`coalesce(${devtoolsCommits.prNumber}, excluded.pr_number)`,
          url: sql`coalesce(${devtoolsCommits.url}, excluded.url)`,
          files: sql`case when jsonb_array_length(${devtoolsCommits.files}) = 0 then excluded.files else ${devtoolsCommits.files} end`,
        },
      });
  }
  return values.length;
}

/** Stores the commits of a push; a push to the default branch marks them as landed. */
export async function ingestPush(ctx: Ctx, source: IngestSource, push: PushRecord): Promise<number> {
  const repo = normalizeRepo(push.repoUrl);
  if (!repo || push.deleted || !push.commits.length) return 0;
  if (!branchAllowed(source, push.branch)) return 0;
  const stored = await upsertCommits(ctx, repo, push.commits, {
    pushedAt: push.pushedAt,
    branch: push.branch ?? push.tag,
    landedAt: push.defaultBranch === true ? push.pushedAt : null,
    prNumber: null,
  });
  await completeShortMergeShas(ctx, repo.repo, push.commits.map((c) => c.sha.toLowerCase()), push.pushedAt);
  return stored;
}

const SHORT_SHA = /^[0-9a-f]{7,39}$/;

/** The full hash of a stored commit known here by an abbreviated hash, when exactly one commit matches. */
async function expandSha(ctx: Ctx, repo: string, value: string | null): Promise<string | null> {
  if (!value || !SHORT_SHA.test(value)) return value;
  const [one, two] = await ctx.db
    .select({ sha: devtoolsCommits.sha })
    .from(devtoolsCommits)
    .where(and(eq(devtoolsCommits.repo, repo), sql`${devtoolsCommits.sha} like ${`${value}%`}`))
    .limit(2);
  return one && !two ? one.sha : value;
}

/**
 * Bitbucket names merge commits by abbreviated hashes: once the merge commit is pushed, the pull
 * request gets its full hash and the commit its pull request (deployments match on both).
 */
async function completeShortMergeShas(ctx: Ctx, repo: string, shas: string[], pushedAt: number): Promise<void> {
  const prs = await ctx.db
    .select({ number: devtoolsPullRequests.number, mergeSha: devtoolsPullRequests.mergeSha })
    .from(devtoolsPullRequests)
    .where(
      and(
        eq(devtoolsPullRequests.repo, repo),
        isNotNull(devtoolsPullRequests.mergeSha),
        sql`length(${devtoolsPullRequests.mergeSha}) < 40`,
        gte(devtoolsPullRequests.mergedAt, new Date(pushedAt - 30 * DAY)),
      ),
    )
    .orderBy(desc(devtoolsPullRequests.mergedAt))
    .limit(200);
  for (const pr of prs) {
    const short = pr.mergeSha ?? '';
    const full = short ? shas.find((s) => s.startsWith(short)) : undefined;
    if (!full) continue;
    await ctx.db
      .update(devtoolsPullRequests)
      .set({ mergeSha: full })
      .where(and(eq(devtoolsPullRequests.repo, repo), eq(devtoolsPullRequests.number, pr.number)));
    await ctx.db
      .update(devtoolsCommits)
      .set({ prNumber: pr.number })
      .where(and(eq(devtoolsCommits.repo, repo), eq(devtoolsCommits.sha, full), isNull(devtoolsCommits.prNumber)));
  }
}

/** Earliest authored commit pushed to the pull request's branch while it was open. */
async function firstCommitOnBranch(ctx: Ctx, repo: string, pr: PullRequestRecord): Promise<number | null> {
  if (!pr.headBranch) return null;
  const until = pr.mergedAt ?? pr.closedAt ?? Date.now();
  const since = (pr.openedAt ?? until) - 30 * DAY;
  const [row] = await ctx.db
    .select({ first: sql<string | null>`min(${devtoolsCommits.authoredAt})` })
    .from(devtoolsCommits)
    .where(
      and(
        eq(devtoolsCommits.repo, repo),
        eq(devtoolsCommits.branch, pr.headBranch),
        gte(devtoolsCommits.pushedAt, new Date(since)),
        lte(devtoolsCommits.pushedAt, new Date(until + 60_000)),
      ),
    );
  const v = row?.first;
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

const minOf = (...values: Array<number | null | undefined>): number | null => {
  const v = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return v.length ? Math.min(...v) : null;
};

export async function ingestPullRequest(ctx: Ctx, source: IngestSource, pr: PullRequestRecord): Promise<number> {
  const repo = normalizeRepo(pr.repoUrl);
  if (!repo) return 0;
  if (pr.commits?.length) await upsertCommits(ctx, repo, pr.commits, { pushedAt: null, branch: pr.headBranch, landedAt: null, prNumber: pr.number });
  const firstCommitAt = minOf(pr.firstCommitAt, await firstCommitOnBranch(ctx, repo.repo, pr), ...(pr.commits ?? []).map((c) => c.authoredAt));
  const values = {
    repo: repo.repo,
    number: pr.number,
    provider: source.provider,
    title: clip(pr.title, 300),
    author: pr.author,
    url: pr.url,
    state: pr.state,
    openedAt: dateOrNull(pr.openedAt),
    mergedAt: dateOrNull(pr.mergedAt),
    closedAt: dateOrNull(pr.closedAt),
    firstCommitAt: dateOrNull(firstCommitAt),
    mergeSha: await expandSha(ctx, repo.repo, pr.mergeSha?.toLowerCase() ?? null),
    headSha: await expandSha(ctx, repo.repo, pr.headSha?.toLowerCase() ?? null),
    headBranch: pr.headBranch,
    baseBranch: pr.baseBranch,
    labels: pr.labels.slice(0, 50),
    commitCount: pr.commitCount,
    updatedAt: new Date(),
  };
  await ctx.db
    .insert(devtoolsPullRequests)
    .values(values)
    .onConflictDoUpdate({
      target: [devtoolsPullRequests.repo, devtoolsPullRequests.number],
      set: {
        title: sql`excluded.title`,
        author: sql`coalesce(${devtoolsPullRequests.author}, excluded.author)`,
        url: sql`coalesce(excluded.url, ${devtoolsPullRequests.url})`,
        // A merged pull request stays merged whatever order later events arrive in.
        state: sql`case when ${devtoolsPullRequests.state} = 'merged' then 'merged' else excluded.state end`,
        openedAt: sql`coalesce(${devtoolsPullRequests.openedAt}, excluded.opened_at)`,
        mergedAt: sql`coalesce(${devtoolsPullRequests.mergedAt}, excluded.merged_at)`,
        closedAt: sql`case when excluded.state = 'open' and ${devtoolsPullRequests.state} <> 'merged' then null else coalesce(excluded.closed_at, ${devtoolsPullRequests.closedAt}) end`,
        firstCommitAt: sql`least(${devtoolsPullRequests.firstCommitAt}, excluded.first_commit_at)`,
        // An abbreviated hash never replaces the full hash it abbreviates.
        mergeSha: sql`case when ${devtoolsPullRequests.mergeSha} like (excluded.merge_sha || '%') then ${devtoolsPullRequests.mergeSha} else coalesce(excluded.merge_sha, ${devtoolsPullRequests.mergeSha}) end`,
        headSha: sql`case when ${devtoolsPullRequests.headSha} like (excluded.head_sha || '%') then ${devtoolsPullRequests.headSha} else coalesce(excluded.head_sha, ${devtoolsPullRequests.headSha}) end`,
        headBranch: sql`coalesce(excluded.head_branch, ${devtoolsPullRequests.headBranch})`,
        baseBranch: sql`coalesce(excluded.base_branch, ${devtoolsPullRequests.baseBranch})`,
        labels: sql`excluded.labels`,
        commitCount: sql`coalesce(excluded.commit_count, ${devtoolsPullRequests.commitCount})`,
        updatedAt: sql`excluded.updated_at`,
      },
    });
  if (values.mergeSha) {
    await ctx.db
      .update(devtoolsCommits)
      .set({ prNumber: pr.number })
      .where(and(eq(devtoolsCommits.repo, repo.repo), eq(devtoolsCommits.sha, values.mergeSha), isNull(devtoolsCommits.prNumber)));
  }
  return 1;
}

export async function ingestRelease(ctx: Ctx, source: IngestSource, r: ReleaseRecord): Promise<number> {
  const repo = normalizeRepo(r.repoUrl);
  if (!repo) return 0;
  const service = await resolveService(ctx, source, { repo: repo.repo });
  const [row] = await ctx.db
    .insert(devtoolsReleases)
    .values({
      provider: source.provider,
      repo: repo.repo,
      tag: r.tag,
      name: r.name,
      service,
      sha: r.sha?.toLowerCase() ?? null,
      url: r.url,
      author: r.author,
      publishedAt: new Date(r.publishedAt),
      prerelease: r.prerelease,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return 0;
  const label = r.name && r.name !== r.tag ? `${r.tag} (${r.name})` : r.tag;
  await recordChangeEvents(ctx, [
    {
      timestamp: r.publishedAt,
      kind: 'custom',
      title: `Released ${service ?? repo.repo} ${label}${r.prerelease ? ' (pre-release)' : ''}`,
      text: `[${repo.repo}](${repo.url}) published release ${r.url ? `[${r.tag}](${r.url})` : `\`${r.tag}\``}${r.author ? ` by ${r.author}` : ''}.`,
      service,
      env: null,
      version: null,
      tags: { event_type: 'release', repo: repo.repo, release: r.tag, ...(r.prerelease ? { prerelease: 'true' } : {}) },
      source: source.provider,
      url: r.url,
      author: r.author,
      alertType: 'info',
      dedupKey: `release:${repo.repo}:${r.tag}`,
      aggregationKey: `release:${repo.repo}`,
    },
  ]);
  return 1;
}
