import { clsx } from 'clsx';
import { AlertTriangle, ArrowDown, ArrowUp, ChevronRight, ChevronsDownUp, ChevronsUpDown, Route, Search, X, ZoomOut } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { serviceLabel } from '@shared/apm';
import { Input } from '../../../components/form';
import { Button, IconButton, Kbd } from '../../../components/ui';
import { inkColor } from '../../../lib/colors';
import { useDebounced } from '../../../lib/hooks';
import { useElementWidth } from '../charts';
import { ERROR_COLOR, formatDur, formatOffset, serviceColor } from '../util';
import { ancestors, axisTicks, formatTick, spanMatches, visibleRows, type TraceModel } from './model';

export const ROW_H = 24;
const MINI_H = 40;
const OVERSCAN = 12;
/** Toolbar + minimap + axis, for sizing the container to its rows. */
export const WATERFALL_CHROME = 41 + MINI_H + 13 + 29 + 2;

export type ViewWindow = [number, number];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const minWindow = (d: number) => Math.max(d / 5000, 0.001);

/** Overview of every span (rows compressed) with a draggable/resizable zoom window. */
function Minimap({ model, view, onView }: { model: TraceModel; view: ViewWindow; onView: (v: ViewWindow) => void }) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ mode: 'move' | 'left' | 'right' | 'new'; x0: number; v0: ViewWindow } | null>(null);
  const D = model.duration;
  const zoomed = view[0] > D * 1e-6 || view[1] < D * (1 - 1e-6);

  useEffect(() => {
    const c = canvas.current;
    const g = c?.getContext('2d');
    if (!c || !g || !width) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(width * dpr);
    c.height = Math.round(MINI_H * dpr);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, MINI_H);
    const n = model.spans.length;
    const rowH = Math.min(4, (MINI_H - 6) / Math.max(1, n));
    const colors = new Map<string, string>();
    model.spans.forEach((s, i) => {
      let col = s.status === 'error' ? ERROR_COLOR : colors.get(s.service);
      if (!col) {
        col = serviceColor(s.service);
        colors.set(s.service, col);
      }
      g.fillStyle = col;
      g.fillRect((s.offsetMs / D) * width, 3 + i * rowH, Math.max(1, (s.durationMs / D) * width), Math.max(1, rowH >= 3 ? rowH - 1 : rowH));
    });
  }, [model, width, D]);

  const modeAt = (x: number, w: number) => {
    const xl = (view[0] / D) * w;
    const xr = (view[1] / D) * w;
    if (zoomed && Math.abs(x - xl) <= 6) return 'left';
    if (zoomed && Math.abs(x - xr) <= 6) return 'right';
    if (zoomed && x > xl && x < xr) return 'move';
    return 'new';
  };
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    drag.current = { mode: modeAt(e.clientX - r.left, r.width), x0: e.clientX, v0: view };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const d = drag.current;
    if (!d) {
      const m = modeAt(e.clientX - r.left, r.width);
      e.currentTarget.style.cursor = m === 'move' ? 'grab' : m === 'new' ? 'crosshair' : 'ew-resize';
      return;
    }
    const dt = ((e.clientX - d.x0) / r.width) * D;
    const minW = minWindow(D);
    if (d.mode === 'move') {
      const w = d.v0[1] - d.v0[0];
      const a = clamp(d.v0[0] + dt, 0, D - w);
      onView([a, a + w]);
    } else if (d.mode === 'left') onView([clamp(d.v0[0] + dt, 0, d.v0[1] - minW), d.v0[1]]);
    else if (d.mode === 'right') onView([d.v0[0], clamp(d.v0[1] + dt, d.v0[0] + minW, D)]);
    else if (Math.abs(e.clientX - d.x0) > 3) {
      const a = clamp(((d.x0 - r.left) / r.width) * D, 0, D);
      const b = clamp(((e.clientX - r.left) / r.width) * D, 0, D);
      const lo = Math.min(a, b);
      onView([lo, Math.min(D, Math.max(Math.max(a, b), lo + minW))]);
    }
  };
  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (d?.mode === 'new' && Math.abs(e.clientX - d.x0) <= 3 && zoomed) {
      const r = e.currentTarget.getBoundingClientRect();
      const w = view[1] - view[0];
      const a = clamp(((e.clientX - r.left) / r.width) * D - w / 2, 0, D - w);
      onView([a, a + w]);
    }
  };

  const l = (view[0] / D) * 100;
  const r = (view[1] / D) * 100;
  return (
    <div className="border-b border-zinc-800 px-3 py-1.5">
      <div
        ref={ref}
        className="relative cursor-crosshair touch-none select-none"
        style={{ height: MINI_H }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={() => onView([0, D])}
        title="Drag to zoom · double-click to reset"
      >
        <canvas ref={canvas} className="absolute inset-0 size-full rounded" />
        {zoomed && (
          <>
            <div className="pointer-events-none absolute inset-y-0 left-0 rounded-l bg-zinc-950/70" style={{ width: `${l}%` }} />
            <div className="pointer-events-none absolute inset-y-0 right-0 rounded-r bg-zinc-950/70" style={{ width: `${100 - r}%` }} />
            <div className="pointer-events-none absolute inset-y-0 border-x-2 border-accent-400 bg-accent-400/[0.06]" style={{ left: `${l}%`, width: `${r - l}%` }} />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The trace waterfall: one row per span (indented by depth, collapsible), bars positioned on a
 * zoomable time axis, in-trace search, critical-path highlighting and keyboard navigation.
 * Rows are virtualised so 10k-span traces stay smooth.
 */
export function Waterfall({
  model,
  selected,
  onSelect,
  view,
  onView,
  collapsed,
  onCollapsed,
  className,
}: {
  model: TraceModel;
  selected: number | null;
  onSelect: (i: number | null) => void;
  view: ViewWindow;
  onView: (v: ViewWindow) => void;
  collapsed: ReadonlySet<number>;
  onCollapsed: (next: Set<number>) => void;
  className?: string;
}) {
  const [filter, setFilter] = useState('');
  const needle = useDebounced(filter.trim(), 120);
  const [critical, setCritical] = useState(false);
  const [nameWidthPref, setNameWidth] = useState(340);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: 0, height: 400, width: 800 });
  // Always leave the timeline at least 160px, so narrow screens still show the bars.
  const nameWidth = Math.min(nameWidthPref, Math.max(140, box.width - 160));
  const internal = useRef<number | null>(null);
  const lastSelected = useRef<number | null>(null);
  const scrollTo = useRef<{ i: number; center: boolean } | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;

  const D = model.duration;
  const [vs, ve] = view;
  const vw = Math.max(ve - vs, 1e-9);
  const zoomed = vs > D * 1e-6 || ve < D * (1 - 1e-6);
  const rows = useMemo(() => visibleRows(model, collapsed), [model, collapsed]);
  const matches = useMemo(() => (needle ? model.spans.flatMap((s, i) => (spanMatches(s, needle) ? [i] : [])) : []), [model, needle]);
  const matchSet = useMemo(() => new Set(matches), [matches]);
  const errors = useMemo(() => model.spans.flatMap((s, i) => (s.status === 'error' ? [i] : [])), [model]);
  const traceStart = model.spans[0] ? model.spans[0].start - model.spans[0].offsetMs : 0;
  const timelineWidth = Math.max(1, box.width - nameWidth);
  const { ticks, step } = axisTicks(vs, ve, clamp(Math.floor(timelineWidth / 80), 3, 12));

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => setBox({ top: el.scrollTop, height: el.clientHeight, width: el.clientWidth });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Ctrl/⌘ + wheel zooms around the cursor (needs a non-passive listener to stop page zoom).
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      const rect = el.getBoundingClientRect();
      const x = e.clientX - rect.left - nameWidth;
      const tw = el.clientWidth - nameWidth;
      if (x < 0 || tw <= 0) return;
      e.preventDefault();
      const [a, b] = viewRef.current;
      const frac = x / tw;
      const t = a + frac * (b - a);
      const w = clamp((b - a) * Math.exp(e.deltaY * 0.0025), minWindow(D), D);
      const start = clamp(t - frac * w, 0, D - w);
      onView([start, start + w]);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [nameWidth, D, onView]);

  // A new selection expands its collapsed ancestors and is scrolled into view: centred when it
  // came from outside (deep link, flame graph), minimally when navigating inside the waterfall.
  useLayoutEffect(() => {
    if (selected !== lastSelected.current) {
      lastSelected.current = selected;
      if (selected !== null) {
        scrollTo.current = { i: selected, center: internal.current !== selected };
        const hidden = ancestors(model, selected).filter((a) => collapsed.has(a));
        if (hidden.length) {
          const next = new Set(collapsed);
          hidden.forEach((a) => next.delete(a));
          onCollapsed(next);
          return;
        }
      }
    }
    const target = scrollTo.current;
    const el = bodyRef.current;
    if (!target || !el) return;
    const pos = rows.indexOf(target.i);
    if (pos < 0) return;
    scrollTo.current = null;
    const top = pos * ROW_H;
    if (target.center) {
      if (top < el.scrollTop || top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = Math.max(0, top - el.clientHeight / 2 + ROW_H / 2);
    } else if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
  }, [rows, selected, model, collapsed, onCollapsed]);

  const select = (i: number | null) => {
    internal.current = i;
    onSelect(i);
  };
  const toggle = (i: number) => {
    if (!model.hasChildren[i]) return;
    const next = new Set(collapsed);
    if (next.has(i)) next.delete(i);
    else next.add(i);
    onCollapsed(next);
  };
  const jump = (list: number[], dir: 1 | -1) => {
    if (!list.length) return;
    const cur = selected ?? (dir === 1 ? -1 : model.spans.length);
    const next = dir === 1 ? (list.find((i) => i > cur) ?? list[0]!) : ([...list].reverse().find((i) => i < cur) ?? list[list.length - 1]!);
    internal.current = null;
    onSelect(next);
  };
  const matchPos = selected !== null ? matches.indexOf(selected) : -1;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const pos = selected === null ? -1 : rows.indexOf(selected);
    const page = Math.max(1, Math.floor(box.height / ROW_H) - 1);
    const go = (p: number) => {
      const i = rows[clamp(p, 0, rows.length - 1)];
      if (i !== undefined) select(i);
    };
    switch (e.key) {
      case 'ArrowDown':
      case 'j':
        go(pos + 1);
        break;
      case 'ArrowUp':
      case 'k':
        go(pos < 0 ? 0 : pos - 1);
        break;
      case 'PageDown':
        go(pos + page);
        break;
      case 'PageUp':
        go(pos - page);
        break;
      case 'Home':
        go(0);
        break;
      case 'End':
        go(rows.length - 1);
        break;
      case 'ArrowRight':
      case 'l':
        if (selected === null) go(0);
        else if (collapsed.has(selected)) toggle(selected);
        else if (model.hasChildren[selected]) go(pos + 1);
        break;
      case 'ArrowLeft':
      case 'h':
        if (selected === null) break;
        if (model.hasChildren[selected] && !collapsed.has(selected)) toggle(selected);
        else if (model.parent[selected]! >= 0) select(model.parent[selected]!);
        break;
      case 'Enter':
      case ' ':
        if (selected !== null) toggle(selected);
        break;
      case 'Escape':
        select(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // Drag the divider between the span names and the timeline.
  const onResizeStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = nameWidth;
    const move = (ev: PointerEvent) => setNameWidth(clamp(w0 + ev.clientX - x0, 180, Math.max(200, box.width - 160)));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const start = Math.max(0, Math.floor(box.top / ROW_H) - OVERSCAN);
  const end = Math.min(rows.length, Math.ceil((box.top + box.height) / ROW_H) + OVERSCAN);
  const pct = (t: number) => ((t - vs) / vw) * 100;
  const gridLeft = (p: number) => `calc(${nameWidth}px + (100% - ${nameWidth}px) * ${p / 100})`;
  const allExpanded = collapsed.size === 0;

  return (
    <div className={clsx('flex min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/30', className)}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-800 px-2">
        <Input
          inputSize="sm"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              jump(matches, e.shiftKey ? -1 : 1);
            } else if (e.key === 'Escape') setFilter('');
          }}
          placeholder="Find spans…"
          title="Matches service, resource, operation, status and attribute values"
          leading={<Search />}
          trailing={
            filter ? (
              <button type="button" aria-label="Clear" className="cursor-pointer hover:text-zinc-200" onClick={() => setFilter('')}>
                <X />
              </button>
            ) : undefined
          }
          className="w-64 min-w-36"
          aria-label="Find spans in this trace"
        />
        {needle && (
          <div className="flex items-center gap-0.5 text-xs text-zinc-400">
            <span className="tabular mr-1 whitespace-nowrap">{matches.length ? `${matchPos >= 0 ? matchPos + 1 : '–'} of ${matches.length}` : 'No matches'}</span>
            <IconButton label="Previous match (⇧ Enter)" size="sm" disabled={!matches.length} onClick={() => jump(matches, -1)}>
              <ArrowUp />
            </IconButton>
            <IconButton label="Next match (Enter)" size="sm" disabled={!matches.length} onClick={() => jump(matches, 1)}>
              <ArrowDown />
            </IconButton>
          </div>
        )}
        <div className="mx-1 h-5 w-px bg-zinc-800" />
        <Button
          size="xs"
          variant={critical ? 'subtle' : 'ghost'}
          icon={<Route />}
          aria-pressed={critical}
          onClick={() => setCritical((c) => !c)}
          className={clsx(critical && 'text-amber-200')}
          title="Dim spans that are not on the critical path (the chain of work the request waited on)"
        >
          Critical path
        </Button>
        {errors.length > 0 && (
          <Button size="xs" variant="ghost" icon={<AlertTriangle className="text-rose-400" />} onClick={() => jump(errors, 1)} title="Jump to the next error span">
            {errors.length} error{errors.length === 1 ? '' : 's'}
          </Button>
        )}
        <IconButton
          label={allExpanded ? 'Collapse all' : 'Expand all'}
          size="sm"
          onClick={() => onCollapsed(allExpanded ? new Set(model.spans.flatMap((_, i) => (model.depth[i]! >= 1 && model.hasChildren[i] ? [i] : []))) : new Set())}
        >
          {allExpanded ? <ChevronsDownUp /> : <ChevronsUpDown />}
        </IconButton>
        {zoomed && (
          <Button size="xs" variant="ghost" icon={<ZoomOut />} onClick={() => onView([0, D])}>
            Reset zoom
          </Button>
        )}
        <div className="ml-auto hidden items-center gap-1 text-[11px] whitespace-nowrap text-zinc-500 xl:flex">
          <Kbd>↑</Kbd>
          <Kbd>↓</Kbd> select
          <span className="ml-1.5" />
          <Kbd>←</Kbd>
          <Kbd>→</Kbd> fold
          <span className="ml-1.5" />
          <Kbd>⌘</Kbd>+scroll zoom
        </div>
      </div>

      <Minimap model={model} view={view} onView={onView} />

      <div className="relative flex h-7 shrink-0 border-b border-zinc-800 text-[11px] text-zinc-500">
        <div className="flex shrink-0 items-center px-3 font-medium tracking-wide uppercase" style={{ width: nameWidth }}>
          Span <span className="ml-1.5 tracking-normal text-zinc-600 normal-case">({model.spans.length})</span>
        </div>
        <div className="relative min-w-0 flex-1 overflow-hidden">
          {ticks.map((t) => (
            <span key={t} className="tabular absolute top-1.5 -translate-x-1/2 whitespace-nowrap first:translate-x-0" style={{ left: `${pct(t)}%` }}>
              {formatTick(t, step)}
            </span>
          ))}
        </div>
        <div className="absolute inset-y-0 z-10 w-2 cursor-col-resize hover:bg-accent-500/40" style={{ left: nameWidth - 4 }} onPointerDown={onResizeStart} title="Drag to resize" />
      </div>

      <div
        ref={bodyRef}
        tabIndex={0}
        role="tree"
        aria-label="Trace waterfall"
        className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden outline-none focus-visible:ring-1 focus-visible:ring-accent-500/50 focus-visible:ring-inset"
        onScroll={(e) => {
          const top = e.currentTarget.scrollTop;
          setBox((b) => (b.top === top ? b : { ...b, top }));
        }}
        onKeyDown={onKeyDown}
      >
        <div className="relative" style={{ height: Math.max(rows.length * ROW_H, 1) }}>
          {ticks.map((t) => (
            <div key={t} className="pointer-events-none absolute inset-y-0 w-px bg-zinc-800/50" style={{ left: gridLeft(pct(t)) }} />
          ))}
          {rows.slice(start, end).map((i, k) => {
            const pos = start + k;
            const s = model.spans[i]!;
            const d = model.depth[i]!;
            const p = model.parent[i]!;
            const isSel = i === selected;
            const color = serviceColor(s.service);
            const err = s.status === 'error';
            const dim = Boolean(needle && !matchSet.has(i)) || (critical && !s.critical);
            const left = pct(s.offsetMs);
            const width = (s.durationMs / vw) * 100;
            const endPct = left + width;
            const boundary = p < 0 || model.spans[p]!.service !== s.service;
            const isCollapsed = collapsed.has(i) && model.hasChildren[i];
            const label = formatDur(s.durationMs);
            const labelStyle =
              endPct <= 82 ? { left: `calc(${Math.max(endPct, 0)}% + 6px)` } : left >= 18 ? { right: `calc(${100 - left}% + 6px)` } : { right: `calc(${Math.max(100 - endPct, 0)}% + 6px)` };
            const inside = endPct > 82 && left < 18;
            return (
              <div
                key={i}
                role="treeitem"
                aria-selected={isSel}
                aria-expanded={model.hasChildren[i] ? !isCollapsed : undefined}
                data-span-id={s.spanId}
                className={clsx('absolute inset-x-0 flex cursor-pointer', isSel ? 'bg-accent-500/[0.14]' : 'hover:bg-zinc-800/40')}
                style={{ top: pos * ROW_H, height: ROW_H }}
                onClick={() => select(i)}
                onDoubleClick={() => toggle(i)}
              >
                {isSel && <span className="absolute inset-y-0 left-0 w-0.5 bg-accent-400" />}
                <div className="flex min-w-0 shrink-0 items-center gap-1 border-r border-zinc-800/60 pr-2 text-xs" style={{ width: nameWidth, paddingLeft: 4 + Math.min(d, 28) * 12 }}>
                  {model.hasChildren[i] ? (
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={isCollapsed ? 'Expand' : 'Collapse'}
                      className="flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-zinc-500 hover:bg-zinc-700 hover:text-zinc-100"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggle(i);
                      }}
                    >
                      <ChevronRight className={clsx('size-3 transition-transform', !isCollapsed && 'rotate-90')} />
                    </button>
                  ) : (
                    <span className="w-4 shrink-0" />
                  )}
                  <span className="h-3.5 w-[3px] shrink-0 rounded-full" style={{ background: color, opacity: dim ? 0.4 : 1 }} />
                  {boundary && (
                    <span className="max-w-[45%] shrink-0 truncate font-medium" style={{ color: inkColor(color), opacity: dim ? 0.5 : 1 }} title={s.service}>
                      {serviceLabel(s.service)}
                    </span>
                  )}
                  <span className={clsx('min-w-0 truncate', dim ? 'text-zinc-600' : 'text-zinc-200')} title={s.resource}>
                    {s.resource}
                  </span>
                  {err && <AlertTriangle className="size-3 shrink-0 text-rose-400" />}
                  {s.orphan && <span className="shrink-0 rounded bg-amber-500/15 px-1 text-[10px] text-amber-300" title="The parent span is missing; attached to the root">orphan</span>}
                  {isCollapsed && <span className="tabular shrink-0 rounded bg-zinc-800 px-1 text-[10px] text-zinc-400">+{model.subtree[i]}</span>}
                </div>
                <div className="relative min-w-0 flex-1 overflow-hidden">
                  <div
                    className={clsx('absolute top-[5px] h-[14px] rounded-[3px]', err && 'ring-2 ring-rose-500 ring-inset', isSel && 'outline-1 outline-offset-1 outline-white')}
                    style={{ left: `${left}%`, width: `max(2px, ${width}%)`, background: color, opacity: dim ? 0.22 : 0.88 }}
                    title={`${s.service} · ${s.resource}\n${label} at ${formatOffset(s.offsetMs)}`}
                  />
                  {s.critical && critical && <div className="absolute top-[21px] h-[2px] rounded bg-amber-300/80" style={{ left: `${left}%`, width: `max(2px, ${width}%)` }} />}
                  {s.events.map((ev, j) =>
                    ev.name === 'exception' ? (
                      <span
                        key={j}
                        className="absolute top-px size-[5px] rotate-45 bg-rose-400 ring-1 ring-zinc-950"
                        style={{ left: `calc(${pct(ev.time - traceStart)}% - 2.5px)` }}
                        title={String(ev.attributes['exception.type'] ?? 'exception')}
                      />
                    ) : null,
                  )}
                  <span
                    className={clsx('tabular pointer-events-none absolute top-[5px] text-[11px] leading-[14px] whitespace-nowrap', inside ? 'font-medium text-zinc-950' : dim ? 'text-zinc-600' : 'text-zinc-400')}
                    style={labelStyle}
                  >
                    {label}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
