// A virtualized result grid: fixed-height rows absolutely positioned inside a tall spacer, so
// 100k-row results scroll smoothly. Sorting and filtering happen on the client.
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Braces, Copy, Sigma } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { copyText } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Button } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { toast } from '../../lib/toast';
import { displayTypes, displayValue, rawValue, TypeTag } from './shared';

const ROW_H = 28;
const HEADER_H = 32;
const NUM_W = 56;
const OVERSCAN = 10;

export interface GridColumn {
  name: string;
  type: string;
}

type Sort = { col: number; dir: 'asc' | 'desc' } | null;

function compare(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  const sa = typeof a === 'object' ? JSON.stringify(a) : String(a);
  const sb = typeof b === 'object' ? JSON.stringify(b) : String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function estimateWidths(columns: GridColumn[], rows: unknown[][]): number[] {
  const sample = rows.slice(0, 120);
  const types = displayTypes(columns, sample);
  return columns.map((c, i) => {
    let len = c.name.length + 5;
    for (const r of sample) len = Math.max(len, Math.min(60, displayValue(r[i], types[i]!).length));
    return Math.round(Math.max(72, Math.min(420, 20 + len * 7)));
  });
}

export function ResultGrid({
  columns,
  rows,
  height = 440,
  computedStart,
  className,
}: {
  columns: GridColumn[];
  rows: unknown[][];
  height?: number;
  /** Index of the first computed column, highlighted in the header. */
  computedStart?: number;
  className?: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(height);
  const [sort, setSort] = useState<Sort>(null);
  const [filter, setFilter] = useState('');
  const deferredFilter = useDeferredValue(filter);
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null);
  const colKey = columns.map((c) => `${c.name}:${c.type}`).join('|');
  const [widths, setWidths] = useState<number[]>(() => estimateWidths(columns, rows));

  // a new result shape resets the view
  useEffect(() => {
    setWidths(estimateWidths(columns, rows));
    setSort(null);
    setSel(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colKey]);
  useEffect(() => {
    setSel(null);
    if (scroller.current) scroller.current.scrollTop = 0;
    setScrollTop(0);
  }, [rows]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const types = useMemo(() => displayTypes(columns, rows), [columns, rows]);

  const order = useMemo(() => {
    let idx = rows.map((_, i) => i);
    const q = deferredFilter.trim().toLowerCase();
    if (q) idx = idx.filter((i) => rows[i]!.some((v) => rawValue(v).toLowerCase().includes(q)));
    if (sort) {
      const { col, dir } = sort;
      idx.sort((x, y) => {
        const a = rows[x]![col];
        const b = rows[y]![col];
        const an = a === null || a === undefined;
        const bn = b === null || b === undefined;
        if (an || bn) return an === bn ? x - y : an ? 1 : -1;
        const r = compare(a, b);
        return (dir === 'asc' ? r : -r) || x - y;
      });
    }
    return idx;
  }, [rows, sort, deferredFilter]);

  const totalW = NUM_W + widths.reduce((a, b) => a + b, 0);
  const first = Math.max(0, Math.floor((scrollTop - HEADER_H) / ROW_H) - OVERSCAN);
  const last = Math.min(order.length, Math.ceil((scrollTop + viewH) / ROW_H) + OVERSCAN);
  const selectedRow = sel ? rows[order[sel.r]!] : undefined;

  const toggleSort = (col: number) =>
    setSort((s) => (!s || s.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : null));

  const startResize = (col: number) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX;
    const w0 = widths[col]!;
    const move = (ev: MouseEvent) => setWidths((ws) => ws.map((w, i) => (i === col ? Math.max(48, Math.min(1200, w0 + ev.clientX - x0)) : w)));
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const reveal = (r: number, c: number) => {
    const el = scroller.current;
    if (!el) return;
    const top = HEADER_H + r * ROW_H;
    if (top - HEADER_H < el.scrollTop) el.scrollTop = top - HEADER_H;
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
    const left = NUM_W + widths.slice(0, c).reduce((a, b) => a + b, 0);
    if (left - NUM_W < el.scrollLeft) el.scrollLeft = left - NUM_W;
    else if (left + widths[c]! > el.scrollLeft + el.clientWidth) el.scrollLeft = left + widths[c]! - el.clientWidth;
  };

  const copyCell = async (r: number, c: number) => {
    const v = rows[order[r]!]?.[c];
    if (await copyText(rawValue(v))) toast.success('Value copied');
  };

  const rowJson = (row: unknown[]) => JSON.stringify(Object.fromEntries(columns.map((c, i) => [c.name, row[i] ?? null])), null, 2);

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!order.length || !columns.length) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c' && sel) {
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      void copyCell(sel.r, sel.c);
      return;
    }
    const moves: Record<string, [number, number]> = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1], PageDown: [Math.floor(viewH / ROW_H) - 1, 0], PageUp: [-(Math.floor(viewH / ROW_H) - 1), 0] };
    let next: { r: number; c: number } | null = null;
    if (moves[e.key]) {
      const [dr, dc] = moves[e.key]!;
      const cur = sel ?? { r: 0, c: 0 };
      next = sel ? { r: Math.max(0, Math.min(order.length - 1, cur.r + dr)), c: Math.max(0, Math.min(columns.length - 1, cur.c + dc)) } : cur;
    } else if (e.key === 'Home' && sel) next = { r: e.ctrlKey || e.metaKey ? 0 : sel.r, c: 0 };
    else if (e.key === 'End' && sel) next = { r: e.ctrlKey || e.metaKey ? order.length - 1 : sel.r, c: columns.length - 1 };
    else if (e.key === 'Escape' && sel) {
      e.preventDefault();
      e.stopPropagation();
      setSel(null);
      return;
    }
    if (next) {
      e.preventDefault();
      setSel(next);
      reveal(next.r, next.c);
    }
  };

  return (
    <div className={clsx('flex min-w-0 flex-col', className)}>
      <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800/70 px-3 py-2">
        <SearchInput value={filter} onChange={setFilter} placeholder="Filter rows…" className="sm:w-56" />
        <span className="tabular text-xs text-zinc-500">
          {deferredFilter.trim() ? `${formatNumber(order.length)} of ${pluralize(rows.length, 'row')}` : pluralize(rows.length, 'row')}
          {sort && ` · sorted by ${columns[sort.col]?.name} ${sort.dir}`}
        </span>
        {sort && (
          <Button size="xs" variant="ghost" onClick={() => setSort(null)}>
            Clear sort
          </Button>
        )}
      </div>
      <div
        ref={scroller}
        role="grid"
        aria-label="Query results"
        aria-rowcount={order.length + 1}
        aria-colcount={columns.length}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="relative overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-accent-500/40 focus-visible:ring-inset"
        style={{ height }}
      >
        <div style={{ width: totalW, minWidth: '100%' }}>
          <div role="row" className="sticky top-0 z-20 flex border-b border-zinc-800 bg-zinc-900" style={{ height: HEADER_H, width: totalW, minWidth: '100%' }}>
            <div className="sticky left-0 z-10 flex shrink-0 items-center justify-end border-r border-zinc-800 bg-zinc-900 px-2 text-[10px] text-zinc-600" style={{ width: NUM_W }}>
              #
            </div>
            {columns.map((c, i) => {
              const computed = computedStart !== undefined && i >= computedStart;
              return (
                <div
                  key={`${i}:${c.name}`}
                  role="columnheader"
                  aria-sort={sort?.col === i ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  className={clsx('group relative flex shrink-0 items-center border-r border-zinc-800/70', computed && 'bg-accent-500/[0.07]')}
                  style={{ width: widths[i] }}
                >
                  <button
                    type="button"
                    onClick={() => toggleSort(i)}
                    title={`${c.name} (${c.type}) · click to sort`}
                    className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 px-2 text-left text-xs hover:bg-zinc-800/50"
                  >
                    {computed && <Sigma className="size-3 shrink-0 text-accent-300" />}
                    <span className="truncate font-medium text-zinc-200">{c.name}</span>
                    <TypeTag type={c.type} className="shrink-0" />
                    {sort?.col === i && (sort.dir === 'asc' ? <ArrowUp className="size-3 shrink-0 text-accent-300" /> : <ArrowDown className="size-3 shrink-0 text-accent-300" />)}
                  </button>
                  <div
                    onMouseDown={startResize(i)}
                    onDoubleClick={() => setWidths((ws) => ws.map((w, j) => (j === i ? estimateWidths([c], rows.map((r) => [r[i]]))[0]! : w)))}
                    className="absolute top-0 -right-1 z-10 h-full w-2 cursor-col-resize hover:bg-accent-500/40"
                    aria-hidden
                  />
                </div>
              );
            })}
          </div>
          <div className="relative" style={{ height: Math.max(order.length * ROW_H, 1) }}>
            {order.slice(first, last).map((ri, k) => {
              const vi = first + k;
              const row = rows[ri]!;
              return (
                <div
                  key={ri}
                  role="row"
                  aria-rowindex={vi + 2}
                  className={clsx('absolute left-0 flex border-b border-zinc-800/50', vi % 2 ? 'bg-zinc-900/20' : 'bg-transparent', sel?.r === vi && 'bg-accent-500/[0.06]')}
                  style={{ top: vi * ROW_H, height: ROW_H, width: totalW, minWidth: '100%' }}
                >
                  <div className="tabular sticky left-0 z-10 flex shrink-0 items-center justify-end border-r border-zinc-800 bg-zinc-950 px-2 text-[10px] text-zinc-600" style={{ width: NUM_W }}>
                    {vi + 1}
                  </div>
                  {columns.map((c, ci) => {
                    const v = row[ci];
                    const selected = sel?.r === vi && sel.c === ci;
                    const isNull = v === null || v === undefined;
                    const text = displayValue(v, types[ci]!);
                    return (
                      <div
                        key={ci}
                        role="gridcell"
                        aria-selected={selected}
                        onMouseDown={() => setSel({ r: vi, c: ci })}
                        onDoubleClick={() => void copyCell(vi, ci)}
                        title={isNull ? undefined : text.length > 24 ? text.slice(0, 1000) : undefined}
                        className={clsx(
                          'flex shrink-0 cursor-default items-center overflow-hidden border-r border-zinc-800/40 px-2 font-mono text-[11.5px] whitespace-nowrap',
                          typeof v === 'number' && 'justify-end tabular',
                          selected && 'outline outline-1 -outline-offset-1 outline-accent-400 bg-accent-500/10',
                        )}
                        style={{ width: widths[ci] }}
                      >
                        <span
                          className={clsx(
                            'truncate',
                            isNull
                              ? 'text-zinc-600 italic'
                              : typeof v === 'number'
                                ? 'text-sky-200'
                                : typeof v === 'boolean'
                                  ? 'text-violet-300'
                                  : typeof v === 'object'
                                    ? 'text-pink-200'
                                    : c.type === 'timestamp'
                                      ? 'text-amber-100'
                                      : 'text-zinc-200',
                          )}
                        >
                          {text}
                        </span>
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
          {!order.length && (
            <div className="sticky left-0 flex h-24 w-full items-center justify-center text-xs text-zinc-500" style={{ marginTop: -1 }}>
              {rows.length ? 'No rows match the filter' : 'The query returned no rows'}
            </div>
          )}
        </div>
      </div>
      <div className="flex min-h-10 flex-wrap items-center gap-2 border-t border-zinc-800/70 px-3 py-1.5 text-xs">
        {sel && selectedRow ? (
          <>
            <span className="text-zinc-500">
              Row <span className="tabular text-zinc-300">{sel.r + 1}</span> · <span className="font-mono text-zinc-300">{columns[sel.c]?.name}</span>
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-zinc-200" title={rawValue(selectedRow[sel.c])}>
              {selectedRow[sel.c] === null || selectedRow[sel.c] === undefined ? <span className="text-zinc-600 italic">NULL</span> : rawValue(selectedRow[sel.c]).slice(0, 400)}
            </span>
            <Button size="xs" variant="ghost" icon={<Copy />} onClick={() => void copyCell(sel.r, sel.c)}>
              Copy value
            </Button>
            <Button
              size="xs"
              variant="ghost"
              icon={<Braces />}
              onClick={async () => {
                if (await copyText(rowJson(selectedRow))) toast.success('Row copied as JSON');
              }}
            >
              Copy row JSON
            </Button>
          </>
        ) : (
          <span className="text-zinc-600">Click a cell to inspect it · arrow keys move · ⌘/Ctrl+C copies · double-click copies · drag a header edge to resize</span>
        )}
      </div>
    </div>
  );
}
