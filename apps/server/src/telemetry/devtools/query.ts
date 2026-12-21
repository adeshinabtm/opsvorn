// Read side of deployments, flag changes and releases: lists, detail, timeline, facets and the
// source-code location of a service version.
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { alerts, devtoolsDeploymentChanges, devtoolsDeployments, devtoolsFlagChanges, devtoolsReleases } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import type {
  Deployment,
  DeploymentChange,
  DeploymentDetail,
  DeploymentList,
  DeploymentRef,
  DeploymentStatus,
  DevtoolsFacets,
  FailureReason,
  FlagChange,
  ReleaseItem,
  SourceLocation,
  TimelineItem,
} from '../../shared/devtools';
import { query } from '../metrics/db';
import type { DeploymentRow } from './deployments';
import { isoOrNull } from './util';

export interface DeploymentFilter {
  from?: number;
  to?: number;
  services?: string[];
  envs?: string[];
  repos?: string[];
  statuses?: string[];
  providers?: string[];
  failed?: boolean;
  /** Version, sha, author or description search. */
  q?: string;
  limit?: number;
  offset?: number;
}

/** `(unmapped)` selects deployments of repositories that no rule maps to a service. */
export const UNMAPPED = '(unmapped)';

const likeEscape = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

function serviceCond(col: typeof devtoolsDeployments.service | typeof devtoolsFlagChanges.service | typeof devtoolsReleases.service, services: string[]): SQL | undefined {
  const named = services.filter((s) => s !== UNMAPPED);
  const parts: SQL[] = [];
  if (named.length) parts.push(inArray(col, named));
  if (named.length !== services.length) parts.push(isNull(col));
  return parts.length ? or(...parts) : undefined;
}

function deploymentWhere(f: DeploymentFilter): SQL | undefined {
  const d = devtoolsDeployments;
  const conds: Array<SQL | undefined> = [];
  if (f.from !== undefined) conds.push(gte(d.startedAt, new Date(f.from)));
  if (f.to !== undefined) conds.push(lt(d.startedAt, new Date(f.to)));
  if (f.services?.length) conds.push(serviceCond(d.service, f.services));
  if (f.envs?.length) conds.push(inArray(d.env, f.envs));
  if (f.repos?.length) conds.push(inArray(d.repo, f.repos));
  if (f.statuses?.length) conds.push(inArray(d.status, f.statuses));
  if (f.providers?.length) conds.push(or(...f.providers.map((p) => sql`${d.providers} @> ${JSON.stringify([p])}::jsonb`)));
  if (f.failed !== undefined) conds.push(eq(d.failed, f.failed));
  if (f.q?.trim()) {
    const like = likeEscape(f.q.trim());
    conds.push(or(ilike(d.version, like), ilike(d.sha, like), ilike(d.author, like), ilike(d.description, like), ilike(d.service, like), ilike(d.repo, like)));
  }
  return conds.length ? and(...conds) : undefined;
}

export function toDeployment(r: DeploymentRow, previous: DeploymentRef | null = null, alert: Deployment['alert'] = null): Deployment {
  return {
    id: r.id,
    service: r.service,
    env: r.env,
    version: r.version,
    repo: r.repo,
    repoUrl: r.repoUrl,
    sha: r.sha,
    ref: r.ref,
    provider: r.provider,
    providers: r.providers,
    url: r.url,
    author: r.author,
    description: r.description,
    labels: r.labels,
    startedAt: r.startedAt.toISOString(),
    finishedAt: isoOrNull(r.finishedAt),
    durationMs: r.finishedAt ? Math.max(0, r.finishedAt.getTime() - r.startedAt.getTime()) : null,
    status: r.status as DeploymentStatus,
    previous,
    commitCount: r.commitCount,
    prCount: r.prCount,
    leadTimeMs: r.leadTimeMs,
    leadTime: r.leadTime ?? null,
    failed: r.failed,
    failureReason: (r.failureReason as FailureReason | null) ?? null,
    failureDetail: r.failureDetail,
    alert,
    recoveredAt: isoOrNull(r.recoveredAt),
    recoveryMs: r.recoveryMs,
    rollback: r.rollback,
    rollbackOfId: r.rollbackOfId,
  };
}

/** Previous successful deployment of the same service (or repository) and environment, and linked alerts. */
async function decorate(ctx: Ctx, rows: DeploymentRow[]): Promise<Deployment[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const prev = await query<{ id: string; pid: string; version: string | null; sha: string | null; status: string; started_at: string | Date }>(
    ctx,
    sql`select d.id, p.id as pid, p.version, p.sha, p.status, p.started_at
        from devtools_deployments d
        join lateral (
          select p.id, p.version, p.sha, p.status, p.started_at from devtools_deployments p
          where p.env = d.env and p.status = 'success' and p.started_at < d.started_at and p.id <> d.id
            and (p.service = d.service or (d.service is null and p.service is null and p.repo = d.repo))
          order by p.started_at desc limit 1
        ) p on true
        where d.id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`,
  );
  const prevById = new Map<string, DeploymentRef>(
    prev.map((p) => [p.id, { id: p.pid, version: p.version, sha: p.sha, status: p.status as DeploymentStatus, startedAt: new Date(p.started_at).toISOString() }]),
  );
  const alertIds = [...new Set(rows.map((r) => r.alertId).filter((v): v is number => v !== null))];
  const alertRows = alertIds.length ? await ctx.db.select({ id: alerts.id, summary: alerts.summary, status: alerts.status }).from(alerts).where(inArray(alerts.id, alertIds)) : [];
  const alertById = new Map(alertRows.map((a) => [a.id, a]));
  return rows.map((r) => toDeployment(r, prevById.get(r.id) ?? null, r.alertId !== null ? (alertById.get(r.alertId) ?? null) : null));
}

export async function listDeployments(ctx: Ctx, f: DeploymentFilter): Promise<DeploymentList> {
  const where = deploymentWhere(f);
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const rows = await ctx.db
    .select()
    .from(devtoolsDeployments)
    .where(where)
    .orderBy(desc(devtoolsDeployments.startedAt))
    .limit(limit)
    .offset(Math.max(0, f.offset ?? 0));
  const [count] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(devtoolsDeployments).where(where);
  return { deployments: await decorate(ctx, rows), total: Number(count?.n ?? 0) };
}

export async function deploymentDetail(ctx: Ctx, id: string): Promise<DeploymentDetail> {
  const [row] = await ctx.db.select().from(devtoolsDeployments).where(eq(devtoolsDeployments.id, id));
  if (!row) throw notFound('Deployment');
  const [dep] = await decorate(ctx, [row]);
  const changes = await ctx.db
    .select()
    .from(devtoolsDeploymentChanges)
    .where(eq(devtoolsDeploymentChanges.deploymentId, id))
    .orderBy(asc(devtoolsDeploymentChanges.mergedAt));
  return {
    ...dep!,
    externalIds: row.externalIds,
    changes: changes.map(
      (c): DeploymentChange => ({
        key: c.key,
        kind: c.kind === 'pr' ? 'pr' : 'commit',
        title: c.title,
        author: c.author,
        url: c.url,
        sha: c.sha,
        prNumber: c.prNumber,
        firstCommitAt: isoOrNull(c.firstCommitAt),
        openedAt: isoOrNull(c.openedAt),
        mergedAt: isoOrNull(c.mergedAt),
        codingMs: c.codingMs,
        reviewMs: c.reviewMs,
        waitingMs: c.waitingMs,
        deployingMs: c.deployingMs,
        leadTimeMs: c.leadTimeMs,
      }),
    ),
  };
}

// ---------------------------------------------------------------- flags and releases

export interface ChangeFilter {
  from?: number;
  to?: number;
  services?: string[];
  envs?: string[];
  repos?: string[];
  providers?: string[];
  q?: string;
  limit?: number;
}

type FlagRow = typeof devtoolsFlagChanges.$inferSelect;
type ReleaseRow = typeof devtoolsReleases.$inferSelect;

export const toFlagChange = (r: FlagRow): FlagChange => ({
  id: r.id,
  ts: r.ts.toISOString(),
  provider: r.provider,
  kind: r.kind === 'config' ? 'config' : 'feature_flag',
  project: r.project,
  key: r.flagKey,
  name: r.flagName,
  env: r.env,
  service: r.service,
  action: r.action,
  summary: r.summary,
  author: r.author,
  url: r.url,
  enabled: r.enabled,
  tags: r.tags,
});

export const toRelease = (r: ReleaseRow): ReleaseItem => ({
  id: r.id,
  provider: r.provider,
  repo: r.repo,
  tag: r.tag,
  name: r.name,
  service: r.service,
  sha: r.sha,
  url: r.url,
  author: r.author,
  publishedAt: r.publishedAt.toISOString(),
  prerelease: r.prerelease,
});

export async function listFlagChanges(ctx: Ctx, f: ChangeFilter): Promise<FlagChange[]> {
  const t = devtoolsFlagChanges;
  const conds: Array<SQL | undefined> = [];
  if (f.from !== undefined) conds.push(gte(t.ts, new Date(f.from)));
  if (f.to !== undefined) conds.push(lt(t.ts, new Date(f.to)));
  if (f.services?.length) conds.push(serviceCond(t.service, f.services));
  // Flags without an environment apply everywhere.
  if (f.envs?.length) conds.push(or(inArray(t.env, f.envs), isNull(t.env)));
  if (f.providers?.length) conds.push(inArray(t.provider, f.providers));
  if (f.q?.trim()) {
    const like = likeEscape(f.q.trim());
    conds.push(or(ilike(t.flagKey, like), ilike(t.flagName, like), ilike(t.summary, like), ilike(t.author, like)));
  }
  const rows = await ctx.db
    .select()
    .from(t)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(t.ts))
    .limit(Math.min(Math.max(f.limit ?? 100, 1), 500));
  return rows.map(toFlagChange);
}

export async function listReleases(ctx: Ctx, f: ChangeFilter): Promise<ReleaseItem[]> {
  const t = devtoolsReleases;
  const conds: Array<SQL | undefined> = [];
  if (f.from !== undefined) conds.push(gte(t.publishedAt, new Date(f.from)));
  if (f.to !== undefined) conds.push(lt(t.publishedAt, new Date(f.to)));
  if (f.services?.length) conds.push(serviceCond(t.service, f.services));
  if (f.repos?.length) conds.push(inArray(t.repo, f.repos));
  if (f.providers?.length) conds.push(inArray(t.provider, f.providers));
  const rows = await ctx.db
    .select()
    .from(t)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(t.publishedAt))
    .limit(Math.min(Math.max(f.limit ?? 100, 1), 500));
  return rows.map(toRelease);
}

/** Deployments, flag changes and releases in one reverse-chronological list. */
export async function timeline(ctx: Ctx, f: DeploymentFilter): Promise<TimelineItem[]> {
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 300);
  const [deps, flags, releases] = await Promise.all([
    listDeployments(ctx, { ...f, limit, offset: 0 }),
    listFlagChanges(ctx, { from: f.from, to: f.to, services: f.services, envs: f.envs, limit }),
    f.envs?.length && !f.repos?.length && !f.services?.length ? Promise.resolve([]) : listReleases(ctx, { from: f.from, to: f.to, services: f.services, repos: f.repos, limit }),
  ]);
  const items: TimelineItem[] = [
    ...deps.deployments.map((d): TimelineItem => ({ type: 'deployment', ts: d.startedAt, deployment: d })),
    ...flags.map((fl): TimelineItem => ({ type: 'flag', ts: fl.ts, flag: fl })),
    ...releases.map((r): TimelineItem => ({ type: 'release', ts: r.publishedAt, release: r })),
  ];
  items.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return items.slice(0, limit);
}

export async function facets(ctx: Ctx): Promise<DevtoolsFacets> {
  const [rows] = await query<{ services: string[] | null; envs: string[] | null; repos: string[] | null; providers: string[] | null }>(
    ctx,
    sql`select
          (select array_agg(distinct s) from (select service as s from devtools_deployments where service is not null
             union select service from devtools_flag_changes where service is not null) x) as services,
          (select array_agg(distinct e) from (select env as e from devtools_deployments
             union select env from devtools_flag_changes where env is not null) x) as envs,
          (select array_agg(distinct repo) from devtools_deployments where repo is not null) as repos,
          (select array_agg(distinct p) from (select jsonb_array_elements_text(providers) as p from devtools_deployments
             union select provider from devtools_flag_changes) x) as providers`,
  );
  const unmapped = await query<{ repo: string; n: string; last_at: string | Date }>(
    ctx,
    sql`select repo, count(*) as n, max(started_at) as last_at from devtools_deployments
        where service is null and repo is not null group by repo order by max(started_at) desc limit 50`,
  );
  const sorted = (v: string[] | null) => [...(v ?? [])].sort((a, b) => a.localeCompare(b));
  return {
    services: sorted(rows?.services ?? null),
    envs: sorted(rows?.envs ?? null),
    repos: sorted(rows?.repos ?? null),
    providers: sorted(rows?.providers ?? null),
    unmappedRepos: unmapped.map((u) => ({ repo: u.repo, deployments: Number(u.n), lastAt: new Date(u.last_at).toISOString() })),
  };
}

// ---------------------------------------------------------------- source-code location

const SPAN_REPO_KEYS = ['git.repository_url', 'vcs.repository.url.full', 'git.repository.url'];
const SPAN_SHA_KEYS = ['git.commit.sha', 'vcs.ref.head.revision', 'vcs.repository.ref.revision', 'git.commit.id'];

/** Repository and commit of a service version: from deployments first, then recent span tags. */
export async function sourceLocation(ctx: Ctx, service: string, env?: string | null, version?: string | null): Promise<SourceLocation | null> {
  const d = devtoolsDeployments;
  const conds: Array<SQL | undefined> = [eq(d.service, service), sql`${d.repoUrl} is not null`];
  if (env) conds.push(eq(d.env, env));
  if (version) conds.push(or(eq(d.version, version), sql`${d.sha} like ${`${version.toLowerCase()}%`}`));
  const [dep] = await ctx.db
    .select({ repoUrl: d.repoUrl, sha: d.sha })
    .from(d)
    .where(and(...conds))
    .orderBy(sql`case when ${d.status} = 'success' then 0 else 1 end`, desc(d.startedAt))
    .limit(1);
  if (dep?.repoUrl) return { repositoryUrl: dep.repoUrl, sha: dep.sha, from: 'deployment' };
  const repoExpr = sql.join(
    SPAN_REPO_KEYS.map((k) => sql`attributes->>${k}, resource_attributes->>${k}`),
    sql`, `,
  );
  const shaExpr = sql.join(
    SPAN_SHA_KEYS.map((k) => sql`attributes->>${k}, resource_attributes->>${k}`),
    sql`, `,
  );
  const conds2: SQL[] = [sql`service = ${service}`, sql`start_time >= ${new Date(Date.now() - 7 * 86_400_000).toISOString()}::timestamptz`];
  if (env) conds2.push(sql`env = ${env}`);
  if (version) conds2.push(sql`version = ${version}`);
  const [span] = await query<{ repo: string | null; sha: string | null }>(
    ctx,
    sql`select coalesce(${repoExpr}) as repo, coalesce(${shaExpr}) as sha from spans
        where ${sql.join(conds2, sql` and `)} and coalesce(${repoExpr}) is not null
        order by start_time desc limit 1`,
  );
  if (span?.repo) return { repositoryUrl: span.repo, sha: span.sha, from: 'spans' };
  return null;
}
