import { clsx } from 'clsx';
import { ArrowDown, Gauge } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { DBM_QUERY_SORT_LABELS, DBM_QUERY_SORTS, type DbmQueryRow, type DbmQuerySort } from '@shared/dbm';
import { EmptyState, PageHeader, QueryState, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput, Select } from '../../components/form';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { Badge, Card } from '../../components/ui';
import { formatNumber } from '../../lib/format';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { Sparkline } from '../apm/util';
import { useDbmInstances, useDbmQueries } from './api';
import {
  caption,
  DBM_RANGE,
  DbmNav,
  formatBlocks,
  formatMs,
  formatPct1,
  formatRate,
  formatRowsPerCall,
  InstancePicker,
  NoInstances,
  Pager,
  PctBar,
  queryPath,
  SqlLine,
  useDbmLink,
  useDbmParam,
} from './util';

const LIMIT = 50;

export default function Queries() {
  useDocumentTitle('Queries · Database Monitoring');
  const range = useTimeRange(DBM_RANGE);
  const instances = useDbmInstances();
  const [instance, setInstance] = useDbmParam('instance');
  const [database, setDatabase] = useDbmParam('db');
  const [q, setQ] = useDbmParam('q');
  const [sortParam, setSort] = useDbmParam('sort', 'total');
  const [page, setPage] = useDbmParam('page', '1');
  const sort: DbmQuerySort = (DBM_QUERY_SORTS as readonly string[]).includes(sortParam) ? (sortParam as DbmQuerySort) : 'total';
  const offset = Math.max(0, (Number(page) || 1) - 1) * LIMIT;

  const [search, setSearch] = useState(q);
  const debounced = useDebounced(search, 300);
  useEffect(() => {
    if (debounced.trim() !== q) setQ(debounced.trim());
  }, [debounced]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = useDbmQueries({
    from: range.from,
    to: range.to,
    instanceId: instance || undefined,
    database: database || undefined,
    search: q || undefined,
    sort,
    limit: LIMIT,
    offset,
  });

  const databases = useMemo(() => {
    const set = new Set<string>();
    for (const i of instances.data ?? []) if (!instance || i.id === instance) for (const d of i.info?.databases ?? [i.database]) set.add(d);
    return [...set].sort();
  }, [instances.data, instance]);

  const none = instances.data && !instances.data.length;
  return (
    <>
      <PageHeader
        icon={<Gauge />}
        title="Queries"
        description="Normalized statements from pg_stat_statements: how often they run, how long they take and how much I/O they cause."
        actions={<TimeRangePicker value={range} />}
      />
      <DbmNav />
      {none ? (
        <Card>
          <NoInstances />
        </Card>
      ) : (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <SearchInput value={search} onChange={setSearch} placeholder="Search SQL, table or operation…" className="w-full max-w-sm" />
            <InstancePicker instances={instances.data ?? []} value={instance} onChange={setInstance} />
            <Select
              aria-label="Database"
              className="w-40"
              value={database}
              onChange={(e) => setDatabase(e.target.value)}
              placeholder="All databases"
              options={databases.map((d) => ({ value: d, label: d }))}
            />
            <div className="ml-auto flex items-center gap-2 text-xs text-zinc-500">
              <span>Sort by</span>
              <Select
                aria-label="Sort by"
                className="w-40"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
                options={DBM_QUERY_SORTS.map((s) => ({ value: s, label: DBM_QUERY_SORT_LABELS[s] }))}
              />
            </div>
          </div>
          <Card>
            <QueryState query={list}>
              {(data) =>
                data.rows.length ? (
                  <>
                    <QueryTable rows={data.rows} sort={sort} onSort={setSort} />
                    <Pager offset={offset} limit={LIMIT} total={data.total} onOffset={(o) => setPage(String(o / LIMIT + 1))} />
                  </>
                ) : (
                  <EmptyState
                    compact
                    icon={<Gauge />}
                    title={q || instance || database ? 'No queries match these filters' : 'No statement metrics in this range'}
                    description={
                      q || instance || database
                        ? 'Clear the search or pick another instance or database.'
                        : 'Opsvorn reads pg_stat_statements every minute. Check that the extension is installed and loaded on your instances (see Setup).'
                    }
                  />
                )
              }
            </QueryState>
          </Card>
        </>
      )}
    </>
  );
}

function SortTH({
  value,
  sort,
  onSort,
  children,
  className,
}: {
  value: DbmQuerySort;
  sort: DbmQuerySort;
  onSort: (v: string) => void;
  children: ReactNode;
  className?: string;
}) {
  const active = value === sort;
  return (
    <TH className={clsx('text-right', className)} aria-sort={active ? 'descending' : undefined}>
      <button
        type="button"
        onClick={() => onSort(value)}
        title={`Sort by ${DBM_QUERY_SORT_LABELS[value].toLowerCase()}`}
        className={clsx('inline-flex items-center gap-1 tracking-wide uppercase transition-colors hover:text-zinc-200', active && 'text-zinc-200')}
      >
        {active && <ArrowDown className="size-3" />}
        {children}
      </button>
    </TH>
  );
}

function QueryTable({ rows, sort, onSort }: { rows: DbmQueryRow[]; sort: DbmQuerySort; onSort: (v: string) => void }) {
  const navigate = useNavigate();
  const link = useDbmLink();
  return (
    <Table className="[&>table]:min-w-[56rem]">
      <THead>
        <TH>Query</TH>
        <SortTH value="calls" sort={sort} onSort={onSort}>
          Calls
        </SortTH>
        <SortTH value="mean" sort={sort} onSort={onSort}>
          Avg latency
        </SortTH>
        <SortTH value="total" sort={sort} onSort={onSort} className="w-40">
          Total time
        </SortTH>
        <SortTH value="rows" sort={sort} onSort={onSort}>
          Rows / call
        </SortTH>
        <SortTH value="io" sort={sort} onSort={onSort}>
          Disk reads
        </SortTH>
        <TH className="text-right">Cache hit</TH>
      </THead>
      <tbody>
        {rows.map((r) => (
          <TR key={`${r.instanceId}:${r.signature}`} onClick={() => navigate(link(queryPath(r.signature), { instance: r.instanceId }))}>
            <TD className="w-full max-w-0">
              <SqlLine sql={r.query} />
              <div className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-zinc-500">
                {r.op && <Badge tone="slate">{r.op}</Badge>}
                <span className="truncate">{caption(r.table, r.instanceName, r.databases.join(', '), r.users.length ? `as ${r.users.join(', ')}` : null)}</span>
              </div>
            </TD>
            <TD className="text-right whitespace-nowrap">
              <div className="flex items-center justify-end gap-2">
                <Sparkline points={r.spark} width={64} height={18} />
                <div>
                  <div className="tabular text-zinc-200">{formatNumber(r.calls)}</div>
                  <div className="tabular text-xs text-zinc-500">{formatRate(sparkAvg(r.spark))}</div>
                </div>
              </div>
            </TD>
            <TD className={clsx('tabular text-right whitespace-nowrap', sort === 'mean' ? 'text-zinc-50' : 'text-zinc-200')}>{formatMs(r.meanMs)}</TD>
            <TD className="whitespace-nowrap">
              <div className="tabular text-right text-zinc-200">{formatMs(r.totalMs)}</div>
              <div className="mt-1 flex items-center gap-2">
                <PctBar pct={r.pctTime} />
                <span className="tabular w-9 shrink-0 text-right text-[11px] text-zinc-500">{r.pctTime < 10 ? r.pctTime.toFixed(1) : Math.round(r.pctTime)}%</span>
              </div>
            </TD>
            <TD className="tabular text-right whitespace-nowrap text-zinc-200">{formatRowsPerCall(r.rowsPerCall)}</TD>
            <TD className="tabular text-right whitespace-nowrap">
              <div className="text-zinc-200">{r.sharedRead ? formatBlocks(r.sharedRead) : <span className="text-zinc-600">0</span>}</div>
              {r.tempBlks > 0 && <div className="text-xs text-amber-300/90">{formatBlocks(r.tempBlks)} temp</div>}
            </TD>
            <TD className={clsx('tabular text-right whitespace-nowrap', r.hitPct !== null && r.hitPct < 90 ? 'text-amber-300' : 'text-zinc-200')}>{formatPct1(r.hitPct)}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function sparkAvg(points: Array<[number, number | null]>): number | null {
  let sum = 0;
  let n = 0;
  for (const [, v] of points) {
    if (v === null) continue;
    sum += v;
    n++;
  }
  return n ? sum / n : null;
}
