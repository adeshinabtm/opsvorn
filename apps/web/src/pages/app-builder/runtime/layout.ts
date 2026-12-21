// Grid placement: which components sit on which grid, collapsing rows of hidden components and
// stacking on narrow screens.
import { APP_GAP_PX, APP_GRID_COLUMNS, APP_ROW_PX, type AppComponent, type AppDefinition } from '@shared/appbuilder';
import type { CSSProperties } from 'react';

/** Components placed directly on a grid: the page (null), a container, a form, a modal or one tab. */
export function childrenOf(def: AppDefinition, parent: string | null, slot?: string | null): AppComponent[] {
  return def.components.filter((c) => {
    if ((c.parent ?? null) !== parent) return false;
    if (parent === null && c.type === 'modal') return false;
    return slot === undefined || (c.slot ?? null) === slot;
  });
}

export const modalsOf = (def: AppDefinition) => def.components.filter((c) => c.type === 'modal' && !c.parent);

export interface Placed {
  c: AppComponent;
  y: number;
}

/**
 * Removes rows that only hidden components cover, so the components below move up. Rows nothing
 * covers stay: the author left them empty on purpose.
 */
export function compactRows(visible: AppComponent[], hidden: AppComponent[]): Placed[] {
  if (!hidden.length) return visible.map((c) => ({ c, y: c.layout.y }));
  const used = new Set<number>();
  for (const c of visible) for (let r = c.layout.y; r < c.layout.y + c.layout.h; r++) used.add(r);
  const dropped: number[] = [];
  const seen = new Set<number>();
  for (const c of hidden) {
    for (let r = c.layout.y; r < c.layout.y + c.layout.h && r < c.layout.y + 400; r++) {
      if (!used.has(r) && !seen.has(r)) {
        seen.add(r);
        dropped.push(r);
      }
    }
  }
  dropped.sort((a, b) => a - b);
  const shift = (y: number) => {
    let n = 0;
    for (const r of dropped) if (r < y) n++;
    return n;
  };
  return visible.map((c) => ({ c, y: c.layout.y - shift(c.layout.y) }));
}

/** Reading order for stacking on a narrow screen. */
export const readingOrder = (list: AppComponent[]) => [...list].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);

export const rowsHeight = (rows: number) => (rows <= 0 ? 0 : rows * APP_ROW_PX + (rows - 1) * APP_GAP_PX);

export const GRID_STYLE: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: `repeat(${APP_GRID_COLUMNS}, minmax(0, 1fr))`,
  gridAutoRows: `${APP_ROW_PX}px`,
  gap: `${APP_GAP_PX}px`,
};

export function cellStyle(c: AppComponent, y = c.layout.y): CSSProperties {
  const x = Math.max(0, Math.min(APP_GRID_COLUMNS - 1, c.layout.x));
  const w = Math.max(1, Math.min(APP_GRID_COLUMNS - x, c.layout.w));
  return { gridColumn: `${x + 1} / span ${w}`, gridRow: `${y + 1} / span ${Math.max(1, c.layout.h)}`, minWidth: 0, minHeight: 0 };
}

/** Rows a grid needs to show every child. */
export const gridRows = (list: Array<{ c: AppComponent; y: number }>) => list.reduce((m, p) => Math.max(m, p.y + p.c.layout.h), 0);
