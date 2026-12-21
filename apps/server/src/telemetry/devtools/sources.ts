// Data other areas can bind to without depending on devtools: the commits a release shipped (error
// tracking's suspect commits and source links) and the CI test results of a commit (quality gates).
// The shapes are structural; the one-line bindings are in docs/telemetry/delivery.md ("Commits of a
// release") and docs/telemetry/ci.md ("Test results of a commit").
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, sql, type SQL } from 'drizzle-orm';
import { ciTestRuns, ciTests, devtoolsCommits, devtoolsDeploymentChanges, devtoolsDeployments, serviceDefinitions } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { shortSha } from '../../shared/devtools';
import { landedTime, previousSuccess, type DeploymentRow } from './deployments';
import { repoKey } from './repo';
import { ciSettings } from './settings';
import { DAY, chunks } from './util';

type Db = Pick<Ctx, 'db'>;
type CommitRow = typeof devtoolsCommits.$inferSelect;

const HEX_RE = /^[0-9a-f]{7,64}$/i;
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

// ---------------------------------------------------------------- release commits

export interface ReleaseCommit {
  sha: string;
  message?: string;
  author?: string;
  /** Paths the commit changed (GitHub and GitLab pushes list them). */
  files?: string[];
  url?: string;
  /** When it reached the default branch, else when it was committed (ISO 8601). */
  ts?: string;
}

export interface ReleaseCommitList {
  /** The deployed commit first, then the rest newest first. */
  commits: ReleaseCommit[];
  repoUrl: string | null;
}

const MAX_RELEASE_COMMITS = 500;
const MAX_RELEASE_DEPLOYMENTS = 20;

/** `checkout@2.4.0`, `v2.4.0` and `2.4.0` name the same release. */
function releaseKey(release: string): string {
  const s = release.trim();
  const at = s.lastIndexOf('@');
  const tail = at > 0 && at < s.length - 1 && /\d/.test(s.slice(at + 1)) ? s.slice(at + 1) : s;
  return tail.replace(/^v(?=\d)/i, '').toLowerCase();
}

function versionMatches(release: string): SQL | null {
  const key = releaseKey(release);
  if (!key) return null;
  const d = devtoolsDeployments;
  const conds: SQL[] = [
    sql`lower(${d.version}) in (${key}, ${`v${key}`})`,
    sql`lower(${d.version}) like ${`%@${likeEscape(key)}`}`,
    sql`lower(${d.version}) like ${`%@v${likeEscape(key)}`}`,
  ];
  const raw = release.trim().toLowerCase();
  if (HEX_RE.test(raw) && raw.length <= 40) conds.push(sql`${d.sha} like ${`${raw}%`}`);
  return sql`(${sql.join(conds, sql` or `)})`;
}

/**
 * Successful deployments of a release of a service, newest first. Deployments recorded without a
 * service (an unmapped repository) match through the repository in the service's catalog entry.
 */
export async function releaseDeployments(ctx: Db, service: string, release: string): Promise<DeploymentRow[]> {
  const match = versionMatches(release);
  if (!match || !service) return [];
  const d = devtoolsDeployments;
  const pick = (scope: SQL) =>
    ctx.db
      .select()
      .from(d)
      .where(and(scope, eq(d.status, 'success'), match))
      .orderBy(desc(d.startedAt))
      .limit(MAX_RELEASE_DEPLOYMENTS);
  const byService = await pick(eq(d.service, service));
  if (byService.length) return byService;
  const [def] = await ctx.db.select({ repoUrl: serviceDefinitions.repoUrl }).from(serviceDefinitions).where(eq(serviceDefinitions.service, service));
  const repo = repoKey(def?.repoUrl);
  return repo ? pick(and(isNull(d.service), eq(d.repo, repo))!) : [];
}

type Collected = ReleaseCommit & { at: number };

function fromRow(c: CommitRow): Collected {
  const at = (c.landedAt ?? c.committedAt ?? c.authoredAt)?.getTime() ?? 0;
  return {
    sha: c.sha,
    ...(c.message ? { message: c.message } : {}),
    ...(c.author ? { author: c.author } : {}),
    ...(c.files.length ? { files: c.files } : {}),
    ...(c.url ? { url: c.url } : {}),
    ...(at ? { ts: new Date(at).toISOString() } : {}),
    at,
  };
}

/** What one deployment shipped: commits that landed since the deployment before it, and its recorded changes. */
async function shipped(ctx: Db, d: DeploymentRow, into: Map<string, Collected>): Promise<void> {
  const add = (c: Collected) => {
    if (into.size < MAX_RELEASE_COMMITS * 2 && !into.has(c.sha)) into.set(c.sha, c);
  };
  if (d.repo) {
    const hi = await landedTime(ctx, d.repo, d.sha);
    const prev = await previousSuccess(ctx, d);
    let window: SQL | null = null;
    if (prev) {
      const lo = (await landedTime(ctx, d.repo, prev.sha)) ?? prev.startedAt.getTime();
      const top = hi ?? d.startedAt.getTime();
      if (lo < top) window = and(gt(devtoolsCommits.landedAt, new Date(lo)), lte(devtoolsCommits.landedAt, new Date(top)))!;
    } else if (hi !== null) {
      // The first deployment seen: what landed with the deployed commit (the same push).
      window = eq(devtoolsCommits.landedAt, new Date(hi));
    }
    if (window) {
      const rows = await ctx.db
        .select()
        .from(devtoolsCommits)
        .where(and(eq(devtoolsCommits.repo, d.repo), window))
        .orderBy(desc(devtoolsCommits.landedAt))
        .limit(MAX_RELEASE_COMMITS);
      for (const r of rows) add(fromRow(r));
    }
  }
  const changes = await ctx.db
    .select({ sha: devtoolsDeploymentChanges.sha, title: devtoolsDeploymentChanges.title, author: devtoolsDeploymentChanges.author, url: devtoolsDeploymentChanges.url, kind: devtoolsDeploymentChanges.kind, at: devtoolsDeploymentChanges.mergedAt })
    .from(devtoolsDeploymentChanges)
    .where(and(eq(devtoolsDeploymentChanges.deploymentId, d.id), isNotNull(devtoolsDeploymentChanges.sha)));
  const missing = changes.filter((c) => !into.has(c.sha!));
  const known = new Map<string, CommitRow>();
  if (d.repo && missing.length) {
    for (const part of chunks(missing.map((c) => c.sha!), 500)) {
      for (const r of await ctx.db.select().from(devtoolsCommits).where(and(eq(devtoolsCommits.repo, d.repo), inArray(devtoolsCommits.sha, part)))) known.set(r.sha, r);
    }
  }
  for (const c of missing) {
    const row = known.get(c.sha!);
    if (row) add(fromRow(row));
    else {
      const at = c.at?.getTime() ?? 0;
      // A pull request's link is the pull request page, not the commit.
      add({ sha: c.sha!, ...(c.title && c.title !== shortSha(c.sha) ? { message: c.title } : {}), ...(c.author ? { author: c.author } : {}), ...(c.url && c.kind === 'commit' ? { url: c.url } : {}), ...(at ? { ts: new Date(at).toISOString() } : {}), at });
    }
  }
}

/** The deployed commit, from the commits table when known. */
async function deployedCommit(ctx: Db, d: DeploymentRow): Promise<Collected | null> {
  if (!d.sha) return null;
  if (d.repo) {
    const [row] = await ctx.db
      .select()
      .from(devtoolsCommits)
      .where(and(eq(devtoolsCommits.repo, d.repo), sql`${devtoolsCommits.sha} like ${`${likeEscape(d.sha)}%`}`))
      .limit(1);
    if (row) return fromRow(row);
  }
  return { sha: d.sha, at: Number.MAX_SAFE_INTEGER };
}

/**
 * The commits a release of a service shipped, from its successful deployments (every environment):
 * the commits that reached the default branch since the deployment before each one, plus the pull
 * requests and commits linked to it. The deployed commit comes first (error tracking links stack
 * frames at the first commit). Null when no deployment of the release is known, so a caller can
 * fall back to another source.
 */
export async function releaseCommits(ctx: Db, service: string, release: string): Promise<ReleaseCommitList | null> {
  const deployments = await releaseDeployments(ctx, service, release);
  if (!deployments.length) return null;
  const collected = new Map<string, Collected>();
  for (const d of deployments) await shipped(ctx, d, collected);
  const head = await deployedCommit(ctx, deployments[0]!);
  if (head) collected.delete(head.sha);
  const rest = [...collected.values()].sort((a, b) => b.at - a.at);
  const commits = (head ? [head, ...rest] : rest).slice(0, MAX_RELEASE_COMMITS).map(({ at: _at, ...c }) => c);
  if (!commits.length) return null;
  return { commits, repoUrl: deployments.find((d) => d.repoUrl)?.repoUrl ?? null };
}

// ---------------------------------------------------------------- CI test results of a commit

export interface TestResultsQuery {
  /** `owner/name` (GitLab: every group) or a remote URL. */
  repo: string | null;
  sha: string | null;
  /** Base commit: failures that already happened there are not new. */
  base: string | null;
  branch: string | null;
  service: string | null;
  env: string | null;
  version: string | null;
  /** Leave failures of known flaky tests out of the new failures. */
  ignoreKnownFlaky: boolean;
}

/** A commit's test results, in the shape quality gates read. */
export interface CommitTestResults {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  newFailures: string[];
  knownFlakyFailures: string[];
  newFlaky: string[];
  source: string;
}

const MAX_TEST_RUNS = 50_000;
const MAX_NAMES = 1000;

/** The repository key of `owner/name`, a GitLab `group/sub/name` path or a remote URL. */
export function repoPathKey(input: string | null | undefined): string | null {
  const s = input?.trim();
  if (!s) return null;
  if (s.includes('://') || /^[^/@\s]+@[^:/\s]+:/.test(s)) return repoKey(s);
  return (
    s
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase() || null
  );
}

/** How JUnit-based gates name a test: `classname.name`, or the name alone when it already includes it. */
export function gateTestName(suite: string, name: string): string {
  const plain = !suite || suite === 'default' || name === suite || name.startsWith(`${suite}.`) || name.startsWith(`${suite} `);
  return (plain ? name : `${suite}.${name}`).slice(0, 500);
}

interface Outcome {
  testId: string;
  name: string;
  statuses: Set<string>;
  flaky: boolean;
  quarantined: boolean;
}

async function outcomesAt(ctx: Db, repo: string | null, sha: string): Promise<Map<string, Outcome>> {
  const shaCond = sha.length >= 40 ? eq(ciTestRuns.sha, sha) : sql`${ciTestRuns.sha} like ${`${likeEscape(sha)}%`}`;
  const load = (r: string | null) =>
    ctx.db
      .select({ testId: ciTestRuns.testId, status: ciTestRuns.status, flaky: ciTestRuns.flaky, suite: ciTests.suite, name: ciTests.name, quarantined: ciTests.quarantined })
      .from(ciTestRuns)
      .innerJoin(ciTests, eq(ciTests.id, ciTestRuns.testId))
      .where(and(shaCond, r ? eq(ciTestRuns.repo, r) : undefined))
      .limit(MAX_TEST_RUNS);
  let rows = await load(repo);
  // A full SHA names one commit: tolerate a repository spelled differently than the CI provider's.
  if (!rows.length && repo && sha.length >= 40) rows = await load(null);
  const out = new Map<string, Outcome>();
  for (const r of rows) {
    let o = out.get(r.testId);
    if (!o) out.set(r.testId, (o = { testId: r.testId, name: gateTestName(r.suite, r.name), statuses: new Set(), flaky: false, quarantined: r.quarantined }));
    o.statuses.add(r.status);
    if (r.flaky) o.flaky = true;
  }
  return out;
}

/** A test that both failed and passed on the commit (a retry) is flaky and counts as passed. */
function classify(o: Outcome): 'flaky' | 'failed' | 'passed' | 'skipped' {
  if (o.flaky || (o.statuses.has('failed') && o.statuses.has('passed'))) return 'flaky';
  if (o.statuses.has('failed')) return 'failed';
  return o.statuses.has('passed') ? 'passed' : 'skipped';
}

/** Tests that are quarantined, or flaked on another commit within the CI flaky window. */
async function knownFlaky(ctx: Ctx, candidates: Outcome[], sha: string, now: number): Promise<Set<string>> {
  const out = new Set(candidates.filter((o) => o.quarantined).map((o) => o.testId));
  const ids = candidates.filter((o) => !o.quarantined).map((o) => o.testId);
  if (!ids.length) return out;
  const since = new Date(now - (await ciSettings(ctx)).flakyWindowDays * DAY);
  for (const part of chunks(ids, 500)) {
    const rows = await ctx.db
      .selectDistinct({ testId: ciTestRuns.testId })
      .from(ciTestRuns)
      .where(and(inArray(ciTestRuns.testId, part), eq(ciTestRuns.flaky, true), gte(ciTestRuns.ts, since), sql`coalesce(${ciTestRuns.sha}, '') not like ${`${likeEscape(sha)}%`}`));
    for (const r of rows) out.add(r.testId);
  }
  return out;
}

async function resolveCommit(ctx: Db, q: TestResultsQuery): Promise<{ repo: string | null; sha: string } | null> {
  const repo = repoPathKey(q.repo);
  const sha = q.sha?.trim().toLowerCase();
  if (sha && HEX_RE.test(sha)) return { repo, sha };
  if (q.service && q.version) {
    const list = await releaseDeployments(ctx, q.service, q.version);
    const d = list.find((x) => x.env === q.env && x.sha) ?? list.find((x) => x.sha);
    if (d?.sha) return { repo: repo ?? d.repo, sha: d.sha };
  }
  if (repo && q.branch) {
    const [run] = await ctx.db
      .select({ sha: ciTestRuns.sha })
      .from(ciTestRuns)
      .where(and(eq(ciTestRuns.repo, repo), eq(ciTestRuns.branch, q.branch), isNotNull(ciTestRuns.sha)))
      .orderBy(desc(ciTestRuns.ts))
      .limit(1);
    if (run?.sha) return { repo, sha: run.sha };
  }
  return null;
}

/**
 * Test results CI Visibility recorded for a commit (the deployed commit of a service version, or the
 * newest tested commit of a branch when no SHA is given). Failures that also failed on the base
 * commit are not new; flaky tests are those that failed and passed on the commit. Null when the
 * commit has no test runs.
 */
export async function ciTestSummary(ctx: Ctx, q: TestResultsQuery, now = Date.now()): Promise<CommitTestResults | null> {
  const target = await resolveCommit(ctx, q);
  if (!target) return null;
  const outcomes = await outcomesAt(ctx, target.repo, target.sha);
  if (!outcomes.size) return null;
  const failures: Outcome[] = [];
  const flaky: Outcome[] = [];
  let passed = 0;
  let skipped = 0;
  for (const o of outcomes.values()) {
    const kind = classify(o);
    if (kind === 'flaky') {
      flaky.push(o);
      passed++;
    } else if (kind === 'failed') failures.push(o);
    else if (kind === 'passed') passed++;
    else skipped++;
  }
  const baseSha = q.base?.trim().toLowerCase();
  const baseFailures = new Set<string>();
  if (baseSha && HEX_RE.test(baseSha) && baseSha !== target.sha) {
    for (const o of (await outcomesAt(ctx, target.repo, baseSha)).values()) if (classify(o) === 'failed') baseFailures.add(o.name);
  }
  const known = await knownFlaky(ctx, [...failures, ...flaky], target.sha, now);
  const ignored = q.ignoreKnownFlaky ? known : new Set<string>();
  const names = (list: Outcome[]) => list.map((o) => o.name).slice(0, MAX_NAMES);
  return {
    total: outcomes.size,
    passed,
    failed: failures.length,
    skipped,
    newFailures: names(failures.filter((o) => !baseFailures.has(o.name) && !ignored.has(o.testId))),
    knownFlakyFailures: names(failures.filter((o) => ignored.has(o.testId))),
    newFlaky: names(flaky.filter((o) => !known.has(o.testId))),
    source: 'CI Visibility',
  };
}
