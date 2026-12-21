import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { GROUP_PRESETS, HOST_METRICS, isGroupLevel, MAP_VIEWS, OVERLAYS, type DiagramConfig, type HostMetric, type MapView, type OverlayKind } from '@shared/cloudmap';
import type { MapQuery, ResourceFilters } from './api';

/** Everything that defines what the map shows; it all lives in the URL so links reproduce the view. */
export interface MapState {
  view: MapView;
  /** Explicit group levels (custom grouping); null uses the preset or the view's default. */
  groupBy: string[] | null;
  preset: string | null;
  overlays: OverlayKind[];
  metric: HostMetric;
  /** Host map colouring. */
  fill: 'metric' | 'health';
  /** Hours a change stays highlighted by the changes overlay. */
  hours: number;
  /** Past snapshot day (YYYY-MM-DD, UTC); null for the live map. */
  day: string | null;
  expand: string[];
  /** Network views: include pods, deployments and APM services (null: only when grouped by cluster, namespace or service). */
  workloads: boolean | null;
  /** Service view: the service shown. */
  focus: string | null;
  /** Search highlight (matching nodes stay lit, the rest dim). */
  q: string;
  filters: Required<Pick<ResourceFilters, 'provider' | 'category' | 'type' | 'region' | 'account' | 'owner' | 'tag'>> & { untagged: boolean; noOwner: boolean };
  /** Open resource (detail panel). */
  resource: string | null;
}

export const DEFAULT_OVERLAYS: OverlayKind[] = ['health', 'security', 'changes'];
export const LIST_FILTERS = ['provider', 'category', 'type', 'region', 'account', 'owner'] as const;
export type ListFilter = (typeof LIST_FILTERS)[number];

const list = (p: URLSearchParams, key: string) =>
  (p.get(key) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export function readMapState(p: URLSearchParams): MapState {
  const view = (MAP_VIEWS as readonly string[]).includes(p.get('view') ?? '') ? (p.get('view') as MapView) : 'blueprint';
  const groupBy = list(p, 'groupBy').filter(isGroupLevel).slice(0, 6);
  const preset = p.get('preset');
  const overlays = p.has('overlays') ? (list(p, 'overlays').filter((o) => (OVERLAYS as readonly string[]).includes(o)) as OverlayKind[]) : DEFAULT_OVERLAYS;
  const metric = (HOST_METRICS as readonly string[]).includes(p.get('metric') ?? '') ? (p.get('metric') as HostMetric) : 'cpu';
  const hours = Number(p.get('hours'));
  const day = p.get('at');
  return {
    view,
    groupBy: groupBy.length ? groupBy : null,
    preset: preset && GROUP_PRESETS.some((g) => g.id === preset) ? preset : null,
    overlays,
    metric,
    fill: p.get('fill') === 'health' ? 'health' : 'metric',
    hours: Number.isInteger(hours) && hours >= 1 && hours <= 24 * 90 ? hours : 24,
    day: day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null,
    expand: p.getAll('expand').filter(Boolean),
    workloads: p.get('workloads') === '1' ? true : p.get('workloads') === '0' ? false : null,
    focus: p.get('focus') || null,
    q: p.get('q') ?? '',
    filters: {
      provider: list(p, 'provider'),
      category: list(p, 'category'),
      type: list(p, 'type'),
      region: list(p, 'region'),
      account: list(p, 'account'),
      owner: list(p, 'owner'),
      tag: p.getAll('tag').filter(Boolean),
      untagged: p.get('untagged') === '1',
      noOwner: p.get('noOwner') === '1',
    },
    resource: p.get('resource') || null,
  };
}

export function writeMapState(prev: URLSearchParams, s: MapState): URLSearchParams {
  const p = new URLSearchParams(prev);
  const set = (k: string, v: string | null | undefined) => (v ? p.set(k, v) : p.delete(k));
  set('view', s.view === 'blueprint' ? null : s.view);
  set('groupBy', s.groupBy?.length ? s.groupBy.join(',') : null);
  set('preset', s.groupBy?.length ? null : s.preset);
  const sameOverlays = s.overlays.length === DEFAULT_OVERLAYS.length && DEFAULT_OVERLAYS.every((o) => s.overlays.includes(o));
  if (sameOverlays) p.delete('overlays');
  else p.set('overlays', s.overlays.join(','));
  set('metric', s.metric === 'cpu' ? null : s.metric);
  set('fill', s.fill === 'health' ? 'health' : null);
  set('hours', s.hours === 24 ? null : String(s.hours));
  set('at', s.day);
  p.delete('expand');
  for (const e of s.expand) p.append('expand', e);
  set('workloads', s.workloads === null ? null : s.workloads ? '1' : '0');
  set('focus', s.focus);
  set('q', s.q || null);
  for (const k of LIST_FILTERS) set(k, s.filters[k].length ? s.filters[k].join(',') : null);
  p.delete('tag');
  for (const t of s.filters.tag) p.append('tag', t);
  set('untagged', s.filters.untagged ? '1' : null);
  set('noOwner', s.filters.noOwner ? '1' : null);
  set('resource', s.resource);
  return p;
}

/** The end of a UTC day, the snapshot time for a day picked on the time slider. */
export const dayEnd = (day: string) => Date.parse(`${day}T23:59:59.999Z`);

export const activeFilterCount = (f: MapState['filters']) => LIST_FILTERS.reduce((n, k) => n + f[k].length, 0) + f.tag.length + Number(f.untagged) + Number(f.noOwner);

/** The API query for a map state (the search box only highlights, it never filters the map). */
export function mapQueryOf(s: MapState): MapQuery {
  const overlays = new Set<OverlayKind>(s.overlays);
  // The host map is coloured by a metric (or health), so it always asks for both.
  if (s.view === 'hostmap') {
    overlays.add('metric');
    overlays.add('health');
  }
  return {
    view: s.view,
    groupBy: s.view === 'service' ? undefined : (s.groupBy ?? undefined),
    preset: s.view === 'service' || s.groupBy ? undefined : (s.preset ?? undefined),
    overlays: [...overlays].sort(),
    metric: overlays.has('metric') ? s.metric : undefined,
    at: s.day ? dayEnd(s.day) : undefined,
    expand: s.expand.length ? [...s.expand].sort() : undefined,
    workloads: s.view === 'blueprint' || s.view === 'isometric' ? (s.workloads ?? undefined) : undefined,
    focus: s.view === 'service' ? (s.focus ?? undefined) : undefined,
    changeHours: overlays.has('changes') && s.hours !== 24 ? s.hours : undefined,
    provider: s.filters.provider,
    category: s.filters.category,
    type: s.filters.type,
    region: s.filters.region,
    account: s.filters.account,
    owner: s.filters.owner,
    tag: s.filters.tag,
    untagged: s.filters.untagged || undefined,
    noOwner: s.filters.noOwner || undefined,
  };
}

/** The map state from the URL and a setter that patches it (history entries only for view changes). */
export function useMapState(): [MapState, (patch: Partial<MapState> | ((s: MapState) => Partial<MapState>), opts?: { push?: boolean }) => void] {
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => readMapState(params), [params]);
  const update = useCallback(
    (patch: Partial<MapState> | ((s: MapState) => Partial<MapState>), opts?: { push?: boolean }) =>
      setParams(
        (prev) => {
          const cur = readMapState(prev);
          return writeMapState(prev, { ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) });
        },
        { replace: !opts?.push },
      ),
    [setParams],
  );
  return [state, update];
}

/** The defaults: the live blueprint with the default overlays. */
export const EMPTY_MAP_STATE: MapState = readMapState(new URLSearchParams());

/**
 * A saved diagram's config for a map state. The settings the diagram config has no field for (lists,
 * the service, the metric, expanded aggregates…) are kept in `filters` as strings.
 */
export function diagramConfigOf(s: MapState, groupBy: string[]): DiagramConfig {
  const filters: Record<string, string> = {};
  for (const k of LIST_FILTERS) if (s.filters[k].length) filters[k] = s.filters[k].join(',');
  if (s.filters.tag.length) filters.tag = s.filters.tag.join('\n');
  if (s.filters.untagged) filters.untagged = '1';
  if (s.filters.noOwner) filters.noOwner = '1';
  if (s.view === 'service' && s.focus) filters.focus = s.focus;
  if (s.metric !== 'cpu') filters.metric = s.metric;
  if (s.fill === 'health') filters.fill = 'health';
  if (s.hours !== 24) filters.hours = String(s.hours);
  if (s.workloads !== null) filters.workloads = s.workloads ? '1' : '0';
  if (s.expand.length) filters.expand = s.expand.join('\n');
  return {
    view: s.view,
    groupBy: s.view === 'service' ? [] : groupBy.slice(0, 6),
    filters,
    overlays: s.overlays,
    positions: {},
    notes: [],
    planned: [],
    hidden: [],
  };
}

/** The map state a saved diagram shows (the inverse of diagramConfigOf). */
export function mapStateOfDiagram(c: DiagramConfig): MapState {
  const f = c.filters ?? {};
  const p = new URLSearchParams();
  if (c.view !== 'blueprint') p.set('view', c.view);
  if (c.groupBy.length) p.set('groupBy', c.groupBy.join(','));
  p.set('overlays', c.overlays.join(','));
  for (const k of [...LIST_FILTERS, 'untagged', 'noOwner', 'focus', 'metric', 'fill', 'hours', 'workloads']) if (f[k]) p.set(k, f[k]!);
  for (const t of (f.tag ?? '').split('\n')) if (t) p.append('tag', t);
  for (const e of (f.expand ?? '').split('\n')) if (e) p.append('expand', e);
  return readMapState(p);
}

/** The map page link that opens a map state. */
export const mapHref = (s: MapState) => {
  const qs = writeMapState(new URLSearchParams(), s).toString();
  return qs ? `/cloud-map?${qs}` : '/cloud-map';
};
