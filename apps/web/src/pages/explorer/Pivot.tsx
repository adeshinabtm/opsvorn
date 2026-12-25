// Sheets-lite pivot of a query result: group rows and columns by any fields and aggregate a value,
// with totals and light heat-map shading.
import { clsx } from 'clsx';
import { Download, Grid3x3 } from 'lucide-react';
import { useMemo } from 'react';
import { EmptyState } from '../../components/data';
import { Field, MultiSelect, SegmentedControl, Select } from '../../components/form';
import { Button } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import type { PivotAgg, ViewSettings } from './api';
import type { GridColumn } from './ResultGrid';
import { displayTypes, displayValue, downloadFile, toCsv } from './shared';

type PivotSettings = NonNullable<ViewSettings['pivot']>;

const MAX_COLS = 50;
const MAX_ROWS = 1000;
const AGGS: Array<{ value: PivotAgg; label: string }> = [
  { value: 'sum', label: 'Sum' },
  { value: 'avg', label: 'Avg' },
  { value: 'count', label: 'Count' },
  { value: 'min', label: 'Min' },
  { value: 'max', label: 'Max' },
];
const COUNT_ROWS = '*';

interface Acc {
  sum: number;
  n: number;
  rows: number;
  /** non-null values, numeric or not */
  nn: number;
  min: number;
  max: number;
}

const newAcc = (): Acc => ({ sum: 0, n: 0, rows: 0, nn: 0, min: Infinity, max: -Infinity });

function add(acc: Acc, v: unknown) {
  acc.rows++;
  if (v !== null && v !== undefined) acc.nn++;
  const x = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(x)) return;
  acc.sum += x;
  acc.n++;
  if (x < acc.min) acc.min = x;
  if (x > acc.max) acc.max = x;
}

function result(acc: Acc | undefined, agg: PivotAgg, countAll: boolean): number | null {
  if (!acc) return null;
  switch (agg) {
    case 'count':
      return countAll ? acc.rows : acc.nn;
    case 'sum':
      return acc.n ? acc.sum : null;
    case 'avg':
      return acc.n ? acc.sum / acc.n : null;
    case 'min':
      return acc.n ? acc.min : null;
    case 'max':
      return acc.n ? acc.max : null;
  }
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function defaultPivot(columns: GridColumn[]): PivotSettings {
  const dim = columns.find((c) => c.type !== 'number' && c.type !== 'timestamp') ?? columns.find((c) => c.type !== 'number') ?? columns[0];
  const value = columns.find((c) => c.type === 'number');
  return { rows: dim ? [dim.name] : [], cols: [], value: value?.name ?? COUNT_ROWS, agg: value ? 'sum' : 'count' };
}

export function PivotView({
  columns,
  rows,
  pivot,
  onChange,
  fileName,
}: {
  columns: GridColumn[];
  rows: unknown[][];
  pivot: PivotSettings | null | undefined;
  onChange: (p: PivotSettings) => void;
  fileName: string;
}) {
  const names = columns.map((c) => c.name);
  const base = pivot ?? defaultPivot(columns);
  const settings: PivotSettings = {
    rows: base.rows.filter((n) => names.includes(n)),
    cols: base.cols.filter((n) => names.includes(n)),
    value: base.value === COUNT_ROWS || names.includes(base.value) ? base.value : COUNT_ROWS,
    agg: base.value === COUNT_ROWS || !names.includes(base.value) ? 'count' : base.agg,
  };
  const set = (patch: Partial<PivotSettings>) => onChange({ ...settings, ...patch });

  const table = useMemo(() => {
    const idx = (n: string) => names.indexOf(n);
    const ri = settings.rows.map(idx);
    const ci = settings.cols.map(idx);
    const vi = settings.value === COUNT_ROWS ? -1 : idx(settings.value);
    const types = displayTypes(columns, rows);
    const keyOf = (r: unknown[], is: number[]) => is.map((i) => displayValue(r[i], types[i]!)).join(' · ');
    const cells = new Map<string, Map<string, Acc>>();
    const rowTotals = new Map<string, Acc>();
    const colTotals = new Map<string, Acc>();
    const grand = newAcc();
    for (const r of rows) {
      const rk = ri.length ? keyOf(r, ri) : 'All rows';
      const ck = ci.length ? keyOf(r, ci) : '';
      const v = vi >= 0 ? r[vi] : 1;
      let row = cells.get(rk);
      if (!row) cells.set(rk, (row = new Map()));
      let acc = row.get(ck);
      if (!acc) row.set(ck, (acc = newAcc()));
      add(acc, v);
      let rt = rowTotals.get(rk);
      if (!rt) rowTotals.set(rk, (rt = newAcc()));
      add(rt, v);
      let ct = colTotals.get(ck);
      if (!ct) colTotals.set(ck, (ct = newAcc()));
      add(ct, v);
      add(grand, v);
    }
    const allCols = [...colTotals.keys()].sort(collator.compare);
    const colKeys = allCols.slice(0, MAX_COLS);
    const allRows = [...cells.keys()].sort(collator.compare);
    const rowKeys = allRows.slice(0, MAX_ROWS);
    const countAll = vi < 0;
    const val = (acc: Acc | undefined) => result(acc, settings.agg, countAll);
    let max = 0;
    for (const rk of rowKeys) for (const ck of colKeys) max = Math.max(max, Math.abs(val(cells.get(rk)!.get(ck)) ?? 0));
    return {
      colKeys,
      rowKeys,
      hiddenCols: allCols.length - colKeys.length,
      hiddenRows: allRows.length - rowKeys.length,
      cell: (rk: string, ck: string) => val(cells.get(rk)?.get(ck)),
      rowTotal: (rk: string) => val(rowTotals.get(rk)),
      colTotal: (ck: string) => val(colTotals.get(ck)),
      grand: val(grand),
      max,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, columns, settings.rows.join('\u0000'), settings.cols.join('\u0000'), settings.value, settings.agg]);

  const fmt = (v: number | null) => (v === null ? '' : formatNumber(Number.isInteger(v) ? v : Math.round(v * 100) / 100));
  const showColTotals = settings.cols.length > 0;
  const valueLabel = settings.value === COUNT_ROWS ? 'rows' : settings.value;

  const download = () => {
    const header = [{ name: settings.rows.join(' · ') || 'rows' }, ...table.colKeys.map((k) => ({ name: k || `${settings.agg}(${valueLabel})` })), ...(showColTotals ? [{ name: 'Total' }] : [])];
    const body = table.rowKeys.map((rk) => [rk, ...table.colKeys.map((ck) => table.cell(rk, ck)), ...(showColTotals ? [table.rowTotal(rk)] : [])]);
    body.push(['Total', ...table.colKeys.map((ck) => table.colTotal(ck)), ...(showColTotals ? [table.grand] : [])]);
    downloadFile(`${fileName}-pivot.csv`, toCsv(header, body), 'text/csv;charset=utf-8');
  };

  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Rows">
          <MultiSelect className="w-56" options={names.map((n) => ({ value: n, label: n }))} value={settings.rows} onChange={(v) => set({ rows: v })} placeholder="Group rows by…" />
        </Field>
        <Field label="Columns">
          <MultiSelect className="w-56" options={names.map((n) => ({ value: n, label: n }))} value={settings.cols} onChange={(v) => set({ cols: v })} placeholder="Split columns by…" />
        </Field>
        <Field label="Value" htmlFor="pivot-value">
          <Select
            id="pivot-value"
            inputSize="sm"
            className="w-44"
            value={settings.value}
            onChange={(e) => set({ value: e.target.value, agg: e.target.value === COUNT_ROWS ? 'count' : settings.agg })}
            options={[{ value: COUNT_ROWS, label: 'Row count' }, ...columns.map((c) => ({ value: c.name, label: `${c.name} (${c.type})` }))]}
          />
        </Field>
        <Field label="Aggregate">
          <SegmentedControl size="sm" options={settings.value === COUNT_ROWS ? AGGS.filter((a) => a.value === 'count') : AGGS} value={settings.agg} onChange={(agg) => set({ agg })} />
        </Field>
        <Button size="sm" variant="ghost" icon={<Download />} className="ml-auto" onClick={download} disabled={!rows.length}>
          CSV
        </Button>
      </div>
      {!rows.length ? (
        <EmptyState compact icon={<Grid3x3 />} title="Nothing to pivot" description="The query returned no rows." />
      ) : (
        <>
          <div className="max-h-[480px] overflow-auto rounded-lg border border-zinc-800">
            <table className="w-max min-w-full border-separate border-spacing-0 text-xs">
              <thead className="sticky top-0 z-10 bg-zinc-900">
                <tr>
                  <th className="sticky left-0 z-10 border-r border-b border-zinc-800 bg-zinc-900 px-3 py-2 text-left font-medium text-zinc-400">
                    {settings.rows.join(' · ') || '—'}
                    {settings.cols.length > 0 && <span className="text-zinc-600"> ╲ {settings.cols.join(' · ')}</span>}
                  </th>
                  {table.colKeys.map((ck) => (
                    <th key={ck} className="max-w-48 truncate border-b border-zinc-800 px-3 py-2 text-right font-medium text-zinc-300" title={ck}>
                      {ck || `${settings.agg}(${valueLabel})`}
                    </th>
                  ))}
                  {showColTotals && <th className="border-b border-l border-zinc-800 bg-zinc-900 px-3 py-2 text-right font-semibold text-zinc-200">Total</th>}
                </tr>
              </thead>
              <tbody>
                {table.rowKeys.map((rk) => (
                  <tr key={rk} className="hover:bg-zinc-800/30">
                    <td className="sticky left-0 max-w-72 truncate border-r border-b border-zinc-800/60 bg-zinc-950 px-3 py-1.5 font-mono text-zinc-200" title={rk}>
                      {rk}
                    </td>
                    {table.colKeys.map((ck) => {
                      const v = table.cell(rk, ck);
                      const heat = v === null || !table.max ? 0 : Math.abs(v) / table.max;
                      return (
                        <td
                          key={ck}
                          className={clsx('tabular border-b border-zinc-800/60 px-3 py-1.5 text-right', v === null ? 'text-zinc-700' : 'text-zinc-100')}
                          style={heat ? { background: `rgb(129 140 248 / ${(0.04 + heat * 0.3).toFixed(3)})` } : undefined}
                        >
                          {v === null ? '·' : fmt(v)}
                        </td>
                      );
                    })}
                    {showColTotals && <td className="tabular border-b border-l border-zinc-800/60 bg-zinc-900/40 px-3 py-1.5 text-right font-medium text-zinc-100">{fmt(table.rowTotal(rk))}</td>}
                  </tr>
                ))}
              </tbody>
              <tfoot className="sticky bottom-0 bg-zinc-900">
                <tr>
                  <td className="sticky left-0 border-t border-r border-zinc-700 bg-zinc-900 px-3 py-1.5 font-semibold text-zinc-200">Total</td>
                  {table.colKeys.map((ck) => (
                    <td key={ck} className="tabular border-t border-zinc-700 px-3 py-1.5 text-right font-medium text-zinc-100">
                      {fmt(table.colTotal(ck))}
                    </td>
                  ))}
                  {showColTotals && <td className="tabular border-t border-l border-zinc-700 px-3 py-1.5 text-right font-semibold text-zinc-50">{fmt(table.grand)}</td>}
                </tr>
              </tfoot>
            </table>
          </div>
          {(table.hiddenCols > 0 || table.hiddenRows > 0) && (
            <p className="text-[11px] text-amber-300/80">
              Showing the first {pluralize(table.rowKeys.length, 'row')} and {pluralize(table.colKeys.length, 'column')}
              {table.hiddenRows > 0 && ` (${pluralize(table.hiddenRows, 'more row')} hidden)`}
              {table.hiddenCols > 0 && ` (${pluralize(table.hiddenCols, 'more column')} hidden)`}. Totals include everything.
            </p>
          )}
        </>
      )}
    </div>
  );
}
