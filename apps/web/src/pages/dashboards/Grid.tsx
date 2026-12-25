// The 12-column dashboard grid. Widgets are absolutely positioned; in edit mode the header drags a
// widget and the bottom-right corner resizes it (pointer events), with a drop placeholder, collision
// push-down and vertical compaction from the shared layout helpers. A focused widget moves with the
// arrow keys and resizes with Shift + arrow keys. Under 768 px the grid becomes one column.
import { clsx } from 'clsx';
import { useEffect, useRef, useState, type HTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import {
  clampLayout,
  GRID_COLUMNS,
  GRID_GAP_PX,
  GRID_ROW_PX,
  layoutBottom,
  maxWidgetHeight,
  moveWidget,
  WIDGET_META,
  type Widget,
  type WidgetLayout,
} from '@shared/dashboards';
import { useMediaQuery } from './lib';

const PITCH_Y = GRID_ROW_PX + GRID_GAP_PX;
const DRAG_THRESHOLD_PX = 4;
const EDGE_SCROLL_PX = 64;
const NO_DRAG = 'button, a, input, textarea, select, [data-no-drag]';

export const SINGLE_COLUMN_QUERY = '(max-width: 767px)';

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface DragSession {
  id: string;
  mode: 'move' | 'resize';
  pointerId: number;
  started: boolean;
  /** Pointer position at pointerdown relative to the grid, so scrolling while dragging is accounted for. */
  startX: number;
  startY: number;
  lastClientX: number;
  lastClientY: number;
  origin: WidgetLayout;
  originRect: Rect;
  pitchX: number;
  snapshot: Widget[];
  targetKey: string;
  raf: number;
}

interface DragView {
  id: string;
  mode: 'move' | 'resize';
  rect: Rect;
  /** Where the widget lands (after compaction). */
  target: WidgetLayout;
  preview: Widget[];
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));
const ARROW_STEPS: Record<string, [number, number] | undefined> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const sameLayout = (a: WidgetLayout, b: WidgetLayout) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

function cellStyle(l: WidgetLayout) {
  return {
    left: `calc((100% + ${GRID_GAP_PX}px) * ${l.x / GRID_COLUMNS})`,
    width: `calc((100% + ${GRID_GAP_PX}px) * ${l.w / GRID_COLUMNS} - ${GRID_GAP_PX}px)`,
    top: l.y * PITCH_Y,
    height: l.h * PITCH_Y - GRID_GAP_PX,
  };
}

/** The next layout when a focused widget is moved (or resized) one step with the keyboard. */
export function keyboardMove(widgets: Widget[], w: Widget, dx: number, dy: number, resize: boolean): Widget[] | null {
  const l = w.layout;
  if (resize) {
    const t = clampLayout({ ...l, w: l.w + dx, h: w.type === 'group' ? l.h : l.h + dy }, w.type);
    return t.w === l.w && t.h === l.h ? null : moveWidget(widgets, w.id, t, { resize: true });
  }
  if (dx) {
    const t = clampLayout({ ...l, x: l.x + dx }, w.type);
    return t.x === l.x ? null : moveWidget(widgets, w.id, t);
  }
  // Compaction floats a widget straight back up, so step further until it actually changes places.
  const bottom = layoutBottom(widgets.map((x) => x.layout));
  for (let step = 1; step <= bottom + 1; step++) {
    const y = l.y + dy * step;
    if (y < 0) return null;
    const next = moveWidget(widgets, w.id, { ...l, y });
    if (next.find((x) => x.id === w.id)!.layout.y !== l.y) return next;
  }
  return null;
}

function scrollBounds(): { top: number; bottom: number } {
  const header = document.querySelector('body > #root header, header');
  const top = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  return { top, bottom: window.innerHeight };
}

type Latest = { widgets: Widget[]; onChange?: (widgets: Widget[]) => void; itemLabel: (w: Widget) => string; canArrange: boolean };

function createDragController(
  gridRef: { current: HTMLDivElement | null },
  latest: { current: Latest },
  setView: (v: DragView | null) => void,
  announce: (text: string) => void,
) {
  let session: DragSession | null = null;
  let view: DragView | null = null;

  const show = (v: DragView | null) => {
    view = v;
    setView(v);
  };

  const update = () => {
    const d = session;
    const grid = gridRef.current;
    if (!d || !grid) return;
    const box = grid.getBoundingClientRect();
    const dx = d.lastClientX - box.left - d.startX;
    const dy = d.lastClientY - box.top - d.startY;
    const o = d.originRect;
    const type = d.snapshot.find((w) => w.id === d.id)!.type;
    let rect: Rect;
    let target: WidgetLayout;
    if (d.mode === 'move') {
      rect = { ...o, left: clamp(o.left + dx, 0, Math.max(0, box.width - o.width)), top: Math.max(0, o.top + dy) };
      target = { ...d.origin, x: clamp(Math.round(rect.left / d.pitchX), 0, GRID_COLUMNS - d.origin.w), y: Math.max(0, Math.round(rect.top / PITCH_Y)) };
    } else {
      const meta = WIDGET_META[type];
      const width = clamp(o.width + dx, meta.minW * d.pitchX - GRID_GAP_PX, (GRID_COLUMNS - d.origin.x) * d.pitchX - GRID_GAP_PX);
      // A group is as high as its widgets need.
      const height = type === 'group' ? o.height : clamp(o.height + dy, meta.minH * PITCH_Y - GRID_GAP_PX, maxWidgetHeight(type) * PITCH_Y - GRID_GAP_PX);
      rect = { ...o, width, height };
      target = clampLayout({ ...d.origin, w: Math.round((width + GRID_GAP_PX) / d.pitchX), h: Math.round((height + GRID_GAP_PX) / PITCH_Y) }, type);
    }
    const key = `${target.x},${target.y},${target.w},${target.h}`;
    let preview = view?.preview ?? d.snapshot;
    let landing = view?.target ?? d.origin;
    if (key !== d.targetKey || !view) {
      d.targetKey = key;
      preview = moveWidget(d.snapshot, d.id, target, { resize: d.mode === 'resize' });
      landing = preview.find((w) => w.id === d.id)!.layout;
    }
    show({ id: d.id, mode: d.mode, rect, target: landing, preview });
  };

  const autoScroll = () => {
    const d = session;
    if (!d?.started) return;
    const { top, bottom } = scrollBounds();
    let v = 0;
    if (d.lastClientY < top + EDGE_SCROLL_PX) v = -Math.ceil((top + EDGE_SCROLL_PX - d.lastClientY) / 3);
    else if (d.lastClientY > bottom - EDGE_SCROLL_PX) v = Math.ceil((d.lastClientY - (bottom - EDGE_SCROLL_PX)) / 3);
    if (v) {
      const before = window.scrollY;
      window.scrollBy(0, v);
      if (window.scrollY !== before) update();
    }
    d.raf = requestAnimationFrame(autoScroll);
  };

  const stop = () => {
    if (session) cancelAnimationFrame(session.raf);
    const wasActive = Boolean(session || view);
    session = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    document.body.style.removeProperty('user-select');
    document.body.style.removeProperty('cursor');
    if (wasActive) show(null);
  };

  function onMove(e: PointerEvent) {
    const d = session;
    if (!d || e.pointerId !== d.pointerId) return;
    d.lastClientX = e.clientX;
    d.lastClientY = e.clientY;
    if (!d.started) {
      const box = gridRef.current?.getBoundingClientRect();
      if (!box || Math.hypot(e.clientX - box.left - d.startX, e.clientY - box.top - d.startY) < DRAG_THRESHOLD_PX) return;
      d.started = true;
      document.body.style.userSelect = 'none';
      document.body.style.cursor = d.mode === 'move' ? 'grabbing' : 'nwse-resize';
      d.raf = requestAnimationFrame(autoScroll);
    }
    e.preventDefault();
    update();
  }

  function onUp(e: PointerEvent) {
    const d = session;
    if (!d || e.pointerId !== d.pointerId) return;
    const v = view;
    stop();
    if (!d.started || !v) return;
    const moved = v.preview.some((w, i) => !sameLayout(w.layout, d.snapshot[i]!.layout));
    if (!moved) return;
    latest.current.onChange?.(v.preview);
    const w = v.preview.find((x) => x.id === d.id)!;
    announce(`${latest.current.itemLabel(w)} ${d.mode === 'move' ? 'moved' : 'resized'}`);
  }

  function onCancel(e: PointerEvent) {
    if (session && e.pointerId === session.pointerId) stop();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !session) return;
    e.preventDefault();
    e.stopPropagation();
    const started = session.started;
    stop();
    if (started) announce('Move cancelled');
  }

  const begin = (e: ReactPointerEvent<HTMLElement>, widget: Widget, mode: 'move' | 'resize') => {
    if (!latest.current.canArrange || session || e.button !== 0 || !e.isPrimary) return;
    if (mode === 'move' && (e.target as Element).closest(NO_DRAG)) return;
    const grid = gridRef.current;
    if (!grid) return;
    const box = grid.getBoundingClientRect();
    const pitchX = (box.width + GRID_GAP_PX) / GRID_COLUMNS;
    const l = widget.layout;
    if (mode === 'resize') {
      e.preventDefault();
      e.stopPropagation();
    }
    session = {
      id: widget.id,
      mode,
      pointerId: e.pointerId,
      started: false,
      startX: e.clientX - box.left,
      startY: e.clientY - box.top,
      lastClientX: e.clientX,
      lastClientY: e.clientY,
      origin: l,
      originRect: { left: l.x * pitchX, top: l.y * PITCH_Y, width: l.w * pitchX - GRID_GAP_PX, height: l.h * PITCH_Y - GRID_GAP_PX },
      pitchX,
      snapshot: latest.current.widgets,
      targetKey: `${l.x},${l.y},${l.w},${l.h}`,
      raf: 0,
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
  };

  return { begin, stop };
}

export interface GridItemProps {
  /** Spread on the widget header: it becomes the drag handle in edit mode. */
  handleProps?: HTMLAttributes<HTMLDivElement>;
  dragging: boolean;
}

export function DashboardGrid({
  widgets,
  editing,
  onChange,
  renderItem,
  itemLabel,
  focusId,
  className,
}: {
  widgets: Widget[];
  editing: boolean;
  /** Called with the new widget list after a drag, resize or keyboard move. */
  onChange?: (widgets: Widget[]) => void;
  renderItem: (widget: Widget, props: GridItemProps) => ReactNode;
  itemLabel: (widget: Widget) => string;
  /** A widget to scroll to and focus (for example one that was just added). */
  focusId?: string | null;
  className?: string;
}) {
  const single = useMediaQuery(SINGLE_COLUMN_QUERY);
  const gridRef = useRef<HTMLDivElement>(null);
  const items = useRef(new Map<string, HTMLDivElement>());
  const [view, setView] = useState<DragView | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const canArrange = editing && !single && Boolean(onChange);
  const latest = useRef({ widgets, onChange, itemLabel, canArrange });
  latest.current = { widgets, onChange, itemLabel, canArrange };
  // Created once: the window listeners must be the same functions when they are removed.
  const [drag] = useState(() => createDragController(gridRef, latest, setView, setAnnouncement));
  useEffect(() => () => drag.stop(), [drag]);
  // One handle object per widget, so memoized items do not re-render on every drag frame.
  const handles = useRef(new Map<string, HTMLAttributes<HTMLDivElement>>());
  const handleFor = (id: string) => {
    let h = handles.current.get(id);
    if (!h) {
      h = {
        onPointerDown: (e) => {
          const w = latest.current.widgets.find((x) => x.id === id);
          if (w) drag.begin(e, w, 'move');
        },
      };
      handles.current.set(id, h);
    }
    return h;
  };

  const onItemKey = (e: ReactKeyboardEvent<HTMLDivElement>, w: Widget) => {
    if (!canArrange || e.target !== e.currentTarget || e.altKey || e.metaKey || e.ctrlKey) return;
    const step = ARROW_STEPS[e.key];
    if (!step) return;
    e.preventDefault();
    const next = keyboardMove(widgets, w, step[0], step[1], e.shiftKey);
    if (!next) return;
    onChange?.(next);
    const l = next.find((x) => x.id === w.id)!.layout;
    setAnnouncement(`${itemLabel(w)}: column ${l.x + 1}, row ${l.y + 1}, ${l.w} by ${l.h}`);
    requestAnimationFrame(() => items.current.get(w.id)?.scrollIntoView({ block: 'nearest' }));
  };

  useEffect(() => {
    if (!focusId) return;
    const el = items.current.get(focusId);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (canArrange) el.focus({ preventScroll: true });
  }, [focusId, canArrange]);

  if (single) {
    const ordered = [...widgets].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
    return (
      <div className={clsx('flex flex-col gap-3', className)}>
        {ordered.map((w) => (
          <div
            key={w.id}
            ref={(el) => {
              if (el) items.current.set(w.id, el);
              else items.current.delete(w.id);
            }}
            style={w.type === 'group' ? undefined : { height: Math.min(w.layout.h * PITCH_Y - GRID_GAP_PX, 520) }}
          >
            {renderItem(w, { dragging: false })}
          </div>
        ))}
      </div>
    );
  }

  const layouts = new Map((view?.preview ?? widgets).map((w) => [w.id, w.layout]));
  let rows = layoutBottom([...layouts.values()]);
  if (view) rows = Math.max(rows, Math.ceil((view.rect.top + view.rect.height) / PITCH_Y)) + 3;

  return (
    <div ref={gridRef} className={clsx('relative', className)} style={{ height: Math.max(0, rows * PITCH_Y - GRID_GAP_PX) }}>
      {view && (
        <div
          aria-hidden
          className="absolute rounded-lg border-2 border-dashed border-accent-400/50 bg-accent-500/[0.07] transition-[left,top,width,height] duration-150 ease-out"
          style={cellStyle(view.target)}
        />
      )}
      {widgets.map((w) => {
        const dragged = view?.id === w.id;
        const layout = layouts.get(w.id) ?? w.layout;
        return (
          <div
            key={w.id}
            ref={(el) => {
              if (el) items.current.set(w.id, el);
              else items.current.delete(w.id);
            }}
            data-widget-id={w.id}
            data-dragging={dragged || undefined}
            tabIndex={canArrange ? 0 : undefined}
            role={canArrange ? 'group' : undefined}
            aria-roledescription={canArrange ? 'movable widget' : undefined}
            aria-label={canArrange ? `${itemLabel(w)}. Arrow keys move it, Shift + arrow keys resize it.` : undefined}
            onKeyDown={canArrange ? (e) => onItemKey(e, w) : undefined}
            className={clsx(
              'group/item absolute rounded-lg outline-none has-[[data-dragging]]:z-[11]',
              !dragged && 'transition-[left,top,width,height] duration-200 ease-out',
              dragged && 'z-[12] opacity-90 shadow-2xl shadow-black/70',
              canArrange && 'focus-visible:ring-2 focus-visible:ring-accent-400/70',
            )}
            style={dragged ? view.rect : cellStyle(layout)}
          >
            {renderItem(w, { dragging: dragged, handleProps: canArrange ? handleFor(w.id) : undefined })}
            {canArrange && (
              <div
                aria-hidden
                title="Drag to resize"
                onPointerDown={(e) => drag.begin(e, w, 'resize')}
                className={clsx(
                  'absolute right-0 bottom-0 z-[5] flex size-5 cursor-nwse-resize touch-none items-end justify-end p-[5px] text-zinc-500 transition-opacity hover:text-accent-300',
                  dragged && view.mode === 'resize' ? 'text-accent-300 opacity-100' : 'opacity-50 group-hover/item:opacity-100',
                )}
              >
                <svg viewBox="0 0 8 8" className="size-2" fill="none">
                  <path d="M7.5 1.5l-6 6M7.5 4.5l-3 3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
              </div>
            )}
          </div>
        );
      })}
      <div aria-live="polite" className="sr-only">
        {announcement}
      </div>
    </div>
  );
}
