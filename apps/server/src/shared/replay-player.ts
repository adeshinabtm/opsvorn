// Session Replay player engine, shared by the web player and the tests. ReplayTimeline indexes the
// records of a session's segments (pure data: events, logs, pointer positions, inactivity, views);
// ReplayRenderer rebuilds the recorded page in a document at any point in time, from the latest
// full snapshot before it plus every later change of the same page.
//
// Recordings are untrusted input (anyone holding an app's client token can send segments), so the
// renderer only creates inert content: scripts become comments; iframes, objects and embeds become
// placeholders; event handler attributes, javascript: and blob: URLs, srcdoc, <base href>, link
// prefetches and http-equiv are dropped. The web player also renders into an iframe sandboxed
// without allow-scripts, so that nothing in a recording can ever run.

import {
  REPLAY_ACTIVE_KINDS,
  REPLAY_INACTIVITY_MS,
  REPLAY_RAGE_CLICKS,
  REPLAY_RAGE_WINDOW_MS,
  type ReplayDocumentNode,
  type ReplayElementNode,
  type ReplayFullRecord,
  type ReplayMetaRecord,
  type ReplayNode,
  type ReplayRecord,
  type ReplayRecordKind,
  type ReplaySegmentData,
  type ReplayShadowNode,
} from './replay';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

/** Records that change what the page looks like, replayed in the recorder's order. */
const DOM_KINDS: ReadonlySet<ReplayRecordKind> = new Set<ReplayRecordKind>(['meta', 'full', 'mut', 'scroll', 'input', 'vp', 'vis', 'css', 'focus', 'adopt']);

// ---------------------------------------------------------------- timeline

export interface ReplayStreamEntry {
  /** Playback time: the record time, never earlier than the previous change of the same page. */
  t: number;
  r: ReplayRecord;
  page: string;
  viewId: string;
}

export type ReplayEventKind = 'click' | 'dead' | 'rage' | 'error' | 'warn' | 'input' | 'hidden' | 'visible' | 'resize' | 'view' | 'tab';

export interface ReplayTimelineEvent {
  t: number;
  kind: ReplayEventKind;
  page: string;
  viewId: string;
  /** Element description (clicks, input), message (logs) or URL (views). */
  label?: string;
  /** Viewport position (clicks). */
  x?: number;
  y?: number;
  /** Recorded node (clicks, input). */
  id?: number;
}

export interface ReplayLogEntry {
  t: number;
  level: 'warn' | 'error';
  message: string;
  page: string;
  viewId: string;
}

/** A stretch of the replay showing one view of one page (tab). */
export interface ReplayViewSpan {
  viewId: string;
  page: string;
  url: string | null;
  from: number;
  to: number;
}

interface PointerTrack {
  t: number[];
  x: number[];
  y: number[];
}

/** First index in a sorted array whose value is greater than `t`. */
function upper(n: number, at: (i: number) => number, t: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at(mid) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class ReplayTimeline {
  /** Page changes of every tab, in playback order. */
  readonly stream: ReplayStreamEntry[];
  /** Clicks, logs, view and tab changes, in time order. */
  readonly events: ReplayTimelineEvent[];
  readonly logs: ReplayLogEntry[];
  /** Stretches without user activity longer than REPLAY_INACTIVITY_MS. */
  readonly gaps: Array<{ from: number; to: number }>;
  readonly views: ReplayViewSpan[];
  readonly start: number;
  readonly end: number;
  /** Stream indexes of the full snapshots. */
  private readonly fulls: number[] = [];
  private readonly metas = new Map<number, ReplayMetaRecord>();
  private readonly pointers = new Map<string, PointerTrack>();
  private readonly positions = new Map<ReplayRecord, number>();

  constructor(segments: readonly ReplaySegmentData[]) {
    const pages = new Map<string, ReplaySegmentData[]>();
    for (const s of segments) {
      if (!s || !Array.isArray(s.records)) continue;
      const list = pages.get(s.page);
      if (list) list.push(s);
      else pages.set(s.page, [s]);
    }
    const streams: ReplayStreamEntry[][] = [];
    const events: ReplayTimelineEvent[] = [];
    const logs: ReplayLogEntry[] = [];
    const activity: number[] = [];
    let first = Infinity;
    let last = -Infinity;
    for (const [page, list] of pages) {
      list.sort((a, b) => a.seq - b.seq);
      const out: ReplayStreamEntry[] = [];
      const samples: Array<[number, number, number]> = [];
      const bursts = new Map<number, number[]>();
      const seen = new Set<number>();
      let typing: { ev: ReplayTimelineEvent; last: number } | null = null;
      let at = -Infinity;
      for (const seg of list) {
        if (seen.has(seg.seq)) continue;
        seen.add(seg.seq);
        const viewId = seg.viewId;
        for (const r of seg.records) {
          if (!r || typeof r.t !== 'number' || !Number.isFinite(r.t)) continue;
          if (r.t < first) first = r.t;
          if (r.t > last) last = r.t;
          if (DOM_KINDS.has(r.k)) {
            // Segment times are corrected for clock skew one by one: never let a change move before
            // the one recorded ahead of it.
            at = Math.max(at, r.t);
            out.push({ t: at, r, page, viewId });
          }
          if (REPLAY_ACTIVE_KINDS.has(r.k) && r.k !== 'move') activity.push(r.t);
          switch (r.k) {
            case 'move':
              for (const p of r.p) {
                if (!Array.isArray(p) || p.length < 3) continue;
                samples.push([r.t + p[2], p[0], p[1]]);
                activity.push(r.t + p[2]);
                if (r.t + p[2] > last) last = r.t + p[2];
              }
              break;
            case 'click': {
              samples.push([r.t, r.x, r.y]);
              events.push({ t: r.t, kind: 'click', page, viewId, label: r.tg, x: r.x, y: r.y, id: r.id });
              const times = (bursts.get(r.id) ?? []).filter((t) => r.t - t <= REPLAY_RAGE_WINDOW_MS);
              times.push(r.t);
              if (times.length >= REPLAY_RAGE_CLICKS) {
                events.push({ t: r.t, kind: 'rage', page, viewId, label: r.tg, x: r.x, y: r.y, id: r.id });
                bursts.delete(r.id);
              } else bursts.set(r.id, times);
              break;
            }
            case 'dead':
              events.push({ t: r.t, kind: 'dead', page, viewId, label: r.tg, x: r.x, y: r.y, id: r.id });
              break;
            case 'log':
              logs.push({ t: r.t, level: r.l === 'error' ? 'error' : 'warn', message: String(r.m ?? ''), page, viewId });
              events.push({ t: r.t, kind: r.l === 'error' ? 'error' : 'warn', page, viewId, label: String(r.m ?? '') });
              break;
            case 'vis':
              events.push({ t: r.t, kind: r.v ? 'visible' : 'hidden', page, viewId });
              break;
            case 'vp':
              events.push({ t: r.t, kind: 'resize', page, viewId, label: `${r.w}×${r.h}` });
              break;
            case 'input':
              // One event per burst of typing into a field.
              if (typing && typing.ev.id === r.id && r.t - typing.last < 2000) typing.last = r.t;
              else {
                typing = { ev: { t: r.t, kind: 'input', page, viewId, id: r.id }, last: r.t };
                events.push(typing.ev);
              }
              break;
          }
        }
      }
      samples.sort((a, b) => a[0] - b[0]);
      this.pointers.set(page, { t: samples.map((s) => s[0]), x: samples.map((s) => s[1]), y: samples.map((s) => s[2]) });
      if (out.length) streams.push(out);
    }
    // Tabs in order of appearance; equal times keep that order (Array#sort is stable).
    streams.sort((a, b) => a[0]!.t - b[0]!.t);
    this.stream = streams.flat().sort((a, b) => a.t - b.t);
    this.stream.forEach((e, i) => this.positions.set(e.r, i));

    // Snapshots, their meta records, and the views and tabs they show.
    const views: ReplayViewSpan[] = [];
    const lastMeta = new Map<string, ReplayMetaRecord>();
    let shown: ReplayStreamEntry | null = null;
    this.stream.forEach((e, i) => {
      if (e.r.k === 'meta') lastMeta.set(e.page, e.r);
      if (e.r.k !== 'full') return;
      this.fulls.push(i);
      const meta = lastMeta.get(e.page);
      if (meta) this.metas.set(i, meta);
      const url = meta?.href ?? null;
      const span = views[views.length - 1];
      if (span && span.page === e.page && span.viewId === e.viewId) {
        if (url && !span.url) span.url = url;
      } else {
        if (span) span.to = e.t;
        views.push({ viewId: e.viewId, page: e.page, url, from: e.t, to: e.t });
        const tab = shown !== null && shown.page !== e.page;
        events.push({ t: e.t, kind: tab ? 'tab' : 'view', page: e.page, viewId: e.viewId, label: url ?? undefined });
      }
      shown = e;
    });
    this.start = Number.isFinite(first) ? first : 0;
    this.end = Number.isFinite(last) ? Math.max(last, this.stream.length ? this.stream[this.stream.length - 1]!.t : last) : this.start;
    const tail = views[views.length - 1];
    if (tail) tail.to = this.end;
    this.views = views;
    this.events = events.sort((a, b) => a.t - b.t);
    this.logs = logs.sort((a, b) => a.t - b.t);

    activity.sort((a, b) => a - b);
    const gaps: Array<{ from: number; to: number }> = [];
    let prev = this.start;
    for (const t of activity) {
      if (t - prev > REPLAY_INACTIVITY_MS) gaps.push({ from: prev, to: t });
      if (t > prev) prev = t;
    }
    if (this.end - prev > REPLAY_INACTIVITY_MS) gaps.push({ from: prev, to: this.end });
    this.gaps = gaps;
  }

  get duration(): number {
    return Math.max(0, this.end - this.start);
  }

  /** Stream index of the snapshot shown at `t` (the latest full snapshot of any tab), or -1. */
  snapshotAt(t: number): number {
    const i = upper(this.fulls.length, (k) => this.stream[this.fulls[k]!]!.t, t) - 1;
    return i >= 0 ? this.fulls[i]! : -1;
  }

  /** The first full snapshot, or -1. */
  firstSnapshot(): number {
    return this.fulls.length ? this.fulls[0]! : -1;
  }

  /** The meta record (URL and viewport) taken with a full snapshot. */
  metaOf(snapshot: number): ReplayMetaRecord | null {
    return this.metas.get(snapshot) ?? null;
  }

  /** First stream index whose time is after `t`. */
  streamEnd(t: number): number {
    return upper(this.stream.length, (i) => this.stream[i]!.t, t);
  }

  /** Stream index of a record, or -1. */
  indexOf(r: ReplayRecord): number {
    return this.positions.get(r) ?? -1;
  }

  /** Mouse position in a tab at `t` (viewport pixels), interpolated between nearby samples. */
  pointerAt(page: string, t: number): { x: number; y: number } | null {
    const p = this.pointers.get(page);
    if (!p || !p.t.length) return null;
    const i = upper(p.t.length, (k) => p.t[k]!, t) - 1;
    if (i < 0) return null;
    const j = i + 1;
    if (j < p.t.length && p.t[j]! - p.t[i]! <= 1000 && p.t[j]! > p.t[i]!) {
      const f = (t - p.t[i]!) / (p.t[j]! - p.t[i]!);
      return { x: p.x[i]! + (p.x[j]! - p.x[i]!) * f, y: p.y[i]! + (p.y[j]! - p.y[i]!) * f };
    }
    return { x: p.x[i]!, y: p.y[i]! };
  }

  /** Recent mouse positions of a tab (oldest first), for the trail behind the cursor. */
  trail(page: string, t: number, ms = 500): Array<{ x: number; y: number; age: number }> {
    const p = this.pointers.get(page);
    if (!p || !p.t.length) return [];
    const end = upper(p.t.length, (k) => p.t[k]!, t);
    const out: Array<{ x: number; y: number; age: number }> = [];
    for (let i = upper(p.t.length, (k) => p.t[k]!, t - ms); i < end; i++) out.push({ x: p.x[i]!, y: p.y[i]!, age: t - p.t[i]! });
    return out;
  }

  /** Events with from < t <= to. */
  eventsBetween(from: number, to: number): ReplayTimelineEvent[] {
    const a = upper(this.events.length, (i) => this.events[i]!.t, from);
    const b = upper(this.events.length, (i) => this.events[i]!.t, to);
    return this.events.slice(a, b);
  }

  /** The inactivity gap containing `t`, if any. */
  gapAt(t: number): { from: number; to: number } | null {
    for (const g of this.gaps) if (t >= g.from && t < g.to) return g;
    return null;
  }

  /** Total time of the replay outside inactivity gaps. */
  activeDuration(): number {
    return this.duration - this.gaps.reduce((s, g) => s + (g.to - g.from), 0);
  }
}

// ---------------------------------------------------------------- sanitizing

const UNSAFE_TAG = /^(?:script|iframe|frame|frameset|object|embed|applet|portal|fencedframe)$/;
const INLINE_TAG = /^(?:a|abbr|b|bdi|bdo|cite|code|data|dfn|em|font|i|img|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|time|u|var|video|canvas|picture|audio|input|select|button|iframe|frame|object|embed|applet|portal)$/;
const DROP_ATTR = /^(?:on|xmlns)|^(?:srcdoc|nonce|integrity|ping|autofocus|autoplay|http-equiv|formtarget)$/;
const URL_ATTR = /^(?:href|src|srcset|action|formaction|poster|background|data|xlink:href|cite|codebase|lowsrc|longdesc|manifest|icon)$/;
const SAFE_DATA = /^data:(?:image\/|font\/|application\/(?:x-)?font|text\/css)/;
const SCRIPT_URL = /^(?:javascript|vbscript|livescript):/;
const HATCH =
  'background:repeating-linear-gradient(135deg,rgba(130,130,150,.22) 0 6px,rgba(130,130,150,.1) 6px 12px) !important;outline:1px dashed rgba(130,130,150,.6) !important;outline-offset:-1px !important;';

/**
 * Whether an attribute of a recorded element may be rendered. `tag` is the lowercase tag name,
 * `name` the lowercase attribute name, `rel` the element's rel attribute (links).
 */
export function replayAttributeAllowed(tag: string, name: string, value: string, rel = ''): boolean {
  if (DROP_ATTR.test(name) || name === '_css') return false;
  const v = value.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
  if (SCRIPT_URL.test(v)) return false;
  if (name === 'target' || (name === 'attributename' && /href$/.test(v))) return false;
  if (URL_ATTR.test(name)) {
    if (v.startsWith('blob:') || (v.startsWith('data:') && !SAFE_DATA.test(v))) return false;
    if (tag === 'base' || tag === 'track') return false;
    if (tag === 'link' && name === 'href' && !/(?:^|\s)stylesheet(?:\s|$)/i.test(rel)) return false;
    if (name === 'src' && (tag === 'video' || tag === 'audio' || tag === 'source')) return false;
  }
  return true;
}

// ---------------------------------------------------------------- rendering

export interface ReplayRenderState {
  /** Stream index of the rendered full snapshot, -1 when nothing is shown yet. */
  snapshot: number;
  page: string | null;
  viewId: string | null;
  href: string | null;
  /** Recorded viewport. */
  width: number;
  height: number;
  /** Recorded document height, when known. */
  docHeight: number | null;
  visible: boolean;
  focusId: number | null;
  scrollX: number;
  scrollY: number;
}

type AnyDoc = Document;
type Parent = Node & ParentNode;
type Field = HTMLInputElement & HTMLTextAreaElement & HTMLSelectElement;

const blankState = (): ReplayRenderState => ({
  snapshot: -1,
  page: null,
  viewId: null,
  href: null,
  width: 0,
  height: 0,
  docHeight: null,
  visible: true,
  focusId: null,
  scrollX: 0,
  scrollY: 0,
});

/**
 * Rebuilds recorded pages in a document. Give it an empty, script-less document (the web player
 * uses `<iframe sandbox="allow-same-origin" srcdoc="<!DOCTYPE html>...">`); it replaces the
 * document's children on every full snapshot.
 */
export class ReplayRenderer {
  state: ReplayRenderState = blankState();
  /** Records that could not be applied (inconsistent or malformed recordings). */
  problems = 0;
  private timeline: ReplayTimeline | null = null;
  private nodes = new Map<number, Node>();
  private ids = new WeakMap<Node, number>();
  private placeholders = new WeakMap<Element, { box: [number, number]; inline: boolean }>();
  private sealed = new WeakSet<Node>();
  /** Stylesheet links rendered as <style> elements with the recorded rules. */
  private links = new WeakSet<Element>();
  private adoptedStyles = new WeakMap<Node, Element[]>();
  /** Scroll offsets to apply once the current changes are in place. */
  private scrolls = new Map<number, [number, number]>();
  /** Element scroll offsets applied, re-applied once images and stylesheets have loaded. */
  private elementScrolls = new Map<number, [number, number]>();
  private pos = 0;
  private time = -Infinity;
  private applied = 0;
  private lastRecord: ReplayRecord | null = null;
  private fullRecord: ReplayRecord | null = null;
  private reflowTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(readonly doc: AnyDoc) {
    // Images and stylesheets load after the snapshot is built and can make the page longer than
    // when the scroll offsets were applied: apply them again once they have loaded.
    try {
      doc.addEventListener(
        'load',
        () => {
          if (this.reflowTimer || this.state.snapshot < 0) return;
          this.reflowTimer = setTimeout(() => {
            this.reflowTimer = null;
            this.reapplyScroll();
          }, 50);
        },
        true,
      );
    } catch {
      // not a browser document
    }
  }

  /** Uses a new timeline, keeping the rendered page when the timeline only grew. */
  setTimeline(timeline: ReplayTimeline): void {
    const old = this.timeline;
    this.timeline = timeline;
    if (!old || this.state.snapshot < 0 || !this.fullRecord) return this.reset();
    const full = timeline.indexOf(this.fullRecord);
    const lastAt = this.lastRecord ? timeline.indexOf(this.lastRecord) : full;
    let count = 0;
    if (full >= 0 && lastAt >= full) {
      for (let i = full + 1; i <= lastAt; i++) if (timeline.stream[i]!.page === this.state.page) count++;
    }
    if (full < 0 || lastAt < full || count !== this.applied) return this.reset();
    this.state.snapshot = full;
    this.pos = lastAt + 1;
  }

  /** Forgets the rendered page: the next seek rebuilds it. */
  reset(): void {
    this.state = { ...blankState(), snapshot: -1 };
    this.pos = 0;
    this.time = -Infinity;
    this.applied = 0;
    this.lastRecord = null;
    this.fullRecord = null;
  }

  /** Renders the recording as it was at `t`. Returns true when the page was rebuilt. */
  seek(t: number): boolean {
    const tl = this.timeline;
    if (!tl) return false;
    let snap = tl.snapshotAt(t);
    // Before the first snapshot, show it rather than nothing.
    if (snap < 0) snap = tl.firstSnapshot();
    if (snap < 0) {
      if (this.state.snapshot !== -1 || this.doc.firstChild) this.clear();
      return false;
    }
    let rebuilt = false;
    if (snap !== this.state.snapshot || t < this.time) {
      this.rebuild(snap);
      rebuilt = true;
    }
    const end = Math.max(tl.streamEnd(t), this.pos);
    const page = this.state.page;
    for (; this.pos < end; this.pos++) {
      const e = tl.stream[this.pos]!;
      if (e.page !== page) continue;
      if (e.r.k === 'full') break;
      this.apply(e);
      this.applied++;
      this.lastRecord = e.r;
    }
    this.time = t;
    this.flushScrolls();
    return rebuilt;
  }

  /** The node recorded with an id, in the rendered page. */
  node(id: number): Node | null {
    return this.nodes.get(id) ?? null;
  }

  /** The recorded id of a rendered node (or of its nearest recorded ancestor). */
  idOf(node: Node | null): number | null {
    for (let n: Node | null = node; n; n = n.parentNode ?? (n as unknown as ShadowRoot).host ?? null) {
      const id = this.ids.get(n);
      if (id !== undefined) return id;
    }
    return null;
  }

  /** The element that has keyboard focus in the recording. */
  focusedElement(): Element | null {
    const n = this.state.focusId === null ? null : this.nodes.get(this.state.focusId);
    return n && n.nodeType === 1 ? (n as Element) : null;
  }

  /** Applies the recorded scroll offsets again, after the document's viewport was resized. */
  reflow(): void {
    if (this.state.snapshot >= 0) this.reapplyScroll();
  }

  /** Empties the document. */
  clear(): void {
    while (this.doc.firstChild) this.doc.removeChild(this.doc.firstChild);
    this.nodes.clear();
    this.ids = new WeakMap();
    this.scrolls.clear();
    this.elementScrolls.clear();
    this.reset();
  }

  // ---------------------------------------------------------------- building

  private rebuild(snap: number): void {
    const tl = this.timeline!;
    const entry = tl.stream[snap]!;
    const full = entry.r as ReplayFullRecord;
    const meta = tl.metaOf(snap);
    this.clear();
    this.state = {
      snapshot: snap,
      page: entry.page,
      viewId: entry.viewId,
      href: meta?.href ?? null,
      width: meta?.w ?? 0,
      height: meta?.h ?? 0,
      docHeight: meta?.dh ?? null,
      visible: true,
      focusId: null,
      scrollX: full.sx ?? 0,
      scrollY: full.sy ?? 0,
    };
    this.pos = snap + 1;
    this.fullRecord = full;
    this.lastRecord = full;
    this.applied = 0;
    this.buildDocument(full.node, meta?.href ?? null);
    if (full.node && typeof full.node.id === 'number') this.scrolls.set(full.node.id, [full.sx ?? 0, full.sy ?? 0]);
  }

  private buildDocument(root: ReplayDocumentNode, href: string | null): void {
    const doc = this.doc;
    if (!root || !Array.isArray(root.c)) return;
    this.map(root.id, doc);
    for (const child of root.c) {
      const n = this.build(child);
      if (!n) continue;
      try {
        doc.appendChild(n);
      } catch {
        this.problems++;
      }
    }
    // Relative URLs left in the recording (srcset, CSS) resolve against the recorded page.
    const head = doc.documentElement ? Array.from(doc.documentElement.childNodes).find((c) => (c as Element).localName === 'head') : undefined;
    if (head && href && /^https?:\/\//i.test(href)) {
      const base = doc.createElement('base');
      base.setAttribute('href', href);
      head.insertBefore(base, head.firstChild);
    }
    if (root.ss?.length) this.adopt(doc, root.ss);
  }

  private map(id: number, n: Node): void {
    if (typeof id !== 'number') return;
    this.nodes.set(id, n);
    this.ids.set(n, id);
  }

  /** A recorded node as an inert DOM node, or null when it can't be rendered. */
  private build(s: ReplayNode): Node | null {
    const doc = this.doc;
    if (!s || typeof s !== 'object') return null;
    try {
      switch (s.ty) {
        case 3: {
          const n = doc.createTextNode(String(s.x ?? ''));
          this.map(s.id, n);
          return n;
        }
        case 1: {
          const n = doc.implementation.createDocumentType(String(s.n || 'html'), String(s.p ?? ''), String(s.s ?? ''));
          this.map(s.id, n);
          return n;
        }
        case 2:
          return this.buildElement(s);
        default:
          return null;
      }
    } catch {
      this.problems++;
      return null;
    }
  }

  private buildElement(s: ReplayElementNode): Node | null {
    const doc = this.doc;
    const name = String(s.n || 'div');
    const tag = name.toLowerCase();
    const attrs: Record<string, string> = s.a && typeof s.a === 'object' ? s.a : {};
    const svg = s.ns === 1;
    if (tag === 'script') {
      const n = doc.createComment(' script ');
      this.map(s.id, n);
      return n;
    }
    if (s.hid || UNSAFE_TAG.test(tag)) return this.placeholder(s, tag, svg);
    let el: Element;
    let sheetLink = false;
    if (tag === 'link' && typeof attrs._css === 'string') {
      // A stylesheet the recorder could read: inlined, so that the player never fetches it.
      el = doc.createElement('style');
      sheetLink = true;
      this.links.add(el);
    } else {
      el = this.create(name, svg);
    }
    this.map(s.id, el);
    const rel = attrs.rel ?? '';
    for (const k of Object.keys(attrs)) {
      if (sheetLink && k !== 'media' && k !== 'id' && k !== 'class') continue;
      this.setAttr(el, tag, k, attrs[k]!, rel);
    }
    if (typeof attrs._css === 'string' && (tag === 'style' || sheetLink)) el.textContent = attrs._css;
    if (tag === 'style' || tag === 'textarea' || tag === 'template' || tag === 'noscript' || sheetLink) this.sealed.add(el);
    else if (Array.isArray(s.c)) {
      for (const c of s.c) {
        const n = this.build(c);
        if (n) el.appendChild(n);
      }
    }
    if (s.sr) this.buildShadow(el, s.sr);
    this.setField(el, tag, attrs);
    if (Array.isArray(s.sc) && s.sc.length === 2) this.scrolls.set(s.id, [Number(s.sc[0]) || 0, Number(s.sc[1]) || 0]);
    return el;
  }

  private create(name: string, svg: boolean): Element {
    try {
      return svg ? this.doc.createElementNS(SVG_NS, name) : this.doc.createElement(name);
    } catch {
      // Not a valid element name.
      this.problems++;
      return this.doc.createElement('span');
    }
  }

  /** An element that was not recorded (hidden, iframe, canvas...): a hatched box of its size. */
  private placeholder(s: ReplayElementNode, tag: string, svg: boolean): Node {
    const el = UNSAFE_TAG.test(tag) ? this.doc.createElement('span') : this.create(String(s.n || 'div'), svg);
    const box: [number, number] = Array.isArray(s.hid) ? [Number(s.hid[0]) || 0, Number(s.hid[1]) || 0] : [0, 0];
    const inline = INLINE_TAG.test(tag);
    const attrs = s.a && typeof s.a === 'object' ? s.a : {};
    for (const k of ['id', 'class']) if (typeof attrs[k] === 'string') this.setAttr(el, tag, k, attrs[k]!);
    this.placeholders.set(el, { box, inline });
    this.setPlaceholderStyle(el, typeof attrs.style === 'string' ? attrs.style : '');
    if (svg) {
      el.setAttribute('width', String(box[0]));
      el.setAttribute('height', String(box[1]));
    }
    el.setAttribute('data-opsvorn-hidden', '');
    this.sealed.add(el);
    this.map(s.id, el);
    return el;
  }

  private setPlaceholderStyle(el: Element, style: string): void {
    const p = this.placeholders.get(el);
    if (!p) return;
    const clean = replayAttributeAllowed('', 'style', style) ? style : '';
    el.setAttribute(
      'style',
      `${p.inline ? 'display:inline-block;vertical-align:bottom;' : ''}${clean}${clean && !clean.trim().endsWith(';') ? ';' : ''}width:${p.box[0]}px !important;height:${p.box[1]}px !important;box-sizing:border-box !important;${HATCH}`,
    );
  }

  private buildShadow(host: Element, s: ReplayShadowNode): void {
    let root: Parent;
    try {
      root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    } catch {
      // Not a valid shadow host here: render the shadow content in place.
      root = host;
    }
    this.map(s.id, root);
    if (Array.isArray(s.c)) {
      for (const c of s.c) {
        const n = this.build(c);
        if (n) root.appendChild(n);
      }
    }
    if (s.ss?.length) this.adopt(root, s.ss);
  }

  private setAttr(el: Element, tag: string, name: string, value: string, rel?: string): void {
    const k = name.toLowerCase();
    if (typeof value !== 'string' || !replayAttributeAllowed(tag, k, value, rel ?? el.getAttribute('rel') ?? '')) return;
    try {
      if (k.startsWith('xlink:')) el.setAttributeNS(XLINK_NS, name, value);
      else if (k.startsWith('xml:')) el.setAttributeNS(XML_NS, name, value);
      else el.setAttribute(name, value);
    } catch {
      this.problems++;
    }
  }

  /** Form state recorded as the value and checked attributes. */
  private setField(el: Element, tag: string, attrs: Record<string, string | null>): void {
    const f = el as Field;
    try {
      if (tag === 'input') {
        if ('value' in attrs) f.value = attrs.value ?? '';
        if ('checked' in attrs) f.checked = attrs.checked !== null;
      } else if (tag === 'textarea' && 'value' in attrs) {
        el.textContent = attrs.value ?? '';
        f.value = attrs.value ?? '';
      } else if (tag === 'select' && typeof attrs.value === 'string') {
        f.value = attrs.value;
      }
    } catch {
      this.problems++;
    }
  }

  /** Constructed stylesheets adopted by the document or a shadow root. */
  private adopt(target: Node, list: string[]): void {
    const win = this.doc.defaultView as (Window & typeof globalThis) | null;
    const css = list.filter((x) => typeof x === 'string');
    const holder = target as unknown as { adoptedStyleSheets?: CSSStyleSheet[] };
    const old = this.adoptedStyles.get(target);
    if (old) for (const e of old) e.parentNode?.removeChild(e);
    this.adoptedStyles.delete(target);
    if (win && typeof win.CSSStyleSheet === 'function' && Array.isArray(holder.adoptedStyleSheets)) {
      try {
        holder.adoptedStyleSheets = css.map((text) => {
          const sheet = new win.CSSStyleSheet();
          sheet.replaceSync(text);
          return sheet;
        });
        return;
      } catch {
        // fall back to <style> elements
      }
    }
    const parent: Node | null = target === this.doc ? (this.doc.head ?? this.doc.documentElement) : target;
    if (!parent) return;
    const els = css.map((text) => {
      const st = this.doc.createElement('style');
      st.textContent = text;
      parent.appendChild(st);
      return st as Element;
    });
    this.adoptedStyles.set(target, els);
  }

  // ---------------------------------------------------------------- applying changes

  private apply(e: ReplayStreamEntry): void {
    const r = e.r;
    try {
      switch (r.k) {
        case 'meta':
          this.state.href = r.href;
          this.state.width = r.w;
          this.state.height = r.h;
          if (typeof r.dh === 'number') this.state.docHeight = r.dh;
          break;
        case 'vp':
          this.state.width = r.w;
          this.state.height = r.h;
          break;
        case 'vis':
          this.state.visible = !!r.v;
          break;
        case 'focus':
          this.state.focusId = typeof r.id === 'number' ? r.id : null;
          break;
        case 'scroll':
          this.scrolls.set(r.id, [Number(r.x) || 0, Number(r.y) || 0]);
          if (typeof r.dh === 'number') this.state.docHeight = r.dh;
          break;
        case 'input':
          this.applyInput(r.id, r.v, r.c);
          break;
        case 'mut':
          this.applyMutation(r);
          break;
        case 'css':
          this.applyCss(r.id, r.add, r.del);
          break;
        case 'adopt': {
          const target = this.nodes.get(r.id);
          if (target && Array.isArray(r.ss)) this.adopt(target, r.ss);
          break;
        }
      }
    } catch {
      this.problems++;
    }
  }

  private applyMutation(r: Extract<ReplayRecord, { k: 'mut' }>): void {
    for (const id of r.r ?? []) {
      const n = this.nodes.get(id);
      if (n?.parentNode) n.parentNode.removeChild(n);
    }
    for (const add of r.a ?? []) {
      const parent = this.nodes.get(add.p) as Parent | undefined;
      if (!parent || this.sealed.has(parent) || parent.nodeType === 3 || parent.nodeType === 8) {
        this.problems++;
        continue;
      }
      let next: Node | null = add.n === null || add.n === undefined ? null : (this.nodes.get(add.n) ?? null);
      if (next && next.parentNode !== parent) next = null;
      const n = this.build(add.s);
      if (!n) continue;
      try {
        parent.insertBefore(n, next);
      } catch {
        this.problems++;
      }
    }
    for (const change of r.at ?? []) {
      const el = this.nodes.get(change.id) as Element | undefined;
      if (!el || el.nodeType !== 1 || !change.a || typeof change.a !== 'object') continue;
      this.applyAttributes(el, change.a);
    }
    for (const change of r.tx ?? []) {
      const n = this.nodes.get(change.id);
      if (n && n.nodeType === 3) (n as Text).data = String(change.x ?? '');
    }
  }

  private applyAttributes(el: Element, changes: Record<string, string | null>): void {
    const tag = el.localName.toLowerCase();
    if (this.placeholders.has(el)) {
      for (const [k, v] of Object.entries(changes)) {
        if (k === 'style') this.setPlaceholderStyle(el, v ?? '');
        else if (k === 'id' || k === 'class') {
          if (v === null) el.removeAttribute(k);
          else this.setAttr(el, tag, k, v);
        }
      }
      return;
    }
    for (const [k, v] of Object.entries(changes)) {
      if (k === '_css') {
        if (typeof v === 'string') this.replaceCss(el, v);
        continue;
      }
      if (this.links.has(el) && k !== 'media') continue;
      if (v === null) {
        el.removeAttribute(k);
        if (k === 'value' || k === 'checked') this.setField(el, tag, { [k]: k === 'value' ? '' : null });
      } else {
        this.setAttr(el, tag, k, v);
        if (k === 'value' || k === 'checked') this.setField(el, tag, { [k]: v });
      }
    }
  }

  /** New text of a recorded stylesheet; a <link> loaded by URL becomes an inline <style>. */
  private replaceCss(el: Element, css: string): void {
    if (el.localName === 'style') {
      el.textContent = css;
      return;
    }
    if (el.localName !== 'link' || !el.parentNode) return;
    const st = this.doc.createElement('style');
    const media = el.getAttribute('media');
    if (media) st.setAttribute('media', media);
    st.textContent = css;
    el.parentNode.replaceChild(st, el);
    this.sealed.add(st);
    this.links.add(st);
    const id = this.ids.get(el);
    if (id !== undefined) this.map(id, st);
  }

  private applyInput(id: number, v: string | undefined, c: boolean | undefined): void {
    const el = this.nodes.get(id) as Field | undefined;
    if (!el || el.nodeType !== 1) return;
    if (typeof c === 'boolean') el.checked = c;
    if (typeof v === 'string') el.value = v;
  }

  private applyCss(id: number, add: [string, number] | undefined, del: number | undefined): void {
    const el = this.nodes.get(id) as HTMLStyleElement | undefined;
    const sheet = el?.sheet;
    if (!sheet) return;
    if (Array.isArray(add)) sheet.insertRule(String(add[0]), Math.max(0, Math.min(Number(add[1]) || 0, sheet.cssRules.length)));
    if (typeof del === 'number' && del >= 0 && del < sheet.cssRules.length) sheet.deleteRule(del);
  }

  // ---------------------------------------------------------------- scrolling

  private flushScrolls(): void {
    if (!this.scrolls.size) return;
    const list = [...this.scrolls];
    this.scrolls.clear();
    for (const [id, [x, y]] of list) this.scrollTo(id, x, y);
  }

  private scrollTo(id: number, x: number, y: number): void {
    const n = this.nodes.get(id);
    if (!n) return;
    try {
      if (n === this.doc) {
        this.state.scrollX = x;
        this.state.scrollY = y;
        this.doc.defaultView?.scrollTo(x, y);
      } else if (n.nodeType === 1 && (n as Element).isConnected) {
        (n as Element).scrollLeft = x;
        (n as Element).scrollTop = y;
        this.elementScrolls.set(id, [x, y]);
      }
    } catch {
      this.problems++;
    }
  }

  private reapplyScroll(): void {
    const docId = this.ids.get(this.doc);
    if (docId !== undefined) this.scrollTo(docId, this.state.scrollX, this.state.scrollY);
    for (const [id, [x, y]] of this.elementScrolls) this.scrollTo(id, x, y);
  }
}

/**
 * The recorded page at `at`, rebuilt in a document: used for heatmap backgrounds, which replay one
 * segment (a full snapshot and the changes after it) without the rest of the session.
 */
export function renderReplaySnapshot(doc: Document, records: ReplayRecord[], at: number, url: string | null = null): ReplayRenderer {
  const renderer = new ReplayRenderer(doc);
  renderer.setTimeline(new ReplayTimeline([{ page: 'snapshot', seq: 0, viewId: '', url, from: records[0]?.t ?? 0, to: at, records }]));
  renderer.seek(at);
  return renderer;
}
