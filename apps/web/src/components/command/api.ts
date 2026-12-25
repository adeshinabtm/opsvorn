// Client for the global search API (/api/v1/search/*): search, recents, favorites, saved views,
// onboarding and people. Shapes mirror apps/server/src/search/types.ts and api/search.ts.
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { errorMessage, http } from '../../lib/api';
import { toast } from '../../lib/toast';

export type BadgeTone = 'ok' | 'warn' | 'error' | 'info' | 'neutral';

export interface SearchBadge {
  label: string;
  tone?: BadgeTone;
}

export interface SearchHit {
  id: string;
  type: string;
  title: string;
  subtitle?: string;
  /** In-app path, an absolute URL, or `?t=2h` (a change to the current page's query). */
  url: string;
  score: number;
  rank: number;
  updatedAt?: string | null;
  badges?: SearchBadge[];
  icon: string;
  owners?: string[];
  favorite?: boolean;
  why?: string[];
}

export interface SearchGroup {
  type: string;
  label: string;
  icon: string;
  total: number;
  hits: SearchHit[];
}

export interface SearchFacet {
  type: string;
  label: string;
  icon: string;
  count: number;
}

export interface SearchResponse {
  q: string;
  text: string;
  took: number;
  source: 'index' | 'providers' | 'mixed' | 'none';
  total: number;
  jump: SearchHit[];
  top: SearchHit | null;
  groups: SearchGroup[];
  facets: SearchFacet[];
  suggestions: SearchHit[];
  partial: string[];
}

export interface ProviderInfo {
  type: string;
  label: string;
  icon: string;
  description?: string;
  indexed: boolean;
}

export interface PrefixInfo {
  prefix: string;
  label: string;
  types: string[];
}

export interface IndexStatus {
  ready: boolean;
  refreshedAt: string | null;
  refreshing: boolean;
  docs: number;
  maxDocs: number;
  lastRefreshMs: number | null;
  types: { type: string; docs: number; complete: boolean; loadedAt: string | null; error?: string | null }[];
}

export interface ProvidersResponse {
  providers: ProviderInfo[];
  prefixes: PrefixInfo[];
  index?: IndexStatus;
}

/** A page or entity a user opened or starred. */
export interface NavEntry {
  id: string;
  type: string;
  entityId: string | null;
  title: string;
  subtitle: string;
  url: string;
}

export interface RecentEntry extends NavEntry {
  count: number;
  visitedAt: string;
}

export interface FavoriteEntry extends NavEntry {
  position: number;
  createdAt: string;
}

export interface EntryInput {
  type?: string;
  entityId?: string | null;
  title: string;
  subtitle?: string;
  url: string;
}

export type ViewVisibility = 'private' | 'teams' | 'org';

export interface SavedView {
  id: string;
  name: string;
  description: string;
  /** List page the view belongs to ("monitors", "logs"…). */
  page: string;
  url: string;
  filters: Record<string, unknown>;
  ownerId: string;
  ownerName: string | null;
  visibility: ViewVisibility;
  teams: string[];
  createdAt: string;
  updatedAt: string;
  mine: boolean;
  canEdit: boolean;
}

export interface ViewInput {
  name: string;
  description?: string;
  page: string;
  url: string;
  filters?: Record<string, unknown> | null;
  visibility?: ViewVisibility;
  teams?: string[];
}

export interface OnboardingStep {
  id: string;
  title: string;
  description: string;
  href: string;
  cta: string;
  done: boolean;
  skipped: boolean;
  /** Worth knowing, but setup is complete without it. */
  optional: boolean;
}

export interface OnboardingState {
  steps: OnboardingStep[];
  completed: number;
  total: number;
  dismissed: boolean;
  visible: boolean;
}

export interface SearchTeam {
  handle: string;
  name: string;
  url?: string;
  members?: number;
}

export interface PersonShift {
  scheduleId: string;
  schedule: string;
  start: string;
  end: string;
}

export interface Person {
  user: { id: string; name: string; email: string; role: string; createdAt?: string; timezone?: string | null };
  teams: string[];
  onCall: { now: PersonShift[]; next: PersonShift | null };
  shifts: PersonShift[];
  schedules: { id: string; name: string; timezone: string }[];
  policies: { id: string; name: string; steps: number[]; via: string[] }[];
  recentAlerts: { id: number; summary: string; status: string; severity: string; service: string; updatedAt: string }[];
}

export interface MyAlert {
  id: number;
  summary: string;
  severity: string;
  status: string;
  serviceId: string;
  service: string;
  createdAt: string;
}

export interface SearchAnalytics {
  days: number;
  totals: { searches: number; users: number; zeroResults: number; clicked: number; clickThrough: number; p50Ms: number; p95Ms: number };
  topQueries: { q: string; searches: number; avgResults: number; clicks: number }[];
  zeroResults: { q: string; searches: number }[];
  clickedTypes: { type: string; clicks: number }[];
  daily: { day: string; searches: number; zeroResults: number }[];
  sources: { source: string; searches: number }[];
}

// ------------------------------------------------------------------------------------------ URLs

/** Query parameters that don't change which page a URL shows (time range, sort, tab…). */
const VOLATILE = new Set(['t', 'from', 'to', 'live', 'refresh', 'span', 'sort', 'view', 'tab', 'page']);

/** Canonical form of an in-app URL, the same as the server's (search/rank.ts), to match favorites. */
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

/** Whether a result URL leaves the app (opened in a new tab). */
export const isExternalUrl = (url: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(url);

/**
 * The in-app location a result points to. `?t=2h` style URLs (time-range suggestions) change the
 * query of the current page: the time keys are replaced and the rest is kept.
 */
export function resolveHref(url: string, current: { pathname: string; search: string }): string {
  if (!url.startsWith('?')) return url;
  const next = new URLSearchParams(current.search);
  const patch = new URLSearchParams(url.slice(1));
  if (patch.has('t')) {
    next.delete('from');
    next.delete('to');
  }
  for (const [k, v] of patch) next.set(k, v);
  const qs = next.toString();
  return `${current.pathname}${qs ? `?${qs}` : ''}`;
}

// ---------------------------------------------------------------------------------------- calls

export interface SearchParams {
  q: string;
  types?: string[];
  limit?: number;
  offset?: number;
  origin?: 'palette' | 'page' | 'api' | 'opensearch';
  explain?: boolean;
}

export const searchApi = {
  search: (p: SearchParams) =>
    http.get<SearchResponse>('/search', {
      q: p.q,
      types: p.types?.length ? p.types.join(',') : undefined,
      limit: p.limit,
      offset: p.offset || undefined,
      origin: p.origin,
      explain: p.explain ? '1' : undefined,
    }),
  providers: () => http.get<ProvidersResponse>('/search/providers'),
  reindex: () => http.post<{ report: { docs: number; took: number }; status: IndexStatus }>('/search/reindex'),
  analytics: (days: number) => http.get<SearchAnalytics>('/search/analytics', { days }),

  recents: (limit = 20) => http.get<{ recents: RecentEntry[] }>('/search/recent', { limit }).then((r) => r.recents),
  recordRecent: (e: EntryInput & { q?: string }) => http.post<{ recent: RecentEntry }>('/search/recent', e),
  deleteRecent: (id: string) => http.del(`/search/recent/${encodeURIComponent(id)}`),
  clearRecents: () => http.del<{ deleted: number }>('/search/recent'),

  favorites: () => http.get<{ favorites: FavoriteEntry[] }>('/search/favorites').then((r) => r.favorites),
  addFavorite: (e: EntryInput) => http.post<{ favorite: FavoriteEntry }>('/search/favorites', e),
  renameFavorite: (id: string, title: string) => http.patch<{ favorite: FavoriteEntry }>(`/search/favorites/${encodeURIComponent(id)}`, { title }),
  reorderFavorites: (ids: string[]) => http.put<{ favorites: FavoriteEntry[] }>('/search/favorites/order', { ids }),
  removeFavorite: (id: string) => http.del(`/search/favorites/${encodeURIComponent(id)}`),
  removeFavoriteByUrl: (url: string) => http.del(`/search/favorites?url=${encodeURIComponent(url)}`),

  views: (page?: string) => http.get<{ views: SavedView[] }>('/search/views', { page }).then((r) => r.views),
  createView: (v: ViewInput) => http.post<{ view: SavedView }>('/search/views', v),
  updateView: (id: string, v: Partial<ViewInput>) => http.patch<{ view: SavedView }>(`/search/views/${encodeURIComponent(id)}`, v),
  deleteView: (id: string) => http.del(`/search/views/${encodeURIComponent(id)}`),

  prefs: () => http.get<{ teams: string[]; teamsManaged: boolean }>('/search/prefs'),
  updatePrefs: (teams: string[]) => http.put<{ teams: string[]; teamsManaged: boolean }>('/search/prefs', { teams }),
  teams: () => http.get<{ teams: SearchTeam[]; managed: boolean }>('/search/teams'),

  onboarding: () => http.get<OnboardingState>('/search/onboarding'),
  dismissOnboarding: (dismissed: boolean) =>
    dismissed ? http.post<OnboardingState>('/search/onboarding/dismiss') : http.del<OnboardingState>('/search/onboarding/dismiss'),
  skipOnboardingStep: (step: string, skip: boolean) => http.post<OnboardingState>('/search/onboarding/skip', { step, skip }),

  myAlerts: () => http.get<{ alerts: MyAlert[]; triggered: number[] }>('/search/my-alerts'),
  person: (id: string) => http.get<Person>(`/search/people/${encodeURIComponent(id)}`),
};

// ---------------------------------------------------------------------------------------- hooks

/** Query keys of personal navigation data (invalidated together after a change). */
export const PERSONAL_KEY = ['search-personal'] as const;

export function useSearch(p: SearchParams & { enabled?: boolean }) {
  const { enabled = true, ...params } = p;
  return useQuery({
    queryKey: ['search', params.q, params.types?.join(',') ?? '', params.limit ?? 0, params.offset ?? 0, params.origin ?? ''],
    queryFn: () => searchApi.search(params),
    enabled,
    staleTime: 5_000,
    placeholderData: keepPreviousData,
  });
}

export const useSearchProviders = () => useQuery({ queryKey: ['search-providers'], queryFn: searchApi.providers, staleTime: 5 * 60_000 });

export const useRecents = (limit = 20, enabled = true) =>
  useQuery({ queryKey: [...PERSONAL_KEY, 'recent', limit], queryFn: () => searchApi.recents(limit), enabled, staleTime: 5_000 });

export const useFavorites = (enabled = true) =>
  useQuery({ queryKey: [...PERSONAL_KEY, 'favorites'], queryFn: searchApi.favorites, enabled, staleTime: 30_000 });

export const useSavedViews = (page?: string, enabled = true) =>
  useQuery({ queryKey: ['search-views', page ?? ''], queryFn: () => searchApi.views(page), enabled, staleTime: 15_000 });

export const useOnboarding = () => useQuery({ queryKey: ['search-onboarding'], queryFn: searchApi.onboarding, staleTime: 30_000 });

export const usePerson = (id: string | undefined) =>
  useQuery({ queryKey: ['search-person', id], queryFn: () => searchApi.person(id!), enabled: Boolean(id) });

export const useSearchTeams = (enabled = true) => useQuery({ queryKey: ['search-teams'], queryFn: searchApi.teams, enabled, staleTime: 60_000 });

export const useSearchPrefs = () => useQuery({ queryKey: [...PERSONAL_KEY, 'prefs'], queryFn: searchApi.prefs });

export const useSearchAnalytics = (days: number, enabled = true) =>
  useQuery({ queryKey: ['search-analytics', days], queryFn: () => searchApi.analytics(days), enabled });

/** Invalidates favorites, recents and cached search results (stars and boosts change). */
export function useInvalidatePersonal() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: PERSONAL_KEY });
    void qc.invalidateQueries({ queryKey: ['search'] });
  };
}

/** The favorite matching `url` (same page, ignoring the time range and other volatile parameters). */
export function useFavoriteFor(url: string | null | undefined): FavoriteEntry | null {
  const favorites = useFavorites(Boolean(url));
  if (!url || !favorites.data) return null;
  const key = urlKey(url);
  return favorites.data.find((f) => f.url === url || urlKey(f.url) === key) ?? null;
}

/** Stars or unstars a page or entity, with an optimistic update of the favorites list. */
export function useToggleFavorite() {
  const qc = useQueryClient();
  const invalidate = useInvalidatePersonal();
  const key = [...PERSONAL_KEY, 'favorites'];
  return useMutation<unknown, Error, { entry: EntryInput; starred: boolean }, { prev?: FavoriteEntry[] }>({
    mutationFn: ({ entry, starred }) => (starred ? searchApi.removeFavoriteByUrl(entry.url) : searchApi.addFavorite(entry)),
    onMutate: async ({ entry, starred }) => {
      await qc.cancelQueries({ queryKey: key });
      const prev = qc.getQueryData<FavoriteEntry[]>(key);
      if (prev) {
        const k = urlKey(entry.url);
        const next = starred
          ? prev.filter((f) => f.url !== entry.url && urlKey(f.url) !== k)
          : [
              ...prev,
              {
                id: `pending:${entry.url}`,
                type: entry.type ?? 'page',
                entityId: entry.entityId ?? null,
                title: entry.title,
                subtitle: entry.subtitle ?? '',
                url: entry.url,
                position: prev.length,
                createdAt: new Date().toISOString(),
              },
            ];
        qc.setQueryData(key, next);
      }
      return { prev };
    },
    onError: (err, _vars, c) => {
      if (c?.prev) qc.setQueryData(key, c.prev);
      toast.error(errorMessage(err));
    },
    onSuccess: (_data, { entry, starred }) => toast.success(starred ? `Removed “${entry.title}” from favorites` : `Starred “${entry.title}”`),
    onSettled: invalidate,
  });
}

/** Records that the user opened a search result (recents and click analytics). Never fails loudly. */
export function recordOpen(hit: Pick<SearchHit, 'type' | 'id' | 'title' | 'subtitle' | 'url'>, q?: string) {
  if (!hit.url.startsWith('/') || hit.url.startsWith('//')) return;
  const generic = ['page', 'suggestion', 'action', 'logs', 'trace', 'command'].includes(hit.type);
  void searchApi
    .recordRecent({
      type: generic ? 'page' : hit.type,
      entityId: generic ? null : hit.id,
      title: hit.title.slice(0, 200),
      subtitle: (hit.subtitle ?? '').slice(0, 300),
      url: hit.url,
      q: q?.slice(0, 500) || undefined,
    })
    .catch(() => undefined);
}
