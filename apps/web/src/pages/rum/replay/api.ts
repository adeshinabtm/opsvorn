// Client and TanStack Query hooks for session replay (/api/v1/replay), plus the segment stream the
// player reads: every stored segment of a session, fetched page by page and topped up while the
// session is still being recorded.
import type {
  ReplayHeatmap,
  ReplayHeatmapView,
  ReplayLookup,
  ReplaySegmentData,
  ReplaySegmentInfo,
  ReplaySegmentsResponse,
  ReplaySessionDetail,
  ReplaySessionList,
  ReplaySettings,
  ReplaySettingsInput,
} from '@shared/replay';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { ApiError, http, type Query } from '../../../lib/api';

const enc = encodeURIComponent;

export interface ReplaySettingsResponse {
  apps: ReplaySettings[];
  recorder: { version: string; bytes: number; url: string };
}

export type ReplayListParams = Query & { from: number; to: number };
export type HeatmapParams = { app: string; device?: string; from: number; to: number };

export const replayApi = {
  list: (q: ReplayListParams) => http.get<ReplaySessionList>('/replay/sessions', q),
  detail: (id: string, app?: string) => http.get<ReplaySessionDetail>(`/replay/sessions/${enc(id)}`, { app }),
  segments: (id: string, app?: string, cursor?: string) => http.get<ReplaySegmentsResponse>(`/replay/sessions/${enc(id)}/segments`, { app, cursor }),
  remove: (id: string, app: string) => http.del(`/replay/sessions/${enc(id)}?app=${enc(app)}`),
  lookup: (ids: string[], app?: string) => http.get<ReplayLookup>('/replay/lookup', { sessions: ids.join(','), app }),
  heatmaps: (q: HeatmapParams) => http.get<{ views: ReplayHeatmapView[] }>('/replay/heatmaps', q),
  heatmap: (q: HeatmapParams & { route: string }) => http.get<ReplayHeatmap>('/replay/heatmap', q),
  settings: () => http.get<ReplaySettingsResponse>('/replay/settings'),
  updateSettings: (appId: string, input: ReplaySettingsInput) => http.put<ReplaySettings>(`/replay/settings/${enc(appId)}`, input),
};

const ranged = { placeholderData: keepPreviousData, refetchOnWindowFocus: false } as const;
const notFound = (err: unknown) => err instanceof ApiError && err.status === 404;

export const useReplays = (q: ReplayListParams) => useQuery({ queryKey: ['replay', 'sessions', q], queryFn: () => replayApi.list(q), ...ranged });

/** One recorded session; polled while it is still being recorded. */
export const useReplayDetail = (id: string | undefined, app?: string) =>
  useQuery({
    queryKey: ['replay', 'session', id, app],
    queryFn: () => replayApi.detail(id!, app),
    enabled: Boolean(id),
    retry: (count, err) => count < 2 && !notFound(err),
    refetchInterval: (query) => (query.state.data?.replay.live ? 5_000 : false),
    refetchOnWindowFocus: false,
  });

/** Which of these RUM sessions were recorded (for Play buttons). At most 500 ids. */
export function useReplayLookup(ids: string[], app?: string) {
  const list = [...new Set(ids)].sort().slice(0, 500);
  return useQuery({
    queryKey: ['replay', 'lookup', app, list],
    queryFn: () => replayApi.lookup(list, app),
    enabled: list.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export const useReplayHeatmapViews = (q: HeatmapParams) =>
  useQuery({ queryKey: ['replay', 'heatmaps', q], queryFn: () => replayApi.heatmaps(q), enabled: Boolean(q.app), ...ranged });

export const useReplayHeatmap = (q: HeatmapParams & { route: string }) =>
  useQuery({
    queryKey: ['replay', 'heatmap', q],
    queryFn: () => replayApi.heatmap(q),
    enabled: Boolean(q.app && q.route),
    refetchOnWindowFocus: false,
    placeholderData: (prev) => (prev && prev.route === q.route && prev.appId === q.app ? prev : undefined),
  });

export const useReplaySettings = (enabled = true) => useQuery({ queryKey: ['replay', 'settings'], queryFn: replayApi.settings, enabled });

// ------------------------------------------------------------------------------------- segment stream

export interface ReplayStream {
  /** Segments received so far, in start order. */
  segments: ReplaySegmentData[];
  /** Still fetching the first pages. */
  loading: boolean;
  error: unknown;
}

const segKey = (s: { page: string; seq: number }) => `${s.page}:${s.seq}`;

function ordered(map: Map<string, ReplaySegmentData>): ReplaySegmentData[] {
  return [...map.values()].sort((a, b) => a.from - b.from || (a.page < b.page ? -1 : a.page > b.page ? 1 : 0) || a.seq - b.seq);
}

/**
 * Every segment of a session with its records. Fetches all pages once, then, each time the polled
 * segment list (`infos`) names segments not received yet, the segments from the earliest missing one.
 */
export function useReplaySegments(id: string | undefined, app: string | undefined, infos: ReplaySegmentInfo[] | undefined): ReplayStream {
  const key = `${app ?? ''}/${id ?? ''}`;
  const [state, setState] = useState<ReplayStream & { key: string }>({ key, segments: [], loading: true, error: null });
  const store = useRef({ gen: 0, key: '', map: new Map<string, ReplaySegmentData>(), busy: false, loaded: false });
  const latest = useRef(infos);
  useEffect(() => {
    latest.current = infos;
  });

  useEffect(() => {
    const s = store.current;
    return () => {
      s.gen++;
      s.key = '';
    };
  }, []);

  useEffect(() => {
    if (!id || !infos) return;
    const s = store.current;
    if (s.key !== key) Object.assign(s, { gen: s.gen + 1, key, map: new Map(), busy: false, loaded: false });
    if (s.busy) return;
    const gen = s.gen;
    const live = () => s.gen === gen;
    const missing = () => (latest.current ?? infos).filter((i) => !s.map.has(segKey(i)));
    if (s.loaded && !missing().length) return;
    s.busy = true;
    void (async () => {
      try {
        // A first full pass, then catch-up passes while the polled list names segments not received.
        for (let pass = 0; pass < 20 && live(); pass++) {
          const want = missing();
          if (s.loaded && !want.length) break;
          let cursor: string | undefined = s.loaded ? `${Math.max(0, Math.min(...want.map((w) => Date.parse(w.from))) - 1)}~zzzz~0` : undefined;
          let added = 0;
          do {
            const res = await replayApi.segments(id, app, cursor);
            if (!live()) return;
            for (const seg of res.segments) {
              if (!s.map.has(segKey(seg))) added++;
              s.map.set(segKey(seg), seg);
            }
            cursor = res.next ?? undefined;
            setState({ key, segments: ordered(s.map), loading: !s.loaded && Boolean(cursor), error: null });
          } while (cursor);
          const first = !s.loaded;
          s.loaded = true;
          if (!first && !added) break;
        }
        if (live()) setState((prev) => ({ ...prev, key, loading: false }));
      } catch (error) {
        if (live()) setState((prev) => ({ key, segments: prev.key === key ? prev.segments : [], loading: false, error }));
      } finally {
        if (live()) s.busy = false;
      }
    })();
  }, [key, id, app, infos]);

  if (state.key !== key) return { segments: [], loading: true, error: null };
  return state;
}
