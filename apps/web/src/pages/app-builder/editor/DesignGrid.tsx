// Design-mode grids: each component wrapped for selection, with the name chip (drag to move), the
// resize handle and the drop preview. The canvas provides the shared state through DesignContext.
import type { AppComponent } from '@shared/appbuilder';
import type { Scope } from '@shared/appbuilder-expr';
import { clsx } from 'clsx';
import { EyeOff, GripVertical, Smartphone } from 'lucide-react';
import { createContext, useContext, type PointerEvent as ReactPointerEvent } from 'react';
import { RenderComponent, type GridRenderer } from '../runtime/Canvas';
import { cellStyle, childrenOf, GRID_STYLE, gridRows, rowsHeight } from '../runtime/layout';
import { isHidden } from '../runtime/props';
import type { AppRuntime } from '../runtime/store';
import type { Ghost } from './dnd';

export interface DesignState {
  rt: AppRuntime;
  scope: Scope;
  grid: GridRenderer;
  selected: string | null;
  ghost: Ghost | null;
  dragId: string | null;
  resize: { id: string; w: number; h: number } | null;
  startMove: (e: ReactPointerEvent, comp: AppComponent) => void;
  startResize: (e: ReactPointerEvent, comp: AppComponent, free: boolean) => void;
}

export const DesignContext = createContext<DesignState | null>(null);

const useDesign = () => useContext(DesignContext)!;

const layoutStyle = (layout: AppComponent['layout']) => cellStyle({ id: '', type: '', props: {}, layout });

/** One grid: the page (parent null), a container, a form, a modal or one tab of a tabs component. */
export function DesignGrid({ parent, slot }: { parent: string | null; slot: string | null }) {
  const d = useDesign();
  const kids = childrenOf(d.rt.def, parent, slot);
  const ghost = d.ghost && d.ghost.parent === parent && d.ghost.slot === slot ? d.ghost : null;
  const used = Math.max(
    gridRows(kids.map((c) => ({ c: d.resize?.id === c.id ? { ...c, layout: { ...c.layout, h: d.resize.h } } : c, y: c.layout.y }))),
    ghost ? ghost.y + ghost.h : 0,
  );
  // The page keeps empty rows below the last component to drop into; containers fill their box.
  const rows = parent ? Math.max(used, 1) : Math.max(used + 6, 12);
  return (
    <div
      data-design-grid=""
      data-parent={parent ?? ''}
      data-slot={slot ?? ''}
      style={{ ...GRID_STYLE, gridTemplateRows: `repeat(${rows}, ${GRID_STYLE.gridAutoRows})` }}
      className={clsx('relative', parent && 'min-h-full rounded-md', parent && ghost && 'bg-accent-500/5 outline-1 outline-offset-2 outline-accent-500/40 outline-dashed')}
    >
      {parent && kids.length === 0 && !ghost && (
        <div className="pointer-events-none col-span-full row-span-full flex items-center justify-center rounded-md border border-dashed border-zinc-800 text-[11px] text-zinc-600">
          Drop components here
        </div>
      )}
      {kids.map((c) => (
        <DesignItem key={c.id} comp={c} />
      ))}
      {ghost && (
        <div
          style={layoutStyle(ghost)}
          className={clsx('pointer-events-none z-40 rounded-lg border-2 border-dashed', ghost.ok ? 'border-accent-400/80 bg-accent-500/10' : 'border-rose-500/80 bg-rose-500/10')}
        />
      )}
    </div>
  );
}

const MODAL_WIDTH: Record<string, string> = { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' };

/**
 * One component on the canvas. Modals (`free`) are drawn below the page at their own width and
 * height instead of on a grid.
 */
export function DesignItem({ comp, free = false }: { comp: AppComponent; free?: boolean }) {
  const d = useDesign();
  const selected = d.selected === comp.id;
  const hidden = isHidden(comp, d.scope);
  const layout = d.resize?.id === comp.id ? { ...comp.layout, w: d.resize.w, h: d.resize.h } : comp.layout;
  const chipInside = free || (Boolean(comp.parent) && comp.layout.y === 0);
  const size = typeof comp.props.size === 'string' ? comp.props.size : 'md';
  return (
    <div
      data-design-id={comp.id}
      style={free ? { height: rowsHeight(layout.h) } : layoutStyle(layout)}
      className={clsx(
        'relative rounded-xl',
        free && clsx('mx-auto w-full', MODAL_WIDTH[size] ?? MODAL_WIDTH.md),
        d.dragId === comp.id && 'opacity-30',
        selected ? 'z-20 outline-2 outline-offset-2 outline-accent-400' : 'hover:outline-1 hover:outline-offset-2 hover:outline-accent-400/50',
      )}
    >
      <div className={clsx('h-full', hidden && 'opacity-35')}>
        <RenderComponent rt={d.rt} comp={comp} scope={d.scope} design grid={d.grid} />
      </div>
      {(hidden || comp.mobileHidden) && (
        <span className="pointer-events-none absolute right-1.5 bottom-1.5 z-10 flex items-center gap-1 rounded bg-zinc-900/90 px-1.5 py-0.5 text-[10px] text-zinc-400 ring-1 ring-zinc-800">
          {hidden ? <EyeOff className="size-3" /> : <Smartphone className="size-3" />}
          {hidden ? 'Hidden' : 'Desktop only'}
        </span>
      )}
      {selected && (
        <>
          <button
            type="button"
            data-design-handle="move"
            title={free ? comp.id : 'Drag to move'}
            onPointerDown={(e) => d.startMove(e, comp)}
            className={clsx(
              'absolute z-30 flex items-center gap-1 rounded-md bg-accent-500 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white shadow-lg shadow-black/40',
              free ? 'cursor-default' : 'cursor-move',
              chipInside ? 'top-1 right-1' : 'left-0 -top-[22px]',
            )}
          >
            {!free && <GripVertical className="size-3" />}
            {comp.id}
          </button>
          <span
            data-design-handle="resize"
            role="presentation"
            title="Drag to resize"
            onPointerDown={(e) => d.startResize(e, comp, free)}
            className={clsx(
              'absolute z-30 rounded-sm border-2 border-accent-400 bg-zinc-950',
              free ? '-bottom-1.5 left-1/2 h-2.5 w-6 -translate-x-1/2 cursor-ns-resize' : '-right-1.5 -bottom-1.5 size-3 cursor-nwse-resize',
            )}
          />
        </>
      )}
    </div>
  );
}
