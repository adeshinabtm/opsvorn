import { clsx as cn } from 'clsx';
import { Crosshair, RotateCcw } from 'lucide-react';
import { type KeyboardEvent, type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { DiffTree, FlameTree } from '@shared/profiling';
import { Button } from '../../components/ui';
import { pluralize } from '../../lib/format';
import {
  buildFlameModel,
  firstChild,
  type FlameModel,
  formatPctValue,
  formatPp,
  formatShare,
  formatValue,
  namePath,
  resolvePath,
  searchModel,
  subtreeDepth,
} from './model';

const FONT = '11px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const GAP = 1;
const PAD = 4;
const MAX_ROWS = 400;
const DIM_FILL = '#27272a';
const DIM_TEXT = '#71717a';

export interface FlameGraphProps {
  tree: FlameTree | DiffTree;
  unit: string;
  /** Search text (substring, or /regex/): matching frames stay coloured, the rest are dimmed. */
  search?: string;
  /** Root at the bottom (used for the callers half of the sandwich view). */
  inverted?: boolean;
  compact?: boolean;
  /** Maximum height of the scroll area in px. */
  maxHeight?: number;
  /** Whole-selection total for "% of total" when the tree is a focused subset. */
  grandTotal?: number;
  /** Side labels of a diff tree. */
  labels?: { a: string; b: string };
  /** Resets the zoom when it changes (e.g. another service). */
  resetKey?: string;
  /** Offered as "Callers & callees" for the zoomed frame. */
  onFocusFunction?: (name: string) => void;
  ariaLabel?: string;
  className?: string;
}

interface Hover {
  node: number;
  clientX: number;
  clientY: number;
}

/** A canvas icicle graph (root at the top) with zoom, search highlight, tooltips and keyboard navigation. */
export function FlameGraph({ tree, unit, search = '', inverted = false, compact = false, maxHeight = 560, grandTotal, labels, resetKey, onFocusFunction, ariaLabel, className }: FlameGraphProps) {
  const m = useMemo(() => buildFlameModel(tree), [tree]);
  const found = useMemo(() => searchModel(m, search), [m, search]);
  const rowH = compact ? 16 : 18;

  // The zoom is kept as a path of names so it survives refreshes of the data.
  const [zoomPath, setZoomPath] = useState<string[]>([]);
  const [selPath, setSelPath] = useState<string[] | null>(null);
  useEffect(() => {
    setZoomPath([]);
    setSelPath(null);
  }, [resetKey]);
  const zoom = useMemo(() => resolvePath(m, zoomPath), [m, zoomPath]);
  const selected = useMemo(() => (selPath ? resolvePath(m, selPath) : -1), [m, selPath]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rows = useMemo(() => (m.n ? Math.min(MAX_ROWS, subtreeDepth(m, zoom) + 1) : 0), [m, zoom]);
  const height = rows * rowH;
  const view0 = m.n ? m.x[zoom]! : 0;
  const viewW = m.n ? m.width[zoom]! : 0;
  const scale = viewW > 0 && width > 0 ? width / viewW : 0;
  const rootTotal = m.n ? (m.diff ? 0 : m.total[0]!) : 0;
  const allTotal = grandTotal && grandTotal > 0 ? grandTotal : rootTotal;
  const rowY = useCallback((depth: number) => (inverted ? (rows - 1 - depth) * rowH : depth * rowH), [inverted, rows, rowH]);

  /** Frame rectangle in CSS px: ancestors of the zoomed frame span the whole width. */
  const rectOf = useCallback(
    (node: number) => {
      if (node < 0 || !m.n) return null;
      const d = m.depth[node]!;
      if (d >= rows) return null;
      if (node <= zoom && node !== zoom && zoom < m.end[node]!) return { x: 0, y: rowY(d), w: width, h: rowH - GAP };
      if (node < zoom || node >= m.end[zoom]!) return null;
      return { x: (m.x[node]! - view0) * scale, y: rowY(d), w: Math.max(1, m.width[node]! * scale - GAP), h: rowH - GAP };
    },
    [m, rows, zoom, rowY, width, rowH, view0, scale],
  );

  const rootLabel = m.diff ? 'all' : `all · ${formatValue(rootTotal, unit)}`;

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !width || !rows) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const pw = Math.round(width * dpr);
    const ph = Math.round(height * dpr);
    if (canvas.width !== pw) canvas.width = pw;
    if (canvas.height !== ph) canvas.height = ph;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = FONT;
    ctx.textBaseline = 'middle';
    const charW = ctx.measureText('m').width || 6.6;
    const match = found?.match ?? null;

    const label = (node: number, w: number) => {
      const max = Math.floor((w - PAD * 2) / charW);
      if (max < 2) return null;
      const f = m.fn[node]!;
      const full = node === 0 ? rootLabel : m.names[f]!;
      if (full.length <= max) return full;
      const s = node === 0 ? 'all' : m.short[f]!;
      if (s.length <= max) return s;
      if (max < 10) return `${s.slice(0, max - 1)}…`;
      const head = Math.ceil((max - 1) / 2);
      return `${s.slice(0, head)}…${s.slice(s.length - (max - 1 - head))}`;
    };

    const drawFrame = (node: number, x: number, w: number, dimmed: boolean) => {
      const y = rowY(m.depth[node]!);
      const hit = !match || node === 0 || match[node] === 1;
      ctx.globalAlpha = dimmed ? 0.5 : 1;
      ctx.fillStyle = hit ? m.fill[node]! : DIM_FILL;
      ctx.fillRect(x, y, Math.max(0.5, w - GAP), rowH - GAP);
      if (w >= 18) {
        const text = label(node, w);
        if (text) {
          ctx.fillStyle = hit ? m.text[node]! : DIM_TEXT;
          ctx.fillText(text, x + PAD, y + (rowH - GAP) / 2 + 0.5);
        }
      }
    };

    for (let a = m.parent[zoom]!; a >= 0; a = m.parent[a]!) drawFrame(a, 0, width, true);
    const end = m.end[zoom]!;
    for (let i = zoom; i < end; ) {
      const w = m.width[i]! * scale;
      if (w < 0.4 || m.depth[i]! >= rows) {
        i = m.end[i]!;
        continue;
      }
      drawFrame(i, (m.x[i]! - view0) * scale, w, false);
      i++;
    }
    ctx.globalAlpha = 1;
  }, [m, found, zoom, rows, width, height, rowH, scale, view0, rowY, rootLabel]);

  // The callers view has its root at the bottom: start scrolled there.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && inverted) el.scrollTop = el.scrollHeight;
  }, [inverted, m, height]);

  const [hover, setHover] = useState<Hover | null>(null);
  useEffect(() => setHover(null), [m, zoom]);

  const nodeAtPoint = useCallback(
    (offsetX: number, offsetY: number) => {
      if (!m.n || !scale) return -1;
      const row = Math.floor(offsetY / rowH);
      const d = inverted ? rows - 1 - row : row;
      if (d < 0 || d >= rows) return -1;
      const zd = m.depth[zoom]!;
      if (d < zd) {
        let a = zoom;
        while (m.depth[a]! > d) a = m.parent[a]!;
        return a;
      }
      const xv = view0 + offsetX / scale;
      let node = zoom;
      for (let k = zd; k < d; k++) {
        let next = -1;
        for (let c = firstChild(m, node); c >= 0; c = m.next[c]!) {
          if (xv >= m.x[c]! && xv < m.x[c]! + m.width[c]!) {
            next = c;
            break;
          }
        }
        if (next < 0) return -1;
        node = next;
      }
      return node;
    },
    [m, scale, rowH, inverted, rows, zoom, view0],
  );

  const onMove = (e: MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const node = nodeAtPoint(e.clientX - r.left, e.clientY - r.top);
    setHover(node >= 0 ? { node, clientX: e.clientX, clientY: e.clientY } : null);
  };

  const zoomTo = (node: number) => {
    setZoomPath(node > 0 ? namePath(m, node) : []);
    setSelPath(node > 0 ? namePath(m, node) : null);
  };

  const onClick = (e: MouseEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const node = nodeAtPoint(e.clientX - r.left, e.clientY - r.top);
    if (node >= 0) zoomTo(node);
  };

  const [announce, setAnnounce] = useState('');
  const describe = useCallback(
    (node: number) => {
      const name = node === 0 ? 'all' : m.names[m.fn[node]!]!;
      if (m.diff) {
        const a = m.diff.sumA ? m.diff.totalA[node]! / m.diff.sumA : 0;
        const b = m.diff.sumB ? m.diff.totalB[node]! / m.diff.sumB : 0;
        return `${name}: ${formatPctValue(a * 100)} before, ${formatPctValue(b * 100)} after (${formatPp(b - a)})`;
      }
      return `${name}: total ${formatValue(m.total[node]!, unit)} (${formatShare(m.total[node]!, allTotal)}), self ${formatValue(m.self[node]!, unit)}`;
    },
    [m, unit, allTotal],
  );

  const select = (node: number) => {
    if (node < 0) return;
    setSelPath(node > 0 ? namePath(m, node) : []);
    setAnnounce(describe(node));
    const rect = rectOf(node);
    const el = scrollRef.current;
    if (rect && el) {
      if (rect.y < el.scrollTop) el.scrollTop = rect.y;
      else if (rect.y + rowH > el.scrollTop + el.clientHeight) el.scrollTop = rect.y + rowH - el.clientHeight;
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!m.n) return;
    const cur = selected >= 0 ? selected : zoom;
    const down = () => {
      // The widest child within the zoomed view (children are sorted widest first).
      const c = firstChild(m, cur);
      return c >= 0 && m.depth[c]! < rows ? c : -1;
    };
    const up = () => (cur > 0 ? m.parent[cur]! : -1);
    let handled = true;
    switch (e.key) {
      case 'ArrowDown':
        select(inverted ? up() : down());
        break;
      case 'ArrowUp':
        select(inverted ? down() : up());
        break;
      case 'ArrowLeft':
        select(m.prev[cur]!);
        break;
      case 'ArrowRight':
        select(m.next[cur]!);
        break;
      case 'Enter':
      case ' ':
        zoomTo(cur);
        setAnnounce(`Zoomed to ${describe(cur)}`);
        break;
      case 'Escape':
        if (zoom > 0) {
          zoomTo(m.parent[zoom]!);
          setAnnounce(m.parent[zoom]! > 0 ? `Zoomed out to ${describe(m.parent[zoom]!)}` : 'Zoom reset');
        } else handled = false;
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
  };

  // Keyboard moves outside the zoomed subtree zoom out to keep the selection visible.
  useEffect(() => {
    if (selected < 0 || !m.n) return;
    const inView = selected >= zoom && selected < m.end[zoom]!;
    const isAncestor = selected < zoom && zoom < m.end[selected]!;
    if (!inView && !isAncestor) setZoomPath(namePath(m, m.parent[selected]! >= 0 ? m.parent[selected]! : 0));
  }, [selected, zoom, m]);

  const crumbs = useMemo(() => {
    const out: number[] = [];
    for (let i = zoom; i > 0; i = m.parent[i]!) out.push(i);
    out.push(0);
    return out.reverse();
  }, [m, zoom]);

  if (!m.n || !(m.width[0]! > 0)) {
    return <div className={cn('flex h-24 items-center justify-center rounded-lg border border-dashed border-zinc-800 text-xs text-zinc-500', className)}>No samples in this selection.</div>;
  }

  const hoverRect = hover ? rectOf(hover.node) : null;
  const selRect = selected >= 0 && selected !== hover?.node ? rectOf(selected) : null;
  const zoomName = zoom > 0 ? m.names[m.fn[zoom]!]! : null;
  const visibleCrumbs = crumbs.length > 6 ? [crumbs[0]!, -1, ...crumbs.slice(-4)] : crumbs;

  return (
    <div className={cn('min-w-0', className)}>
      <div className="mb-2 flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
        <nav aria-label="Flame graph zoom" className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs">
          {visibleCrumbs.map((node, i) =>
            node < 0 ? (
              <span key={`gap-${i}`} className="text-zinc-600">
                › …
              </span>
            ) : (
              <span key={node} className="flex min-w-0 items-center gap-1">
                {i > 0 && <span className="text-zinc-600">›</span>}
                <button
                  type="button"
                  onClick={() => zoomTo(node)}
                  disabled={node === zoom}
                  title={node === 0 ? 'All frames' : m.names[m.fn[node]!]}
                  className={cn(
                    'focus-ring max-w-56 truncate rounded px-1 py-0.5 font-mono',
                    node === zoom ? 'cursor-default text-zinc-200' : 'text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200',
                  )}
                >
                  {node === 0 ? 'all' : m.short[m.fn[node]!]}
                </button>
              </span>
            ),
          )}
        </nav>
        {zoom === 0 && !found && <span className="hidden text-[11px] text-zinc-600 sm:inline">Click a frame to zoom in</span>}
        {found && (
          <span className="tabular text-xs text-zinc-400" aria-live="polite">
            {found.frames === 0 ? (
              'No matching frames'
            ) : m.diff ? (
              <>
                Matched <span className="text-zinc-200">{formatShare(found.matchedA, m.diff.sumA)}</span>
                {labels ? ` of ${labels.a}` : ' before'} → <span className="text-zinc-200">{formatShare(found.matchedB, m.diff.sumB)}</span>
                {labels ? ` of ${labels.b}` : ' after'}
              </>
            ) : (
              <>
                Matched <span className="font-medium text-amber-300">{formatShare(found.matched, m.width[0]!)}</span> · {pluralize(found.frames, 'frame')}
              </>
            )}
          </span>
        )}
        {zoomName && onFocusFunction && (
          <Button size="xs" variant="ghost" icon={<Crosshair className="size-3.5" />} onClick={() => onFocusFunction(zoomName)} title="Show every caller and callee of this function">
            Callers &amp; callees
          </Button>
        )}
        {zoom > 0 && (
          <Button size="xs" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={() => zoomTo(0)}>
            Reset zoom
          </Button>
        )}
      </div>
      <div
        ref={scrollRef}
        role="group"
        aria-roledescription="flame graph"
        aria-label={`${ariaLabel ?? 'Flame graph'}. Arrow keys move between frames, Enter zooms, Escape zooms out.`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="focus-ring relative overflow-y-auto overflow-x-hidden rounded-md"
        style={{ maxHeight }}
      >
        <div className="relative" style={{ height }}>
          <canvas
            ref={canvasRef}
            className="block cursor-pointer"
            style={{ width: width || '100%', height }}
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
            onClick={onClick}
            aria-hidden
          />
          {selRect && <div className="pointer-events-none absolute rounded-[2px] ring-2 ring-accent-400" style={{ left: selRect.x, top: selRect.y, width: selRect.w, height: selRect.h }} />}
          {hoverRect && (
            <div className="pointer-events-none absolute rounded-[2px] ring-1 ring-white/80" style={{ left: hoverRect.x, top: hoverRect.y, width: hoverRect.w, height: hoverRect.h }} />
          )}
        </div>
      </div>
      <span className="sr-only" aria-live="polite">
        {announce}
      </span>
      {hover && <FrameTooltip m={m} node={hover.node} x={hover.clientX} y={hover.clientY} unit={unit} allTotal={allTotal} zoom={zoom} labels={labels} />}
    </div>
  );
}

function FrameTooltip({ m, node, x, y, unit, allTotal, zoom, labels }: { m: FlameModel; node: number; x: number; y: number; unit: string; allTotal: number; zoom: number; labels?: { a: string; b: string } }) {
  const f = m.fn[node]!;
  const name = node === 0 ? 'all' : m.names[f]!;
  const file = node === 0 ? '' : m.files[f]!;
  const flipX = x > window.innerWidth - 380;
  const flipY = y > window.innerHeight - 180;
  const style = { left: flipX ? x - 14 : x + 14, top: flipY ? y - 14 : y + 18, transform: `translate(${flipX ? '-100%' : '0'}, ${flipY ? '-100%' : '0'})` };
  const row = (k: string, v: string, sub?: string) => (
    <div className="flex items-baseline justify-between gap-6">
      <span className="text-zinc-500">{k}</span>
      <span className="tabular text-zinc-100">
        {v}
        {sub && <span className="ml-1.5 text-zinc-500">{sub}</span>}
      </span>
    </div>
  );
  let body;
  if (m.diff) {
    const d = m.diff;
    const a = d.sumA ? d.totalA[node]! / d.sumA : 0;
    const b = d.sumB ? d.totalB[node]! / d.sumB : 0;
    const sa = d.sumA ? d.selfA[node]! / d.sumA : 0;
    const sb = d.sumB ? d.selfB[node]! / d.sumB : 0;
    const delta = b - a;
    body = (
      <>
        {row(`Total · ${labels?.a ?? 'A'}`, formatPctValue(a * 100), formatValue(d.totalA[node]!, unit))}
        {row(`Total · ${labels?.b ?? 'B'}`, formatPctValue(b * 100), formatValue(d.totalB[node]!, unit))}
        {row(`Self · ${labels?.a ?? 'A'}`, formatPctValue(sa * 100))}
        {row(`Self · ${labels?.b ?? 'B'}`, formatPctValue(sb * 100))}
        <div className={cn('mt-1 border-t border-zinc-800 pt-1 text-right font-medium tabular', delta > 0.0005 ? 'text-rose-300' : delta < -0.0005 ? 'text-emerald-300' : 'text-zinc-400')}>
          {formatPp(delta)} of total
        </div>
      </>
    );
  } else {
    const total = m.total[node]!;
    body = (
      <>
        {row('Total', formatValue(total, unit), formatShare(total, allTotal))}
        {row('Self', formatValue(m.self[node]!, unit), formatShare(m.self[node]!, allTotal))}
        {zoom > 0 && node !== zoom && node > zoom && row('Of zoomed frame', formatShare(total, m.total[zoom]!))}
      </>
    );
  }
  return (
    <div className="pointer-events-none fixed z-50 w-max max-w-[360px] rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60 backdrop-blur" style={style}>
      <div className="font-mono break-all text-zinc-100">{name}</div>
      {file && <div className="mt-0.5 font-mono break-all text-[11px] text-zinc-500">{file}</div>}
      <div className="mt-2 flex flex-col gap-0.5">{body}</div>
      {node !== zoom && <div className="mt-1.5 text-[10px] text-zinc-600">Click to zoom</div>}
    </div>
  );
}
