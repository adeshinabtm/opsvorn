// Catalog search: "owner:payments tier:critical -lang:go has:oncall checkout" over the merged
// catalog, with facets, sorting, scores and a health summary from the last evaluation; plus CSV.
import { globMatch } from '../../shared/catalog-rules';
import {
  ENTITY_KINDS,
  LEVEL_LABELS,
  LEVELS,
  entityRef,
  isEntityKind,
  parseCatalogQuery,
  parseEntityRef,
  type CatalogEntity,
  type CatalogListResponse,
  type CatalogListRow,
  type EntityDetail,
  type EntityFacts,
  type EntityKind,
  type EntityScore,
  type FacetValue,
  type Level,
  type RelatedEntity,
  type SearchKey,
} from '../../shared/catalog';
import type { Ctx } from '../../engine/context';
import { notFound } from '../../lib/util';
import { SERVICE_TIERS } from '../../shared/insights';
import { onCallNow } from '../insights/ownership';
import { loadCatalog, slug, type CatalogSnapshot } from './entities';
import { currentFacts, scoresByRef } from './scorecards';

const HOUR = 3_600_000;
export const SORTS = ['name', 'kind', 'owner', 'tier', 'level', 'score', 'requests', 'errorRate', 'p95', 'updated'] as const;
const TIER_ORDER: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** Entity predicates for has:/missing:. */
const HAS: Record<string, (e: CatalogEntity, f: EntityFacts | undefined) => boolean> = {
  owner: (e) => !!e.owner,
  oncall: (e) => !!e.oncallServiceId,
  tier: (e) => !!e.tier,
  runbook: (e) => !!e.runbookUrl,
  repo: (e) => !!e.repoUrl,
  docs: (e) => !!e.docsUrl,
  chat: (e) => !!e.chatChannel,
  description: (e) => !!e.description,
  system: (e) => !!e.system,
  definition: (e) => !!e.managedBy,
  git: (e) => !!e.git,
  conflicts: (e) => e.conflicts.length > 0,
  traces: (e) => e.sources.includes('apm'),
  apm: (e) => e.sources.includes('apm'),
  logs: (e) => e.sources.includes('logs'),
  rum: (e) => e.sources.includes('rum'),
  monitors: (_e, f) => (f?.monitors.count ?? 0) > 0,
  paging: (_e, f) => (f?.monitors.paging ?? 0) > 0,
  slo: (_e, f) => (f?.slos.count ?? 0) > 0,
  slos: (_e, f) => (f?.slos.count ?? 0) > 0,
  dashboards: (_e, f) => (f?.dashboards.count ?? 0) > 0,
  alerts: (_e, f) => (f?.alerts.open ?? 0) > 0,
  incidents: (_e, f) => (f?.incidents.open ?? 0) > 0,
  deploys: (_e, f) => (f?.deploys.last30d ?? 0) > 0,
};
export const HAS_KEYS = Object.keys(HAS);

const eq = (a: string | null | undefined, pattern: string) => !!a && (pattern.includes('*') ? globMatch(pattern.toLowerCase(), a.toLowerCase()) : a.toLowerCase() === pattern.toLowerCase());
const anyEq = (list: string[], pattern: string) => list.some((v) => eq(v, pattern));

/** level:gold, level:2, level:none (no badge) or level:unscored. */
function levelMatches(score: EntityScore | null, v: string): boolean {
  const want = v.toLowerCase();
  const level = score?.level ?? null;
  if (want === 'unscored') return level === null;
  if (want === 'none') return !level;
  const n = /^\d$/.test(want) ? Number(want) : (LEVELS.find((l) => LEVEL_LABELS[l].toLowerCase() === want) ?? -1);
  return level === n;
}

function matchFilter(key: SearchKey, value: string, e: CatalogEntity, f: EntityFacts | undefined, score: EntityScore | null): boolean {
  switch (key) {
    case 'kind':
      return eq(e.kind, value);
    case 'owner':
    case 'team':
      return value.toLowerCase() === 'none' ? !e.owner : eq(e.owner, value);
    case 'tier':
      return value.toLowerCase() === 'none' ? !e.tier : eq(e.tier, value);
    case 'lang':
    case 'language':
      return anyEq(e.languages, value);
    case 'lifecycle':
      return eq(e.lifecycle, value);
    case 'tag':
      return anyEq(e.tags, value) || (!value.includes(':') && e.tags.some((t) => eq(t.split(':')[0], value)));
    case 'source':
      return anyEq(e.sources, value);
    case 'level':
      return levelMatches(score, value);
    case 'system':
      return value.toLowerCase() === 'none' ? !e.system : eq(e.system, value);
    case 'type':
      return eq(e.type, value);
    case 'has':
      return HAS[value.toLowerCase()]?.(e, f) ?? false;
    case 'missing':
      return !(HAS[value.toLowerCase()]?.(e, f) ?? true);
    case 'managed':
      return value.toLowerCase() === 'none' ? !e.managedBy : eq(e.managedBy, value);
  }
}

function textMatches(e: CatalogEntity, words: string[]): boolean {
  if (!words.length) return true;
  const hay = [e.name, e.title ?? '', e.description, e.owner ?? '', e.system ?? '', e.type ?? '', ...e.tags, ...e.languages].join('\n').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Facet values by count, or in the given order (tiers and levels read best by rank). */
function facet(values: (string | null | undefined)[], order?: readonly string[]): FacetValue[] {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  const rank = (v: string) => (order?.includes(v) ? order.indexOf(v) : (order?.length ?? 0));
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => rank(a.value) - rank(b.value) || b.count - a.count || a.value.localeCompare(b.value))
    .slice(0, 50);
}
const LEVEL_ORDER = [3, 2, 1, 0].map((l) => LEVEL_LABELS[l as Level]);

function healthOf(f: EntityFacts | undefined, evaluatedAt: number | null): CatalogListRow['health'] {
  if (!f?.apm) return null;
  return {
    requests: f.apm.requests,
    errorRate: f.apm.errorRate,
    p95: f.apm.p95,
    lastSeen: evaluatedAt !== null ? evaluatedAt - f.apm.lastSeenHours * HOUR : null,
  };
}

function sorter(sort: string): (a: CatalogListRow, b: CatalogListRow) => number {
  const desc = sort.startsWith('-');
  const key = desc ? sort.slice(1) : sort;
  const kindOrder = new Map(ENTITY_KINDS.map((k, i) => [k, i]));
  // By the name people see: the title when there is one.
  const byName = (a: CatalogListRow, b: CatalogListRow) =>
    (a.title || a.name).localeCompare(b.title || b.name, undefined, { sensitivity: 'base' }) || a.name.localeCompare(b.name) || kindOrder.get(a.kind)! - kindOrder.get(b.kind)!;
  // Missing values sort last either way.
  const num = (get: (r: CatalogListRow) => number | null | undefined) => (a: CatalogListRow, b: CatalogListRow) => {
    const x = get(a);
    const y = get(b);
    if (x === null || x === undefined) return y === null || y === undefined ? byName(a, b) : 1;
    if (y === null || y === undefined) return -1;
    return (desc ? y - x : x - y) || byName(a, b);
  };
  const str = (get: (r: CatalogListRow) => string | null) => (a: CatalogListRow, b: CatalogListRow) => {
    const x = get(a);
    const y = get(b);
    if (!x) return !y ? byName(a, b) : 1;
    if (!y) return -1;
    return (desc ? y.localeCompare(x) : x.localeCompare(y)) || byName(a, b);
  };
  switch (key) {
    case 'kind':
      return (a, b) => (desc ? -1 : 1) * (kindOrder.get(a.kind)! - kindOrder.get(b.kind)!) || byName(a, b);
    case 'owner':
      return str((r) => r.owner);
    case 'tier':
      return num((r) => (r.tier ? TIER_ORDER[r.tier] : null));
    case 'level':
      return num((r) => r.score?.level);
    case 'score':
      return num((r) => r.score?.score);
    case 'requests':
      return num((r) => r.health?.requests);
    case 'errorRate':
      return num((r) => r.health?.errorRate);
    case 'p95':
      return num((r) => r.health?.p95);
    case 'updated':
      return num((r) => r.updatedAt);
    default:
      return desc ? (a, b) => -byName(a, b) : byName;
  }
}

export interface ListOptions {
  q?: string;
  kind?: EntityKind;
  sort?: string;
  limit?: number;
  offset?: number;
}

export async function listCatalog(ctx: Ctx, opts: ListOptions = {}): Promise<CatalogListResponse> {
  const snap = await loadCatalog(ctx);
  const [{ facts, evaluatedAt }, scores] = await Promise.all([currentFacts(ctx, snap), scoresByRef(ctx)]);
  const query = parseCatalogQuery(opts.q ?? '');
  const rowsAll: CatalogListRow[] = snap.entities.map((e) => ({ ...e, score: scores.get(e.ref) ?? null, health: healthOf(facts.get(e.ref), evaluatedAt) }));

  const passes = (r: CatalogListRow, ignoreKind: boolean) =>
    (ignoreKind || !opts.kind || r.kind === opts.kind) &&
    query.filters.every((flt) => (ignoreKind && flt.key === 'kind') || matchFilter(flt.key, flt.value, r, facts.get(r.ref), r.score) !== flt.negate) &&
    textMatches(r, query.text);

  const kinds = Object.fromEntries(ENTITY_KINDS.map((k) => [k, 0])) as Record<EntityKind, number>;
  for (const r of rowsAll) if (passes(r, true)) kinds[r.kind]++;
  const matched = rowsAll.filter((r) => passes(r, false));
  matched.sort(sorter(opts.sort ?? 'name'));
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(Math.max(1, opts.limit ?? 500), 5000);
  return {
    entities: matched.slice(offset, offset + limit),
    total: matched.length,
    kinds,
    facets: {
      owner: facet(matched.map((r) => r.owner)),
      tier: facet(matched.map((r) => r.tier), SERVICE_TIERS),
      lang: facet(matched.flatMap((r) => r.languages)),
      lifecycle: facet(matched.map((r) => r.lifecycle)),
      source: facet(matched.flatMap((r) => r.sources)),
      level: facet(matched.map((r) => (r.score ? LEVEL_LABELS[r.score.level] : null)), LEVEL_ORDER),
      system: facet(matched.map((r) => r.system)),
    },
    evaluatedAt,
  };
}

/** Entities this one points to, and those pointing here (members of a system, entities a team owns). */
export function relatedOf(snap: CatalogSnapshot, e: CatalogEntity, scores: Map<string, EntityScore>): RelatedEntity[] {
  const out: RelatedEntity[] = [];
  const seen = new Set<string>();
  const add = (ref: string, relation: RelatedEntity['relation'], direction: RelatedEntity['direction']) => {
    const key = `${direction}|${relation}|${ref}`;
    if (ref === e.ref || seen.has(key)) return;
    seen.add(key);
    const o = snap.byRef.get(ref);
    const parsed = parseEntityRef(ref);
    if (!parsed) return;
    out.push({
      ref,
      kind: parsed.kind,
      name: parsed.name,
      title: o?.title ?? null,
      relation,
      direction,
      inCatalog: !!o,
      level: scores.get(ref)?.level ?? null,
    });
  };
  if (e.system) add(entityRef('system', e.system), 'partOf', 'out');
  if (e.owner && e.kind !== 'team') {
    const team = snap.entities.find((t) => t.kind === 'team' && (t.name === e.owner || slug(t.name) === slug(e.owner ?? '')));
    if (team) add(team.ref, 'ownedBy', 'out');
  }
  for (const r of e.relations) add(r.target, r.type, 'out');
  const ownerSlug = slug(e.name);
  for (const o of snap.entities) {
    if (o.ref === e.ref) continue;
    for (const r of o.relations) if (r.target === e.ref) add(o.ref, r.type, 'in');
    if (e.kind === 'system' && o.system === e.name) add(o.ref, 'partOf', 'in');
    if (e.kind === 'team' && o.kind !== 'team' && o.owner && (o.owner === e.name || slug(o.owner) === ownerSlug)) add(o.ref, 'ownedBy', 'in');
  }
  return out.slice(0, 500);
}

/** One entity with its score, health summary, who is on call and related entities. */
export async function entityDetail(ctx: Ctx, kind: string, name: string): Promise<EntityDetail> {
  const snap = await loadCatalog(ctx);
  const e = isEntityKind(kind) ? snap.byRef.get(entityRef(kind, name)) : undefined;
  if (!e) throw notFound('Entity');
  const [{ facts, evaluatedAt }, scores, oncallNow] = await Promise.all([
    currentFacts(ctx, snap),
    scoresByRef(ctx),
    e.oncallServiceId ? onCallNow(ctx, e.oncallServiceId) : Promise.resolve(null),
  ]);
  return { ...e, score: scores.get(e.ref) ?? null, health: healthOf(facts.get(e.ref), evaluatedAt), oncallNow, related: relatedOf(snap, e, scores) };
}

/** A CSV cell; formula-looking values are prefixed so spreadsheets show them as text. */
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join(' ') : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function catalogCsv(rows: CatalogListRow[]): string {
  const header = ['ref', 'kind', 'name', 'title', 'owner', 'tier', 'lifecycle', 'system', 'oncall_service', 'level', 'score', 'languages', 'tags', 'runbook', 'repo', 'docs', 'sources', 'managed_by', 'requests_24h', 'error_rate_pct', 'p95_ms'];
  const lines = rows.map((r) =>
    [
      r.ref,
      r.kind,
      r.name,
      r.title,
      r.owner,
      r.tier,
      r.lifecycle,
      r.system,
      r.oncallServiceName,
      r.score ? LEVEL_LABELS[r.score.level] : '',
      r.score ? Math.round(r.score.score * 100) : '',
      r.languages,
      r.tags,
      r.runbookUrl,
      r.repoUrl,
      r.docsUrl,
      r.sources,
      r.managedBy,
      r.health?.requests,
      r.health ? Math.round(r.health.errorRate * 100) / 100 : '',
      r.health?.p95 !== null && r.health?.p95 !== undefined ? Math.round(r.health.p95) : '',
    ]
      .map(csvCell)
      .join(','),
  );
  return [header.join(','), ...lines].join('\n') + '\n';
}
