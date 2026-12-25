// The table component: columns with formats and templates, search, sorting, paging, selection and
// row actions. Only the visible page is rendered.
import { renderTemplate, type Scope } from '@shared/appbuilder-expr';
import type { AppTableColumn } from '@shared/appbuilder';
import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { Link } from 'react-router';
import { Checkbox, SearchInput } from '../../../../components/form';
import { Badge, Button } from '../../../../components/ui';
import { safeUrl } from '../actions';
import { asList, asNumber, asText, badgeTone, formatDateValue, formatValue, pathGet, toneOf } from '../props';
import type { RenderProps } from '../types';
import { pluralize } from '../../../../lib/format';

const BADGE_KEYS = /^(status|state|severity|level|priority|health|phase|result)$/i;
const TIME_KEYS = /(At|_at|time|timestamp|date)$/i;

/** Columns from the props, or one per key of the first row. */
export function resolveColumns(raw: unknown, rows: unknown[]): AppTableColumn[] {
  const list = Array.isArray(raw) ? (raw as AppTableColumn[]).filter((c) => c && typeof c === 'object' && (c.key || c.template)) : [];
  if (list.length) return list;
  const first = rows.find((r) => r && typeof r === 'object' && !Array.isArray(r)) as Record<string, unknown> | undefined;
  if (!first) return rows.length ? [{ key: '', label: 'Value' }] : [];
  return Object.keys(first)
    .slice(0, 12)
    .map((key) => {
      const v = first[key];
      const format: AppTableColumn['format'] =
        BADGE_KEYS.test(key) ? 'badge' : TIME_KEYS.test(key) && typeof v === 'string' ? 'relative' : typeof v === 'boolean' ? 'boolean' : typeof v === 'number' ? 'number' : v && typeof v === 'object' ? 'json' : /url$/i.test(key) ? 'link' : 'text';
      return { key, format };
    });
}

export function cellValue(col: AppTableColumn, row: unknown, index: number, scope: Scope): unknown {
  if (col.template) {
    try {
      return renderTemplate(col.template, { ...scope, row, index });
    } catch {
      return '#error';
    }
  }
  return col.key ? pathGet(row, col.key) : row;
}

export function formatCell(v: unknown, format: AppTableColumn['format'], design: boolean): ReactNode {
  switch (format) {
    case 'number':
    case 'percent':
    case 'bytes':
    case 'duration':
    case 'currency':
      return <span className="tabular">{formatValue(v, format)}</span>;
    case 'datetime':
      return <span className="tabular whitespace-nowrap">{formatDateValue(v)}</span>;
    case 'relative':
      return <span className="whitespace-nowrap" title={formatDateValue(v)}>{formatDateValue(v, true)}</span>;
    case 'badge':
      return v === null || v === undefined || v === '' ? <span className="text-zinc-600">—</span> : <Badge tone={badgeTone(toneOf(v))}>{asText(v)}</Badge>;
    case 'boolean':
      return v === true || v === 'true' ? <Check className="size-3.5 text-emerald-400" /> : <span className="text-zinc-600">—</span>;
    case 'link': {
      const target = safeUrl(v);
      const label = asText(v).replace(/^https?:\/\//, '');
      if (!target || design) return <span className="truncate">{label || '—'}</span>;
      const cls = 'text-accent-300 hover:text-accent-200 hover:underline';
      return target.external ? (
        <a href={target.href} target="_blank" rel="noopener noreferrer" className={cls} onClick={(e) => e.stopPropagation()}>
          {label}
        </a>
      ) : (
        <Link to={target.href} className={cls} onClick={(e) => e.stopPropagation()}>
          {label}
        </Link>
      );
    }
    case 'json':
      return <code className="font-mono text-[11px] text-zinc-400">{asText(v).slice(0, 300)}</code>;
    default:
      return v === null || v === undefined || v === '' ? <span className="text-zinc-600">—</span> : asText(v).slice(0, 2000);
  }
}

const compare = (a: unknown, b: unknown) => {
  const x = asNumber(a);
  const y = asNumber(b);
  if (x !== null && y !== null) return x - y;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  return asText(a).localeCompare(asText(b));
};

export function TableView({ comp, props, rt, scope, design }: RenderProps) {
  const data = useMemo(() => asList(props.data), [props.data]);
  const ui = rt.ui[comp.id] ?? {};
  const columns = useMemo(() => resolveColumns(props.columns, data), [props.columns, data]);
  const rowKey = asText(props.rowKey) || 'id';
  const selection = String(props.selection ?? 'single');
  const actions = asList(props.rowActions).filter((a): a is { value: string; label?: string } => Boolean(a && typeof a === 'object' && (a as { value?: unknown }).value));
  const search = asText(ui.searchText).trim().toLowerCase();
  const sort = ui.sort as { key: string; dir: 'asc' | 'desc' } | undefined;
  const pageSize = Math.max(0, Math.min(500, asNumber(props.pageSize) ?? 10));
  const keyOf = (row: unknown, i: number) => {
    const k = pathGet(row, rowKey);
    return k === undefined || k === null ? `#${i}` : asText(k);
  };

  const texts = useMemo(() => (search ? data.map((r) => asText(r).toLowerCase()) : null), [data, search]);
  const rows = useMemo(() => {
    let out = data.map((row, index) => ({ row, index }));
    if (search && texts) out = out.filter((r) => texts[r.index]!.includes(search));
    if (sort?.key) {
      out = [...out].sort((a, b) => compare(pathGet(a.row, sort.key), pathGet(b.row, sort.key)));
      if (sort.dir === 'desc') out.reverse();
    }
    return out;
  }, [data, search, texts, sort?.key, sort?.dir]);

  const pages = pageSize ? Math.max(1, Math.ceil(rows.length / pageSize)) : 1;
  const page = Math.min(Math.max(0, asNumber(ui.page) ?? 0), pages - 1);
  const shown = pageSize ? rows.slice(page * pageSize, page * pageSize + pageSize) : rows.slice(0, 2000);
  const selectedKeys = new Set(asList(ui.selectedKeys).map(asText));

  const select = (row: unknown, index: number) => {
    const key = keyOf(row, index);
    if (selection === 'multi') {
      const keys = new Set(selectedKeys);
      if (keys.has(key)) keys.delete(key);
      else keys.add(key);
      const picked = data.filter((r, i) => keys.has(keyOf(r, i)));
      rt.setUi(comp.id, { selectedKeys: [...keys], selectedRows: picked, selectedRow: row, selectedIndex: index });
      void rt.fire(comp.id, 'selectionChange', { rows: picked, row, index });
    } else if (selection === 'single') {
      if (ui.selectedKey === key) return;
      rt.setUi(comp.id, { selectedKey: key, selectedRow: row, selectedRows: [row], selectedIndex: index });
      void rt.fire(comp.id, 'selectionChange', { row, index });
    }
  };
  const allOnPage = shown.length > 0 && shown.every((r) => selectedKeys.has(keyOf(r.row, r.index)));
  const togglePage = () => {
    const keys = new Set(selectedKeys);
    for (const r of shown) {
      const k = keyOf(r.row, r.index);
      if (allOnPage) keys.delete(k);
      else keys.add(k);
    }
    const picked = data.filter((r, i) => keys.has(keyOf(r, i)));
    rt.setUi(comp.id, { selectedKeys: [...keys], selectedRows: picked });
    void rt.fire(comp.id, 'selectionChange', { rows: picked });
  };
  const setSort = (key: string) => {
    if (!key) return;
    const next = sort?.key !== key ? { key, dir: 'asc' } : sort.dir === 'asc' ? { key, dir: 'desc' } : undefined;
    rt.setUi(comp.id, { sort: next, page: 0 });
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/40">
      {props.searchable !== false && (
        <div className="flex items-center gap-2 border-b border-zinc-800 px-2 py-1.5">
          <SearchInput value={asText(ui.searchText)} onChange={(v) => rt.setUi(comp.id, { searchText: v, page: 0 })} placeholder="Search rows…" className="sm:w-56!" />
          <span className="ml-auto text-[11px] text-zinc-500 tabular">{rows.length === data.length ? pluralize(data.length, 'row') : `${rows.length} of ${data.length}`}</span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-full text-left text-[13px]">
          <thead className="sticky top-0 z-[1] bg-zinc-900">
            <tr className="border-b border-zinc-800 text-[11px] tracking-wide text-zinc-500 uppercase">
              {selection === 'multi' && (
                <th className="w-8 px-2 py-2">
                  <Checkbox checked={allOnPage} onChange={togglePage} ariaLabel="Select the rows on this page" />
                </th>
              )}
              {columns.map((c, i) => (
                <th key={i} className="px-3 py-2 font-medium whitespace-nowrap" style={c.width ? { width: `${c.width * 10}%` } : undefined}>
                  <button type="button" disabled={!c.key || Boolean(c.template)} onClick={() => setSort(c.key)} className="inline-flex cursor-pointer items-center gap-1 uppercase disabled:cursor-default">
                    {c.label || c.key || 'Value'}
                    {sort?.key === c.key && c.key ? sort.dir === 'asc' ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" /> : null}
                  </button>
                </th>
              ))}
              {actions.length > 0 && <th className="px-3 py-2" />}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ row, index }) => {
              const key = keyOf(row, index);
              const active = selection === 'multi' ? selectedKeys.has(key) : selection === 'single' && ui.selectedKey === key;
              return (
                <tr
                  key={`${key}:${index}`}
                  onClick={() => {
                    select(row, index);
                    void rt.fire(comp.id, 'rowClick', { row, index });
                  }}
                  className={clsx('cursor-pointer border-b border-zinc-800/60 last:border-0 hover:bg-zinc-800/40', active && 'bg-accent-500/10 hover:bg-accent-500/15')}
                >
                  {selection === 'multi' && (
                    <td className="px-2 py-1.5">
                      <Checkbox checked={selectedKeys.has(key)} onChange={() => select(row, index)} ariaLabel="Select row" />
                    </td>
                  )}
                  {columns.map((c, i) => (
                    <td key={i} className="max-w-[28rem] truncate px-3 py-1.5 text-zinc-200">
                      {formatCell(cellValue(c, row, index, scope), c.format, design)}
                    </td>
                  ))}
                  {actions.length > 0 && (
                    <td className="px-2 py-1 text-right whitespace-nowrap">
                      {actions.map((a) => (
                        <Button
                          key={a.value}
                          size="xs"
                          variant="ghost"
                          onClick={(e) => {
                            e.stopPropagation();
                            void rt.fire(comp.id, 'rowAction', { action: a.value, row, index });
                          }}
                        >
                          {a.label || a.value}
                        </Button>
                      ))}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
        {!shown.length && <div className="px-3 py-8 text-center text-xs text-zinc-500">{search ? 'No rows match the search' : asText(props.emptyText) || 'No rows'}</div>}
      </div>
      {pageSize > 0 && rows.length > pageSize && (
        <div className="flex items-center justify-end gap-2 border-t border-zinc-800 px-2 py-1 text-[11px] text-zinc-500">
          <span className="tabular">
            {page * pageSize + 1}–{Math.min(rows.length, (page + 1) * pageSize)} of {rows.length}
          </span>
          <Button size="xs" variant="ghost" aria-label="Previous page" disabled={page === 0} onClick={() => rt.setUi(comp.id, { page: page - 1 })} icon={<ChevronLeft />} />
          <Button size="xs" variant="ghost" aria-label="Next page" disabled={page >= pages - 1} onClick={() => rt.setUi(comp.id, { page: page + 1 })} icon={<ChevronRight />} />
        </div>
      )}
    </div>
  );
}
