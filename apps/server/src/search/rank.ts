// Ranking: match quality × type weight, plus the entity's own nudge (an active incident ranks above a
// resolved one) and personal signals: favorites, recently opened pages, the user's teams, freshness.
import type { RankedHit, SearchHit } from './types';

const DAY = 86_400_000;
/** Query parameters that change the view of a page, not which entity it shows. */
const VOLATILE = new Set(['t', 'from', 'to', 'live', 'refresh', 'span', 'sort', 'view', 'tab', 'page']);

/**
 * Canonical form of an in-app URL for matching hits against favorites and recents: the path without
 * a trailing slash, identity query parameters sorted, and the hash.
 */
export function urlKey(url: string): string {
  let u: URL;
  try {
    u = new URL(url, 'http://opsvorn.local');
  } catch {
    return url;
  }
  const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname;
  const params = [...u.searchParams].filter(([k]) => !VOLATILE.has(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const qs = new URLSearchParams(params).toString();
  const origin = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? u.origin : '';
  return `${origin}${path}${qs ? `?${qs}` : ''}${u.hash}`;
}

export interface Personal {
  /** urlKey of every favorite. */
  favorites: Set<string>;
  /** urlKey → visit count and last visit (ms). */
  recents: Map<string, { count: number; at: number }>;
  /** The user's team handles. */
  teams: Set<string>;
}

export interface RankContext extends Personal {
  now: number;
  explain: boolean;
  weight(type: string): number;
  icon(type: string): string;
}

export const FAVORITE_BOOST = 0.25;
export const RECENT_BOOST = 0.15;
export const TEAM_BOOST = 0.08;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r2 = (v: number) => Math.round(v * 100) / 100;

/** Recently-opened boost: decays over about ten days, grows with the number of visits. */
export function recentBoost(visit: { count: number; at: number }, now: number): number {
  const ageDays = Math.max(0, (now - visit.at) / DAY);
  const frequency = 0.5 + 0.5 * Math.min(1, Math.log2(1 + visit.count) / 4);
  return RECENT_BOOST * Math.exp(-ageDays / 10) * frequency;
}

export function rankHit(hit: SearchHit, rc: RankContext): RankedHit {
  const weight = rc.weight(hit.type);
  const why: string[] | undefined = rc.explain ? [`match ${r2(hit.score)} × weight ${weight}`] : undefined;
  let rank = hit.score * weight;
  const nudge = clamp(hit.boost ?? 0, -0.2, 0.2);
  if (nudge) {
    rank += nudge;
    why?.push(`${nudge > 0 ? '+' : ''}${r2(nudge)} state`);
  }
  const key = urlKey(hit.url);
  const favorite = rc.favorites.has(key);
  if (favorite) {
    rank += FAVORITE_BOOST;
    why?.push(`+${FAVORITE_BOOST} favorite`);
  }
  const visit = rc.recents.get(key);
  if (visit) {
    const b = recentBoost(visit, rc.now);
    rank += b;
    why?.push(`+${r2(b)} opened ${visit.count}×`);
  }
  if (rc.teams.size && hit.owners?.some((o) => rc.teams.has(o))) {
    rank += TEAM_BOOST;
    why?.push(`+${TEAM_BOOST} your team`);
  }
  const updated = hit.updatedAt ? Date.parse(hit.updatedAt) : NaN;
  if (Number.isFinite(updated)) {
    const age = rc.now - updated;
    const fresh = age < DAY ? 0.03 : age < 7 * DAY ? 0.015 : 0;
    if (fresh) {
      rank += fresh;
      why?.push(`+${fresh} recently changed`);
    }
  }
  return {
    ...hit,
    rank: Math.round(rank * 10_000) / 10_000,
    icon: hit.icon ?? rc.icon(hit.type),
    ...(favorite ? { favorite: true } : {}),
    ...(why ? { why } : {}),
  };
}

/** Best first; ties by match quality, then title. */
export function compareRanked(a: RankedHit, b: RankedHit): number {
  return b.rank - a.rank || b.score - a.score || a.title.localeCompare(b.title);
}
