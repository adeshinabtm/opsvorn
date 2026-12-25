import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { Hexagon, SearchX } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { formatAge, formatCores, formatK8sBytes, healthRank, k8sObjectUrl, type K8sObject } from '@shared/kubernetes';
import { EmptyState, ErrorState, LoadingState } from '../../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../../components/form';
import { Card } from '../../../components/ui';
import { useDebounced, useDocumentTitle } from '../../../lib/hooks';
import { HEAT_GRADIENT, heatColor, NO_DATA_COLOR } from '../parts';
import { k8sApi, K8S_REFRESH_MS, useK8sClusters, useK8sNamespaces } from './api';
import { ClusterSelect, HEALTH_META, K8sEmptyState, K8sHeader, shortNodeName, StatusBadge, useClusterParam } from './parts';

const SQRT3 = Math.sqrt(3);
const GAP = 1.5;
const BOX_PAD = 12;
const MIN_BOX_WIDTH = 150;
const PAGE = 500;
/** 20 pages of 500: the map shows up to 10,000 pods. */
const MAX_PAGES = 20;

export type PodGroup = 'node' | 'namespace' | 'workload' | 'none';
export type PodFill = 'status' | 'cpu' | 'memory' | 'restarts';

interface FillDef {
  label: string;
  short: string;
  value: (p: K8sObject) => number | null;
  /** Fixed scale, or null to scale between the lowest and highest value shown. */
  range: [number, number] | null;
  format: (v: number | null) => string;
  hint: string;
}

const FILLS: Record<Exclude<PodFill, 'status'>, FillDef> = {
  cpu: {
    label: 'CPU used',
    short: 'CPU',
    value: (p) => p.usage?.cpu ?? null,
    range: null,
    format: (v) => (v === null ? 'no data' : `${formatCores(v)} cores`),
    hint: 'Cores in use; the scale runs from the least to the busiest pod shown.',
  },
  memory: {
    label: 'Memory vs limit',
    short: 'Memory',
    value: (p) => p.usage?.memoryPctOfLimit ?? null,
    range: [0, 100],
    format: (v) => (v === null ? 'no limit or no data' : `${Math.round(v)}% of limit`),
    hint: 'Working set as a share of the memory limit. Gray: no limit set (or no data).',
  },
  restarts: {
    label: 'Restarts (1h)',
    short: 'Restarts',
    value: (p) => p.recentRestarts,
    range: [0, 5],
    format: (v) => (v === null ? 'no data' : `${v} in the last hour`),
    hint: 'Container restarts in the last hour; red at 5 or more.',
  },
};

const GROUPS: Array<{ value: PodGroup; label: string }> = [
  { value: 'node', label: 'Node' },
  { value: 'namespace', label: 'Namespace' },
  { value: 'workload', label: 'Workload' },
  { value: 'none', label: 'None' },
];

const FILL_OPTIONS: Array<{ value: PodFill; label: string }> = [
  { value: 'status', label: 'Status' },
  { value: 'cpu', label: 'CPU' },
  { value: 'memory', label: 'Memory' },
  { value: 'restarts', label: 'Restarts' },
];

function radiusFor(total: number): number {
  if (total <= 60) return 18;
  if (total <= 300) return 13;
  if (total <= 1200) return 9;
  if (total <= 4000) return 7;
  return 5;
}

function hexPath(r: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 6;
    pts.push(`${(r * Math.cos(a)).toFixed(2)},${(r * Math.sin(a)).toFixed(2)}`);
  }
  return `M${pts.join('L')}Z`;
}

function gridSize(n: number, cols: number, r: number) {
  const w = SQRT3 * r;
  const rows = Math.max(1, Math.ceil(n / cols));
  return { width: Math.min(n, cols) * w + (rows > 1 ? w / 2 : 0), height: 2 * r + (rows - 1) * 1.5 * r };
}

function columnsFor(n: number, r: number, available: number, single: boolean): number {
  const w = SQRT3 * r;
  const max = Math.max(1, Math.floor((available - BOX_PAD * 2 - w / 2) / w));
  return Math.max(1, Math.min(max, n, Math.ceil(Math.sqrt(n * (single ? 3.4 : 1.8)))));
}

function groupKey(p: K8sObject, group: PodGroup): string {
  if (group === 'node') return p.node ?? '';
  if (group === 'namespace') return p.namespace;
  if (group === 'workload') return p.workloadKind && p.workloadName ? `${p.workloadKind}/${p.workloadName}` : '';
  return 'all';
}

const EMPTY_GROUP: Record<PodGroup, string> = { node: 'not scheduled', namespace: '(none)', workload: 'standalone pods', none: '' };

/** Every pod of the selection, fetched in pages of 500 (up to 10,000). */
function useAllPods(cluster: string | null, namespace: string | null) {
  return useQuery({
    queryKey: ['kubernetes', 'pod-map', cluster, namespace],
    queryFn: async () => {
      const items: K8sObject[] = [];
      let cursor: string | null = null;
      let total = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await k8sApi.objects({ cluster, kinds: ['Pod'], namespace, sort: 'name', limit: PAGE, cursor });
        items.push(...res.items);
        total = res.counts.total;
        cursor = res.nextCursor;
        if (!cursor) break;
      }
      return { items, total, truncated: cursor !== null };
    },
    refetchInterval: K8S_REFRESH_MS,
    retry: false,
  });
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

type ColorFor = (p: K8sObject) => string;

const HexGrid = memo(function HexGrid({ pods, cols, r, colorFor, outline, label }: { pods: K8sObject[]; cols: number; r: number; colorFor: ColorFor; outline: boolean; label: string }) {
  const w = SQRT3 * r;
  const { width, height } = gridSize(pods.length, cols, r);
  const d = useMemo(() => hexPath(r - GAP), [r]);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label={label} className="block max-w-full overflow-visible">
      {pods.map((p, i) => {
        const row = Math.floor(i / cols);
        const col = i % cols;
        const x = w / 2 + col * w + (row % 2 ? w / 2 : 0);
        const y = r + row * 1.5 * r;
        const bad = outline && (p.health === 'critical' || p.health === 'warning');
        return (
          <path
            key={p.id}
            d={d}
            transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}
            fill={colorFor(p)}
            stroke={bad ? HEALTH_META[p.health].color : 'transparent'}
            strokeWidth={bad ? 1.5 : 0}
            data-pod={p.id}
            tabIndex={0}
            role="link"
            aria-label={`${p.namespace}/${p.name}: ${p.status}`}
            className="cursor-pointer outline-none hover:brightness-125 hover:[stroke-width:2px] hover:stroke-zinc-100 focus-visible:[stroke-width:2.5px] focus-visible:stroke-white"
          />
        );
      })}
    </svg>
  );
});

function Tooltip({ pod, x, y, below }: { pod: K8sObject; x: number; y: number; below: boolean }) {
  const u = pod.usage;
  const s = pod.summary;
  const rows: Array<[string, string]> = [
    ['Namespace', pod.namespace],
    ['Node', pod.node ?? 'not scheduled'],
    ['Ready', `${s.readyContainers ?? 0}/${s.totalContainers ?? 0} containers`],
    ['Restarts', `${pod.restarts}${pod.recentRestarts ? ` (${pod.recentRestarts} in 1h)` : ''}`],
    ['CPU', u ? `${formatCores(u.cpu)}${s.limits?.cpu ? ` of ${formatCores(s.limits.cpu)}` : ''}` : 'no data'],
    ['Memory', u ? `${formatK8sBytes(u.memory)}${u.memoryPctOfLimit !== null ? ` (${Math.round(u.memoryPctOfLimit)}% of limit)` : ''}` : 'no data'],
    ['Age', formatAge(pod.createdAt)],
  ];
  return (
    <div
      role="tooltip"
      className="pointer-events-none absolute z-20 w-72 rounded-lg border border-zinc-700/80 bg-zinc-900/95 p-3 text-xs shadow-2xl shadow-black/60 backdrop-blur"
      style={{ left: x, top: y, transform: below ? 'translate(-50%, 10px)' : 'translate(-50%, calc(-100% - 10px))' }}
    >
      <div className="truncate font-mono text-[12px] font-semibold text-zinc-100">{pod.name}</div>
      <div className="mt-1.5">
        <StatusBadge status={pod.status} health={pod.health} />
      </div>
      <dl className="mt-2 grid grid-cols-[72px_1fr] gap-x-2 gap-y-1 border-t border-zinc-800 pt-2">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-zinc-500">{k}</dt>
            <dd className="min-w-0 truncate text-zinc-200">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Legend({ fill, lo, hi }: { fill: PodFill; lo: number; hi: number }) {
  if (fill === 'status') {
    return (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-zinc-500">
        {(['critical', 'warning', 'ok', 'neutral'] as const).map((h) => (
          <span key={h} className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-sm" style={{ background: HEALTH_META[h].color }} /> {HEALTH_META[h].label}
          </span>
        ))}
      </div>
    );
  }
  const def = FILLS[fill];
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-zinc-500">
      <div className="flex items-center gap-2">
        <span className="tabular min-w-8 text-right">{fill === 'cpu' ? formatCores(lo) : fill === 'memory' ? `${lo}%` : lo}</span>
        <span className="h-2 w-28 rounded-full" style={{ background: HEAT_GRADIENT }} />
        <span className="tabular min-w-8">{fill === 'cpu' ? formatCores(hi) : fill === 'memory' ? `${hi}%` : `${hi}+`}</span>
      </div>
      <span className="flex items-center gap-1.5">
        <span className="size-2.5 rounded-sm" style={{ background: NO_DATA_COLOR }} /> {fill === 'memory' ? 'No limit / no data' : 'No data'}
      </span>
      <span className="flex items-center gap-1.5">
        <span className="size-2.5 rounded-sm border-[1.5px]" style={{ borderColor: HEALTH_META.critical.color }} /> Unhealthy
      </span>
      <span className="hidden text-zinc-600 lg:inline">{def.hint}</span>
    </div>
  );
}

function MapBody({ pods, group, fill }: { pods: K8sObject[]; group: PodGroup; fill: PodFill }) {
  const navigate = useNavigate();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<{ id: string; x: number; y: number; below: boolean } | null>(null);
  const r = radiusFor(pods.length);
  const def = fill === 'status' ? null : FILLS[fill];

  const [lo, hi] = useMemo<[number, number]>(() => {
    if (!def) return [0, 1];
    if (def.range) return def.range;
    let min = Infinity;
    let max = -Infinity;
    for (const p of pods) {
      const v = def.value(p);
      if (v === null) continue;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    return Number.isFinite(min) && max - min > 1e-9 ? [min, max] : [0, Number.isFinite(max) && max > 0 ? max : 1];
  }, [def, pods]);

  const colorFor = useMemo<ColorFor>(() => {
    if (!def) return (p) => HEALTH_META[p.health].color;
    return (p) => {
      const v = def.value(p);
      return v === null ? NO_DATA_COLOR : heatColor((v - lo) / (hi - lo || 1));
    };
  }, [def, lo, hi]);

  const groups = useMemo(() => {
    const m = new Map<string, K8sObject[]>();
    for (const p of pods) {
      const k = groupKey(p, group);
      const list = m.get(k);
      if (list) list.push(p);
      else m.set(k, [p]);
    }
    // Worst first within a group (by the fill, or by health), then by name: hot spots sit top-left.
    const score = (p: K8sObject) => (def ? (def.value(p) ?? -1) : -healthRank(p.health));
    for (const list of m.values()) list.sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
    const worst = (list: K8sObject[]) => list.filter((p) => p.health === 'critical' || p.health === 'warning').length;
    return [...m.entries()].sort(([a, la], [b, lb]) => worst(lb) - worst(la) || (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  }, [pods, group, def]);

  const byId = useMemo(() => new Map(pods.map((p) => [p.id, p])), [pods]);

  const show = (el: Element) => {
    const id = el.getAttribute('data-pod');
    const root = ref.current;
    if (!id || !root) return;
    const box = root.getBoundingClientRect();
    const cell = el.getBoundingClientRect();
    const x = Math.min(Math.max(cell.left + cell.width / 2 - box.left, 148), Math.max(148, box.width - 148));
    const top = cell.top - box.top;
    const below = cell.top < 260;
    setHover({ id, x, y: below ? top + cell.height : top, below });
  };
  const target = (e: { target: EventTarget }) => (e.target as Element).closest?.('[data-pod]') ?? null;
  const open = (el: Element | null) => {
    const id = el?.getAttribute('data-pod');
    const pod = id ? byId.get(id) : undefined;
    if (pod) navigate(k8sObjectUrl(pod));
  };
  const hovered = hover ? byId.get(hover.id) : undefined;

  return (
    <div
      ref={ref}
      className="relative"
      onMouseOver={(e: MouseEvent) => {
        const el = target(e);
        if (el) show(el);
        else setHover(null);
      }}
      onMouseLeave={() => setHover(null)}
      onFocus={(e: FocusEvent) => {
        const el = target(e);
        if (el) show(el);
      }}
      onBlur={() => setHover(null)}
      onClick={(e) => open(target(e))}
      onKeyDown={(e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          const el = target(e);
          if (el) {
            e.preventDefault();
            open(el);
          }
        } else if (e.key === 'Escape') setHover(null);
      }}
    >
      {width > 0 && (
        <div className={clsx(group !== 'none' && 'flex flex-wrap items-stretch gap-3')}>
          {groups.map(([key, list]) => {
            const cols = columnsFor(list.length, r, width, group === 'none');
            if (group === 'none') {
              return (
                <div key="all" className="flex justify-center py-2">
                  <HexGrid pods={list} cols={cols} r={r} colorFor={colorFor} outline={fill !== 'status'} label="All pods" />
                </div>
              );
            }
            const { width: gridWidth } = gridSize(list.length, cols, r);
            const unhealthy = list.filter((p) => p.health === 'critical' || p.health === 'warning').length;
            const label = key || EMPTY_GROUP[group];
            const shown = group === 'node' && key ? shortNodeName(key) : label;
            return (
              <section
                key={key || '(empty)'}
                aria-label={label}
                className="max-w-full rounded-lg border border-zinc-800/80 bg-zinc-950/40"
                style={{ width: Math.max(MIN_BOX_WIDTH, Math.min(320, shown.length * 6.8 + (unhealthy > 0 ? 96 : 64)), Math.ceil(gridWidth) + BOX_PAD * 2 + 2) }}
              >
                <header className="flex items-start justify-between gap-2 border-b border-zinc-800/60 px-3 py-2">
                  <span className={clsx('min-w-0 truncate font-mono text-[11px]', key ? 'text-zinc-200' : 'text-zinc-500 italic')} title={label}>
                    {shown}
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[11px]">
                    {unhealthy > 0 && <span className="tabular text-rose-300">{unhealthy} ✕</span>}
                    <span className="tabular text-zinc-500">{list.length}</span>
                  </span>
                </header>
                <div className="p-3">
                  <HexGrid pods={list} cols={cols} r={r} colorFor={colorFor} outline={fill !== 'status'} label={label} />
                </div>
              </section>
            );
          })}
        </div>
      )}
      {hover && hovered && <Tooltip pod={hovered} x={hover.x} y={hover.y} below={hover.below} />}
    </div>
  );
}

function parseGroup(v: string | null): PodGroup {
  return v === 'namespace' || v === 'workload' || v === 'none' ? v : 'node';
}

function parseFill(v: string | null): PodFill {
  return v === 'cpu' || v === 'memory' || v === 'restarts' ? v : 'status';
}

export function PodMap() {
  useDocumentTitle('Pod map · Kubernetes');
  const clusters = useK8sClusters();
  const [cluster, setCluster] = useClusterParam();
  const [params, setParams] = useSearchParams();
  const group = parseGroup(params.get('group'));
  const fill = parseFill(params.get('fill'));
  const namespace = params.get('namespace') || null;
  const [text, setText] = useState(params.get('q') ?? '');
  const q = useDebounced(text.trim().toLowerCase(), 200);
  const namespaces = useK8sNamespaces(cluster, Boolean(clusters.data?.clusters.length));
  const pods = useAllPods(cluster, namespace);

  const set = (key: string, value: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );

  const shown = useMemo(() => {
    const items = pods.data?.items ?? [];
    if (!q) return items;
    return items.filter((p) => p.name.toLowerCase().includes(q) || p.namespace.toLowerCase().includes(q) || (p.node ?? '').toLowerCase().includes(q) || p.status.toLowerCase().includes(q));
  }, [pods.data, q]);

  const counts = useMemo(() => {
    const c = { critical: 0, warning: 0, ok: 0, neutral: 0 };
    for (const p of shown) c[p.health]++;
    return c;
  }, [shown]);

  if (clusters.data && !clusters.data.clusters.length) {
    return (
      <K8sHeader view="map">
        <K8sEmptyState />
      </K8sHeader>
    );
  }

  const list = clusters.data?.clusters ?? [];
  return (
    <K8sHeader view="map">
      <Card className="p-4">
        <div className="mb-4 flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {list.length > 1 && <ClusterSelect clusters={list} value={cluster} onChange={setCluster} />}
            <Select
              inputSize="sm"
              aria-label="Namespace"
              value={namespace ?? ''}
              onChange={(e) => set('namespace', e.target.value || null)}
              placeholder="All namespaces"
              options={(namespaces.data?.namespaces ?? []).map((n) => ({ value: n.name, label: `${n.name} (${n.pods.total})` }))}
              className="w-52"
            />
            <SearchInput
              value={text}
              onChange={(v) => {
                setText(v);
                set('q', v || null);
              }}
              placeholder="Filter pods, nodes, statuses…"
              className="sm:w-64"
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-[11px] text-zinc-500">
              Group by
              <SegmentedControl<PodGroup> size="sm" value={group} onChange={(v) => set('group', v === 'node' ? null : v)} options={GROUPS} />
            </label>
            <label className="flex items-center gap-2 text-[11px] text-zinc-500">
              Color by
              <SegmentedControl<PodFill> size="sm" value={fill} onChange={(v) => set('fill', v === 'status' ? null : v)} options={FILL_OPTIONS} />
            </label>
          </div>
        </div>
        {pods.error && !pods.data ? (
          <ErrorState error={pods.error} onRetry={() => void pods.refetch()} />
        ) : !pods.data ? (
          <LoadingState label="Loading pods…" />
        ) : shown.length === 0 ? (
          <EmptyState icon={q ? <SearchX /> : <Hexagon />} title={q ? 'No pods match' : 'No pods'} description={q ? 'Try a different filter.' : 'No running or recent pods in this selection.'} compact />
        ) : (
          <>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <p className="text-[12px] text-zinc-400">
                <span className="tabular font-medium text-zinc-200">{shown.length.toLocaleString()}</span> pods
                {counts.critical > 0 && <span className="ml-2 text-rose-300">{counts.critical} critical</span>}
                {counts.warning > 0 && <span className="ml-2 text-amber-300">{counts.warning} warning</span>}
                {pods.data.truncated && <span className="ml-2 text-zinc-500">(first {pods.data.items.length.toLocaleString()} of {pods.data.total.toLocaleString()}: pick a namespace)</span>}
              </p>
              <MapLegend fill={fill} pods={shown} />
            </div>
            <MapBody pods={shown} group={group} fill={fill} />
          </>
        )}
      </Card>
    </K8sHeader>
  );
}

function MapLegend({ fill, pods }: { fill: PodFill; pods: K8sObject[] }) {
  const [lo, hi] = useMemo<[number, number]>(() => {
    if (fill === 'status') return [0, 1];
    const def = FILLS[fill];
    if (def.range) return def.range;
    const values = pods.map(def.value).filter((v): v is number => v !== null);
    return values.length ? [Math.min(...values), Math.max(...values)] : [0, 0];
  }, [fill, pods]);
  return <Legend fill={fill} lo={lo} hi={hi} />;
}
