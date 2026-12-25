// Accounts, the resource inventory (search, facets, detail with relationships, configuration history
// and links to the resource's telemetry), the overview and catalog metadata.
import { and, asc, desc, eq, gte, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { hosts, postureAccounts, postureCustomRules, postureFindings, postureResources, postureScans, postureSnapshots, postureTrend, services } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { badRequest, errorMessage, notFound } from '../../lib/util';
import {
  CONDITION_OPERATORS,
  FRAMEWORKS,
  POSTURE_PROVIDERS,
  POSTURE_SEVERITIES,
  PROVIDER_LABELS,
  RESOURCE_TYPES,
  RULE_CATEGORIES,
  SEVERITY_RANK,
  resourceTypeLabel,
  type PostureAccount,
  type PostureAccountStatus,
  type PostureFacetValue,
  type PostureMeta,
  type PostureOverview,
  type PostureProvider,
  type PostureRelationship,
  type PostureResource,
  type PostureResourceDetail,
  type PostureResourcesResponse,
  type PostureScan,
  type PostureSeverity,
  type PostureTopResource,
  type PostureTrendPoint,
  type RiskFactor,
  type RuleCategory,
  type TelemetryLink,
} from '../../shared/posture';
import { alertTargets, resolveFindingAlerts } from './alerting';
import { attackPaths } from './attackpaths';
import { frameworkSummaries, loadEvalRows, openBySeverity, postureScore } from './compliance';
import { findingsByIds, matchingFindingIds, parseFindingQuery, uuidOrNil } from './findings';
import type { Catalog } from './rules';
import { scanRunning, syncAccounts, toScan, type AccountRow } from './scan';
import { chunks, utcDay } from './util';

const DAY = 86_400_000;
const ACCOUNT_STATUSES: PostureAccountStatus[] = ['pending', 'scanning', 'ok', 'partial', 'error', 'disabled'];

const asSeverity = (s: string): PostureSeverity => ((POSTURE_SEVERITIES as readonly string[]).includes(s) ? (s as PostureSeverity) : 'medium');
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

// ------------------------------------------------------------------------------------ accounts

export function toAccount(row: AccountRow, serviceName: string | null): PostureAccount {
  const status: PostureAccountStatus = !row.enabled
    ? 'disabled'
    : scanRunning(row.id)
      ? 'scanning'
      : ACCOUNT_STATUSES.includes(row.status as PostureAccountStatus) && row.status !== 'disabled'
        ? (row.status as PostureAccountStatus)
        : 'pending';
  return {
    id: row.id,
    kind: row.kind === 'kubernetes' ? 'kubernetes' : 'cloud',
    provider: row.provider as PostureProvider,
    name: row.name,
    externalId: row.externalId,
    cloudAccountId: row.cloudAccountId,
    enabled: row.enabled,
    status,
    lastScanAt: iso(row.lastScanAt),
    nextScanAt: row.enabled ? iso(row.nextScanAt) : null,
    lastError: row.lastError,
    lastDurationMs: row.lastDurationMs,
    resourceCount: row.resourceCount,
    openFindings: row.openFindings,
    score: row.score,
    serviceId: row.serviceId,
    serviceName,
    owner: row.owner,
  };
}

/** Every posture account; `sync` first picks up newly connected cloud accounts and clusters. */
export async function listAccounts(ctx: Ctx, opts: { sync?: boolean } = {}): Promise<PostureAccount[]> {
  if (opts.sync) {
    try {
      await syncAccounts(ctx);
    } catch (err) {
      ctx.log.warn(`cspm: syncing posture accounts failed: ${errorMessage(err)}`);
    }
  }
  const list = await ctx.db
    .select({ account: postureAccounts, serviceName: services.name })
    .from(postureAccounts)
    .leftJoin(services, eq(services.id, postureAccounts.serviceId))
    .orderBy(asc(postureAccounts.provider), asc(postureAccounts.name));
  return list.map((r) => toAccount(r.account, r.serviceName));
}

export async function getAccount(ctx: Ctx, id: string): Promise<PostureAccount> {
  const [row] = await ctx.db
    .select({ account: postureAccounts, serviceName: services.name })
    .from(postureAccounts)
    .leftJoin(services, eq(services.id, postureAccounts.serviceId))
    .where(eq(postureAccounts.id, id));
  if (!row) throw notFound('Posture account');
  return toAccount(row.account, row.serviceName);
}

export interface AccountPatch {
  enabled?: boolean;
  serviceId?: string | null;
  owner?: string | null;
}

/**
 * Enables or disables scanning of an account and sets who owns its findings. Enabling schedules a
 * scan right away; disabling takes its findings out of scores and the explorer (they come back with
 * the next scan once re-enabled).
 */
export async function updateAccount(ctx: Ctx, id: string, patch: AccountPatch): Promise<{ account: PostureAccount; changed: boolean }> {
  const [row] = await ctx.db.select().from(postureAccounts).where(eq(postureAccounts.id, id));
  if (!row) throw notFound('Posture account');
  if (patch.serviceId) {
    const [svc] = await ctx.db.select({ id: services.id }).from(services).where(eq(services.id, patch.serviceId));
    if (!svc) throw badRequest('Unknown service');
  }
  const set: Partial<typeof postureAccounts.$inferInsert> = { updatedAt: new Date() };
  let enabledChanged = false;
  if (patch.enabled !== undefined && patch.enabled !== row.enabled) {
    enabledChanged = true;
    set.enabled = patch.enabled;
    set.status = patch.enabled ? 'pending' : 'disabled';
    set.nextScanAt = patch.enabled ? new Date() : null;
  }
  if (patch.serviceId !== undefined) set.serviceId = patch.serviceId;
  if (patch.owner !== undefined) set.owner = patch.owner?.trim() ? patch.owner.trim().slice(0, 200) : null;
  await ctx.db.update(postureAccounts).set(set).where(eq(postureAccounts.id, id));
  if (enabledChanged && !patch.enabled) await releaseAccountPages(ctx, id);
  return { account: await getAccount(ctx, id), changed: enabledChanged };
}

/**
 * Resolves the pages of a disabled account's findings: nobody watches the account any more. Its
 * still-failing findings page again once scanning is re-enabled.
 */
async function releaseAccountPages(ctx: Ctx, accountId: string): Promise<number> {
  const paged = await ctx.db
    .select({ id: postureFindings.id })
    .from(postureFindings)
    .where(and(eq(postureFindings.accountId, accountId), eq(postureFindings.alertKind, 'page'), isNull(postureFindings.resolvedAt)));
  if (!paged.length) return 0;
  const ids = paged.map((p) => p.id);
  const resolved = await resolveFindingAlerts(ctx, await alertTargets(ctx, ids));
  for (const group of chunks(ids, 500)) {
    await ctx.db.update(postureFindings).set({ alertedAt: null, alertKind: null, alertServiceId: null }).where(inArray(postureFindings.id, group));
  }
  return resolved;
}

export async function listScans(ctx: Ctx, opts: { accountId?: string; limit?: number } = {}): Promise<PostureScan[]> {
  const list = await ctx.db
    .select({ scan: postureScans, accountName: postureAccounts.name })
    .from(postureScans)
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureScans.accountId))
    .where(opts.accountId ? eq(postureScans.accountId, opts.accountId) : undefined)
    .orderBy(desc(postureScans.startedAt))
    .limit(Math.min(500, Math.max(1, opts.limit ?? 50)));
  return list.map((r) => toScan(r.scan, r.accountName));
}

// ------------------------------------------------------------------------------------ facets

type FacetFn<T> = (item: T) => string[];

/** Filters items and counts facet values; each facet's counts ignore its own filter. */
function facetize<T>(
  items: T[],
  facets: Record<string, FacetFn<T>>,
  filters: Record<string, string[]>,
  tests: Array<(item: T) => boolean>,
  label: (facet: string, value: string) => string | undefined,
  order: Record<string, readonly string[]> = {},
  limits: Record<string, number> = {},
): { matched: T[]; facets: Record<string, PostureFacetValue[]> } {
  const active = Object.entries(filters)
    .filter(([, v]) => v.length)
    .map(([name, v]) => [name, new Set(v)] as const);
  const counts = new Map<string, Map<string, number>>(Object.keys(facets).map((f) => [f, new Map()]));
  const bump = (facet: string, item: T) => {
    const m = counts.get(facet)!;
    for (const v of facets[facet]!(item)) m.set(v, (m.get(v) ?? 0) + 1);
  };
  const matched: T[] = [];
  for (const item of items) {
    if (!tests.every((t) => t(item))) continue;
    let failedOn: string | null = null;
    let failures = 0;
    for (const [name, set] of active) {
      if (!facets[name]!(item).some((v) => set.has(v))) {
        failures++;
        failedOn = name;
        if (failures > 1) break;
      }
    }
    if (failures === 0) {
      matched.push(item);
      for (const f of Object.keys(facets)) bump(f, item);
    } else if (failures === 1) bump(failedOn!, item);
  }
  const out: Record<string, PostureFacetValue[]> = {};
  for (const [facet, m] of counts) {
    const fixed = order[facet];
    const values = [...m.entries()].map(([value, count]) => {
      const l = label(facet, value);
      return l ? { value, label: l, count } : { value, count };
    });
    if (fixed) values.sort((a, b) => fixed.indexOf(a.value) - fixed.indexOf(b.value));
    else values.sort((a, b) => b.count - a.count || (a.label ?? a.value).localeCompare(b.label ?? b.value));
    out[facet] = values.slice(0, limits[facet] ?? 100);
  }
  return { matched, facets: out };
}

const listParam = (v: unknown): string[] =>
  (Array.isArray(v) ? v.join(',') : typeof v === 'string' ? v : '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100);

// ------------------------------------------------------------------------------------ resources

export const RESOURCE_SORTS = ['risk', 'name', 'type', 'changed', 'newest'] as const;
export type ResourceSort = (typeof RESOURCE_SORTS)[number];

export interface ResourceQuery {
  provider: string[];
  account: string[];
  type: string[];
  region: string[];
  severity: string[];
  owner: string[];
  service: string[];
  exposed: boolean | null;
  /** Only resources with open findings. */
  open: boolean;
  deleted: boolean;
  q: string;
  sort: ResourceSort;
  limit: number;
  offset: number;
}

const bool = (v: unknown): boolean | null => (v === 'true' || v === '1' || v === true ? true : v === 'false' || v === '0' || v === false ? false : null);

export function parseResourceQuery(raw: Record<string, unknown>): ResourceQuery {
  const limit = Number.parseInt(String(raw.limit ?? ''), 10);
  const offset = Number.parseInt(String(raw.offset ?? ''), 10);
  return {
    provider: listParam(raw.provider),
    account: listParam(raw.account).map(uuidOrNil),
    type: listParam(raw.type ?? raw.resourceType),
    region: listParam(raw.region),
    severity: listParam(raw.severity),
    owner: listParam(raw.owner),
    service: listParam(raw.service),
    exposed: bool(raw.exposed),
    open: bool(raw.open) === true,
    deleted: bool(raw.deleted) === true,
    q: typeof raw.q === 'string' ? raw.q.trim().toLowerCase().slice(0, 200) : '',
    sort: RESOURCE_SORTS.includes(raw.sort as ResourceSort) ? (raw.sort as ResourceSort) : 'risk',
    limit: Number.isFinite(limit) ? Math.min(500, Math.max(1, limit)) : 50,
    offset: Number.isFinite(offset) ? Math.max(0, offset) : 0,
  };
}

interface ResourceRow {
  id: string;
  provider: string;
  type: string;
  resourceId: string;
  name: string;
  region: string | null;
  accountId: string;
  accountName: string;
  tags: Record<string, string>;
  owner: string | null;
  service: string | null;
  internetExposed: boolean;
  firstSeenAt: Date;
  lastSeenAt: Date;
  changedAt: Date | null;
  deletedAt: Date | null;
}

interface OpenAgg {
  open: number;
  worst: PostureSeverity | null;
  maxRisk: number;
  factors: Set<RiskFactor>;
}

const resourceColumns = {
  id: postureResources.id,
  provider: postureResources.provider,
  type: postureResources.type,
  resourceId: postureResources.resourceId,
  name: postureResources.name,
  region: postureResources.region,
  accountId: postureResources.accountId,
  accountName: postureAccounts.name,
  tags: postureResources.tags,
  owner: postureResources.owner,
  service: postureResources.service,
  internetExposed: postureResources.internetExposed,
  firstSeenAt: postureResources.firstSeenAt,
  lastSeenAt: postureResources.lastSeenAt,
  changedAt: postureResources.changedAt,
  deletedAt: postureResources.deletedAt,
};

/** Resource risk: its riskiest open finding, plus a little for each further open finding. */
const resourceRisk = (agg: OpenAgg | undefined): number => (agg && agg.open ? Math.min(100, agg.maxRisk + 2 * (agg.open - 1)) : 0);

function toResource(row: ResourceRow, agg: OpenAgg | undefined): PostureResource {
  return {
    id: row.id,
    provider: row.provider as PostureProvider,
    type: row.type,
    resourceId: row.resourceId,
    name: row.name,
    region: row.region,
    accountId: row.accountId,
    accountName: row.accountName,
    tags: row.tags ?? {},
    owner: row.owner,
    service: row.service,
    internetExposed: row.internetExposed,
    open: agg?.open ?? 0,
    worst: agg?.worst ?? null,
    riskScore: resourceRisk(agg),
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    changedAt: iso(row.changedAt),
    deletedAt: iso(row.deletedAt),
  };
}

/** Open (unmuted) failures of enabled rules, aggregated per resource. */
async function openAggregates(ctx: Ctx, catalog: Catalog, scope: SQL | undefined, resourceIds?: string[]): Promise<Map<string, OpenAgg>> {
  const list = await ctx.db
    .select({ resourceId: postureFindings.resourceId, ruleId: postureFindings.ruleId, severity: postureFindings.severity, riskScore: postureFindings.riskScore, riskFactors: postureFindings.riskFactors })
    .from(postureFindings)
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .where(
      and(
        scope,
        resourceIds ? inArray(postureFindings.resourceId, resourceIds) : undefined,
        eq(postureFindings.status, 'fail'),
        isNull(postureFindings.resolvedAt),
        isNull(postureFindings.mutedAt),
      ),
    );
  const out = new Map<string, OpenAgg>();
  for (const f of list) {
    if (catalog.byId.get(f.ruleId)?.enabled === false || !catalog.byId.has(f.ruleId)) continue;
    const agg = out.get(f.resourceId) ?? { open: 0, worst: null, maxRisk: 0, factors: new Set<RiskFactor>() };
    agg.open++;
    const sev = asSeverity(f.severity);
    if (!agg.worst || SEVERITY_RANK[sev] > SEVERITY_RANK[agg.worst]) agg.worst = sev;
    agg.maxRisk = Math.max(agg.maxRisk, f.riskScore);
    for (const factor of f.riskFactors ?? []) agg.factors.add(factor as RiskFactor);
    out.set(f.resourceId, agg);
  }
  return out;
}

const accountScopeOf = (accounts: string[]): SQL => (accounts.length ? inArray(postureAccounts.id, accounts) : eq(postureAccounts.enabled, true));

interface Listed {
  row: ResourceRow;
  agg: OpenAgg | undefined;
}

const RESOURCE_FACETS: Record<string, FacetFn<Listed>> = {
  provider: (l) => [l.row.provider],
  account: (l) => [l.row.accountId],
  type: (l) => [l.row.type],
  region: (l) => [l.row.region ?? 'global'],
  severity: (l) => [l.agg?.worst ?? 'none'],
  owner: (l) => [l.row.owner ?? 'unowned'],
  service: (l) => [l.row.service ?? 'none'],
};

export async function listResources(ctx: Ctx, q: ResourceQuery, catalog: Catalog): Promise<PostureResourcesResponse> {
  const scope = accountScopeOf(q.account);
  const [list, aggs] = await Promise.all([
    ctx.db
      .select(resourceColumns)
      .from(postureResources)
      .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
      .where(and(scope, q.deleted ? undefined : isNull(postureResources.deletedAt))),
    openAggregates(ctx, catalog, scope),
  ]);
  const accountNames = new Map(list.map((r) => [r.accountId, r.accountName]));
  const items: Listed[] = list.map((row) => ({ row, agg: aggs.get(row.id) }));
  const tests: Array<(l: Listed) => boolean> = [];
  if (q.exposed !== null) tests.push((l) => l.row.internetExposed === q.exposed);
  if (q.open) tests.push((l) => (l.agg?.open ?? 0) > 0);
  if (q.q) {
    const needle = q.q;
    tests.push(
      (l) =>
        l.row.name.toLowerCase().includes(needle) ||
        l.row.resourceId.toLowerCase().includes(needle) ||
        resourceTypeLabel(l.row.type).toLowerCase().includes(needle) ||
        Object.entries(l.row.tags ?? {}).some(([k, v]) => `${k}:${v}`.toLowerCase().includes(needle)),
    );
  }
  const { matched, facets } = facetize(
    items,
    RESOURCE_FACETS,
    { provider: q.provider, account: q.account, type: q.type, region: q.region, severity: q.severity, owner: q.owner, service: q.service },
    tests,
    (facet, value) => {
      if (facet === 'provider') return PROVIDER_LABELS[value as PostureProvider];
      if (facet === 'account') return accountNames.get(value);
      if (facet === 'type') return resourceTypeLabel(value);
      if (facet === 'region' && value === 'global') return 'Global';
      if (facet === 'severity' && value === 'none') return 'No open findings';
      if (facet === 'owner' && value === 'unowned') return 'Unowned';
      if (facet === 'service' && value === 'none') return 'No service';
      return undefined;
    },
    { severity: [...POSTURE_SEVERITIES, 'none'] },
    { type: 60, region: 40, owner: 40, service: 40, account: 50 },
  );
  const risk = (l: Listed) => resourceRisk(l.agg);
  const cmp: Record<ResourceSort, (a: Listed, b: Listed) => number> = {
    risk: (a, b) => risk(b) - risk(a) || (b.agg?.open ?? 0) - (a.agg?.open ?? 0) || a.row.name.localeCompare(b.row.name),
    name: (a, b) => a.row.name.localeCompare(b.row.name),
    type: (a, b) => resourceTypeLabel(a.row.type).localeCompare(resourceTypeLabel(b.row.type)) || a.row.name.localeCompare(b.row.name),
    changed: (a, b) => (b.row.changedAt?.getTime() ?? 0) - (a.row.changedAt?.getTime() ?? 0) || a.row.name.localeCompare(b.row.name),
    newest: (a, b) => b.row.firstSeenAt.getTime() - a.row.firstSeenAt.getTime() || a.row.name.localeCompare(b.row.name),
  };
  matched.sort((a, b) => cmp[q.sort](a, b) || a.row.id.localeCompare(b.row.id));
  return {
    resources: matched.slice(q.offset, q.offset + q.limit).map((l) => toResource(l.row, l.agg)),
    total: matched.length,
    facets,
  };
}

// ------------------------------------------------------------------------------------ resource detail

const RELATIONSHIP_LABELS: Record<string, [outbound: string, inbound: string]> = {
  'assumes-role': ['Assumes role', 'Assumed by'],
  'attached-policy': ['Attached policy', 'Attached to'],
  'attached-to': ['Attached to', 'Has attached'],
  binds: ['Binds', 'Bound by'],
  'grants-role': ['Grants role', 'Granted by'],
  'in-network': ['In network', 'Contains'],
  'in-vpc': ['In VPC', 'Contains'],
  'logs-to': ['Logs to', 'Receives logs from'],
  'member-of': ['Member of', 'Has member'],
  'runs-as': ['Runs as', 'Used by workload'],
  'snapshot-of': ['Snapshot of', 'Has snapshot'],
  'uses-interface': ['Uses interface', 'Used by'],
  'uses-security-group': ['Uses security group', 'Used by'],
};

const relLabel = (type: string, inbound: boolean): string => RELATIONSHIP_LABELS[type]?.[inbound ? 1 : 0] ?? (inbound ? `${type} (inbound)` : type);

async function relationshipsOf(ctx: Ctx, row: ResourceRow, outbound: Array<{ type: string; target: string }>): Promise<PostureRelationship[]> {
  const targets = [...new Set(outbound.map((r) => r.target))].slice(0, 500);
  const [resolved, inbound] = await Promise.all([
    targets.length
      ? ctx.db
          .select({ id: postureResources.id, resourceId: postureResources.resourceId, name: postureResources.name, type: postureResources.type, accountId: postureResources.accountId })
          .from(postureResources)
          .where(and(inArray(postureResources.resourceId, targets), isNull(postureResources.deletedAt)))
      : Promise.resolve([]),
    ctx.db
      .select({ id: postureResources.id, resourceId: postureResources.resourceId, name: postureResources.name, type: postureResources.type, relationships: postureResources.relationships })
      .from(postureResources)
      .where(and(isNull(postureResources.deletedAt), sql`${postureResources.relationships} @> ${JSON.stringify([{ target: row.resourceId }])}::jsonb`))
      .limit(200),
  ]);
  // Prefer a target in the same account when the same provider id is known in several.
  const byRid = new Map<string, (typeof resolved)[number]>();
  for (const r of resolved) if (!byRid.has(r.resourceId) || r.accountId === row.accountId) byRid.set(r.resourceId, r);
  const out: PostureRelationship[] = outbound.slice(0, 200).map((rel) => {
    const t = byRid.get(rel.target);
    return {
      type: rel.type,
      label: relLabel(rel.type, false),
      target: { id: t?.id ?? null, resourceId: rel.target, name: t?.name ?? lastPart(rel.target), type: t?.type ?? null },
    };
  });
  for (const r of inbound) {
    if (r.id === row.id) continue;
    for (const rel of r.relationships ?? []) {
      if (rel.target !== row.resourceId) continue;
      out.push({ type: rel.type, label: relLabel(rel.type, true), target: { id: r.id, resourceId: r.resourceId, name: r.name, type: r.type } });
    }
  }
  return out;
}

const lastPart = (id: string): string => id.split(/[/:]/).filter(Boolean).pop() ?? id;

const COMPUTE_TYPES = new Set(['aws.ec2.instance', 'gcp.compute.instance', 'azure.compute.vm']);

/** Links from a resource to its metrics, logs, traces and change events elsewhere in Opsvorn. */
async function telemetryLinks(ctx: Ctx, row: ResourceRow, config: Record<string, unknown>): Promise<TelemetryLink[]> {
  const links: TelemetryLink[] = [];
  const enc = encodeURIComponent;
  if (COMPUTE_TYPES.has(row.type)) {
    const candidates = [row.name, config.instanceId, config.hostname, config.computerName, row.tags?.Name]
      .filter((v): v is string => typeof v === 'string' && !!v.trim())
      .map((v) => v.trim());
    const known = candidates.length
      ? await ctx.db
          .select({ name: hosts.name })
          .from(hosts)
          .where(inArray(hosts.name, [...new Set(candidates)]))
          .limit(1)
      : [];
    const host = known[0]?.name ?? null;
    if (host) {
      links.push({ kind: 'infrastructure', label: `Host ${host}`, url: `/infrastructure/hosts/${enc(host)}` });
      links.push({ kind: 'metrics', label: 'Host metrics', url: `/metrics/summary?tag=${enc(`host:${host}`)}` });
    }
    links.push({ kind: 'logs', label: 'Host logs', url: `/logs?q=${enc(`host:${host ?? row.name}`)}` });
  }
  if (row.service) {
    links.push({ kind: 'apm', label: `Service ${row.service}`, url: `/apm/services/${enc(row.service)}` });
    links.push({ kind: 'logs', label: `${row.service} logs`, url: `/logs?q=${enc(`service:${row.service}`)}` });
  }
  links.push({ kind: 'events', label: 'Configuration changes', url: `/events?kind=config&q=${enc(row.name)}` });
  return links;
}

export async function resourceDetail(ctx: Ctx, id: string, catalog: Catalog): Promise<PostureResourceDetail> {
  const [row] = await ctx.db
    .select({ ...resourceColumns, config: postureResources.config, relationships: postureResources.relationships })
    .from(postureResources)
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
    .where(eq(postureResources.id, id));
  if (!row) throw notFound('Resource');
  const q = { ...parseFindingQuery({ state: 'open,muted,resolved', sort: 'severity' }), resource: row.id, account: [row.accountId] };
  const [findingIds, aggs, snapshots, relationships, links] = await Promise.all([
    matchingFindingIds(ctx, q, catalog, 200),
    openAggregates(ctx, catalog, eq(postureAccounts.id, row.accountId), [row.id]),
    ctx.db
      .select({ id: postureSnapshots.id, at: postureSnapshots.at, kind: postureSnapshots.kind, diff: postureSnapshots.diff })
      .from(postureSnapshots)
      .where(eq(postureSnapshots.resourceId, row.id))
      .orderBy(desc(postureSnapshots.at), desc(postureSnapshots.id))
      .limit(50),
    relationshipsOf(ctx, row, row.relationships ?? []),
    telemetryLinks(ctx, row, row.config ?? {}),
  ]);
  return {
    ...toResource(row, aggs.get(row.id)),
    config: row.config ?? {},
    relationships,
    findings: await findingsByIds(ctx, findingIds, catalog),
    history: snapshots.map((s) => ({
      id: s.id,
      at: s.at.toISOString(),
      kind: s.kind === 'created' || s.kind === 'deleted' ? s.kind : 'changed',
      diff: s.diff ?? [],
    })),
    links,
  };
}

// ------------------------------------------------------------------------------------ overview

function toTrendPoint(r: typeof postureTrend.$inferSelect): PostureTrendPoint {
  return { day: r.day, score: r.score, critical: r.critical, high: r.high, medium: r.medium, low: r.low, info: r.info };
}

export async function postureOverview(ctx: Ctx, catalog: Catalog, now = Date.now()): Promise<PostureOverview> {
  const enabledRules = new Set(catalog.rules.filter((r) => r.enabled !== false).map((r) => r.id));
  const [evalRows, trendRows, accounts, resourceAgg, activity, paths] = await Promise.all([
    loadEvalRows(ctx),
    ctx.db
      .select()
      .from(postureTrend)
      .where(gte(postureTrend.day, utcDay(now - 30 * DAY)))
      .orderBy(asc(postureTrend.day)),
    listAccounts(ctx),
    ctx.db
      .select({ provider: postureResources.provider, n: sql<number>`count(*)::int` })
      .from(postureResources)
      .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
      .where(and(eq(postureAccounts.enabled, true), isNull(postureResources.deletedAt)))
      .groupBy(postureResources.provider),
    ctx.db
      .select({ id: postureFindings.id, ruleId: postureFindings.ruleId, failingSince: postureFindings.failingSince, resolvedAt: postureFindings.resolvedAt, mutedAt: postureFindings.mutedAt, status: postureFindings.status })
      .from(postureFindings)
      .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
      .where(
        and(
          eq(postureAccounts.enabled, true),
          sql`(${postureFindings.failingSince} >= ${new Date(now - 7 * DAY)} or ${postureFindings.resolvedAt} >= ${new Date(now - 7 * DAY)})`,
        ),
      ),
    attackPaths(ctx).catch((err) => {
      ctx.log.warn(`cspm: attack path analysis failed: ${errorMessage(err)}`);
      return [];
    }),
  ]);
  const live = evalRows.filter((r) => enabledRules.has(r.ruleId));
  const score = postureScore(live, catalog);
  const open = openBySeverity(live, catalog);
  const weekAgo = utcDay(now - 7 * DAY);
  const before = [...trendRows].reverse().find((t) => t.day <= weekAgo && t.score !== null);
  let new7d = 0;
  let resolved7d = 0;
  for (const f of activity) {
    if (!enabledRules.has(f.ruleId) && !f.resolvedAt) continue;
    if (f.resolvedAt && f.resolvedAt.getTime() >= now - 7 * DAY) resolved7d++;
    else if (!f.resolvedAt && f.status === 'fail' && !f.mutedAt && f.failingSince && f.failingSince.getTime() >= now - 7 * DAY) new7d++;
  }

  const resourcesByProvider = new Map(resourceAgg.map((r) => [r.provider, Number(r.n)]));
  const enabledProviders = new Set(accounts.filter((a) => a.enabled).map((a) => a.provider));
  const byProvider = POSTURE_PROVIDERS.filter((p) => enabledProviders.has(p) || resourcesByProvider.has(p)).map((provider) => {
    const mine = live.filter((r) => r.provider === provider);
    return {
      provider,
      open: mine.filter((r) => r.status === 'fail' && !r.muted).length,
      score: postureScore(mine, catalog).score,
      resources: resourcesByProvider.get(provider) ?? 0,
    };
  });
  const byCategoryMap = new Map<RuleCategory, number>();
  for (const r of live) {
    if (r.status !== 'fail' || r.muted) continue;
    const cat = catalog.byId.get(r.ruleId)?.category;
    if (cat) byCategoryMap.set(cat, (byCategoryMap.get(cat) ?? 0) + 1);
  }

  // Top risky resources and the newest open findings.
  const aggs = await openAggregates(ctx, catalog, eq(postureAccounts.enabled, true));
  const top = [...aggs.entries()]
    .map(([id, agg]) => ({ id, agg, risk: resourceRisk(agg) }))
    .sort((a, b) => b.risk - a.risk || b.agg.open - a.agg.open || a.id.localeCompare(b.id))
    .slice(0, 8);
  const topRows = top.length
    ? await ctx.db
        .select({ id: postureResources.id, name: postureResources.name, type: postureResources.type, provider: postureResources.provider, accountName: postureAccounts.name })
        .from(postureResources)
        .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
        .where(
          inArray(
            postureResources.id,
            top.map((t) => t.id),
          ),
        )
    : [];
  const topById = new Map(topRows.map((r) => [r.id, r]));
  const topResources: PostureTopResource[] = top.flatMap((t) => {
    const r = topById.get(t.id);
    if (!r) return [];
    return [
      {
        id: r.id,
        name: r.name,
        type: r.type,
        provider: r.provider as PostureProvider,
        accountName: r.accountName,
        riskScore: t.risk,
        open: t.agg.open,
        worst: t.agg.worst ?? 'info',
        riskFactors: [...t.agg.factors],
      },
    ];
  });
  const recentIds = await matchingFindingIds(ctx, { ...parseFindingQuery({ state: 'open', sort: 'newest' }) }, catalog, 8);
  const lastScan = accounts.map((a) => a.lastScanAt).filter((v): v is string => !!v);

  return {
    score: score.score,
    scoreDelta: score.score !== null && before?.score !== null && before?.score !== undefined ? Math.round((score.score - before.score) * 10) / 10 : null,
    open,
    openTotal: Object.values(open).reduce((n, v) => n + v, 0),
    muted: live.filter((r) => r.status === 'fail' && r.muted).length,
    new7d,
    resolved7d,
    evaluations: { pass: live.filter((r) => r.status === 'pass').length, fail: live.filter((r) => r.status === 'fail' && !r.muted).length },
    resources: [...resourcesByProvider.values()].reduce((n, v) => n + v, 0),
    trend: trendRows.map(toTrendPoint),
    topResources,
    compliance: frameworkSummaries(live, catalog),
    recent: await findingsByIds(ctx, recentIds, catalog),
    accounts,
    byProvider,
    byCategory: RULE_CATEGORIES.map((category) => ({ category, open: byCategoryMap.get(category) ?? 0 })).filter((c) => c.open > 0),
    attackPaths: paths.length,
    lastScanAt: lastScan.length ? lastScan.sort().at(-1)! : null,
  };
}

// ------------------------------------------------------------------------------------ meta

export async function postureMeta(ctx: Ctx, catalog: Catalog): Promise<PostureMeta> {
  const [counts, custom] = await Promise.all([
    ctx.db
      .select({ type: postureResources.type, n: sql<number>`count(*)::int` })
      .from(postureResources)
      .innerJoin(postureAccounts, eq(postureAccounts.id, postureResources.accountId))
      .where(and(eq(postureAccounts.enabled, true), isNull(postureResources.deletedAt)))
      .groupBy(postureResources.type),
    ctx.db.select({ n: sql<number>`count(*)::int` }).from(postureCustomRules),
  ]);
  const byType = new Map(counts.map((c) => [c.type, Number(c.n)]));
  return {
    frameworks: FRAMEWORKS,
    resourceTypes: Object.entries(RESOURCE_TYPES).map(([id, info]) => ({ id, label: info.label, provider: info.provider, count: byType.get(id) ?? 0 })),
    operators: CONDITION_OPERATORS,
    ruleCount: catalog.rules.filter((r) => !r.custom).length,
    customRuleCount: Number(custom[0]?.n ?? 0),
  };
}
