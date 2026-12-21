// Session Replay demo (2/3): where things are on the shop's pages, so that the simulated pointer
// moves, clicks and scrolls land on the elements they name. The boxes in layout.json are measured
// in Chromium by measure-layout.ts from the same pages that dom.ts records.
import { readFileSync } from 'node:fs';

export interface Viewport {
  w: number;
  h: number;
  mobile: boolean;
}

export const VIEWPORTS = {
  d1440: { w: 1440, h: 790, mobile: false },
  d1536: { w: 1536, h: 730, mobile: false },
  d1280: { w: 1280, h: 720, mobile: false },
  m390: { w: 390, h: 664, mobile: true },
  m412: { w: 412, h: 839, mobile: true },
} satisfies Record<string, Viewport>;
export type ViewportName = keyof typeof VIEWPORTS;

/** The account link's texts the visits use: signed out, then the first names of signed-in shoppers. */
export const NAV_LABELS = ['Sign in', 'Maya', 'Liam', 'Noah', 'Zoe', 'Omar', 'Ines', 'Kenji', 'Priya', 'Lucas', 'Hana'];
/** The cart counts the layouts cover. */
export const MAX_CART = 3;
/** The header the page layouts are measured with. */
export const BASE_HEADER = 'Sign in:0';
export const HEADER_KEYS = ['brand', 'nav-shop', 'nav-search', 'nav-account', 'nav-cart'];

export type Box = [x: number, y: number, w: number, h: number];

export interface LayoutData {
  v: 1;
  viewports: Record<
    string,
    {
      /** Page states: the footer's bottom (the page height) and the named elements, in page coordinates. */
      pages: Record<string, { fb: number; b: Record<string, Box> }>;
      /** The sticky header per "label:count": its height and its links, in viewport coordinates. */
      headers: Record<string, { hh: number; b: Record<string, Box> }>;
    }
  >;
}

export interface Placed {
  box: Box;
  /** In the sticky header: the box is in viewport coordinates and does not scroll. */
  fixed: boolean;
}

export class Layout {
  /** Lookups that had no measured box (the demo test expects none). */
  misses = 0;

  constructor(private data: LayoutData) {}

  static load(): Layout {
    return new Layout(JSON.parse(readFileSync(new URL('./layout.json', import.meta.url), 'utf8')) as LayoutData);
  }

  private header(vp: ViewportName, label: string, count: number) {
    const v = this.data.viewports[vp];
    const header = v?.headers[`${label}:${Math.min(count, MAX_CART)}`];
    if (!header) this.misses++;
    return header ?? v?.headers[BASE_HEADER] ?? { hh: 64, b: {} };
  }

  /** How far the page content moves down when the header is taller than the measured one. */
  private shift(vp: ViewportName, label: string, count: number): number {
    return this.header(vp, label, count).hh - (this.data.viewports[vp]?.headers[BASE_HEADER]?.hh ?? 64);
  }

  /** The box of a named element on a page state, with the given account link text and cart count. */
  place(vp: ViewportName, page: string, key: string, label: string, count: number): Placed {
    if (HEADER_KEYS.includes(key)) {
      const box = this.header(vp, label, count).b[key];
      if (box) return { box, fixed: true };
    } else {
      const box = this.data.viewports[vp]?.pages[page]?.b[key];
      if (box) return { box: [box[0], box[1] + this.shift(vp, label, count), box[2], box[3]], fixed: false };
    }
    this.misses++;
    const { w, h } = VIEWPORTS[vp];
    return { box: [w / 2 - 60, h / 2 - 20, 120, 40], fixed: true };
  }

  /** The document's scroll height on a page state. */
  pageHeight(vp: ViewportName, page: string, label: string, count: number): number {
    const fb = this.data.viewports[vp]?.pages[page]?.fb;
    if (fb === undefined) this.misses++;
    return Math.max(VIEWPORTS[vp].h, Math.round((fb ?? VIEWPORTS[vp].h) + this.shift(vp, label, count)));
  }

  headerHeight(vp: ViewportName, label: string, count: number): number {
    return this.header(vp, label, count).hh;
  }
}
