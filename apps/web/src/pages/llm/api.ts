import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type {
  LlmFacetsResponse,
  LlmFilters,
  LlmModelPrice,
  LlmModelPriceInput,
  LlmModelsResponse,
  LlmOverview,
  LlmPriceMatch,
  LlmRangeRequest,
  LlmSearchRequest,
  LlmSearchResponse,
  LlmSessionDetail,
  LlmSessionRow,
  LlmSettings,
  LlmSetupInfo,
  LlmSpanLookup,
  LlmTemplateStat,
  LlmTraceDetail,
} from '@shared/llm';
import { http } from '../../lib/api';

const enc = encodeURIComponent;

export const llmApi = {
  overview: (body: LlmRangeRequest) => http.post<LlmOverview>('/llm/overview', body),
  search: (body: LlmSearchRequest) => http.post<LlmSearchResponse>('/llm/spans/search', body),
  facets: (body: LlmSearchRequest) => http.post<LlmFacetsResponse>('/llm/spans/facets', body),
  span: (traceId: string, spanId: string) => http.get<LlmSpanLookup>(`/llm/spans/${enc(traceId)}/${enc(spanId)}`),
  trace: (traceId: string) => http.get<LlmTraceDetail>(`/llm/traces/${enc(traceId)}`),
  sessions: (body: LlmSearchRequest) => http.post<{ rows: LlmSessionRow[]; total: number }>('/llm/sessions/search', body),
  session: (sessionId: string) => http.get<LlmSessionDetail>(`/llm/sessions/${enc(sessionId)}`),
  templates: (body: LlmRangeRequest) => http.post<{ step: number; templates: LlmTemplateStat[] }>('/llm/templates', body),
  models: (body: LlmRangeRequest) => http.post<LlmModelsResponse>('/llm/models', body),
  setup: () => http.get<LlmSetupInfo>('/llm/setup'),
  prices: () => http.get<{ prices: LlmModelPrice[] }>('/llm/prices'),
  matchPrice: (model: string, provider?: string | null) => http.post<LlmPriceMatch>('/llm/prices/match', { model, provider: provider || null }),
  createPrice: (price: LlmModelPriceInput) => http.post<LlmModelPrice>('/llm/prices', price),
  updatePrice: (id: string, price: LlmModelPriceInput) => http.put<LlmModelPrice>(`/llm/prices/${enc(id)}`, price),
  deletePrice: (id: string) => http.del<void>(`/llm/prices/${enc(id)}`),
  restorePrices: () => http.post<{ restored: number; prices: LlmModelPrice[] }>('/llm/prices/restore-defaults'),
  settings: () => http.get<LlmSettings>('/llm/settings'),
  saveSettings: (patch: Partial<LlmSettings>) => http.put<LlmSettings>('/llm/settings', patch),
};

const live = { placeholderData: keepPreviousData } as const;
const ms = (v: number) => Math.round(v);
const rangeKey = (r: LlmRangeRequest) => [ms(r.from), ms(r.to), r.query ?? '', filtersKey(r.filters)];

/** Trace rows and span rows have different shapes; never reuse one as the other's placeholder. */
export function llmSearchPlaceholder(previous: LlmSearchResponse | undefined, scope: LlmSearchRequest['scope'] = 'interactions'): LlmSearchResponse | undefined {
  return previous?.scope === scope ? previous : undefined;
}

function filtersKey(f: LlmFilters | undefined): string {
  if (!f) return '';
  return Object.entries(f)
    .filter(([, v]) => v?.length)
    .map(([k, v]) => `${k}=${v!.join(',')}`)
    .join('&');
}

export const useLlmOverview = (r: LlmRangeRequest) => useQuery({ queryKey: ['llm', 'overview', ...rangeKey(r)], queryFn: () => llmApi.overview(r), ...live });

export const useLlmSearch = (r: LlmSearchRequest) =>
  useQuery({
    queryKey: ['llm', 'search', r.scope ?? 'interactions', r.sort?.field ?? '', r.sort?.dir ?? '', r.limit ?? 50, r.offset ?? 0, ...rangeKey(r)],
    queryFn: () => llmApi.search(r),
    placeholderData: (previous) => llmSearchPlaceholder(previous, r.scope),
  });

export const useLlmFacets = (r: LlmSearchRequest) =>
  useQuery({ queryKey: ['llm', 'facets', r.scope ?? 'interactions', ...rangeKey(r)], queryFn: () => llmApi.facets(r) });

/** Values for the app / environment pickers: one unfiltered facet query per range preset. */
export const useLlmFilterOptions = (r: { from: number; to: number }, cacheKey: string) =>
  useQuery({
    queryKey: ['llm', 'filter-options', cacheKey],
    queryFn: () => llmApi.facets({ from: r.from, to: r.to, scope: 'calls' }),
    staleTime: 60_000,
    ...live,
  });

export const useLlmTrace = (traceId: string) =>
  useQuery({ queryKey: ['llm', 'trace', traceId], queryFn: () => llmApi.trace(traceId), enabled: Boolean(traceId), retry: false });

export const useLlmSpan = (traceId: string, spanId: string, enabled = true) =>
  useQuery({
    queryKey: ['llm', 'span', traceId, spanId],
    queryFn: () => llmApi.span(traceId, spanId),
    enabled: enabled && Boolean(traceId && spanId),
    retry: false,
  });

export const useLlmSessions = (r: LlmSearchRequest) =>
  useQuery({
    queryKey: ['llm', 'sessions', r.sort?.field ?? '', r.sort?.dir ?? '', r.limit ?? 50, r.offset ?? 0, ...rangeKey(r)],
    queryFn: () => llmApi.sessions(r),
    ...live,
  });

export const useLlmSession = (sessionId: string) =>
  useQuery({ queryKey: ['llm', 'session', sessionId], queryFn: () => llmApi.session(sessionId), enabled: Boolean(sessionId), retry: false });

export const useLlmTemplates = (r: LlmRangeRequest) =>
  useQuery({ queryKey: ['llm', 'templates', ...rangeKey(r)], queryFn: () => llmApi.templates(r), ...live });

export const useLlmModels = (r: LlmRangeRequest) => useQuery({ queryKey: ['llm', 'models', ...rangeKey(r)], queryFn: () => llmApi.models(r), ...live });

export const useLlmSetup = (poll = false) =>
  useQuery({ queryKey: ['llm', 'setup'], queryFn: llmApi.setup, staleTime: 30_000, refetchInterval: poll ? 10_000 : false });

export const useLlmPrices = () => useQuery({ queryKey: ['llm', 'prices'], queryFn: llmApi.prices, select: (d) => d.prices });

export const useLlmSettings = () => useQuery({ queryKey: ['llm', 'settings'], queryFn: llmApi.settings });
