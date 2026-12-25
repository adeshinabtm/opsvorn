import { clsx } from 'clsx';
import { Maximize2, Minus, Plus } from 'lucide-react';
import { memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import {
  GROUP_LEVEL_LABELS,
  HOST_METRIC_INFO,
  providerLabel,
  resourceTypeInfo,
  type DiagramNote,
  type GroupLevel,
  type HostMetric,
  type LayoutEdge,
  type LayoutGroup,
  type LayoutNode,
  type MapResponse,
  type PlannedResource,
} from '@shared/cloudmap';
import { formatCost } from '@shared/cost';
import { inkColor } from '../../lib/colors';
import { relativeTime } from '../../lib/format';
import { buildModel, searchMatches, type MapModel, type NodeOverlay } from './model';
import {
  ACCENT,
  ACTION_COLORS,
  ACTION_LABELS,
  CATEGORY_COLORS,
  CATEGORY_ICONS,
  EDGE_STYLE,
  formatMetric,
  HEALTH_COLORS,
  HEALTH_LABELS,
  heatColor,
  SEVERITY_COLORS,
  SHIELD,
  shortMoney,
  TypeIcon,
} from './parts';

type Pt = [number, number];
export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CanvasHandle {
  svg(): SVGSVGElement | null;
  /** The drawn content's extent in map coordinates (for exports). */
  bounds(): Bounds;
  fit(): void;
  /** The map point at the centre of the visible area (where new diagram items go). */
  center(): { x: number; y: number };
}

/** Saved-diagram additions drawn on top of the live map (blueprint and service views). */
export interface DiagramLayer {
  positions: Record<string, { x: number; y: number }>;
  hidden: ReadonlySet<string>;
  notes: DiagramNote[];
  planned: PlannedResource[];
  editable: boolean;
  /** A drag ended; x/y are in the item's stored coordinates (an offset from the node for pinned notes). */
  onMove(kind: DragKind, id: string, x: number, y: number): void;
  onNoteClick?(id: string): void;
  onPlannedClick?(id: string): void;
}
export type DragKind = 'node' | 'note' | 'planned';

interface Props {
  map: MapResponse;
  selected: string | null;
  /** Highlights matching nodes and dims the rest. */
  search?: string;
  /** Host map colouring. */
  hostFill?: 'metric' | 'health';
  /** The view is refitted when this changes (undefined: keep the current position). */
  fitKey?: string;
  onSelect(resourceId: string): void;
  onExpand(nodeId: string): void;
  onBackground?(): void;
  diagram?: DiagramLayer;
  handle?: Ref<CanvasHandle>;
  /** Width (px) of a panel floating over the right edge: fitting, centring and the minimap avoid it. */
  inset?: number;
  /** Height (px) of status chips floating along the top edge: fits keep the map's top edge below them. */
  insetTop?: number;
  className?: string;
}

// ---------------------------------------------------------------- geometry

const ISO_X = Math.sqrt(3) / 2;
const iso = (x: number, y: number, z = 0): Pt => [(x - y) * ISO_X, (x + y) / 2 - z];
const r1 = (v: number) => Math.round(v * 10) / 10;
const points = (pts: Pt[]) => pts.map(([x, y]) => `${r1(x)},${r1(y)}`).join(' ');
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const MARGIN = 28;
const ISO_BLOCK = 15;
const NOTE_W = 190;

/** An orthogonal polyline with rounded corners. */
function roundedPath(pts: Pt[], radius = 7): string {
  if (pts.length < 2) return '';
  let d = `M${r1(pts[0]![0])},${r1(pts[0]![1])}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1]!;
    const [x, y] = pts[i]!;
    const [nx, ny] = pts[i + 1]!;
    const d1 = Math.hypot(x - px, y - py);
    const d2 = Math.hypot(nx - x, ny - y);
    const r = Math.min(radius, d1 / 2, d2 / 2);
    if (r < 0.5) {
      d += ` L${r1(x)},${r1(y)}`;
      continue;
    }
    d += ` L${r1(x - ((x - px) / d1) * r)},${r1(y - ((y - py) / d1) * r)} Q${r1(x)},${r1(y)} ${r1(x + ((nx - x) / d2) * r)},${r1(y + ((ny - y) / d2) * r)}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d} L${r1(last[0])},${r1(last[1])}`;
}

/** A simple elbow between two boxes (for nodes moved by hand in a diagram). */
function elbow(a: Bounds, b: Bounds): Pt[] {
  const acx = a.x + a.w / 2;
  const acy = a.y + a.h / 2;
  const bcx = b.x + b.w / 2;
  const bcy = b.y + b.h / 2;
  const sideways = bcx > a.x + a.w + 12 || bcx < a.x - 12;
  if (sideways) {
    const right = bcx >= acx;
    const sx = right ? a.x + a.w : a.x;
    const tx = right ? b.x : b.x + b.w;
    const mx = (sx + tx) / 2;
    return [
      [sx, acy],
      [mx, acy],
      [mx, bcy],
      [tx, bcy],
    ];
  }
  const down = bcy >= acy;
  const sy = down ? a.y + a.h : a.y;
  const ty = down ? b.y : b.y + b.h;
  const my = (sy + ty) / 2;
  return [
    [acx, sy],
    [acx, my],
    [bcx, my],
    [bcx, ty],
  ];
}

/** Truncates text to roughly fit a width (≈ 0.58 em per character). */
function fitText(s: string, px: number, size: number): string {
  const max = Math.max(1, Math.floor(px / (size * 0.58)));
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}
const textW = (s: string, size: number) => s.length * size * 0.58;

function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(v * f));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

const levelName = (level: string) => (level.startsWith('tag:') ? level.slice(4) : (GROUP_LEVEL_LABELS[level as GroupLevel] ?? level));

interface LevelStyle {
  color: string;
  so: number;
  fo: number;
  dash?: string;
}
const LEVEL_STYLE: Record<string, LevelStyle> = {
  account: { color: 'var(--color-zinc-500)', so: 0.45, fo: 0.035 },
  provider: { color: 'var(--color-zinc-500)', so: 0.45, fo: 0.035 },
  region: { color: 'var(--color-zinc-500)', so: 0.3, fo: 0.02, dash: '6 4' },
  zone: { color: 'var(--color-zinc-500)', so: 0.28, fo: 0.02, dash: '3 3' },
  vpc: { color: '#38bdf8', so: 0.5, fo: 0.04 },
  subnet: { color: '#38bdf8', so: 0.32, fo: 0.035, dash: '4 3' },
  cluster: { color: '#2dd4bf', so: 0.5, fo: 0.04 },
  namespace: { color: '#2dd4bf', so: 0.32, fo: 0.035, dash: '4 3' },
  service: { color: '#f472b6', so: 0.45, fo: 0.035 },
  owner: { color: '#a78bfa', so: 0.45, fo: 0.035 },
};
const levelStyle = (level: string): LevelStyle => LEVEL_STYLE[level] ?? { color: 'var(--color-zinc-500)', so: 0.3, fo: 0.025 };


const SVG_STYLE = `
.cm-node{cursor:pointer}
.cm-node:focus{outline:none}
.cm-node:focus-visible .cm-bg{stroke:var(--color-indigo-200);stroke-width:2.5px}
.cm-node:focus-visible .cm-hex{stroke:var(--color-zinc-50);stroke-width:2.5px}
.cm-node:focus-visible .cm-top{stroke:var(--color-zinc-50);stroke-width:2px}
.cm-ghdr{cursor:pointer}
.cm-ghdr:hover .cm-glabel{text-decoration:underline}
`;

// ---------------------------------------------------------------- canvas

export default function MapCanvas({ map, selected, search = '', hostFill = 'metric', fitKey, onSelect, onExpand, onBackground, diagram, handle, inset = 0, insetTop = 0, className }: Props) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '');
  const model = useMemo(() => buildModel(map), [map]);
  const matches = useMemo(() => searchMatches(map, search), [map, search]);
  const view = map.view;
  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const gRef = useRef<SVGGElement>(null);
  const miniViewRef = useRef<SVGRectElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const tf = useRef({ k: 1, x: 0, y: 0 });
  const size = useRef({ w: 0, h: 0 });
  const insetRef = useRef(inset);
  insetRef.current = inset;
  /** The part of the canvas not covered by the floating panel. */
  const visibleW = () => Math.max(120, size.current.w - insetRef.current);
  const topRef = useRef(insetTop);
  topRef.current = insetTop;
  /** Where a fit puts the map's top edge. */
  const topPad = () => Math.max(MARGIN, topRef.current + 12);
  const [lod, setLod] = useState(1);
  const lodRef = useRef(1);
  const [hover, setHover] = useState<{ kind: 'node' | 'group'; id: string } | null>(null);
  const [drag, setDrag] = useState<{ kind: DragKind; id: string; x: number; y: number } | null>(null);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const gesture = useRef<{ mode: 'pan' | DragKind; id: string; sx: number; sy: number; ox: number; oy: number } | null>(null);
  const moved = useRef(false);

  const editable = Boolean(diagram?.editable) && (view === 'blueprint' || view === 'service');
  const hidden = diagram?.hidden;

  /** Node boxes in map coordinates (diagram moves and the node being dragged applied). */
  const boxOf = useCallback(
    (n: LayoutNode): Bounds => {
      const p = drag?.kind === 'node' && drag.id === n.id ? drag : diagram?.positions[n.id];
      return p ? { x: p.x, y: p.y, w: n.w, h: n.h } : { x: n.x, y: n.y, w: n.w, h: n.h };
    },
    [drag, diagram?.positions],
  );

  const nodes = useMemo(() => (hidden?.size ? map.layout.nodes.filter((n) => !hidden.has(n.id)) : map.layout.nodes), [map, hidden]);

  const notePos = useCallback(
    (note: DiagramNote): Pt => {
      if (drag?.kind === 'note' && drag.id === note.id) return [drag.x, drag.y];
      const nodeId = note.resourceId ? model.nodeOfResource.get(note.resourceId) : undefined;
      const n = nodeId ? model.nodeById.get(nodeId) : undefined;
      if (n) {
        const b = boxOf(n);
        return [b.x + note.x, b.y + note.y];
      }
      return [note.x, note.y];
    },
    [drag, model, boxOf],
  );

  const bounds = useMemo((): Bounds => {
    const { width: W, height: H } = map.layout;
    if (view === 'isometric') {
      const c = [iso(0, 0), iso(W, 0), iso(0, H), iso(W, H)];
      const xs = c.map((p) => p[0]);
      const ys = c.map((p) => p[1]);
      const minY = Math.min(...ys) - 70;
      return { x: Math.min(...xs) - 20, y: minY, w: Math.max(...xs) - Math.min(...xs) + 40, h: Math.max(...ys) + 36 - minY };
    }
    let minX = 0;
    let minY = 0;
    let maxX = Math.max(W, 1);
    let maxY = Math.max(H, 1);
    if (diagram) {
      const grow = (x: number, y: number, w: number, h: number) => {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + w);
        maxY = Math.max(maxY, y + h);
      };
      for (const n of nodes) {
        const b = boxOf(n);
        grow(b.x, b.y, b.w, b.h);
      }
      for (const p of diagram.planned) grow(p.x, p.y, 168, 44);
      for (const note of diagram.notes) {
        const [x, y] = notePos(note);
        grow(x, y, NOTE_W, 90);
      }
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }, [map, view, diagram, nodes, boxOf, notePos]);
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;

  // ---------------------------------------------------------------- pan and zoom

  const apply = useCallback(() => {
    const { k, x, y } = tf.current;
    gRef.current?.setAttribute('transform', `translate(${r1(x)} ${r1(y)}) scale(${k})`);
    const mini = miniViewRef.current;
    if (mini) {
      const v = { x: -x / k, y: -y / k, w: Math.max(1, visibleW() / k), h: Math.max(1, size.current.h / k) };
      mini.setAttribute('x', String(v.x));
      mini.setAttribute('y', String(v.y));
      mini.setAttribute('width', String(v.w));
      mini.setAttribute('height', String(v.h));
      // The minimap only covers the map while all of it is in view.
      const b = boundsRef.current;
      const all = b.x >= v.x && b.y >= v.y && b.x + b.w <= v.x + v.w && b.y + b.h <= v.y + v.h;
      mini.ownerSVGElement?.style.setProperty('visibility', all ? 'hidden' : 'visible');
    }
    const next = k < 0.42 ? 0 : 1;
    if (next !== lodRef.current) {
      lodRef.current = next;
      setLod(next);
    }
  }, []);

  const zoomAt = useCallback(
    (factor: number, sx: number, sy: number) => {
      const t = tf.current;
      const k = clamp(t.k * factor, 0.06, 4);
      t.x = sx - ((sx - t.x) * k) / t.k;
      t.y = sy - ((sy - t.y) * k) / t.k;
      t.k = k;
      apply();
    },
    [apply],
  );

  /** Fits the whole map ('all'), or keeps it readable and starts at the top ('readable'). */
  const fit = useCallback(
    (mode: 'all' | 'readable') => {
      const b = boundsRef.current;
      const { h } = size.current;
      if (!size.current.w || !h) return;
      const w = visibleW();
      const top = topPad();
      const fitK = Math.min((w - 2 * MARGIN) / b.w, Math.max(60, h - top - MARGIN) / b.h);
      const maxK = view === 'hostmap' ? 2 : 1.1;
      const readable = mode === 'readable' && view !== 'hostmap' ? 0.72 : 0;
      const k = clamp(Math.max(fitK, readable), 0.06, maxK);
      const t = tf.current;
      t.k = k;
      if (k <= fitK + 1e-6) {
        t.x = (w - b.w * k) / 2 - b.x * k;
        t.y = top + (h - top - MARGIN - b.h * k) / 2 - b.y * k;
      } else if (view === 'isometric') {
        t.x = w / 2;
        t.y = top - b.y * k;
      } else {
        t.x = MARGIN - b.x * k;
        t.y = top - b.y * k;
      }
      apply();
    },
    [apply, view],
  );

  /** World position of a node's centre in the current view. */
  const centreOf = useCallback(
    (n: LayoutNode): Pt => {
      const b = boxOf(n);
      return view === 'isometric' ? iso(b.x + b.w / 2, b.y + b.h / 2) : [b.x + b.w / 2, b.y + b.h / 2];
    },
    [boxOf, view],
  );

  const ensureVisible = useCallback(
    (resourceId: string) => {
      const nodeId = model.nodeOfResource.get(resourceId);
      const n = nodeId ? model.nodeById.get(nodeId) : undefined;
      const g = n ? null : map.layout.groups.find((x) => x.resourceId === resourceId);
      let c: Pt | null = n ? centreOf(n) : null;
      if (!c && g) c = view === 'isometric' ? iso(g.x + 40, g.y + 20) : [g.x + Math.min(g.w / 2, 160), g.y + 20];
      if (!c) return;
      const t = tf.current;
      const sx = c[0] * t.k + t.x;
      const sy = c[1] * t.k + t.y;
      const { h } = size.current;
      const w = visibleW();
      if (sx > 40 && sx < w - 40 && sy > 40 && sy < h - 40) return;
      t.x = w / 2 - c[0] * t.k;
      t.y = h / 2 - c[1] * t.k;
      apply();
    },
    [model, map, centreOf, view, apply],
  );

  // Fit on the first render with a size and whenever the fit key changes.
  const fitted = useRef<string | null>(null);
  const pendingFit = useRef(false);
  useLayoutEffect(() => {
    if (fitKey === undefined || fitKey === fitted.current) return;
    fitted.current = fitKey;
    if (!size.current.w) {
      pendingFit.current = true;
      return;
    }
    fit('readable');
    if (selected) ensureVisible(selected);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey, fit]);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      const first = !size.current.w;
      size.current = { w: r.width, h: r.height };
      if ((first || pendingFit.current) && r.width) {
        pendingFit.current = false;
        fit('readable');
        if (selected) ensureVisible(selected);
      } else apply();
    });
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fit, apply]);

  // A panel opening over a map that was all in view refits it into the space left.
  const lastInset = useRef(inset);
  useLayoutEffect(() => {
    const before = lastInset.current;
    lastInset.current = inset;
    if (inset <= before || !size.current.w) return;
    const { k, x, y } = tf.current;
    const b = boundsRef.current;
    const shows = (w: number) => b.x >= -x / k && b.y >= -y / k && b.x + b.w <= (w - x) / k && b.y + b.h <= (size.current.h - y) / k;
    if (shows(Math.max(120, size.current.w - before)) && !shows(visibleW())) fit('readable');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inset, fit]);

  // Status chips appearing along the top push a visible top edge of the map down below them.
  const lastTop = useRef(insetTop);
  useLayoutEffect(() => {
    const before = lastTop.current;
    lastTop.current = insetTop;
    if (insetTop <= before || !size.current.w) return;
    const t = tf.current;
    const edge = boundsRef.current.y * t.k + t.y;
    const want = topPad();
    if (edge >= 0 && edge < want) {
      t.y += want - edge;
      apply();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insetTop, apply]);

  // React never owns the transform attribute; restore it after renders.
  useLayoutEffect(() => apply());

  const lastSelected = useRef(selected);
  useEffect(() => {
    if (selected && selected !== lastSelected.current) ensureVisible(selected);
    lastSelected.current = selected;
  }, [selected, ensureVisible]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect();
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0016)), e.clientX - r.left, e.clientY - r.top);
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  useImperativeHandle(
    handle,
    () => ({
      svg: () => svgRef.current,
      bounds: () => boundsRef.current,
      fit: () => fit('all'),
      center: () => {
        const t = tf.current;
        return { x: (visibleW() / 2 - t.x) / t.k, y: (size.current.h / 2 - t.y) / t.k };
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fit],
  );

  // ---------------------------------------------------------------- pointer

  const startOf = (kind: DragKind, id: string): Pt | null => {
    if (!diagram) return null;
    if (kind === 'node') {
      const n = model.nodeById.get(id);
      if (!n) return null;
      const b = boxOf(n);
      return [b.x, b.y];
    }
    if (kind === 'planned') {
      const p = diagram.planned.find((x) => x.id === id);
      return p ? [p.x, p.y] : null;
    }
    const note = diagram.notes.find((x) => x.id === id);
    return note ? notePos(note) : null;
  };

  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    moved.current = false;
    const item = editable ? (e.target as Element).closest('[data-drag]') : null;
    if (item) {
      const [kind, id] = [item.getAttribute('data-drag') as DragKind, item.getAttribute('data-id') ?? ''];
      const start = startOf(kind, id);
      if (start) {
        gesture.current = { mode: kind, id, sx: e.clientX, sy: e.clientY, ox: start[0], oy: start[1] };
        return;
      }
    }
    gesture.current = { mode: 'pan', id: '', sx: e.clientX, sy: e.clientY, ox: tf.current.x, oy: tf.current.y };
  };

  const placeTip = (clientX: number, clientY: number) => {
    const tip = tipRef.current;
    const wrap = wrapRef.current;
    if (!tip || !wrap) return;
    const r = wrap.getBoundingClientRect();
    let x = clientX - r.left + 14;
    let y = clientY - r.top + 14;
    if (x + tip.offsetWidth > r.width - 8) x = clientX - r.left - tip.offsetWidth - 14;
    if (y + tip.offsetHeight > r.height - 8) y = clientY - r.top - tip.offsetHeight - 14;
    tip.style.transform = `translate(${Math.max(4, x)}px, ${Math.max(4, y)}px)`;
  };

  const onPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const g = gesture.current;
    if (g) {
      const dx = e.clientX - g.sx;
      const dy = e.clientY - g.sy;
      if (!moved.current && Math.hypot(dx, dy) > 4) {
        moved.current = true;
        svgRef.current?.setPointerCapture(e.pointerId);
        setHover(null);
      }
      if (!moved.current) return;
      if (g.mode === 'pan') {
        tf.current.x = g.ox + dx;
        tf.current.y = g.oy + dy;
        apply();
      } else {
        const k = tf.current.k;
        setDrag({ kind: g.mode, id: g.id, x: Math.round((g.ox + dx / k) / 4) * 4, y: Math.round((g.oy + dy / k) / 4) * 4 });
      }
      return;
    }
    lastPointer.current = [e.clientX, e.clientY];
    const el = (e.target as Element).closest('[data-node],[data-ghdr]');
    const next = el ? (el.hasAttribute('data-node') ? { kind: 'node' as const, id: el.getAttribute('data-node')! } : { kind: 'group' as const, id: el.getAttribute('data-ghdr')! }) : null;
    if (next?.id !== hover?.id || next?.kind !== hover?.kind) setHover(next);
    if (next) placeTip(e.clientX, e.clientY);
  };

  const onPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const g = gesture.current;
    gesture.current = null;
    if (svgRef.current?.hasPointerCapture(e.pointerId)) svgRef.current.releasePointerCapture(e.pointerId);
    const d = dragRef.current;
    if (g && g.mode !== 'pan' && d && moved.current && diagram) {
      let [x, y] = [d.x, d.y];
      const note = d.kind === 'note' ? diagram.notes.find((n) => n.id === d.id) : undefined;
      const nodeId = note?.resourceId ? model.nodeOfResource.get(note.resourceId) : undefined;
      const n = nodeId ? model.nodeById.get(nodeId) : undefined;
      if (n) {
        const b = boxOf(n);
        [x, y] = [x - b.x, y - b.y];
      }
      diagram.onMove(d.kind, d.id, x, y);
    }
    if (d) setDrag(null);
  };

  const activate = (el: Element) => {
    const nodeEl = el.closest('[data-node]');
    if (nodeEl) {
      const n = model.nodeById.get(nodeEl.getAttribute('data-node')!);
      if (n?.aggregate) onExpand(n.id);
      else if (n?.resourceId) onSelect(n.resourceId);
      return;
    }
    const hdr = el.closest('[data-ghdr]');
    const g = hdr ? model.groupById.get(hdr.getAttribute('data-ghdr')!) : undefined;
    if (g?.resourceId) return onSelect(g.resourceId);
    const note = el.closest('[data-drag="note"]');
    if (note && diagram?.onNoteClick) return diagram.onNoteClick(note.getAttribute('data-id')!);
    const planned = el.closest('[data-drag="planned"]');
    if (planned && diagram?.onPlannedClick) return diagram.onPlannedClick(planned.getAttribute('data-id')!);
    onBackground?.();
  };

  const onClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (moved.current) {
      moved.current = false;
      return;
    }
    activate(e.target as Element);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    const w = visibleW();
    const { h } = size.current;
    if ((e.key === 'Enter' || e.key === ' ') && target.closest('[data-node],[data-ghdr]')) {
      e.preventDefault();
      activate(target);
    } else if (e.key === '+' || e.key === '=') zoomAt(1.25, w / 2, h / 2);
    else if (e.key === '-' || e.key === '_') zoomAt(0.8, w / 2, h / 2);
    else if (e.key === '0') fit('all');
    else if (e.key === 'Escape') onBackground?.();
    else if (e.key.startsWith('Arrow') && target === svgRef.current) {
      e.preventDefault();
      const step = 80;
      if (e.key === 'ArrowLeft') tf.current.x += step;
      if (e.key === 'ArrowRight') tf.current.x -= step;
      if (e.key === 'ArrowUp') tf.current.y += step;
      if (e.key === 'ArrowDown') tf.current.y -= step;
      apply();
    }
  };

  const jump = useCallback(
    (x: number, y: number) => {
      const t = tf.current;
      t.x = visibleW() / 2 - x * t.k;
      t.y = size.current.h / 2 - y * t.k;
      apply();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [apply],
  );

  // ---------------------------------------------------------------- highlight

  const focusNode = hover?.kind === 'node' ? hover.id : selected ? (model.nodeOfResource.get(selected) ?? null) : null;
  const lit = useMemo(() => new Set(focusNode ? (model.edgesOf.get(focusNode) ?? []) : []), [focusNode, model]);

  const ctx = useMemo((): DrawCtx => ({ map, model, matches, selected, lod, uid, hostFill, boxOf, editable }), [map, model, matches, selected, lod, uid, hostFill, boxOf, editable]);

  // Re-place the tooltip once its content (and size) changed.
  const lastPointer = useRef<Pt>([0, 0]);
  useLayoutEffect(() => {
    if (hover) placeTip(lastPointer.current[0], lastPointer.current[1]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hover]);

  return (
    <div ref={wrapRef} className={clsx('relative overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950', className)} onKeyDown={onKeyDown}>
      <svg
        ref={svgRef}
        className="block size-full touch-none select-none focus:outline-none"
        tabIndex={0}
        role="application"
        aria-label={`Infrastructure map, ${view} view. Arrow keys pan, plus and minus zoom, 0 fits.`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={() => !gesture.current && setHover(null)}
        onClick={onClick}
        xmlns="http://www.w3.org/2000/svg"
        fontFamily='Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
        data-bounds={`${bounds.x} ${bounds.y} ${bounds.w} ${bounds.h}`}
      >
        <style>{SVG_STYLE}</style>
        <defs>
          <pattern id={`${uid}-grid`} width="24" height="24" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="0.9" fill="var(--color-zinc-800)" />
          </pattern>
          {[...Object.entries(EDGE_STYLE), ['lit', { color: ACCENT }] as const].map(([kind, s]) => (
            <marker key={kind} id={`${uid}-arrow-${kind}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
              <path d="M0,0 L8,4 L0,8 z" fill={s.color} />
            </marker>
          ))}
        </defs>
        <rect data-noexport width="100%" height="100%" fill={`url(#${uid}-grid)`} />
        <g ref={gRef} data-viewport>
          {view === 'isometric' ? (
            <IsoLayer ctx={ctx} nodes={nodes} lit={lit} />
          ) : view === 'hostmap' ? (
            <HexLayer ctx={ctx} nodes={nodes} />
          ) : (
            <>
              <GroupLayer ctx={ctx} />
              <EdgeLayer ctx={ctx} lit={lit} hidden={hidden} moved={Boolean(diagram && (Object.keys(diagram.positions).length || drag))} />
              <CardLayer ctx={ctx} nodes={nodes} />
              {diagram && <DiagramExtras diagram={diagram} model={model} notePos={notePos} drag={drag} boxOf={boxOf} editable={editable} currency={model.currency} />}
            </>
          )}
        </g>
      </svg>
      <div
        ref={tipRef}
        data-noexport
        className="pointer-events-none absolute top-0 left-0 z-10 w-72 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2.5 text-xs shadow-2xl shadow-black/60 backdrop-blur"
        style={{ visibility: hover && !drag ? 'visible' : 'hidden' }}
        role="tooltip"
      >
        {hover?.kind === 'node' ? <NodeTip map={map} model={model} nodeId={hover.id} /> : hover ? <GroupTip map={map} model={model} groupId={hover.id} /> : null}
      </div>
      <div className="absolute bottom-3 left-3 flex flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/90 shadow-lg backdrop-blur" data-noexport>
        <ZoomButton label="Zoom in" onClick={() => zoomAt(1.25, visibleW() / 2, size.current.h / 2)}>
          <Plus className="size-4" />
        </ZoomButton>
        <ZoomButton label="Zoom out" onClick={() => zoomAt(0.8, visibleW() / 2, size.current.h / 2)}>
          <Minus className="size-4" />
        </ZoomButton>
        <ZoomButton label="Fit map" onClick={() => fit('all')}>
          <Maximize2 className="size-3.5" />
        </ZoomButton>
      </div>
      <MiniMap
        ctx={ctx}
        nodes={nodes}
        bounds={bounds}
        viewRef={miniViewRef}
        right={12 + inset}
        onJump={jump}
      />
    </div>
  );
}

function ZoomButton({ label, onClick, children }: { label: string; onClick(): void; children: ReactNode }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className="focus-ring grid size-8 place-items-center text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100">
      {children}
    </button>
  );
}

interface DrawCtx {
  map: MapResponse;
  model: MapModel;
  matches: Set<string> | null;
  selected: string | null;
  lod: number;
  uid: string;
  hostFill: 'metric' | 'health';
  boxOf(n: LayoutNode): Bounds;
  editable: boolean;
}

const nodeLabel = (map: MapResponse, n: LayoutNode) => {
  if (n.aggregate) return `${n.label}. Expand`;
  const r = n.resourceId ? map.resources[n.resourceId] : undefined;
  return `${r?.name ?? n.label}, ${resourceTypeInfo(n.type).label}`;
};

// ---------------------------------------------------------------- blueprint and service views

const GroupLayer = memo(function GroupLayer({ ctx }: { ctx: DrawCtx }) {
  const { map, model, lod } = ctx;
  const groups = useMemo(() => [...map.layout.groups].sort((a, b) => a.depth - b.depth), [map]);
  return (
    <g>
      {groups.map((g) => {
        const s = levelStyle(g.level);
        const header = groupHeader(ctx, g, g.w);
        return (
          <g key={g.id}>
            <rect x={g.x} y={g.y} width={g.w} height={g.h} rx={10} fill={s.color} fillOpacity={s.fo} stroke={s.color} strokeOpacity={s.so} strokeDasharray={s.dash} />
            {lod > 0 || g.depth < 2 ? (
              <g
                className={g.resourceId ? 'cm-ghdr' : undefined}
                data-ghdr={g.id}
                tabIndex={g.resourceId ? 0 : undefined}
                role={g.resourceId ? 'button' : undefined}
                aria-label={g.resourceId ? `${levelName(g.level)} ${g.label}` : undefined}
              >
                <rect x={g.x} y={g.y} width={g.w} height={26} fill="transparent" />
                {header.dot && <circle cx={g.x + 12} cy={g.y + 14} r={3.5} fill={header.dot} />}
                <text x={g.x + (header.dot ? 21 : 12)} y={g.y + 18} fontSize={11.5}>
                  <tspan fill={inkColor(s.color)} fontSize={9.5} fontWeight={600} letterSpacing="0.06em">
                    {header.level}
                  </tspan>
                  <tspan className="cm-glabel" dx={6} fill="var(--color-zinc-200)" fontWeight={600}>
                    {header.label}
                  </tspan>
                </text>
                <text x={g.x + g.w - 12} y={g.y + 18} fontSize={10.5} fill="var(--color-zinc-500)" textAnchor="end">
                  {header.right}
                </text>
              </g>
            ) : null}
            {model.groupOverlay.get(g.id)?.security && (
              <path d={SHIELD} transform={`translate(${g.x + g.w - 12 - textW(header.right, 10.5) - 12} ${g.y + 14})`} fill={SEVERITY_COLORS[model.groupOverlay.get(g.id)!.security!]} />
            )}
          </g>
        );
      })}
    </g>
  );
});

/** Header pieces of a group box: the level, the (truncated) label, the right-hand count or cost. */
function groupHeader(ctx: DrawCtx, g: LayoutGroup, width: number) {
  const { model } = ctx;
  const own = model.groupOverlay.get(g.id);
  const cost = model.groupCost.get(g.id);
  const right = `${cost ? `${shortMoney(cost, model.currency)} · ` : ''}${g.count}`;
  const level = levelName(g.level).toUpperCase();
  const dot = own?.health && own.health !== 'unknown' && own.health !== 'ok' ? HEALTH_COLORS[own.health] : null;
  const shield = own?.security ? 16 : 0;
  const avail = width - 24 - (dot ? 9 : 0) - textW(level, 9.5) * 1.12 - 6 - textW(right, 10.5) - 10 - shield;
  return { level, label: fitText(g.label, avail, 11.5), right, dot };
}

const EdgeLayer = memo(function EdgeLayer({ ctx, lit, hidden, moved }: { ctx: DrawCtx; lit: Set<string>; hidden?: ReadonlySet<string>; moved: boolean }) {
  const { map, model, uid, boxOf } = ctx;
  const edges = hidden?.size ? map.layout.edges.filter((e) => !hidden.has(e.from) && !hidden.has(e.to)) : map.layout.edges;
  const path = (e: LayoutEdge) => {
    if (moved) {
      const a = model.nodeById.get(e.from);
      const b = model.nodeById.get(e.to);
      if (a && b) {
        const ba = boxOf(a);
        const bb = boxOf(b);
        if (ba.x !== a.x || ba.y !== a.y || bb.x !== b.x || bb.y !== b.y) return roundedPath(elbow(ba, bb));
      }
    }
    return roundedPath(e.points);
  };
  const ordered = lit.size ? [...edges.filter((e) => !lit.has(e.id)), ...edges.filter((e) => lit.has(e.id))] : edges;
  return (
    <g fill="none">
      {ordered.map((e) => {
        const s = EDGE_STYLE[e.kind];
        const on = lit.has(e.id);
        const width = s.width + (e.count > 1 ? Math.min(3, Math.log2(e.count) * 0.6) : 0);
        return (
          <path
            key={e.id}
            d={path(e)}
            stroke={on ? ACCENT : s.color}
            strokeWidth={on ? width + 0.8 : width}
            strokeDasharray={on ? undefined : s.dash}
            strokeOpacity={lit.size && !on ? 0.3 : 0.9}
            markerEnd={e.kind === 'contains' ? undefined : `url(#${uid}-arrow-${on ? 'lit' : e.kind})`}
          >
            <title>{`${e.kind.replace('_', ' ')}${e.count > 1 ? ` (${e.count})` : ''}`}</title>
          </path>
        );
      })}
    </g>
  );
});

const CardLayer = memo(function CardLayer({ ctx, nodes }: { ctx: DrawCtx; nodes: LayoutNode[] }) {
  return (
    <g>
      {nodes.map((n) => (
        <Card key={n.id} ctx={ctx} n={n} />
      ))}
    </g>
  );
});

function Card({ ctx, n }: { ctx: DrawCtx; n: LayoutNode }) {
  const { map, model, matches, selected, lod, boxOf, editable } = ctx;
  const { x, y, w, h } = boxOf(n);
  const o = model.overlay.get(n.id);
  const color = CATEGORY_COLORS[n.category] ?? CATEGORY_COLORS.other;
  const Icon = CATEGORY_ICONS[n.category] ?? CATEGORY_ICONS.other;
  const isSelected = Boolean(selected && (n.resourceId === selected || n.aggregate?.ids.includes(selected)));
  const dim = matches !== null && !matches.has(n.id);
  const match = matches !== null && matches.has(n.id);
  const health = o?.health ?? null;
  const alarm = health === 'critical' || health === 'warn';
  const metric = model.metric && o?.metric !== null && o?.metric !== undefined ? { v: o.metric, ratio: o.metric / model.metric.max } : null;
  const metricText = metric ? formatMetric(metric.v, model.metric!.unit) : '';
  const costText = o?.cost !== null && o?.cost !== undefined ? shortMoney(o.cost, model.currency) : '';
  const stroke = isSelected ? ACCENT : alarm ? HEALTH_COLORS[health!] : match ? 'var(--color-indigo-300)' : 'var(--color-zinc-700)';
  return (
    <g
      className="cm-node"
      data-node={n.id}
      data-drag={editable ? 'node' : undefined}
      data-id={editable ? n.id : undefined}
      tabIndex={0}
      role="button"
      aria-label={nodeLabel(map, n)}
      opacity={dim ? 0.22 : 1}
      style={editable ? { cursor: 'grab' } : undefined}
    >
      {o?.change && (
        <rect x={x - 3.5} y={y - 3.5} width={w + 7} height={h + 7} rx={11} fill="none" stroke={ACTION_COLORS[o.change.action]} strokeWidth={1.5}>
          <animate attributeName="stroke-opacity" values="1;0.2;1" dur="2.4s" repeatCount="indefinite" />
        </rect>
      )}
      {n.aggregate && (
        <>
          <rect x={x + 6} y={y - 6} width={w} height={h} rx={8} fill="var(--color-zinc-900)" stroke="var(--color-zinc-700)" />
          <rect x={x + 3} y={y - 3} width={w} height={h} rx={8} fill="var(--color-zinc-900)" stroke="var(--color-zinc-700)" />
        </>
      )}
      <rect className="cm-bg" x={x} y={y} width={w} height={h} rx={8} fill={isSelected ? 'var(--color-indigo-950)' : 'var(--color-zinc-900)'} stroke={stroke} strokeWidth={isSelected ? 2 : alarm ? 1.5 : 1} />
      {metric && <rect x={x} y={y} width={w} height={h} rx={8} fill={heatColor(metric.ratio)} fillOpacity={0.1} pointerEvents="none" />}
      <rect x={x + 8} y={y + 8} width={28} height={28} rx={6} fill={color} fillOpacity={0.14} />
      <Icon x={x + 14} y={y + 14} size={16} color={color} strokeWidth={2} aria-hidden />
      {health && <circle cx={x + 36} cy={y + 8} r={4.5} fill={HEALTH_COLORS[health]} stroke="var(--color-zinc-900)" strokeWidth={2} />}
      {o?.security && <path d={SHIELD} transform={`translate(${x + 36} ${y + 35})`} fill={SEVERITY_COLORS[o.security]} stroke="var(--color-zinc-900)" strokeWidth={1.5} />}
      {lod > 0 && (
        <>
          <text x={x + 44} y={y + 19} fontSize={12} fontWeight={500} fill="var(--color-zinc-100)">
            {fitText(n.label, w - 52 - (metricText ? textW(metricText, 10.5) + 6 : 0), 12)}
          </text>
          {n.sublabel && (
            <text x={x + 44} y={y + 33} fontSize={10.5} fill="var(--color-zinc-500)">
              {fitText(n.sublabel, w - 52 - (costText ? textW(costText, 10.5) + 6 : 0), 10.5)}
            </text>
          )}
          {metricText && (
            <text x={x + w - 8} y={y + 19} fontSize={10.5} fontWeight={600} fill={inkColor(heatColor(metric!.ratio))} textAnchor="end">
              {metricText}
            </text>
          )}
          {costText && (
            <text x={x + w - 8} y={y + 33} fontSize={10.5} fontWeight={500} fill="var(--color-zinc-400)" textAnchor="end">
              {costText}
            </text>
          )}
        </>
      )}
      {metric && <rect x={x + 8} y={y + h - 4} width={Math.max(2, (w - 16) * clamp(metric.ratio, 0, 1))} height={2} rx={1} fill={heatColor(metric.ratio)} />}
    </g>
  );
}

function DiagramExtras({
  diagram,
  model,
  notePos,
  drag,
  boxOf,
  editable,
  currency,
}: {
  diagram: DiagramLayer;
  model: MapModel;
  notePos(n: DiagramNote): Pt;
  drag: { kind: DragKind; id: string; x: number; y: number } | null;
  boxOf(n: LayoutNode): Bounds;
  editable: boolean;
  currency: string;
}) {
  return (
    <g>
      {diagram.planned.map((p) => {
        const [x, y] = drag?.kind === 'planned' && drag.id === p.id ? [drag.x, drag.y] : [p.x, p.y];
        const info = resourceTypeInfo(p.type);
        const color = CATEGORY_COLORS[info.category];
        const Icon = CATEGORY_ICONS[info.category];
        return (
          <g key={p.id} data-drag="planned" data-id={p.id} style={{ cursor: editable ? 'grab' : 'pointer' }} role="button" tabIndex={0} aria-label={`Planned ${info.label} ${p.name}`}>
            <rect x={x} y={y} width={168} height={44} rx={8} fill="var(--color-zinc-900)" fillOpacity={0.6} stroke={color} strokeDasharray="5 4" strokeWidth={1.3} />
            <rect x={x + 8} y={y + 8} width={28} height={28} rx={6} fill={color} fillOpacity={0.1} />
            <Icon x={x + 14} y={y + 14} size={16} color={color} strokeWidth={2} aria-hidden />
            <text x={x + 44} y={y + 19} fontSize={12} fontWeight={500} fill="var(--color-zinc-200)">
              {fitText(p.name, 116, 12)}
            </text>
            <text x={x + 44} y={y + 33} fontSize={10.5} fill="var(--color-zinc-400)">
              {fitText(`Planned · ${info.label}`, 116 - 34, 10.5)}
            </text>
            {p.monthly !== null && p.monthly !== undefined && (
              <text x={x + 160} y={y + 33} fontSize={10.5} fill="var(--color-zinc-400)" textAnchor="end">
                {shortMoney(p.monthly, currency)}
              </text>
            )}
          </g>
        );
      })}
      {diagram.notes.map((note) => {
        const [x, y] = notePos(note);
        const lines = wrap(note.text, 30).slice(0, 6);
        const h = 18 + lines.length * 15;
        const nodeId = note.resourceId ? model.nodeOfResource.get(note.resourceId) : undefined;
        const n = nodeId ? model.nodeById.get(nodeId) : undefined;
        if (note.resourceId && (!n || diagram.hidden.has(n.id))) return null;
        const b = n ? boxOf(n) : null;
        return (
          <g key={note.id} data-drag="note" data-id={note.id} style={{ cursor: editable ? 'grab' : 'pointer' }} role="button" tabIndex={0} aria-label={`Note: ${note.text}`}>
            {b && <line x1={x + NOTE_W / 2} y1={y + h / 2} x2={b.x + b.w / 2} y2={b.y + b.h / 2} stroke="#f59e0b" strokeOpacity={0.6} strokeDasharray="3 3" />}
            <rect x={x} y={y} width={NOTE_W} height={h} rx={6} fill="var(--color-amber-950)" stroke="#f59e0b" strokeOpacity={0.7} />
            <text x={x + 10} y={y + 20} fontSize={11.5} fill="var(--color-amber-200)">
              {lines.map((l, i) => (
                <tspan key={i} x={x + 10} dy={i ? 15 : 0}>
                  {l}
                </tspan>
              ))}
            </text>
          </g>
        );
      })}
    </g>
  );
}

function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if ((line + ' ' + word).trim().length > width && line) {
        out.push(line);
        line = word.length > width ? `${word.slice(0, width - 1)}…` : word;
      } else line = (line ? `${line} ` : '') + (word.length > width ? `${word.slice(0, width - 1)}…` : word);
    }
    out.push(line);
  }
  return out;
}

// ---------------------------------------------------------------- isometric view

/** Group labels at each plate's left corner; one that would cover an earlier (outer) label moves below or above it. */
function isoGroupLabels(groups: LayoutGroup[]): Array<{ id: string; x: number; y: number; text: string; color: string }> {
  const taken: Array<[number, number, number, number]> = [];
  const out: Array<{ id: string; x: number; y: number; text: string; color: string }> = [];
  for (const g of groups) {
    if (g.depth >= 3) continue;
    const [lx, ly] = iso(g.x, g.y + g.h);
    const text = `${levelName(g.level)} ${fitText(g.label, 180, 11)}`;
    const w = textW(text, 11) + 10;
    for (const dy of [0, 17, 34, -17]) {
      const y = ly + 4 + dy;
      const box: [number, number, number, number] = [lx + 11, y - 11, lx + 11 + w, y + 4];
      if (taken.some((t) => box[0] < t[2] && t[0] < box[2] && box[1] < t[3] && t[1] < box[3])) continue;
      taken.push(box);
      out.push({ id: g.id, x: lx + 16, y, text, color: levelStyle(g.level).color });
      break;
    }
  }
  return out;
}

function IsoLayer({ ctx, nodes, lit }: { ctx: DrawCtx; nodes: LayoutNode[]; lit: Set<string> }) {
  const { map, model, matches, selected, lod, uid } = ctx;
  const groups = useMemo(() => [...map.layout.groups].sort((a, b) => a.depth - b.depth), [map]);
  const groupLabels = useMemo(() => isoGroupLabels(groups), [groups]);
  const blocks = useMemo(
    () =>
      [...nodes]
        .map((n) => ({ n, cx: n.x + n.w / 2, cy: n.y + n.h / 2 }))
        .sort((a, b) => a.cx + a.cy - (b.cx + b.cy) || a.cx - b.cx),
    [nodes],
  );
  const heightOf = (o: NodeOverlay | undefined) => {
    if (model.metric && o?.metric !== null && o?.metric !== undefined) return 8 + 44 * clamp(o.metric / model.metric.max, 0, 1);
    if (o?.cost) return 8 + Math.min(46, 9 * Math.log10(1 + o.cost));
    return 14;
  };
  return (
    <g>
      {groups.map((g) => {
        const s = levelStyle(g.level);
        return (
          <polygon
            key={g.id}
            points={points([iso(g.x, g.y), iso(g.x + g.w, g.y), iso(g.x + g.w, g.y + g.h), iso(g.x, g.y + g.h)])}
            fill={s.color}
            fillOpacity={s.fo + 0.02}
            stroke={s.color}
            strokeOpacity={s.so}
            strokeDasharray={s.dash}
          />
        );
      })}
      <g fill="none">
        {map.layout.edges
          .filter((e) => e.kind !== 'contains')
          .map((e) => {
            const s = EDGE_STYLE[e.kind];
            const on = lit.has(e.id);
            return (
              <polyline
                key={e.id}
                points={points(e.points.map(([x, y]) => iso(x, y)))}
                stroke={on ? ACCENT : s.color}
                strokeWidth={on ? 2 : s.width}
                strokeDasharray={on ? undefined : s.dash}
                strokeOpacity={lit.size && !on ? 0.25 : 0.8}
                markerEnd={`url(#${uid}-arrow-${on ? 'lit' : e.kind})`}
              />
            );
          })}
      </g>
      {blocks.map(({ n, cx, cy }) => {
        const o = model.overlay.get(n.id);
        const z = heightOf(o);
        const b = n.aggregate ? ISO_BLOCK + 5 : ISO_BLOCK;
        const [x0, y0, x1, y1] = [cx - b, cy - b, cx + b, cy + b];
        const color = CATEGORY_COLORS[n.category] ?? CATEGORY_COLORS.other;
        const isSelected = Boolean(selected && (n.resourceId === selected || n.aggregate?.ids.includes(selected)));
        const dim = matches !== null && !matches.has(n.id);
        const alarm = o?.health === 'critical' || o?.health === 'warn';
        const outline = isSelected ? 'var(--color-zinc-50)' : alarm ? HEALTH_COLORS[o!.health!] : shade(color, 1.1);
        return (
          <g key={n.id} className="cm-node" data-node={n.id} tabIndex={0} role="button" aria-label={nodeLabel(map, n)} opacity={dim ? 0.2 : 1}>
            {o?.change && (
              <polygon points={points([iso(x0 - 8, y0 - 8), iso(x1 + 8, y0 - 8), iso(x1 + 8, y1 + 8), iso(x0 - 8, y1 + 8)])} fill="none" stroke={ACTION_COLORS[o.change.action]} strokeWidth={1.5}>
                <animate attributeName="stroke-opacity" values="1;0.2;1" dur="2.4s" repeatCount="indefinite" />
              </polygon>
            )}
            <polygon points={points([iso(x0, y1), iso(x1, y1), iso(x1, y1, z), iso(x0, y1, z)])} fill={shade(color, 0.55)} />
            <polygon points={points([iso(x1, y0), iso(x1, y1), iso(x1, y1, z), iso(x1, y0, z)])} fill={shade(color, 0.38)} />
            <polygon
              className="cm-top"
              points={points([iso(x0, y0, z), iso(x1, y0, z), iso(x1, y1, z), iso(x0, y1, z)])}
              fill={color}
              stroke={outline}
              strokeWidth={isSelected || alarm ? 2 : 0.8}
            />
            {o?.security && <path d={SHIELD} transform={`translate(${r1(iso(cx, cy, z)[0])} ${r1(iso(cx, cy, z)[1])})`} fill={SEVERITY_COLORS[o.security]} stroke="var(--color-zinc-950)" strokeWidth={1.2} />}
          </g>
        );
      })}
      {lod > 0 && (
        <g pointerEvents="none">
          {groupLabels.map((l) => (
            <IsoLabel key={l.id} x={l.x} y={l.y} text={l.text} anchor="start" color={inkColor(l.color)} />
          ))}
          {blocks.map(({ n, cx, cy }) => {
            const dim = matches !== null && !matches.has(n.id);
            if (dim) return null;
            const b = n.aggregate ? ISO_BLOCK + 5 : ISO_BLOCK;
            const [lx, ly] = iso(cx + b, cy + b);
            return <IsoLabel key={n.id} x={lx} y={ly + 16} text={fitText(n.label, 150, 11)} anchor="middle" color="var(--color-zinc-200)" />;
          })}
        </g>
      )}
    </g>
  );
}

function IsoLabel({ x, y, text, anchor, color }: { x: number; y: number; text: string; anchor: 'start' | 'middle'; color: string }) {
  const w = textW(text, 11) + 10;
  const left = anchor === 'middle' ? x - w / 2 : x - 5;
  return (
    <g>
      <rect x={left} y={y - 11} width={w} height={15} rx={4} fill="var(--color-zinc-950)" fillOpacity={0.78} />
      <text x={x} y={y} fontSize={11} fill={color} textAnchor={anchor}>
        {text}
      </text>
    </g>
  );
}

// ---------------------------------------------------------------- host map

const HEX_R = 19.5;
const hexPoints = (cx: number, cy: number, r = HEX_R) =>
  points(
    Array.from({ length: 6 }, (_, i): Pt => {
      const a = (Math.PI / 3) * i - Math.PI / 2;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    }),
  );

function HexLayer({ ctx, nodes }: { ctx: DrawCtx; nodes: LayoutNode[] }) {
  const { map, model, matches, selected, hostFill } = ctx;
  const groups = useMemo(() => [...map.layout.groups].sort((a, b) => a.depth - b.depth), [map]);
  const fillOf = (o: NodeOverlay | undefined) => {
    if (hostFill === 'health') return o?.health ? HEALTH_COLORS[o.health] : 'var(--color-zinc-700)';
    if (!model.metric || o?.metric === null || o?.metric === undefined) return 'var(--color-zinc-700)';
    return heatColor(o.metric / model.metric.max);
  };
  return (
    <g>
      {groups.map((g) => {
        const s = levelStyle(g.level);
        const header = groupHeader(ctx, g, g.w + 10);
        return (
          <g key={g.id}>
            <rect x={g.x} y={g.y} width={g.w} height={g.h} rx={8} fill={s.color} fillOpacity={s.fo} stroke={s.color} strokeOpacity={s.so} strokeDasharray={s.dash} />
            <g data-ghdr={g.id}>
              <rect x={g.x} y={g.y} width={g.w} height={22} fill="transparent" />
              <text x={g.x + 10} y={g.y + 16} fontSize={11}>
                <tspan fill={inkColor(s.color)} fontSize={9} fontWeight={600} letterSpacing="0.06em">
                  {header.level}
                </tspan>
                <tspan dx={5} fill="var(--color-zinc-200)" fontWeight={600}>
                  {header.label}
                </tspan>
              </text>
              <text x={g.x + g.w - 10} y={g.y + 16} fontSize={10} fill="var(--color-zinc-500)" textAnchor="end">
                {g.count}
              </text>
            </g>
          </g>
        );
      })}
      {nodes.map((n) => {
        const o = model.overlay.get(n.id);
        const isSelected = n.resourceId === selected;
        const dim = matches !== null && !matches.has(n.id);
        return (
          <g key={n.id} className="cm-node" data-node={n.id} tabIndex={0} role="button" aria-label={nodeLabel(map, n)} opacity={dim ? 0.15 : 1}>
            <polygon className="cm-hex" points={hexPoints(n.x + n.w / 2, n.y + n.h / 2)} fill={fillOf(o)} stroke={isSelected ? 'var(--color-zinc-50)' : 'var(--color-zinc-950)'} strokeWidth={isSelected ? 2.5 : 1} />
          </g>
        );
      })}
    </g>
  );
}

// ---------------------------------------------------------------- minimap

const MiniMap = memo(function MiniMap({
  ctx,
  nodes,
  bounds,
  viewRef,
  right,
  onJump,
}: {
  ctx: DrawCtx;
  nodes: LayoutNode[];
  bounds: Bounds;
  viewRef: Ref<SVGRectElement>;
  right: number;
  onJump(x: number, y: number): void;
}) {
  const { map } = ctx;
  const isoView = map.view === 'isometric';
  const W = 168;
  const H = Math.round(clamp((W * bounds.h) / Math.max(1, bounds.w), 48, 120));
  const pad = Math.max(bounds.w, bounds.h) * 0.04;
  const vb = { x: bounds.x - pad, y: bounds.y - pad, w: bounds.w + 2 * pad, h: bounds.h + 2 * pad };
  const jump = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const s = Math.max(vb.w / r.width, vb.h / r.height);
    const ox = (r.width - vb.w / s) / 2;
    const oy = (r.height - vb.h / s) / 2;
    onJump(vb.x + (e.clientX - r.left - ox) * s, vb.y + (e.clientY - r.top - oy) * s);
  };
  if (map.layout.nodes.length < 2 && map.layout.groups.length < 2) return null;
  return (
    <svg
      data-noexport
      className="absolute bottom-3 cursor-crosshair rounded-lg border border-zinc-800 bg-zinc-900/90 shadow-lg backdrop-blur transition-[right]"
      style={{ right }}
      width={W}
      height={H}
      viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
      preserveAspectRatio="xMidYMid meet"
      aria-label="Minimap: click to move the view"
      role="img"
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        jump(e);
      }}
      onPointerMove={(e) => e.buttons === 1 && jump(e)}
    >
      {map.layout.groups
        .filter((g) => g.depth < 2)
        .map((g) =>
          isoView ? (
            <polygon key={g.id} points={points([iso(g.x, g.y), iso(g.x + g.w, g.y), iso(g.x + g.w, g.y + g.h), iso(g.x, g.y + g.h)])} fill="var(--color-zinc-700)" fillOpacity={0.25} stroke="var(--color-zinc-700)" vectorEffect="non-scaling-stroke" />
          ) : (
            <rect key={g.id} x={g.x} y={g.y} width={g.w} height={g.h} fill="var(--color-zinc-700)" fillOpacity={0.25} stroke="var(--color-zinc-700)" vectorEffect="non-scaling-stroke" />
          ),
        )}
      {nodes.length <= 2500 &&
        nodes.map((n) => {
          const [x, y] = isoView ? iso(n.x + n.w / 2, n.y + n.h / 2) : [n.x + n.w / 2, n.y + n.h / 2];
          const s = map.view === 'hostmap' ? n.w / 2 : Math.max(bounds.w, bounds.h) / 160;
          return <rect key={n.id} x={x - s} y={y - s / (map.view === 'hostmap' ? 1 : 2)} width={2 * s} height={map.view === 'hostmap' ? 2 * s : s} fill={CATEGORY_COLORS[n.category] ?? '#a1a1aa'} fillOpacity={0.8} />;
        })}
      <rect ref={viewRef} fill="#818cf8" fillOpacity={0.08} stroke="#818cf8" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
    </svg>
  );
});

// ---------------------------------------------------------------- tooltips

function TipRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <span className="w-16 shrink-0 text-zinc-500">{label}</span>
      <span className="min-w-0 flex-1 text-zinc-200">{children}</span>
    </div>
  );
}

function NodeTip({ map, model, nodeId }: { map: MapResponse; model: MapModel; nodeId: string }) {
  const n = model.nodeById.get(nodeId);
  if (!n) return null;
  const o = model.overlay.get(n.id);
  const r = n.resourceId ? map.resources[n.resourceId] : undefined;
  const info = resourceTypeInfo(n.type);
  const where = r ? [providerLabel(r.provider), r.account, r.zone ?? r.region].filter(Boolean).join(' · ') : providerLabel(n.provider);
  const metricInfo = model.metric ? HOST_METRIC_INFO[model.metric.name as HostMetric] : null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <TypeIcon type={n.type} size={14} />
        <span className="truncate font-medium text-zinc-50">{r?.name ?? n.label}</span>
      </div>
      <div className="-mt-1 truncate text-zinc-500">{n.aggregate ? `${n.aggregate.count} ${info.plural} · click to expand` : `${info.label} · ${where}`}</div>
      {o?.health && (
        <TipRow label="Health">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-full" style={{ background: HEALTH_COLORS[o.health] }} />
            {HEALTH_LABELS[o.health]}
          </span>
          {o.reasons.slice(0, 2).map((reason) => (
            <div key={reason} className="truncate text-zinc-400">
              {reason}
            </div>
          ))}
        </TipRow>
      )}
      {o?.cost !== null && o?.cost !== undefined && <TipRow label="Cost">{formatCost(o.cost, model.currency)} / month</TipRow>}
      {o?.security && (
        <TipRow label="Security">
          <span style={{ color: inkColor(SEVERITY_COLORS[o.security]) }} className="capitalize">
            {o.security}
          </span>{' '}
          · {o.findings} finding{o.findings === 1 ? '' : 's'}
        </TipRow>
      )}
      {o?.change && (
        <TipRow label="Change">
          <span style={{ color: inkColor(ACTION_COLORS[o.change.action]) }}>{ACTION_LABELS[o.change.action]}</span> {relativeTime(o.change.at)}
          {o.change.count > 1 ? ` · ${o.change.count} changes` : ''}
        </TipRow>
      )}
      {metricInfo && o?.metric !== null && o?.metric !== undefined && (
        <TipRow label={n.aggregate ? 'Max' : 'Metric'}>
          {metricInfo.label}: <span className="tabular font-medium">{formatMetric(o.metric, model.metric!.unit)}</span>
        </TipRow>
      )}
      {r && (r.service || r.owner) && <TipRow label="Owner">{[r.owner, r.service].filter(Boolean).join(' · ')}</TipRow>}
    </div>
  );
}

function GroupTip({ map, model, groupId }: { map: MapResponse; model: MapModel; groupId: string }) {
  const g = model.groupById.get(groupId);
  if (!g) return null;
  const own = model.groupOverlay.get(g.id);
  const cost = model.groupCost.get(g.id);
  const r = g.resourceId ? map.resources[g.resourceId] : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        {r && <TypeIcon type={r.type} size={14} />}
        <span className="truncate font-medium text-zinc-50">{g.label}</span>
      </div>
      <div className="-mt-1 text-zinc-500">
        {levelName(g.level)} · {g.count} resource{g.count === 1 ? '' : 's'}
      </div>
      {cost ? <TipRow label="Cost">{formatCost(cost, model.currency)} / month inside</TipRow> : null}
      {own?.health && own.health !== 'unknown' && <TipRow label="Health">{HEALTH_LABELS[own.health]}</TipRow>}
      {own?.security && (
        <TipRow label="Security">
          <span className="capitalize">{own.security}</span> · {own.findings} finding{own.findings === 1 ? '' : 's'}
        </TipRow>
      )}
      {r && <div className="text-zinc-500">Click the title for details</div>}
    </div>
  );
}
