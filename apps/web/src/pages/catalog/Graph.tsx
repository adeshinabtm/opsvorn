import { clsx } from 'clsx';
import { useMemo } from 'react';
import { useNavigate } from 'react-router';
import { ENTITY_KINDS, RELATION_LABELS, entityPath, type EntityGraph, type GraphEdge, type GraphNode, type RelationType } from '@shared/catalog';
import { useElementWidth } from '../apm/charts';
import { errorRateClass, formatErrorRate, formatRps } from '../apm/util';
import { KindIcon, LEVEL_COLORS } from './parts';

const W = 200;
const H = 56;
const GAP_X = 104;
const GAP_Y = 14;
const PAD = 20;
const ARC_ROOM = 150;
const MIN_SCALE = 0.75;

export type EdgeStyle = 'ok' | 'errors' | 'undeclared' | 'unobserved' | 'relation';

export const EDGE_STYLES: Record<EdgeStyle, { color: string; dash?: string; label: string }> = {
  ok: { color: '#a1a1aa', label: 'Declared and seen in traces' },
  errors: { color: '#fb7185', label: 'Seen in traces with ≥5% errors' },
  undeclared: { color: '#fbbf24', label: 'Seen in traces, not declared' },
  unobserved: { color: '#71717a', dash: '5 4', label: 'Declared, not seen in 24h' },
  relation: { color: '#a78bfa', dash: '2 4', label: 'Part of / provides / consumes API' },
};

export function edgeStyle(e: GraphEdge): EdgeStyle {
  if (e.type !== 'calls' && e.type !== 'dependsOn') return 'relation';
  if (e.observed && (e.errorRate ?? 0) >= 5) return 'errors';
  if (e.observed && !e.declared) return 'undeclared';
  if (!e.observed) return 'unobserved';
  return 'ok';
}

export function edgeLabel(e: GraphEdge): string {
  if (e.type === 'calls') return 'Calls';
  return RELATION_LABELS[e.type as RelationType] ?? e.type;
}

interface Placed {
  node: GraphNode;
  layer: number;
  x: number;
  y: number;
}

interface Point {
  x: number;
  y: number;
}

interface Layout {
  placed: Map<string, Placed>;
  edges: GraphEdge[];
  /** Where edges that skip columns pass through them, left edge of the column and centre line. */
  via: Map<GraphEdge, Point[]>;
  /** Room to the right of each column for arcs between its own nodes. */
  arcRoom: (layer: number) => number;
  width: number;
  height: number;
}

/** Height of the lane a long edge takes through a column it skips. */
const LANE = 8;

/**
 * What to draw. Membership of other systems is noise in a dependency map, so only the root's own
 * "part of" edge stays; a system's map leaves the system out and shows how its members depend on
 * each other.
 */
function visible(graph: EntityGraph): { nodes: GraphNode[]; edges: GraphEdge[]; system: boolean } {
  const system = graph.nodes.find((n) => n.ref === graph.root)?.kind === 'system';
  const touchesRoot = (e: GraphEdge) => e.source === graph.root || e.target === graph.root;
  const edges = graph.edges.filter((e) => (system ? !touchesRoot(e) && e.type !== 'partOf' : e.type !== 'partOf' || touchesRoot(e)));
  const linked = new Set(edges.flatMap((e) => [e.source, e.target]));
  if (!system) return { nodes: graph.nodes.filter((n) => n.ref === graph.root || linked.has(n.ref)), edges, system };
  const members = new Set(graph.edges.filter((e) => e.type === 'partOf' && e.target === graph.root).map((e) => e.source));
  return { nodes: graph.nodes.filter((n) => n.ref !== graph.root && (members.has(n.ref) || linked.has(n.ref))), edges, system };
}

/** Callers to the left of the root, what it depends on (and belongs to) to the right. */
function rootLayers(root: string, nodes: GraphNode[], edges: GraphEdge[]): Map<string, number> {
  const adj = new Map<string, GraphEdge[]>();
  for (const e of edges) {
    adj.set(e.source, [...(adj.get(e.source) ?? []), e]);
    adj.set(e.target, [...(adj.get(e.target) ?? []), e]);
  }
  const layer = new Map<string, number>([[root, 0]]);
  const queue = [root];
  while (queue.length) {
    const ref = queue.shift()!;
    const l = layer.get(ref)!;
    for (const e of adj.get(ref) ?? []) {
      if (e.source === ref && !layer.has(e.target)) {
        layer.set(e.target, l + 1);
        queue.push(e.target);
      } else if (e.target === ref && !layer.has(e.source)) {
        layer.set(e.source, l - 1);
        queue.push(e.source);
      }
    }
  }
  for (const n of nodes) if (!layer.has(n.ref)) layer.set(n.ref, 1);
  return layer;
}

/** Longest-path layers (entry points on the left); cycles stop growing after one pass per node. */
function flowLayers(nodes: GraphNode[], edges: GraphEdge[]): Map<string, number> {
  const layer = new Map(nodes.map((n) => [n.ref, 0]));
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false;
    for (const e of edges) {
      const s = layer.get(e.source);
      const t = layer.get(e.target);
      if (s === undefined || t === undefined || t > s || s + 1 >= nodes.length) continue;
      layer.set(e.target, s + 1);
      changed = true;
    }
    if (!changed) break;
  }
  return layer;
}

/**
 * Layered layout: columns from the layering, a lane in every column a long edge skips (so it never
 * runs behind a node), then barycentre sweeps that keep the ordering with the fewest crossings.
 */
function layout(graph: EntityGraph): Layout {
  const { nodes, edges, system } = visible(graph);
  const layer = system ? flowLayers(nodes, edges) : rootLayers(graph.root, nodes, edges);

  interface Item {
    ref: string;
    node: GraphNode | null;
  }
  const kindOrder = new Map(ENTITY_KINDS.map((k, i) => [k, i]));
  const byLayer = new Map<number, Item[]>();
  const itemLayer = new Map<string, number>();
  const put = (l: number, item: Item) => {
    byLayer.set(l, [...(byLayer.get(l) ?? []), item]);
    itemLayer.set(item.ref, l);
  };
  [...nodes]
    .sort((a, b) => (a.ref === graph.root ? -1 : b.ref === graph.root ? 1 : kindOrder.get(a.kind)! - kindOrder.get(b.kind)! || a.name.localeCompare(b.name)))
    .forEach((n) => put(layer.get(n.ref)!, { ref: n.ref, node: n }));

  // Links join items of neighbouring columns; long edges become a chain of lanes.
  const links: [string, string][] = [];
  const lanes = new Map<GraphEdge, string[]>();
  edges.forEach((e, i) => {
    const s = layer.get(e.source)!;
    const t = layer.get(e.target)!;
    if (t - s === 1) links.push([e.source, e.target]);
    else if (s - t === 1) links.push([e.target, e.source]);
    else if (t - s > 1) {
      const chain: string[] = [];
      for (let l = s + 1; l < t; l++) {
        const ref = `~${i}:${l}`;
        chain.push(ref);
        put(l, { ref, node: null });
      }
      [e.source, ...chain, e.target].forEach((ref, k, all) => k > 0 && links.push([all[k - 1]!, ref]));
      lanes.set(e, chain);
    }
  });

  const layers = [...byLayer.keys()].sort((a, b) => a - b);
  const first = layers[0] ?? 0;
  const pos = new Map<string, number>();
  const reindex = (l: number) => byLayer.get(l)!.forEach((it, i) => pos.set(it.ref, i));
  layers.forEach(reindex);
  const near = new Map<string, string[]>();
  for (const [a, b] of links) {
    near.set(a, [...(near.get(a) ?? []), b]);
    near.set(b, [...(near.get(b) ?? []), a]);
  }
  const sweep = (l: number, toward: number) => {
    const bary = (it: Item) => {
      const refs = (near.get(it.ref) ?? []).filter((r) => itemLayer.get(r) === toward);
      return refs.length ? refs.reduce((a, r) => a + pos.get(r)!, 0) / refs.length : pos.get(it.ref)!;
    };
    const scored = byLayer.get(l)!.map((it) => [it, bary(it)] as const);
    scored.sort((a, b) => a[1] - b[1]);
    byLayer.set(
      l,
      scored.map(([it]) => it),
    );
    reindex(l);
  };
  const crossings = () => {
    let n = 0;
    for (let i = 0; i < links.length; i++)
      for (let j = i + 1; j < links.length; j++) {
        const [a1, b1] = links[i]!;
        const [a2, b2] = links[j]!;
        if (itemLayer.get(a1) === itemLayer.get(a2) && (pos.get(a1)! - pos.get(a2)!) * (pos.get(b1)! - pos.get(b2)!) < 0) n++;
      }
    return n;
  };
  const snapshot = () => new Map(layers.map((l) => [l, [...byLayer.get(l)!]]));
  let best = snapshot();
  let fewest = crossings();
  for (let pass = 0; pass < 6 && fewest > 0; pass++) {
    if (pass % 2 === 0) for (let i = 1; i < layers.length; i++) sweep(layers[i]!, layers[i - 1]!);
    else for (let i = layers.length - 2; i >= 0; i--) sweep(layers[i]!, layers[i + 1]!);
    const n = crossings();
    if (n < fewest) {
      fewest = n;
      best = snapshot();
    }
  }
  for (const [l, items] of best) {
    byLayer.set(l, items);
    reindex(l);
  }

  const last = layers[layers.length - 1] ?? 0;
  const cols = layers.length ? last - first + 1 : 1;
  // Wide maps (two or three hops each way) close up the gaps before they have to shrink.
  const gapX = cols >= 5 ? 72 : cols === 4 ? 88 : GAP_X;
  const heightOf = (items: Item[]) => items.reduce((a, it) => a + (it.node ? H : LANE), 0) + Math.max(items.length - 1, 0) * GAP_Y;
  const innerH = Math.max(...layers.map((l) => heightOf(byLayer.get(l)!)), H);
  const placed = new Map<string, Placed>();
  const lanePoint = new Map<string, Point>();
  for (const l of layers) {
    const col = byLayer.get(l)!;
    const x = PAD + (l - first) * (W + gapX);
    let y = PAD + (innerH - heightOf(col)) / 2;
    for (const it of col) {
      if (it.node) placed.set(it.ref, { node: it.node, layer: l, x, y });
      else lanePoint.set(it.ref, { x, y: y + LANE / 2 });
      y += (it.node ? H : LANE) + GAP_Y;
    }
  }
  const via = new Map([...lanes].map(([e, chain]) => [e, chain.map((ref) => lanePoint.get(ref)!)]));
  // Arcs between nodes of the last column bulge out to the right, with their labels.
  const lastArcs = edges.some((e) => layer.get(e.source) === last && layer.get(e.target) === last);
  return {
    placed,
    edges,
    via,
    arcRoom: (l) => (l === last ? ARC_ROOM : gapX - 16),
    width: PAD * 2 + cols * W + (cols - 1) * gapX + (lastArcs ? ARC_ROOM : 0),
    height: PAD * 2 + innerH + 36,
  };
}

type Anchor = 'start' | 'middle' | 'end';
interface EdgeGeometry {
  d: string;
  label: { x: number; y: number; anchor: Anchor };
}

/** Where each edge leaves and enters its nodes, spread over the side so fans stay readable. */
function ports(edges: GraphEdge[], placed: Map<string, Placed>, via: Map<GraphEdge, Point[]>): Map<GraphEdge, { out: number; in: number }> {
  const side = new Map<string, GraphEdge[]>();
  const add = (key: string, e: GraphEdge) => side.set(key, [...(side.get(key) ?? []), e]);
  for (const e of edges) {
    const s = placed.get(e.source);
    const t = placed.get(e.target);
    if (!s || !t || s.layer === t.layer) continue;
    add(`${e.source}|out`, e);
    add(`${e.target}|in`, e);
  }
  // The other end as seen from this side: the next lane of a long edge, or the node's centre.
  const towards = (e: GraphEdge, outgoing: boolean) => {
    const lanes = via.get(e);
    if (lanes?.length) return outgoing ? lanes[0]!.y : lanes[lanes.length - 1]!.y;
    return placed.get(outgoing ? e.target : e.source)!.y + H / 2;
  };
  const res = new Map<GraphEdge, { out: number; in: number }>();
  for (const e of edges) res.set(e, { out: H / 2, in: H / 2 });
  for (const [key, list] of side) {
    const outgoing = key.endsWith('|out');
    list.sort((a, b) => towards(a, outgoing) - towards(b, outgoing));
    const step = list.length > 1 ? Math.min(14, (H * 0.7) / (list.length - 1)) : 0;
    list.forEach((e, i) => {
      const y = H / 2 + (i - (list.length - 1) / 2) * step;
      const p = res.get(e)!;
      if (outgoing) p.out = y;
      else p.in = y;
    });
  }
  return res;
}

function edgeGeometry(s: Placed, t: Placed, port: { out: number; in: number }, labelNear: 'source' | 'target', lanes: Point[] = [], room = ARC_ROOM): EdgeGeometry {
  if (t.layer > s.layer) {
    const p0: [number, number] = [s.x + W, s.y + port.out];
    const p3: [number, number] = [t.x - 3, t.y + port.in];
    const curve = (a: [number, number], b: [number, number]) => {
      const dx = (b[0] - a[0]) / 2;
      return ` C${a[0] + dx},${a[1]} ${b[0] - dx},${b[1]} ${b[0]},${b[1]}`;
    };
    let d = `M${p0[0]},${p0[1]}`;
    let at = p0;
    for (const lane of lanes) {
      d += `${curve(at, [lane.x, lane.y])} L${lane.x + W},${lane.y}`;
      at = [lane.x + W, lane.y];
    }
    d += curve(at, p3);
    return {
      d,
      label: labelNear === 'target' ? { x: p3[0] - 10, y: p3[1] - 4, anchor: 'end' } : { x: p0[0] + 8, y: p0[1] - 4, anchor: 'start' },
    };
  }
  if (t.layer < s.layer) {
    const p0: [number, number] = [s.x, s.y + H / 2];
    const p3: [number, number] = [t.x + W + 3, t.y + H / 2];
    const c1: [number, number] = [p0[0] - 60, p0[1] + 40];
    const c2: [number, number] = [p3[0] + 60, p3[1] + 40];
    return {
      d: `M${p0[0]},${p0[1]} C${c1[0]},${c1[1]} ${c2[0]},${c2[1]} ${p3[0]},${p3[1]}`,
      label: { x: (p0[0] + 3 * c1[0] + 3 * c2[0] + p3[0]) / 8, y: (p0[1] + 3 * c1[1] + 3 * c2[1] + p3[1]) / 8 - 5, anchor: 'middle' },
    };
  }
  const p0: [number, number] = [s.x + W, s.y + H / 2];
  const p3: [number, number] = [t.x + W + 3, t.y + H / 2];
  const bulge = Math.min(36 + Math.min(Math.abs(t.y - s.y) / 4, 40), room);
  return {
    d: `M${p0[0]},${p0[1]} C${p0[0] + bulge},${p0[1]} ${p3[0] + bulge},${p3[1]} ${p3[0]},${p3[1]}`,
    label: { x: p0[0] + bulge * 0.75 + 6, y: (p0[1] + p3[1]) / 2 + 3, anchor: 'start' },
  };
}

/** Dependency map around one entity (or a system's members): observed calls merged with declared relations. */
export function DependencyGraph({ graph, className }: { graph: EntityGraph; className?: string }) {
  const navigate = useNavigate();
  const { placed, edges, via, arcRoom, width, height } = useMemo(() => layout(graph), [graph]);
  const portOf = useMemo(() => ports(edges, placed, via), [edges, placed, via]);
  const [box, avail] = useElementWidth<HTMLDivElement>();
  // Shrink a little to fit rather than scroll; very wide maps still scroll.
  const scale = avail > 0 && avail < width ? Math.max(MIN_SCALE, avail / width) : 1;
  const degree = useMemo(() => {
    const out = new Map<string, number>();
    const inc = new Map<string, number>();
    for (const e of edges) {
      out.set(e.source, (out.get(e.source) ?? 0) + 1);
      inc.set(e.target, (inc.get(e.target) ?? 0) + 1);
    }
    return { out, inc };
  }, [edges]);
  const labelled = edges.length <= 24;
  return (
    <div ref={box} className={clsx('overflow-auto', className)}>
      <div className="relative mx-auto" style={{ width: width * scale, height: height * scale }}>
        <div className="absolute top-0 left-0 origin-top-left" style={{ width, height, transform: scale < 1 ? `scale(${scale})` : undefined }}>
          <svg width={width} height={height} className="absolute inset-0" aria-hidden>
            <defs>
              {(Object.keys(EDGE_STYLES) as EdgeStyle[]).map((k) => (
                <marker key={k} id={`cat-arrow-${k}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0,0 L10,5 L0,10 z" fill={EDGE_STYLES[k].color} />
                </marker>
              ))}
            </defs>
            {edges.map((e) => {
              const s = placed.get(e.source);
              const t = placed.get(e.target);
              if (!s || !t) return null;
              const style = edgeStyle(e);
              const st = EDGE_STYLES[style];
              // Labels go to the less crowded end: next to each target when one node fans out.
              const near = (degree.inc.get(e.target) ?? 0) <= (degree.out.get(e.source) ?? 0) ? 'target' : 'source';
              const { d, label } = edgeGeometry(s, t, portOf.get(e) ?? { out: H / 2, in: H / 2 }, near, via.get(e), arcRoom(s.layer));
              const text = style === 'relation' ? edgeLabel(e) : e.observed && e.rps !== null ? formatRps(e.rps) : null;
              return (
                <g key={`${e.source}>${e.target}>${e.type}`}>
                  <title>{`${e.source} → ${e.target}: ${edgeLabel(e)}${e.observed ? `, ${formatRps(e.rps)}, ${formatErrorRate(e.errorRate)} errors` : ''}${e.declared ? ' (declared)' : ' (not declared)'}`}</title>
                  <path d={d} fill="none" stroke={st.color} strokeWidth={style === 'relation' ? 1.25 : 1.6} strokeDasharray={st.dash} opacity={0.85} markerEnd={`url(#cat-arrow-${style})`} />
                  {labelled && text && (
                    <text x={label.x} y={label.y} textAnchor={label.anchor} className="fill-zinc-400 text-[10px]" style={{ paintOrder: 'stroke', stroke: 'var(--color-zinc-950)', strokeWidth: 3 }}>
                      {text}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
          {[...placed.values()].map(({ node, x, y }) => {
            const root = node.ref === graph.root;
            const clickable = node.inCatalog && !root;
            return (
              <button
                key={node.ref}
                type="button"
                disabled={!clickable}
                onClick={() => navigate(entityPath(node.kind, node.name, 'dependencies'))}
                title={node.inCatalog ? node.ref : `${node.ref} is not in the catalog yet`}
                className={clsx(
                  'absolute flex flex-col justify-center gap-0.5 rounded-lg border px-2.5 text-left transition-colors',
                  root ? 'border-accent-500/60 bg-accent-500/10 ring-2 ring-accent-500/20' : 'border-zinc-700/80 bg-zinc-900',
                  clickable && 'cursor-pointer hover:border-zinc-500 hover:bg-zinc-800/80',
                  !node.inCatalog && 'border-dashed bg-zinc-950/80',
                )}
                style={{ left: x, top: y, width: W, height: H }}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <KindIcon kind={node.kind} size="sm" />
                  <span className={clsx('min-w-0 flex-1 truncate text-xs font-medium', node.inCatalog ? 'text-zinc-100' : 'text-zinc-400')}>{node.title || node.name}</span>
                  {node.level !== null && <span className="size-2 shrink-0 rounded-full" style={{ background: LEVEL_COLORS[node.level] }} title="Scorecard level" />}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 pl-[26px] text-[10px] text-zinc-500">
                  <span className="truncate">{node.owner ?? (node.inCatalog ? 'Unowned' : 'Not in catalog')}</span>
                  {node.rps !== null && <span className="tabular shrink-0 text-zinc-400">{formatRps(node.rps)}</span>}
                  {node.errorRate !== null && node.errorRate > 0 && <span className={clsx('tabular shrink-0', errorRateClass(node.errorRate))}>{formatErrorRate(node.errorRate)}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function GraphLegend({ className }: { className?: string }) {
  return (
    <div className={clsx('flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-zinc-500', className)}>
      {(Object.keys(EDGE_STYLES) as EdgeStyle[]).map((k) => (
        <span key={k} className="inline-flex items-center gap-1.5">
          <svg width="22" height="6" aria-hidden>
            <line x1="0" y1="3" x2="22" y2="3" stroke={EDGE_STYLES[k].color} strokeWidth="1.8" strokeDasharray={EDGE_STYLES[k].dash} />
          </svg>
          {EDGE_STYLES[k].label}
        </span>
      ))}
      <span className="inline-flex items-center gap-1.5">
        <span className="size-3 rounded border border-dashed border-zinc-600" />
        Not in the catalog
      </span>
    </div>
  );
}
