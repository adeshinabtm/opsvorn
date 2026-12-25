import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Cloud, Milestone, Rocket, Settings2, Siren, ToggleRight, type LucideIcon } from 'lucide-react';
import {
  CHANGE_EVENT_KIND_LABELS,
  type ChangeEvent,
  type ChangeEventInput,
  type ChangeEventKind,
  type ChangeEventList,
  type DatadogEvent,
} from '@shared/insights';
import type { TimeseriesMarker } from '../../components/timeseries';
import { http } from '../../lib/api';
import { useAction } from '../../lib/hooks';

export const EVENT_KIND_COLORS: Record<ChangeEventKind, string> = {
  deployment: '#a78bfa',
  config: '#38bdf8',
  feature_flag: '#2dd4bf',
  infrastructure: '#fb923c',
  alert: '#fb7185',
  custom: '#a1a1aa',
};

export const EVENT_KIND_ICONS: Record<ChangeEventKind, LucideIcon> = {
  deployment: Rocket,
  config: Settings2,
  feature_flag: ToggleRight,
  infrastructure: Cloud,
  alert: Siren,
  custom: Milestone,
};

export const eventKindLabel = (kind: ChangeEventKind) => CHANGE_EVENT_KIND_LABELS[kind] ?? kind;

export interface EventListQuery {
  from: number;
  to: number;
  q?: string;
  kinds?: ChangeEventKind[];
  service?: string | null;
  env?: string | null;
  limit?: number;
}

const listParams = (q: EventListQuery, cursor?: string | null) => ({
  from: q.from,
  to: q.to,
  q: q.q,
  kind: q.kinds?.length ? q.kinds.join(',') : undefined,
  service: q.service,
  env: q.env,
  limit: q.limit,
  cursor,
});

export const eventsApi = {
  list: (q: EventListQuery, cursor?: string | null) => http.get<ChangeEventList>('/events', listParams(q, cursor)),
  get: (id: string) => http.get<ChangeEvent>(`/events/${encodeURIComponent(id)}`),
  post: (body: ChangeEventInput) => http.post<{ status: 'ok'; event: DatadogEvent & { opsvorn: ChangeEvent } }>('/events', body),
  remove: (id: string) => http.del<void>(`/events/${encodeURIComponent(id)}`),
};

/** Events explorer list: pages of 50; counts and the histogram come with the first page. */
export function useEventList(q: EventListQuery) {
  return useInfiniteQuery({
    queryKey: ['change-events', 'list', q],
    queryFn: ({ pageParam }) => eventsApi.list({ ...q, limit: q.limit ?? 50 }, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    placeholderData: keepPreviousData,
  });
}

export const useChangeEvent = (id: string | null) =>
  useQuery({ queryKey: ['change-events', 'one', id], queryFn: () => eventsApi.get(id!), enabled: Boolean(id) });

/**
 * Change events (deployments, config changes, feature flags, infrastructure…) in a chart's time
 * range, for overlays: turn them into markers with `eventMarkers` and pass those to
 * `TimeseriesChart`:
 *
 *   const events = useChangeEvents({ from, to, service: 'checkout', env: 'prod' });
 *   <TimeseriesChart … markers={eventMarkers(events.data)} />
 *
 * `service` and `env` match exactly (omit them for every event). The range is rounded to the
 * minute so live ranges do not refetch on every tick.
 */
export function useChangeEvents({
  from,
  to,
  service,
  env,
  kinds,
  enabled = true,
}: {
  from: number;
  to: number;
  service?: string | null;
  env?: string | null;
  kinds?: ChangeEventKind[];
  enabled?: boolean;
}) {
  const f = Math.floor(from / 60_000) * 60_000;
  const t = Math.ceil(to / 60_000) * 60_000;
  return useQuery({
    queryKey: ['change-events', 'overlay', f, t, service ?? null, env ?? null, kinds?.join(',') ?? ''],
    queryFn: async () => (await eventsApi.list({ from: f, to: t, service, env, kinds, limit: 200 })).events,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    enabled,
  });
}

const short = (s: string, n = 22) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Chart markers for change events, oldest first, colored by kind: deployments show their version
 * (prefixed with the service when `withService` is set), other kinds a short title.
 */
export function eventMarkers(events: readonly ChangeEvent[] | null | undefined, opts: { withService?: boolean } = {}): TimeseriesMarker[] {
  return (events ?? [])
    .map((e) => {
      const base = e.kind === 'deployment' && e.version ? e.version : e.title;
      const label = opts.withService && e.service && e.kind === 'deployment' ? `${e.service} ${base}` : base;
      return { at: e.ts, label: short(label), color: EVENT_KIND_COLORS[e.kind] ?? EVENT_KIND_COLORS.custom };
    })
    .sort((a, b) => a.at - b.at);
}

/** Approximate width of one character of a 10 px marker label, and the room kept after a label. */
const LABEL_CHAR_PX = 5.6;
const LABEL_GAP_PX = 14;
const MIN_LABEL_CHARS = 6;

/**
 * Keeps every marker line but drops the label of a marker that would run into the previous
 * labelled one on a plot about `widthPx` wide, and shortens labels that would run off its right
 * edge, so busy ranges stay readable.
 */
export function thinMarkerLabels(markers: TimeseriesMarker[], from: number, to: number, widthPx = 900): TimeseriesMarker[] {
  const pxPerMs = widthPx / Math.max(1, to - from);
  let freeFrom = -Infinity;
  return markers.map((m) => {
    const x = (m.at - from) * pxPerMs;
    // Markers outside the range are not drawn.
    if (!m.label || x < 0) return m;
    const fits = Math.floor((widthPx - x - 4) / LABEL_CHAR_PX);
    if (x < freeFrom || fits < MIN_LABEL_CHARS) return { ...m, label: '' };
    const label = m.label.length > fits ? short(m.label, fits) : m.label;
    freeFrom = x + label.length * LABEL_CHAR_PX + LABEL_GAP_PX;
    return { ...m, label };
  });
}

export function usePostEvent(onDone?: (e: ChangeEvent) => void) {
  return useAction((body: ChangeEventInput) => eventsApi.post(body), {
    invalidate: ['change-events'],
    success: 'Event posted',
    onSuccess: (res) => onDone?.(res.event.opsvorn),
  });
}

export function useDeleteEvent(onDone?: () => void) {
  return useAction((id: string) => eventsApi.remove(id), {
    // Not the deleted event itself: refetching it would 404 while its drawer closes.
    invalidate: [
      ['change-events', 'list'],
      ['change-events', 'overlay'],
    ],
    success: 'Event deleted',
    onSuccess: () => onDone?.(),
  });
}
