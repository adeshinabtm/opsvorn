// Runtime context: maps a repository to the telemetry services built from it, then marks the
// findings whose route handler receives production traffic (APM resources matched to the routes
// found in code), with request volume and who owns and is on call for the service.
import { and, desc, eq, gte, inArray, isNotNull, sql } from 'drizzle-orm';
import { catalogEntities, codesecFindings, codesecRepos, codesecScans, spans } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import type { CodeSeverity, ProductionContext } from '../../shared/codesec';
import { listServiceDefinitions, serviceOwnership } from '../../telemetry/insights/ownership';
import { serviceResources } from '../../telemetry/traces/stats';
import { matchRoute, routeContaining, type RouteDef } from './routes';
import { priorityOf } from './scoring';
import { getCodeSecSettings } from './settings';
import { normalizeRepoName, type RepoRow } from './store';
import { stableJson } from './lifecycle';

const F = codesecFindings;
const S = codesecScans;
const R = codesecRepos;
const DAY = 86_400_000;
const GIT_URL_KEYS = ['git.repository_url', 'git.repository.url', 'vcs.repository.url.full', 'vcs.repository_url'];

interface ResourceStat {
  service: string;
  resource: string;
  env: string;
  requests: number;
  errors: number;
}

interface Owner {
  service: string;
  team: string | null;
  oncallServiceId: string | null;
  onCall: string[];
}

export interface ContextRefreshResult {
  repo: string;
  services: string[];
  reachable: number;
  updated: number;
}

/** Two significant digits: request counts stay readable and do not churn every refresh. */
function roundSig(n: number): number {
  if (n < 100) return Math.round(n);
  const p = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / p) * p;
}

/** Telemetry services that report a git repository URL (span tags), by normalized repo name. */
export async function servicesByRepoTag(ctx: Ctx, now = Date.now()): Promise<Map<string, Set<string>>> {
  const url = sql`coalesce(${sql.join(
    GIT_URL_KEYS.flatMap((k) => [sql`${spans.resourceAttributes}->>${k}`, sql`${spans.attributes}->>${k}`]),
    sql`, `,
  )})`;
  const rows = await ctx.db
    .selectDistinct({ service: spans.service, url: sql<string | null>`${url}` })
    .from(spans)
    .where(and(gte(spans.startTime, new Date(now - DAY)), eq(spans.isEntry, true), sql`${url} is not null`))
    .limit(2000);
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const name = r.url ? normalizeRepoName(r.url) : null;
    if (!name) continue;
    const set = out.get(name) ?? new Set<string>();
    set.add(r.service);
    out.set(name, set);
  }
  return out;
}

/** Services whose service definition or catalog entry points at a repository. */
async function servicesByDefinition(ctx: Ctx): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const add = (url: string | null, service: string) => {
    const name = url ? normalizeRepoName(url) : null;
    if (!name) return;
    const set = out.get(name) ?? new Set<string>();
    set.add(service);
    out.set(name, set);
  };
  const [defs, entities] = await Promise.all([
    listServiceDefinitions(ctx),
    ctx.db
      .select({ name: catalogEntities.name, repoUrl: catalogEntities.repoUrl })
      .from(catalogEntities)
      .where(and(eq(catalogEntities.kind, 'service'), isNotNull(catalogEntities.repoUrl))),
  ]);
  for (const d of defs) add(d.repoUrl, d.service);
  for (const e of entities) add(e.repoUrl, e.name);
  return out;
}

interface Discovery {
  byTag: Map<string, Set<string>>;
  byDefinition: Map<string, Set<string>>;
}

async function discover(ctx: Ctx, now: number): Promise<Discovery> {
  const [byTag, byDefinition] = await Promise.all([
    servicesByRepoTag(ctx, now).catch((err: unknown) => {
      ctx.log.warn('codesec: span repository tags unavailable', { err: errorMessage(err) });
      return new Map<string, Set<string>>();
    }),
    servicesByDefinition(ctx),
  ]);
  return { byTag, byDefinition };
}

/** Latest routes found in each branch's code (opsvorn scans); branches without one use the default branch's. */
async function routesByBranch(ctx: Ctx, repo: RepoRow, branches: string[]): Promise<Map<string, RouteDef[]>> {
  const rows = await ctx.db
    .selectDistinctOn([S.branch], { branch: S.branch, routes: S.routes })
    .from(S)
    .where(and(eq(S.repoId, repo.id), eq(S.tool, 'opsvorn'), eq(S.status, 'completed'), inArray(S.branch, [...new Set([...branches, repo.defaultBranch])])))
    .orderBy(S.branch, desc(S.finishedAt));
  const byBranch = new Map(rows.map((r) => [r.branch, r.routes as unknown as RouteDef[]]));
  const fallback = byBranch.get(repo.defaultBranch) ?? [];
  return new Map(branches.map((b) => [b, byBranch.get(b) ?? fallback]));
}

/** Request volume per resource of each service over the last day, in production environments. */
async function resourceStats(ctx: Ctx, services: string[], envs: string[], now: number): Promise<ResourceStat[]> {
  const out: ResourceStat[] = [];
  const scopes = envs.length ? envs : [null];
  for (const service of services) {
    const byResource = new Map<string, ResourceStat>();
    for (const env of scopes) {
      const rows = await serviceResources(ctx, { service, env, from: now - DAY, to: now }).catch(() => []);
      for (const r of rows) {
        if (!r.requests) continue;
        const prev = byResource.get(r.resource);
        if (!prev) byResource.set(r.resource, { service, resource: r.resource, env: env ?? '', requests: r.requests, errors: r.errors });
        else {
          if (r.requests > prev.requests) prev.env = env ?? '';
          prev.requests += r.requests;
          prev.errors += r.errors;
        }
      }
    }
    out.push(...byResource.values());
  }
  return out;
}

async function owners(ctx: Ctx, services: string[]): Promise<Map<string, Owner>> {
  const out = new Map<string, Owner>();
  for (const service of services) {
    try {
      const o = await serviceOwnership(ctx, service);
      if (!o.definition) continue;
      out.set(service, {
        service: o.definition.oncallServiceName ?? service,
        team: o.definition.team,
        oncallServiceId: o.definition.oncallServiceId,
        onCall: (o.onCall?.users ?? []).map((u) => u.name),
      });
    } catch {
      // Ownership is optional context.
    }
  }
  return out;
}

function withoutCheckedAt(p: ProductionContext | null): string {
  if (!p) return 'null';
  const { checkedAt: _checkedAt, ...rest } = p;
  return stableJson(rest);
}

/** Recomputes the runtime context of a repository's findings. */
export async function refreshRepoContext(ctx: Ctx, repoId: string, opts: { now?: number; discovery?: Discovery } = {}): Promise<ContextRefreshResult> {
  const now = opts.now ?? Date.now();
  const [repo] = await ctx.db.select().from(R).where(eq(R.id, repoId));
  if (!repo) return { repo: '', services: [], reachable: 0, updated: 0 };
  const settings = await getCodeSecSettings(ctx);
  const discovery = opts.discovery ?? (await discover(ctx, now));
  const auto = [...new Set([...(discovery.byDefinition.get(repo.name) ?? []), ...(discovery.byTag.get(repo.name) ?? [])])].sort();
  const services = [...new Set([...repo.services, ...auto])];

  const findings = await ctx.db
    .select({ id: F.id, branch: F.branch, path: F.path, line: F.line, severity: F.severity, production: F.production, reachable: F.reachable, priority: F.priority, meta: F.meta })
    .from(F)
    .where(and(eq(F.repoId, repo.id), eq(F.present, true)));
  const branches = [...new Set(findings.map((f) => f.branch))];
  const [routes, stats, owned] = await Promise.all([
    routesByBranch(ctx, repo, branches),
    services.length ? resourceStats(ctx, services, settings.productionEnvs, now) : Promise.resolve([]),
    owners(ctx, services),
  ]);
  const checkedAt = new Date(now).toISOString();
  const primaryOwner = services.map((s) => owned.get(s)).find(Boolean) ?? null;
  const ownerOf = (service: string | undefined): ProductionContext['owner'] => {
    const o = (service ? owned.get(service) : undefined) ?? primaryOwner;
    return o ? { service: o.service, team: o.team, oncallServiceId: o.oncallServiceId, onCall: o.onCall } : undefined;
  };

  // Each resource maps to its best route in each branch's code; a route sums the traffic of its resources.
  const traffic = new Map<string, Map<RouteDef, { requests: number; errors: number; top: ResourceStat }>>();
  for (const [branch, list] of routes) {
    const byRoute = new Map<RouteDef, { requests: number; errors: number; top: ResourceStat }>();
    if (list.length) {
      for (const s of stats) {
        const route = matchRoute(list, s.resource);
        if (!route) continue;
        const t = byRoute.get(route);
        if (!t) byRoute.set(route, { requests: s.requests, errors: s.errors, top: s });
        else {
          t.requests += s.requests;
          t.errors += s.errors;
          if (s.requests > t.top.requests) t.top = s;
        }
      }
    }
    traffic.set(branch, byRoute);
  }

  let updated = 0;
  let reachable = 0;
  const byBranch = new Map<string, typeof findings>();
  for (const f of findings) byBranch.set(f.branch, [...(byBranch.get(f.branch) ?? []), f]);
  for (const [branch, list] of byBranch) {
    const routeList = routes.get(branch) ?? [];
    const branchTraffic = traffic.get(branch) ?? new Map();
    const changes: Array<{ id: string; production: ProductionContext | null; reachable: boolean; priority: number }> = [];
    for (const f of list) {
      let production: ProductionContext | null = null;
      if (services.length) {
        const route = routeContaining(routeList, f.path, f.line);
        const t = route ? branchTraffic.get(route) : undefined;
        production =
          route && t
            ? {
                reachable: true,
                services,
                matched: 'route',
                route: { method: route.method, path: route.path, file: route.file, line: route.line },
                service: t.top.service,
                resource: t.top.resource,
                requestsPerDay: roundSig(t.requests),
                errorRate: t.requests ? Math.round((t.errors / t.requests) * 1000) / 10 : 0,
                env: t.top.env || undefined,
                owner: ownerOf(t.top.service),
                checkedAt,
              }
            : { reachable: false, services, matched: null, owner: ownerOf(undefined), checkedAt };
      }
      const isReachable = !!production?.reachable;
      if (isReachable) reachable++;
      const priority = priorityOf(f.severity as CodeSeverity, production, { inTests: !!f.meta.inTests });
      const prev = f.production as ProductionContext | null;
      if (withoutCheckedAt(prev) === withoutCheckedAt(production) && f.reachable === isReachable && f.priority === priority) continue;
      changes.push({ id: f.id, production, reachable: isReachable, priority });
    }
    if (!changes.length) continue;
    await ctx.mutex.run(`codesec:${repo.id}:${branch}`, async () => {
      for (const c of changes) {
        await ctx.db
          .update(F)
          .set({ production: c.production as unknown as Record<string, unknown> | null, reachable: c.reachable, priority: c.priority })
          .where(eq(F.id, c.id));
      }
    });
    updated += changes.length;
  }
  await ctx.db.update(R).set({ autoServices: auto, contextAt: new Date(now) }).where(eq(R.id, repo.id));
  return { repo: repo.name, services, reachable, updated };
}

/** Refreshes every repository (the runtime loop). */
export async function refreshAllContexts(ctx: Ctx, now = Date.now()): Promise<ContextRefreshResult[]> {
  const repos = await ctx.db.select({ id: R.id }).from(R);
  if (!repos.length) return [];
  const discovery = await discover(ctx, now);
  const out: ContextRefreshResult[] = [];
  for (const r of repos) {
    try {
      out.push(await refreshRepoContext(ctx, r.id, { now, discovery }));
    } catch (err) {
      ctx.log.warn('codesec: context refresh failed', { err: errorMessage(err), repoId: r.id });
    }
  }
  return out;
}
