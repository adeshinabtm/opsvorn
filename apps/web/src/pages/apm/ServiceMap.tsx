import { clsx } from 'clsx';
import { ArrowUpRight, FileText, ListTree, Maximize2, Minus, Network, Plus, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { layoutGraph, platformService, serviceLabel, type GraphLayout, type ServiceMapEdge, type ServiceMapNode, type ServiceMapResponse } from '@shared/apm';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { SearchInput } from '../../components/form';
import { COMPACT_ZOOM, CompactNode, arrowSize, edgeWidth } from '../../components/graph-label';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { ButtonLink, IconButton } from '../../components/ui';
import { formatCompact } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useServiceMap } from './api';
import { useElementWidth } from './charts';
import {
  ApmNav,
  EnvSelect,
  Label,
  TYPE_LABELS,
  errorRateClass,
  errorRateColor,
  formatDur,
  formatErrorRate,
  formatRps,
  searchQuery,
  servicePath,
  typeIcon,
  useApmLink,
  useFillHeight,
  useParam,
} from './util';

const NODE_W = 196;
const NODE_H = 62;
const LAYER_GAP = 76;
const PANEL_W = 340;
const GRID_GAP = 12;
const MIN_K = 0.15;
const MAX_K = 2.5;

interface Transform {
  x: number;
  y: number;
  k: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const edgeKey = (e: { source: string; target: string }) => `${e.source}\u0000${e.target}`;

/** Smooth path through the layout polyline (horizontal tangents at every point). */
function edgePath(points: Array<[number, number]>): string {
  if (!points.length) return '';
  let d = `M${points[0]![0]},${points[0]![1]}`;
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1]!;
    const [x1, y1] = points[i]!;
    const dx = Math.max(Math.abs(x1 - x0) / 2, 24) * Math.sign(x1 - x0 || 1);
    d += `C${x0 + dx},${y0} ${x1 - dx},${y1} ${x1},${y1}`;
  }
  return d;
}

function midpoint(points: Array<[number, number]>): [number, number] {
  if (points.length < 2) return points[0] ?? [0, 0];
  const i = Math.floor((points.length - 1) / 2);
  const a = points[i]!;
  const b = points[i + 1]!;
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export default function ServiceMap() {
  useDocumentTitle('Service map');
  const range = useTimeRange('1h');
  const [env, setEnv] = useParam('env');
  const q = useServiceMap({ from: range.from, to: range.to, env: env || null });
  // CI runs and robots that call no application would only be loose boxes on the map.
  const map = useMemo(() => {
    if (!q.data) return null;
    const linked = new Set(q.data.edges.flatMap((e) => [e.source, e.target]));
    return { ...q.data, nodes: q.data.nodes.filter((n) => linked.has(n.id) || !platformService(n.id)) };
  }, [q.data]);

  return (
    <>
      <PageHeader
        title="Service map"
        description="Services and the databases, caches, queues and external APIs they call, derived from traces. Node colour shows the error rate, size the throughput."
        actions={
          <>
            <EnvSelect value={env} onChange={setEnv} />
            <TimeRangePicker value={range} />
          </>
        }
        className="mb-4"
      />
      <ApmNav />
      {q.isLoading ? (
        <LoadingState label="Building the service map…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !map?.nodes.length ? (
        <EmptyState
          icon={<Network />}
          title="No services in this time range"
          description="Instrument your applications with OpenTelemetry or an Opsvorn SDK; compatible tracers work too. The map draws itself from the calls between services."
          action={
            <ButtonLink to="/data-sources" size="sm">
              Instrument an application
            </ButtonLink>
          }
        />
      ) : (
        <MapCanvas data={map} />
      )}
    </>
  );
}

function MapCanvas({ data }: { data: ServiceMapResponse }) {
  const [selected, setSelected] = useParam('service');
  const [hover, setHover] = useState<string | null>(null);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const [find, setFind] = useState('');
  const [wrapRef, width] = useElementWidth<HTMLDivElement>();
  const [fillRef, height] = useFillHeight([], 460);
  const svgRef = useRef<SVGSVGElement>(null);
  const [t, setT] = useState<Transform>({ x: 0, y: 0, k: 1 });
  const tRef = useRef(t);
  tRef.current = t;
  const drag = useRef<{ x0: number; y0: number; t0: Transform; moved: boolean; node: string | null } | null>(null);

  const nodes = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data]);
  const layout: GraphLayout = useMemo(
    () => layoutGraph(data.nodes.map((n) => n.id), data.edges, { nodeWidth: NODE_W, nodeHeight: NODE_H, layerGap: LAYER_GAP, nodeGap: 30 }),
    [data],
  );
  const edges = useMemo(() => new Map(data.edges.map((e) => [edgeKey(e), e])), [data]);
  const maxRps = Math.max(1e-9, ...data.nodes.map((n) => n.rps));
  const maxEdgeRps = Math.max(1e-9, ...data.edges.map((e) => e.rps));
  const sel = selected && nodes.has(selected) ? selected : null;
  const focus = sel ?? hover;
  const neighbourhood = useMemo(() => {
    if (!focus) return null;
    const set = new Set([focus]);
    for (const e of data.edges) {
      if (e.source === focus) set.add(e.target);
      if (e.target === focus) set.add(e.source);
    }
    return set;
  }, [focus, data]);

  // `width` is the map cell itself, which already excludes the side panel when one is open.
  const viewW = Math.max(200, width || 900);
  // Room kept clear for the search box (top) and the legend (bottom).
  const PAD_X = 24;
  const PAD_TOP = 60;
  const PAD_BOTTOM = 56;
  const fitScale = (w: number) =>
    clamp(Math.min((w - PAD_X * 2) / Math.max(1, layout.width), (height - PAD_TOP - PAD_BOTTOM) / Math.max(1, layout.height)), MIN_K, 1.15);
  const fit = () => {
    if (!layout.width || !layout.height) return;
    const k = fitScale(viewW);
    setT({ k, x: (viewW - layout.width * k) / 2, y: PAD_TOP + (height - PAD_TOP - PAD_BOTTOM - layout.height * k) / 2 });
  };
  const centerOn = (id: string, minK = 0.8) => {
    const n = layout.nodes.find((x) => x.id === id);
    if (!n) return;
    const k = Math.max(tRef.current.k, minK);
    // Selecting a node opens the side panel, which narrows the map cell.
    const w = Math.max(200, sel ? viewW : viewW - PANEL_W - GRID_GAP);
    setT({ k, x: w / 2 - (n.x + n.width / 2) * k, y: height / 2 - (n.y + n.height / 2) * k });
  };
  const layoutKey = data.nodes.map((n) => n.id).join('\u0000');
  const fitted = useRef('');
  useEffect(() => {
    if (!width) return;
    if (fitted.current === layoutKey) return;
    const first = !fitted.current;
    fitted.current = layoutKey;
    if (first && sel) {
      // Deep link to a service: focus it at a readable zoom instead of fitting everything.
      tRef.current = { ...tRef.current, k: fitScale(viewW) };
      centerOn(sel, 0.85);
    } else fit();
  }, [width, height, layoutKey]);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left;
      const cy = e.clientY - rect.top;
      const cur = tRef.current;
      const k = clamp(cur.k * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), MIN_K, MAX_K);
      setT({ k, x: cx - ((cx - cur.x) * k) / cur.k, y: cy - ((cy - cur.y) * k) / cur.k });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const zoomBy = (f: number) => {
    const cur = tRef.current;
    const k = clamp(cur.k * f, MIN_K, MAX_K);
    const cx = viewW / 2;
    const cy = height / 2;
    setT({ k, x: cx - ((cx - cur.x) * k) / cur.k, y: cy - ((cy - cur.y) * k) / cur.k });
  };

  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    // Pointer capture retargets later events to the svg, so remember the node under the pointer now.
    const node = (e.target as Element).closest('[data-node]')?.getAttribute('data-node') ?? null;
    drag.current = { x0: e.clientX, y0: e.clientY, t0: tRef.current, moved: false, node };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x0;
    const dy = e.clientY - d.y0;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    setT({ ...d.t0, x: d.t0.x + dx, y: d.t0.y + dy });
  };
  const onPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    // A click (not a drag) selects the node under the pointer, or clears the selection.
    if (d && !d.moved) setSelected(d.node);
  };

  const matches = find.trim() ? data.nodes.filter((n) => `${n.id} ${serviceLabel(n.id)}`.toLowerCase().includes(find.trim().toLowerCase())) : [];
  const hoveredEdge = hoverEdge ? edges.get(hoverEdge) : undefined;
  const hoveredLayoutEdge = hoverEdge ? layout.edges.find((e) => edgeKey(e) === hoverEdge) : undefined;

  return (
    <div ref={fillRef} className={clsx('grid gap-3', sel && 'grid-cols-[minmax(0,1fr)_340px]')} style={{ height }}>
      <div ref={wrapRef} className="relative min-h-0 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/40">
        <svg
          ref={svgRef}
          className="block size-full cursor-grab touch-none select-none active:cursor-grabbing"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => (drag.current = null)}
          role="img"
          aria-label="Service map"
        >
          <defs>
            <pattern id="map-grid" width={24} height={24} patternUnits="userSpaceOnUse" patternTransform={`translate(${t.x},${t.y}) scale(${t.k})`}>
              <circle cx={1} cy={1} r={1} fill="var(--color-zinc-800)" />
            </pattern>
            {(['ok', 'warn', 'err', 'dim'] as const).map((tone) => (
              <marker key={tone} id={`map-arrow-${tone}`} viewBox="0 0 10 10" refX={9} refY={5} markerWidth={arrowSize(t.k)} markerHeight={arrowSize(t.k)} markerUnits="userSpaceOnUse" orient="auto">
                <path d="M0,1 L10,5 L0,9 z" fill={tone === 'err' ? '#fb7185' : tone === 'warn' ? '#fbbf24' : tone === 'dim' ? 'var(--color-zinc-700)' : '#71717a'} />
              </marker>
            ))}
          </defs>
          <rect width="100%" height="100%" fill="url(#map-grid)" />
          <g transform={`translate(${t.x},${t.y}) scale(${t.k})`}>
            {layout.edges.map((le) => {
              const key = edgeKey(le);
              const e = edges.get(key);
              if (!e) return null;
              const active = !neighbourhood || (neighbourhood.has(e.source) && neighbourhood.has(e.target) && (e.source === focus || e.target === focus));
              const tone = e.errorRate >= 5 ? 'err' : e.errorRate >= 1 ? 'warn' : 'ok';
              const stroke = tone === 'err' ? '#fb7185' : tone === 'warn' ? '#fbbf24' : '#71717a';
              const w = 1.25 + 3.5 * (Math.log1p(e.rps) / Math.log1p(maxEdgeRps));
              const d = edgePath(le.points);
              return (
                <g key={key} opacity={active ? 1 : 0.12} onPointerEnter={() => setHoverEdge(key)} onPointerLeave={() => setHoverEdge((h) => (h === key ? null : h))}>
                  <path d={d} fill="none" stroke="transparent" strokeWidth={Math.max(12, w + 8)} />
                  <path
                    d={d}
                    fill="none"
                    stroke={hoverEdge === key ? 'var(--color-indigo-300)' : stroke}
                    strokeWidth={edgeWidth(w, t.k)}
                    strokeDasharray={e.mode === 'async' ? '6 5' : undefined}
                    strokeLinecap="round"
                    markerEnd={`url(#map-arrow-${hoverEdge === key ? 'ok' : tone})`}
                  />
                </g>
              );
            })}
            {layout.nodes.map((ln) => {
              const n = nodes.get(ln.id)!;
              return (
                <MapNode
                  key={ln.id}
                  node={n}
                  x={ln.x}
                  y={ln.y}
                  zoom={t.k}
                  maxRps={maxRps}
                  selected={sel === n.id}
                  dimmed={Boolean(neighbourhood && !neighbourhood.has(n.id))}
                  highlighted={matches.some((m) => m.id === n.id)}
                  onHover={(h) => setHover(h ? n.id : null)}
                />
              );
            })}
            {hoveredEdge && hoveredLayoutEdge && <EdgeLabel edge={hoveredEdge} at={midpoint(hoveredLayoutEdge.points)} scale={t.k} />}
          </g>
        </svg>

        <div className="absolute top-3 left-3 w-64">
          <SearchInput value={find} onChange={setFind} placeholder="Find a service…" />
          {matches.length > 0 && (
            <div className="mt-1 max-h-64 overflow-auto rounded-md border border-zinc-800 bg-zinc-900/95 py-1 shadow-xl shadow-black/40">
              {matches.slice(0, 12).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
                  onClick={() => {
                    setSelected(m.id);
                    centerOn(m.id);
                    setFind('');
                  }}
                >
                  <NodeIcon type={m.type} className="size-3.5 text-zinc-400" />
                  <span className="truncate">{serviceLabel(m.id)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="absolute top-3 right-3 flex items-center gap-0.5 rounded-md border border-zinc-800 bg-zinc-900/90 p-0.5 backdrop-blur">
          <IconButton label="Zoom in" size="sm" onClick={() => zoomBy(1.25)}>
            <Plus />
          </IconButton>
          <IconButton label="Zoom out" size="sm" onClick={() => zoomBy(0.8)}>
            <Minus />
          </IconButton>
          <IconButton label="Fit to screen" size="sm" onClick={fit}>
            <Maximize2 />
          </IconButton>
          <span className="tabular w-10 text-center text-[11px] text-zinc-500">{Math.round(t.k * 100)}%</span>
        </div>
        <Legend />
      </div>
      {sel && <NodePanel node={nodes.get(sel)!} edges={data.edges} nodes={nodes} onSelect={(id) => (setSelected(id), centerOn(id))} onClose={() => setSelected(null)} />}
    </div>
  );
}

function NodeIcon({ type, className }: { type: string; className?: string }) {
  const Icon = typeIcon(type);
  return <Icon className={className} />;
}

function MapNode({
  node,
  x,
  y,
  zoom,
  maxRps,
  selected,
  dimmed,
  highlighted,
  onHover,
}: {
  node: ServiceMapNode;
  x: number;
  y: number;
  zoom: number;
  maxRps: number;
  selected: boolean;
  dimmed: boolean;
  highlighted: boolean;
  onHover: (h: boolean) => void;
}) {
  const color = node.requests > 0 ? errorRateColor(node.errorRate) : '#71717a';
  const r = 11 + 9 * (Math.log1p(node.rps) / Math.log1p(maxRps));
  const Icon = typeIcon(node.type);
  const cx = 31;
  const cy = NODE_H / 2;
  const external = node.inferred;
  return (
    <g
      transform={`translate(${x},${y})`}
      data-node={node.id}
      opacity={dimmed ? 0.25 : 1}
      className="cursor-pointer"
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      <title>{`${serviceLabel(node.id)} (${TYPE_LABELS[node.type] ?? node.type})\n${formatRps(node.rps)} · ${formatErrorRate(node.errorRate)} errors · avg ${formatDur(node.avgMs)}`}</title>
      {zoom < COMPACT_ZOOM ? (
        <CompactNode name={serviceLabel(node.id)} zoom={zoom} width={NODE_W} height={NODE_H} grow={22} color={color} selected={selected} highlighted={highlighted} dashed={external} icon={Icon} />
      ) : (
        <>
          <rect
            width={NODE_W}
            height={NODE_H}
            rx={10}
            fill={selected ? 'var(--color-indigo-950)' : 'var(--color-zinc-900)'}
            stroke={selected ? '#818cf8' : highlighted ? 'var(--color-indigo-300)' : 'var(--color-zinc-700)'}
            strokeWidth={selected || highlighted ? 2 : 1}
            strokeDasharray={external ? '4 3' : undefined}
          />
          <circle cx={cx} cy={cy} r={r} fill={color} fillOpacity={0.16} stroke={color} strokeWidth={2} />
          <Icon x={cx - 8} y={cy - 8} width={16} height={16} color="var(--color-zinc-200)" strokeWidth={2} />
          <text x={58} y={25} fontSize={13} fontWeight={600} fill="var(--color-zinc-100)">
            {truncate(serviceLabel(node.id), 20)}
          </text>
          <text x={58} y={44} fontSize={11} fill="var(--color-zinc-400)">
            {node.requests > 0 ? (
              <>
                <tspan>{formatRps(node.rps)}</tspan>
                <tspan fill="var(--color-zinc-600)"> · </tspan>
                <tspan fill={node.errorRate >= 5 ? 'var(--color-rose-300)' : node.errorRate >= 1 ? 'var(--color-amber-300)' : 'var(--color-zinc-400)'}>{formatErrorRate(node.errorRate)}</tspan>
                <tspan fill="var(--color-zinc-600)"> · </tspan>
                <tspan>{formatDur(node.avgMs)}</tspan>
              </>
            ) : (
              <tspan>{TYPE_LABELS[node.type] ?? node.type}</tspan>
            )}
          </text>
        </>
      )}
    </g>
  );
}

function EdgeLabel({ edge, at, scale }: { edge: ServiceMapEdge; at: [number, number]; scale: number }) {
  const text = `${formatRps(edge.rps)} · ${formatErrorRate(edge.errorRate)} err · avg ${formatDur(edge.avgMs)}${edge.mode === 'async' ? ' · async' : ''}`;
  const s = 1 / Math.max(scale, 0.6);
  const w = text.length * 6.1 + 16;
  return (
    <g transform={`translate(${at[0]},${at[1]}) scale(${s})`} pointerEvents="none">
      <rect x={-w / 2} y={-26} width={w} height={20} rx={5} fill="var(--color-zinc-950)" stroke="var(--color-zinc-700)" />
      <text x={0} y={-12} fontSize={11} fill="var(--color-zinc-200)" textAnchor="middle">
        {text}
      </text>
    </g>
  );
}

function Legend() {
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-zinc-800 bg-zinc-900/90 px-3 py-2 text-[11px] text-zinc-400 backdrop-blur">
      <span className="font-medium tracking-wide text-zinc-500 uppercase">Error rate</span>
      {[
        ['#34d399', '< 1%'],
        ['#fbbf24', '1–5%'],
        ['#fb7185', '≥ 5%'],
      ].map(([c, l]) => (
        <span key={l} className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-full border-2" style={{ borderColor: c, background: `${c}29` }} />
          {l}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <svg width="26" height="8" aria-hidden>
          <line x1="0" y1="4" x2="26" y2="4" stroke="#71717a" strokeWidth="2" strokeDasharray="5 4" />
        </svg>
        async (queue)
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="size-3 rounded-[3px] border border-dashed border-zinc-500" />
        not instrumented
      </span>
      <span>size = throughput</span>
    </div>
  );
}

function DepRow({ id, edge, node, onSelect }: { id: string; edge: ServiceMapEdge; node?: ServiceMapNode; onSelect: (id: string) => void }) {
  return (
    <button
      type="button"
      title={`${id}${edge.mode === 'async' ? ' (async)' : ''}`}
      className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-zinc-800/60"
      onClick={() => onSelect(id)}
    >
      <span className="flex min-w-0 items-center gap-1.5 text-zinc-200">
        <NodeIcon type={node?.type ?? 'service'} className="size-3.5 shrink-0 text-zinc-400" />
        <span className="truncate">{serviceLabel(id)}</span>
      </span>
      <span className="tabular text-right text-[11px] text-zinc-400">{formatRps(edge.rps)}</span>
      <span className={clsx('tabular w-10 text-right text-[11px]', errorRateClass(edge.errorRate))}>{formatErrorRate(edge.errorRate)}</span>
      <span className="tabular w-12 text-right text-[11px] text-zinc-400">{formatDur(edge.avgMs)}</span>
    </button>
  );
}

function NodePanel({
  node,
  nodes,
  edges,
  onSelect,
  onClose,
}: {
  node: ServiceMapNode;
  nodes: Map<string, ServiceMapNode>;
  edges: ServiceMapEdge[];
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const link = useApmLink();
  const downstream = edges.filter((e) => e.source === node.id).sort((a, b) => b.rps - a.rps);
  const upstream = edges.filter((e) => e.target === node.id).sort((a, b) => b.rps - a.rps);
  const traces = link('/apm/traces', { q: node.inferred ? searchQuery([['peer.service', node.id]]) : searchQuery([['service', node.id]]), spans: node.inferred ? 'all' : null });
  const stats: Array<[string, string, string?]> = [
    ['Requests', formatCompact(node.requests)],
    ['Throughput', formatRps(node.rps)],
    ['Error rate', formatErrorRate(node.errorRate), errorRateClass(node.errorRate)],
    ['Avg latency', formatDur(node.avgMs)],
    ['p95 latency', formatDur(node.p95)],
    ['Errors', formatCompact(node.errors), node.errors ? 'text-rose-300' : undefined],
  ];
  return (
    <aside className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/40">
      <div className="flex items-start gap-3 border-b border-zinc-800 p-4">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300">
          <NodeIcon type={node.type} className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-zinc-50" title={node.id}>
            {serviceLabel(node.id)}
          </div>
          <div className="mt-0.5 text-xs text-zinc-500">
            {TYPE_LABELS[node.type] ?? node.type}
            {node.inferred && ' · inferred from client spans'}
          </div>
        </div>
        <IconButton label="Close" size="sm" onClick={onClose}>
          <X />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
        <div className="grid grid-cols-3 gap-px overflow-hidden rounded-md border border-zinc-800 bg-zinc-800">
          {stats.map(([label, value, cls]) => (
            <div key={label} className="bg-zinc-950/80 px-2.5 py-2">
              <div className="text-[10px] font-medium tracking-wide text-zinc-500 uppercase">{label}</div>
              <div className={clsx('tabular mt-0.5 text-sm font-medium text-zinc-100', cls)}>{value}</div>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {!node.inferred && (
            <ButtonLink to={link(servicePath(node.id), {}, ['env'])} size="xs" icon={<ArrowUpRight />}>
              Service page
            </ButtonLink>
          )}
          <ButtonLink to={traces} size="xs" icon={<ListTree />}>
            View traces
          </ButtonLink>
          {!node.inferred && (
            <ButtonLink to={`/logs?q=${encodeURIComponent(searchQuery([['service', node.id]]))}`} size="xs" icon={<FileText />}>
              View logs
            </ButtonLink>
          )}
        </div>
        <div>
          <Label className="mb-1.5 flex items-center justify-between">
            <span>Calls ({downstream.length})</span>
            <span className="normal-case">req/s · err · avg</span>
          </Label>
          {downstream.length ? (
            downstream.map((e) => <DepRow key={e.target} id={e.target} edge={e} node={nodes.get(e.target)} onSelect={onSelect} />)
          ) : (
            <p className="px-2 text-xs text-zinc-600">No downstream calls.</p>
          )}
        </div>
        <div>
          <Label className="mb-1.5">Called by ({upstream.length})</Label>
          {upstream.length ? (
            upstream.map((e) => <DepRow key={e.source} id={e.source} edge={e} node={nodes.get(e.source)} onSelect={onSelect} />)
          ) : (
            <p className="px-2 text-xs text-zinc-600">No instrumented callers (an entry point).</p>
          )}
        </div>
      </div>
    </aside>
  );
}
