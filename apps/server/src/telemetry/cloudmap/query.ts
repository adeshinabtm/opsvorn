// Read side of the cloud map: the catalog (now or as of a past time), its filters and facets, the
// resource detail, the map views (blueprint, isometric, host map, service), what-if impact, cost
// estimates of drawn architectures, the change timeline and the JSON export.
import { and, desc, eq, gt, gte, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { catalogEntities, cloudmapSources, cloudResourceChanges, cloudResourceEdges, cloudResources, cloudResourceVersions, serviceDefinitions, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { awsMetricName } from '../../shared/aws';
import {
  CATEGORY_LABELS,
  DEFAULT_GROUP_BY,
  PRICE_HINTS,
  providerLabel,
  resourceTypeInfo,
  type ChangeAction,
  type CloudChange,
  type CloudEdge,
  type CloudMapSummary,
  type CloudResource,
  type ContainerLevel,
  type EdgeKind,
  type EstimateResponse,
  type Facet,
  type HostMetric,
  type ImpactResponse,
  type MapResource,
  type MapResponse,
  type MapView,
  type MetricLink,
  type OverlayKind,
  type OverlayValues,
  type PlannedResource,
  type RelatedResource,
  type ResourceDetailResponse,
  type ResourceListResponse,
  type SourceStatus,
} from '../../shared/cloudmap';
import { lastCollectedAt } from './collect';
import { layoutBlueprint, layoutHostMap, layoutLayered, shortId, type LayoutEdgeInput, type LayoutResource } from './layout';
import { AliasIndex, computeOverlays } from './overlays';
import { listResourceSources } from './registry';

const DAY = 86_400_000;
type ResourceRow = typeof cloudResources.$inferSelect;
type EdgeRow = typeof cloudResourceEdges.$inferSelect;

// ---------------------------------------------------------------- rows

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function rowToApi(r: ResourceRow): CloudResource {
  return {
    id: r.id,
    provider: r.provider,
    type: r.type,
    name: r.name,
    account: r.account,
    region: r.region,
    zone: r.zone,
    vpc: r.vpc,
    subnet: r.subnet,
    cluster: r.cluster,
    namespace: r.namespace,
    parentId: r.parentId,
    service: r.service,
    owner: r.owner,
    tags: r.tags ?? {},
    attrs: r.attrs ?? {},
    aliases: r.aliases ?? [],
    sources: r.sources ?? [],
    firstSeenAt: r.firstSeenAt.toISOString(),
    lastSeenAt: r.lastSeenAt.toISOString(),
    changedAt: r.changedAt.toISOString(),
    deletedAt: iso(r.deletedAt),
  };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** A stored version (cloud_resource_versions.data) as the resource it was. */
function versionToApi(data: Record<string, unknown>, validFrom: Date, at: Date, firstSeen: Date | undefined): CloudResource {
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, never>) : {});
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return {
    id: String(data.id),
    provider: str(data.provider) ?? 'other',
    type: str(data.type) ?? 'other',
    name: str(data.name) ?? String(data.id),
    account: str(data.account),
    region: str(data.region),
    zone: str(data.zone),
    vpc: str(data.vpc),
    subnet: str(data.subnet),
    cluster: str(data.cluster),
    namespace: str(data.namespace),
    parentId: str(data.parentId),
    service: str(data.service),
    owner: str(data.owner),
    tags: obj(data.tags),
    attrs: obj(data.attrs),
    aliases: list(data.aliases),
    sources: list(data.sources),
    firstSeenAt: (firstSeen && firstSeen < validFrom ? firstSeen : validFrom).toISOString(),
    lastSeenAt: at.toISOString(),
    changedAt: validFrom.toISOString(),
    deletedAt: null,
  };
}

const edgeToApi = (e: EdgeRow): CloudEdge => ({ from: e.fromId, to: e.toId, kind: e.kind as EdgeKind, source: e.source, attrs: e.attrs ?? {}, since: e.validFrom.toISOString() });

function changeToApi(c: typeof cloudResourceChanges.$inferSelect): CloudChange {
  return {
    id: c.id,
    resourceId: c.resourceId,
    at: c.at.toISOString(),
    action: c.action as ChangeAction,
    type: c.type,
    name: c.name,
    provider: c.provider,
    account: c.account,
    region: c.region,
    service: c.service,
    source: c.source,
    diff: c.diff ?? [],
  };
}

// ---------------------------------------------------------------- snapshots

export interface Snapshot {
  /** The snapshot time (null: now). */
  at: number | null;
  resources: CloudResource[];
  edges: CloudEdge[];
}

/**
 * The catalog now, or as it was at `at` (from the versions valid then). Container fields a
 * resource lacks are inherited from its containers (a subnet's VPC, zone and region…).
 */
export async function loadSnapshot(ctx: Ctx, at?: number | null, opts: { deleted?: boolean; now?: number } = {}): Promise<Snapshot> {
  const now = opts.now ?? Date.now();
  if (at === null || at === undefined || at >= now) {
    const [rs, es] = await Promise.all([
      ctx.db
        .select()
        .from(cloudResources)
        .where(opts.deleted ? undefined : isNull(cloudResources.deletedAt)),
      ctx.db.select().from(cloudResourceEdges).where(isNull(cloudResourceEdges.validTo)),
    ]);
    const edges = es.map(edgeToApi);
    const resources = inheritContainers(rs.map(rowToApi), edges);
    return { at: null, resources, edges };
  }
  const t = new Date(at);
  const [vs, es, firsts] = await Promise.all([
    ctx.db
      .select()
      .from(cloudResourceVersions)
      .where(and(lte(cloudResourceVersions.validFrom, t), or(isNull(cloudResourceVersions.validTo), gt(cloudResourceVersions.validTo, t)))),
    ctx.db
      .select()
      .from(cloudResourceEdges)
      .where(and(lte(cloudResourceEdges.validFrom, t), or(isNull(cloudResourceEdges.validTo), gt(cloudResourceEdges.validTo, t)))),
    ctx.db.select({ id: cloudResources.id, firstSeenAt: cloudResources.firstSeenAt }).from(cloudResources),
  ]);
  const first = new Map(firsts.map((f) => [f.id, f.firstSeenAt]));
  const list = vs.map((v) => versionToApi(v.data ?? {}, v.validFrom, t, first.get(v.resourceId)));
  const ids = new Set(list.map((r) => r.id));
  const edges = es.filter((e) => ids.has(e.fromId) && ids.has(e.toId)).map(edgeToApi);
  return { at, resources: inheritContainers(list, edges), edges };
}

const PLACEMENT_FIELDS = ['account', 'region', 'zone', 'vpc', 'subnet'] as const;

/**
 * Fills missing container fields from the containers: namespace → cluster, subnet → VPC, zone,
 * region and account, VPC and cluster → region and account. A resource with no network placement
 * that runs on other resources (a pod on a node, a database on its host) takes the placement its
 * hosts share.
 */
export function inheritContainers(list: CloudResource[], edges: ReadonlyArray<Pick<CloudEdge, 'from' | 'to' | 'kind'>> = []): CloudResource[] {
  const out = list.map((r) => ({ ...r }));
  const byId = new Map(out.map((r) => [r.id, r]));
  const runsOn = new Map<string, CloudResource[]>();
  for (const e of edges) {
    const from = byId.get(e.from);
    const to = byId.get(e.to);
    if (e.kind !== 'runs_on' || !from || !to || from === to || from.vpc || from.subnet) continue;
    const l = runsOn.get(e.from);
    if (l) l.push(to);
    else runsOn.set(e.from, [to]);
  }
  const place = (r: CloudResource, hosts: CloudResource[]) => {
    const shared: Partial<Record<(typeof PLACEMENT_FIELDS)[number], string>> = {};
    for (const f of PLACEMENT_FIELDS) {
      const v = hosts[0]![f];
      if (v && hosts.every((h) => h[f] === v)) shared[f] = v;
    }
    // Hosts elsewhere than the resource says it is (another account or region): leave it.
    if (PLACEMENT_FIELDS.some((f) => r[f] && shared[f] && r[f] !== shared[f])) return;
    for (const f of PLACEMENT_FIELDS) r[f] ??= shared[f] ?? null;
  };
  const fromContainers = () => {
    for (const r of out) {
      if (r.namespace && !r.cluster) r.cluster = byId.get(r.namespace)?.cluster ?? null;
      const subnet = r.subnet ? byId.get(r.subnet) : undefined;
      if (subnet && subnet !== r) {
        r.vpc ??= subnet.vpc;
        r.zone ??= subnet.zone;
        r.region ??= subnet.region;
        r.account ??= subnet.account;
      }
      for (const c of [r.vpc, r.cluster]) {
        const p = c ? byId.get(c) : undefined;
        if (p && p !== r) {
          r.region ??= p.region;
          r.account ??= p.account;
        }
      }
    }
  };
  // Hosts are placed from their containers before anything takes their placement (so a pod that
  // says it is in another region is compared with the node's full placement). Three passes: runs_on
  // chains (service → deployment → pod → node) are a few levels deep.
  for (let pass = 0; pass < 3; pass++) {
    fromContainers();
    for (const [id, hosts] of runsOn) place(byId.get(id)!, hosts);
  }
  fromContainers();
  return out;
}

// ---------------------------------------------------------------- filters and facets

export interface ResourceFilter {
  /** Free text: every word must match the name, id, type, aliases, tags (`key:value`) or placement. */
  q?: string;
  provider?: string[];
  category?: string[];
  type?: string[];
  region?: string[];
  account?: string[];
  owner?: string[];
  service?: string[];
  /** `key:value`, `key` (has the tag) or `-key` (lacks it). */
  tag?: string[];
  untagged?: boolean;
  noOwner?: boolean;
  ids?: string[];
}

/** Sources whose resources are derived from telemetry (APM): they carry no cloud tags of their own. */
const derivedSources = () => new Set(listResourceSources().filter((s) => s.derived).map((s) => s.id));

/** Resources expected to carry tags: not short-lived and not only derived from telemetry. */
export function isTaggable(r: Pick<CloudResource, 'type' | 'sources' | 'provider'>, derived = derivedSources()): boolean {
  if (resourceTypeInfo(r.type).ephemeral) return false;
  if (r.provider === 'apm') return false;
  return !(r.sources.length > 0 && r.sources.every((s) => derived.has(s)));
}

export const isUntagged = (r: CloudResource, derived?: Set<string>) => isTaggable(r, derived) && Object.keys(r.tags).length === 0;
export const hasNoOwner = (r: CloudResource) => !resourceTypeInfo(r.type).ephemeral && !r.owner;

function haystack(r: CloudResource): string {
  const info = resourceTypeInfo(r.type);
  return [
    r.name,
    r.id,
    r.type,
    info.label,
    r.provider,
    r.region,
    r.zone,
    r.account,
    r.service,
    r.owner,
    ...r.aliases,
    ...Object.entries(r.tags).map(([k, v]) => `${k}:${v}`),
    ...['privateIp', 'publicIp', 'dnsName', 'instanceType', 'engine'].map((k) => (typeof r.attrs[k] === 'string' ? (r.attrs[k] as string) : null)),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();
}

function tagMatch(r: CloudResource, expr: string): boolean {
  if (expr.startsWith('-')) return !(expr.slice(1) in r.tags);
  const i = expr.indexOf(':');
  if (i < 0) return expr in r.tags;
  return r.tags[expr.slice(0, i)] === expr.slice(i + 1);
}

type FilterKey = 'provider' | 'category' | 'type' | 'region' | 'account' | 'owner' | 'service' | 'tag';

/** A matcher for the filter, optionally ignoring one dimension (for that dimension's facet). */
export function matcher(f: ResourceFilter, skip?: FilterKey, derived = derivedSources()): (r: CloudResource) => boolean {
  const words = (f.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const set = (k: FilterKey) => (k !== skip && f[k]?.length ? new Set(f[k]) : null);
  const provider = set('provider');
  const category = set('category');
  const type = set('type');
  const region = set('region');
  const account = set('account');
  const owner = set('owner');
  const service = set('service');
  const tags = skip === 'tag' ? [] : (f.tag ?? []);
  const ids = f.ids?.length ? new Set(f.ids) : null;
  return (r) => {
    if (ids && !ids.has(r.id)) return false;
    if (provider && !provider.has(r.provider)) return false;
    if (category && !category.has(resourceTypeInfo(r.type).category)) return false;
    if (type && !type.has(r.type)) return false;
    if (region && !region.has(r.region ?? '')) return false;
    if (account && !account.has(r.account ?? '')) return false;
    if (owner && !owner.has(r.owner ?? '')) return false;
    if (service && !service.has(r.service ?? '')) return false;
    if (f.untagged && !isUntagged(r, derived)) return false;
    if (f.noOwner && !hasNoOwner(r)) return false;
    for (const t of tags) if (!tagMatch(r, t)) return false;
    if (words.length) {
      const hay = haystack(r);
      for (const w of words) if (!hay.includes(w)) return false;
    }
    return true;
  };
}

function facet(list: CloudResource[], key: (r: CloudResource) => string | null, label: (v: string) => string, limit = 100): Facet[] {
  const counts = new Map<string, number>();
  for (const r of list) {
    const v = key(r);
    if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, limit)
    .map(([value, count]) => ({ value, label: label(value), count }));
}

const nameMap = (list: CloudResource[]) => new Map(list.map((r) => [r.id, r.name]));

export type ResourceSort = 'name' | 'type' | 'changed' | 'created';

/** The catalog list with its facets (each facet counted without its own filter). */
export async function listResources(
  ctx: Ctx,
  f: ResourceFilter & { at?: number | null; deleted?: boolean; sort?: ResourceSort; limit?: number; offset?: number },
): Promise<ResourceListResponse> {
  const snap = await loadSnapshot(ctx, f.at, { deleted: f.deleted });
  const all = snap.resources;
  const derived = derivedSources();
  const match = matcher(f, undefined, derived);
  const matching = all.filter(match);
  const names = nameMap(all);
  const without = (k: FilterKey) => all.filter(matcher(f, k, derived));
  const tagKeys = new Map<string, number>();
  for (const r of without('tag')) for (const k of Object.keys(r.tags)) tagKeys.set(k, (tagKeys.get(k) ?? 0) + 1);
  const sorted = [...matching].sort((a, b) => {
    switch (f.sort) {
      case 'type':
        return cmp(a.type, b.type) || cmpName(a, b);
      case 'changed':
        return cmp(b.changedAt, a.changedAt) || cmpName(a, b);
      case 'created':
        return cmp(b.firstSeenAt, a.firstSeenAt) || cmpName(a, b);
      default:
        return cmpName(a, b);
    }
  });
  const offset = Math.max(0, f.offset ?? 0);
  const limit = Math.min(1000, Math.max(1, f.limit ?? 100));
  return {
    resources: sorted.slice(offset, offset + limit),
    total: matching.length,
    facets: {
      provider: facet(without('provider'), (r) => r.provider, providerLabel),
      category: facet(without('category'), (r) => resourceTypeInfo(r.type).category, (v) => CATEGORY_LABELS[v as keyof typeof CATEGORY_LABELS] ?? v),
      type: facet(without('type'), (r) => r.type, (v) => resourceTypeInfo(v).label),
      region: facet(without('region'), (r) => r.region, (v) => v),
      account: facet(without('account'), (r) => r.account, (v) => names.get(v) ?? shortId(v)),
      owner: facet(without('owner'), (r) => r.owner, (v) => v),
      tagKeys: [...tagKeys]
        .sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))
        .slice(0, 100)
        .map(([value, count]) => ({ value, label: value, count })),
    },
    untagged: matching.filter((r) => isUntagged(r, derived)).length,
    noOwner: matching.filter(hasNoOwner).length,
    at: snap.at === null ? null : new Date(snap.at).toISOString(),
  };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const cmpName = (a: CloudResource, b: CloudResource) => cmp(a.name.toLowerCase(), b.name.toLowerCase()) || cmp(a.id, b.id);

// ---------------------------------------------------------------- summary, sources, timeline

export async function sourceStatuses(ctx: Ctx): Promise<SourceStatus[]> {
  const stored = await ctx.db.select().from(cloudmapSources);
  const byId = new Map(stored.map((s) => [s.id, s]));
  const out: SourceStatus[] = listResourceSources().map((src) => {
    const s = byId.get(src.id);
    return {
      id: src.id,
      label: src.label,
      priority: src.priority,
      lastRunAt: iso(s?.lastRunAt),
      lastOkAt: iso(s?.lastOkAt),
      baselineAt: iso(s?.baselineAt),
      error: s?.error ?? null,
      resources: s?.resources ?? 0,
      edges: s?.edges ?? 0,
      durationMs: s?.durationMs ?? 0,
      registered: true,
    };
  });
  const known = new Set(out.map((s) => s.id));
  for (const s of stored) {
    if (known.has(s.id)) continue;
    out.push({ id: s.id, label: s.id, priority: 0, lastRunAt: iso(s.lastRunAt), lastOkAt: iso(s.lastOkAt), baselineAt: iso(s.baselineAt), error: s.error, resources: s.resources, edges: s.edges, durationMs: s.durationMs, registered: false });
  }
  return out;
}

export async function historyFrom(ctx: Ctx): Promise<string | null> {
  const [row] = await ctx.db.select({ first: sql<string | Date | null>`min(${cloudResourceVersions.validFrom})` }).from(cloudResourceVersions);
  const first = row?.first ? new Date(row.first) : null;
  return first && Number.isFinite(first.getTime()) ? first.toISOString().slice(0, 10) : null;
}

export async function summary(ctx: Ctx, now = Date.now()): Promise<CloudMapSummary> {
  const [snap, changes, statuses, from] = await Promise.all([
    loadSnapshot(ctx, null, { now }),
    ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(cloudResourceChanges)
      .where(gt(cloudResourceChanges.at, new Date(now - DAY))),
    sourceStatuses(ctx),
    historyFrom(ctx),
  ]);
  const derived = derivedSources();
  const lastRun = statuses.map((s) => s.lastRunAt).filter((v): v is string => Boolean(v)).sort().at(-1) ?? (lastCollectedAt(ctx) ? new Date(lastCollectedAt(ctx)!).toISOString() : null);
  return {
    resources: snap.resources.length,
    providers: facet(snap.resources, (r) => r.provider, providerLabel),
    categories: facet(snap.resources, (r) => resourceTypeInfo(r.type).category, (v) => CATEGORY_LABELS[v as keyof typeof CATEGORY_LABELS] ?? v),
    changes24h: Number(changes[0]?.n ?? 0),
    untagged: snap.resources.filter((r) => isUntagged(r, derived)).length,
    noOwner: snap.resources.filter(hasNoOwner).length,
    lastCollectAt: lastRun,
    sources: statuses,
    historyFrom: from,
  };
}

export interface TimelineDay {
  day: string;
  created: number;
  changed: number;
  deleted: number;
}

/** Changes per UTC day over the last `days` days (oldest first, every day present). */
export async function timeline(ctx: Ctx, days = 30, now = Date.now()): Promise<{ days: TimelineDay[]; historyFrom: string | null }> {
  const start = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate()) - (days - 1) * DAY;
  const res = await ctx.db.execute(sql`
    select to_char(${cloudResourceChanges.at} at time zone 'UTC', 'YYYY-MM-DD') as day, ${cloudResourceChanges.action} as action, count(*)::int as n
    from ${cloudResourceChanges}
    where ${cloudResourceChanges.at} >= ${new Date(start).toISOString()}::timestamptz
    group by 1, 2`);
  const byDay = new Map<string, TimelineDay>();
  for (let i = 0; i < days; i++) {
    const day = new Date(start + i * DAY).toISOString().slice(0, 10);
    byDay.set(day, { day, created: 0, changed: 0, deleted: 0 });
  }
  for (const r of rows<{ day: string; action: string; n: number }>(res)) {
    const d = byDay.get(r.day);
    if (d && (r.action === 'created' || r.action === 'changed' || r.action === 'deleted')) d[r.action] += Number(r.n);
  }
  return { days: [...byDay.values()], historyFrom: await historyFrom(ctx) };
}

export interface ChangeQuery {
  from?: number;
  to?: number;
  resource?: string;
  action?: ChangeAction[];
  type?: string[];
  provider?: string[];
  q?: string;
  limit?: number;
  /** Paging: changes before this time. */
  before?: number;
  /** Paging: the `next` of the previous page (a collection writes many changes with the same time). */
  cursor?: string;
}

/** `<epoch ms>|<change id>|<resource id>`: the last change of a page, in list order. */
const changeCursor = (c: CloudChange) => `${Date.parse(c.at)}|${c.id}|${c.resourceId}`;

function afterCursor(cursor: string) {
  const m = /^(\d{1,16})\|([0-9a-f-]{36})\|(.+)$/i.exec(cursor);
  if (!m) throw new Error('Invalid cursor');
  const at = new Date(Number(m[1]));
  const [id, rid] = [m[2]!, m[3]!];
  const c = cloudResourceChanges;
  return or(lt(c.at, at), and(eq(c.at, at), or(gt(c.resourceId, rid), and(eq(c.resourceId, rid), gt(c.id, id)))));
}

/** A LIKE pattern matching the text anywhere (its own wildcards taken literally). */
const likeAny = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

export async function listChanges(ctx: Ctx, q: ChangeQuery): Promise<{ changes: CloudChange[]; next: string | null }> {
  const limit = Math.min(500, Math.max(1, q.limit ?? 100));
  const conds = [
    q.from !== undefined ? gte(cloudResourceChanges.at, new Date(q.from)) : undefined,
    q.to !== undefined ? lte(cloudResourceChanges.at, new Date(q.to)) : undefined,
    q.before !== undefined ? lt(cloudResourceChanges.at, new Date(q.before)) : undefined,
    q.cursor ? afterCursor(q.cursor) : undefined,
    q.resource ? eq(cloudResourceChanges.resourceId, q.resource) : undefined,
    q.action?.length ? inArray(cloudResourceChanges.action, q.action) : undefined,
    q.type?.length ? inArray(cloudResourceChanges.type, q.type) : undefined,
    q.provider?.length ? inArray(cloudResourceChanges.provider, q.provider) : undefined,
    q.q ? sql`(${cloudResourceChanges.name} ilike ${likeAny(q.q)} or ${cloudResourceChanges.resourceId} ilike ${likeAny(q.q)})` : undefined,
  ].filter(Boolean);
  const list = await ctx.db
    .select()
    .from(cloudResourceChanges)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(cloudResourceChanges.at), cloudResourceChanges.resourceId, cloudResourceChanges.id)
    .limit(limit + 1);
  const more = list.length > limit;
  const page = list.slice(0, limit).map(changeToApi);
  const last = page.at(-1);
  return { changes: page, next: more && last ? changeCursor(last) : null };
}

// ---------------------------------------------------------------- detail

/** The host name a resource reports metrics under (hosts, EC2 instances and nodes known by a host alias). */
export function hostNameOf(r: Pick<CloudResource, 'id' | 'type' | 'aliases' | 'attrs'>): string | null {
  if (typeof r.attrs.hostname === 'string' && r.attrs.hostname) return r.attrs.hostname;
  for (const key of [r.id, ...r.aliases]) if (key.startsWith('host:')) return key.slice(5);
  return null;
}

const arnPart = (id: string, marker: string): string | null => {
  const i = id.indexOf(marker);
  return i >= 0 ? id.slice(i + marker.length) : null;
};

/** Metrics queries for the resource (host metrics, CloudWatch metrics as the AWS integration names them). */
export function metricLinks(r: CloudResource): MetricLink[] {
  const out: MetricLink[] = [];
  const host = hostNameOf(r);
  if (host) {
    out.push(
      { label: 'CPU (user)', query: `avg:system.cpu.user{host:${host}}` },
      { label: 'Memory usable', query: `avg:system.mem.pct_usable{host:${host}}` },
      { label: 'Load (1m)', query: `avg:system.load.1{host:${host}}` },
    );
  }
  const aws = (ns: string, metric: string, agg: string, tag: string, value: string | null, label: string) => {
    if (value) out.push({ label, query: `${agg}:${awsMetricName(ns, metric)}{${tag}:${value}}` });
  };
  switch (r.type) {
    case 'aws.ec2.instance':
      aws('AWS/EC2', 'CPUUtilization', 'avg', 'instanceid', arnPart(r.id, 'instance/') ?? r.aliases.find((a) => /^i-[0-9a-f]+$/.test(a)) ?? null, 'CloudWatch CPU');
      break;
    case 'aws.rds.instance':
      aws('AWS/RDS', 'CPUUtilization', 'avg', 'dbinstanceidentifier', arnPart(r.id, ':db:') ?? r.name, 'CloudWatch CPU');
      aws('AWS/RDS', 'DatabaseConnections', 'avg', 'dbinstanceidentifier', arnPart(r.id, ':db:') ?? r.name, 'Connections');
      break;
    case 'aws.lambda.function':
      aws('AWS/Lambda', 'Invocations', 'sum', 'functionname', arnPart(r.id, ':function:') ?? r.name, 'Invocations');
      aws('AWS/Lambda', 'Errors', 'sum', 'functionname', arnPart(r.id, ':function:') ?? r.name, 'Errors');
      break;
    case 'aws.sqs.queue':
      aws('AWS/SQS', 'ApproximateNumberOfMessagesVisible', 'avg', 'queuename', r.name, 'Messages visible');
      break;
    case 'aws.dynamodb.table':
      aws('AWS/DynamoDB', 'ConsumedReadCapacityUnits', 'sum', 'tablename', arnPart(r.id, ':table/') ?? r.name, 'Read capacity');
      break;
    case 'aws.elasticache.cluster':
      aws('AWS/ElastiCache', 'CPUUtilization', 'avg', 'cacheclusterid', arnPart(r.id, ':cluster:') ?? r.name, 'CloudWatch CPU');
      break;
    case 'aws.elb.load-balancer':
      aws('AWS/ApplicationELB', 'RequestCount', 'sum', 'loadbalancer', arnPart(r.id, ':loadbalancer/'), 'Requests');
      break;
  }
  return out;
}

const qs = (q: string) => encodeURIComponent(q);

/** In-app links: host, APM service, traces, logs, catalog entry, database, cost. */
export function inAppLinks(r: CloudResource, extra: { cost?: boolean } = {}): Array<{ label: string; href: string }> {
  const out: Array<{ label: string; href: string }> = [];
  const host = hostNameOf(r);
  const svc = r.type === 'apm.service' ? r.name : r.service;
  if (host) out.push({ label: 'Host', href: `/infrastructure/hosts/${encodeURIComponent(host)}` }, { label: 'Host logs', href: `/logs?q=${qs(`host:${host}`)}` });
  if (svc) {
    out.push(
      { label: 'APM service', href: `/apm/services/${encodeURIComponent(svc)}` },
      { label: 'Traces', href: `/apm/traces?q=${qs(`service:${svc}`)}` },
      { label: 'Service logs', href: `/logs?q=${qs(`service:${svc}`)}` },
      { label: 'Catalog entry', href: `/catalog/service/${encodeURIComponent(svc)}` },
    );
  }
  if (r.type === 'dbm.instance' && r.id.startsWith('dbm:')) out.push({ label: 'Database monitoring', href: `/databases/instances/${encodeURIComponent(r.id.slice(4))}` });
  if (extra.cost) out.push({ label: 'Cost explorer', href: '/cost/explorer' });
  out.push({ label: 'Change history', href: `/cloud-map/changes?resource=${qs(r.id)}` });
  return out;
}

interface OncallInfo {
  team: string | null;
  oncallServiceId: string | null;
}

/** The catalog's team and on-call service of each telemetry service name. */
async function catalogOf(ctx: Ctx, names: string[]): Promise<Map<string, OncallInfo>> {
  const out = new Map<string, OncallInfo>();
  if (!names.length) return out;
  const [entities, defs] = await Promise.all([
    ctx.db
      .select({ name: catalogEntities.name, owner: catalogEntities.owner, oncall: catalogEntities.oncallServiceId })
      .from(catalogEntities)
      .where(and(eq(catalogEntities.kind, 'service'), inArray(catalogEntities.name, names))),
    ctx.db
      .select({ name: serviceDefinitions.service, team: serviceDefinitions.team, oncall: serviceDefinitions.oncallServiceId })
      .from(serviceDefinitions)
      .where(inArray(serviceDefinitions.service, names)),
  ]);
  for (const e of entities) out.set(e.name, { team: e.owner?.replace(/^(group|team):/, '') ?? null, oncallServiceId: e.oncall });
  for (const d of defs) {
    const cur = out.get(d.name);
    out.set(d.name, { team: d.team ?? cur?.team ?? null, oncallServiceId: d.oncall ?? cur?.oncallServiceId ?? null });
  }
  return out;
}

function containerRelations(r: CloudResource, all: CloudResource[], byId: Map<string, CloudResource>): RelatedResource[] {
  const out: RelatedResource[] = [];
  const summary = (x: CloudResource) => ({ id: x.id, name: x.name, type: x.type, provider: x.provider, ...(x.deletedAt ? { deleted: true } : {}) });
  const fields: Array<ContainerLevel | 'parent'> = ['account', 'vpc', 'subnet', 'cluster', 'namespace', 'parent'];
  for (const f of fields) {
    const v = f === 'parent' ? r.parentId : r[f];
    const c = v ? byId.get(v) : undefined;
    if (c && c.id !== r.id) out.push({ kind: 'contains', direction: 'in', resource: summary(c) });
  }
  const info = resourceTypeInfo(r.type);
  let children = 0;
  for (const x of all) {
    if (x.id === r.id) continue;
    const inside = x.parentId === r.id || (info.container && x[info.container] === r.id);
    if (!inside) continue;
    if (++children > 50) break;
    out.push({ kind: 'contains', direction: 'out', resource: summary(x) });
  }
  return out;
}

export async function resourceDetail(ctx: Ctx, key: string, now = Date.now()): Promise<ResourceDetailResponse | null> {
  const snap = await loadSnapshot(ctx, null, { now });
  const index = new AliasIndex(snap.resources);
  let id = index.resolve(key);
  let resource = id ? snap.resources.find((r) => r.id === id) : undefined;
  if (!resource) {
    // A deleted resource (tombstone).
    const [row] = await ctx.db.select().from(cloudResources).where(eq(cloudResources.id, key)).limit(1);
    if (!row) return null;
    resource = rowToApi(row);
    id = row.id;
  }
  const byId = new Map(snap.resources.map((r) => [r.id, r]));
  byId.set(resource.id, resource);
  const related: RelatedResource[] = [];
  for (const e of snap.edges) {
    if (e.from !== id && e.to !== id) continue;
    const other = byId.get(e.from === id ? e.to : e.from);
    if (!other) continue;
    related.push({ kind: e.kind, direction: e.from === id ? 'out' : 'in', resource: { id: other.id, name: other.name, type: other.type, provider: other.provider } });
  }
  related.push(...containerRelations(resource, snap.resources, byId));
  const [changes, overlays] = await Promise.all([
    ctx.db
      .select()
      .from(cloudResourceChanges)
      // Changes recorded under the ids of resources merged into this one, too.
      .where(inArray(cloudResourceChanges.resourceId, [resource.id, ...resource.aliases.slice(0, 50)]))
      .orderBy(desc(cloudResourceChanges.at))
      .limit(50),
    resource.deletedAt ? Promise.resolve({} as OverlayValues) : computeOverlays(ctx, snap.resources, snap.edges, { kinds: ['health', 'cost', 'security'], now }, index),
  ]);
  const svc = resource.type === 'apm.service' ? resource.name : resource.service;
  const catalog = svc ? (await catalogOf(ctx, [svc])).get(svc) : undefined;
  const owner = resource.owner;
  const ownerSource: ResourceDetailResponse['owner']['source'] = !owner
    ? null
    : resource.tags.team === owner || resource.tags.owner === owner
      ? 'tag'
      : catalog?.team === owner
        ? 'catalog'
        : 'source';
  const cost = overlays.cost?.[resource.id] ?? null;
  return {
    resource,
    related,
    changes: changes.map(changeToApi),
    health: overlays.health?.[resource.id] ?? null,
    cost,
    security: overlays.security?.[resource.id] ?? null,
    metrics: metricLinks(resource),
    links: inAppLinks(resource, { cost: Boolean(cost) }),
    owner: { team: owner, source: ownerSource, oncallServiceId: catalog?.oncallServiceId ?? null },
  };
}

// ---------------------------------------------------------------- map

/** Types drawn in the host map. */
export const HOST_TYPES = new Set(['host', 'aws.ec2.instance', 'gcp.compute.instance', 'azure.vm', 'k8s.node']);
/** Application-level resources: shown in the network views only with `workloads` (Kubernetes preset, service view). */
const WORKLOAD_TYPES = new Set(['k8s.pod', 'k8s.deployment', 'k8s.statefulset', 'k8s.daemonset', 'k8s.cronjob', 'k8s.job']);
export const isWorkload = (r: Pick<CloudResource, 'type' | 'provider'>) => r.provider === 'apm' || WORKLOAD_TYPES.has(r.type);

export interface MapQuery {
  view: MapView;
  groupBy?: string[];
  filter?: ResourceFilter;
  at?: number | null;
  overlays?: OverlayKind[];
  metric?: HostMetric;
  expand?: string[];
  /** Blueprint and isometric: include services, deployments and pods (default: when grouped by cluster, namespace or service). */
  workloads?: boolean;
  /** Service view: the service (name or resource id) to focus on. */
  service?: string | null;
  aggregateAbove?: number;
  changeHours?: number;
  now?: number;
}

const toLayout = (r: CloudResource): LayoutResource => ({
  id: r.id,
  name: r.name,
  type: r.type,
  provider: r.provider,
  account: r.account,
  region: r.region,
  zone: r.zone,
  vpc: r.vpc,
  subnet: r.subnet,
  cluster: r.cluster,
  namespace: r.namespace,
  service: r.service,
  owner: r.owner,
  tags: r.tags,
  detail: detailOf(r),
});

/** The text after the type on a node ("m6i.large", "postgres 16", "nodejs20.x"). */
function detailOf(r: CloudResource): string | null {
  const a = r.attrs;
  for (const k of ['instanceType', 'instanceClass', 'nodeType', 'machineType', 'size', 'runtime', 'engine', 'cidr', 'cidrBlock', 'version']) {
    const v = a[k];
    if (typeof v === 'string' && v) return k === 'engine' && typeof a.engineVersion === 'string' ? `${v} ${a.engineVersion}` : v;
  }
  return null;
}

const toMapResource = (r: CloudResource): MapResource => ({ id: r.id, name: r.name, type: r.type, provider: r.provider, account: r.account, region: r.region, zone: r.zone, service: r.service, owner: r.owner, tags: r.tags });

/** Resolves a service name or id to the apm.service resource id. */
function serviceResource(list: CloudResource[], key: string | null | undefined): CloudResource | undefined {
  if (!key) return undefined;
  return list.find((r) => r.type === 'apm.service' && (r.id === key || r.name === key)) ?? list.find((r) => r.id === key);
}

/**
 * The service view's resources and edges: services, what they call, and the infrastructure they
 * run on (runs_on chains from span resource attributes) or are tagged with (`service` tag → uses),
 * and what routes traffic to them (load balancers, CDNs, DNS). With a focus: the focus, its
 * callers, everything downstream of it, its infrastructure and the routing in front of it.
 */
export function serviceGraph(all: CloudResource[], edges: CloudEdge[], focusKey?: string | null): { resources: CloudResource[]; edges: LayoutEdgeInput[]; focus: string | null } {
  const byId = new Map(all.map((r) => [r.id, r]));
  const svcs = all.filter((r) => r.type === 'apm.service');
  const svcByName = new Map(svcs.map((s) => [s.name, s.id]));
  const drawn: LayoutEdgeInput[] = edges.filter((e) => e.kind !== 'contains' && byId.has(e.from) && byId.has(e.to)).map((e) => ({ from: e.from, to: e.to, kind: e.kind }));
  const have = new Set(drawn.map((e) => `${e.from}>${e.to}`));
  // Infrastructure tagged with a service (RDS tagged service:payments) is used by that service.
  for (const r of all) {
    if (!r.service || r.type === 'apm.service' || isWorkload(r) || resourceTypeInfo(r.type).container) continue;
    const s = svcByName.get(r.service);
    if (!s || have.has(`${s}>${r.id}`) || have.has(`${r.id}>${s}`)) continue;
    drawn.push({ from: s, to: r.id, kind: 'uses' });
    have.add(`${s}>${r.id}`);
  }
  const out = new Map<string, LayoutEdgeInput[]>();
  const inc = new Map<string, LayoutEdgeInput[]>();
  for (const e of drawn) {
    out.set(e.from, [...(out.get(e.from) ?? []), e]);
    inc.set(e.to, [...(inc.get(e.to) ?? []), e]);
  }
  const focus = serviceResource(all, focusKey);
  const keep = new Set<string>();
  if (focus) {
    keep.add(focus.id);
    for (const e of inc.get(focus.id) ?? []) if (e.kind === 'calls') keep.add(e.from);
    const queue = [focus.id];
    while (queue.length) {
      const id = queue.shift()!;
      for (const e of out.get(id) ?? []) {
        if (keep.has(e.to)) continue;
        keep.add(e.to);
        queue.push(e.to);
      }
    }
  } else {
    // Every service and everything reachable from the services.
    const queue = svcs.map((s) => s.id);
    for (const id of queue) keep.add(id);
    while (queue.length) {
      const id = queue.shift()!;
      for (const e of out.get(id) ?? []) {
        if (keep.has(e.to)) continue;
        keep.add(e.to);
        queue.push(e.to);
      }
    }
  }
  // How traffic gets there: the DNS zones, CDNs, load balancers and target groups routing to it.
  const upstream = [...keep];
  while (upstream.length) {
    const id = upstream.shift()!;
    for (const e of inc.get(id) ?? []) {
      if (e.kind !== 'routes' || keep.has(e.from)) continue;
      keep.add(e.from);
      upstream.push(e.from);
    }
  }
  const resources = all.filter((r) => keep.has(r.id) && !resourceTypeInfo(r.type).container);
  const ids = new Set(resources.map((r) => r.id));
  return { resources, edges: drawn.filter((e) => ids.has(e.from) && ids.has(e.to)), focus: focus?.id ?? null };
}

/** Container levels grouped by: account, subnet and namespace resources not grouped by are left out (VPCs and clusters stay as nodes). */
function scopeNetwork(list: CloudResource[], groupBy: string[], workloads: boolean): CloudResource[] {
  const grouped = new Set(groupBy);
  return list.filter((r) => {
    if (!workloads && isWorkload(r)) return false;
    const c = resourceTypeInfo(r.type).container;
    if (c && (c === 'account' || c === 'subnet' || c === 'namespace') && !grouped.has(c)) return false;
    return true;
  });
}

function trimOverlays(values: OverlayValues, ids: Set<string>): OverlayValues {
  const pick = <T>(rec: Record<string, T> | undefined) => {
    if (!rec) return undefined;
    const out: Record<string, T> = {};
    for (const id of ids) if (rec[id] !== undefined) out[id] = rec[id]!;
    return out;
  };
  const out: OverlayValues = {};
  if (values.health) out.health = pick(values.health);
  if (values.cost) out.cost = pick(values.cost);
  if (values.security) out.security = pick(values.security);
  if (values.changes) out.changes = pick(values.changes);
  if (values.metric) out.metric = { ...values.metric, values: pick(values.metric.values)! };
  return out;
}

export async function buildMap(ctx: Ctx, q: MapQuery): Promise<MapResponse> {
  const now = q.now ?? Date.now();
  const snap = await loadSnapshot(ctx, q.at, { now });
  const all = snap.resources;
  const groupBy = q.view === 'service' ? [] : q.groupBy?.length ? q.groupBy : DEFAULT_GROUP_BY[q.view];
  const match = matcher(q.filter ?? {});
  const names = nameMap(all);
  let layout: MapResponse['layout'];
  let shown: CloudResource[];
  let servicesList: string[] | undefined;
  let focusId: string | null = null;
  if (q.view === 'service') {
    const g = serviceGraph(all, snap.edges, q.service);
    shown = g.resources.filter((r) => r.id === g.focus || match(r));
    const ids = new Set(shown.map((r) => r.id));
    focusId = g.focus;
    layout = layoutLayered(shown.map(toLayout), g.edges.filter((e) => ids.has(e.from) && ids.has(e.to)), { expand: q.expand, aggregateAbove: q.aggregateAbove, focus: g.focus, names });
    servicesList = all
      .filter((r) => r.type === 'apm.service')
      .map((r) => r.name)
      .sort();
  } else if (q.view === 'hostmap') {
    shown = all.filter((r) => HOST_TYPES.has(r.type) && match(r));
    layout = layoutHostMap(shown.map(toLayout), { groupBy, names });
  } else {
    const workloads = q.workloads ?? groupBy.some((l) => l === 'cluster' || l === 'namespace' || l === 'service');
    shown = scopeNetwork(all, groupBy, workloads).filter(match);
    const ids = new Set(shown.map((r) => r.id));
    const edges = snap.edges.filter((e) => e.kind !== 'contains' && ids.has(e.from) && ids.has(e.to));
    layout = layoutBlueprint(shown.map(toLayout), edges, { groupBy, expand: q.expand, aggregateAbove: q.aggregateAbove, names });
  }
  const inMap = new Set<string>();
  for (const n of layout.nodes) {
    if (n.resourceId) inMap.add(n.resourceId);
    for (const id of n.aggregate?.ids ?? []) inMap.add(id);
  }
  for (const g of layout.groups) if (g.resourceId) inMap.add(g.resourceId);
  const kinds = (q.overlays ?? []).filter((k, i, l) => l.indexOf(k) === i);
  const overlays = kinds.length
    ? trimOverlays(await computeOverlays(ctx, all, snap.edges, { kinds, now, at: q.at ?? undefined, changeHours: q.changeHours, metric: q.metric }), inMap)
    : {};
  const byId = new Map(all.map((r) => [r.id, r]));
  const resources: Record<string, MapResource> = {};
  for (const id of inMap) {
    const r = byId.get(id);
    if (r) resources[id] = toMapResource(r);
  }
  return {
    view: q.view,
    groupBy,
    at: snap.at === null ? null : new Date(snap.at).toISOString(),
    layout,
    resources,
    overlays,
    ...(q.view === 'service' ? { services: servicesList, service: focusId ? (byId.get(focusId)?.name ?? focusId) : null } : {}),
  };
}

// ---------------------------------------------------------------- impact (what-if)

const MAX_IMPACT = 500;

/**
 * What depends on a resource, directly or transitively: callers (calls), workloads on it (runs_on),
 * users (uses), routers (routes), what it is attached to, its replicas and everything inside it.
 */
export async function impactOf(ctx: Ctx, key: string, now = Date.now()): Promise<ImpactResponse | null> {
  const snap = await loadSnapshot(ctx, null, { now });
  const index = new AliasIndex(snap.resources);
  const id = index.resolve(key);
  const byId = new Map(snap.resources.map((r) => [r.id, r]));
  const root = id ? byId.get(id) : undefined;
  if (!root) return null;
  const dependents = new Map<string, Array<{ id: string; via: EdgeKind }>>();
  const add = (of: string, dep: string, via: EdgeKind) => {
    const l = dependents.get(of);
    if (l) l.push({ id: dep, via });
    else dependents.set(of, [{ id: dep, via }]);
  };
  for (const e of snap.edges) {
    if (e.kind === 'calls' || e.kind === 'runs_on' || e.kind === 'uses' || e.kind === 'routes') add(e.to, e.from, e.kind);
    else if (e.kind === 'attached' || e.kind === 'replicates' || e.kind === 'contains') add(e.from, e.to, e.kind);
  }
  for (const r of snap.resources) {
    for (const c of [r.parentId, r.vpc, r.subnet, r.cluster, r.namespace]) if (c && c !== r.id && byId.has(c)) add(c, r.id, 'contains');
  }
  const seen = new Map<string, { depth: number; via: EdgeKind }>([[root.id, { depth: 0, via: 'contains' }]]);
  const queue = [root.id];
  while (queue.length && seen.size <= MAX_IMPACT) {
    const cur = queue.shift()!;
    const depth = seen.get(cur)!.depth;
    for (const d of (dependents.get(cur) ?? []).sort((a, b) => cmp(a.id, b.id))) {
      if (seen.has(d.id)) continue;
      seen.set(d.id, { depth: depth + 1, via: d.via });
      queue.push(d.id);
    }
  }
  seen.delete(root.id);
  const affected = [...seen]
    .map(([rid, s]) => ({ ...toMapResource(byId.get(rid)!), depth: s.depth, via: s.via }))
    .sort((a, b) => a.depth - b.depth || cmp(a.type, b.type) || cmp(a.name, b.name))
    .slice(0, MAX_IMPACT);
  const svcNames = new Set<string>();
  for (const r of [root, ...affected.map((a) => byId.get(a.id)!)]) {
    if (r.type === 'apm.service') svcNames.add(r.name);
    else if (r.service) svcNames.add(r.service);
  }
  const svcList = [...svcNames].sort();
  const catalog = await catalogOf(ctx, svcList);
  const oncallIds = [...new Set([...catalog.values()].map((c) => c.oncallServiceId).filter((v): v is string => Boolean(v)))];
  const oncall = oncallIds.length ? await ctx.db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, oncallIds)) : [];
  return { resource: toMapResource(root), affected, services: svcList, oncall: oncall.sort((a, b) => cmp(a.name, b.name)) };
}

// ---------------------------------------------------------------- estimate

/** Monthly cost of existing resources (actual cost data, else the list-price hint) and drawn ones. */
export async function estimate(ctx: Ctx, input: { resourceIds?: string[]; planned?: PlannedResource[] }, now = Date.now()): Promise<EstimateResponse> {
  const snap = await loadSnapshot(ctx, null, { now });
  const index = new AliasIndex(snap.resources);
  const byId = new Map(snap.resources.map((r) => [r.id, r]));
  const ids = [...new Set((input.resourceIds ?? []).map((k) => index.resolve(k)).filter((v): v is string => Boolean(v)))].slice(0, 5000);
  const chosen = ids.map((id) => byId.get(id)!).filter(Boolean);
  const costs = chosen.length ? ((await computeOverlays(ctx, snap.resources, snap.edges, { kinds: ['cost'], now }, index)).cost ?? {}) : {};
  const currencies = new Map<string, number>();
  const lines: EstimateResponse['lines'] = [];
  for (const r of chosen) {
    const c = costs[r.id];
    if (c) {
      currencies.set(c.currency, (currencies.get(c.currency) ?? 0) + 1);
      lines.push({ id: r.id, name: r.name, type: r.type, monthly: c.monthly, basis: 'actual' });
    } else if (PRICE_HINTS[r.type] !== undefined) lines.push({ id: r.id, name: r.name, type: r.type, monthly: PRICE_HINTS[r.type]!, basis: 'list' });
    else lines.push({ id: r.id, name: r.name, type: r.type, monthly: 0, basis: 'unknown' });
  }
  for (const p of input.planned ?? []) {
    if (typeof p.monthly === 'number' && Number.isFinite(p.monthly)) lines.push({ id: p.id, name: p.name, type: p.type, monthly: Math.max(0, p.monthly), basis: 'override' });
    else if (PRICE_HINTS[p.type] !== undefined) lines.push({ id: p.id, name: p.name, type: p.type, monthly: PRICE_HINTS[p.type]!, basis: 'list' });
    else lines.push({ id: p.id, name: p.name, type: p.type, monthly: 0, basis: 'unknown' });
  }
  const currency = [...currencies].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'USD';
  const total = Math.round(lines.reduce((s, l) => s + l.monthly, 0) * 100) / 100;
  return { currency, total, lines: lines.sort((a, b) => b.monthly - a.monthly || cmp(a.name, b.name)) };
}

// ---------------------------------------------------------------- export

export interface ExportDocument {
  format: 'opsvorn.cloudmap/v1';
  at: string | null;
  exportedAt: string;
  resources: CloudResource[];
  edges: CloudEdge[];
}

/** The (filtered) catalog with its edges, as JSON (re-importable as a fixture: `resources` and `edges`). */
export async function exportJson(ctx: Ctx, q: { at?: number | null; filter?: ResourceFilter }, now = Date.now()): Promise<ExportDocument> {
  const snap = await loadSnapshot(ctx, q.at, { now });
  const resources = snap.resources.filter(matcher(q.filter ?? {}));
  const ids = new Set(resources.map((r) => r.id));
  return {
    format: 'opsvorn.cloudmap/v1',
    at: snap.at === null ? null : new Date(snap.at).toISOString(),
    exportedAt: new Date(now).toISOString(),
    resources,
    edges: snap.edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
  };
}
