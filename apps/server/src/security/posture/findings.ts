// Findings: the explorer (filters, facets, grouping, CSV), the detail view and the mute lifecycle.
//
// A finding row is the latest evaluation of one rule on one resource. Its state is derived:
// resolved when `resolvedAt` is set (fixed, resource deleted, rule disabled or no longer applicable),
// pass when it has always passed, muted when a failure is muted, otherwise open.
import { and, desc, eq, inArray, isNotNull, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { alerts, postureAccounts, postureFindingEvents, postureFindings, postureResources, users } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import {
  CATEGORY_LABELS,
  FRAMEWORKS,
  POSTURE_SEVERITIES,
  PROVIDER_LABELS,
  SEVERITY_RANK,
  resourceTypeLabel,
  type FindingState,
  type FrameworkId,
  type PostureFacetValue,
  type PostureFinding,
  type PostureFindingDetail,
  type PostureFindingGroup,
  type PostureFindingsResponse,
  type PostureGroupsResponse,
  type PostureProvider,
  type PostureRuleSummary,
  type PostureSeverity,
  type RiskFactor,
  type RuleCategory,
} from '../../shared/posture';
import { alertNewFindings, alertTargets, findingDedupKey, resolveFindingAlerts } from './alerting';
import { ruleDetail, type Catalog } from './rules';
import type { RuleDef } from './types';
import { chunks } from './util';

export const FINDING_STATES: FindingState[] = ['open', 'muted', 'resolved', 'pass'];
export const FINDING_SORTS = ['risk', 'severity', 'newest', 'oldest', 'resource'] as const;
export type FindingSort = (typeof FINDING_SORTS)[number];

const asSeverity = (s: string): PostureSeverity => ((POSTURE_SEVERITIES as readonly string[]).includes(s) ? (s as PostureSeverity) : 'medium');
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function findingState(f: { status: string; resolvedAt: Date | null; mutedAt: Date | null }): FindingState {
  if (f.resolvedAt) return 'resolved';
  if (f.status === 'pass') return 'pass';
  return f.mutedAt ? 'muted' : 'open';
}

/** Frameworks a rule maps to. */
export const ruleFrameworks = (rule: RuleDef | undefined): FrameworkId[] =>
  rule ? (Object.entries(rule.frameworks) as Array<[FrameworkId, string[] | undefined]>).filter(([, c]) => c?.length).map(([id]) => id) : [];

// ------------------------------------------------------------------------------------ mapping

const fullColumns = {
  id: postureFindings.id,
  ruleId: postureFindings.ruleId,
  status: postureFindings.status,
  severity: postureFindings.severity,
  ruleSeverity: postureFindings.ruleSeverity,
  riskScore: postureFindings.riskScore,
  riskFactors: postureFindings.riskFactors,
  owner: postureFindings.owner,
  service: postureFindings.service,
  message: postureFindings.message,
  provider: postureFindings.provider,
  resourceType: postureFindings.resourceType,
  firstSeenAt: postureFindings.firstSeenAt,
  lastSeenAt: postureFindings.lastSeenAt,
  failingSince: postureFindings.failingSince,
  resolvedAt: postureFindings.resolvedAt,
  resolution: postureFindings.resolution,
  mutedAt: postureFindings.mutedAt,
  mutedUntil: postureFindings.mutedUntil,
  muteReason: postureFindings.muteReason,
  mutedByName: users.name,
  alertedAt: postureFindings.alertedAt,
  alertKind: postureFindings.alertKind,
  alertServiceId: postureFindings.alertServiceId,
  resourceUuid: postureResources.id,
  providerResourceId: postureResources.resourceId,
  resourceName: postureResources.name,
  resourceRegion: postureResources.region,
  accountId: postureAccounts.id,
  accountName: postureAccounts.name,
};

export interface FindingRow {
  id: string;
  ruleId: string;
  status: string;
  severity: string;
  ruleSeverity: string;
  riskScore: number;
  riskFactors: string[];
  owner: string | null;
  service: string | null;
  message: string | null;
  provider: string;
  resourceType: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  failingSince: Date | null;
  resolvedAt: Date | null;
  resolution: string | null;
  mutedAt: Date | null;
  mutedUntil: Date | null;
  muteReason: string | null;
  mutedByName: string | null;
  alertedAt: Date | null;
  alertKind: string | null;
  alertServiceId: string | null;
  resourceUuid: string;
  providerResourceId: string;
  resourceName: string;
  resourceRegion: string | null;
  accountId: string;
  accountName: string;
}

export function toFinding(row: FindingRow, catalog: Catalog): PostureFinding {
  const rule = catalog.byId.get(row.ruleId);
  const provider = row.provider as PostureProvider;
  return {
    id: row.id,
    ruleId: row.ruleId,
    ruleTitle: rule?.title ?? row.ruleId,
    category: rule?.category ?? 'data',
    provider,
    resourceType: row.resourceType,
    resource: {
      id: row.resourceUuid,
      resourceId: row.providerResourceId,
      name: row.resourceName,
      type: row.resourceType,
      region: row.resourceRegion,
      accountId: row.accountId,
      accountName: row.accountName,
      provider,
    },
    state: findingState(row),
    severity: asSeverity(row.severity),
    ruleSeverity: asSeverity(row.ruleSeverity),
    riskScore: row.riskScore,
    riskFactors: (row.riskFactors ?? []) as RiskFactor[],
    owner: row.owner,
    service: row.service,
    message: row.message,
    frameworks: ruleFrameworks(rule),
    firstSeenAt: row.firstSeenAt.toISOString(),
    lastSeenAt: row.lastSeenAt.toISOString(),
    failingSince: iso(row.failingSince),
    resolvedAt: iso(row.resolvedAt),
    resolution: row.resolvedAt ? row.resolution : null,
    muted: row.mutedAt ? { reason: row.muteReason ?? '', until: iso(row.mutedUntil), at: row.mutedAt.toISOString(), by: row.mutedByName } : null,
    alert:
      row.alertedAt && (row.alertKind === 'page' || row.alertKind === 'notify')
        ? { kind: row.alertKind, at: row.alertedAt.toISOString(), serviceId: row.alertServiceId }
        : null,
  };
}

function fullQuery(ctx: Ctx) {
  return ctx.db
    .select(fullColumns)
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .leftJoin(users, eq(users.id, postureFindings.mutedBy));
}

/** Full findings by id, in the given order. */
export async function findingsByIds(ctx: Ctx, ids: string[], catalog: Catalog): Promise<PostureFinding[]> {
  const byId = new Map<string, PostureFinding>();
  for (const group of chunks(ids, 500)) {
    for (const row of await fullQuery(ctx).where(inArray(postureFindings.id, group))) byId.set(row.id, toFinding(row, catalog));
  }
  return ids.map((id) => byId.get(id)).filter((f): f is PostureFinding => !!f);
}

// ------------------------------------------------------------------------------------ the explorer

export interface FindingQuery {
  state: FindingState[];
  severity: string[];
  provider: string[];
  account: string[];
  region: string[];
  rule: string[];
  resourceType: string[];
  framework: string[];
  category: string[];
  owner: string[];
  service: string[];
  /** Inventory resource id. */
  resource: string | null;
  q: string;
  /** Epoch ms: findings that opened, resolved or (for passes) appeared since. */
  since: number | null;
  sort: FindingSort;
  limit: number;
  offset: number;
}

export const FACETS = ['state', 'severity', 'provider', 'account', 'region', 'rule', 'resourceType', 'framework', 'category', 'owner', 'service'] as const;
type Facet = (typeof FACETS)[number];

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v.join(',') : typeof v === 'string' ? v : '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Ids that are not uuids match nothing (instead of failing the uuid column comparison). */
export const uuidOrNil = (v: string): string => (UUID.test(v) ? v : '00000000-0000-0000-0000-000000000000');

/** Parses `7d`, `24h`, `30m` or an ISO timestamp. */
export function parseSince(v: unknown, now = Date.now()): number | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const rel = /^(\d+)\s*([mhdw])$/i.exec(v.trim());
  if (rel) return now - Number(rel[1]) * { m: 60_000, h: 3600_000, d: 86_400_000, w: 604_800_000 }[rel[2]!.toLowerCase() as 'm' | 'h' | 'd' | 'w'];
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export function parseFindingQuery(raw: Record<string, unknown>, defaults: { limit?: number } = {}): FindingQuery {
  const states = list(raw.state ?? raw.status).filter((s): s is FindingState => (FINDING_STATES as string[]).includes(s));
  const sort = FINDING_SORTS.includes(raw.sort as FindingSort) ? (raw.sort as FindingSort) : 'risk';
  const limit = Number.parseInt(String(raw.limit ?? ''), 10);
  const offset = Number.parseInt(String(raw.offset ?? ''), 10);
  return {
    state: states.length ? states : ['open'],
    severity: list(raw.severity),
    provider: list(raw.provider),
    account: list(raw.account).map(uuidOrNil),
    region: list(raw.region),
    rule: list(raw.rule),
    resourceType: list(raw.resourceType ?? raw.type),
    framework: list(raw.framework),
    category: list(raw.category),
    owner: list(raw.owner),
    service: list(raw.service),
    resource: typeof raw.resource === 'string' && raw.resource ? uuidOrNil(raw.resource) : null,
    q: typeof raw.q === 'string' ? raw.q.trim().toLowerCase().slice(0, 200) : '',
    since: parseSince(raw.since),
    sort,
    limit: Number.isFinite(limit) ? Math.min(500, Math.max(1, limit)) : (defaults.limit ?? 50),
    offset: Number.isFinite(offset) ? Math.max(0, offset) : 0,
  };
}

interface LeanRow {
  id: string;
  ruleId: string;
  status: string;
  severity: string;
  provider: string;
  accountId: string;
  accountName: string;
  region: string | null;
  resourceType: string;
  owner: string | null;
  service: string | null;
  riskScore: number;
  firstSeenAt: Date;
  failingSince: Date | null;
  resolvedAt: Date | null;
  mutedAt: Date | null;
  resourceUuid: string;
  resourceName: string;
  providerResourceId: string;
}

interface Scored {
  row: LeanRow;
  state: FindingState;
  rule: RuleDef;
  at: number;
}

/** Account scope: the requested accounts, or every enabled account. */
const accountScope = (q: FindingQuery): SQL | undefined => (q.account.length ? inArray(postureFindings.accountId, q.account) : eq(postureAccounts.enabled, true));

async function leanRows(ctx: Ctx, q: FindingQuery, includePass: boolean): Promise<LeanRow[]> {
  return ctx.db
    .select({
      id: postureFindings.id,
      ruleId: postureFindings.ruleId,
      status: postureFindings.status,
      severity: postureFindings.severity,
      provider: postureFindings.provider,
      accountId: postureFindings.accountId,
      accountName: postureAccounts.name,
      region: postureFindings.region,
      resourceType: postureFindings.resourceType,
      owner: postureFindings.owner,
      service: postureFindings.service,
      riskScore: postureFindings.riskScore,
      firstSeenAt: postureFindings.firstSeenAt,
      failingSince: postureFindings.failingSince,
      resolvedAt: postureFindings.resolvedAt,
      mutedAt: postureFindings.mutedAt,
      resourceUuid: postureResources.id,
      resourceName: postureResources.name,
      providerResourceId: postureResources.resourceId,
    })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .where(
      and(
        accountScope(q),
        q.resource ? eq(postureFindings.resourceId, q.resource) : undefined,
        includePass ? undefined : or(eq(postureFindings.status, 'fail'), isNotNull(postureFindings.resolvedAt)),
        or(isNull(postureResources.deletedAt), isNotNull(postureFindings.resolvedAt)),
      ),
    );
}

function facetTests(q: FindingQuery): Array<[Facet | 'q' | 'since', (s: Scored) => boolean]> {
  const tests: Array<[Facet | 'q' | 'since', (s: Scored) => boolean]> = [];
  const inSet = (values: string[]) => new Set(values);
  if (q.state.length) {
    const set = inSet(q.state);
    tests.push(['state', (s) => set.has(s.state)]);
  }
  if (q.severity.length) {
    const set = inSet(q.severity);
    tests.push(['severity', (s) => set.has(s.row.severity)]);
  }
  if (q.provider.length) {
    const set = inSet(q.provider);
    tests.push(['provider', (s) => set.has(s.row.provider)]);
  }
  if (q.account.length) {
    const set = inSet(q.account);
    tests.push(['account', (s) => set.has(s.row.accountId)]);
  }
  if (q.region.length) {
    const set = inSet(q.region);
    tests.push(['region', (s) => set.has(s.row.region ?? 'global')]);
  }
  if (q.rule.length) {
    const set = inSet(q.rule);
    tests.push(['rule', (s) => set.has(s.row.ruleId)]);
  }
  if (q.resourceType.length) {
    const set = inSet(q.resourceType);
    tests.push(['resourceType', (s) => set.has(s.row.resourceType)]);
  }
  if (q.framework.length) {
    const set = inSet(q.framework);
    tests.push(['framework', (s) => ruleFrameworks(s.rule).some((f) => set.has(f))]);
  }
  if (q.category.length) {
    const set = inSet(q.category);
    tests.push(['category', (s) => set.has(s.rule.category)]);
  }
  if (q.owner.length) {
    const set = inSet(q.owner);
    tests.push(['owner', (s) => set.has(s.row.owner ?? 'unowned')]);
  }
  if (q.service.length) {
    const set = inSet(q.service);
    tests.push(['service', (s) => set.has(s.row.service ?? 'none')]);
  }
  if (q.q) {
    const needle = q.q;
    tests.push([
      'q',
      (s) =>
        s.rule.title.toLowerCase().includes(needle) ||
        s.row.ruleId.toLowerCase().includes(needle) ||
        s.row.resourceName.toLowerCase().includes(needle) ||
        s.row.providerResourceId.toLowerCase().includes(needle),
    ]);
  }
  if (q.since !== null) {
    const since = q.since;
    tests.push(['since', (s) => s.at >= since]);
  }
  return tests;
}

const FACET_VALUE: Record<Facet, (s: Scored) => string[]> = {
  state: (s) => [s.state],
  severity: (s) => [s.row.severity],
  provider: (s) => [s.row.provider],
  account: (s) => [s.row.accountId],
  region: (s) => [s.row.region ?? 'global'],
  rule: (s) => [s.row.ruleId],
  resourceType: (s) => [s.row.resourceType],
  framework: (s) => ruleFrameworks(s.rule),
  category: (s) => [s.rule.category],
  owner: (s) => [s.row.owner ?? 'unowned'],
  service: (s) => [s.row.service ?? 'none'],
};

const FACET_LIMIT: Partial<Record<Facet, number>> = { rule: 50, region: 40, owner: 40, service: 40, resourceType: 60, account: 50 };

function facetLabel(facet: Facet, value: string, catalog: Catalog, accountNames: Map<string, string>): string | undefined {
  switch (facet) {
    case 'provider':
      return PROVIDER_LABELS[value as PostureProvider];
    case 'account':
      return accountNames.get(value);
    case 'rule':
      return catalog.byId.get(value)?.title;
    case 'resourceType':
      return resourceTypeLabel(value);
    case 'framework':
      return FRAMEWORKS.find((f) => f.id === value)?.short;
    case 'category':
      return CATEGORY_LABELS[value as RuleCategory];
    case 'region':
      return value === 'global' ? 'Global' : undefined;
    case 'owner':
      return value === 'unowned' ? 'Unowned' : undefined;
    case 'service':
      return value === 'none' ? 'No service' : undefined;
    default:
      return undefined;
  }
}

const FIXED_ORDER: Partial<Record<Facet, readonly string[]>> = {
  state: FINDING_STATES,
  severity: POSTURE_SEVERITIES,
};

interface Explored {
  matched: Scored[];
  facets: Record<string, PostureFacetValue[]>;
}

/** Applies the filters and computes facets (each facet's counts ignore its own filter). */
async function explore(ctx: Ctx, q: FindingQuery, catalog: Catalog): Promise<Explored> {
  const includePass = q.state.includes('pass');
  const raw = await leanRows(ctx, q, includePass);
  const scored: Scored[] = [];
  const accountNames = new Map<string, string>();
  for (const row of raw) {
    const rule = catalog.byId.get(row.ruleId);
    if (!rule) continue;
    const state = findingState(row);
    // Passing evaluations of disabled rules are no longer meaningful.
    if (rule.enabled === false && state !== 'resolved') continue;
    accountNames.set(row.accountId, row.accountName);
    scored.push({ row, state, rule, at: (row.resolvedAt ?? row.failingSince ?? row.firstSeenAt).getTime() });
  }
  const tests = facetTests(q);
  const matched: Scored[] = [];
  const counts = new Map<Facet, Map<string, number>>(FACETS.map((f) => [f, new Map()]));
  const bump = (facet: Facet, s: Scored) => {
    const m = counts.get(facet)!;
    for (const v of FACET_VALUE[facet](s)) m.set(v, (m.get(v) ?? 0) + 1);
  };
  for (const s of scored) {
    let failedOn: string | null = null;
    let failures = 0;
    for (const [name, test] of tests) {
      if (!test(s)) {
        failures++;
        failedOn = name;
        if (failures > 1) break;
      }
    }
    if (failures === 0) {
      matched.push(s);
      for (const f of FACETS) bump(f, s);
    } else if (failures === 1 && (FACETS as readonly string[]).includes(failedOn!)) bump(failedOn as Facet, s);
  }
  if (!includePass) {
    // Passing evaluations were not loaded: count them in SQL with the other filters.
    const pass = await passCount(ctx, q, catalog);
    if (pass) counts.get('state')!.set('pass', pass);
  }
  const facets: Record<string, PostureFacetValue[]> = {};
  for (const facet of FACETS) {
    const m = counts.get(facet)!;
    const order = FIXED_ORDER[facet];
    const values = [...m.entries()].map(([value, count]) => {
      const label = facetLabel(facet, value, catalog, accountNames);
      return label ? { value, label, count } : { value, count };
    });
    if (order) values.sort((a, b) => order.indexOf(a.value) - order.indexOf(b.value));
    else values.sort((a, b) => b.count - a.count || (a.label ?? a.value).localeCompare(b.label ?? b.value));
    facets[facet] = values.slice(0, FACET_LIMIT[facet] ?? 100);
  }
  return { matched, facets };
}

async function passCount(ctx: Ctx, q: FindingQuery, catalog: Catalog): Promise<number> {
  const ruleIds = catalog.rules.filter((r) => {
    if (r.enabled === false) return false;
    if (q.rule.length && !q.rule.includes(r.id)) return false;
    if (q.framework.length && !ruleFrameworks(r).some((f) => q.framework.includes(f))) return false;
    if (q.category.length && !q.category.includes(r.category)) return false;
    return true;
  });
  if (!ruleIds.length) return 0;
  const needle = q.q ? `%${q.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const textRules = q.q ? ruleIds.filter((r) => r.title.toLowerCase().includes(q.q) || r.id.toLowerCase().includes(q.q)).map((r) => r.id) : [];
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .where(
      and(
        accountScope(q),
        eq(postureFindings.status, 'pass'),
        isNull(postureFindings.resolvedAt),
        isNull(postureResources.deletedAt),
        inArray(
          postureFindings.ruleId,
          ruleIds.map((r) => r.id),
        ),
        q.resource ? eq(postureFindings.resourceId, q.resource) : undefined,
        q.severity.length ? inArray(postureFindings.severity, q.severity) : undefined,
        q.provider.length ? inArray(postureFindings.provider, q.provider) : undefined,
        q.region.length ? sql`coalesce(${postureFindings.region}, 'global') in ${q.region}` : undefined,
        q.resourceType.length ? inArray(postureFindings.resourceType, q.resourceType) : undefined,
        q.owner.length ? sql`coalesce(${postureFindings.owner}, 'unowned') in ${q.owner}` : undefined,
        q.service.length ? sql`coalesce(${postureFindings.service}, 'none') in ${q.service}` : undefined,
        q.since !== null ? sql`${postureFindings.firstSeenAt} >= ${new Date(q.since)}` : undefined,
        needle
          ? or(
              textRules.length ? inArray(postureFindings.ruleId, textRules) : undefined,
              sql`lower(${postureResources.name}) like ${needle}`,
              sql`lower(${postureResources.resourceId}) like ${needle}`,
            )
          : undefined,
      ),
    );
  return Number(row?.n ?? 0);
}

function sortScored(list: Scored[], sort: FindingSort): Scored[] {
  const sev = (s: Scored) => SEVERITY_RANK[asSeverity(s.row.severity)];
  const cmp: Record<FindingSort, (a: Scored, b: Scored) => number> = {
    risk: (a, b) => b.row.riskScore - a.row.riskScore || sev(b) - sev(a) || b.at - a.at,
    severity: (a, b) => sev(b) - sev(a) || b.row.riskScore - a.row.riskScore || b.at - a.at,
    newest: (a, b) => b.at - a.at || b.row.riskScore - a.row.riskScore,
    oldest: (a, b) => a.at - b.at || b.row.riskScore - a.row.riskScore,
    resource: (a, b) => a.row.resourceName.localeCompare(b.row.resourceName) || sev(b) - sev(a),
  };
  return list.sort((a, b) => cmp[sort](a, b) || a.row.id.localeCompare(b.row.id));
}

export async function listFindings(ctx: Ctx, q: FindingQuery, catalog: Catalog): Promise<PostureFindingsResponse> {
  const { matched, facets } = await explore(ctx, q, catalog);
  const page = sortScored(matched, q.sort).slice(q.offset, q.offset + q.limit);
  return { findings: await findingsByIds(ctx, page.map((s) => s.row.id), catalog), total: matched.length, facets };
}

/** Ids of every finding matching the filters (bulk actions on a whole selection), capped. */
export async function matchingFindingIds(ctx: Ctx, q: FindingQuery, catalog: Catalog, cap = 5000): Promise<string[]> {
  const { matched } = await explore(ctx, q, catalog);
  return sortScored(matched, q.sort)
    .slice(0, cap)
    .map((s) => s.row.id);
}

export async function groupFindings(ctx: Ctx, q: FindingQuery, by: 'rule' | 'resource', catalog: Catalog): Promise<PostureGroupsResponse> {
  const { matched, facets } = await explore(ctx, q, catalog);
  const groups = new Map<string, PostureFindingGroup & { rank: number }>();
  for (const s of sortScored(matched, 'risk')) {
    const key = by === 'rule' ? s.row.ruleId : s.row.resourceUuid;
    let g = groups.get(key);
    if (!g) {
      g =
        by === 'rule'
          ? {
              key,
              label: s.rule.title,
              sub: `${resourceTypeLabel(s.row.resourceType)} · ${PROVIDER_LABELS[s.row.provider as PostureProvider] ?? s.row.provider}`,
              provider: s.row.provider as PostureProvider,
              severity: asSeverity(s.row.severity),
              count: 0,
              riskScore: 0,
              findingIds: [],
              rank: 0,
            }
          : {
              key,
              label: s.row.resourceName,
              sub: `${resourceTypeLabel(s.row.resourceType)} · ${s.row.accountName}${s.row.region ? ` · ${s.row.region}` : ''}`,
              provider: s.row.provider as PostureProvider,
              severity: asSeverity(s.row.severity),
              count: 0,
              riskScore: 0,
              findingIds: [],
              rank: 0,
            };
      groups.set(key, g);
    }
    g.count++;
    g.riskScore = Math.max(g.riskScore, s.row.riskScore);
    const rank = SEVERITY_RANK[asSeverity(s.row.severity)];
    if (rank > SEVERITY_RANK[g.severity]) g.severity = asSeverity(s.row.severity);
    g.rank = Math.max(g.rank, rank);
    if (g.findingIds.length < 1000) g.findingIds.push(s.row.id);
  }
  const sorted = [...groups.values()].sort((a, b) => b.rank - a.rank || b.riskScore - a.riskScore || b.count - a.count || a.label.localeCompare(b.label));
  return {
    groups: sorted.slice(q.offset, q.offset + q.limit).map(({ rank: _rank, ...g }) => g),
    total: sorted.length,
    facets,
  };
}

const csvCell = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export const CSV_LIMIT = 10_000;

export async function findingsCsv(ctx: Ctx, q: FindingQuery, catalog: Catalog): Promise<string> {
  const { matched } = await explore(ctx, q, catalog);
  const ids = sortScored(matched, q.sort)
    .slice(0, CSV_LIMIT)
    .map((s) => s.row.id);
  const findings = await findingsByIds(ctx, ids, catalog);
  const header = [
    'id',
    'state',
    'severity',
    'rule_severity',
    'risk_score',
    'risk_factors',
    'rule_id',
    'rule',
    'category',
    'provider',
    'account',
    'region',
    'resource_type',
    'resource',
    'resource_id',
    'owner',
    'service',
    'frameworks',
    'message',
    'first_seen',
    'failing_since',
    'resolved_at',
    'resolution',
    'muted_reason',
    'muted_until',
  ];
  const lines = [header.join(',')];
  for (const f of findings) {
    lines.push(
      [
        f.id,
        f.state,
        f.severity,
        f.ruleSeverity,
        f.riskScore,
        f.riskFactors.join(' '),
        f.ruleId,
        f.ruleTitle,
        f.category,
        f.provider,
        f.resource.accountName,
        f.resource.region ?? '',
        f.resourceType,
        f.resource.name,
        f.resource.resourceId,
        f.owner ?? '',
        f.service ?? '',
        f.frameworks.join(' '),
        f.message ?? '',
        f.firstSeenAt,
        f.failingSince ?? '',
        f.resolvedAt ?? '',
        f.resolution ?? '',
        f.muted?.reason ?? '',
        f.muted?.until ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

// ------------------------------------------------------------------------------------ detail

/** Fail, pass and muted counts per rule over enabled accounts and live resources. */
export async function ruleCounts(ctx: Ctx, ruleId?: string): Promise<Map<string, PostureRuleSummary['counts']>> {
  const rows = await ctx.db
    .select({
      ruleId: postureFindings.ruleId,
      fail: sql<number>`count(*) filter (where ${postureFindings.status} = 'fail' and ${postureFindings.resolvedAt} is null and ${postureFindings.mutedAt} is null)::int`,
      muted: sql<number>`count(*) filter (where ${postureFindings.status} = 'fail' and ${postureFindings.resolvedAt} is null and ${postureFindings.mutedAt} is not null)::int`,
      pass: sql<number>`count(*) filter (where ${postureFindings.status} = 'pass')::int`,
    })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .innerJoin(postureAccounts, eq(postureAccounts.id, postureFindings.accountId))
    .where(and(eq(postureAccounts.enabled, true), isNull(postureResources.deletedAt), ruleId ? eq(postureFindings.ruleId, ruleId) : undefined))
    .groupBy(postureFindings.ruleId);
  return new Map(rows.map((r) => [r.ruleId, { fail: Number(r.fail), pass: Number(r.pass), muted: Number(r.muted) }]));
}

function placeholderRule(ruleId: string, row: FindingRow): RuleDef {
  return {
    id: ruleId,
    title: ruleId,
    provider: row.provider as PostureProvider,
    resourceType: row.resourceType,
    severity: asSeverity(row.ruleSeverity),
    category: 'data',
    description: 'This rule no longer exists.',
    rationale: '',
    remediation: {},
    frameworks: {},
    failPatch: {},
    enabled: false,
  };
}

export async function findingDetail(ctx: Ctx, id: string, catalog: Catalog): Promise<PostureFindingDetail> {
  const [row] = await fullQuery(ctx).where(eq(postureFindings.id, id));
  if (!row) throw notFound('Finding');
  const [extra] = await ctx.db
    .select({ evidence: postureFindings.evidence, config: postureResources.config, tags: postureResources.tags })
    .from(postureFindings)
    .innerJoin(postureResources, eq(postureResources.id, postureFindings.resourceId))
    .where(eq(postureFindings.id, id));
  const rule = catalog.byId.get(row.ruleId) ?? placeholderRule(row.ruleId, row);
  const [history, relatedRows, counts, alertRow] = await Promise.all([
    ctx.db
      .select({ id: postureFindingEvents.id, at: postureFindingEvents.at, kind: postureFindingEvents.kind, message: postureFindingEvents.message, user: users.name })
      .from(postureFindingEvents)
      .leftJoin(users, eq(users.id, postureFindingEvents.userId))
      .where(eq(postureFindingEvents.findingId, id))
      .orderBy(desc(postureFindingEvents.at), desc(postureFindingEvents.id))
      .limit(200),
    fullQuery(ctx)
      .where(
        and(
          eq(postureFindings.resourceId, row.resourceUuid),
          eq(postureFindings.status, 'fail'),
          isNull(postureFindings.resolvedAt),
          sql`${postureFindings.id} <> ${id}`,
        ),
      )
      .orderBy(desc(postureFindings.riskScore))
      .limit(50),
    ruleCounts(ctx, row.ruleId),
    row.alertKind === 'page' && row.alertServiceId
      ? ctx.db
          .select({ id: alerts.id })
          .from(alerts)
          .where(and(eq(alerts.serviceId, row.alertServiceId), eq(alerts.dedupKey, findingDedupKey(row.ruleId, row.providerResourceId))))
          .orderBy(desc(alerts.id))
          .limit(1)
      : Promise.resolve([] as Array<{ id: number }>),
  ]);
  return {
    ...toFinding(row, catalog),
    evidence: extra?.evidence ?? [],
    rule: ruleDetail(rule, catalog, counts.get(row.ruleId)),
    history: history.map((h) => ({ id: h.id, at: h.at.toISOString(), kind: h.kind, message: h.message, user: h.user ?? null })),
    resourceConfig: extra?.config ?? {},
    resourceTags: extra?.tags ?? {},
    related: relatedRows.filter((r) => catalog.byId.get(r.ruleId)?.enabled !== false).map((r) => toFinding(r, catalog)),
    alertId: alertRow[0]?.id ?? null,
  };
}

// ------------------------------------------------------------------------------------ mute lifecycle

export interface MuteInput {
  reason: string;
  until: Date | null;
}

/**
 * Mutes open findings: they stop counting against scores, their pages resolve, and they alert again
 * (if still failing) once unmuted or the mute expires.
 */
export async function muteFindings(ctx: Ctx, ids: string[], input: MuteInput, userId: string | null): Promise<string[]> {
  if (!ids.length) return [];
  const now = new Date();
  const muted: string[] = [];
  for (const group of chunks([...new Set(ids)], 500)) {
    const targets = await ctx.db
      .select({ id: postureFindings.id })
      .from(postureFindings)
      .where(and(inArray(postureFindings.id, group), eq(postureFindings.status, 'fail'), isNull(postureFindings.resolvedAt)));
    if (!targets.length) continue;
    const targetIds = targets.map((t) => t.id);
    await resolveFindingAlerts(ctx, await alertTargets(ctx, targetIds));
    await ctx.db
      .update(postureFindings)
      .set({ mutedAt: now, mutedUntil: input.until, muteReason: input.reason, mutedBy: userId, alertedAt: null, alertKind: null, alertServiceId: null })
      .where(inArray(postureFindings.id, targetIds));
    const message = `Muted${input.until ? ` until ${input.until.toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}: ${input.reason}`.slice(0, 1000);
    await ctx.db.insert(postureFindingEvents).values(targetIds.map((findingId) => ({ findingId, kind: 'muted', message, userId, at: now })));
    muted.push(...targetIds);
  }
  return muted;
}

/** Unmutes findings (by a user, or because the mute expired) and alerts for those still failing. */
export async function unmuteFindings(ctx: Ctx, ids: string[], userId: string | null, catalog: Catalog, expired = false): Promise<string[]> {
  if (!ids.length) return [];
  const now = new Date();
  const out: string[] = [];
  for (const group of chunks([...new Set(ids)], 500)) {
    const rows = await ctx.db
      .update(postureFindings)
      .set({ mutedAt: null, mutedUntil: null, muteReason: null, mutedBy: null })
      .where(and(inArray(postureFindings.id, group), isNotNull(postureFindings.mutedAt)))
      .returning({ id: postureFindings.id });
    if (!rows.length) continue;
    await ctx.db.insert(postureFindingEvents).values(
      rows.map((r) => ({
        findingId: r.id,
        kind: expired ? 'mute-expired' : 'unmuted',
        message: expired ? 'The mute expired' : 'Unmuted',
        userId,
        at: now,
      })),
    );
    out.push(...rows.map((r) => r.id));
  }
  if (out.length) await alertNewFindings(ctx, catalog, null);
  return out;
}

/** Ends mutes whose expiry passed. Returns the number of findings unmuted. */
export async function expireMutes(ctx: Ctx, catalog: Catalog | (() => Promise<Catalog>), now = Date.now()): Promise<number> {
  const due = await ctx.db
    .select({ id: postureFindings.id })
    .from(postureFindings)
    .where(and(isNotNull(postureFindings.mutedAt), isNotNull(postureFindings.mutedUntil), lte(postureFindings.mutedUntil, new Date(now))))
    .limit(5000);
  if (!due.length) return 0;
  return (
    await unmuteFindings(
      ctx,
      due.map((d) => d.id),
      null,
      typeof catalog === 'function' ? await catalog() : catalog,
      true,
    )
  ).length;
}

/** Resolves the open findings of a rule that was disabled (and their pages). */
export async function resolveRuleFindings(ctx: Ctx, ruleId: string, userId: string | null): Promise<number> {
  const now = new Date();
  const rows = await ctx.db
    .update(postureFindings)
    .set({ resolvedAt: now, resolution: 'rule-disabled' })
    .where(and(eq(postureFindings.ruleId, ruleId), eq(postureFindings.status, 'fail'), isNull(postureFindings.resolvedAt)))
    .returning({ id: postureFindings.id });
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  for (const group of chunks(ids, 500)) {
    await ctx.db.insert(postureFindingEvents).values(group.map((findingId) => ({ findingId, kind: 'resolved', message: 'Resolved: the rule was disabled', userId, at: now })));
  }
  await resolveFindingAlerts(ctx, await alertTargets(ctx, ids));
  return rows.length;
}

/** Deletes every evaluation of a rule (custom rule deleted), resolving its pages first. */
export async function deleteRuleFindings(ctx: Ctx, ruleId: string): Promise<void> {
  const open = await ctx.db
    .select({ id: postureFindings.id })
    .from(postureFindings)
    .where(and(eq(postureFindings.ruleId, ruleId), eq(postureFindings.alertKind, 'page')));
  await resolveFindingAlerts(
    ctx,
    await alertTargets(
      ctx,
      open.map((o) => o.id),
    ),
  );
  await ctx.db.delete(postureFindings).where(eq(postureFindings.ruleId, ruleId));
}
