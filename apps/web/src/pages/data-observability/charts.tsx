import { clsx } from 'clsx';
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { DataOverview, DataRunState, DatasetVersion, DurationPoint, GanttRow } from '@shared/dataobs';
import { formatCompact, formatDateTime, formatNumber } from '../../lib/format';
import { fmtMs, RUN_STATE_FILL, RUN_STATE_META, runPath } from './util';

/** Width of an element, kept current with a ResizeObserver (a callback ref, so it follows re-mounts). */
function useWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [w, setW] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    setW(Math.floor(el.getBoundingClientRect().width));
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (e) setW(Math.floor(e.contentRect.width));
    });
    ro.observe(el);
    observer.current = ro;
  }, []);
  return [ref, w];
}

/** A "nice" upper bound for an axis (1, 2, 2.5 or 5 times a power of ten). */
function niceMax(v: number): number {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}

/** Duration axis maximum on round time units. */
function niceDurationMax(ms: number): number {
  const steps = [1e3, 5e3, 10e3, 30e3, 60e3, 2 * 60e3, 5 * 60e3, 10 * 60e3, 15 * 60e3, 30 * 60e3, 3600e3, 2 * 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 24 * 3600e3];
  for (const s of steps) if (ms <= s * 4) return Math.ceil(ms / s) * s;
  return niceMax(ms);
}

function timeTicks(from: number, to: number, count: number): number[] {
  if (to <= from) return [from];
  const span = to - from;
  const steps = [3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3, 2 * 86400e3, 7 * 86400e3, 14 * 86400e3, 30 * 86400e3];
  const step = steps.find((s) => span / s <= count) ?? span / count;
  const out: number[] = [];
  const offset = new Date().getTimezoneOffset() * 60e3;
  for (let t = Math.ceil((from - offset) / step) * step + offset; t <= to; t += step) out.push(t);
  return out;
}

function tickLabel(t: number, span: number): string {
  if (span <= 2 * 86400e3) return formatDateTime(t, { hour: 'numeric', minute: '2-digit', month: undefined, day: undefined });
  return formatDateTime(t, { month: 'short', day: 'numeric', hour: undefined, minute: undefined });
}

function Tooltip({ x, width, children }: { x: number; width: number; children: ReactNode }) {
  const left = Math.min(Math.max(x, 90), Math.max(90, width - 90));
  return (
    <div
      className="pointer-events-none absolute top-0 z-10 w-max max-w-[260px] -translate-x-1/2 rounded-md border border-zinc-700 bg-zinc-900/95 px-2.5 py-1.5 text-[11px] leading-relaxed text-zinc-300 shadow-xl shadow-black/50"
      style={{ left }}
    >
      {children}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ runs by hour

export function RunsByHourChart({ buckets, height = 120 }: { buckets: DataOverview['runsByHour']; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const m = { l: 28, r: 4, t: 8, b: 18 };
  const max = niceMax(Math.max(1, ...buckets.map((b) => b.success + b.failed + b.other)));
  // Run counts are whole numbers, so skip a middle gridline that would read 0.5 or 2.5.
  const grid = max % 2 === 0 ? [0, 0.5, 1] : [0, 1];
  const iw = Math.max(0, width - m.l - m.r);
  const ih = height - m.t - m.b;
  const bw = buckets.length ? iw / buckets.length : 0;
  const y = (v: number) => m.t + ih - (v / max) * ih;
  const h = buckets[hover ?? -1];
  return (
    <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label="Runs per hour over the last 24 hours">
          {grid.map((f) => (
            <g key={f}>
              <line x1={m.l} x2={width - m.r} y1={y(max * f)} y2={y(max * f)} className="stroke-zinc-800" strokeDasharray={f ? '2 3' : undefined} />
              <text x={m.l - 6} y={y(max * f) + 3} textAnchor="end" className="fill-zinc-600 text-[10px]">
                {formatCompact(max * f)}
              </text>
            </g>
          ))}
          {buckets.map((b, i) => {
            const x = m.l + i * bw + 1.5;
            const w = Math.max(1, bw - 3);
            let base = 0;
            const parts: Array<[number, string]> = [
              [b.success, RUN_STATE_FILL.success],
              [b.other, RUN_STATE_FILL.other],
              [b.failed, RUN_STATE_FILL.failed],
            ];
            return (
              <g key={b.at} onMouseEnter={() => setHover(i)}>
                <rect x={m.l + i * bw} y={m.t} width={bw} height={ih} fill="transparent" />
                {hover === i && <rect x={m.l + i * bw} y={m.t} width={bw} height={ih} className="fill-zinc-800/50" />}
                {parts.map(([v, fill], k) => {
                  if (!v) return null;
                  const y0 = y(base);
                  base += v;
                  const y1 = y(base);
                  return <rect key={k} x={x} y={y1} width={w} height={Math.max(1, y0 - y1)} fill={fill} opacity={0.85} rx={1} />;
                })}
                {i % 6 === 0 && (
                  <text x={m.l + i * bw + bw / 2} y={height - 4} textAnchor="middle" className="fill-zinc-600 text-[10px]">
                    {formatDateTime(b.at, { hour: 'numeric', minute: '2-digit', month: undefined, day: undefined })}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      {h && hover !== null && (
        <Tooltip x={m.l + hover * bw + bw / 2} width={width}>
          <div className="font-medium text-zinc-100">{formatDateTime(h.at, { hour: 'numeric', minute: '2-digit' })}</div>
          <div>
            <span className="text-emerald-300">{h.success}</span> succeeded · <span className="text-rose-300">{h.failed}</span> failed
            {h.other ? ` · ${h.other} other` : ''}
          </div>
        </Tooltip>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ durations

/** Run durations with the learned band (median ± sensitivity × spread); anomalies are ringed. */
export function DurationChart({ points, height = 220 }: { points: DurationPoint[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const navigate = useNavigate();
  const m = { l: 56, r: 12, t: 10, b: 22 };
  const list = useMemo(() => [...points].sort((a, b) => a.at - b.at), [points]);
  if (!list.length) return <div className="py-10 text-center text-xs text-zinc-500">No completed runs yet.</div>;
  const from = list[0]!.at;
  const to = Math.max(list[list.length - 1]!.at, from + 60_000);
  const max = niceDurationMax(Math.max(1000, ...list.map((p) => Math.max(p.durationMs, p.upper ?? 0))) * 1.08);
  const iw = Math.max(0, width - m.l - m.r);
  const ih = height - m.t - m.b;
  const x = (t: number) => m.l + (list.length === 1 ? iw / 2 : ((t - from) / (to - from)) * iw);
  const y = (v: number) => m.t + ih - (Math.min(v, max) / max) * ih;
  const band = list.filter((p) => p.lower !== null && p.upper !== null);
  const bandPath = band.length > 1 ? `M${band.map((p) => `${x(p.at)},${y(p.upper!)}`).join('L')}L${[...band].reverse().map((p) => `${x(p.at)},${y(p.lower!)}`).join('L')}Z` : '';
  const median = list.filter((p) => p.median !== null);
  const ticks = timeTicks(from, to, Math.max(2, Math.floor(iw / 110)));
  const h = hover !== null ? list[hover] : undefined;
  const nearest = (px: number) => {
    let best = 0;
    let dist = Infinity;
    list.forEach((p, i) => {
      const d = Math.abs(x(p.at) - px);
      if (d < dist) {
        dist = d;
        best = i;
      }
    });
    return best;
  };
  return (
    <div ref={ref} className="relative">
      {width > 0 && (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label="Run duration history"
          className="cursor-crosshair"
          onMouseMove={(e) => setHover(nearest(e.clientX - e.currentTarget.getBoundingClientRect().left))}
          onMouseLeave={() => setHover(null)}
          onClick={() => h && navigate(runPath(h.id))}
        >
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <g key={f}>
              <line x1={m.l} x2={width - m.r} y1={y(max * f)} y2={y(max * f)} className="stroke-zinc-800" strokeDasharray={f ? '2 3' : undefined} />
              <text x={m.l - 8} y={y(max * f) + 3} textAnchor="end" className="fill-zinc-600 text-[10px]">
                {fmtMs(max * f)}
              </text>
            </g>
          ))}
          {ticks.map((t) => (
            <text key={t} x={x(t)} y={height - 5} textAnchor="middle" className="fill-zinc-600 text-[10px]">
              {tickLabel(t, to - from)}
            </text>
          ))}
          {bandPath && <path d={bandPath} className="fill-accent-500/10 stroke-accent-500/25" strokeWidth={1} />}
          {median.length > 1 && (
            <polyline
              points={median.map((p) => `${x(p.at)},${y(p.median!)}`).join(' ')}
              fill="none"
              className="stroke-accent-300/60"
              strokeDasharray="4 3"
              strokeWidth={1.25}
            />
          )}
          <polyline points={list.map((p) => `${x(p.at)},${y(p.durationMs)}`).join(' ')} fill="none" className="stroke-zinc-600" strokeWidth={1} />
          {h && <line x1={x(h.at)} x2={x(h.at)} y1={m.t} y2={m.t + ih} className="stroke-zinc-600" strokeDasharray="2 2" />}
          {list.map((p, i) => (
            <g key={p.id}>
              {p.anomaly && <circle cx={x(p.at)} cy={y(p.durationMs)} r={7} fill="none" stroke="#fb7185" strokeWidth={1.5} opacity={0.9} />}
              <circle cx={x(p.at)} cy={y(p.durationMs)} r={hover === i ? 4.5 : 3.2} fill={RUN_STATE_FILL[p.state]} stroke="var(--color-zinc-900)" strokeWidth={1} />
            </g>
          ))}
        </svg>
      )}
      {h && (
        <Tooltip x={x(h.at)} width={width}>
          <div className="font-medium text-zinc-100">{formatDateTime(h.at)}</div>
          <div>
            <span className={RUN_STATE_META[h.state].text}>{RUN_STATE_META[h.state].label}</span> in <span className="tabular text-zinc-100">{fmtMs(h.durationMs)}</span>
          </div>
          {h.median !== null && (
            <div className="text-zinc-400">
              Usual {fmtMs(h.lower)} – {fmtMs(h.upper)} (median {fmtMs(h.median)})
            </div>
          )}
          {h.anomaly && <div className="font-medium text-rose-300">Outside the learned band</div>}
          <div className="text-zinc-500">Click to open the run</div>
        </Tooltip>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ volume

/** Rows written per update; violet dots mark updates that changed the schema. */
export function VolumeChart({ versions, height = 180 }: { versions: DatasetVersion[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const navigate = useNavigate();
  const list = versions.filter((v) => v.rowCount !== null).slice(-90);
  const m = { l: 48, r: 8, t: 12, b: 20 };
  if (!list.length) return <div className="py-10 text-center text-xs text-zinc-500">No row counts reported yet. Producers send them in the outputStatistics facet.</div>;
  const max = niceMax(Math.max(1, ...list.map((v) => v.rowCount ?? 0)) * 1.05);
  const iw = Math.max(0, width - m.l - m.r);
  const ih = height - m.t - m.b;
  const bw = iw / list.length;
  const y = (v: number) => m.t + ih - (v / max) * ih;
  const h = hover !== null ? list[hover] : undefined;
  const labelEvery = Math.max(1, Math.ceil(list.length / Math.max(2, Math.floor(iw / 90))));
  return (
    <div ref={ref} className="relative" onMouseLeave={() => setHover(null)}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label="Rows written per update">
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={m.l} x2={width - m.r} y1={y(max * f)} y2={y(max * f)} className="stroke-zinc-800" strokeDasharray={f ? '2 3' : undefined} />
              <text x={m.l - 6} y={y(max * f) + 3} textAnchor="end" className="fill-zinc-600 text-[10px]">
                {formatCompact(max * f)}
              </text>
            </g>
          ))}
          {list.map((v, i) => {
            const bx = m.l + i * bw;
            const top = y(v.rowCount ?? 0);
            return (
              <g key={`${v.at}-${i}`} onMouseEnter={() => setHover(i)} onClick={() => v.runId && navigate(runPath(v.runId))} className={v.runId ? 'cursor-pointer' : undefined}>
                <rect x={bx} y={m.t} width={bw} height={ih} fill="transparent" />
                {hover === i && <rect x={bx} y={m.t} width={bw} height={ih} className="fill-zinc-800/50" />}
                <rect x={bx + Math.min(1.5, bw * 0.15)} y={top} width={Math.max(1, bw - Math.min(3, bw * 0.3))} height={Math.max(1, m.t + ih - top)} rx={1} className="fill-sky-500/75" />
                {v.schemaChanged && <circle cx={bx + bw / 2} cy={top - 5} r={2.5} className="fill-violet-400" />}
                {i % labelEvery === 0 && (
                  <text x={bx + bw / 2} y={height - 5} textAnchor="middle" className="fill-zinc-600 text-[10px]">
                    {formatDateTime(v.at, { month: 'short', day: 'numeric', hour: undefined, minute: undefined })}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      {h && hover !== null && (
        <Tooltip x={m.l + hover * bw + bw / 2} width={width}>
          <div className="font-medium text-zinc-100">{formatDateTime(h.at)}</div>
          <div>
            <span className="tabular text-zinc-100">{formatNumber(h.rowCount)}</span> rows{h.jobName ? ` by ${h.jobName}` : ''}
          </div>
          {h.schemaChanged && <div className="text-violet-300">Schema changed</div>}
        </Tooltip>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ gantt

/** Task timeline of a run: one row per task, retries as extra bars, the critical path outlined. */
export function Gantt({ rows, start, end, onSelect }: { rows: GanttRow[]; start: number; end: number; onSelect?: (id: string) => void }) {
  const navigate = useNavigate();
  const [now] = useState(() => Date.now());
  const allStarts = rows.flatMap((r) => r.bars.map((b) => b.start));
  const allEnds = rows.flatMap((r) => r.bars.map((b) => b.end ?? now));
  const from = Math.min(start, ...allStarts);
  const to = Math.max(end, ...allEnds, from + 1000);
  const span = to - from;
  const pct = (t: number) => `${((t - from) / span) * 100}%`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => from + f * span);
  if (!rows.length) return <div className="py-8 text-center text-xs text-zinc-500">This run has no task timeline.</div>;
  return (
    <div className="text-[12px]">
      <div className="grid grid-cols-[minmax(140px,220px)_1fr] items-end gap-3 border-b border-zinc-800 pb-1.5">
        <div className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">Task</div>
        <div className="relative h-4">
          {ticks.map((t, i) => (
            <span
              key={t}
              className={clsx('tabular absolute text-[10px] whitespace-nowrap text-zinc-500', i === 0 ? 'translate-x-0' : i === ticks.length - 1 ? '-translate-x-full' : '-translate-x-1/2')}
              style={{ left: pct(t) }}
            >
              +{fmtMs(t - from)}
            </span>
          ))}
        </div>
      </div>
      <div className="divide-y divide-zinc-800/50">
        {rows.map((row) => (
          <div key={row.jobId} className="grid grid-cols-[minmax(140px,220px)_1fr] items-center gap-3 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className={clsx('size-2 shrink-0 rounded-full', RUN_STATE_META[row.state].dot)} />
              <span className={clsx('truncate font-mono text-[11.5px]', row.critical ? 'text-amber-200' : 'text-zinc-300')} title={row.label}>
                {row.label}
              </span>
            </div>
            <div className="relative h-6 rounded bg-zinc-900/60">
              {ticks.slice(1, -1).map((t) => (
                <span key={t} className="absolute inset-y-0 w-px bg-zinc-800/80" style={{ left: pct(t) }} />
              ))}
              {row.bars.map((b, i) => {
                const last = i === row.bars.length - 1;
                const e = b.end ?? now;
                const state: DataRunState = b.state;
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => (onSelect ? onSelect(b.id) : navigate(runPath(b.id)))}
                    title={[
                      `${row.label}${b.attempt > 1 ? ` (attempt ${b.attempt})` : ''}`,
                      `${RUN_STATE_META[state].label} · ${fmtMs(e - b.start)}${b.end ? '' : ' so far'}`,
                      `${formatDateTime(b.start, { second: '2-digit' })} → ${b.end ? formatDateTime(b.end, { second: '2-digit' }) : 'running'}`,
                      b.critical ? 'On the critical path' : '',
                      b.errorMessage ?? '',
                    ]
                      .filter(Boolean)
                      .join('\n')}
                    className={clsx(
                      'absolute top-1 bottom-1 min-w-[3px] cursor-pointer rounded-[3px] transition-[filter] hover:brightness-125',
                      RUN_STATE_META[state].bar,
                      !last && 'opacity-45',
                      b.critical && 'ring-2 ring-amber-300/80 ring-offset-1 ring-offset-zinc-950',
                      !b.end && 'animate-pulse',
                    )}
                    style={{ left: pct(b.start), width: `max(3px, calc(${pct(e)} - ${pct(b.start)}))` }}
                  >
                    <span className="sr-only">{row.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
