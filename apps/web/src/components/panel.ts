import { useLayoutEffect, useRef } from 'react';

let openOverlays = 0;
const overlayListeners = new Set<() => void>();

/** Stops the page behind a dialog from scrolling. Every full-screen layer calls it, so open panels know to move below. */
export function useBodyLock(active: boolean) {
  useLayoutEffect(() => {
    if (!active) return;
    openOverlays++;
    document.body.style.overflow = 'hidden';
    overlayListeners.forEach((fn) => fn());
    return () => {
      openOverlays--;
      if (openOverlays <= 0) document.body.style.overflow = '';
      overlayListeners.forEach((fn) => fn());
    };
  }, [active]);
}

export const PANEL_CLASS =
  'fixed z-40 max-w-[calc(100vw-1.5rem)] animate-pop-in overflow-visible rounded-lg border border-zinc-700/80 bg-zinc-900 text-zinc-300 shadow-2xl shadow-black/60';
const PANEL_GAP = 4;
const PANEL_MARGIN = 12;

/**
 * Shows a panel next to its parent element. The panel goes into the browser's top layer, so a scrolling
 * table or dialog around it can't cut it off, while it stays in place in the document for focus order and
 * outside-click checks. It opens towards the side with room and scrolls when it is taller than that.
 */
export function useAnchoredPanel(
  open: boolean,
  { align = 'left', side = 'below', matchWidth = false }: { align?: 'left' | 'right'; side?: 'below' | 'right'; matchWidth?: boolean } = {},
) {
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = panel.current;
    const anchor = el?.parentElement;
    if (!open || !el || !anchor) return;
    const dialogs = openOverlays;
    const place = () => {
      const a = anchor.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = window.innerHeight;
      const clamp = (n: number, max: number) => Math.max(PANEL_MARGIN, Math.min(max, n));
      const scrolled = el.scrollTop;
      Object.assign(el.style, { inset: 'auto', maxHeight: '', overflowY: '' });
      if (matchWidth) el.style.width = `${Math.min(Math.max(a.width, 224), width - 2 * PANEL_MARGIN)}px`;
      const wanted = el.offsetHeight;
      const below = height - a.bottom - PANEL_GAP - PANEL_MARGIN;
      const above = a.top - PANEL_GAP - PANEL_MARGIN;
      const up = side === 'below' && wanted > below && above > below;
      const room = side === 'right' ? height - 2 * PANEL_MARGIN : up ? above : below;
      if (wanted > room) Object.assign(el.style, { maxHeight: `${Math.max(room, 120)}px`, overflowY: 'auto' });
      const left = side === 'right' ? a.right + PANEL_GAP : align === 'right' ? a.right - el.offsetWidth : a.left;
      const top = side === 'right' ? clamp(a.top, height - el.offsetHeight - PANEL_MARGIN) : up ? a.top - PANEL_GAP - el.offsetHeight : a.bottom + PANEL_GAP;
      el.style.left = `${clamp(left, width - el.offsetWidth - PANEL_MARGIN)}px`;
      el.style.top = `${top}px`;
      el.style.visibility = a.bottom < 0 || a.top > height ? 'hidden' : '';
      el.scrollTop = scrolled;
    };
    // A dialog opened from the panel belongs above it, so the panel leaves the top layer until that closes.
    const layer = () => {
      const covered = openOverlays > dialogs;
      if (covered && el.popover) el.popover = null;
      else if (!covered && !el.popover && 'showPopover' in el) {
        el.popover = 'manual';
        el.showPopover();
      }
      place();
    };
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node && el.contains(e.target))) place();
    };
    layer();
    overlayListeners.add(layer);
    const observer = new ResizeObserver(place);
    observer.observe(el);
    observer.observe(anchor);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      overlayListeners.delete(layer);
      observer.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, align, side, matchWidth]);
  return panel;
}
