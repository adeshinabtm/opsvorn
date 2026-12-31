// The legend under the explorer chart: per-series stats, sortable, click to isolate a series.
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { useMemo, useState, type MouseEvent } from 'react';
import { formatMetricValue, type MetricSeries } from '@shared/metrics';
import { RowBadge } from './QueryEditor';

type SortKey = 'label' | 'avg' | 'min' | 'max' | 'last' | 'sum';
const STAT_COLUMNS: Exclude<SortKey, 'label'>[] = ['avg', 'min', 'max', 'last', 'sum'];

export function LegendTable({
  series,
  colors,
  rowName,
  focus,
  onFocus,
}: {
  series: MetricSeries[];
  colors: Map<string, string>;
  /** Explorer row (a, b, f1…) that produced a series. */
  rowName: (s: MetricSeries) => string;
  /** Series ids drawn on the chart; null draws everything. */
  focus: ReadonlySet<string> | null;
  onFocus: (next: Set<string> | null) => void;
}) {
  const [sort, setSort] = useState<{ key: SortKey; dir: 'asc' | 'desc' } | null>(null);
  const rows = useMemo(() => {
    if (!sort) return series;
    const sign = sort.dir === 'asc' ? 1 : -1;
    return [...series].sort((a, b) => {
      if (sort.key === 'label') return sign * a.label.localeCompare(b.label, undefined, { numeric: true });
      const x = a.stats[sort.key];
      const y = b.stats[sort.key];
      if (x === null) return y === null ? 0 : 1;
      if (y === null) return -1;
      return sign * (x - y);
    });
  }, [series, sort]);
  const multipleRows = useMemo(() => new Set(series.map((s) => s.query)).size > 1, [series]);

  const onRow = (e: MouseEvent, id: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) {
      const next = new Set(focus ?? series.map((s) => s.id));
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onFocus(next.size === 0 || next.size === series.length ? null : next);
    } else {
      onFocus(focus?.size === 1 && focus.has(id) ? null : new Set([id]));
    }
  };
  const header = (key: SortKey, label: string, className?: string) => (
    <th key={key} className={clsx('sticky top-0 z-10 bg-zinc-900 px-3 py-1.5 font-medium whitespace-nowrap', className)}>
      <button
        type="button"
        onClick={() =>
          setSort((s) => (s?.key !== key ? { key, dir: key === 'label' ? 'asc' : 'desc' } : s.dir === (key === 'label' ? 'asc' : 'desc') ? { key, dir: key === 'label' ? 'desc' : 'asc' } : null))
        }
        className={clsx('inline-flex cursor-pointer items-center gap-1 uppercase hover:text-zinc-200', sort?.key === key && 'text-zinc-200')}
      >
        {label}
        {sort?.key === key && (sort.dir === 'asc' ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </button>
    </th>
  );

  return (
    <div className="max-h-80 overflow-auto">
      <table className="w-full border-collapse text-left text-xs">
        <thead className="text-[10px] tracking-wide text-zinc-500">
          <tr className="border-b border-zinc-800/80">
            {header('label', 'Series', 'w-full pl-4')}
            {STAT_COLUMNS.map((k) => header(k, k, 'text-right [&>button]:justify-end last:pr-4'))}
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => {
            const dimmed = focus !== null && !focus.has(s.id);
            return (
              <tr
                key={s.id}
                onClick={(e) => onRow(e, s.id)}
                title="Click to show only this series, ⌘/Shift-click to toggle it"
                className={clsx('cursor-pointer border-b border-zinc-800/40 last:border-b-0 hover:bg-zinc-800/30', dimmed && 'opacity-40')}
              >
                <td className="max-w-0 py-1 pr-3 pl-4">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={clsx('h-2.5 w-2.5 shrink-0 rounded-sm', s.band && 'h-0.5 w-3 rounded-none')}
                      style={{ background: colors.get(s.id) }}
                    />
                    {multipleRows && <RowBadge small name={rowName(s)} kind={/^f\d+$/.test(rowName(s)) ? 'formula' : 'query'} />}
                    <span className="truncate font-mono text-[11px] text-zinc-200" title={s.label}>
                      {s.label}
                    </span>
                  </div>
                </td>
                {STAT_COLUMNS.map((k) => (
                  <td key={k} className="px-3 py-1 text-right font-mono text-[11px] whitespace-nowrap text-zinc-300 tabular-nums last:pr-4">
                    {s.stats[k] === null ? <span className="text-zinc-600">—</span> : formatMetricValue(s.stats[k], s.unit)}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
