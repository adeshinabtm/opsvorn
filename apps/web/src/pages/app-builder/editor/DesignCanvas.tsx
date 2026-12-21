// The editor canvas: the draft drawn live. Clicking selects (only the selected component reacts to
// the pointer), the name chip drags a component to another place or container, the corner handle
// resizes it, and palette items drop onto any grid.
import { componentSpec, type AppComponent, type AppDefinition } from '@shared/appbuilder';
import { dropError, moveComponent, setLayout, type DropTarget } from '@shared/appbuilder-edit';
import { clsx } from 'clsx';
import { AppWindow, MousePointerClick } from 'lucide-react';
import { useRef, useState, useSyncExternalStore, type DragEvent, type PointerEvent as ReactPointerEvent, type SyntheticEvent } from 'react';
import { toast } from '../../../lib/toast';
import { QueryErrors, WIDTHS, type GridRenderer } from '../runtime/Canvas';
import { childrenOf, modalsOf } from '../runtime/layout';
import { RunDialog } from '../runtime/RunDialog';
import type { AppRuntime } from '../runtime/store';
import { cellAt, COMPONENT_MIME, gridAt, gridTarget, paletteDrag, sizeAt, type Ghost } from './dnd';
import { DesignContext, DesignGrid, DesignItem, type DesignState } from './DesignGrid';
import type { EditorState } from './useEditor';

const itemOf = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLElement>('[data-design-id]') : null);
const onHandle = (t: EventTarget | null) => t instanceof Element && t.closest('[data-design-handle]') !== null;
/** The page modal a component sits in, if any. */
function modalOf(def: AppDefinition, id: string): string | null {
  const byId = new Map(def.components.map((c) => [c.id, c]));
  let c = byId.get(id);
  for (let i = 0; c && i < 64; i++) {
    if (c.type === 'modal' && !c.parent) return c.id;
    c = c.parent ? byId.get(c.parent) : undefined;
  }
  return null;
}

const sameGhost = (a: Ghost | null, b: Ghost | null) =>
  a === b || (a !== null && b !== null && a.parent === b.parent && a.slot === b.slot && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.ok === b.ok);

export function DesignCanvas({ rt, ed, onAdd }: { rt: AppRuntime; ed: EditorState; onAdd: (type: string, target?: DropTarget) => void }) {
  useSyncExternalStore(rt.subscribe, rt.getVersion);
  const [ghost, setGhostState] = useState<Ghost | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [resize, setResize] = useState<DesignState['resize']>(null);
  const suppressClick = useRef(false);
  const edRef = useRef(ed);
  edRef.current = ed;
  const setGhost = (g: Ghost | null) => setGhostState((prev) => (sameGhost(prev, g) ? prev : g));

  const swallowNextClick = () => {
    suppressClick.current = true;
    setTimeout(() => (suppressClick.current = false), 0);
  };

  /** Pointer drag that starts after a few pixels, so a plain click still selects. */
  const track = (e: ReactPointerEvent, onMove: (ev: PointerEvent) => void, onEnd: (ok: boolean) => void, threshold: number) => {
    const sx = e.clientX;
    const sy = e.clientY;
    let active = threshold === 0;
    const move = (ev: PointerEvent) => {
      if (!active && Math.hypot(ev.clientX - sx, ev.clientY - sy) < threshold) return;
      if (!active) document.body.classList.add('select-none');
      active = true;
      onMove(ev);
    };
    const finish = (ok: boolean) => () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      document.body.classList.remove('select-none');
      if (!active) return;
      swallowNextClick();
      onEnd(ok);
    };
    const up = finish(true);
    const cancel = finish(false);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  };

  const startMove = (e: ReactPointerEvent, comp: AppComponent) => {
    if (e.button !== 0 || (comp.type === 'modal' && !comp.parent)) return;
    const item = itemOf(e.target);
    if (!item) return;
    const r = item.getBoundingClientRect();
    const off = { x: Math.min(e.clientX - r.left, r.width / 2), y: Math.min(e.clientY - r.top, 24) };
    let last: Ghost | null = null;
    track(
      e,
      (ev) => {
        setDragId(comp.id);
        const grid = gridAt(ev.clientX, ev.clientY, comp.id);
        if (!grid) {
          last = null;
          setGhost(null);
          return;
        }
        const t = gridTarget(grid);
        const cell = cellAt(grid, ev.clientX, ev.clientY, comp.layout.w, off.x, off.y);
        last = { ...t, ...cell, w: comp.layout.w, h: comp.layout.h, ok: !dropError(edRef.current.def, comp.type, t, comp.id) };
        setGhost(last);
      },
      (ok) => {
        setDragId(null);
        setGhost(null);
        const g = last;
        if (!ok || !g) return;
        if (!g.ok) {
          toast.error(dropError(edRef.current.def, comp.type, g, comp.id) ?? 'The component cannot go there');
          return;
        }
        const same = g.parent === (comp.parent ?? null) && g.slot === (comp.slot ?? null) && g.x === comp.layout.x && g.y === comp.layout.y;
        if (!same) edRef.current.apply((d) => moveComponent(d, comp.id, { parent: g.parent, slot: g.slot, x: g.x, y: g.y }));
        edRef.current.select(comp.id);
      },
      5,
    );
  };

  const startResize = (e: ReactPointerEvent, comp: AppComponent, free: boolean) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const item = itemOf(e.target);
    if (!item) return;
    let last = { w: comp.layout.w, h: comp.layout.h };
    track(
      e,
      (ev) => {
        const s = sizeAt(item, ev.clientX, ev.clientY, comp.layout.x);
        last = free ? { w: comp.layout.w, h: s.h } : s;
        setResize((prev) => (prev && prev.w === last.w && prev.h === last.h ? prev : { id: comp.id, ...last }));
      },
      (ok) => {
        setResize(null);
        if (ok && (last.w !== comp.layout.w || last.h !== comp.layout.h)) edRef.current.apply((d) => setLayout(d, comp.id, last));
      },
      0,
    );
  };

  // Components that are not selected take no input: the first click selects them.
  const capture = (e: SyntheticEvent) => {
    if (onHandle(e.target)) return;
    const item = itemOf(e.target);
    if (!item || item.dataset.designId === ed.selected) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onClickCapture = (e: SyntheticEvent) => {
    if (suppressClick.current) {
      suppressClick.current = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (onHandle(e.target)) return;
    const item = itemOf(e.target);
    if (!item) {
      if (e.target instanceof Element && !e.target.closest('[role="dialog"]')) ed.select(null);
      return;
    }
    const id = item.dataset.designId!;
    if (id === ed.selected) return;
    e.preventDefault();
    e.stopPropagation();
    ed.select(id);
  };
  const onPointerDownCapture = (e: ReactPointerEvent) => {
    if (onHandle(e.target)) return;
    const item = itemOf(e.target);
    if (!item || item.dataset.designId === ed.selected) return;
    const comp = rt.def.components.find((c) => c.id === item.dataset.designId);
    e.stopPropagation();
    if (comp) startMove(e, comp);
  };

  const paletteTarget = (e: DragEvent, type: string): Ghost | null => {
    const grid = gridAt(e.clientX, e.clientY);
    if (!grid) return null;
    const size = componentSpec(type)?.defaultSize ?? { w: 4, h: 4 };
    const t = type === 'modal' ? { parent: null, slot: null } : gridTarget(grid);
    const cell = cellAt(grid, e.clientX, e.clientY, size.w, 12, 12);
    return { ...t, ...cell, ...size, ok: !dropError(ed.def, type, t) };
  };
  const onDragOver = (e: DragEvent) => {
    const type = paletteDrag.type;
    if (!type) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setGhost(type === 'modal' ? null : paletteTarget(e, type));
  };
  const onDrop = (e: DragEvent) => {
    const type = e.dataTransfer.getData(COMPONENT_MIME) || paletteDrag.type;
    paletteDrag.type = null;
    setGhost(null);
    if (!type) return;
    e.preventDefault();
    const g = type === 'modal' ? null : paletteTarget(e, type);
    if (g && !g.ok) return void toast.error(dropError(ed.def, type, g) ?? 'The component cannot go there');
    onAdd(type, g ? { parent: g.parent, slot: g.slot, x: g.x, y: g.y } : undefined);
  };

  const scope = rt.scope();
  const grid: GridRenderer = (parent, slot) => <DesignGrid parent={parent} slot={slot} />;
  const state: DesignState = { rt, scope, grid, selected: ed.selected, ghost, dragId, resize, startMove, startResize };
  const modals = modalsOf(rt.def);
  const activeModal = ed.selected ? modalOf(rt.def, ed.selected) : null;
  return (
    <DesignContext value={state}>
      <div
        data-design-canvas=""
        className="relative min-h-0 flex-1 overflow-auto bg-zinc-950 bg-[radial-gradient(circle,rgba(82,82,91,0.28)_1px,transparent_1px)] [background-size:18px_18px]"
        onMouseDownCapture={capture}
        onPointerDownCapture={onPointerDownCapture}
        onClickCapture={onClickCapture}
        onDoubleClickCapture={capture}
        onDragOver={onDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setGhost(null);
        }}
        onDrop={onDrop}
      >
        <div className={clsx('mx-auto w-full px-6 pt-8 pb-16', WIDTHS[rt.def.settings?.maxWidth ?? 'wide'])}>
          <QueryErrors rt={rt} />
          <div className="relative">
            <DesignGrid parent={null} slot={null} />
            {childrenOf(rt.def, null).length === 0 && !ghost && (
              <div className="pointer-events-none absolute inset-x-0 top-16 flex flex-col items-center gap-2 text-center text-sm text-zinc-500">
                <MousePointerClick className="size-6 text-zinc-600" />
                Drag components here from the left panel, or click one to add it
              </div>
            )}
          </div>
          {modals.length > 0 && (
            <section className="mt-4 border-t border-dashed border-zinc-800 pt-4">
              <h3 className="mb-3 flex items-center gap-1.5 text-[11px] font-medium text-zinc-500">
                <AppWindow className="size-3.5" />
                Modals open with an “Open modal” action
              </h3>
              <div className="flex flex-col gap-8">
                {modals.map((m) => (
                  <div key={m.id} className={clsx('transition-opacity', activeModal && activeModal !== m.id && 'opacity-60')}>
                    <DesignItem comp={m} free />
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
        <RunDialog pending={rt.pendingAsk} onSettle={rt.settleAsk} />
      </div>
    </DesignContext>
  );
}
