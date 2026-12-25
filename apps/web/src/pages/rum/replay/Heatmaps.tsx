// Heatmaps: where users click on a page and how far down they scroll, drawn over a recorded visit
// of that page (rebuilt from session replay), per application, view (route) and device.
import { replayHref, type ReplayHeatmap, type ReplayHeatmapView } from '@shared/replay';
import { renderReplaySnapshot } from '@shared/replay-player';
import { clsx } from 'clsx';
import { ArrowLeft, Flame, Monitor, MousePointerClick, Play, ScrollText, Smartphone, Tablet } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../../../components/data';
import { SearchInput, SegmentedControl } from '../../../components/form';
import { ButtonLink, Card } from '../../../components/ui';
import { formatCompact, formatDateTime, formatNumber, relativeTime, pluralize, countOf } from '../../../lib/format';
import { useDocumentTitle } from '../../../lib/hooks';
import { useRumApps } from '../api';
import { FilterSelect, RumGate, RumHeader, useBackState, useParam, useRumHref, useRumQuery } from '../common';
import { useReplayHeatmap, useReplayHeatmapViews } from './api';

const BLANK = '<!DOCTYPE html><html><head></head><body></body></html>';
const CLICKABLE = 'a,button,input,select,summary,label,[role=button],[role=link],[role=menuitem],[role=tab],[role=option],[role=checkbox],[role=radio],[role=switch]';
const HEAT_STOPS: Array<[number, string]> = [
  [0, '#3b82f6'],
  [0.3, '#22d3ee'],
  [0.5, '#a3e635'],
  [0.72, '#facc15'],
  [1, '#ef4444'],
];
const HEAT_CSS = `linear-gradient(90deg, ${HEAT_STOPS.map(([, c]) => c).join(', ')})`;

type Mode = 'clicks' | 'scroll';
type Kind = 'click' | 'dead' | 'rage';
type Kinds = Record<Kind, boolean>;
interface Pt {
  x: number;
  y: number;
  kind: Kind;
}

const DEVICE_OPTIONS = [
  { value: '', label: 'All devices' },
  { value: 'desktop', label: 'Desktop', icon: <Monitor /> },
  { value: 'tablet', label: 'Tablet', icon: <Tablet /> },
  { value: 'mobile', label: 'Mobile', icon: <Smartphone /> },
];

export default function ReplayHeatmapsPage() {
  useDocumentTitle('Heatmaps');
  const { range } = useRumQuery('7d');
  const apps = useRumApps();
  const [appParam, setApp] = useParam('app', '');
  const [device, setDevice] = useParam('device', '');
  const [routeParam, setRoute] = useParam('view', '');
  const [modeParam, setMode] = useParam('mode', 'clicks');
  const mode: Mode = modeParam === 'scroll' ? 'scroll' : 'clicks';
  const appList = useMemo(() => apps.data?.apps ?? [], [apps.data]);
  const app = appList.some((a) => a.id === appParam) ? appParam : (appList[0]?.id ?? '');
  const q = useMemo(() => ({ app, device: device || undefined, from: range.from, to: range.to }), [app, device, range.from, range.to]);
  const views = useReplayHeatmapViews(q);
  const route = routeParam || views.data?.views[0]?.route || '';
  const heat = useReplayHeatmap({ ...q, route });
  const [kinds, setKinds] = useState<Kinds>({ click: true, dead: true, rage: true });
  const [highlight, setHighlight] = useState<string | null>(null);
  const [reveal, setReveal] = useState<{ target: string; n: number } | null>(null);
  const href = useRumHref();
  const here = useBackState();
  const data = heat.data && heat.data.route === route ? heat.data : undefined;

  return (
    <div>
      <RumHeader
        tab="replay"
        range={range}
        filters={false}
        actions={
          <ButtonLink to={href('/rum/replay')} size="sm" icon={<ArrowLeft />}>
            Recordings
          </ButtonLink>
        }
      />
      <RumGate>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h2 className="mr-2 flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Flame className="size-4 text-amber-400" /> Heatmaps
          </h2>
          <FilterSelect label="Application" value={app} onChange={(v) => setApp(v || null)} options={appList.map((a) => ({ value: a.id, label: a.name }))} />
          <SegmentedControl size="sm" value={device} onChange={(v) => setDevice(v || null)} options={DEVICE_OPTIONS} />
          <span className="ml-auto text-xs text-zinc-500">Clicks and scroll depth from recorded sessions; open a page to see it as users saw it.</span>
        </div>
        <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)] xl:h-[calc(100vh-14rem)] xl:min-h-[560px] xl:grid-cols-[260px_minmax(0,1fr)_290px]">
          <ViewList
            views={views.data?.views}
            loading={views.isLoading}
            error={views.error}
            selected={route}
            onSelect={(r) => {
              setRoute(r);
              setHighlight(null);
            }}
          />
          <Card className="flex min-h-[540px] min-w-0 flex-col overflow-hidden xl:min-h-0">
            <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
              <SegmentedControl
                size="sm"
                value={mode}
                onChange={(v) => setMode(v === 'clicks' ? null : v)}
                options={[
                  { value: 'clicks', label: 'Clicks', icon: <MousePointerClick /> },
                  { value: 'scroll', label: 'Scroll depth', icon: <ScrollText /> },
                ]}
              />
              {mode === 'clicks' && <KindToggles kinds={kinds} onChange={setKinds} points={data?.points} />}
              <div className="ml-auto flex min-w-0 items-center gap-2">
                {data?.background && (
                  <>
                    <span className="truncate text-[11px] text-zinc-500" title={formatDateTime(data.background.takenAt, { second: '2-digit', year: 'numeric' })}>
                      Page from a visit {relativeTime(data.background.takenAt)} · {data.background.width}×{data.background.height}
                    </span>
                    <ButtonLink to={replayHref(data.background.sessionId, { appId: data.appId, at: data.background.takenAt })} state={here} size="xs" icon={<Play />}>
                      Play this visit
                    </ButtonLink>
                  </>
                )}
              </div>
            </div>
            <div className="relative min-h-0 flex-1">
              {!route ? (
                <EmptyState
                  icon={<Flame />}
                  title="No clicks recorded yet"
                  description="Heatmaps are built from recorded sessions. Turn on session replay for this application and clicks show up here within a minute."
                  className="h-full"
                />
              ) : heat.error ? (
                <ErrorState error={heat.error} onRetry={() => void heat.refetch()} />
              ) : !data ? (
                <LoadingState label="Loading heatmap…" />
              ) : !data.background ? (
                <EmptyState
                  icon={<Flame />}
                  title="No recorded visit of this page to draw on"
                  description="Clicks were recorded, but no visit in this range starts with a full page snapshot small enough to render. Widen the time range."
                  className="h-full"
                />
              ) : (
                <HeatmapFrame key={`${data.appId}|${data.route}|${data.background.sessionId}|${data.background.takenAt}`} heat={data} mode={mode} kinds={kinds} highlight={highlight} reveal={reveal} />
              )}
            </div>
            <Legend mode={mode} />
          </Card>
          <div className="flex min-h-0 min-w-0 flex-col gap-4 lg:col-span-2 xl:col-span-1">
            <TargetList
              heat={data}
              highlight={highlight}
              onHover={setHighlight}
              onReveal={(target) => {
                setHighlight(target);
                setReveal((prev) => ({ target, n: (prev?.n ?? 0) + 1 }));
              }}
            />
            <ScrollReach heat={data} />
          </div>
        </div>
      </RumGate>
    </div>
  );
}

// ------------------------------------------------------------------------------------- side lists

function ViewList({
  views,
  loading,
  error,
  selected,
  onSelect,
}: {
  views: ReplayHeatmapView[] | undefined;
  loading: boolean;
  error: unknown;
  selected: string;
  onSelect: (route: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const shown = (views ?? []).filter((v) => v.route.toLowerCase().includes(filter.trim().toLowerCase()));
  const max = Math.max(1, ...(views ?? []).map((v) => v.sessions));
  return (
    <Card className="flex max-h-[420px] min-h-0 flex-col overflow-hidden lg:max-h-none">
      <div className="border-b border-zinc-800/70 p-2.5">
        <SearchInput value={filter} onChange={setFilter} placeholder="Filter pages…" className="sm:w-full" />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {loading ? (
          <LoadingState />
        ) : error ? (
          <p className="px-3 py-4 text-xs text-rose-300">Could not load pages.</p>
        ) : !shown.length ? (
          <p className="px-3 py-4 text-xs text-zinc-500">{views?.length ? 'No page matches.' : 'No recorded clicks in this time range.'}</p>
        ) : (
          shown.map((v) => {
            const active = v.route === selected;
            return (
              <button
                key={v.route}
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelect(v.route)}
                className={clsx(
                  'focus-ring relative block w-full cursor-pointer border-l-2 px-3 py-2 text-left transition-colors',
                  active ? 'border-accent-500 bg-accent-500/10' : 'border-transparent hover:bg-zinc-800/40',
                )}
              >
                <div className={clsx('truncate font-mono text-xs', active ? 'text-zinc-50' : 'text-zinc-300')} title={v.route}>
                  {v.route}
                </div>
                <div className="tabular mt-1 flex items-center gap-2.5 text-[11px] text-zinc-500">
                  <span>{countOf(v.sessions, 'session')}</span>
                  <span>{countOf(v.clicks, 'click')}</span>
                  {v.rageClicks > 0 && <span className="text-rose-300">{formatCompact(v.rageClicks)} rage</span>}
                  {v.deadClicks > 0 && <span className="text-amber-300">{formatCompact(v.deadClicks)} dead</span>}
                </div>
                <span className="absolute bottom-0 left-3 h-px bg-accent-400/50" style={{ width: `calc((100% - 1.5rem) * ${v.sessions / max})` }} />
              </button>
            );
          })
        )}
      </div>
    </Card>
  );
}

function TargetList({ heat, highlight, onHover, onReveal }: { heat: ReplayHeatmap | undefined; highlight: string | null; onHover: (t: string | null) => void; onReveal: (t: string) => void }) {
  const targets = heat?.targets ?? [];
  const max = Math.max(1, ...targets.map((t) => t.clicks));
  return (
    <Card className="flex max-h-[420px] min-h-0 flex-1 flex-col overflow-hidden xl:max-h-none">
      <div className="flex items-center justify-between border-b border-zinc-800/70 px-3 py-2.5">
        <h3 className="text-xs font-semibold text-zinc-200">Most clicked elements</h3>
        {heat && <span className="tabular text-[11px] text-zinc-500">{pluralize(heat.sessions, 'session')}</span>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1" onMouseLeave={() => onHover(null)}>
        {!heat ? null : !targets.length ? (
          <p className="px-3 py-4 text-xs text-zinc-500">No clicks on this page.</p>
        ) : (
          targets.map((t) => (
            <button
              key={t.target}
              type="button"
              onMouseEnter={() => onHover(t.target)}
              onFocus={() => onHover(t.target)}
              onClick={() => onReveal(t.target)}
              title="Show on the page"
              className={clsx('focus-ring block w-full cursor-pointer px-3 py-1.5 text-left transition-colors', highlight === t.target ? 'bg-accent-500/10' : 'hover:bg-zinc-800/40')}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-[11px] text-zinc-200">{t.target}</span>
                <span className="tabular shrink-0 text-[11px] text-zinc-300">{formatCompact(t.clicks)}</span>
              </div>
              <div className="mt-1 flex items-center gap-2">
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-zinc-800">
                  <div className="h-full rounded-full bg-gradient-to-r from-amber-400 to-rose-500" style={{ width: `${(t.clicks / max) * 100}%` }} />
                </div>
                {t.rage > 0 && <span className="tabular text-[10px] text-rose-300">{t.rage} rage</span>}
                {t.dead > 0 && <span className="tabular text-[10px] text-amber-300">{t.dead} dead</span>}
              </div>
            </button>
          ))
        )}
      </div>
    </Card>
  );
}

function ScrollReach({ heat }: { heat: ReplayHeatmap | undefined }) {
  const reach = heat?.scrollReach ?? [];
  const any = reach.some((v) => v > 0);
  return (
    <Card className="p-3">
      <h3 className="mb-2 text-xs font-semibold text-zinc-200">Scroll reach</h3>
      {!heat ? null : !any ? (
        <p className="text-xs text-zinc-500">No scrolling recorded on this page.</p>
      ) : (
        <div className="flex flex-col gap-1">
          {reach.map((v, i) => (
            <div key={i} className="flex items-center gap-2 text-[11px]">
              <span className="tabular w-9 shrink-0 text-right text-zinc-500">{(i + 1) * 10}%</span>
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
                <div className="h-full rounded-full" style={{ width: `${v}%`, background: heatColor(v / 100) }} />
              </div>
              <span className="tabular w-10 shrink-0 text-right text-zinc-300">{Math.round(v)}%</span>
            </div>
          ))}
          <p className="mt-1 text-[11px] text-zinc-500">Share of visits that scrolled at least this far down the page.</p>
        </div>
      )}
    </Card>
  );
}

function KindToggles({ kinds, onChange, points }: { kinds: Kinds; onChange: (k: Kinds) => void; points: ReplayHeatmap['points'] | undefined }) {
  const count = (k: Kind) => points?.filter((p) => p.kind === k).length ?? 0;
  const items: Array<{ kind: Kind; label: string; dot: ReactNode }> = [
    { kind: 'click', label: 'Clicks', dot: <span className="size-2 rounded-full" style={{ background: HEAT_CSS }} /> },
    { kind: 'rage', label: 'Rage', dot: <span className="size-2 rounded-full bg-rose-500 ring-2 ring-rose-500/30" /> },
    { kind: 'dead', label: 'Dead', dot: <span className="size-2 rounded-full bg-amber-400" /> },
  ];
  return (
    <div className="flex items-center gap-1">
      {items.map((it) => (
        <button
          key={it.kind}
          type="button"
          aria-pressed={kinds[it.kind]}
          onClick={() => onChange({ ...kinds, [it.kind]: !kinds[it.kind] })}
          className={clsx(
            'focus-ring inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[11px] transition-colors',
            kinds[it.kind] ? 'border-zinc-700 bg-zinc-800/70 text-zinc-100' : 'border-zinc-800 text-zinc-500 line-through decoration-zinc-600 hover:text-zinc-300',
          )}
        >
          {it.dot}
          {it.label}
          <span className="tabular text-zinc-500">{formatCompact(count(it.kind))}</span>
        </button>
      ))}
    </div>
  );
}

function Legend({ mode }: { mode: Mode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-zinc-800/70 px-3 py-2 text-[11px] text-zinc-500">
      <span className="flex items-center gap-2">
        {mode === 'clicks' ? 'Fewer clicks' : '0% of visits'}
        <span className="h-1.5 w-24 rounded-full" style={{ background: HEAT_CSS }} />
        {mode === 'clicks' ? 'More clicks' : '100%'}
      </span>
      {mode === 'clicks' ? (
        <>
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-rose-500 ring-2 ring-rose-500/30" /> Rage click (3+ fast clicks)
          </span>
          <span className="flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-amber-400" /> Dead click (nothing happened)
          </span>
        </>
      ) : (
        <span>The dashed line is the fold of the visit shown.</span>
      )}
      <span className="ml-auto">Scroll the page with the mouse wheel; hover an element for its clicks.</span>
    </div>
  );
}

// ------------------------------------------------------------------------------------- frame

let lut: Uint8ClampedArray | null = null;
/** 256 RGBA colors along the heat gradient. */
function heatLut(): Uint8ClampedArray {
  if (lut) return lut;
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 1;
  const ctx = c.getContext('2d')!;
  const g = ctx.createLinearGradient(0, 0, 256, 0);
  for (const [at, color] of HEAT_STOPS) g.addColorStop(at, color);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 256, 1);
  lut = ctx.getImageData(0, 0, 256, 1).data;
  return lut;
}

function heatColor(v: number, alpha = 1): string {
  const l = heatLut();
  const i = Math.max(0, Math.min(255, Math.round(v * 255))) * 4;
  return `rgba(${l[i]}, ${l[i + 1]}, ${l[i + 2]}, ${alpha})`;
}

/** The short element description the recorder sends with clicks (`button#pay.primary`). */
function targetOf(el: Element): string {
  const c = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
  return (el.tagName.toLowerCase() + (el.id && /^[\w-]{1,40}$/.test(el.id) ? '#' + el.id : '') + (c ? '.' + c : '')).slice(0, 100);
}

function matches(doc: Document, target: string): Element[] {
  try {
    return [...doc.querySelectorAll(target)].slice(0, 30);
  } catch {
    return [];
  }
}

interface HoverInfo {
  target: string;
  /** Element box in page coordinates of the recorded page. */
  box: { x: number; y: number; w: number; h: number };
  /** Pointer position over the frame (screen px). */
  px: number;
  py: number;
}

function HeatmapFrame({ heat, mode, kinds, highlight, reveal }: { heat: ReplayHeatmap; mode: Mode; kinds: Kinds; highlight: string | null; reveal: { target: string; n: number } | null }) {
  const bg = heat.background!;
  const vw = bg.width || 1280;
  const vh = bg.height || 800;
  const wrap = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const shadow = useRef<HTMLCanvasElement | null>(null);
  const scrollY = useRef(0);
  const raf = useRef(0);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  const [ready, setReady] = useState(false);
  const [broken, setBroken] = useState(false);
  const [pageH, setPageH] = useState(vh);
  const [scroll, setScroll] = useState(0);
  const [hover, setHover] = useState<HoverInfo | null>(null);
  const scale = box ? Math.max(0.05, Math.min(1, (box.w - 40) / vw, (box.h - 24) / vh)) : 0;
  const dispW = Math.round(vw * scale);
  const dispH = Math.round(vh * scale);
  const maxScroll = Math.max(0, pageH - vh);

  const pts = useMemo<Pt[]>(() => heat.points.map((p) => ({ x: p.vw > 0 && p.vw !== vw ? (p.x * vw) / p.vw : p.x, y: p.y, kind: p.kind })), [heat.points, vw]);
  const stats = useMemo(() => {
    const m = new Map<string, { clicks: number; dead: number; rage: number }>();
    for (const t of heat.targets) m.set(t.target, t);
    return m;
  }, [heat.targets]);

  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setBox({ w: e!.contentRect.width, h: e!.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const win = () => frame.current?.contentWindow ?? null;
  const doc = () => frame.current?.contentDocument ?? null;

  const draw = useCallback(() => {
    const c = canvas.current;
    if (!c || !scale) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(dispW * dpr);
    const H = Math.round(dispH * dpr);
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const sy = scrollY.current;
    const k = scale * dpr;

    if (mode === 'clicks' && kinds.click) {
      const clicks = pts.filter((p) => p.kind === 'click');
      if (clicks.length) {
        const r = Math.round(20 * dpr);
        const brush = brushOf(r);
        const off = (shadow.current ??= document.createElement('canvas'));
        off.width = W;
        off.height = H;
        const o = off.getContext('2d', { willReadFrequently: true });
        if (o) {
          o.clearRect(0, 0, W, H);
          o.globalAlpha = Math.max(0.06, Math.min(0.55, 2.2 / Math.sqrt(clicks.length)));
          for (const p of clicks) {
            const X = p.x * k;
            const Y = (p.y - sy) * k;
            if (Y < -r || Y > H + r || X < -r || X > W + r) continue;
            o.drawImage(brush, X - r, Y - r);
          }
          const img = o.getImageData(0, 0, W, H);
          const d = img.data;
          const l = heatLut();
          for (let i = 3; i < d.length; i += 4) {
            const a = d[i]!;
            if (!a) continue;
            const j = a * 4;
            d[i - 3] = l[j]!;
            d[i - 2] = l[j + 1]!;
            d[i - 1] = l[j + 2]!;
            d[i] = Math.min(215, 40 + a * 1.25);
          }
          ctx.putImageData(img, 0, 0);
        }
      }
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (mode === 'scroll') {
      const H10 = pageH / 10;
      for (let i = 0; i < 10; i++) {
        const y0 = (i * H10 - sy) * scale;
        const y1 = ((i + 1) * H10 - sy) * scale;
        if (y1 < 0 || y0 > dispH) continue;
        const v = (heat.scrollReach[i] ?? 0) / 100;
        ctx.fillStyle = heatColor(v, 0.42);
        ctx.fillRect(0, y0, dispW, y1 - y0);
        const label = `${Math.round(v * 100)}% reached ${(i + 1) * 10}%`;
        ctx.font = '600 11px ui-sans-serif, system-ui, sans-serif';
        const tw = ctx.measureText(label).width;
        const ly = Math.max(4, Math.min(dispH - 22, y1 - 22));
        ctx.fillStyle = 'rgba(9, 9, 11, 0.82)';
        roundRect(ctx, dispW - tw - 22, ly, tw + 14, 18, 9);
        ctx.fill();
        ctx.fillStyle = '#fafafa';
        ctx.fillText(label, dispW - tw - 15, ly + 12.5);
      }
      const fold = (vh - sy) * scale;
      if (fold > 0 && fold < dispH) {
        ctx.setLineDash([6, 4]);
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(0, fold);
        ctx.lineTo(dispW, fold);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    if (mode === 'clicks') {
      for (const p of pts) {
        if (p.kind === 'click' || !kinds[p.kind]) continue;
        const X = p.x * scale;
        const Y = (p.y - sy) * scale;
        if (Y < -12 || Y > dispH + 12) continue;
        ctx.beginPath();
        if (p.kind === 'rage') {
          ctx.arc(X, Y, 8, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(244, 63, 94, 0.22)';
          ctx.fill();
          ctx.beginPath();
          ctx.arc(X, Y, 4, 0, Math.PI * 2);
          ctx.fillStyle = '#f43f5e';
        } else {
          ctx.arc(X, Y, 3.5, 0, Math.PI * 2);
          ctx.fillStyle = '#fbbf24';
        }
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(9, 9, 11, 0.8)';
        ctx.stroke();
      }
    }

    // Elements of the hovered list entry, and the element under the pointer.
    const d = doc();
    const boxes: Array<{ x: number; y: number; w: number; h: number; strong: boolean }> = [];
    if (d && highlight) {
      for (const el of matches(d, highlight)) {
        const r = el.getBoundingClientRect();
        if (r.width || r.height) boxes.push({ x: r.left, y: r.top + (win()?.scrollY ?? 0), w: r.width, h: r.height, strong: true });
      }
    }
    if (hover) boxes.push({ ...hover.box, strong: false });
    for (const b of boxes) {
      const x = b.x * scale;
      const y = (b.y - sy) * scale;
      ctx.fillStyle = b.strong ? 'rgba(129, 140, 248, 0.16)' : 'rgba(255, 255, 255, 0.08)';
      ctx.fillRect(x, y, b.w * scale, b.h * scale);
      ctx.lineWidth = b.strong ? 2 : 1.5;
      ctx.strokeStyle = b.strong ? '#818cf8' : 'rgba(255,255,255,0.85)';
      ctx.strokeRect(x, y, b.w * scale, b.h * scale);
    }
  }, [scale, dispW, dispH, mode, kinds, pts, pageH, heat.scrollReach, vh, highlight, hover]);

  const drawRef = useRef(draw);
  useEffect(() => {
    drawRef.current = draw;
    draw();
  }, [draw]);
  const schedule = useCallback(() => {
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      drawRef.current();
    });
  }, []);
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  // Rebuild the recorded page once the blank frame has loaded, then measure it.
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((t) => clearTimeout(t)), []);
  const onLoad = () => {
    const d = doc();
    const w = win();
    if (!d || !w) return;
    try {
      renderReplaySnapshot(d, bg.records, bg.at, bg.url);
    } catch {
      setBroken(true);
      return;
    }
    const measure = () => {
      const h = d.scrollingElement?.scrollHeight ?? d.documentElement?.scrollHeight ?? vh;
      setPageH(Math.max(vh, Math.min(h, 40_000)));
      schedule();
    };
    w.scrollTo(0, 0);
    w.addEventListener(
      'scroll',
      () => {
        scrollY.current = w.scrollY;
        setScroll(w.scrollY);
        setHover(null);
        schedule();
      },
      { passive: true },
    );
    measure();
    timers.current.push(window.setTimeout(measure, 400), window.setTimeout(measure, 1500));
    setReady(true);
  };

  // The wheel scrolls the recorded page (and the app page once the recorded one is at an end).
  useEffect(() => {
    const el = overlay.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const w = win();
      if (!w || !scale) return;
      const top = w.scrollY;
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * vh : e.deltaY;
      if ((dy < 0 && top <= 0) || (dy > 0 && top >= maxScroll - 1)) return;
      e.preventDefault();
      w.scrollTo(0, Math.max(0, Math.min(maxScroll, top + dy / Math.max(scale, 0.25))));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [scale, maxScroll, vh]);

  useEffect(() => {
    if (!reveal || !ready) return;
    const d = doc();
    const w = win();
    const el = d && matches(d, reveal.target)[0];
    if (!el || !w) return;
    const r = el.getBoundingClientRect();
    w.scrollTo(0, Math.max(0, Math.min(maxScroll, r.top + w.scrollY - vh / 3)));
    // Only a new request scrolls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reveal, ready]);

  const onPointerMove = (e: ReactPointerEvent) => {
    const d = doc();
    const w = win();
    if (!d || !w || !scale) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / scale;
    const y = (e.clientY - rect.top) / scale;
    const hit = d.elementFromPoint(x, y);
    const el = hit && (hit.closest(CLICKABLE) ?? hit);
    if (!el || el === d.documentElement || el === d.body) {
      setHover(null);
      return;
    }
    const r = el.getBoundingClientRect();
    setHover({ target: targetOf(el), box: { x: r.left, y: r.top + w.scrollY, w: r.width, h: r.height }, px: e.clientX - rect.left, py: e.clientY - rect.top });
  };

  const hoverStats = hover && countIn(pts, hover.box);
  const targetStats = hover && stats.get(hover.target);

  return (
    <div ref={wrap} className="absolute inset-0 flex items-start justify-center overflow-hidden bg-[radial-gradient(var(--color-zinc-800)_1px,transparent_1px)] p-3 [background-size:16px_16px]">
      <div className={clsx('relative flex gap-2', !scale && 'invisible')}>
        <div className="relative overflow-hidden rounded-md shadow-2xl ring-1 shadow-black/50 ring-zinc-700/60" style={{ width: dispW, height: dispH }}>
          <iframe
            ref={frame}
            title="Recorded page"
            sandbox="allow-same-origin"
            srcDoc={BLANK}
            onLoad={onLoad}
            className="pointer-events-none absolute top-0 left-0 block origin-top-left border-0 bg-white"
            style={{ width: vw, height: vh, transform: `scale(${scale || 1})` }}
          />
          <canvas ref={canvas} className="pointer-events-none absolute inset-0" style={{ width: dispW, height: dispH }} />
          <div
            ref={overlay}
            role="img"
            aria-label={`${mode === 'clicks' ? 'Click' : 'Scroll'} heatmap of ${heat.route}`}
            className="absolute inset-0 cursor-crosshair"
            onPointerMove={onPointerMove}
            onPointerLeave={() => setHover(null)}
          />
          {hover && hoverStats && (
            <div
              className="pointer-events-none absolute z-10 max-w-64 rounded-md border border-zinc-700 bg-zinc-950/95 px-2.5 py-1.5 text-[11px] shadow-lg"
              style={{ left: Math.min(hover.px + 14, dispW - 200), top: Math.min(hover.py + 14, dispH - 60) }}
            >
              <div className="truncate font-mono text-zinc-200">{hover.target}</div>
              <div className="tabular mt-0.5 text-zinc-400">
                {pluralize(hoverStats.click, 'click')} here
                {hoverStats.rage > 0 && <span className="text-rose-300"> · {hoverStats.rage} rage</span>}
                {hoverStats.dead > 0 && <span className="text-amber-300"> · {hoverStats.dead} dead</span>}
              </div>
              {targetStats && targetStats.clicks !== hoverStats.click && (
                <div className="tabular text-zinc-500">{formatNumber(targetStats.clicks)} on all such elements</div>
              )}
            </div>
          )}
          {(!ready || broken) && (
            <div className="absolute inset-0 flex items-center justify-center bg-zinc-950/80 text-xs text-zinc-400">{broken ? 'This page could not be rebuilt.' : 'Rebuilding the page…'}</div>
          )}
        </div>
        {maxScroll > 0 && <ScrollTrack height={dispH} pageH={pageH} vh={vh} scroll={scroll} onScroll={(y) => win()?.scrollTo(0, y)} />}
      </div>
    </div>
  );
}

const brushes = new Map<number, HTMLCanvasElement>();
/** A soft round stamp of radius `r`. */
function brushOf(r: number): HTMLCanvasElement {
  let b = brushes.get(r);
  if (b) return b;
  b = document.createElement('canvas');
  b.width = b.height = r * 2;
  const ctx = b.getContext('2d')!;
  const g = ctx.createRadialGradient(r, r, 0, r, r, r);
  g.addColorStop(0, 'rgba(0,0,0,1)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, r * 2, r * 2);
  brushes.set(r, b);
  return b;
}

function countIn(pts: Pt[], b: { x: number; y: number; w: number; h: number }) {
  const out = { click: 0, dead: 0, rage: 0 };
  for (const p of pts) if (p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h) out[p.kind]++;
  return out;
}

/** A scrollbar for the recorded page. */
function ScrollTrack({ height, pageH, vh, scroll, onScroll }: { height: number; pageH: number; vh: number; scroll: number; onScroll: (y: number) => void }) {
  const max = Math.max(1, pageH - vh);
  const thumb = Math.max(24, (vh / pageH) * height);
  const top = (Math.min(scroll, max) / max) * (height - thumb);
  const at = (e: ReactPointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    onScroll(Math.max(0, Math.min(max, ((e.clientY - r.top - thumb / 2) / Math.max(1, height - thumb)) * max)));
  };
  return (
    <div
      role="scrollbar"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(scroll)}
      className="relative w-2.5 cursor-pointer rounded-full bg-zinc-800/80"
      style={{ height }}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        at(e);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) at(e);
      }}
      title={`${formatNumber(Math.round(scroll))}–${formatNumber(Math.round(scroll + vh))} of ${formatNumber(Math.round(pageH))} px`}
    >
      <div className="absolute inset-x-0 rounded-full bg-zinc-500 hover:bg-zinc-400" style={{ top, height: thumb }} />
    </div>
  );
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
