import { clsx } from 'clsx';
import { BellRing, ChartArea, ChartColumn, ChartLine, Hash, Plus, Sigma, Table2, Trash2 } from 'lucide-react';
import { useMemo } from 'react';
import { EmptyState, ErrorState, LoadingState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { Checkbox, Input, Select, SegmentedControl } from '../../components/form';
import { TimeseriesChart, type TimeseriesSeries } from '../../components/timeseries';
import { Button, ButtonLink, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatNumber } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import {
  analyticsApi,
  useAnalysis,
  usePropDefs,
  type Breakdown,
  type InsightMath,
  type InsightResult,
  type InsightSeries,
  type Interval,
  type PropFilter,
  type RangeKey,
} from './api';
import {
  BreakdownSelect,
  BuilderCard,
  CsvButton,
  EventSelect,
  FilterChips,
  Inline,
  PaHeader,
  RangeSelect,
  SERIES_LETTERS,
  SaveAnalysisButton,
  SavedBadge,
  SegmentSelect,
  Took,
  analysisHref,
  chartMarkers,
  eventLabel,
  pct,
  propLabel,
  useAnalysisState,
} from './common';

type Display = 'line' | 'bar' | 'area' | 'table' | 'number';

export interface InsightState {
  series: InsightSeries[];
  range: RangeKey;
  interval: Interval | null;
  breakdown: Breakdown | null;
  formula: string;
  compare: boolean;
  display: Display;
  filters: PropFilter[];
  segmentId: string | null;
}

const DEFAULTS: InsightState = {
  series: [{ event: '$pageview', math: 'total' }],
  range: '30d',
  interval: null,
  breakdown: null,
  formula: '',
  compare: false,
  display: 'line',
  filters: [],
  segmentId: null,
};

export const MATHS: Array<{ value: InsightMath; label: string; property?: boolean }> = [
  { value: 'total', label: 'Total events' },
  { value: 'uniques', label: 'Unique users' },
  { value: 'per_user', label: 'Events per user' },
  { value: 'sum', label: 'Sum of property', property: true },
  { value: 'avg', label: 'Average of property', property: true },
  { value: 'min', label: 'Minimum of property', property: true },
  { value: 'max', label: 'Maximum of property', property: true },
  { value: 'p50', label: 'Median of property', property: true },
  { value: 'p90', label: '90th percentile of property', property: true },
];
const NEEDS_PROPERTY = new Set(MATHS.filter((m) => m.property).map((m) => m.value));

const INTERVALS: Array<{ value: string; label: string }> = [
  { value: '', label: 'Auto' },
  { value: 'hour', label: 'Hourly' },
  { value: 'day', label: 'Daily' },
  { value: 'week', label: 'Weekly' },
  { value: 'month', label: 'Monthly' },
];

export default function Insights() {
  useDocumentTitle('Insights · Product analytics');
  const { state, setState, saved, setSavedId } = useAnalysisState<InsightState>('insight', DEFAULTS);
  const ready = state.series.every((s) => s.event && (!NEEDS_PROPERTY.has(s.math ?? 'total') || s.property));
  const body = useMemo(() => ({ ...state, formula: state.formula.trim() || null, interval: state.interval ?? undefined }), [state]);
  const result = useAnalysis('insight', analyticsApi.insight, body, ready);
  const canWrite = useCan('responder');
  const setSeries = (i: number, patch: Partial<InsightSeries>) => setState((s) => ({ ...s, series: s.series.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));

  return (
    <div>
      <PaHeader
        tab="insights"
        actions={
          <>
            <SavedBadge saved={saved} />
            {canWrite && (
              <ButtonLink
                size="sm"
                variant="ghost"
                icon={<BellRing />}
                to={`/product-analytics/monitors/new?q=${encodeURIComponent(
                  JSON.stringify({ kind: 'insight', series: state.series[0], filters: state.filters, segmentId: state.segmentId }),
                )}`}
              >
                Monitor
              </ButtonLink>
            )}
            <SaveAnalysisButton kind="insight" query={state} saved={saved} onSaved={(s) => setSavedId(s.id)} />
          </>
        }
      />
      <div className="flex flex-col gap-4">
        <BuilderCard>
          <div className="flex flex-col gap-2">
            {state.series.map((s, i) => (
              <SeriesRow
                key={i}
                index={i}
                series={s}
                onChange={(patch) => setSeries(i, patch)}
                onRemove={state.series.length > 1 ? () => setState((st) => ({ ...st, series: st.series.filter((_, j) => j !== i) })) : undefined}
              />
            ))}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="xs"
                variant="ghost"
                icon={<Plus />}
                disabled={state.series.length >= 10}
                onClick={() => setState((s) => ({ ...s, series: [...s.series, { event: s.series[s.series.length - 1]?.event ?? '$pageview', math: 'uniques' }] }))}
              >
                Add series
              </Button>
              {state.series.length > 1 && (
                <Inline label="Formula">
                  <Input
                    inputSize="sm"
                    mono
                    className="w-48"
                    placeholder="B / A * 100"
                    value={state.formula}
                    onChange={(e) => setState({ formula: e.target.value })}
                    aria-label="Formula"
                  />
                </Inline>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800/70 pt-3">
            <Inline label="Where">
              <FilterChips value={state.filters} onChange={(filters) => setState({ filters })} />
            </Inline>
            <Inline label="Users in">
              <SegmentSelect value={state.segmentId} onChange={(segmentId) => setState({ segmentId })} />
            </Inline>
            <Inline label="Breakdown">
              <BreakdownSelect value={state.breakdown} onChange={(breakdown) => setState({ breakdown })} event={state.series[0]?.event} />
            </Inline>
          </div>
        </BuilderCard>

        <SectionCard
          title={state.series.map((s, i) => `${SERIES_LETTERS[i]}: ${s.label || eventLabel(s.event)}`).join(' · ')}
          description={<Took ms={result.data?.tookMs} />}
          actions={
            <>
              <RangeSelect value={state.range} onChange={(range) => setState({ range })} />
              <Select
                aria-label="Interval"
                inputSize="sm"
                className="w-28"
                value={state.interval ?? ''}
                onChange={(e) => setState({ interval: (e.target.value || null) as Interval | null })}
                options={INTERVALS}
              />
              <Checkbox checked={state.compare} onChange={(compare) => setState({ compare })} label="Compare" />
              <SegmentedControl<Display>
                size="sm"
                value={state.display}
                onChange={(display) => setState({ display })}
                options={[
                  { value: 'line', label: <ChartLine className="size-3.5" aria-label="Line" /> },
                  { value: 'area', label: <ChartArea className="size-3.5" aria-label="Area" /> },
                  { value: 'bar', label: <ChartColumn className="size-3.5" aria-label="Bars" /> },
                  { value: 'number', label: <Hash className="size-3.5" aria-label="Number" /> },
                  { value: 'table', label: <Table2 className="size-3.5" aria-label="Table" /> },
                ]}
              />
              <CsvButton filename="insight" disabled={!result.data} rows={() => csvRows(result.data!)} />
            </>
          }
        >
          {!ready ? (
            <EmptyState compact icon={<Sigma className="size-5" />} title="Pick a numeric property" description="Sums, averages and percentiles need a property to measure." />
          ) : result.error ? (
            <ErrorState error={result.error} onRetry={() => void result.refetch()} />
          ) : !result.data ? (
            <LoadingState />
          ) : (
            <div className={clsx('flex flex-col gap-4 transition-opacity', result.isFetching && 'opacity-60')}>
              <InsightView result={result.data} display={state.display} hasFormula={Boolean(body.formula)} />
              <TotalsTable result={result.data} compare={state.compare} />
            </div>
          )}
        </SectionCard>
      </div>
    </div>
  );
}

function SeriesRow({
  index,
  series,
  onChange,
  onRemove,
}: {
  index: number;
  series: InsightSeries;
  onChange: (patch: Partial<InsightSeries>) => void;
  onRemove?: () => void;
}) {
  const math = series.math ?? 'total';
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800/70 bg-zinc-950/30 px-2.5 py-2">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-accent-500/15 text-xs font-semibold text-accent-200">{SERIES_LETTERS[index]}</span>
      <EventSelect value={series.event} any onChange={(event) => onChange({ event })} />
      <Select
        aria-label="Measure"
        inputSize="sm"
        className="w-48"
        value={math}
        onChange={(e) => onChange({ math: e.target.value as InsightMath })}
        options={MATHS.map((m) => ({ value: m.value, label: m.label }))}
      />
      {NEEDS_PROPERTY.has(math) && <NumericPropertySelect event={series.event} value={series.property ?? ''} onChange={(property) => onChange({ property: property || undefined })} />}
      <FilterChips value={series.filters} onChange={(filters) => onChange({ filters })} event={series.event} label="Where" />
      <Input
        inputSize="sm"
        className="ml-auto w-40"
        placeholder="Label (optional)"
        value={series.label ?? ''}
        onChange={(e) => onChange({ label: e.target.value || undefined })}
        aria-label={`Series ${SERIES_LETTERS[index]} label`}
      />
      {onRemove && (
        <IconButton label="Remove series" size="sm" onClick={onRemove}>
          <Trash2 />
        </IconButton>
      )}
    </div>
  );
}

export function NumericPropertySelect({ event, value, onChange }: { event: string; value: string; onChange: (v: string) => void }) {
  const props = usePropDefs('event', event && event !== '$any' ? event : undefined);
  const keys = useMemo(() => {
    const list = (props.data?.properties ?? []).filter((p) => p.type === 'number').map((p) => p.key);
    if (value && !list.includes(value)) list.push(value);
    return [...new Set(list)].sort();
  }, [props.data, value]);
  return (
    <Select
      aria-label="Property"
      inputSize="sm"
      className="w-40"
      value={value}
      placeholder="Numeric property…"
      onChange={(e) => onChange(e.target.value)}
      options={keys.map((k) => ({ value: k, label: propLabel(k) }))}
    />
  );
}

const fmtValue = (v: number) => (Math.abs(v) >= 1000 || Number.isInteger(v) ? formatNumber(Math.round(v * 100) / 100) : String(Math.round(v * 100) / 100));

function InsightView({ result, display, hasFormula }: { result: InsightResult; display: Display; hasFormula: boolean }) {
  const shown = hasFormula ? result.series.filter((s) => s.seriesIndex === -1) : result.series;
  const series = useMemo<TimeseriesSeries[]>(() => {
    const out: TimeseriesSeries[] = shown.map((s) => ({ key: s.key, label: s.label, points: result.buckets.map((b, j) => [b, s.values[j] ?? 0]) }));
    for (const s of shown)
      if (s.compare) out.push({ key: `${s.key}:prev`, label: `${s.label} (previous period)`, points: result.buckets.map((b, j) => [b, s.compare![j] ?? 0]), color: '#52525b' });
    return out;
  }, [result, shown]);
  const markers = useMemo(
    () => chartMarkers(result.markers, result.buckets[0], result.buckets[result.buckets.length - 1]),
    [result.markers, result.buckets],
  );
  if (!shown.length) return <EmptyState compact title="No matching events" description="Nothing matched this query in the selected range." />;
  if (display === 'number')
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {shown.slice(0, 12).map((s) => {
          const change = s.compareTotal ? (s.total - s.compareTotal) / s.compareTotal : null;
          return (
            <div key={s.key} className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 p-4">
              <div className="truncate text-xs text-zinc-500">{s.label}</div>
              <div className="tabular mt-1 text-3xl font-semibold text-zinc-50">{fmtValue(s.total)}</div>
              {change !== null && (
                <div className={clsx('mt-1 text-xs', change >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
                  {change >= 0 ? '+' : '−'}
                  {pct(Math.abs(change))} vs previous period
                </div>
              )}
            </div>
          );
        })}
      </div>
    );
  if (display === 'table')
    return (
      <Table className="max-h-96 overflow-y-auto rounded-lg border border-zinc-800/70">
        <THead>
          <TH>Time</TH>
          {shown.map((s) => (
            <TH key={s.key} className="text-right">
              {s.label}
            </TH>
          ))}
        </THead>
        <tbody>
          {result.buckets.map((b, j) => (
            <TR key={b}>
              <TD className="tabular text-zinc-400">{formatDateTime(b, result.interval === 'hour' ? {} : { hour: undefined, minute: undefined, second: undefined })}</TD>
              {shown.map((s) => (
                <TD key={s.key} className="tabular text-right">
                  {fmtValue(s.values[j] ?? 0)}
                </TD>
              ))}
            </TR>
          ))}
        </tbody>
      </Table>
    );
  return (
    <TimeseriesChart
      type={display === 'bar' ? 'bars' : display}
      height={300}
      series={series}
      markers={markers}
      from={result.buckets[0]}
      to={result.buckets[result.buckets.length - 1]}
      format={(v) => fmtValue(v)}
      legend="always"
    />
  );
}

function TotalsTable({ result, compare }: { result: InsightResult; compare: boolean }) {
  return (
    <Table className="rounded-lg border border-zinc-800/70">
      <THead>
        <TH>Series</TH>
        <TH className="text-right">Total</TH>
        {compare && <TH className="text-right">Previous period</TH>}
        {compare && <TH className="text-right">Change</TH>}
      </THead>
      <tbody>
        {result.series.map((s) => {
          const change = compare && s.compareTotal ? (s.total - s.compareTotal) / s.compareTotal : null;
          return (
            <TR key={s.key}>
              <TD className="max-w-md truncate text-zinc-200">
                {s.seriesIndex >= 0 && <span className="mr-2 text-xs font-semibold text-accent-300">{SERIES_LETTERS[s.seriesIndex]}</span>}
                {s.label}
              </TD>
              <TD className="tabular text-right font-medium text-zinc-100">{fmtValue(s.total)}</TD>
              {compare && <TD className="tabular text-right text-zinc-400">{s.compareTotal === undefined ? '—' : fmtValue(s.compareTotal)}</TD>}
              {compare && (
                <TD className={clsx('tabular text-right', change === null ? 'text-zinc-500' : change >= 0 ? 'text-emerald-400' : 'text-rose-400')}>
                  {change === null ? '—' : `${change >= 0 ? '+' : '−'}${pct(Math.abs(change))}`}
                </TD>
              )}
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

function csvRows(r: InsightResult) {
  return [
    ['time', ...r.series.map((s) => s.label)],
    ...r.buckets.map((b, j) => [new Date(b).toISOString(), ...r.series.map((s) => s.values[j] ?? 0)]),
  ];
}

/** Link to an insight for one event (used by other pages). */
export const insightHref = (event: string, extra: Partial<InsightState> = {}) => analysisHref('insights', { series: [{ event, math: 'total' }], ...extra });
