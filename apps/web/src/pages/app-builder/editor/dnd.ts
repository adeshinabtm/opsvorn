// Pointer geometry for the design canvas: which grid is under the pointer and which cell it is on.
import { APP_GAP_PX, APP_GRID_COLUMNS, APP_LIMITS, APP_ROW_PX } from '@shared/appbuilder';

export interface Ghost {
  parent: string | null;
  slot: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
  /** False when the component cannot go there (a modal in a container, a container in itself). */
  ok: boolean;
}

export const COMPONENT_MIME = 'application/x-opsvorn-app-component';

/** The palette item being dragged (dataTransfer data cannot be read until the drop). */
export const paletteDrag: { type: string | null } = { type: null };

/** The innermost design grid under the pointer, skipping grids inside the component `exclude`. */
export function gridAt(clientX: number, clientY: number, exclude?: string): HTMLElement | null {
  for (const el of document.elementsFromPoint(clientX, clientY)) {
    const grid = el.closest<HTMLElement>('[data-design-grid]');
    if (!grid) continue;
    if (exclude && grid.closest(`[data-design-id="${CSS.escape(exclude)}"]`)) continue;
    return grid;
  }
  return null;
}

export const gridTarget = (grid: HTMLElement) => ({ parent: grid.dataset.parent || null, slot: grid.dataset.slot || null });

const columnWidth = (grid: HTMLElement) => (grid.getBoundingClientRect().width - APP_GAP_PX * (APP_GRID_COLUMNS - 1)) / APP_GRID_COLUMNS;

/** The cell for a component of width `w` whose top-left corner is `off` px up-left of the pointer. */
export function cellAt(grid: HTMLElement, clientX: number, clientY: number, w: number, offX = 0, offY = 0) {
  const r = grid.getBoundingClientRect();
  const x = Math.round((clientX - offX - r.left) / (columnWidth(grid) + APP_GAP_PX));
  const y = Math.round((clientY - offY - r.top) / (APP_ROW_PX + APP_GAP_PX));
  return { x: Math.max(0, Math.min(APP_GRID_COLUMNS - w, x)), y: Math.max(0, Math.min(APP_LIMITS.maxY, y)) };
}

/** Width and height in cells for an item resized so its bottom-right corner is at the pointer. */
export function sizeAt(item: HTMLElement, clientX: number, clientY: number, x: number) {
  const grid = item.parentElement as HTMLElement;
  const r = item.getBoundingClientRect();
  const w = Math.round((clientX - r.left + APP_GAP_PX) / (columnWidth(grid) + APP_GAP_PX));
  const h = Math.round((clientY - r.top + APP_GAP_PX) / (APP_ROW_PX + APP_GAP_PX));
  return { w: Math.max(1, Math.min(APP_GRID_COLUMNS - x, w)), h: Math.max(1, Math.min(APP_LIMITS.maxH, h)) };
}

/** True while focus is in something that takes typing (shortcuts stay out of its way). */
export function typingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.closest('[role="dialog"]') !== null;
}
