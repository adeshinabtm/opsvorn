import { clsx } from 'clsx';
import { ArrowLeft, ArrowRight, Maximize2, Minus, Network, Plus, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { layoutGraph, type GraphLayout } from '@shared/apm';
import type { NetworkMapNode, NetworkMapResponse } from '@shared/network';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { SearchInput, SegmentedControl, Select } from '../../components/form';
import { COMPACT_ZOOM, CompactNode, edgeWidth } from '../../components/graph-label';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, ButtonLink, IconButton } from '../../components/ui';
import { inkColor } from '../../lib/colors';
import { formatBytes } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useNetworkMap } from './api';
import { DIRECTION_LABELS } from './Flows';
import { ENDPOINT_KIND_LABELS, flowsHref, formatBps, kindIcon, Label, NetworkNav, useElementWidth, useFillHeight, useRangeQuery } from './parts';

type Level = NetworkMapResponse['level'];

const NODE_W = 200;
const NODE_H = 56;
const LAYER_GAP = 64;
const PANEL_W = 340;
const GRID_GAP = 12;
const MIN_K = 0.12;
const MAX_K = 2.5;

const LEVELS: { value: Level; label: string }[] = [
  { value: 'service', label: 'Services' },
  { value: 'host', label: 'Hosts' },
  { value: 'ip', label: 'Addresses' },
];

/** Node colours by kind. */
const KIND_COLORS: Record<string, string> = {
  service: '#a78bfa',
  host: '#38bdf8',
  pod: '#34d399',
  vm: '#2dd4bf',
  device: '#fb923c',
  network: '#fbbf24',
  custom: '#f472b6',
  external: '#71717a',
  internal: '#a1a1aa',
  other: '#a1a1aa',
};

const kindColor = (k: string) => KIND_COLORS[k] ?? KIND_COLORS.other!;

interface Transform {
  x: number;
  y: number;
  k: number;
}

/** Both directions of a pair of nodes, oriented from the side that sent less (usually the client). */
interface Link2 {
  key: string;
  source: string;
  target: string;
  /** Bytes source → target and target → source. */
  forward: number;
  backward: number;
  bps: number;
  ports: number[];
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const pairKey = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
const truncate = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function mergeEdges(data: NetworkMapResponse): Link2[] {
  const pairs = new Map<string, { a: string; b: string; ab: number; ba: number; bps: number; ports: Set<number> }>();
  for (const e of data.edges) {
    const key = pairKey(e.source, e.target);
    const [a, b] = e.source < e.target ? [e.source, e.target] : [e.target, e.source];
    let p = pairs.get(key);
    if (!p) pairs.set(key, (p = { a, b, ab: 0, ba: 0, bps: 0, ports: new Set() }));
    if (e.source === a) p.ab += e.bytes;
    else p.ba += e.bytes;
    p.bps += e.bps;
    for (const port of e.ports) p.ports.add(port);
  }
  return [...pairs.entries()].map(([key, p]) => {
    const flip = p.ab > p.ba;
    return {
      key,
      source: flip ? p.b : p.a,
      target: flip ? p.a : p.b,
      forward: flip ? p.ba : p.ab,
      backward: flip ? p.ab : p.ba,
      bps: p.bps,
      ports: [...p.ports].sort((x, y) => x - y),
    };
  });
}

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

/**
 * layoutGraph nudges every layer towards its neighbours, so long chains drift into a tall diagonal with
 * empty corners. Slide each layer (nodes and edge bends alike) into the band of the tallest layer: order
 * and crossings are unchanged, and the map gets no taller than its busiest layer.
 */
function compactLayers(layout: GraphLayout): GraphLayout {
  if (!layout.nodes.length) return layout;
  const layerOf = (x: number) => Math.floor((x + 0.5) / (NODE_W + LAYER_GAP));
  const spans = new Map<number, [number, number]>();
  const add = (l: number, top: number, bottom: number) => {
    const s = spans.get(l);
    spans.set(l, s ? [Math.min(s[0], top), Math.max(s[1], bottom)] : [top, bottom]);
  };
  for (const n of layout.nodes) add(n.layer, n.y, n.y + n.height);
  for (const e of layout.edges) for (const [x, y] of e.points.slice(1, -1)) add(layerOf(x), y - 4, y + 4);
  let band: [number, number] = [0, 0];
  for (const s of spans.values()) if (s[1] - s[0] > band[1] - band[0]) band = s;
  const shift = new Map<number, number>();
  for (const [l, [top, bottom]] of spans) shift.set(l, (top < band[0] ? band[0] - top : bottom > band[1] ? band[1] - bottom : 0) - band[0]);
  const dy = (layer: number) => shift.get(layer) ?? -band[0];
  return {
    width: layout.width,
    height: band[1] - band[0],
    nodes: layout.nodes.map((n) => ({ ...n, y: n.y + dy(n.layer) })),
    edges: layout.edges.map((e) => ({ ...e, points: e.points.map(([x, y]): [number, number] => [x, y + dy(layerOf(x))]) })),
  };
}

function midpoint(points: Array<[number, number]>): [number, number] {
  if (points.length < 2) return points[0] ?? [0, 0];
  const i = Math.floor((points.length - 1) / 2);
  const a = points[i]!;
  const b = points[i + 1]!;
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

export default function NetworkMap() {
  useDocumentTitle('Network map');
  const range = useTimeRange('1h');
  const [params, setParams] = useSearchParams();
  const lv = params.get('level');
  const level: Level = lv === 'host' || lv === 'ip' ? lv : 'service';
  const limit = Number(params.get('limit')) || 60;
  const direction = params.get('direction') ?? '';
  const set = (k: string, v: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v) next.set(k, v);
        else next.delete(k);
        if (k !== 'node') next.delete('node');
        return next;
      },
      { replace: true },
    );
  const filters = useMemo(() => (direction in DIRECTION_LABELS ? { direction: direction as keyof typeof DIRECTION_LABELS } : {}), [direction]);
  const q = useNetworkMap(range, level, filters, limit);
  const seconds = (range.to - range.from) / 1000;

  return (
    <>
      <PageHeader
        icon={<Network />}
        title="Network map"
        description="Traffic between services, hosts or addresses from flow records. Edge width shows the rate; click a node to see its connections."
        actions={<TimeRangePicker value={range} />}
      />
      <NetworkNav />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SegmentedControl value={level} onChange={(v) => set('level', v === 'service' ? null : v)} options={LEVELS} />
        <Select
          aria-label="Direction"
          value={direction}
          onChange={(e) => set('direction', e.target.value || null)}
          options={[{ value: '', label: 'All traffic' }, ...Object.entries(DIRECTION_LABELS).map(([value, m]) => ({ value, label: m.label }))]}
          className="w-32"
        />
        <Select
          aria-label="Connections shown"
          value={String(limit)}
          onChange={(e) => set('limit', e.target.value === '60' ? null : e.target.value)}
          options={[30, 60, 120, 250].map((n) => ({ value: String(n), label: `Top ${n} links` }))}
          className="w-36"
        />
      </div>
      {q.isLoading ? (
        <LoadingState label="Building the network map…" />
      ) : q.error || !q.data ? (
        <ErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : !q.data.nodes.length ? (
        <EmptyState
          icon={<Network />}
          title="No traffic in this time range"
          description="The map draws itself from flow records. Send NetFlow, IPFIX or sFlow to the collectors and label address ranges with services to see who talks to whom."
          action={
            <ButtonLink to="/network/settings" size="sm">
              Collector settings
            </ButtonLink>
          }
        />
      ) : (
        <MapCanvas data={q.data} seconds={seconds} selectedId={params.get('node')} onSelect={(id) => set('node', id)} />
      )}
    </>
  );
}

function MapCanvas({ data, seconds, selectedId, onSelect }: { data: NetworkMapResponse; seconds: number; selectedId: string | null; onSelect: (id: string | null) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const [hoverEdge, setHoverEdge] = useState<string | null>(null);
  const [find, setFind] = useState('');
  const [wrapRef, width] = useElementWidth<HTMLDivElement>();
  const [fillRef, height] = useFillHeight([], 480);
  const svgRef = useRef<SVGSVGElement>(null);
  const [t, setT] = useState<Transform>({ x: 0, y: 0, k: 1 });
  const tRef = useRef(t);
  tRef.current = t;
  const drag = useRef<{ x0: number; y0: number; t0: Transform; moved: boolean; node: string | null } | null>(null);

  const nodes = useMemo(() => new Map(data.nodes.map((n) => [n.id, n])), [data]);
  const links = useMemo(() => mergeEdges(data), [data]);
  const linkByKey = useMemo(() => new Map(links.map((l) => [l.key, l])), [links]);
  const layout: GraphLayout = useMemo(
    () => compactLayers(layoutGraph(data.nodes.map((n) => n.id), links, { nodeWidth: NODE_W, nodeHeight: NODE_H, layerGap: LAYER_GAP, nodeGap: 18 })),
    [data, links],
  );
  const maxBps = Math.max(1e-9, ...links.map((l) => l.bps));
  const sel = selectedId && nodes.has(selectedId) ? selectedId : null;
  const focus = sel ?? hover;
  const neighbourhood = useMemo(() => {
    if (!focus) return null;
    const s = new Set([focus]);
    for (const l of links) {
      if (l.source === focus) s.add(l.target);
      if (l.target === focus) s.add(l.source);
    }
    return s;
  }, [focus, links]);

  const viewW = Math.max(200, width || 900);
  const PAD_X = 24;
  const PAD_TOP = 60;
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
  const layoutKey = `${data.level}:${data.nodes.map((n) => n.id).join('\u0000')}`;
  const fitted = useRef('');
  useEffect(() => {
    if (!width) return;
    if (fitted.current === layoutKey) return;
    fitted.current = layoutKey;
    fit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    if (d && !d.moved) onSelect(d.node);
  };

  const needle = find.trim().toLowerCase();
  const matches = needle ? data.nodes.filter((n) => n.id.toLowerCase().includes(needle) || n.label.toLowerCase().includes(needle)) : [];
  const hovered = hoverEdge ? linkByKey.get(hoverEdge) : undefined;
  const hoveredLayout = hoverEdge ? layout.edges.find((e) => pairKey(e.source, e.target) === hoverEdge) : undefined;
  const kinds = [...new Set(data.nodes.map((n) => n.kind))];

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
          aria-label="Network map"
        >
          <defs>
            <pattern id="net-map-grid" width={24} height={24} patternUnits="userSpaceOnUse" patternTransform={`translate(${t.x},${t.y}) scale(${t.k})`}>
              <circle cx={1} cy={1} r={1} fill="var(--color-zinc-800)" />
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#net-map-grid)" />
          <g transform={`translate(${t.x},${t.y}) scale(${t.k})`}>
            {layout.edges.map((le) => {
              const key = pairKey(le.source, le.target);
              const l = linkByKey.get(key);
              if (!l) return null;
              const active = !neighbourhood || ((l.source === focus || l.target === focus) && neighbourhood.has(l.source) && neighbourhood.has(l.target));
              const w = 1.25 + 6 * (Math.log1p(l.bps) / Math.log1p(maxBps));
              const d = edgePath(le.points);
              const hot = hoverEdge === key || (sel !== null && active && neighbourhood !== null);
              return (
                <g key={key} opacity={active ? 1 : 0.1} onPointerEnter={() => setHoverEdge(key)} onPointerLeave={() => setHoverEdge((h) => (h === key ? null : h))}>
                  <path d={d} fill="none" stroke="transparent" strokeWidth={Math.max(12, w + 8)} />
                  <path d={d} fill="none" stroke={hoverEdge === key ? 'var(--color-indigo-300)' : hot ? '#818cf8' : '#71717a'} strokeOpacity={hot ? 0.9 : 0.75} strokeWidth={edgeWidth(w, t.k)} strokeLinecap="round" />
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
                  seconds={seconds}
                  selected={sel === n.id}
                  dimmed={Boolean(neighbourhood && !neighbourhood.has(n.id))}
                  highlighted={matches.some((m) => m.id === n.id)}
                  onHover={(h) => setHover(h ? n.id : null)}
                />
              );
            })}
            {hovered && hoveredLayout && <EdgeLabel link={hovered} nodes={nodes} at={midpoint(hoveredLayout.points)} scale={t.k} seconds={seconds} />}
          </g>
        </svg>

        <div className="absolute top-3 left-3 w-64">
          <SearchInput value={find} onChange={setFind} placeholder="Find a node…" />
          {matches.length > 0 && (
            <div className="mt-1 max-h-64 overflow-auto rounded-md border border-zinc-800 bg-zinc-900/95 py-1 shadow-xl shadow-black/40">
              {matches.slice(0, 12).map((m) => {
                const Icon = kindIcon(m.kind === 'other' ? null : m.kind);
                return (
                  <button
                    key={m.id}
                    type="button"
                    className="flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left text-xs text-zinc-200 hover:bg-zinc-800"
                    onClick={() => {
                      onSelect(m.id);
                      centerOn(m.id);
                      setFind('');
                    }}
                  >
                    <Icon className="size-3.5 shrink-0 text-zinc-400" />
                    <span className="truncate">{m.label}</span>
                    {m.label !== m.id && <span className="truncate font-mono text-[10px] text-zinc-500">{m.id}</span>}
                  </button>
                );
              })}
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
        <div className="pointer-events-none absolute bottom-3 left-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md border border-zinc-800 bg-zinc-900/90 px-3 py-2 text-[11px] text-zinc-400 backdrop-blur">
          {kinds.map((k) => (
            <span key={k} className="inline-flex items-center gap-1.5">
              <span className="size-2.5 rounded-full border-2" style={{ borderColor: kindColor(k), background: `${kindColor(k)}29` }} />
              {nodeKindLabel(k, data.level)}
            </span>
          ))}
          <span className="text-zinc-500">Edge width: rate (both directions)</span>
        </div>
      </div>
      {sel && <NodePanel node={nodes.get(sel)!} level={data.level} links={links} nodes={nodes} seconds={seconds} onSelect={(id) => (onSelect(id), centerOn(id))} onClose={() => onSelect(null)} />}
    </div>
  );
}

function nodeKindLabel(kind: string, level: Level): string {
  if (kind === 'service') return 'Service';
  if (kind === 'other') return level === 'service' ? 'Unlabelled addresses' : 'Address';
  if (kind === 'external') return level === 'service' ? 'Internet' : 'External';
  return ENDPOINT_KIND_LABELS[kind as keyof typeof ENDPOINT_KIND_LABELS] ?? kind;
}

function displayLabel(n: NetworkMapNode): string {
  if (n.id === '(external)') return 'Internet';
  if (n.id === '(unlabeled)') return 'Unlabelled addresses';
  return n.label;
}

function MapNode({
  node,
  x,
  y,
  zoom,
  seconds,
  selected,
  dimmed,
  highlighted,
  onHover,
}: {
  node: NetworkMapNode;
  x: number;
  y: number;
  zoom: number;
  seconds: number;
  selected: boolean;
  dimmed: boolean;
  highlighted: boolean;
  onHover: (h: boolean) => void;
}) {
  const color = kindColor(node.kind);
  const Icon = kindIcon(node.kind === 'other' ? null : node.kind);
  const external = node.kind === 'external';
  const label = displayLabel(node);
  const sub = node.label !== node.id ? node.id : node.service && node.service !== node.label ? node.service : null;
  const inBps = (node.bytesIn * 8) / seconds;
  const outBps = (node.bytesOut * 8) / seconds;
  return (
    <g
      transform={`translate(${x},${y})`}
      data-node={node.id}
      opacity={dimmed ? 0.25 : 1}
      className="cursor-pointer"
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      <title>{`${label}${sub ? ` (${sub})` : ''}\nIn ${formatBps(inBps)} · out ${formatBps(outBps)}`}</title>
      {zoom < COMPACT_ZOOM ? (
        <CompactNode name={label} zoom={zoom} width={NODE_W} height={NODE_H} grow={10} color={color} selected={selected} highlighted={highlighted} dashed={external} icon={Icon} />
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
          <rect x={0} y={10} width={3} height={NODE_H - 20} rx={1.5} fill={color} />
          <circle cx={26} cy={NODE_H / 2} r={13} fill={color} fillOpacity={0.14} stroke={color} strokeWidth={1.5} />
          <Icon x={26 - 7} y={NODE_H / 2 - 7} width={14} height={14} color="var(--color-zinc-200)" strokeWidth={2} />
          <text x={48} y={sub ? 22 : 24} fontSize={12.5} fontWeight={600} fill="var(--color-zinc-100)">
            {truncate(label, 21)}
          </text>
          {sub && (
            <text x={48} y={36} fontSize={10} fill="var(--color-zinc-500)" fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace">
              {truncate(sub, 24)}
            </text>
          )}
          <text x={48} y={sub ? 49 : 41} fontSize={10.5} fill="var(--color-zinc-400)">
            <tspan fill="var(--color-zinc-500)">in </tspan>
            <tspan>{formatBps(inBps)}</tspan>
            <tspan fill="var(--color-zinc-600)"> · </tspan>
            <tspan fill="var(--color-zinc-500)">out </tspan>
            <tspan>{formatBps(outBps)}</tspan>
          </text>
        </>
      )}
    </g>
  );
}

function EdgeLabel({ link, nodes, at, scale, seconds }: { link: Link2; nodes: Map<string, NetworkMapNode>; at: [number, number]; scale: number; seconds: number }) {
  const a = displayLabel(nodes.get(link.source)!);
  const b = displayLabel(nodes.get(link.target)!);
  const lines = [
    `${truncate(a, 22)} → ${truncate(b, 22)}  ${formatBps((link.forward * 8) / seconds)}`,
    `${truncate(b, 22)} → ${truncate(a, 22)}  ${formatBps((link.backward * 8) / seconds)}`,
  ];
  if (link.ports.length) lines.push(`ports ${link.ports.slice(0, 6).join(', ')}${link.ports.length > 6 ? ' …' : ''}`);
  const s = 1 / Math.max(scale, 0.6);
  const w = Math.max(...lines.map((l) => l.length)) * 6.2 + 20;
  const h = lines.length * 15 + 10;
  return (
    <g transform={`translate(${at[0]},${at[1]}) scale(${s})`} pointerEvents="none">
      <rect x={-w / 2} y={-h - 8} width={w} height={h} rx={6} fill="var(--color-zinc-950)" stroke="var(--color-zinc-700)" />
      {lines.map((l, i) => (
        <text key={i} x={0} y={-h - 8 + 18 + i * 15} fontSize={11} fill={i === 2 ? 'var(--color-zinc-400)' : 'var(--color-zinc-200)'} textAnchor="middle">
          {l}
        </text>
      ))}
    </g>
  );
}

function NodePanel({
  node,
  level,
  links,
  nodes,
  seconds,
  onSelect,
  onClose,
}: {
  node: NetworkMapNode;
  level: Level;
  links: Link2[];
  nodes: Map<string, NetworkMapNode>;
  seconds: number;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const rq = useRangeQuery();
  const peers = links
    .filter((l) => l.source === node.id || l.target === node.id)
    .map((l) => {
      const out = l.source === node.id;
      return { id: out ? l.target : l.source, sent: out ? l.forward : l.backward, received: out ? l.backward : l.forward, ports: l.ports };
    })
    .sort((a, b) => b.sent + b.received - (a.sent + a.received));
  const Icon = kindIcon(node.kind === 'other' ? null : node.kind);
  const actions: Array<{ to: string; label: string }> =
    level === 'service' && node.id === '(external)'
      ? [
          { to: flowsHref({ direction: 'outbound' }, { range: rq, groupBy: 'dst' }), label: 'Outbound flows' },
          { to: flowsHref({ direction: 'inbound' }, { range: rq, groupBy: 'src' }), label: 'Inbound flows' },
        ]
      : level === 'service' && node.id === '(unlabeled)'
        ? [
            { to: flowsHref({ direction: 'internal' }, { range: rq, groupBy: 'src' }), label: 'Internal flows' },
            { to: '/network/settings#labels', label: 'Label address ranges' },
          ]
        : level === 'service'
          ? [{ to: flowsHref({ service: node.id }, { range: rq, groupBy: 'conversation' }), label: 'Open in flows' }]
          : level === 'ip' || IPV4.test(node.id) || node.id.includes(':')
            ? [{ to: flowsHref({}, { range: rq, ip: node.id, groupBy: 'conversation' }), label: 'Inspect address' }]
            : [{ to: flowsHref({ q: node.id }, { range: rq, groupBy: 'conversation' }), label: 'Open in flows' }];
  return (
    <aside className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/60" style={{ width: PANEL_W }}>
      <div className="flex items-start gap-3 border-b border-zinc-800 px-4 py-3">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-800/60" style={{ color: inkColor(kindColor(node.kind)) }}>
          <Icon className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-zinc-50">{displayLabel(node)}</div>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
            <span>{nodeKindLabel(node.kind, level)}</span>
            {node.label !== node.id && <span className="font-mono">{node.id}</span>}
            {node.service && level !== 'service' && <Badge tone="violet">{node.service}</Badge>}
          </div>
        </div>
        <IconButton label="Close" size="sm" onClick={onClose}>
          <X />
        </IconButton>
      </div>
      <div className="grid grid-cols-2 gap-px border-b border-zinc-800 bg-zinc-800">
        <div className="bg-zinc-900 px-4 py-2.5">
          <Label>Received</Label>
          <div className="tabular mt-0.5 text-sm font-semibold text-zinc-100">{formatBps((node.bytesIn * 8) / seconds)}</div>
          <div className="tabular text-[11px] text-zinc-500">{formatBytes(node.bytesIn)}</div>
        </div>
        <div className="bg-zinc-900 px-4 py-2.5">
          <Label>Sent</Label>
          <div className="tabular mt-0.5 text-sm font-semibold text-zinc-100">{formatBps((node.bytesOut * 8) / seconds)}</div>
          <div className="tabular text-[11px] text-zinc-500">{formatBytes(node.bytesOut)}</div>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="px-4 pt-3 pb-1">
          <Label>Connections ({peers.length})</Label>
        </div>
        <ul className="pb-2">
          {peers.map((p) => {
            const n = nodes.get(p.id);
            const PIcon = kindIcon(n && n.kind !== 'other' ? n.kind : null);
            return (
              <li key={p.id}>
                <button type="button" onClick={() => onSelect(p.id)} className="flex w-full cursor-pointer items-center gap-2.5 px-4 py-2 text-left transition-colors hover:bg-zinc-800/50">
                  <PIcon className="size-3.5 shrink-0" style={{ color: inkColor(kindColor(n?.kind ?? 'other')) }} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-zinc-100">{n ? displayLabel(n) : p.id}</div>
                    <div className="tabular flex items-center gap-1 text-[11px] text-zinc-500">
                      <ArrowRight className="size-3" /> {formatBps((p.sent * 8) / seconds)}
                      <span className="text-zinc-700">·</span>
                      <ArrowLeft className="size-3" /> {formatBps((p.received * 8) / seconds)}
                      {p.ports.length > 0 && (
                        <>
                          <span className="text-zinc-700">·</span>
                          <span className="truncate font-mono">{p.ports.slice(0, 3).join(', ')}</span>
                        </>
                      )}
                    </div>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-zinc-800 px-4 py-3">
        {actions.map((a) => (
          <Link key={a.label} to={a.to} className="inline-flex items-center gap-1 text-xs text-accent-300 hover:text-accent-200">
            {a.label} <ArrowRight className="size-3" />
          </Link>
        ))}
      </div>
    </aside>
  );
}
