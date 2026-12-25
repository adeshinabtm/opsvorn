import type { ReactNode } from 'react';
import type { TooltipContentProps } from 'recharts';
import { formatDateTime } from '../lib/format';

export const AXIS_PROPS = {
  stroke: 'var(--color-zinc-600)',
  tick: { fill: 'var(--color-zinc-500)', fontSize: 11 },
  tickLine: false,
  axisLine: false,
} as const;

export const GRID_PROPS = { stroke: 'var(--color-zinc-800)', strokeDasharray: '3 3', vertical: false } as const;

/** Highlight behind the hovered bar, visible on light and dark cards. */
export const BAR_CURSOR = { fill: 'var(--color-zinc-500)', fillOpacity: 0.1 } as const;

export const CHART_COLORS = ['#818cf8', '#34d399', '#fbbf24', '#f472b6', '#38bdf8', '#a78bfa', '#fb923c', '#2dd4bf'];

/** Tick formatter for time-based X axes; shorter labels for long ranges. */
export function timeTick(range: string) {
  return (v: string | number) => {
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return '';
    if (range === '7d' || range === '30d' || range === 'days') return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  };
}

/** Shared tooltip for charts. */
export function ChartTooltip({
  props,
  format,
  title,
  footer,
}: {
  props: TooltipContentProps;
  format?: (value: number, key: string) => ReactNode;
  title?: (label: string | number | undefined, payload: unknown) => ReactNode;
  footer?: ReactNode;
}) {
  const { active, payload, label } = props;
  if (!active || !payload?.length) return null;
  const rows = payload.filter((p) => p.value !== null && p.value !== undefined && !p.hide);
  return (
    <div className="min-w-40 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60 backdrop-blur">
      <div className="mb-1.5 font-medium text-zinc-300">
        {title ? title(label, payload[0]?.payload) : formatDateTime(label as string, { second: undefined })}
      </div>
      <div className="flex flex-col gap-1">
        {rows.map((p) => (
          <div key={String(p.dataKey ?? p.name)} className="flex items-center gap-2">
            <span className="size-2 rounded-sm" style={{ background: p.color ?? p.stroke ?? p.fill }} />
            <span className="flex-1 text-zinc-400">{String(p.name ?? p.dataKey)}</span>
            <span className="tabular font-medium text-zinc-100">{format ? format(Number(p.value), String(p.dataKey ?? '')) : String(p.value)}</span>
          </div>
        ))}
      </div>
      {footer}
    </div>
  );
}
