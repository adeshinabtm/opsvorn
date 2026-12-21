// Response time chart for one component on the public page (average with the slowest check per bucket).
import type { PublicMetricsPayload } from '@shared/statuspages';
import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useSearchParams } from 'react-router';
import { spApi } from '../api';
import { usePublic } from './shared';

type Range = PublicMetricsPayload['range'];
const RANGES: Range[] = ['24h', '7d', '30d', '90d'];
const H = 150;
const PAD_TOP = 8;

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e!.contentRect.width)));
    ro.observe(el);
    setWidth(Math.floor(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

function niceCeil(v: number): number {
  if (v <= 0) return 100;
  const pow = 10 ** Math.floor(Math.log10(v));
  const n = v / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return step * pow;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

/** Path segments through the non-null values (gaps where there was no data). */
function segments(xs: number[], ys: Array<number | null>): Array<Array<[number, number]>> {
  const out: Array<Array<[number, number]>> = [];
  let cur: Array<[number, number]> = [];
  ys.forEach((y, i) => {
    if (y === null) {
      if (cur.length) out.push(cur);
      cur = [];
    } else cur.push([xs[i]!, y]);
  });
  if (cur.length) out.push(cur);
  return out;
}

const line = (seg: Array<[number, number]>) => seg.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');

export default function ResponseTime({ componentId }: { componentId: string }) {
  const { t, f, slug } = usePublic();
  const [search] = useSearchParams();
  const audience = search.get('audience') === 'public' ? 'public' : undefined;
  const [range, setRange] = useState<Range>('24h');
  const [hover, setHover] = useState<number | null>(null);
  const [box, width] = useWidth<HTMLDivElement>();
  const q = useQuery({
    queryKey: ['public-metrics', slug, componentId, range, audience ?? ''],
    queryFn: () => spApi.metrics(slug, componentId, range, audience),
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
  const points = useMemo(() => q.data?.points ?? [], [q.data]);

  const chart = useMemo(() => {
    const avgs = points.map((p) => p.avg).filter((v): v is number => v !== null);
    const maxes = points.map((p) => p.max).filter((v): v is number => v !== null);
    if (!avgs.length || width < 40) return null;
    const cap = Math.max(percentile(maxes.length ? maxes : avgs, 95) * 1.15, Math.max(...avgs) * 1.1);
    const yMax = niceCeil(cap);
    const n = points.length;
    const xs = points.map((_, i) => (n === 1 ? width / 2 : (i / (n - 1)) * width));
    const y = (v: number) => PAD_TOP + (1 - Math.min(v, yMax) / yMax) * (H - PAD_TOP);
    const avgSegs = segments(
      xs,
      points.map((p) => (p.avg === null ? null : y(p.avg))),
    );
    const maxSegs = segments(
      xs,
      points.map((p) => (p.max === null ? null : y(p.max))),
    );
    return {
      xs,
      y,
      yMax,
      avgLine: avgSegs.map(line).join(''),
      area: avgSegs.map((s) => `${line(s)}L${s[s.length - 1]![0].toFixed(1)},${H}L${s[0]![0].toFixed(1)},${H}Z`).join(''),
      maxLine: maxSegs.map(line).join(''),
      avg: avgs.reduce((a, b) => a + b, 0) / avgs.length,
      max: maxes.length ? Math.max(...maxes) : Math.max(...avgs),
    };
  }, [points, width]);

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    if (!chart || !points.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const i = Math.round((x / rect.width) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, i)));
  };

  const label = (iso: string) => (range === '24h' ? f.time(iso) : f.date(iso));
  const hp = hover !== null ? points[hover] : null;

  return (
    <div className="mt-4 rounded-lg border border-zinc-800/80 bg-zinc-950/40 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3 text-[11px] text-zinc-500">
          <span className="font-medium text-zinc-300">{t('section.responseTime')}</span>
          {chart && (
            <>
              <span className="inline-flex items-center gap-1">
                <span className="h-0.5 w-3 rounded bg-(--sp-link)" /> {t('responseTime.avg')} <span className="text-zinc-300 tabular-nums">{f.ms(chart.avg)}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-0 w-3 border-t border-dashed border-zinc-500" /> {t('responseTime.max')} <span className="text-zinc-300 tabular-nums">{f.ms(chart.max)}</span>
              </span>
            </>
          )}
        </div>
        <div className="inline-flex rounded-md border border-zinc-800 bg-zinc-900/70 p-0.5" role="group" aria-label={t('section.responseTime')}>
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => {
                setRange(r);
                setHover(null);
              }}
              aria-pressed={range === r}
              className={clsx(
                'focus-ring rounded px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors',
                range === r ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-500 hover:text-zinc-300',
              )}
            >
              {r}
            </button>
          ))}
        </div>
      </div>
      <div ref={box} className="relative" style={{ height: H + 18 }}>
        {q.isLoading ? (
          <div className="h-full animate-pulse rounded bg-zinc-800/30" />
        ) : !chart ? (
          <div className="grid h-full place-items-center text-xs text-zinc-500">{q.isError ? (q.error as Error).message : t('responseTime.none')}</div>
        ) : (
          <>
            {[0.5, 1].map((frac) => (
              <span key={frac} className="pointer-events-none absolute left-0 text-[10px] text-zinc-500 tabular-nums" style={{ top: chart.y(chart.yMax * frac) - 7 }}>
                {f.ms(chart.yMax * frac)}
              </span>
            ))}
            <svg width={width} height={H} className="block overflow-visible" onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={t('section.responseTime')}>
              {[0.5, 1].map((frac) => (
                <line key={frac} x1={0} x2={width} y1={chart.y(chart.yMax * frac)} y2={chart.y(chart.yMax * frac)} className="stroke-zinc-800" strokeDasharray="2 4" />
              ))}
              <line x1={0} x2={width} y1={H - 0.5} y2={H - 0.5} className="stroke-zinc-800" />
              <path d={chart.area} fill="var(--sp-link)" opacity={0.14} />
              <path d={chart.maxLine} fill="none" className="stroke-zinc-500" strokeWidth={1} strokeDasharray="3 3" />
              <path d={chart.avgLine} fill="none" stroke="var(--sp-link)" strokeWidth={1.75} strokeLinejoin="round" />
              {hp && hover !== null && (
                <g>
                  <line x1={chart.xs[hover]} x2={chart.xs[hover]} y1={0} y2={H} className="stroke-zinc-600" />
                  {hp.avg !== null && <circle cx={chart.xs[hover]} cy={chart.y(hp.avg)} r={3.5} fill="var(--sp-link)" className="stroke-zinc-900" strokeWidth={1.5} />}
                </g>
              )}
            </svg>
            <div className="mt-1 flex justify-between text-[10px] text-zinc-500 tabular-nums">
              <span>{points[0] ? label(points[0].t) : ''}</span>
              <span>{points.length ? label(points[points.length - 1]!.t) : ''}</span>
            </div>
            {hp && hover !== null && (
              <div
                className="pointer-events-none absolute top-0 z-10 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] shadow-xl shadow-black/30"
                style={{ left: Math.min(Math.max(chart.xs[hover]! - 70, 0), Math.max(0, width - 140)) }}
              >
                <div className="font-medium whitespace-nowrap text-zinc-100">{f.dateTime(hp.t)}</div>
                <div className="whitespace-nowrap text-zinc-400">
                  {t('responseTime.avg')} <span className="text-zinc-200 tabular-nums">{hp.avg === null ? '—' : f.ms(hp.avg)}</span>
                </div>
                <div className="whitespace-nowrap text-zinc-400">
                  {t('responseTime.max')} <span className="text-zinc-200 tabular-nums">{hp.max === null ? '—' : f.ms(hp.max)}</span>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
