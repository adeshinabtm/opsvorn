// The replay stage: the recorded page rebuilt in a sandboxed iframe (no scripts run, nothing is
// interactive), scaled to fit, with a canvas on top for the mouse cursor, click ripples, the focused
// field and the inspector's highlight. Below it, the scrubber and playback controls.
import type { ReplayTimeline } from '@shared/replay-player';
import { clsx } from 'clsx';
import { EyeOff, FastForward, LoaderCircle, Maximize2, Minimize2, Pause, Play, Radio, RotateCcw, RotateCw } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { SegmentedControl, Toggle } from '../../../components/form';
import { IconButton } from '../../../components/ui';
import { formatDateTime } from '../../../lib/format';
import { clockText, type PlayerController, type PlayerSnapshot, type Speed, SPEEDS } from './engine';

const BLANK = '<!DOCTYPE html><html><head></head><body></body></html>';
const FALLBACK_VIEWPORT = { w: 1280, h: 800 };

export type MarkerTone = 'error' | 'rage' | 'dead' | 'warn';

export interface ScrubMarker {
  t: number;
  tone: MarkerTone;
  label: string;
}

const MARKER_COLORS: Record<MarkerTone, string> = {
  error: 'bg-rose-400',
  rage: 'bg-orange-400',
  dead: 'bg-amber-300',
  warn: 'bg-yellow-200',
};
const MARKER_RANK: Record<MarkerTone, number> = { error: 3, rage: 2, dead: 1, warn: 0 };

export function Stage({
  c,
  snap,
  tl,
  viewport,
  loading,
  live,
  markers,
  className,
}: {
  c: PlayerController;
  snap: PlayerSnapshot;
  tl: ReplayTimeline | null;
  viewport: { w: number; h: number } | null;
  loading: boolean;
  live: boolean;
  markers: ScrubMarker[];
  className?: string;
}) {
  const shell = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [avail, setAvail] = useState({ w: 0, h: 0 });
  const [fullscreen, setFullscreen] = useState(false);

  const vw = snap.width || viewport?.w || FALLBACK_VIEWPORT.w;
  const vh = snap.height || viewport?.h || FALLBACK_VIEWPORT.h;
  const pad = 16;
  const scale = avail.w && avail.h ? Math.min(1, (avail.w - pad * 2) / vw, (avail.h - pad * 2) / vh) : 0;
  const geometry = useRef({ scale, vw, vh });
  geometry.current = { scale, vw, vh };

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setAvail({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === shell.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  // The iframe now has the recorded viewport size: scroll offsets set at another size are redone.
  useLayoutEffect(() => {
    c.renderer?.reflow();
    c.dirty = true;
  }, [c, vw, vh]);

  useEffect(() => {
    c.dirty = true;
  }, [c, scale]);

  // The playback loop: advance, render the page, draw the overlay.
  useEffect(() => {
    let raf = 0;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const redraw = c.tick(now);
      const cv = canvas.current;
      if (redraw && cv) {
        const g = geometry.current;
        drawOverlay(cv, c, g.scale, g.vw, g.vh);
      }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [c]);

  useEffect(() => () => c.detach(), [c]);

  const onLoad = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (doc) c.attach(doc);
  }, [c]);

  const pointAt = (e: React.PointerEvent | React.MouseEvent): Element | null => {
    const doc = c.doc;
    if (!doc || !scale) return null;
    const r = e.currentTarget.getBoundingClientRect();
    const el = doc.elementFromPoint((e.clientX - r.left) / scale, (e.clientY - r.top) / scale);
    return el && el !== doc.documentElement ? el : null;
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void shell.current?.requestFullscreen?.().catch(() => undefined);
  };

  // The iframe stays mounted (it holds the rendered page) even before the stage is measured.
  const shown = scale || 1;
  const dispW = Math.max(1, Math.round(vw * shown));
  const dispH = Math.max(1, Math.round(vh * shown));
  const empty = !loading && tl !== null && tl.firstSnapshot() < 0;
  const pages = useMemo(() => new Set(tl?.views.map((v) => v.page) ?? []).size, [tl]);
  const tabIndex = useMemo(() => {
    if (!tl || !snap.page || pages < 2) return 0;
    return [...new Set(tl.views.map((v) => v.page))].indexOf(snap.page) + 1;
  }, [tl, snap.page, pages]);

  return (
    <div ref={shell} className={clsx('flex min-h-0 flex-col overflow-hidden bg-zinc-950', fullscreen ? 'h-screen' : 'rounded-xl border border-zinc-800', className)}>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-zinc-800/80 bg-zinc-900/60 px-3">
        <span className="flex gap-1" aria-hidden>
          <span className="size-2 rounded-full bg-zinc-700" />
          <span className="size-2 rounded-full bg-zinc-700" />
          <span className="size-2 rounded-full bg-zinc-700" />
        </span>
        <span className="ml-1 min-w-0 flex-1 truncate rounded-md bg-zinc-950/70 px-2 py-0.5 font-mono text-[11px] text-zinc-300" title={snap.href ?? undefined}>
          {snap.href ?? (loading ? 'Loading recording…' : '—')}
        </span>
        {tabIndex > 0 && (
          <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-300" title={`This session used ${pages} tabs`}>
            Tab {tabIndex} of {pages}
          </span>
        )}
        <span className="tabular shrink-0 text-[11px] text-zinc-500" title="Recorded viewport">
          {vw}×{vh}
          {scale > 0 && scale < 1 && <span className="text-zinc-600"> · {Math.round(scale * 100)}%</span>}
        </span>
      </div>
      <div
        ref={area}
        className="relative min-h-0 flex-1 overflow-hidden bg-zinc-950 bg-[radial-gradient(circle,rgb(39_39_42/0.9)_1px,transparent_1px)] [background-size:18px_18px]"
      >
        <div
          className="absolute overflow-hidden rounded-md bg-white shadow-2xl ring-1 shadow-black/50 ring-zinc-700/60"
          style={{ left: Math.round((avail.w - dispW) / 2), top: Math.round((avail.h - dispH) / 2), width: dispW, height: dispH, visibility: scale > 0 ? 'visible' : 'hidden' }}
        >
          <div className="origin-top-left" style={{ width: vw, height: vh, transform: `scale(${shown})` }}>
            <iframe
              ref={frame}
              title="Session replay"
              sandbox="allow-same-origin"
              srcDoc={BLANK}
              onLoad={onLoad}
              className="pointer-events-none block border-0 bg-white"
              style={{ width: vw, height: vh }}
              tabIndex={-1}
            />
          </div>
          <canvas ref={canvas} className="pointer-events-none absolute inset-0" style={{ width: dispW, height: dispH }} />
          <div
            className={clsx('absolute inset-0', snap.picking ? 'cursor-crosshair' : 'cursor-pointer')}
            onPointerMove={(e) => {
              if (c.picking) c.setHover(pointAt(e));
            }}
            onPointerLeave={() => {
              if (c.picking) c.setHover(null);
            }}
            onClick={(e) => {
              if (c.picking) {
                c.select(pointAt(e));
                c.setHover(null);
                c.setPicking(false);
              } else c.toggle();
            }}
          />
          {!snap.visible && snap.ready && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-zinc-950/70 backdrop-blur-[1px]">
              <span className="flex items-center gap-2 rounded-lg bg-zinc-900/90 px-3 py-2 text-xs text-zinc-200 ring-1 ring-zinc-700">
                <EyeOff className="size-4 text-zinc-400" /> The user switched away from this tab
              </span>
            </div>
          )}
        </div>
        {(loading && !snap.ready) || empty ? (
          <div className="absolute inset-0 flex items-center justify-center">
            <span className="flex items-center gap-2 rounded-lg bg-zinc-900/95 px-3 py-2 text-xs text-zinc-300 ring-1 ring-zinc-800">
              {empty ? (
                live ? (
                  <>
                    <LoaderCircle className="size-4 animate-spin text-accent-300" /> Waiting for the first snapshot of this live session…
                  </>
                ) : (
                  'This recording has no page snapshot to replay.'
                )
              ) : (
                <>
                  <LoaderCircle className="size-4 animate-spin text-accent-300" /> Loading recording…
                </>
              )}
            </span>
          </div>
        ) : null}
        <SkipNotice skipped={snap.skipped} />
        {snap.waiting && (
          <span className="absolute top-3 right-3 flex items-center gap-1.5 rounded-full bg-zinc-900/95 px-2.5 py-1 text-[11px] text-zinc-200 ring-1 ring-zinc-700">
            <Radio className="size-3.5 animate-pulse text-rose-400" /> Waiting for live data…
          </span>
        )}
      </div>
      <Controls c={c} snap={snap} tl={tl} markers={markers} live={live} fullscreen={fullscreen} onFullscreen={toggleFullscreen} />
    </div>
  );
}

function SkipNotice({ skipped }: { skipped: PlayerSnapshot['skipped'] }) {
  const [shown, setShown] = useState<PlayerSnapshot['skipped']>(null);
  useEffect(() => {
    if (!skipped) return;
    setShown(skipped);
    const timer = setTimeout(() => setShown(null), 1600);
    return () => clearTimeout(timer);
  }, [skipped]);
  if (!shown) return null;
  return (
    <span className="pointer-events-none absolute top-3 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-zinc-900/95 px-3 py-1 text-[11px] text-zinc-200 ring-1 ring-zinc-700">
      <FastForward className="size-3.5 text-accent-300" /> Skipped {clockText(shown.ms)} of inactivity
    </span>
  );
}

// ------------------------------------------------------------------------------------- controls

function Controls({
  c,
  snap,
  tl,
  markers,
  live,
  fullscreen,
  onFullscreen,
}: {
  c: PlayerController;
  snap: PlayerSnapshot;
  tl: ReplayTimeline | null;
  markers: ScrubMarker[];
  live: boolean;
  fullscreen: boolean;
  onFullscreen: () => void;
}) {
  const start = tl?.start ?? 0;
  const duration = tl?.duration ?? 0;
  return (
    <div className="shrink-0 border-t border-zinc-800/80 bg-zinc-900/60 px-3 pt-1.5 pb-2.5">
      <Scrubber c={c} t={snap.t} tl={tl} markers={markers} />
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex items-center gap-1">
          <IconButton label="Back 5 seconds (←)" onClick={() => c.seek(c.t - 5000)} disabled={!tl}>
            <RotateCcw />
          </IconButton>
          <button
            type="button"
            onClick={() => c.toggle()}
            disabled={!tl}
            aria-label={snap.playing ? 'Pause (space)' : 'Play (space)'}
            title={snap.playing ? 'Pause (space)' : 'Play (space)'}
            className="focus-ring flex size-9 cursor-pointer items-center justify-center rounded-full bg-zinc-50 text-zinc-950 transition-colors hover:bg-white disabled:cursor-not-allowed disabled:opacity-40 [&_svg]:size-4"
          >
            {snap.playing ? <Pause className="fill-current" /> : <Play className="translate-x-px fill-current" />}
          </button>
          <IconButton label="Forward 5 seconds (→)" onClick={() => c.seek(c.t + 5000)} disabled={!tl}>
            <RotateCw />
          </IconButton>
        </div>
        <span className="tabular font-mono text-xs text-zinc-200">
          {clockText(snap.t - start)} <span className="text-zinc-600">/ {clockText(duration)}</span>
        </span>
        {tl && <span className="hidden text-[11px] text-zinc-500 md:inline">{formatDateTime(snap.t, { second: '2-digit' })}</span>}
        {live && (
          <span className="flex items-center gap-1 rounded-md bg-rose-500/10 px-1.5 py-0.5 text-[11px] font-medium text-rose-300 ring-1 ring-rose-500/30 ring-inset">
            <span className="size-1.5 animate-pulse rounded-full bg-rose-400" /> Live
          </span>
        )}
        <div className="ml-auto flex items-center gap-3">
          <Toggle size="sm" checked={snap.skip} onChange={(v) => c.setSkip(v)} label={<span className="text-xs text-zinc-300">Skip inactivity</span>} />
          <SegmentedControl<string>
            size="sm"
            options={SPEEDS.map((s) => ({ value: String(s), label: `${s}×` }))}
            value={String(snap.speed)}
            onChange={(v) => c.setSpeed(Number(v) as Speed)}
          />
          <IconButton label={fullscreen ? 'Exit full screen' : 'Full screen'} onClick={onFullscreen}>
            {fullscreen ? <Minimize2 /> : <Maximize2 />}
          </IconButton>
        </div>
      </div>
    </div>
  );
}

function Scrubber({ c, t, tl, markers }: { c: PlayerController; t: number; tl: ReplayTimeline | null; markers: ScrubMarker[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<{ resume: boolean } | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const start = tl?.start ?? 0;
  const span = Math.max(1, (tl?.end ?? 0) - start);
  const pct = (v: number) => `${(Math.min(Math.max((v - start) / span, 0), 1) * 100).toFixed(3)}%`;

  const fractionAt = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width)));
  };

  // One dot per position bucket, the most severe marker winning.
  const dots = useMemo(() => {
    const buckets = new Map<number, ScrubMarker & { count: number }>();
    for (const m of markers) {
      const b = Math.round(((m.t - start) / span) * 240);
      const cur = buckets.get(b);
      if (!cur) buckets.set(b, { ...m, count: 1 });
      else {
        cur.count++;
        if (MARKER_RANK[m.tone] > MARKER_RANK[cur.tone]) Object.assign(cur, { t: m.t, tone: m.tone, label: m.label });
      }
    }
    return [...buckets.values()];
  }, [markers, start, span]);

  const hoverT = hover === null ? null : start + hover * span;
  const hoverView = hoverT === null || !tl ? null : tl.views.find((v) => hoverT >= v.from && hoverT <= v.to);

  if (!tl) return <div className="h-6" />;
  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="Playback position"
      aria-valuemin={0}
      aria-valuemax={Math.round(span / 1000)}
      aria-valuenow={Math.round((t - start) / 1000)}
      aria-valuetext={clockText(t - start)}
      className="group focus-ring relative h-6 cursor-pointer touch-none rounded select-none"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { resume: c.playing };
        c.pause();
        c.seek(start + fractionAt(e.clientX) * span);
      }}
      onPointerMove={(e) => {
        const f = fractionAt(e.clientX);
        setHover(f);
        if (drag.current) c.seek(start + f * span);
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        if (d?.resume) c.play();
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onPointerLeave={() => setHover(null)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 15_000 : 5_000;
        if (e.key === 'ArrowLeft') c.seek(c.t - step);
        else if (e.key === 'ArrowRight') c.seek(c.t + step);
        else if (e.key === 'Home') c.seek(start);
        else if (e.key === 'End') c.seek(start + span);
        else return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-zinc-700/70 transition-[height] group-hover:h-2">
        {hover !== null && <div className="absolute inset-y-0 left-0 bg-zinc-500/40" style={{ width: `${hover * 100}%` }} />}
        <div className="absolute inset-y-0 left-0 bg-accent-500" style={{ width: pct(t) }} />
        {tl.gaps.map((g) => (
          <div
            key={g.from}
            className="absolute inset-y-0 bg-[repeating-linear-gradient(135deg,rgb(24_24_27/0.85)_0_3px,rgb(63_63_70/0.6)_3px_6px)]"
            style={{ left: pct(g.from), width: `calc(${pct(g.to)} - ${pct(g.from)})` }}
            title="No user activity"
          />
        ))}
      </div>
      {tl.views.slice(1).map((v) => (
        <span key={`${v.page}:${v.viewId}:${v.from}`} className="pointer-events-none absolute top-1 bottom-1 w-px bg-zinc-400/50" style={{ left: pct(v.from) }} />
      ))}
      {dots.map((m) => (
        <span
          key={`${m.t}:${m.tone}`}
          className={clsx('pointer-events-none absolute top-0 size-1.5 -translate-x-1/2 rounded-full ring-2 ring-zinc-900', MARKER_COLORS[m.tone])}
          style={{ left: pct(m.t) }}
        />
      ))}
      <span
        className="pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow ring-2 ring-accent-500 transition-transform group-hover:scale-110"
        style={{ left: pct(t) }}
      />
      {hover !== null && hoverT !== null && (
        <span
          className="pointer-events-none absolute bottom-full z-10 mb-1 max-w-72 -translate-x-1/2 truncate rounded-md bg-zinc-800 px-2 py-1 text-[11px] whitespace-nowrap text-zinc-100 shadow-lg ring-1 ring-zinc-700"
          style={{ left: `${Math.min(Math.max(hover * 100, 6), 94)}%` }}
        >
          <span className="tabular font-mono">{clockText(hoverT - start)}</span>
          {hoverView?.url && <span className="text-zinc-400"> · {pathOfUrl(hoverView.url)}</span>}
          {tl.gapAt(hoverT) && <span className="text-zinc-500"> · inactive</span>}
        </span>
      )}
    </div>
  );
}

function pathOfUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

// ------------------------------------------------------------------------------------- overlay

const RIPPLE: Record<string, [number, number, number]> = { click: [129, 140, 248], dead: [251, 191, 36], rage: [251, 113, 133] };
const RIPPLE_MS = 900;
const CURSOR = new Path2D('M0,0 L0,17 L4.5,12.5 L7.5,19 L10,18 L7,11.5 L13,11.5 Z');

/** Draws on a canvas laid over the scaled page; coordinates are the recorded viewport's pixels. */
function drawOverlay(cv: HTMLCanvasElement, c: PlayerController, scale: number, vw: number, vh: number): void {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(vw * scale * dpr));
  const h = Math.max(1, Math.round(vh * scale * dpr));
  if (cv.width !== w || cv.height !== h) {
    cv.width = w;
    cv.height = h;
  }
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const tl = c.timeline;
  const r = c.renderer;
  if (!tl || !r || r.state.snapshot < 0 || !scale) return;
  ctx.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0);
  // Sizes below are in screen pixels, whatever the scale.
  const px = 1 / scale;
  const t = c.t;
  const page = r.state.page;

  const focus = r.focusedElement();
  if (focus && !/^(?:html|body)$/i.test(focus.tagName) && focus.isConnected) {
    const b = focus.getBoundingClientRect();
    if (b.width || b.height) {
      ctx.strokeStyle = 'rgba(129,140,248,0.95)';
      ctx.lineWidth = 2 * px;
      roundRect(ctx, b.left - 2 * px, b.top - 2 * px, b.width + 4 * px, b.height + 4 * px, 4 * px);
      ctx.stroke();
    }
  }

  if (c.hover && c.hover !== c.selected && c.hover.isConnected) highlight(ctx, c.hover, px, false);
  if (c.selected?.isConnected) highlight(ctx, c.selected, px, true);

  if (!page || !r.state.visible) return;
  for (const e of tl.eventsBetween(t - RIPPLE_MS, t)) {
    const rgb = RIPPLE[e.kind];
    if (!rgb || e.page !== page || e.x === undefined || e.y === undefined) continue;
    const p = Math.min(1, Math.max(0, (t - e.t) / RIPPLE_MS));
    const big = e.kind === 'rage';
    const radius = ((big ? 12 : 6) + (big ? 30 : 20) * easeOut(p)) * px;
    ctx.beginPath();
    ctx.arc(e.x, e.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(${rgb.join(',')},${0.28 * (1 - p)})`;
    ctx.fill();
    ctx.lineWidth = (big ? 3 : 2) * px;
    ctx.strokeStyle = `rgba(${rgb.join(',')},${0.95 * (1 - p)})`;
    ctx.stroke();
  }

  const trail = tl.trail(page, t, 450);
  if (trail.length > 1) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 1; i < trail.length; i++) {
      const a = trail[i - 1]!;
      const b = trail[i]!;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = `rgba(129,140,248,${0.45 * (1 - b.age / 450)})`;
      ctx.lineWidth = 3 * px;
      ctx.stroke();
    }
  }

  const pointer = tl.pointerAt(page, t);
  if (pointer) {
    ctx.save();
    ctx.translate(pointer.x, pointer.y);
    ctx.scale(px, px);
    ctx.shadowColor = 'rgba(0,0,0,0.4)';
    ctx.shadowBlur = 3;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = '#ffffff';
    ctx.fill(CURSOR);
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = 1.2;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#18181b';
    ctx.stroke(CURSOR);
    ctx.restore();
  }
}

function highlight(ctx: CanvasRenderingContext2D, el: Element, px: number, selected: boolean): void {
  const b = el.getBoundingClientRect();
  ctx.fillStyle = selected ? 'rgba(99,102,241,0.12)' : 'rgba(99,102,241,0.2)';
  ctx.fillRect(b.left, b.top, b.width, b.height);
  ctx.strokeStyle = 'rgba(129,140,248,0.95)';
  ctx.lineWidth = (selected ? 2 : 1) * px;
  ctx.strokeRect(b.left, b.top, b.width, b.height);
  const label = `${describe(el)}  ${Math.round(b.width)}×${Math.round(b.height)}`;
  ctx.font = `${11 * px}px ui-monospace, SFMono-Regular, Menlo, monospace`;
  const tw = ctx.measureText(label).width + 10 * px;
  const th = 18 * px;
  const x = Math.max(0, b.left);
  const y = b.top - th - 2 * px >= 0 ? b.top - th - 2 * px : b.bottom + 2 * px;
  ctx.fillStyle = 'rgba(24,24,27,0.92)';
  roundRect(ctx, x, y, tw, th, 3 * px);
  ctx.fill();
  ctx.fillStyle = '#e0e7ff';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 5 * px, y + th / 2);
}

/** "button#buy.primary.large" for an element. */
export function describe(el: Element): string {
  let s = el.tagName.toLowerCase();
  if (el.id) s += `#${el.id}`;
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
  for (const c of cls) s += `.${c}`;
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

const easeOut = (p: number) => 1 - (1 - p) * (1 - p);
