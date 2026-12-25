// Analytics: aggregate matching logs — a count, a unique count or a statistic of a numeric
// attribute — grouped by up to three fields, shown as a timeseries, a top list or a table.
import { LOG_AGGREGATIONS, LOG_GROUP_MISSING, type LogAggregateRequest, type LogAggregation, type LogSeries } from '@shared/logs';
import { clsx } from 'clsx';
import { ChartColumnBig, ChartLine, List, Plus, Sigma, Table2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { EmptyState, ErrorState, TR } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { SearchBar, setSearchTerm } from '../../components/searchbar';
import { TimeRangePicker, useTimeRange } from '../../components/timerange';
import { TimeseriesChart } from '../../components/timeseries';
import { Card, Spinner } from '../../components/ui';
import { CHART_COLORS } from '../../components/charts';
import { useDocumentTitle } from '../../lib/hooks';
import { useLogAggregate } from './api';
import { CreateMonitorButton } from '../monitors/query/CreateMonitorButton';
import { formatMeasure, LOG_SEARCH_EXAMPLES, LogsHeader, statusMeta, useLogsHref, useParam, useQueryParam } from './common';
import { FieldPickerModal } from './FieldPicker';

type Viz = 'timeseries' | 'toplist' | 'table';

const AGG_LABELS: Record<LogAggregation, string> = {
  count: 'Count of logs',
  cardinality: 'Unique count of',
  sum: 'Sum of',
  avg: 'Average of',
  min: 'Minimum of',
  max: 'Maximum of',
  p50: 'p50 of',
  p75: 'p75 of',
  p90: 'p90 of',
  p95: 'p95 of',
  p99: 'p99 of',
};

/** Aggregations whose per-bucket values add up (stacked bars make sense). */
const ADDITIVE = new Set<LogAggregation>(['count', 'sum']);
const LIMITS = ['5', '10', '25', '50', '100'];

const isAggregation = (v: string): v is LogAggregation => (LOG_AGGREGATIONS as readonly string[]).includes(v);

/** The explorer query for one group: the current query plus a term per grouped field. */
function drillQuery(query: string, group: Record<string, string>): string {
  let out = query;
  for (const [field, value] of Object.entries(group)) {
    if (value === LOG_GROUP_MISSING) out = [out.trim(), `-${field}:*`].filter(Boolean).join(' ');
    else out = setSearchTerm(out, field, value, 'include');
  }
  return out;
}

const groupLabel = (s: LogSeries) => (Object.keys(s.group).length ? Object.values(s.group).join(' · ') : 'All logs');

export default function Analytics() {
  useDocumentTitle('Log analytics');
  const [q, setQ] = useQueryParam();
  const range = useTimeRange('1h');
  const href = useLogsHref();
  const navigate = useNavigate();
  const [aggParam, setAgg] = useParam('agg', 'count');
  const [field, setField] = useParam('field', '');
  const [byParam, setBy] = useParam('by', '');
  const [vizParam, setViz] = useParam('viz', 'timeseries');
  const [limit, setLimit] = useParam('limit', '10');
  const [picking, setPicking] = useState<'measure' | 'group' | null>(null);

  const agg: LogAggregation = isAggregation(aggParam) ? aggParam : 'count';
  const viz: Viz = vizParam === 'toplist' || vizParam === 'table' ? vizParam : 'timeseries';
  const by = useMemo(() => [...new Set(byParam.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 3), [byParam]);
  const needsField = agg !== 'count';
  const ready = !needsField || Boolean(field);

  const request: LogAggregateRequest = {
    query: q,
    from: range.from,
    to: range.to,
    step: viz === 'timeseries' ? range.step(90) : undefined,
    groupBy: by,
    measure: needsField ? { agg, field } : { agg: 'count' },
    limit: Number(limit) || 10,
  };
  const result = useLogAggregate(request, ready);
  const data = result.data;
  const series = data?.series ?? [];
  const measureLabel = needsField ? `${AGG_LABELS[agg]} ${field || '…'}` : AGG_LABELS.count;
  const additive = ADDITIVE.has(agg);
  const colorFor = (s: LogSeries, i: number) =>
    by.length === 1 && by[0] === 'status' ? statusMeta(Object.values(s.group)[0] ?? '').color : CHART_COLORS[i % CHART_COLORS.length]!;
  const drill = (s: LogSeries) => navigate(href('/logs', { q: drillQuery(q, s.group) }));
  const empty = data && (series.length === 0 || series.every((s) => !s.value));

  return (
    <div>
      <LogsHeader
        tab="analytics"
        actions={
          <>
            {ready && <CreateMonitorButton source="logs" query={q} measure={request.measure} groupBy={by} />}
            <TimeRangePicker value={range} />
          </>
        }
      >
        <SearchBar value={q} onSubmit={setQ} examples={LOG_SEARCH_EXAMPLES} placeholder="Filter the logs to aggregate, e.g. service:checkout" />
      </LogsHeader>

      <Card className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 text-xs">
        <div className="flex items-center gap-2">
          <span className="font-medium text-zinc-500">Measure</span>
          <Select
            inputSize="sm"
            className="w-40"
            value={agg}
            onChange={(e) => setAgg(e.target.value)}
            options={LOG_AGGREGATIONS.map((a) => ({ value: a, label: a === 'count' ? 'Count' : a === 'cardinality' ? 'Unique count' : AGG_LABELS[a].replace(/ of$/, '') }))}
            aria-label="Aggregation"
          />
          {needsField && (
            <button
              type="button"
              onClick={() => setPicking('measure')}
              className={clsx(
                'h-7 cursor-pointer rounded-md border px-2.5 font-mono text-xs transition-colors',
                field ? 'border-zinc-700 bg-zinc-800/70 text-zinc-100 hover:bg-zinc-700/70' : 'border-dashed border-accent-500/60 text-accent-200 hover:bg-accent-500/10',
              )}
            >
              {field || (agg === 'cardinality' ? 'of field…' : 'of numeric field…')}
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-0.5 font-medium text-zinc-500">Group by</span>
          {by.map((f) => (
            <span key={f} className="inline-flex h-7 items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800/70 pr-1 pl-2.5 font-mono text-zinc-100">
              {f}
              <button
                type="button"
                aria-label={`Remove ${f}`}
                onClick={() => setBy(by.filter((b) => b !== f).join(','))}
                className="cursor-pointer rounded p-0.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200"
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
          {by.length < 3 && (
            <button
              type="button"
              onClick={() => setPicking('group')}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-dashed border-zinc-700 px-2 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
            >
              <Plus className="size-3" /> {by.length ? 'Field' : 'Add field'}
            </button>
          )}
        </div>
        {by.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="font-medium text-zinc-500">Top</span>
            <Select inputSize="sm" className="w-20" value={limit} onChange={(e) => setLimit(e.target.value)} options={LIMITS.map((l) => ({ value: l, label: l }))} aria-label="Groups" />
          </div>
        )}
        <div className="ml-auto">
          <SegmentedControl<Viz>
            size="sm"
            value={viz}
            onChange={setViz}
            options={[
              { value: 'timeseries', label: 'Timeseries', icon: <ChartLine /> },
              { value: 'toplist', label: 'Top list', icon: <List /> },
              { value: 'table', label: 'Table', icon: <Table2 /> },
            ]}
          />
        </div>
      </Card>

      <Card>
        <div className="flex items-center gap-3 border-b border-zinc-800/70 px-4 py-2.5">
          <Sigma className="size-4 text-zinc-500" />
          <div className="min-w-0">
            <div className="truncate text-xs text-zinc-400">
              {measureLabel}
              {by.length > 0 && <span className="text-zinc-500"> by {by.join(', ')}</span>}
            </div>
            <div className="text-lg font-semibold text-zinc-50 tabular-nums">{ready && data ? formatMeasure(data.total) : '—'}</div>
          </div>
          {result.isFetching && <Spinner className="ml-1 size-3.5" />}
          {data && by.length > 0 && (
            <span className="ml-auto text-[11px] text-zinc-500">
              Top {series.length} group{series.length === 1 ? '' : 's'} by value · click one to see its logs
            </span>
          )}
        </div>
        <div className={clsx('p-4 transition-opacity', result.isPlaceholderData && 'opacity-60')}>
          {!ready ? (
            <EmptyState
              compact
              icon={<ChartColumnBig />}
              title="Choose a field to measure"
              description={agg === 'cardinality' ? 'Unique count needs a field, e.g. @usr.id or host.' : 'Statistics need a numeric attribute, e.g. @duration_ms or @http.status_code.'}
            />
          ) : result.error && !data ? (
            <ErrorState error={result.error} onRetry={() => void result.refetch()} />
          ) : !data ? (
            <div className="flex h-72 items-center justify-center">
              <Spinner />
            </div>
          ) : empty ? (
            <EmptyState compact icon={<ChartColumnBig />} title="No data" description="No logs in this time range match the query, or none of them has the measured field." />
          ) : viz === 'timeseries' ? (
            <>
              <TimeseriesChart
                series={series.map((s, i) => ({ key: JSON.stringify(s.group), label: groupLabel(s), color: colorFor(s, i), points: s.points }))}
                type={additive ? 'bars' : 'line'}
                stacked={additive}
                height={300}
                from={range.from}
                to={range.to}
                format={formatMeasure}
                onZoom={range.setAbsolute}
                legend="none"
              />
              {by.length > 0 && <GroupTable series={series} by={by} colorFor={colorFor} additive={additive} total={data.total} onOpen={drill} compact />}
            </>
          ) : viz === 'toplist' ? (
            <TopList series={series} colorFor={colorFor} onOpen={drill} />
          ) : (
            <GroupTable series={series} by={by} colorFor={colorFor} additive={additive} total={data.total} onOpen={drill} />
          )}
        </div>
      </Card>

      <FieldPickerModal
        open={picking !== null}
        onClose={() => setPicking(null)}
        title={picking === 'measure' ? 'Measure field' : 'Group by'}
        description={
          picking === 'measure'
            ? agg === 'cardinality'
              ? 'Count the distinct values of a field.'
              : 'Pick a numeric attribute to aggregate.'
            : 'Split the results by the values of a field (up to 3).'
        }
        from={range.from}
        to={range.to}
        exclude={picking === 'group' ? by : []}
        numeric={picking === 'measure' && agg !== 'cardinality'}
        onPick={(f) => (picking === 'measure' ? setField(f) : setBy([...by, f].join(',')))}
      />
    </div>
  );
}

function TopList({ series, colorFor, onOpen }: { series: LogSeries[]; colorFor: (s: LogSeries, i: number) => string; onOpen: (s: LogSeries) => void }) {
  const max = Math.max(...series.map((s) => Math.abs(s.value ?? 0)), 1e-9);
  return (
    <div className="space-y-1">
      {series.map((s, i) => (
        <button
          key={JSON.stringify(s.group)}
          type="button"
          onClick={() => onOpen(s)}
          className="group grid w-full cursor-pointer grid-cols-[minmax(8rem,18rem)_minmax(0,1fr)_5rem] items-center gap-3 rounded-md px-2 py-1.5 text-left text-xs hover:bg-zinc-800/50"
        >
          <span className="truncate font-mono text-zinc-200" title={groupLabel(s)}>
            {groupLabel(s)}
          </span>
          <span className="h-4 overflow-hidden rounded-sm bg-zinc-800/40">
            <span className="block h-full rounded-sm opacity-80 group-hover:opacity-100" style={{ width: `${(Math.abs(s.value ?? 0) / max) * 100}%`, background: colorFor(s, i) }} />
          </span>
          <span className="text-right font-semibold text-zinc-100 tabular-nums">{formatMeasure(s.value)}</span>
        </button>
      ))}
    </div>
  );
}

function GroupTable({
  series,
  by,
  colorFor,
  additive,
  total,
  onOpen,
  compact,
}: {
  series: LogSeries[];
  by: string[];
  colorFor: (s: LogSeries, i: number) => string;
  additive: boolean;
  total: number | null;
  onOpen: (s: LogSeries) => void;
  compact?: boolean;
}) {
  const fields = series[0] ? Object.keys(series[0].group) : by;
  return (
    <div className={clsx('overflow-x-auto', compact && 'mt-4 border-t border-zinc-800/70 pt-2')}>
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-zinc-800 text-[11px] text-zinc-500">
            {fields.length ? (
              fields.map((f) => (
                <th key={f} className="px-2 py-1.5 font-mono font-medium">
                  {f}
                </th>
              ))
            ) : (
              <th className="px-2 py-1.5 font-medium">Group</th>
            )}
            <th className="w-32 px-2 py-1.5 text-right font-medium">Value</th>
            {additive && <th className="w-40 px-2 py-1.5 font-medium">Share</th>}
          </tr>
        </thead>
        <tbody>
          {series.map((s, i) => {
            const share = additive && total ? ((s.value ?? 0) / total) * 100 : null;
            const values = Object.values(s.group);
            return (
              <TR key={JSON.stringify(s.group)} onClick={() => onOpen(s)}>
                {values.length ? (
                  values.map((v, j) => (
                    <td
                      key={j}
                      className={clsx(
                        'max-w-72 truncate px-2 py-1.5 font-mono',
                        v === LOG_GROUP_MISSING ? 'text-zinc-500 italic' : fields[j] === 'status' ? statusMeta(v).text : 'text-zinc-200',
                      )}
                    >
                      {j === 0 && <span className="mr-2 inline-block size-2 rounded-sm align-middle" style={{ background: colorFor(s, i) }} />}
                      {v}
                    </td>
                  ))
                ) : (
                  <td className="px-2 py-1.5 text-zinc-200">All logs</td>
                )}
                <td className="px-2 py-1.5 text-right font-semibold text-zinc-100 tabular-nums">{formatMeasure(s.value)}</td>
                {additive && (
                  <td className="px-2 py-1.5">
                    {share !== null && (
                      <span className="flex items-center gap-2">
                        <span className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-800">
                          <span className="block h-full rounded-full bg-accent-500/70" style={{ width: `${Math.min(100, share)}%` }} />
                        </span>
                        <span className="text-zinc-400 tabular-nums">{share.toFixed(1)}%</span>
                      </span>
                    )}
                  </td>
                )}
              </TR>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
