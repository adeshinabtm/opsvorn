import { clsx } from 'clsx';
import { BarChart3, Ban, Check, ChevronDown, ChevronRight, List, Minus, Telescope, Waypoints } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { AGGREGATE_FNS, SPAN_FACETS, type AggregateFn, type AggregateSeries, type FacetValue, type SpanFacetsResponse } from '@shared/apm';
import { EmptyState, ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Input, SegmentedControl, Select } from '../../components/form';
import { SearchBar, setSearchTerm, termState } from '../../components/searchbar';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { Button, Card, Spinner } from '../../components/ui';
import { formatCompact, formatNumber, pluralize, countOf } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { AskAiQuery } from '../assistant/AskAi';
import { GenerateMetricButton } from '../generated-metrics/links';
import { CreateMonitorButton } from '../monitors/query/CreateMonitorButton';
import { AnalyzeDrawer } from '../insights/AnalyzeDrawer';
import { useSpanAggregate, useSpanFacets, useSpanSearch } from './api';
import { ChartCard } from './charts';
import { durationBounds, setDurationFilter } from './query';
import { SpanTable } from './spans';
import { ApmNav, ERROR_COLOR, formatCount, formatDur, formatDurTick, formatErrorRate, serviceColor, useParam } from './util';

const EXAMPLES: Array<[string, string]> = [
  ['service:checkout status:error', 'Failed requests of one service'],
  ['@duration:>500ms', 'Slow spans'],
  ['resource_name:"POST /api/orders"', 'One endpoint'],
  ['@http.status_code:>=500', 'Server errors'],
  ['peer.service:postgres', 'Calls to a dependency'],
  ['env:production -version:1.4.0', 'Exclude a version'],
];

const FACET_LABELS: Record<string, string> = {
  service: 'Service',
  resource: 'Resource',
  status: 'Status',
  env: 'Environment',
  'http.status_code': 'HTTP status',
  version: 'Version',
  host: 'Host',
  kind: 'Span kind',
};

type View = 'list' | 'analytics';

export default function TraceExplorer() {
  useDocumentTitle('APM · Traces');
  const range = useTimeRange('1h');
  const [q, setQ] = useParam('q');
  const [view, setView] = useParam('view', 'list');
  const [scope, setScope] = useParam('spans', 'entry');
  const [analyze, setAnalyze] = useParam('analyze');
  const entryOnly = scope !== 'all';

  return (
    <>
      <PageHeader
        title="Traces"
        description="Search every ingested span, slice it by any tag or attribute, and open full traces."
        actions={
          <>
            <AskAiQuery source="spans" current={q} apply={(p, query) => { p.set('q', query); return p; }} />
            <GenerateMetricButton source="spans" query={q} entryOnly={entryOnly} />
            {view !== 'analytics' && <CreateMonitorButton source="spans" query={q} entryOnly={entryOnly} />}
            <TimeRangePicker value={range} />
          </>
        }
      />
      <ApmNav />
      <div className="mb-4 flex flex-col gap-3 lg:flex-row lg:items-start">
        <SearchBar
          className="flex-1"
          value={q}
          onSubmit={(v) => setQ(v)}
          placeholder="e.g. service:checkout status:error @duration:>500ms"
          examples={EXAMPLES}
        />
        <div className="flex shrink-0 items-center gap-2">
          <SegmentedControl
            value={entryOnly ? 'entry' : 'all'}
            onChange={(v) => setScope(v)}
            options={[
              { value: 'entry', label: 'Service entry spans' },
              { value: 'all', label: 'All spans' },
            ]}
          />
          <SegmentedControl
            value={view as View}
            onChange={(v) => setView(v)}
            options={[
              { value: 'list', label: 'List', icon: <List /> },
              { value: 'analytics', label: 'Analytics', icon: <BarChart3 /> },
            ]}
          />
          <Button icon={<Telescope />} onClick={() => setAnalyze('1')} title="What is different about the spans matching this search?">
            Analyze
          </Button>
        </div>
      </div>
      <AnalyzeDrawer
        open={analyze === '1'}
        onClose={() => setAnalyze(null)}
        query={q}
        from={Math.floor(range.from / 60_000) * 60_000}
        to={Math.ceil(range.to / 60_000) * 60_000}
        entryOnly={entryOnly}
      />
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start">
        <FacetSidebar query={q} onQuery={setQ} range={range} entryOnly={entryOnly} />
        <div className="min-w-0 flex-1">
          {view === 'analytics' ? <Analytics query={q} range={range} entryOnly={entryOnly} /> : <SpanList query={q} range={range} entryOnly={entryOnly} />}
        </div>
      </div>
    </>
  );
}

// ------------------------------------------------------------------------------------------ facets

function FacetSidebar({ query, onQuery, range, entryOnly }: { query: string; onQuery: (q: string) => void; range: TimeRangeState; entryOnly: boolean }) {
  const facets = useSpanFacets({ query, from: range.from, to: range.to, entryOnly });
  const d = facets.data;
  return (
    <aside className="w-full shrink-0 lg:sticky lg:top-4 lg:w-64">
      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b border-zinc-800/80 px-3 py-2.5">
          <span className="text-xs font-medium tracking-wide text-zinc-400 uppercase">Facets</span>
          {facets.isFetching ? <Spinner className="size-3.5" /> : d ? <span className="text-[11px] text-zinc-500">{d.sampled ? `latest ${countOf(d.total, 'span')}` : countOf(d.total, 'span')}</span> : null}
        </div>
        {facets.error ? (
          <ErrorState error={facets.error} onRetry={() => void facets.refetch()} />
        ) : !d ? (
          <LoadingState />
        ) : (
          <div className="max-h-[calc(100vh-12rem)] overflow-y-auto">
            <DurationFacet query={query} onQuery={onQuery} duration={d.duration} />
            {SPAN_FACETS.map((f) => (
              <FacetGroup key={f} field={f} label={FACET_LABELS[f] ?? f} values={d.facets[f] ?? []} query={query} onQuery={onQuery} />
            ))}
          </div>
        )}
      </Card>
    </aside>
  );
}

function FacetGroup({ field, label, values, query, onQuery }: { field: string; label: string; values: FacetValue[]; query: string; onQuery: (q: string) => void }) {
  const [open, setOpen] = useState(true);
  const [more, setMore] = useState(false);
  const active = values.some((v) => termState(query, field, v.value));
  const shown = more ? values : values.slice(0, 6);
  const max = Math.max(1, ...values.map((v) => v.count));
  return (
    <div className="border-b border-zinc-800/60 last:border-b-0">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full cursor-pointer items-center gap-1.5 px-3 py-2 text-left text-[12px] font-medium text-zinc-300 hover:text-zinc-50">
        {open ? <ChevronDown className="size-3.5 text-zinc-500" /> : <ChevronRight className="size-3.5 text-zinc-500" />}
        {label}
        {active && <span className="size-1.5 rounded-full bg-accent-400" />}
        <span className="ml-auto text-[10px] font-normal text-zinc-600">{values.length || ''}</span>
      </button>
      {open && (
        <div className="pb-2">
          {!values.length && <div className="px-3 pb-1 text-[11px] text-zinc-600">No values</div>}
          {shown.map((v) => {
            const state = termState(query, field, v.value);
            return (
              <div key={v.value} className="group relative flex items-center gap-2 px-3 py-[3px] text-[12px]">
                <span className="absolute inset-y-0.5 left-0 rounded-r bg-zinc-800/50" style={{ width: `${(v.count / max) * 100}%` }} />
                <button
                  type="button"
                  title={state === 'include' ? 'Remove filter' : `Only ${field}:${v.value}`}
                  onClick={() => onQuery(setSearchTerm(query, field, v.value, state === 'include' ? 'remove' : 'include'))}
                  className="relative flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
                >
                  <span
                    className={clsx(
                      'flex size-3.5 shrink-0 items-center justify-center rounded border',
                      state === 'include' ? 'border-accent-500 bg-accent-600 text-white' : state === 'exclude' ? 'border-rose-500/70 bg-rose-500/20 text-rose-300' : 'border-zinc-700 bg-zinc-900',
                    )}
                  >
                    {state === 'include' && <Check className="size-2.5" strokeWidth={3} />}
                    {state === 'exclude' && <Minus className="size-2.5" strokeWidth={3} />}
                  </span>
                  {field === 'service' && <span className="size-2 shrink-0 rounded-[2px]" style={{ background: serviceColor(v.value) }} />}
                  {field === 'status' && <span className={clsx('size-1.5 shrink-0 rounded-full', v.value === 'error' ? 'bg-rose-400' : 'bg-emerald-400')} />}
                  <span className={clsx('truncate', state === 'exclude' ? 'text-zinc-500 line-through' : 'text-zinc-300 group-hover:text-zinc-100')} title={v.value}>
                    {v.value}
                  </span>
                </button>
                <button
                  type="button"
                  title={state === 'exclude' ? 'Remove exclusion' : `Exclude ${field}:${v.value}`}
                  aria-label={`Exclude ${v.value}`}
                  onClick={() => onQuery(setSearchTerm(query, field, v.value, state === 'exclude' ? 'remove' : 'exclude'))}
                  className={clsx('relative cursor-pointer text-zinc-500 hover:text-rose-300', state === 'exclude' ? 'opacity-100' : 'opacity-0 group-hover:opacity-100')}
                >
                  <Ban className="size-3" />
                </button>
                <span className="tabular relative w-10 shrink-0 text-right text-[11px] text-zinc-500">{formatCompact(v.count)}</span>
              </div>
            );
          })}
          {values.length > 6 && (
            <button type="button" onClick={() => setMore((m) => !m)} className="cursor-pointer px-3 pt-1 text-[11px] text-accent-300 hover:underline">
              {more ? 'Show less' : `Show ${values.length - 6} more`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DurationFacet({ query, onQuery, duration }: { query: string; onQuery: (q: string) => void; duration: SpanFacetsResponse['duration'] }) {
  const bounds = useMemo(() => durationBounds(query), [query]);
  const [min, setMin] = useState('');
  const [max, setMax] = useState('');
  useEffect(() => {
    setMin(bounds.min === null ? '' : String(Number(bounds.min.toPrecision(4))));
    setMax(bounds.max === null ? '' : String(Number(bounds.max.toPrecision(4))));
  }, [bounds.min, bounds.max]);
  const num = (v: string) => (v.trim() === '' || !Number.isFinite(Number(v)) ? null : Math.max(0, Number(v)));
  const apply = () => onQuery(setDurationFilter(query, num(min), num(max)));
  const set = bounds.min !== null || bounds.max !== null;
  return (
    <div className="border-b border-zinc-800/60 px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-zinc-300">
        Duration
        {set && <span className="size-1.5 rounded-full bg-accent-400" />}
        {set && (
          <button type="button" className="ml-auto cursor-pointer text-[11px] font-normal text-zinc-500 hover:text-zinc-200" onClick={() => onQuery(setDurationFilter(query, null, null))}>
            Clear
          </button>
        )}
      </div>
      <form
        className="flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <Input inputSize="sm" className="min-w-0" placeholder="min" value={min} onChange={(e) => setMin(e.target.value)} onBlur={apply} trailing={<span className="text-[10px] text-zinc-600">ms</span>} aria-label="Minimum duration (ms)" />
        <span className="text-zinc-600">–</span>
        <Input inputSize="sm" className="min-w-0" placeholder="max" value={max} onChange={(e) => setMax(e.target.value)} onBlur={apply} trailing={<span className="text-[10px] text-zinc-600">ms</span>} aria-label="Maximum duration (ms)" />
      </form>
      {duration.max !== null && (
        <div className="mt-2 grid grid-cols-4 gap-1 text-center text-[10px] text-zinc-500">
          {(
            [
              ['min', duration.min],
              ['p50', duration.p50],
              ['p95', duration.p95],
              ['max', duration.max],
            ] as const
          ).map(([k, v]) => (
            <button
              key={k}
              type="button"
              title={`Spans slower than ${k}`}
              onClick={() => v !== null && onQuery(setDurationFilter(query, v, null))}
              className="cursor-pointer rounded bg-zinc-900 px-1 py-1 hover:bg-zinc-800 hover:text-zinc-200"
            >
              <div className="uppercase">{k}</div>
              <div className="tabular text-zinc-300">{formatDur(v)}</div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------------ list

const STATUS_SERIES: Record<string, { label: string; color: string }> = {
  ok: { label: 'OK', color: '#34d399' },
  unset: { label: 'Unset', color: '#818cf8' },
  error: { label: 'Error', color: ERROR_COLOR },
};

function SpanList({ query, range, entryOnly }: { query: string; range: TimeRangeState; entryOnly: boolean }) {
  const [sort, setSort] = useParam('sort', 'time');
  const step = range.step(60);
  const hist = useSpanAggregate({ query, from: range.from, to: range.to, step, groupBy: ['status'], measure: { agg: 'count' }, entryOnly, limit: 5 });
  const spans = useSpanSearch({ query, from: range.from, to: range.to, sort: sort === 'duration' ? 'duration' : 'time', entryOnly, limit: 100 });
  const list = useMemo(() => spans.data?.pages.flatMap((p) => p.spans) ?? [], [spans.data]);
  const series: TimeseriesSeries[] = useMemo(
    () =>
      (hist.data?.series ?? [])
        .map((s) => {
          const st = s.group.status ?? 'unset';
          return { key: st, label: STATUS_SERIES[st]?.label ?? st, color: STATUS_SERIES[st]?.color, points: s.points };
        })
        .sort((a, b) => (a.key === 'error' ? 1 : b.key === 'error' ? -1 : a.key.localeCompare(b.key))),
    [hist.data],
  );
  const total = series.reduce((a, s) => a + s.points.reduce((x, p) => x + (p[1] ?? 0), 0), 0);
  const errors = series.find((s) => s.key === 'error')?.points.reduce((x, p) => x + (p[1] ?? 0), 0) ?? 0;

  return (
    <div className="flex flex-col gap-4">
      <ChartCard
        title={entryOnly ? 'Service entry spans' : 'Spans'}
        value={hist.data ? `${formatNumber(total)} matching · ${pluralize(errors, 'error')} (${formatErrorRate(total ? (errors / total) * 100 : 0)})` : undefined}
      >
        {hist.error ? (
          <ErrorState error={hist.error} onRetry={() => void hist.refetch()} />
        ) : (
          <TimeseriesChart series={series} type="bars" stacked height={140} from={range.from} to={range.to} format={formatCount} onZoom={range.setAbsolute} loading={hist.isLoading} legend="always" />
        )}
      </ChartCard>
      <Card className="min-w-0 overflow-hidden">
        <div className="flex items-center gap-3 border-b border-zinc-800/80 px-4 py-2.5">
          <span className="text-[13px] font-medium text-zinc-200">{list.length ? `${formatNumber(list.length)}${spans.hasNextPage ? '+' : ''} spans` : 'Spans'}</span>
          {spans.isFetching && !spans.isFetchingNextPage && <Spinner className="size-3.5" />}
          <SegmentedControl
            className="ml-auto"
            size="sm"
            value={sort === 'duration' ? 'duration' : 'time'}
            onChange={(v) => setSort(v)}
            options={[
              { value: 'time', label: 'Newest' },
              { value: 'duration', label: 'Slowest' },
            ]}
          />
        </div>
        {spans.isLoading ? (
          <LoadingState />
        ) : spans.error ? (
          <ErrorState error={spans.error} onRetry={() => void spans.refetch()} />
        ) : (
          <>
            <SpanTable
              spans={list}
              empty={
                <EmptyState
                  icon={<Waypoints />}
                  title="No matching spans"
                  description={query ? 'Nothing matches this query in the selected time range. Try widening the range or removing filters.' : 'No spans were ingested in this time range. Send OpenTelemetry traces to Opsvorn to see them here.'}
                />
              }
            />
            {spans.hasNextPage && (
              <div className="border-t border-zinc-800/80 px-4 py-2.5 text-center">
                <Button
                  size="sm"
                  variant="ghost"
                  loading={spans.isFetchingNextPage}
                  onClick={() => {
                    range.setPaused(true);
                    void spans.fetchNextPage();
                  }}
                >
                  Load more
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ analytics

const MEASURE_LABELS: Record<AggregateFn, string> = {
  count: 'Count of spans',
  error_rate: 'Error rate',
  avg: 'Avg duration',
  min: 'Min duration',
  max: 'Max duration',
  p50: 'p50 duration',
  p75: 'p75 duration',
  p90: 'p90 duration',
  p95: 'p95 duration',
  p99: 'p99 duration',
};

const GROUP_FIELDS = ['service', 'resource', 'env', 'version', 'host', 'status', 'http.status_code', 'kind', 'peer.service', 'name', '@http.method'];

function formatMeasure(agg: AggregateFn) {
  if (agg === 'count') return formatCount;
  if (agg === 'error_rate') return (v: number) => formatErrorRate(v);
  return formatDurTick;
}

const groupLabel = (s: AggregateSeries) => Object.values(s.group).join(' · ') || 'All spans';

function Analytics({ query, range, entryOnly }: { query: string; range: TimeRangeState; entryOnly: boolean }) {
  const [agg, setAgg] = useParam('agg', 'count');
  const [g1, setG1] = useParam('by', 'service');
  const [g2, setG2] = useParam('by2');
  const [viz, setViz] = useParam('viz', 'timeseries');
  const measure = (AGGREGATE_FNS.includes(agg as AggregateFn) ? agg : 'count') as AggregateFn;
  const groupBy = [g1, g2].filter(Boolean);
  const timeseries = viz !== 'toplist';
  const res = useSpanAggregate({
    query,
    from: range.from,
    to: range.to,
    step: timeseries ? range.step(90) : undefined,
    groupBy,
    measure: { agg: measure },
    entryOnly,
    limit: timeseries ? 10 : 25,
  });
  const format = formatMeasure(measure);
  const byService = g1 === 'service' && !g2;
  const series: TimeseriesSeries[] = useMemo(
    () => (res.data?.series ?? []).map((s) => ({ key: groupLabel(s), label: groupLabel(s), points: s.points, color: byService ? serviceColor(s.group.service) : undefined })),
    [res.data, byService],
  );
  const groupOptions = (exclude: string) => [{ value: '', label: 'Nothing' }, ...GROUP_FIELDS.filter((f) => f !== exclude).map((f) => ({ value: f, label: f }))];

  return (
    <div className="flex flex-col gap-4">
      <Card className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-[13px] text-zinc-400">
        <label className="flex items-center gap-2">
          Show
          <Select inputSize="sm" className="w-40" value={measure} onChange={(e) => setAgg(e.target.value)} options={AGGREGATE_FNS.map((f) => ({ value: f, label: MEASURE_LABELS[f] }))} />
        </label>
        <label className="flex items-center gap-2">
          by
          <Select inputSize="sm" className="w-40" value={g1} onChange={(e) => setG1(e.target.value)} options={groupOptions(g2)} />
        </label>
        {g1 && (
          <label className="flex items-center gap-2">
            and
            <Select inputSize="sm" className="w-40" value={g2} onChange={(e) => setG2(e.target.value)} options={groupOptions(g1)} />
          </label>
        )}
        <SegmentedControl
          className="ml-auto"
          size="sm"
          value={timeseries ? 'timeseries' : 'toplist'}
          onChange={(v) => setViz(v)}
          options={[
            { value: 'timeseries', label: 'Timeseries' },
            { value: 'toplist', label: 'Top list' },
          ]}
        />
        <CreateMonitorButton source="spans" query={query} entryOnly={entryOnly} measure={{ agg: measure }} groupBy={groupBy} />
      </Card>
      <ChartCard
        title={`${MEASURE_LABELS[measure]}${groupBy.length ? ` by ${groupBy.join(', ')}` : ''}`}
        value={`${timeseries ? 'Top 10 groups' : 'Top 25 groups over the whole range'}${res.data?.source === 'metrics' ? ' · from trace metrics (all entry spans)' : ''}`}
      >
        {res.error ? (
          <ErrorState error={res.error} onRetry={() => void res.refetch()} />
        ) : timeseries ? (
          <TimeseriesChart
            series={series}
            type={measure === 'count' ? 'bars' : 'line'}
            stacked={measure === 'count'}
            height={320}
            from={range.from}
            to={range.to}
            format={format}
            onZoom={range.setAbsolute}
            loading={res.isLoading}
            legend="always"
          />
        ) : res.isLoading ? (
          <LoadingState />
        ) : (
          <TopList series={res.data?.series ?? []} format={format} groupBy={groupBy} />
        )}
      </ChartCard>
    </div>
  );
}

function TopList({ series, format, groupBy }: { series: AggregateSeries[]; format: (v: number) => string; groupBy: string[] }) {
  if (!series.length) return <div className="py-12 text-center text-xs text-zinc-500">No data in this time range</div>;
  const max = Math.max(...series.map((s) => s.points[0]?.[1] ?? 0), 0);
  return (
    <div className="flex flex-col gap-1">
      {series.map((s, i) => {
        const v = s.points[0]?.[1] ?? null;
        const color = groupBy[0] === 'service' ? serviceColor(s.group.service) : '#818cf8';
        return (
          <div key={i} className="relative flex items-center gap-3 overflow-hidden rounded-md px-2 py-1.5 text-[13px]">
            <div className="absolute inset-y-0 left-0 rounded-md opacity-20" style={{ width: `${max > 0 && v !== null ? Math.max(0.5, (v / max) * 100) : 0}%`, background: color }} />
            <span className="relative w-6 shrink-0 text-right text-[11px] text-zinc-600">{i + 1}</span>
            <span className="relative min-w-0 flex-1 truncate text-zinc-200" title={groupLabel(s)}>
              {groupLabel(s)}
            </span>
            <span className="tabular relative shrink-0 font-medium text-zinc-100">{v === null ? '—' : format(v)}</span>
          </div>
        );
      })}
    </div>
  );
}
