// One global search: prefixes and qualifiers, special matchers, the live index (or direct provider
// queries for types it can't answer), permission checks, ranking, grouping and NL suggestions.
import { waitText } from '../lib/util';
import type { Ctx } from '../engine/context';
import { aclAllows, isAdmin, roleAtLeast } from './acl';
import { recordSearch } from './analytics';
import type { IndexEntry } from './inverted';
import { nudgeSearchIndex, searchIndex, typeComplete, typeReady } from './live';
import { isIdentifier } from './matchers';
import { interpret } from './nl';
import { docToHit } from './providers';
import { compareRanked, rankHit, urlKey, type Personal, type RankContext } from './rank';
import { getSearchProvider, listSearchMatchers, listSearchProviders, registryVersion } from './registry';
import { listFavorites, personalFor } from './store';
import { normalizeHandle } from './teams';
import { fold, prepareQuery } from './text';
import type { IndexDoc, RankedHit, SearchBadge, SearchGroup, SearchHit, SearchProvider, SearchResponse, SearchUser } from './types';

export const DEFAULT_GROUP_LIMIT = 5;
export const MAX_GROUP_LIMIT = 50;
const MATCHER_TIMEOUT_MS = 1_000;
const PROVIDER_TIMEOUT_MS = 1_500;
/** Candidates checked for permissions per restricted type. */
const MAX_VISIBILITY_CHECK = 1_000;
const BROWSE_LIMIT = 100;
const MAX_QUERY = 500;

export type SearchPrefix = '@' | '#' | '!' | '>' | '?';

/** Entity types each palette prefix searches. `>` (commands) and `?` (help) are handled in the browser. */
export const PREFIX_TYPES: Record<SearchPrefix, string[]> = {
  '@': ['user', 'team'],
  '#': ['service', 'apm_service'],
  '!': ['incident', 'alert'],
  '>': [],
  '?': [],
};

export interface ParsedQuery {
  prefix: SearchPrefix | null;
  /** Free text left after the prefix and qualifiers. */
  text: string;
  /** Entity types to search (null = all). */
  types: Set<string> | null;
  /** `team:<handle>` (or "mine"): only results owned by these teams. */
  team: string | null;
  /** `is:fav`: only favorites. */
  fav: boolean;
  /** `status:down`, `is:open`…: only results with one of these badges (folded labels). */
  status: Set<string> | null;
  /** Free text read as filters ("down monitors"), kept for analytics. */
  natural: string | null;
}

const EXTRA_ALIASES: Record<string, string> = {
  people: 'user',
  person: 'user',
  member: 'user',
  svc: 'service',
  apm: 'apm_service',
  inc: 'incident',
  page: 'alert',
  pages: 'alert',
  oncall: 'schedule',
  rotation: 'schedule',
  escalation: 'policy',
  dash: 'dashboard',
  statuspage: 'status_page',
  error: 'error_issue',
  errors: 'error_issue',
  rum: 'rum_app',
  saved: 'view',
  suite: 'synthetic_suite',
  maintenance: 'maintenance_window',
  downtime: 'maintenance_window',
  detection: 'detection_rule',
  signal: 'security_signal',
  threat: 'security_signal',
  cve: 'vulnerability',
  vuln: 'vulnerability',
  entity: 'catalog_entity',
  component: 'catalog_entity',
  db: 'database',
  account: 'cloud_account',
  job: 'data_job',
  table: 'dataset',
  k8s: 'kubernetes_cluster',
  cluster: 'kubernetes_cluster',
  repo: 'code_repo',
  device: 'network_device',
  router: 'network_device',
  switch: 'network_device',
  snmp: 'network_device',
  resource: 'cloud_resource',
  agent: 'fleet_agent',
  collector: 'fleet_agent',
};

let aliasCache: { version: number; map: Map<string, string> } | null = null;

function aliases(): Map<string, string> {
  const version = registryVersion();
  if (aliasCache?.version === version) return aliasCache.map;
  const map = new Map<string, string>();
  const add = (k: string, t: string) => {
    if (k && !map.has(k)) map.set(k, t);
  };
  for (const p of listSearchProviders()) add(p.type, p.type);
  for (const p of listSearchProviders()) {
    const label = fold(p.label).trim();
    for (const f of [p.type.replace(/_/g, '-'), p.type.replace(/_/g, ''), label.replace(/\s+/g, '-'), label.replace(/\s+/g, '_'), label.replace(/\s+/g, '')]) {
      add(f, p.type);
    }
  }
  for (const [k, t] of Object.entries(EXTRA_ALIASES)) if (getSearchProvider(t)) add(k, t);
  aliasCache = { version, map };
  return map;
}

/** Provider type a word names ("monitors", "status-pages", "people"…), or null. */
function knownType(word: string): string | null {
  const w = fold(word).trim();
  const map = aliases();
  const singular = w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.endsWith('s') ? w.slice(0, -1) : w;
  return map.get(w) ?? map.get(singular) ?? map.get(`${w}s`) ?? null;
}

/** Provider type for a qualifier word; unknown words pass through. */
export function resolveType(word: string): string {
  return knownType(word) ?? fold(word).trim();
}

const QUALIFIER = /(^|\s)(type|in|team|is|status|state):(\S*)/gi;
const FAV_WORDS = new Set(['fav', 'favs', 'favorite', 'favorites', 'favourite', 'favourites', 'starred', 'star']);

const OPEN = ['open', 'active', 'stable', 'triggered', 'acknowledged'];
/** Status words and the badge labels (folded) they match. Other `status:` values match a label as is. */
const STATUS_WORDS: Record<string, string[]> = {
  up: ['up'],
  healthy: ['up', 'healthy'],
  unhealthy: ['unhealthy', 'down'],
  passing: ['up'],
  online: ['up'],
  down: ['down'],
  failing: ['down'],
  broken: ['down'],
  offline: ['down', 'disconnected'],
  disconnected: ['disconnected'],
  silent: ['silent'],
  warning: ['warning', 'degraded'],
  degraded: ['degraded'],
  paused: ['paused'],
  disabled: ['paused', 'disabled'],
  pending: ['pending'],
  maintenance: ['maintenance'],
  open: OPEN,
  unresolved: OPEN,
  active: ['active'],
  stable: ['stable'],
  resolved: ['resolved'],
  closed: ['resolved'],
  triggered: ['triggered'],
  firing: ['triggered'],
  acknowledged: ['acknowledged'],
  acked: ['acknowledged'],
  ignored: ['ignored'],
  published: ['published'],
  draft: ['draft'],
  muted: ['muted'],
  private: ['private'],
  failed: ['failed'],
  critical: ['critical'],
};
/** The statuses each kind of result has, so "down monitors" becomes a filter but "down services" stays text. */
const TYPE_STATUSES: Record<string, string[]> = {
  monitor: ['up', 'down', 'degraded', 'paused', 'pending', 'maintenance'],
  incident: ['active', 'stable', 'resolved', 'private'],
  alert: ['triggered', 'acknowledged', 'resolved'],
  error_issue: ['open', 'resolved', 'ignored'],
  status_page: ['published', 'draft'],
  host: ['muted'],
  channel: ['disabled'],
  security_signal: ['open', 'critical'],
  vulnerability: ['critical'],
  detection_rule: ['disabled'],
  data_job: ['failed'],
  pipeline: ['disabled'],
  database: ['disabled'],
  cloud_account: ['disabled'],
  maintenance_window: ['paused'],
  network_device: ['up', 'down', 'warning', 'paused', 'pending'],
  fleet_agent: ['healthy', 'degraded', 'unhealthy', 'silent', 'disconnected'],
};
const FILLER = new Set(['show', 'list', 'find', 'me', 'all', 'my', 'the', 'any', 'every', 'that', 'which', 'are', 'is', 'currently', 'now']);

/** Reads "down monitors", "show me open incidents" or "alerts that are firing" as a type and a status. */
function naturalFilter(text: string): { type: string; status: string[] } | null {
  const ws = fold(text).split(' ').filter((w) => w && !FILLER.has(w));
  if (ws.length !== 2) return null;
  for (const [s, t] of [ws, [...ws].reverse()] as Array<[string, string]>) {
    const status = Object.hasOwn(STATUS_WORDS, s) ? STATUS_WORDS[s] : undefined;
    const type = status ? knownType(t) : null;
    if (status && type && status.some((x) => TYPE_STATUSES[type]?.includes(x))) return { type, status };
  }
  return null;
}

export function parseSearchQuery(raw: string): ParsedQuery {
  let q = raw.trim().slice(0, MAX_QUERY);
  let prefix: SearchPrefix | null = null;
  const first = q.charAt(0);
  if (first === '@' || first === '#' || first === '!' || first === '>' || first === '?') {
    prefix = first;
    q = q.slice(1);
  }
  let types: Set<string> | null = prefix && PREFIX_TYPES[prefix].length ? new Set(PREFIX_TYPES[prefix]) : null;
  let team: string | null = null;
  let fav = false;
  let status: Set<string> | null = null;
  let natural: string | null = null;
  const statusOf = (word: string) => (Object.hasOwn(STATUS_WORDS, word) ? STATUS_WORDS[word] : undefined);
  const addStatus = (labels: string[]) => {
    status = new Set([...(status ?? []), ...labels]);
  };
  const narrow = (wanted: Set<string>) => {
    types = types ? new Set([...types].filter((t) => wanted.has(t))) : wanted;
    if (!types.size) types = new Set(['__none__']);
  };
  if (prefix !== '>' && prefix !== '?') {
    q = q.replace(QUALIFIER, (whole, lead: string, key: string, value: string) => {
      const k = key.toLowerCase();
      const v = value.trim();
      if (!v) return whole;
      if (k === 'type' || k === 'in') {
        narrow(new Set(v.split(',').filter(Boolean).map(resolveType)));
      } else if (k === 'team') {
        team = v.toLowerCase() === 'mine' ? 'mine' : (normalizeHandle(v.replace(/^@/, '')) ?? v.toLowerCase());
      } else if (k === 'is') {
        const w = fold(v);
        const labels = statusOf(w);
        if (FAV_WORDS.has(w)) fav = true;
        else if (labels) addStatus(labels);
        else return whole;
      } else {
        for (const w of fold(v).split(',').filter(Boolean)) addStatus(statusOf(w) ?? [w]);
      }
      return lead;
    });
  }
  let text = q.replace(/\s+/g, ' ').trim();
  const nl = !prefix && !status && text ? naturalFilter(text) : null;
  if (nl) {
    narrow(new Set([nl.type]));
    addStatus(nl.status);
    natural = text;
    text = '';
  }
  return { prefix, text, types, team, fav, status, natural };
}

export interface RunSearchOptions {
  q: string;
  user: SearchUser;
  /** Entity types (or aliases) to search; intersected with prefixes and `type:`. */
  types?: string[];
  /** Hits per group (default 5, max 50). */
  limit?: number;
  /** Hits to skip in each group (pagination of a single-type search, max 1000). */
  offset?: number;
  explain?: boolean;
  /** Where the search came from (palette, page, api, opensearch), for analytics. */
  origin?: string;
  /** Record the search for admin analytics (default true). */
  record?: boolean;
}

class Timeout extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Timeout(`timed out after ${waitText(ms)}`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

const EMPTY_PERSONAL: Personal = { favorites: new Set(), recents: new Map(), teams: new Set() };

interface Scored {
  doc: IndexDoc;
  score: number;
}

/** Browse order: most recently changed first. */
const browseScore = (updatedAt: IndexDoc['updatedAt'], now: number) => {
  const t = updatedAt ? new Date(updatedAt).getTime() : NaN;
  if (!Number.isFinite(t)) return 0.5;
  return 0.5 + 0.1 * Math.exp(-Math.max(0, now - t) / (30 * 86_400_000));
};

export async function runSearch(ctx: Ctx, opts: RunSearchOptions): Promise<SearchResponse> {
  const t0 = performance.now();
  const q = (opts.q ?? '').slice(0, MAX_QUERY);
  const parsed = parseSearchQuery(q);
  const user = opts.user;
  const limit = Math.min(MAX_GROUP_LIMIT, Math.max(1, Math.trunc(opts.limit ?? DEFAULT_GROUP_LIMIT)));
  const offset = Math.min(MAX_VISIBILITY_CHECK, Math.max(0, Math.trunc(opts.offset ?? 0)));
  const response: SearchResponse = {
    q,
    text: parsed.text,
    took: 0,
    source: 'none',
    total: 0,
    jump: [],
    top: null,
    groups: [],
    facets: [],
    suggestions: [],
    partial: [],
  };
  const done = () => {
    response.took = Math.round((performance.now() - t0) * 10) / 10;
    if (opts.record !== false && (parsed.text || parsed.natural)) {
      recordSearch(ctx, {
        userId: user.id,
        q: q.trim(),
        scope: parsed.prefix ?? (parsed.types ? [...parsed.types].join(',') : ''),
        source: opts.origin ?? 'api',
        results: response.total,
        tookMs: response.took,
      });
    }
    nudgeSearchIndex(ctx);
    return response;
  };
  if (parsed.prefix === '>' || parsed.prefix === '?') return done();

  let typeFilter = parsed.types;
  if (opts.types?.length) {
    const wanted = new Set(opts.types.map(resolveType));
    typeFilter = typeFilter ? new Set([...typeFilter].filter((t) => wanted.has(t))) : wanted;
  }
  const providers = listSearchProviders().filter((p) => roleAtLeast(user, p.minRole) && (!typeFilter || typeFilter.has(p.type)));
  const byType = new Map(providers.map((p) => [p.type, p]));
  const personal = await personalFor(ctx, user.id).catch(() => EMPTY_PERSONAL);
  const teams = [...personal.teams];
  const now = Date.now();
  const rc: RankContext = {
    ...personal,
    now,
    explain: Boolean(opts.explain),
    weight: (type) => byType.get(type)?.weight ?? getSearchProvider(type)?.weight ?? 1,
    icon: (type) => byType.get(type)?.icon ?? getSearchProvider(type)?.icon ?? 'search',
  };
  const teamWanted: Set<string> | null = parsed.team ? (parsed.team === 'mine' ? personal.teams : new Set([parsed.team])) : null;
  const statusWanted = parsed.status;
  const passes = (url: string, owners: string[] | undefined, badges: SearchBadge[] | undefined) =>
    (!teamWanted || Boolean(owners?.some((o) => teamWanted.has(o)))) &&
    (!parsed.fav || personal.favorites.has(urlKey(url))) &&
    (!statusWanted || Boolean(badges?.some((b) => statusWanted.has(fold(b.label)))));

  const text = parsed.text;
  const pq = prepareQuery(text);
  const browsing = !pq && Boolean(parsed.prefix || typeFilter || parsed.team || parsed.fav || statusWanted);

  // Favorites themselves when browsing `is:fav` without any other filter.
  if (!pq && parsed.fav && !typeFilter && !parsed.team && !statusWanted) {
    const favs = await listFavorites(ctx, user.id);
    const hits = favs.map((f, i) =>
      rankHit({ id: f.id, type: f.type, title: f.title, subtitle: f.subtitle || undefined, url: f.url, score: 1 - i * 0.001 }, { ...rc, favorites: new Set() }),
    );
    if (hits.length > offset) {
      response.groups.push({ type: 'favorite', label: 'Favorites', icon: 'star', total: hits.length, hits: hits.slice(offset, offset + limit).map((h) => ({ ...h, favorite: true })) });
    }
    finishGroups(response);
    return done();
  }
  if (!pq && !browsing) return done();

  // ------------------------------------------------------------------------------ special matchers
  const jumpRaw: SearchHit[] = [];
  const runMatchers = async () => {
    if (!text) return;
    const matching = listSearchMatchers().filter((m) => {
      try {
        return m.test(text);
      } catch {
        return false;
      }
    });
    await Promise.all(
      matching.map(async (m) => {
        try {
          jumpRaw.push(...(await withTimeout(m.resolve(ctx, text, user), MATCHER_TIMEOUT_MS)));
        } catch (err) {
          response.partial.push(m.id);
          if (!(err instanceof Timeout)) ctx.log.debug(`search matcher ${m.id} failed`, { error: err instanceof Error ? err.message : String(err) });
        }
      }),
    );
  };

  // --------------------------------------------------------------------------- text and browsing
  const cap = Math.max(20, limit * 4, offset + limit * 2);
  const candidates = new Map<string, Map<string, SearchHit>>();
  const totals = new Map<string, number>();
  let fromIndex = 0;
  let fromProviders = 0;
  const add = (type: string, hit: SearchHit) => {
    let m = candidates.get(type);
    if (!m) candidates.set(type, (m = new Map()));
    const prev = m.get(hit.id);
    if (!prev || prev.score < hit.score) m.set(hit.id, hit);
  };
  const personalUrl = (url: string) => {
    if (!personal.favorites.size && !personal.recents.size) return false;
    const key = urlKey(url);
    return personal.favorites.has(key) || personal.recents.has(key);
  };

  const runText = async () => {
    const ready = new Set(providers.filter((p) => p.documents && typeReady(ctx, p.type, now)).map((p) => p.type));
    const accept = (e: IndexEntry) => ready.has(e.type) && aclAllows(e.doc, user, personal.teams) && passes(e.doc.url, e.doc.owners, e.doc.badges);
    // Scored documents per type (best first), before the visibility check of restricted ones.
    const windows = new Map<string, { list: Scored[]; beyond: number }>();
    const setWindow = (type: string, list: Scored[]) => {
      list.sort((a, b) => b.score - a.score);
      const beyond = list.length > MAX_VISIBILITY_CHECK ? list.slice(MAX_VISIBILITY_CHECK).filter((x) => !x.doc.restricted).length : 0;
      windows.set(type, { list: list.slice(0, MAX_VISIBILITY_CHECK), beyond });
    };
    if (ready.size) {
      fromIndex = ready.size;
      const index = searchIndex(ctx);
      const perType = new Map<string, Scored[]>();
      const push = (type: string, x: Scored) => {
        const list = perType.get(type);
        if (list) list.push(x);
        else perType.set(type, [x]);
      };
      if (pq) for (const m of index.search(pq, accept)) push(m.entry.type, { doc: m.entry.doc, score: m.score });
      else for (const e of index.list(ready, accept, Number.MAX_SAFE_INTEGER)) push(e.type, { doc: e.doc, score: browseScore(e.doc.updatedAt, now) });
      for (const [type, list] of perType) setWindow(type, list);
    }
    // Types the index can't answer (not loaded, stale, partial or search-only) are queried directly.
    const direct = providers.filter((p) => !ready.has(p.type) || !typeComplete(ctx, p.type));
    await Promise.all(
      direct.map(async (p) => {
        try {
          if (pq) {
            const hits = await withTimeout(p.search(ctx, text, { limit: cap, user, teams }), PROVIDER_TIMEOUT_MS);
            fromProviders++;
            const kept = hits.filter((h) => passes(h.url, h.owners, h.badges));
            for (const h of kept) add(p.type, { ...h, type: p.type });
            totals.set(p.type, kept.length);
          } else if (p.documents && !ready.has(p.type)) {
            const { docs } = await withTimeout(p.documents(ctx, { limit: Math.min(MAX_VISIBILITY_CHECK, Math.max(BROWSE_LIMIT, offset + limit * 2)) }), PROVIDER_TIMEOUT_MS);
            fromProviders++;
            setWindow(
              p.type,
              docs.filter((d) => aclAllows(d, user, personal.teams) && passes(d.url, d.owners, d.badges)).map((d) => ({ doc: d, score: browseScore(d.updatedAt, now) })),
            );
          }
        } catch (err) {
          response.partial.push(p.type);
          if (!(err instanceof Timeout)) ctx.log.debug(`search provider ${p.type} failed`, { error: err instanceof Error ? err.message : String(err) });
        }
      }),
    );
    // Restricted documents (private incidents…) are re-checked on every search, so a change of
    // visibility applies at once.
    if (!isAdmin(user)) {
      await Promise.all(
        [...windows].map(async ([type, w]) => {
          const ids = w.list.filter((x) => x.doc.restricted).map((x) => x.doc.id);
          if (!ids.length) return;
          const p = byType.get(type);
          let allowed = new Set<string>();
          try {
            if (p?.visible) allowed = await withTimeout(p.visible(ctx, user, ids), PROVIDER_TIMEOUT_MS);
          } catch {
            response.partial.push(type);
          }
          w.list = w.list.filter((x) => !x.doc.restricted || allowed.has(x.doc.id));
        }),
      );
    }
    for (const [type, w] of windows) {
      totals.set(type, Math.max(totals.get(type) ?? 0, w.list.length + w.beyond));
      w.list.forEach((x, i) => {
        if (i < cap || personalUrl(x.doc.url)) add(type, docToHit(type, x.doc, x.score));
      });
    }
  };

  if (pq && isIdentifier(text)) {
    await runMatchers();
    if (!jumpRaw.length) await runText();
  } else {
    await Promise.all([runMatchers(), runText()]);
  }

  // ----------------------------------------------------------------------------------- ranking
  const allowedType = (type: string) => {
    const p = getSearchProvider(type);
    if (p && !roleAtLeast(user, p.minRole)) return false;
    return !typeFilter || typeFilter.has(type);
  };
  const seen = new Set<string>();
  response.jump = jumpRaw
    .filter((h) => allowedType(h.type) && passes(h.url, h.owners, h.badges))
    .map((h) => rankHit(h, rc))
    .sort(compareRanked)
    .filter((h) => {
      const key = `${h.type}\u0000${h.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 10);

  for (const [type, m] of candidates) {
    const hits = [...m.values()]
      .map((h) => rankHit(h, rc))
      .filter((h) => !seen.has(`${h.type}\u0000${h.id}`))
      .sort(compareRanked);
    if (hits.length <= offset) continue;
    const p = byType.get(type) ?? getSearchProvider(type);
    response.groups.push({
      type,
      label: p?.label ?? type,
      icon: p?.icon ?? 'search',
      total: Math.max(hits.length, totals.get(type) ?? hits.length),
      hits: hits.slice(offset, offset + limit),
    });
  }
  response.source = fromIndex && fromProviders ? 'mixed' : fromIndex ? 'index' : fromProviders ? 'providers' : 'none';
  response.partial = [...new Set(response.partial)];
  finishGroups(response);
  if (pq && !parsed.prefix && !parsed.fav && !parsed.team && !statusWanted) {
    response.suggestions = await interpret(ctx, text).catch(() => []);
  }
  return done();
}

/** Orders groups by their best hit and fills in totals, facets and the top hit. */
function finishGroups(r: SearchResponse): void {
  r.groups.sort((a, b) => compareRanked(a.hits[0]!, b.hits[0]!));
  r.facets = r.groups
    .map((g) => ({ type: g.type, label: g.label, icon: g.icon, count: g.total }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  r.total = r.jump.length + r.groups.reduce((n, g) => n + g.total, 0);
  const best = [r.jump[0], ...r.groups.map((g: SearchGroup) => g.hits[0])].filter((h): h is RankedHit => Boolean(h));
  r.top = r.jump[0] ?? best.sort(compareRanked)[0] ?? null;
}

/** Provider metadata for the palette and the /search facets. */
export function providerCatalog(user: SearchUser): { type: string; label: string; icon: string; description?: string; indexed: boolean }[] {
  return listSearchProviders()
    .filter((p: SearchProvider) => roleAtLeast(user, p.minRole))
    .map((p) => ({ type: p.type, label: p.label, icon: p.icon, description: p.description, indexed: typeof p.documents === 'function' }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
