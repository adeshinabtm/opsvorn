// Playback state of the replay player, outside React: the current time advances on every animation
// frame, the renderer rebuilds the recorded page at that time, and React components read a
// throttled snapshot through useSyncExternalStore (useReplayPlayer).
import { ReplayRenderer, type ReplayTimeline } from '@shared/replay-player';
import { useSyncExternalStore } from 'react';

export const SPEEDS = [1, 2, 4, 8] as const;
export type Speed = (typeof SPEEDS)[number];

/** Playback lingers this long in an inactivity gap before skipping it… */
const IDLE_LEAD_MS = 1500;
/** …and lands this long before activity resumes. */
const SKIP_TAIL_MS = 500;
/** Continuous changes (time, DOM) reach React at most this often. */
const PUBLISH_MS = 90;

export interface PlayerSnapshot {
  t: number;
  playing: boolean;
  speed: Speed;
  skip: boolean;
  /** Playing a live recording and waiting for more at its end. */
  waiting: boolean;
  ready: boolean;
  page: string | null;
  viewId: string | null;
  href: string | null;
  width: number;
  height: number;
  visible: boolean;
  /** Changes whenever the rendered page may have changed. */
  rev: number;
  /** The last inactivity gap skipped (for a short notice). */
  skipped: { ms: number; id: number } | null;
  picking: boolean;
  hover: Element | null;
  selected: Element | null;
}

const DISCRETE: Array<keyof PlayerSnapshot> = ['playing', 'speed', 'skip', 'waiting', 'ready', 'page', 'viewId', 'href', 'width', 'height', 'visible', 'skipped', 'picking', 'hover', 'selected'];

export class PlayerController {
  timeline: ReplayTimeline | null = null;
  renderer: ReplayRenderer | null = null;
  doc: Document | null = null;
  t = 0;
  playing = false;
  speed: Speed = 1;
  skip = true;
  live = false;
  picking = false;
  hover: Element | null = null;
  selected: Element | null = null;
  /** The overlay must be drawn again. */
  dirty = true;
  private rendered = NaN;
  private last = 0;
  private rev = 0;
  private skipped: PlayerSnapshot['skipped'] = null;
  private emitted = 0;
  private listeners = new Set<() => void>();
  private snap: PlayerSnapshot = this.build();

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = () => this.snap;

  get start(): number {
    return this.timeline?.start ?? 0;
  }

  get end(): number {
    return this.timeline?.end ?? 0;
  }

  /** Renders into a (sandboxed, script-less) document. */
  attach(doc: Document): void {
    this.doc = doc;
    this.renderer = new ReplayRenderer(doc);
    if (this.timeline) this.renderer.setTimeline(this.timeline);
    this.rendered = NaN;
    this.hover = this.selected = null;
    this.invalidate();
  }

  detach(): void {
    this.renderer = null;
    this.doc = null;
  }

  setTimeline(tl: ReplayTimeline, live: boolean): void {
    const first = !this.timeline;
    this.timeline = tl;
    this.live = live;
    this.renderer?.setTimeline(tl);
    this.rendered = NaN;
    this.t = first ? tl.start : this.clamp(this.t);
    this.invalidate();
  }

  setLive(live: boolean): void {
    if (this.live === live) return;
    this.live = live;
    if (!live && this.playing && this.t >= this.end) this.playing = false;
    this.invalidate();
  }

  clamp(t: number): number {
    return Math.min(Math.max(t, this.start), this.end);
  }

  seek(t: number): void {
    this.t = this.clamp(t);
    this.last = 0;
    this.invalidate();
  }

  play(): void {
    if (!this.timeline) return;
    if (!this.live && this.t >= this.end - 50) this.t = this.start;
    this.playing = true;
    this.picking = false;
    this.last = 0;
    this.invalidate();
  }

  pause(): void {
    this.playing = false;
    this.invalidate();
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  setSpeed(speed: Speed): void {
    this.speed = speed;
    this.invalidate();
  }

  setSkip(skip: boolean): void {
    this.skip = skip;
    this.invalidate();
  }

  setPicking(on: boolean): void {
    this.picking = on;
    if (on) this.playing = false;
    this.invalidate();
  }

  setHover(el: Element | null): void {
    if (this.hover === el) return;
    this.hover = el;
    this.invalidate();
  }

  select(el: Element | null): void {
    this.selected = el;
    this.invalidate();
  }

  /** Something visible changed: publish at once and redraw. */
  invalidate(): void {
    this.dirty = true;
    this.publish(true);
  }

  /**
   * Advances playback to animation-frame time `now` and renders the page at the current time.
   * Returns whether the overlay needs drawing.
   */
  tick(now: number): boolean {
    const tl = this.timeline;
    let redraw = this.dirty;
    if (this.playing && tl) {
      // Long frames (a background tab) do not jump ahead.
      const dt = this.last ? Math.min(now - this.last, 250) : 0;
      this.last = now;
      let t = this.t + dt * this.speed;
      if (this.skip) {
        const gap = tl.gapAt(t);
        if (gap && t - gap.from > IDLE_LEAD_MS && gap.to - SKIP_TAIL_MS - t > 1000) {
          this.skipped = { ms: gap.to - SKIP_TAIL_MS - t, id: (this.skipped?.id ?? 0) + 1 };
          t = gap.to - SKIP_TAIL_MS;
        }
      }
      if (t >= tl.end) {
        t = tl.end;
        if (!this.live) this.playing = false;
      }
      this.t = t;
      redraw = true;
    } else this.last = 0;
    if (this.renderer && tl && this.t !== this.rendered) {
      const rebuilt = this.renderer.seek(this.t);
      if (rebuilt) this.hover = this.selected = null;
      this.rendered = this.t;
      this.rev++;
      redraw = true;
    }
    this.dirty = false;
    this.publish(false, now);
    return redraw;
  }

  private build(): PlayerSnapshot {
    const s = this.renderer?.state;
    return {
      t: this.t,
      playing: this.playing,
      speed: this.speed,
      skip: this.skip,
      waiting: this.playing && this.live && this.timeline !== null && this.t >= this.end,
      ready: Boolean(this.renderer && s && s.snapshot >= 0),
      page: s?.page ?? null,
      viewId: s?.viewId ?? null,
      href: s?.href ?? null,
      width: s?.width ?? 0,
      height: s?.height ?? 0,
      visible: s?.visible ?? true,
      rev: this.rev,
      skipped: this.skipped,
      picking: this.picking,
      hover: this.hover,
      selected: this.selected,
    };
  }

  private publish(force: boolean, now = performance.now()): void {
    const next = this.build();
    const prev = this.snap;
    const discrete = DISCRETE.some((k) => next[k] !== prev[k]);
    const continuous = next.t !== prev.t || next.rev !== prev.rev;
    if (!discrete && !(continuous && (force || now - this.emitted >= PUBLISH_MS))) return;
    this.snap = next;
    this.emitted = now;
    for (const fn of this.listeners) fn();
  }
}

/** The player's state, re-rendering at most every PUBLISH_MS while playing. */
export function useReplayPlayer(c: PlayerController): PlayerSnapshot {
  return useSyncExternalStore(c.subscribe, c.getSnapshot);
}

/** "1:05" or "1:02:05" for a duration in ms. */
export function clockText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
