import { clsx } from 'clsx';
import { ArrowUpRight, BellPlus, Inbox, Maximize2, Minus, Plus, Server, Users, Waypoints, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { layoutGraph, type GraphLayout } from '@shared/apm';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { SearchInput, SegmentedControl } from '../../components/form';
import { COMPACT_ZOOM, CompactNode, arrowSize, edgeWidth } from '../../components/graph-label';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { ButtonLink, IconButton } from '../../components/ui';
import { inkColor } from '../../lib/colors';
import { formatBytes } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useElementWidth } from '../apm/charts';
import { Label, serviceColor, servicePath, useFillHeight, useParam } from '../apm/util';
import { useDsmFilters, useDsmMap, type MapEdge, type MapNode, type MapResponse } from './api';
import { Insights } from './Insights';
import {
  DsmFiltersBar,
  DsmNav,
  LAG_CRIT_S,
  LAG_WARN_S,
  LAT_CRIT_MS,
  LAT_WARN_MS,
  StatGrid,
  TONE_COLORS,
  TONE_TEXT,
  drainLabel,
  formatLagSeconds,
  formatMessages,
  formatP,
  formatRate,
  lagTone,
  latencyTone,
  queuePath,
  serviceViewPath,
  systemColor,
  systemLabel,
  useDsmLink,
  type Tone,
} from './util';

const NODE_W = 184;
const NODE_H = 56;
const LAYER_GAP = 84;
const PANEL_W = 340;
const GRID_GAP = 12;
const MIN_K = 0.15;
const MAX_K = 2.5;

export type ColorMode = 'lag' | 'latency';

interface Transform {
  x: number;
  y: number;
  k: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const pairKey = (from: string, to: string) => `${from}\u0000${to}`;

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

const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** Colour of an edge: consumer lag on consume edges, or the p95 hop latency (service time / time in queue). */
export function edgeTone(e: MapEdge, mode: ColorMode): Tone {
  if (mode === 'lag') return e.kind === 'consume' ? lagTone(e.lag?.lagSeconds) : 'none';
  return latencyTone(e.latency.p95);
}

const TONE_RANK: Record<Tone, number> = { none: 0, ok: 1, warn: 2, crit: 3 };
const worstTone = (tones: Tone[]) => tones.reduce<Tone>((w, t) => (TONE_RANK[t] > TONE_RANK[w] ? t : w), 'none');

export default function DataStreamsMap() {
  useDocumentTitle('Data streams');
  const range = useTimeRange('1h');
  const link = useDsmLink();
  const [env, setEnv] = useParam('env');
  const [system, setSystem] = useParam('system');
  const [, setService] = useParam('service');
  const filters = useDsmFilters({ from: range.from, to: range.to });
  const q = useDsmMap({ from: range.from, to: range.to, env, system });

  return (
    <>
      <PageHeader
        title="Data streams"
        description="Producers, queues and consumers derived from your messaging spans, with end-to-end latency and consumer lag on every hop."
        actions={<TimeRangePicker value={range} />}
      />
      <DsmNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <DsmFiltersBar filters={filters.data} env={env} setEnv={setEnv} system={system} setSystem={setSystem} service="" setService={setService} />
      </div>
      {q.isLoading ? (
        <LoadingState label="Building the pathway map…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data.nodes.length ? (
        <EmptyState
          icon={<Waypoints />}
          title="No data streams in this time range"
          description="Opsvorn draws this map from the produce and consume spans your Kafka, RabbitMQ, SQS and other messaging clients already emit. Send traces (OpenTelemetry or Datadog) or Datadog DSM pipeline stats to get started."
          action={
            <ButtonLink to={link('/data-streams/setup')} size="sm">
              Set up Data Streams
            </ButtonLink>
          }
        />
      ) : (
        <>
          <Insights data={q.data} />
          <StreamMap data={q.data} />
        </>
      )}
    </>
  );
}

/** The interactive pathway map (services, queues and consumer groups), shared by the map page and the service view. */
export function StreamMap({ data, fixedHeight, focus }: { data: MapResponse; fixedHeight?: number; focus?: string }) {
  const link = useDsmLink();
  const [selected, setSelected] = useParam('node');
  const [mode, setMode] = useParam('color', 'lag') as [ColorMode, (v: string | null) => void];
  const [hover, setHover] = useState<string | null>(null);
  const [hoverPair, setHoverPair] = useState<string | null>(null);
  const [find, setFind] = useState('');
  const [wrapRef, width] = useElementWidth<HTMLDivElement>();
  const [fillRef, fillHeight] = useFillHeight([], 460);
  const height = fixedHeight ?? fillHeight;
  const svgRef = useRef<SVGSVGElement>(null);
  const [t, setT] = useState<Transform>({ x: 0, y: 0, k: 1 });
  const tRef = useRef(t);
  tRef.current = t;
  const drag = useRef<{ x0: number; y0: number; t0: Transform; moved: boolean; node: string | null } | null>(null);

  const nodes = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data]);
  const pairs = useMemo(() => {
    const m = new Map<string, MapEdge[]>();
    for (const e of data.edges) {
      const k = pairKey(e.from, e.to);
      const list = m.get(k);
      if (list) list.push(e);
      else m.set(k, [e]);
    }
    return m;
  }, [data]);
  const layout: GraphLayout = useMemo(
    () =>
      layoutGraph(
        data.nodes.map((n) => n.id),
        data.edges.map((e) => ({ source: e.from, target: e.to })),
        { nodeWidth: NODE_W, nodeHeight: NODE_H, layerGap: LAYER_GAP, nodeGap: 24 },
      ),
    [data],
  );
  const maxRate = Math.max(1e-9, ...data.edges.map((e) => e.rate));
  const sel = selected && nodes.has(selected) ? selected : null;
  const active = sel ?? hover;
  const neighbourhood = useMemo(() => {
    if (!active) return null;
    const set = new Set([active]);
    for (const e of data.edges) {
      if (e.from === active) set.add(e.to);
      if (e.to === active) set.add(e.from);
    }
    return set;
  }, [active, data]);

  const viewW = Math.max(200, width || 900);
  const PAD_X = 24;
  const PAD_TOP = 56;
  const PAD_BOTTOM = 56;
  const fitScale = (w: number) =>
    clamp(Math.min((w - PAD_X * 2) / Math.max(1, layout.width), (height - PAD_TOP - PAD_BOTTOM) / Math.max(1, layout.height)), MIN_K, 1.1);
  const fit = () => {
    if (!layout.width || !layout.height) return;
    const k = fitScale(viewW);
    setT({ k, x: (viewW - layout.width * k) / 2, y: PAD_TOP + (height - PAD_TOP - PAD_BOTTOM - layout.height * k) / 2 });
  };
  const centerOn = (id: string, minK = 0.8) => {
    const n = layout.nodes.find((x) => x.id === id);
    if (!n) return;
    const k = Math.max(tRef.current.k, minK);
    const w = Math.max(200, sel ? viewW : viewW - PANEL_W - GRID_GAP);
    setT({ k, x: w / 2 - (n.x + n.width / 2) * k, y: height / 2 - (n.y + n.height / 2) * k });
  };
  const layoutKey = data.nodes.map((n) => n.id).join('\u0000');
  const fitted = useRef('');
  useEffect(() => {
    if (!width) return;
    if (fitted.current === layoutKey) return;
    fitted.current = layoutKey;
    fit();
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
    if (d && !d.moved) setSelected(d.node);
  };

  const needle = find.trim().toLowerCase();
  const matches = needle ? data.nodes.filter((n) => n.label.toLowerCase().includes(needle) || n.id.toLowerCase().includes(needle)) : [];
  const hovered = hoverPair ? pairs.get(hoverPair) : undefined;
  const hoveredLayout = hoverPair ? layout.edges.find((e) => pairKey(e.source, e.target) === hoverPair) : undefined;
  const hoverAt = hoveredLayout ? midpoint(hoveredLayout.points) : null;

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
          aria-label="Data streams map"
        >
          <defs>
            <pattern id="dsm-grid" width={24} height={24} patternUnits="userSpaceOnUse" patternTransform={`translate(${t.x},${t.y}) scale(${t.k})`}>
              <circle cx={1} cy={1} r={1} fill="var(--color-zinc-800)" />
            </pattern>
            {(['ok', 'warn', 'crit', 'none', 'hover'] as const).map((tone) => (
              <marker key={tone} id={`dsm-arrow-${tone}`} viewBox="0 0 10 10" refX={9} refY={5} markerWidth={arrowSize(t.k)} markerHeight={arrowSize(t.k)} markerUnits="userSpaceOnUse" orient="auto">
                <path d="M0,1 L10,5 L0,9 z" fill={tone === 'hover' ? 'var(--color-indigo-300)' : tone === 'none' ? '#71717a' : TONE_COLORS[tone]} />
              </marker>
            ))}
          </defs>
          <rect width="100%" height="100%" fill="url(#dsm-grid)" />
          <g transform={`translate(${t.x},${t.y}) scale(${t.k})`}>
            {layout.edges.map((le) => {
              const key = pairKey(le.source, le.target);
              const list = pairs.get(key);
              if (!list) return null;
              const on = !neighbourhood || ((le.source === active || le.target === active) && neighbourhood.has(le.source) && neighbourhood.has(le.target));
              const tone = worstTone(list.map((e) => edgeTone(e, mode)));
              const rate = list.reduce((s, e) => s + e.rate, 0);
              const w = 1.25 + 3.75 * (Math.log1p(rate) / Math.log1p(maxRate));
              const d = edgePath(le.points);
              const isHover = hoverPair === key;
              const untraced = list.every((e) => !e.service);
              return (
                <g key={key} opacity={on ? 1 : 0.12} onPointerEnter={() => setHoverPair(key)} onPointerLeave={() => setHoverPair((h) => (h === key ? null : h))}>
                  <path d={d} fill="none" stroke="transparent" strokeWidth={Math.max(14, w + 10)} />
                  <path
                    d={d}
                    fill="none"
                    stroke={isHover ? 'var(--color-indigo-300)' : tone === 'none' ? '#71717a' : TONE_COLORS[tone]}
                    strokeOpacity={tone === 'none' || isHover ? 1 : 0.85}
                    strokeWidth={edgeWidth(w, t.k)}
                    strokeDasharray={untraced ? '5 4' : undefined}
                    strokeLinecap="round"
                    markerEnd={`url(#dsm-arrow-${isHover ? 'hover' : tone})`}
                  />
                </g>
              );
            })}
            {layout.nodes.map((ln) => {
              const n = nodes.get(ln.id)!;
              return (
                <NodeShape
                  key={ln.id}
                  node={n}
                  x={ln.x}
                  y={ln.y}
                  zoom={t.k}
                  selected={sel === n.id}
                  focused={focus === n.id}
                  dimmed={Boolean(neighbourhood && !neighbourhood.has(n.id))}
                  highlighted={matches.some((m) => m.id === n.id)}
                  onHover={(h) => setHover(h ? n.id : null)}
                />
              );
            })}
          </g>
        </svg>

        {hovered && hoverAt && <EdgeCard edges={hovered} nodes={nodes} left={hoverAt[0] * t.k + t.x} top={hoverAt[1] * t.k + t.y} width={viewW} height={height} />}

        <div className="absolute top-3 left-3 w-60">
          <SearchInput value={find} onChange={setFind} placeholder="Find a service or queue…" />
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
                  <KindIcon node={m} className="size-3.5 text-zinc-400" />
                  <span className="truncate">{m.label}</span>
                  {m.system && <span className="ml-auto shrink-0 text-[10px] text-zinc-500">{systemLabel(m.system)}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="absolute top-3 right-3 flex items-center gap-2">
          <SegmentedControl
            size="sm"
            value={mode === 'latency' ? 'latency' : 'lag'}
            onChange={(v) => setMode(v)}
            options={[
              { value: 'lag', label: 'Consumer lag' },
              { value: 'latency', label: 'Latency' },
            ]}
          />
          <div className="flex items-center gap-0.5 rounded-md border border-zinc-800 bg-zinc-900/90 p-0.5 backdrop-blur">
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
        </div>
        <Legend mode={mode === 'latency' ? 'latency' : 'lag'} />
      </div>
      {sel && (
        <NodePanel
          node={nodes.get(sel)!}
          edges={data.edges}
          nodes={nodes}
          link={link}
          onSelect={(id) => {
            setSelected(id);
            centerOn(id);
          }}
          onClose={() => setSelected(null)}
        />
      )}
    </div>
  );
}

function KindIcon({ node, className }: { node: Pick<MapNode, 'kind'>; className?: string }) {
  const Icon = node.kind === 'service' ? Server : node.kind === 'queue' ? Inbox : Users;
  return <Icon className={className} />;
}

function NodeShape({
  node,
  x,
  y,
  zoom,
  selected,
  focused,
  dimmed,
  highlighted,
  onHover,
}: {
  node: MapNode;
  x: number;
  y: number;
  zoom: number;
  selected: boolean;
  focused: boolean;
  dimmed: boolean;
  highlighted: boolean;
  onHover: (h: boolean) => void;
}) {
  const Icon = node.kind === 'service' ? Server : node.kind === 'queue' ? Inbox : Users;
  const accent = node.kind === 'service' ? serviceColor(node.label) : systemColor(node.system);
  const lagT = lagTone(node.maxLagSeconds);
  const stroke = selected || focused ? '#818cf8' : highlighted ? 'var(--color-indigo-300)' : node.kind !== 'service' && lagT !== 'none' && lagT !== 'ok' ? TONE_COLORS[lagT] : 'var(--color-zinc-700)';
  const sub =
    node.kind === 'service'
      ? `in ${formatRate(node.inRate)} · out ${formatRate(node.outRate)}`
      : node.kind === 'queue'
        ? node.maxLagSeconds !== null
          ? `${formatRate(node.inRate)} · lag ${formatLagSeconds(node.maxLagSeconds)}`
          : `${formatRate(node.inRate)} in`
        : `lag ${formatLagSeconds(node.maxLagSeconds)} · ${formatMessages(node.lag)} msgs`;
  const title =
    node.kind === 'service'
      ? `${node.label} (service)\nconsumes ${formatRate(node.inRate)} · produces ${formatRate(node.outRate)}${node.errors ? ` · ${formatMessages(node.errors)} errors` : ''}`
      : node.kind === 'queue'
        ? `${node.label} (${systemLabel(node.system ?? '')})\nin ${formatRate(node.inRate)} · out ${formatRate(node.outRate)}${node.maxLagSeconds !== null ? ` · max lag ${formatLagSeconds(node.maxLagSeconds)}` : ''}`
        : `${node.label} (consumer group, not traced)\nlag ${formatLagSeconds(node.maxLagSeconds)} · ${formatMessages(node.lag)} messages`;
  return (
    <g
      transform={`translate(${x},${y})`}
      data-node={node.id}
      opacity={dimmed ? 0.25 : 1}
      className="cursor-pointer"
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      <title>{title}</title>
      {zoom < COMPACT_ZOOM ? (
        <CompactNode
          name={node.label}
          zoom={zoom}
          width={NODE_W}
          height={NODE_H}
          grow={16}
          color={node.kind !== 'service' && lagT !== 'none' ? TONE_COLORS[lagT] : '#71717a'}
          selected={selected || focused}
          highlighted={highlighted}
          dashed={node.kind === 'group'}
          bar={node.kind === 'queue' ? accent : undefined}
          alert={node.errors > 0}
          icon={Icon}
        />
      ) : (
        <>
          <rect
            width={NODE_W}
            height={NODE_H}
            rx={node.kind === 'queue' ? 6 : 10}
            fill={selected ? 'var(--color-indigo-950)' : node.kind === 'queue' ? 'var(--color-zinc-950)' : 'var(--color-zinc-900)'}
            stroke={stroke}
            strokeWidth={selected || highlighted || focused ? 2 : 1}
            strokeDasharray={node.kind === 'group' ? '4 3' : undefined}
          />
          {node.kind === 'queue' && <rect x={0} y={0} width={4} height={NODE_H} rx={2} fill={accent} />}
          <circle cx={28} cy={NODE_H / 2} r={14} fill={accent} fillOpacity={0.14} stroke={accent} strokeWidth={1.5} />
          <Icon x={21} y={NODE_H / 2 - 7} width={14} height={14} color="var(--color-zinc-200)" strokeWidth={2} />
          <text x={52} y={23} fontSize={12.5} fontWeight={600} fill="var(--color-zinc-100)" fontFamily={node.kind === 'service' ? undefined : 'ui-monospace, monospace'}>
            {truncate(node.label, node.kind === 'service' ? 19 : 17)}
          </text>
          <text x={52} y={41} fontSize={10.5} fill={node.kind !== 'service' && lagT !== 'none' && lagT !== 'ok' ? inkColor(TONE_COLORS[lagT]) : 'var(--color-zinc-400)'}>
            {truncate(sub, 26)}
          </text>
          {node.errors > 0 && <circle cx={NODE_W - 10} cy={10} r={4} fill="#fb7185" />}
        </>
      )}
    </g>
  );
}

function EdgeCard({ edges, nodes, left, top, width, height }: { edges: MapEdge[]; nodes: Map<string, MapNode>; left: number; top: number; width: number; height: number }) {
  const first = edges[0]!;
  const from = nodes.get(first.from);
  const to = nodes.get(first.to);
  const cardW = 300;
  const x = clamp(left - cardW / 2, 8, Math.max(8, width - cardW - 8));
  // Below the edge in the top half of the map, above it in the bottom half.
  const above = top > height / 2;
  return (
    <div
      className="pointer-events-none absolute z-10 rounded-lg border border-zinc-700 bg-zinc-950/95 p-3 text-xs shadow-xl shadow-black/50 backdrop-blur"
      style={{ left: x, top: above ? top - 14 : top + 14, width: cardW, transform: above ? 'translateY(-100%)' : undefined }}
    >
      <div className="mb-2 flex items-center gap-1.5 font-medium text-zinc-100">
        <span className="truncate">{from?.label}</span>
        <span className="text-zinc-500">→</span>
        <span className="truncate">{to?.label}</span>
      </div>
      {edges.map((e) => (
        <div key={e.id} className="space-y-1 border-t border-zinc-800/80 pt-2 first:border-0 first:pt-0">
          <div className="text-[11px] text-zinc-500">
            {e.kind === 'produce' ? `${e.service} produces to ${e.topic}` : e.service ? `${e.service} consumes ${e.topic}` : `consumer group ${e.group} (not traced)`}
            {e.group && e.service ? ` · group ${e.group}` : ''} · {systemLabel(e.system)}
          </div>
          <Row k="Throughput" v={formatRate(e.rate)} />
          {e.service && <Row k={e.kind === 'produce' ? 'Time in service (p50 / p95)' : 'Time in queue (p50 / p95)'} v={`${formatP(e.latency, 'p50')} / ${formatP(e.latency)}`} />}
          {e.pathLatency && <Row k="End-to-end p95" v={formatP(e.pathLatency)} />}
          {e.lag && (
            <>
              <Row k="Consumer lag" v={`${formatLagSeconds(e.lag.lagSeconds)} · ${formatMessages(e.lag.lag)} msgs`} tone={TONE_COLORS[lagTone(e.lag.lagSeconds)]} />
              <Row k="Trend · drain" v={`${e.lag.trend.replace('_', ' ')} · ${drainLabel(e.lag)}`} />
            </>
          )}
          {e.payloadAvg !== null && <Row k="Avg payload" v={formatBytes(e.payloadAvg)} />}
          {e.errors > 0 && <Row k="Errors" v={formatMessages(e.errors)} tone="var(--color-rose-300)" />}
          {e.unlinked > 0 && <Row k="No upstream context" v={formatMessages(e.unlinked)} tone="var(--color-amber-300)" />}
        </div>
      ))}
    </div>
  );
}

function Row({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-zinc-400">{k}</span>
      <span className="tabular font-medium text-zinc-100" style={tone ? { color: inkColor(tone) } : undefined}>
        {v}
      </span>
    </div>
  );
}

function Legend({ mode }: { mode: ColorMode }) {
  const items: Array<[string, string]> =
    mode === 'lag'
      ? [
          [TONE_COLORS.ok, `< ${formatLagSeconds(LAG_WARN_S)}`],
          [TONE_COLORS.warn, `${formatLagSeconds(LAG_WARN_S)}–${formatLagSeconds(LAG_CRIT_S)}`],
          [TONE_COLORS.crit, `≥ ${formatLagSeconds(LAG_CRIT_S)}`],
          ['#71717a', 'produce / no lag data'],
        ]
      : [
          [TONE_COLORS.ok, `p95 < ${LAT_WARN_MS / 1000}s`],
          [TONE_COLORS.warn, `${LAT_WARN_MS / 1000}–${LAT_CRIT_MS / 1000}s`],
          [TONE_COLORS.crit, `≥ ${LAT_CRIT_MS / 1000}s`],
        ];
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-zinc-800 bg-zinc-900/90 px-3 py-2 text-[11px] text-zinc-400 backdrop-blur">
      <span className="font-medium tracking-wide text-zinc-500 uppercase">{mode === 'lag' ? 'Consumer lag' : 'Hop latency'}</span>
      {items.map(([c, l]) => (
        <span key={l} className="inline-flex items-center gap-1.5">
          <span className="h-0.5 w-4 rounded" style={{ background: c }} />
          {l}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <Server className="size-3" /> service
      </span>
      <span className="inline-flex items-center gap-1.5">
        <Inbox className="size-3" /> queue / topic
      </span>
      <span className="inline-flex items-center gap-1.5">
        <Users className="size-3" /> consumer group (not traced)
      </span>
      <span>width = throughput</span>
    </div>
  );
}

function NodePanel({
  node,
  nodes,
  edges,
  link,
  onSelect,
  onClose,
}: {
  node: MapNode;
  nodes: Map<string, MapNode>;
  edges: MapEdge[];
  link: ReturnType<typeof useDsmLink>;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const out = edges.filter((e) => e.from === node.id).sort((a, b) => b.rate - a.rate);
  const inc = edges.filter((e) => e.to === node.id).sort((a, b) => b.rate - a.rate);
  const queueOf = (id: string) => {
    const n = nodes.get(id);
    return n?.system ? { system: n.system, topic: id.slice(`q:${n.system}/`.length) } : null;
  };
  const q = node.kind === 'queue' ? queueOf(node.id) : null;
  const groupQueue = node.kind === 'group' ? inc[0] : undefined;
  const stats: Array<[string, string, string?]> =
    node.kind === 'service'
      ? [
          ['Consumes', formatRate(node.inRate)],
          ['Produces', formatRate(node.outRate)],
          ['Errors', formatMessages(node.errors), node.errors ? 'text-rose-300' : undefined],
        ]
      : [
          ['In', formatRate(node.inRate)],
          ['Out', formatRate(node.outRate)],
          ['Max lag', formatLagSeconds(node.maxLagSeconds), node.maxLagSeconds !== null ? TONE_TEXT[lagTone(node.maxLagSeconds)] : undefined],
        ];
  return (
    <aside className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/40">
      <div className="flex items-start gap-3 border-b border-zinc-800 p-4">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300">
          <KindIcon node={node} className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-zinc-50" title={node.label}>
            {node.label}
          </div>
          <div className="mt-0.5 text-xs text-zinc-500">
            {node.kind === 'service' ? 'Service' : node.kind === 'queue' ? `${systemLabel(node.system ?? '')} queue` : `Consumer group on ${systemLabel(node.system ?? '')} (from offsets or lag metrics)`}
          </div>
        </div>
        <IconButton label="Close" size="sm" onClick={onClose}>
          <X />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
        <StatGrid items={stats} />
        <div className="flex flex-wrap gap-2">
          {node.kind === 'service' && (
            <>
              <ButtonLink to={link(serviceViewPath(node.label))} size="xs" icon={<ArrowUpRight />}>
                Service streams
              </ButtonLink>
              <ButtonLink to={link(servicePath(node.label))} size="xs" icon={<ArrowUpRight />}>
                APM service
              </ButtonLink>
              <ButtonLink to={link('/data-streams/pathways', { service: node.label })} size="xs" icon={<Waypoints />}>
                Pathways
              </ButtonLink>
            </>
          )}
          {q && (
            <>
              <ButtonLink to={link(queuePath(q.system, q.topic))} size="xs" icon={<ArrowUpRight />}>
                Queue details
              </ButtonLink>
              <ButtonLink to={link('/data-streams/monitors', { new: 'lag_seconds', system: q.system, topic: q.topic })} size="xs" icon={<BellPlus />}>
                Monitor lag
              </ButtonLink>
            </>
          )}
          {groupQueue && (
            <ButtonLink to={link(queuePath(groupQueue.system, groupQueue.topic))} size="xs" icon={<ArrowUpRight />}>
              Queue details
            </ButtonLink>
          )}
        </div>
        {node.kind === 'service' ? (
          <>
            <EdgeList title="Produces to" edges={out} other={(e) => e.to} nodes={nodes} onSelect={onSelect} />
            <EdgeList title="Consumes from" edges={inc} other={(e) => e.from} nodes={nodes} onSelect={onSelect} />
          </>
        ) : (
          <>
            <EdgeList title="Producers" edges={inc} other={(e) => e.from} nodes={nodes} onSelect={onSelect} />
            <EdgeList title="Consumers" edges={out} other={(e) => e.to} nodes={nodes} onSelect={onSelect} />
          </>
        )}
      </div>
    </aside>
  );
}

function EdgeList({
  title,
  edges,
  other,
  nodes,
  onSelect,
}: {
  title: string;
  edges: MapEdge[];
  other: (e: MapEdge) => string;
  nodes: Map<string, MapNode>;
  onSelect: (id: string) => void;
}) {
  return (
    <div>
      <Label className="mb-1.5 flex items-center justify-between">
        <span>
          {title} ({edges.length})
        </span>
        <span className="normal-case">rate · p95 · lag</span>
      </Label>
      {edges.length ? (
        edges.map((e) => {
          const id = other(e);
          const n = nodes.get(id);
          return (
            <button
              key={e.id}
              type="button"
              className="grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto_auto_auto] items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-zinc-800/60"
              onClick={() => onSelect(id)}
              title={e.group ? `group ${e.group}` : undefined}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-zinc-200">
                {n && <KindIcon node={n} className="size-3.5 shrink-0 text-zinc-400" />}
                <span className="truncate">{n?.label ?? id}</span>
              </span>
              <span className="tabular text-right text-[11px] text-zinc-400">{formatRate(e.rate)}</span>
              <span className="tabular w-12 text-right text-[11px] text-zinc-400">{formatP(e.latency)}</span>
              <span className="w-14 text-right text-[11px]">{e.lag ? <TrendDot lag={e.lag.lagSeconds} /> : <span className="text-zinc-600">—</span>}</span>
            </button>
          );
        })
      ) : (
        <p className="px-2 text-xs text-zinc-600">None in this time range.</p>
      )}
    </div>
  );
}

function TrendDot({ lag }: { lag: number | null }) {
  const tone = lagTone(lag);
  return (
    <span className="tabular inline-flex items-center gap-1" style={{ color: tone === 'none' ? 'var(--color-zinc-500)' : inkColor(TONE_COLORS[tone]) }}>
      {formatLagSeconds(lag)}
    </span>
  );
}
