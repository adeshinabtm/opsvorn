// Contracts of global search: providers (one per entity type), matchers (special query shapes such as
// trace ids or INC-42) and the team source used for "my team first" ranking. Other areas register
// their own providers and matchers through search/registry.ts.
import type { Ctx } from '../engine/context';
import type { Role } from '../shared/types';

/** The signed-in user a search runs for. */
export interface SearchUser {
  id: string;
  role: Role;
  email?: string;
  name?: string;
}

export type BadgeTone = 'ok' | 'warn' | 'error' | 'info' | 'neutral';

export interface SearchBadge {
  label: string;
  tone?: BadgeTone;
}

/** One search result. `score` is the match quality in [0, 1] before ranking boosts. */
export interface SearchHit {
  id: string;
  type: string;
  title: string;
  subtitle?: string;
  /** In-app path (starting with "/") or an absolute URL. */
  url: string;
  score: number;
  /** ISO timestamp of the last change, used for recency ranking. */
  updatedAt?: string | null;
  badges?: SearchBadge[];
  /** Lucide icon name; defaults to the provider's icon. */
  icon?: string;
  /** Owning team handles (from `team:<handle>` tags or the team source), for "my team first". */
  owners?: string[];
  /** Ranking nudge in [-0.2, 0.2] (an active incident ranks above a resolved one). */
  boost?: number;
}

export interface SearchOptions {
  limit: number;
  user: SearchUser;
  /** Team handles of the user, for providers that check team-shared documents themselves. */
  teams: string[];
}

/**
 * A document in the in-process index. Providers with a `documents` loader are indexed; the rest are
 * queried directly (their `search`) on every request.
 */
export interface IndexDoc {
  id: string;
  title: string;
  subtitle?: string;
  url: string;
  /** Extra searchable text: tags, ids, hostnames, emails, URLs… (lower weight than the title). */
  keywords?: string[];
  updatedAt?: Date | string | null;
  badges?: SearchBadge[];
  icon?: string;
  owners?: string[];
  /** Ranking nudge in [-0.2, 0.2] (an active incident ranks above a resolved one). */
  boost?: number;
  /**
   * Visible only to these users or members of these teams. Admins see team-shared documents, never
   * documents shared with users only.
   */
  acl?: { users?: string[]; teams?: string[] };
  /** Needs the provider's `visible` check before it is shown (private incidents…). */
  restricted?: boolean;
}

export interface DocumentsResult {
  docs: IndexDoc[];
  /** False when the loader hit its cap: the index is partial, so searches also query the provider. */
  complete?: boolean;
}

export interface SearchProvider {
  /** Entity type, e.g. "monitor" (unique). */
  type: string;
  /** Group label, e.g. "Monitors". */
  label: string;
  /** Lucide icon name, e.g. "activity". */
  icon: string;
  /** Ranking weight of this type (default 1). */
  weight?: number;
  /** Users below this role never see the provider's results (default viewer). */
  minRole?: Role;
  /** Direct query, used when the type isn't indexed, the index isn't ready or is partial. */
  search(ctx: Ctx, q: string, opts: SearchOptions): Promise<SearchHit[]>;
  /**
   * Index loader. Called with `since` for incremental refreshes (return documents changed after it;
   * `incremental: false` providers are always reloaded in full) and without it for full sweeps,
   * which also drop deleted documents.
   */
  documents?(ctx: Ctx, opts: { since?: Date; limit: number }): Promise<DocumentsResult>;
  incremental?: boolean;
  /**
   * Cheap fingerprint of the source (for example its row count and newest creation time). When it
   * changes between two refreshes the provider is reloaded in full right away.
   */
  changeToken?(ctx: Ctx): Promise<string>;
  /** Seconds between full reloads of this provider (default 120). */
  fullEvery?: number;
  /** Most documents this provider may put in the index (default 10 000). */
  maxDocs?: number;
  /** Removes hits the user may not see; required when documents can be `restricted`. */
  visible?(ctx: Ctx, user: SearchUser, ids: string[]): Promise<Set<string>>;
  /** Shown in the palette's empty state and on /search as the facet description. */
  description?: string;
}

/** A special query shape (trace id, INC-42, an email…) resolved before regular search. */
export interface SearchMatcher {
  id: string;
  /** Cheap check run on every query. */
  test(q: string): boolean;
  resolve(ctx: Ctx, q: string, user: SearchUser): Promise<SearchHit[]>;
}

export interface SearchTeam {
  handle: string;
  name: string;
  url?: string;
  members?: number;
}

/**
 * Where teams come from. The default derives them from `team:<handle>` tags, service definitions and
 * each user's own team list (search_user_prefs); the platform area replaces it with real team
 * membership after merge (see docs/search-and-navigation.md).
 */
export interface SearchTeamSource {
  teamsOf(ctx: Ctx, userId: string): Promise<string[]>;
  listTeams(ctx: Ctx): Promise<SearchTeam[]>;
}

/** A result group in the API response. */
export interface SearchGroup {
  type: string;
  label: string;
  icon: string;
  total: number;
  hits: RankedHit[];
}

export interface RankedHit extends SearchHit {
  /** Final ranking score (match quality × type weight + boosts). */
  rank: number;
  icon: string;
  favorite?: boolean;
  /** Why it ranked where it did (only with `explain=1`). */
  why?: string[];
}

export interface SearchResponse {
  q: string;
  /** Query after prefix and qualifier parsing. */
  text: string;
  took: number;
  /** index: every type answered from the index; providers: all direct queries; mixed. */
  source: 'index' | 'providers' | 'mixed' | 'none';
  total: number;
  /** Special-matcher results (trace id, INC-42…), shown first. */
  jump: RankedHit[];
  top: RankedHit | null;
  groups: SearchGroup[];
  facets: { type: string; label: string; icon: string; count: number }[];
  /** Natural-language interpretation ("errors last 2h in checkout" → a log search). */
  suggestions: RankedHit[];
  /** Types skipped because their provider failed or timed out. */
  partial: string[];
}
