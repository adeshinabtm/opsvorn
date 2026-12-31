// Log Explorer: search + time range, status histogram, facet sidebar, infinite log list, live tail
// and the log side panel. Everything that defines the view lives in the URL (q, t/from/to, live, log).
import type { LogEntry, LogSavedView } from '@shared/logs';
import { clsx } from 'clsx';
import { Download, FileSearch, Inbox, Pause, Play, Radio, Settings2, Trash2, WrapText } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { EmptyState, ErrorState } from '../../components/data';
import { Menu } from '../../components/overlay';
import { SearchBar } from '../../components/searchbar';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Button, Card, Spinner } from '../../components/ui';
import { formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useLogHistogram, useLogSearch } from './api';
import { displayValue, fieldValue, LOG_SEARCH_EXAMPLES, LogsHeader, statusMeta, useQueryParam, useStoredState } from './common';
import { FacetSidebar } from './Facets';
import { FieldPickerModal } from './FieldPicker';
import { useLiveTail, type LiveTail } from './live';
import { LogDetailDrawer, type LogNavigation } from './LogDetail';
import { LogList } from './LogList';
import { highlightPatterns, toggleFacetValue } from './query';
import { SavedViewsMenu } from './Views';
import { AskAiQuery } from '../assistant/AskAi';
import { GenerateMetricButton } from '../generated-metrics/links';
import { CreateMonitorButton } from '../monitors/query/CreateMonitorButton';

/** Rows kept in the list before asking the user to narrow the search. */
const MAX_ROWS = 5000;

export default function Explorer() {
  useDocumentTitle('Log Explorer');
  const [q, setQ] = useQueryParam();
  const range = useTimeRange('15m');
  const [params, setParams] = useSearchParams();
  const live = params.get('live') === '1';
  const selectedId = params.get('log');
  const [columns, setColumns] = useStoredState<string[]>('columns', []);
  const [wrap, setWrap] = useStoredState<boolean>('wrap', false);
  const [picking, setPicking] = useState(false);
  const [hovering, setHovering] = useState(false);
  const highlight = useMemo(() => highlightPatterns(q), [q]);

  const search = useLogSearch({ query: q, from: range.from, to: range.to }, !live);
  const tail = useLiveTail(q, live, hovering || Boolean(selectedId));
  const searchUnavailable = !live && Boolean(search.error && (search.isPlaceholderData || !search.data));
  const loaded = useMemo(() => searchUnavailable ? [] : search.data?.pages.flatMap((p) => p.logs) ?? [], [search.data, searchUnavailable]);
  const rows = live ? tail.logs : loaded;
  const sampleSize = searchUnavailable ? undefined : search.data?.pages[0]?.sampleSize;

  const setParam = useCallback(
    (name: string, value: string | null, replace = true) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (value === null) p.delete(name);
          else p.set(name, value);
          return p;
        },
        { replace },
      ),
    [setParams],
  );

  const pauseRange = range.live ? range.setPaused : null;
  const select = useCallback(
    (log: LogEntry | string) => {
      pauseRange?.(true);
      setParam('log', typeof log === 'string' ? log : log.id);
    },
    [pauseRange, setParam],
  );

  // Infinite scroll: load the next page when the sentinel below the list comes near the viewport.
  const sentinel = useRef<HTMLDivElement>(null);
  const canLoadMore = !live && Boolean(search.hasNextPage) && !search.isFetchingNextPage && loaded.length < MAX_ROWS;
  const { fetchNextPage } = search;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !canLoadMore) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          pauseRange?.(true);
          void fetchNextPage();
        }
      },
      { rootMargin: '800px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [canLoadMore, fetchNextPage, pauseRange]);

  // Keyboard navigation in the side panel (j/k), fetching the next page at the end of the list.
  const index = selectedId ? rows.findIndex((l) => l.id === selectedId) : -1;
  const nav: LogNavigation = useMemo(() => {
    if (index < 0) return {};
    const atEnd = index === rows.length - 1;
    return {
      prev: index > 0 ? () => select(rows[index - 1]!) : undefined,
      next: !atEnd
        ? () => select(rows[index + 1]!)
        : canLoadMore
          ? () =>
              void fetchNextPage().then((r) => {
                const next = r.data?.pages[r.data.pages.length - 1]?.logs[0];
                if (next) select(next);
              })
          : undefined,
      position: `${formatNumber(index + 1)} of ${formatNumber(rows.length)}${!live && search.hasNextPage ? '+' : ''}`,
    };
  }, [index, rows, select, canLoadMore, fetchNextPage, live, search.hasNextPage]);

  useEffect(() => {
    if (!selectedId) return;
    const el = document.querySelector(`[data-log-id="${CSS.escape(selectedId)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  const addColumn = useCallback((field: string) => setColumns((prev) => (prev.includes(field) ? prev : [...prev, field].slice(0, 8))), [setColumns]);
  const removeColumn = useCallback((field: string) => setColumns((prev) => prev.filter((c) => c !== field)), [setColumns]);

  const applyView = (view: LogSavedView) => {
    setColumns(view.columns);
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      if (view.query) p.set('q', view.query);
      else p.delete('q');
      if (view.timeRange) {
        p.set('t', view.timeRange);
        p.delete('from');
        p.delete('to');
      }
      p.delete('log');
      return p;
    });
  };

  const toggleLive = () =>
    setParams((prev) => {
      const p = new URLSearchParams(prev);
      if (live) p.delete('live');
      else {
        p.set('live', '1');
        p.delete('log');
      }
      return p;
    });

  return (
    <div>
      <LogsHeader
        tab="explorer"
        actions={
          <>
            <AskAiQuery source="logs" current={q} apply={(p, query) => { p.set('q', query); p.delete('log'); return p; }} />
            <SavedViewsMenu query={q} columns={columns} preset={range.preset} onApply={applyView} />
            <GenerateMetricButton source="logs" query={q} />
            <CreateMonitorButton source="logs" query={q} />
            <Button
              size="sm"
              variant={live ? 'success' : 'secondary'}
              onClick={toggleLive}
              icon={live ? <span className="relative flex size-2"><span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-300 opacity-75" /><span className="relative inline-flex size-2 rounded-full bg-emerald-300" /></span> : <Radio />}
              title={live ? 'Stop live tail' : 'Stream matching logs as they arrive'}
            >
              Live tail
            </Button>
            {!live && <TimeRangePicker value={range} />}
          </>
        }
      >
        <SearchBar value={q} onSubmit={setQ} examples={LOG_SEARCH_EXAMPLES} placeholder="Search logs, e.g. service:checkout status:error or free text" />
      </LogsHeader>

      {!live && sampleSize !== undefined && (
        <p className="mb-3 text-xs text-zinc-500">Searched {formatNumber(sampleSize)} sample {sampleSize === 1 ? 'log' : 'logs'} in this demo.</p>
      )}
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <FacetSidebar query={q} onQuery={setQ} from={range.from} to={range.to} className="hidden lg:sticky lg:top-[4.5rem] lg:flex lg:max-h-[calc(100vh-5.5rem)]" />
        <div className="min-w-0 space-y-3">
          {live ? <LiveStrip tail={tail} pauseReason={selectedId ? 'Paused while a log is open' : 'Paused while the pointer is over the list'} /> : <HistogramCard query={q} range={range} onQuery={setQ} sampled={sampleSize !== undefined} />}
          <Card className="min-w-0">
            <ListToolbar
              live={live}
              count={searchUnavailable ? undefined : rows.length}
              hasMore={!live && Boolean(search.hasNextPage)}
              fetching={!live && search.isFetching}
              wrap={wrap}
              onWrap={() => setWrap((w) => !w)}
              rows={rows}
              columns={columns}
              onResetColumns={() => setColumns([])}
            />
            <div onMouseEnter={() => setHovering(true)} onMouseLeave={() => setHovering(false)}>
              {!live && searchUnavailable ? (
                <ErrorState error={search.error} onRetry={() => void search.refetch()} />
              ) : !live && !search.data ? (
                <ListSkeleton />
              ) : rows.length === 0 ? (
                live ? (
                  <EmptyState
                    icon={<Radio />}
                    title={tail.status === 'live' ? 'Waiting for matching logs…' : 'Connecting to the live tail…'}
                    description={q ? <>New logs matching <span className="font-mono text-zinc-300">{q}</span> appear here as they are ingested.</> : 'New logs appear here as they are ingested.'}
                  />
                ) : (
                  <NoResults query={q} range={range} sampleSize={sampleSize} onClear={() => setQ('')} />
                )
              ) : (
                <LogList
                  logs={rows}
                  columns={columns}
                  wrap={wrap}
                  selectedId={selectedId}
                  onSelect={select}
                  highlight={highlight}
                  onRemoveColumn={removeColumn}
                  onAddColumn={() => setPicking(true)}
                  footer={
                    !live && (
                      <div ref={sentinel} className="flex h-10 items-center justify-center text-[11px] text-zinc-500">
                        {search.isFetchingNextPage ? (
                          <span className="flex items-center gap-2">
                            <Spinner className="size-3" /> Loading more logs…
                          </span>
                        ) : search.hasNextPage ? (
                          loaded.length >= MAX_ROWS ? (
                            `Showing the first ${pluralize(MAX_ROWS, 'log')} — narrow the query or time range to see more.`
                          ) : (
                            <button type="button" className="cursor-pointer text-zinc-400 hover:text-zinc-200" onClick={() => void search.fetchNextPage()}>
                              Load more
                            </button>
                          )
                        ) : (
                          `End of results · ${pluralize(loaded.length, 'log')}`
                        )}
                      </div>
                    )
                  }
                />
              )}
            </div>
          </Card>
        </div>
      </div>

      <LogDetailDrawer
        id={selectedId}
        initial={selectedId ? rows.find((l) => l.id === selectedId) : undefined}
        onClose={() => setParam('log', null)}
        nav={nav}
        query={q}
        onQuery={setQ}
        columns={columns}
        onAddColumn={addColumn}
        onSelect={select}
        highlight={highlight}
      />
      <FieldPickerModal
        open={picking}
        onClose={() => setPicking(false)}
        title="Add column"
        description="Show a tag or attribute as a column of the log list."
        from={range.from}
        to={range.to}
        exclude={[...columns, 'host', 'service', 'message']}
        onPick={addColumn}
      />
    </div>
  );
}

function HistogramCard({ query, range, onQuery, sampled }: { query: string; range: TimeRangeState; onQuery: (q: string) => void; sampled: boolean }) {
  const step = range.step(90);
  const histogram = useLogHistogram({ query, from: range.from, to: range.to, step });
  const data = histogram.error && (histogram.isPlaceholderData || !histogram.data) ? undefined : histogram.data;
  const series = useMemo(
    () =>
      (data?.series ?? [])
        .slice()
        .reverse()
        .map((s) => ({ key: s.status, label: statusMeta(s.status).label, color: statusMeta(s.status).color, points: s.points })),
    [data],
  );
  const totals = useMemo(() => (data?.series ?? []).map((s) => ({ status: s.status, count: s.points.reduce((n, [, v]) => n + v, 0) })), [data]);
  return (
    <Card className="px-3 pt-2.5 pb-1.5">
      <div className="mb-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
        <span className="text-zinc-400">
          <span className="font-semibold text-zinc-50 tabular-nums">{data ? formatNumber(data.total) : '–'}</span> {data?.total === 1 ? 'log' : 'logs'}
        </span>
        {totals.map((t) => (
          <button
            key={t.status}
            type="button"
            title={`Filter on status:${t.status}`}
            onClick={() => onQuery(toggleFacetValue(query, 'status', t.status))}
            className="inline-flex cursor-pointer items-center gap-1.5 text-zinc-400 hover:text-zinc-100"
          >
            <span className="size-2 rounded-sm" style={{ background: statusMeta(t.status).color }} />
            {statusMeta(t.status).label}
            <span className="text-zinc-500 tabular-nums">{formatNumber(t.count)}</span>
          </button>
        ))}
        <span className="ml-auto flex items-center gap-2 text-[11px] text-zinc-600">
          {histogram.isFetching && <Spinner className="size-3" />}
          {data && `${formatStep(data.step)} buckets · drag to zoom`}
        </span>
      </div>
      {histogram.error && !data ? (
        <ErrorState error={histogram.error} onRetry={() => void histogram.refetch()} className="py-6" />
      ) : (
        <TimeseriesChart
          series={series}
          type="bars"
          stacked
          height={112}
          from={range.from}
          to={range.to}
          onZoom={range.setAbsolute}
          legend="none"
          loading={!data && histogram.isLoading}
          emptyLabel={data ? (sampled ? 'No matching sample logs' : 'No logs match in this time range') : ' '}
        />
      )}
    </Card>
  );
}

function formatStep(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`;
  return `${Math.round(ms / 86_400_000)}d`;
}

function LiveStrip({ tail, pauseReason }: { tail: LiveTail; pauseReason: string }) {
  const paused = tail.paused;
  const tone =
    tail.status === 'live' ? (paused ? 'bg-amber-400' : 'bg-emerald-400') : tail.status === 'closed' ? 'bg-rose-500' : 'bg-amber-400';
  const label =
    tail.status === 'connecting'
      ? 'Connecting…'
      : tail.status === 'reconnecting'
        ? 'Reconnecting…'
        : tail.status === 'closed'
          ? 'Disconnected'
          : paused
            ? pauseReason
            : 'Streaming new logs';
  return (
    <Card className="flex flex-wrap items-center gap-x-5 gap-y-2 px-3 py-2.5 text-xs">
      <span className="flex items-center gap-2 font-medium text-zinc-100">
        <span className="relative flex size-2.5">
          {tail.status === 'live' && !paused && <span className={clsx('absolute inline-flex size-full animate-ping rounded-full opacity-60', tone)} />}
          <span className={clsx('relative inline-flex size-2.5 rounded-full', tone)} />
        </span>
        {paused ? <Pause className="size-3.5 text-amber-300" /> : null}
        {label}
      </span>
      <span className="text-zinc-400">
        <span className="font-semibold text-zinc-100 tabular-nums">{tail.rate >= 10 ? Math.round(tail.rate) : tail.rate.toFixed(1)}</span> logs/s
      </span>
      <span className="text-zinc-400">
        <span className="font-semibold text-zinc-100 tabular-nums">{formatNumber(tail.received)}</span> received
      </span>
      {tail.pending > 0 && (
        <span className="flex items-center gap-1 rounded-full bg-accent-500/15 px-2 py-0.5 text-accent-200">
          <Play className="size-3" /> {formatNumber(tail.pending)} new
        </span>
      )}
      {tail.dropped > 0 && (
        <span className="text-amber-300/90" title="The stream sends at most 200 logs per second; refine the query to see everything.">
          {formatNumber(tail.dropped)} skipped (rate limit)
        </span>
      )}
      <Button size="xs" variant="ghost" icon={<Trash2 />} className="ml-auto" onClick={tail.clear} disabled={!tail.logs.length}>
        Clear
      </Button>
    </Card>
  );
}

function ListToolbar({
  live,
  count,
  hasMore,
  fetching,
  wrap,
  onWrap,
  rows,
  columns,
  onResetColumns,
}: {
  live: boolean;
  count: number | undefined;
  hasMore: boolean;
  fetching: boolean;
  wrap: boolean;
  onWrap: () => void;
  rows: LogEntry[];
  columns: string[];
  onResetColumns: () => void;
}) {
  return (
    <div className="flex items-center gap-2 border-b border-zinc-800/70 px-3 py-1.5 text-[11px] text-zinc-500">
      <span>
        {count === undefined ? 'Logs unavailable' : (
          <>
            {live ? 'Latest ' : ''}
            <span className="text-zinc-300 tabular-nums">{formatNumber(count)}</span>
            {hasMore ? '+' : ''} {count === 1 ? 'log' : 'logs'}
            {live ? ' (newest first, up to 1,000)' : ' loaded'}
          </>
        )}
      </span>
      {fetching && <Spinner className="size-3" />}
      <span className="flex-1" />
      <Button size="xs" variant="ghost" icon={<WrapText />} onClick={onWrap} className={clsx(wrap && 'text-accent-300')} aria-pressed={wrap}>
        Wrap
      </Button>
      <Menu
        align="right"
        width="w-56"
        trigger={({ toggle }) => (
          <Button size="xs" variant="ghost" icon={<Settings2 />} onClick={toggle} aria-label="List options">
            Options
          </Button>
        )}
        items={[
          { label: 'Export loaded logs as JSON', icon: <Download />, onClick: () => exportLogs(rows, columns, 'json'), disabled: !rows.length },
          { label: 'Export loaded logs as CSV', icon: <Download />, onClick: () => exportLogs(rows, columns, 'csv'), disabled: !rows.length },
          'divider',
          { label: 'Reset columns', icon: <FileSearch />, onClick: onResetColumns, disabled: !columns.length },
        ]}
      />
    </div>
  );
}

function exportLogs(rows: LogEntry[], columns: string[], format: 'json' | 'csv') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let text: string;
  if (format === 'json') text = JSON.stringify(rows, null, 2);
  else {
    const header = ['timestamp', 'status', 'service', 'host', 'source', 'env', ...columns, 'message'];
    const cell = (v: unknown) => {
      const s = displayValue(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = rows.map((l) =>
      [l.timestamp, l.status, l.service, l.host, l.source, l.env, ...columns.map((c) => fieldValue(l, c)), l.message].map(cell).join(','),
    );
    text = [header.map(cell).join(','), ...lines].join('\n');
  }
  const url = URL.createObjectURL(new Blob([text], { type: format === 'json' ? 'application/json' : 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `opsvorn-logs-${stamp}.${format}`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ListSkeleton() {
  return (
    <div className="divide-y divide-zinc-800/40">
      {Array.from({ length: 14 }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-3.5 py-[7px]">
          <div className="h-2.5 w-32 animate-pulse rounded bg-zinc-800/70" />
          <div className="h-2.5 w-24 animate-pulse rounded bg-zinc-800/50" />
          <div className="h-2.5 w-20 animate-pulse rounded bg-zinc-800/50" />
          <div className="h-2.5 animate-pulse rounded bg-zinc-800/40" style={{ width: `${30 + ((i * 37) % 45)}%` }} />
        </div>
      ))}
    </div>
  );
}

function NoResults({ query, range, sampleSize, onClear }: { query: string; range: TimeRangeState; sampleSize?: number; onClear: () => void }) {
  const widen = range.preset !== '1d' && range.preset !== '2d' && range.preset !== '7d' && range.preset !== '30d';
  return (
    <EmptyState
      icon={<Inbox />}
      title={sampleSize !== undefined ? 'No matching sample logs' : query ? 'No logs match this query' : 'No logs in this time range'}
      description={
        sampleSize !== undefined
          ? `Searched ${formatNumber(sampleSize)} sample ${sampleSize === 1 ? 'log' : 'logs'}. Try another term or filter.`
          : query
          ? 'Check the query for typos, remove a filter or search a longer time range.'
          : 'Logs sent through OpenTelemetry, the Opsvorn Agent or a compatible log shipper appear here within seconds.'
      }
      action={
        <div className="flex gap-2">
          {widen && (
            <Button size="sm" onClick={() => range.setPreset('1d')}>
              Search the last day
            </Button>
          )}
          {query && (
            <Button size="sm" variant="ghost" onClick={onClear}>
              Clear query
            </Button>
          )}
        </div>
      }
    />
  );
}

