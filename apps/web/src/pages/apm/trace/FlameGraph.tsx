import { clsx } from 'clsx';
import { ZoomOut } from 'lucide-react';
import { useMemo, useState } from 'react';
import { serviceLabel } from '@shared/apm';
import { Button } from '../../../components/ui';
import { textOn } from '../../../lib/colors';
import { useElementWidth } from '../charts';
import { formatDur, formatDurTick, formatOffset, serviceColor } from '../util';
import { axisTicks, formatTick, packRows, type TraceModel } from './model';
import type { ViewWindow } from './Waterfall';

const ROW = 22;

/**
 * Flame graph of a trace: time on the x axis, each span below its parent. Concurrent siblings are
 * packed onto extra rows so nothing overlaps. Click selects, double-click zooms into a span.
 */
export function FlameGraph({ model, selected, onSelect, className }: { model: TraceModel; selected: number | null; onSelect: (i: number) => void; className?: string }) {
  const { row, rows } = useMemo(() => packRows(model), [model]);
  const D = model.duration;
  const [view, setView] = useState<ViewWindow>([0, D]);
  const [ref, width] = useElementWidth<HTMLDivElement>();
  const vw = Math.max(view[1] - view[0], 1e-9);
  const zoomed = view[0] > 0 || view[1] < D;
  const { ticks, step } = axisTicks(view[0], view[1], Math.max(3, Math.min(12, Math.floor((width || 800) / 80))));
  const minPct = width > 0 ? 50 / width : 0.05;
  const items = useMemo(
    () =>
      model.spans.flatMap((s, i) => {
        const l = ((s.offsetMs - view[0]) / vw) * 100;
        const w = (s.durationMs / vw) * 100;
        if (l + w < 0 || l > 100 || (w < minPct && i !== selected)) return [];
        const left = Math.max(l, 0);
        return [{ i, s, left, width: Math.min(l + w, 100) - left }];
      }),
    [model, view, vw, minPct, selected],
  );
  const pct = (t: number) => ((t - view[0]) / vw) * 100;

  return (
    <div className={clsx('flex min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/30', className)}>
      <div className="flex h-10 shrink-0 items-center gap-3 border-b border-zinc-800 px-3 text-xs text-zinc-500">
        <span>Click a span to inspect it · double-click to zoom in</span>
        {zoomed && (
          <Button size="xs" variant="ghost" icon={<ZoomOut />} onClick={() => setView([0, D])}>
            Reset zoom
          </Button>
        )}
        <span className="tabular ml-auto">
          {formatDurTick(view[0])} – {formatDurTick(view[1])}
        </span>
      </div>
      <div className="relative h-7 shrink-0 border-b border-zinc-800 text-[11px] text-zinc-500">
        {ticks.map((t) => (
          <span key={t} className="tabular absolute top-1.5 -translate-x-1/2 whitespace-nowrap first:translate-x-0" style={{ left: `calc(12px + (100% - 24px) * ${pct(t) / 100})` }}>
            {formatTick(t, step)}
          </span>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-3 py-2">
        <div ref={ref} className="relative" style={{ height: rows * ROW }}>
          {ticks.map((t) => (
            <div key={t} className="pointer-events-none absolute inset-y-0 w-px bg-zinc-800/50" style={{ left: `${pct(t)}%` }} />
          ))}
          {items.map(({ i, s, left, width: w }) => {
            const px = (w / 100) * (width || 800);
            const err = s.status === 'error';
            return (
              <div
                key={i}
                className={clsx(
                  'absolute flex cursor-pointer items-center overflow-hidden rounded-[3px] px-1.5 text-[11px] leading-none font-medium transition-[filter] hover:brightness-110',
                  i === selected && 'z-10 outline-2 outline-offset-1 outline-white',
                )}
                style={{
                  left: `${left}%`,
                  width: `max(1px, calc(${w}% - 1px))`,
                  top: row[i]! * ROW,
                  height: ROW - 2,
                  background: serviceColor(s.service),
                  color: textOn(serviceColor(s.service)),
                  boxShadow: err ? 'inset 0 -3px 0 #e11d48' : undefined,
                }}
                title={`${s.service} · ${s.resource}\n${formatDur(s.durationMs)} at ${formatOffset(s.offsetMs)}${err ? '\nerror' : ''}`}
                onClick={() => onSelect(i)}
                onDoubleClick={() => {
                  const pad = Math.max(s.durationMs * 0.02, D / 20000);
                  setView([Math.max(0, s.offsetMs - pad), Math.min(D, s.offsetMs + s.durationMs + pad)]);
                }}
              >
                {px > 36 && (
                  <span className="truncate">
                    {serviceLabel(s.service)} <span className="font-normal opacity-80">{s.resource}</span>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
