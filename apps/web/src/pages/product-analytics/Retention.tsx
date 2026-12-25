import { clsx } from 'clsx';
import { Repeat } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { EmptyState, ErrorState, LoadingState, SectionCard, Table, TD, TH, THead, TR } from '../../components/data';
import { AXIS_PROPS, CHART_COLORS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { NumberInput, SegmentedControl } from '../../components/form';
import { lineColor } from '../../lib/colors';
import { formatDate, formatNumber, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { analyticsApi, useAnalysis, type Breakdown, type EventMatcher, type PropFilter, type RangeKey, type RetentionResult } from './api';
import {
  BreakdownSelect,
  BuilderCard,
  CsvButton,
  EventSelect,
  FilterChips,
  Inline,
  PaHeader,
  RangeSelect,
  SaveAnalysisButton,
  SavedBadge,
  SegmentSelect,
  Took,
  pct,
  useAnalysisState,
} from './common';

type Period = 'day' | 'week' | 'month';

export interface RetentionState {
  startEvent: EventMatcher;
  returnEvent: EventMatcher;
  period: Period;
  periods: number | null;
  mode: 'first_time' | 'recurring';
  bounded: boolean;
  breakdown: Breakdown | null;
  range: RangeKey;
  filters: PropFilter[];
  segmentId: string | null;
}

const DEFAULTS: RetentionState = {
  startEvent: { event: '$any' },
  returnEvent: { event: '$any' },
  period: 'week',
  periods: null,
  mode: 'first_time',
  bounded: true,
  breakdown: null,
  range: '90d',
  filters: [],
  segmentId: null,
};

const PERIOD_NAME: Record<Period, string> = { day: 'Day', week: 'Week', month: 'Month' };

export default function Retention() {
  useDocumentTitle('Retention · Product analytics');
  const { state, setState, saved, setSavedId } = useAnalysisState<RetentionState>('retention', DEFAULTS);
  const ready = Boolean(state.startEvent.event && state.returnEvent.event);
  const result = useAnalysis('retention', analyticsApi.retention, { ...state, periods: state.periods ?? undefined }, ready);

  return (
    <div>
      <PaHeader
        tab="retention"
        actions={
          <>
            <SavedBadge saved={saved} />
            <SaveAnalysisButton kind="retention" query={state} saved={saved} onSaved={(s) => setSavedId(s.id)} />
          </>
        }
      />
      <div className="flex flex-col gap-4">
        <BuilderCard>
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-28 text-xs text-zinc-500">People who did</span>
            <EventSelect any value={state.startEvent.event} onChange={(event) => setState((s) => ({ ...s, startEvent: { ...s.startEvent, event } }))} label="Start event" />
            <FilterChips
              value={state.startEvent.filters}
              onChange={(filters) => setState((s) => ({ ...s, startEvent: { ...s.startEvent, filters } }))}
              event={state.startEvent.event}
              label="Where"
            />
            <SegmentedControl<RetentionState['mode']>
              size="sm"
              value={state.mode}
              onChange={(mode) => setState({ mode })}
              options={[
                { value: 'first_time', label: 'For the first time' },
                { value: 'recurring', label: 'Any time' },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="w-28 text-xs text-zinc-500">and came back to</span>
            <EventSelect any value={state.returnEvent.event} onChange={(event) => setState((s) => ({ ...s, returnEvent: { ...s.returnEvent, event } }))} label="Return event" />
            <FilterChips
              value={state.returnEvent.filters}
              onChange={(filters) => setState((s) => ({ ...s, returnEvent: { ...s.returnEvent, filters } }))}
              event={state.returnEvent.event}
              label="Where"
            />
            <SegmentedControl<'true' | 'false'>
              size="sm"
              value={state.bounded ? 'true' : 'false'}
              onChange={(v) => setState({ bounded: v === 'true' })}
              options={[
                { value: 'true', label: `In that ${state.period}` },
                { value: 'false', label: `In that ${state.period} or later` },
              ]}
            />
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800/70 pt-3">
            <Inline label="Period">
              <SegmentedControl<Period>
                size="sm"
                value={state.period}
                onChange={(period) => setState({ period, periods: null })}
                options={[
                  { value: 'day', label: 'Daily' },
                  { value: 'week', label: 'Weekly' },
                  { value: 'month', label: 'Monthly' },
                ]}
              />
            </Inline>
            <Inline label="Periods">
              <NumberInput inputSize="sm" className="w-20" min={1} max={60} value={state.periods} onChange={(periods) => setState({ periods })} placeholder="auto" />
            </Inline>
            <Inline label="Where">
              <FilterChips value={state.filters} onChange={(filters) => setState({ filters })} />
            </Inline>
            <Inline label="Users in">
              <SegmentSelect value={state.segmentId} onChange={(segmentId) => setState({ segmentId })} />
            </Inline>
            <Inline label="Breakdown">
              <BreakdownSelect value={state.breakdown} onChange={(breakdown) => setState({ breakdown })} event={state.startEvent.event} />
            </Inline>
          </div>
        </BuilderCard>

        {!ready ? (
          <EmptyState icon={<Repeat className="size-6" />} title="Choose the start and return events" />
        ) : result.error ? (
          <ErrorState error={result.error} onRetry={() => void result.refetch()} />
        ) : !result.data ? (
          <LoadingState />
        ) : (
          <div className={clsx('flex flex-col gap-4 transition-opacity', result.isFetching && 'opacity-60')}>
            <SectionCard
              title="Retention curve"
              description={<Took ms={result.data.tookMs} />}
              actions={
                <>
                  <RangeSelect value={state.range} onChange={(range) => setState({ range })} />
                  <CsvButton filename="retention" rows={() => retentionCsv(result.data!)} disabled={!result.data.cohorts.length} />
                </>
              }
            >
              {result.data.cohorts.length ? <RetentionCurve r={result.data} /> : <EmptyState compact title="Nobody did the start event in this range" />}
            </SectionCard>
            {result.data.cohorts.length > 0 && (
              <SectionCard title="Cohorts" description={`${PERIOD_NAME[result.data.period]} 0 is the ${result.data.period} people joined; blank cells have not finished yet.`} bodyClassName="p-0">
                <CohortTable r={result.data} />
              </SectionCard>
            )}
            {result.data.breakdowns.length > 0 && (
              <SectionCard title={`By ${state.breakdown?.key ?? 'breakdown'}`} bodyClassName="p-0">
                <BreakdownCurves r={result.data} />
              </SectionCard>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function periodLabel(period: Period, n: number) {
  return `${PERIOD_NAME[period]} ${n}`;
}

function RetentionCurve({ r }: { r: RetentionResult }) {
  const data = r.curve.map((v, n) => {
    const row: Record<string, number | string | null> = { label: periodLabel(r.period, n), all: v === null ? null : v * 100 };
    r.breakdowns.forEach((b, i) => (row[`b${i}`] = b.curve[n] === null || b.curve[n] === undefined ? null : b.curve[n]! * 100));
    return row;
  });
  return (
    <div className="h-64">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 6, right: 8, left: -12, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={12} />
          <YAxis {...AXIS_PROPS} width={44} domain={[0, 100]} tickFormatter={(v: number) => `${v}%`} />
          <Tooltip content={(p) => <ChartTooltip props={p} format={(v) => `${v.toFixed(1)}%`} title={(l) => String(l)} />} />
          <Line dataKey="all" name="All users" stroke={CHART_COLORS[0]} strokeWidth={2} dot={{ r: 2.5 }} connectNulls={false} isAnimationActive={false} />
          {r.breakdowns.map((b, i) => (
            <Line
              key={b.value}
              dataKey={`b${i}`}
              name={b.value}
              stroke={lineColor(CHART_COLORS[(i + 1) % CHART_COLORS.length]!)}
              strokeWidth={1.5}
              strokeDasharray="4 3"
              dot={false}
              isAnimationActive={false}
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Heat cell: deeper accent for higher retention. */
function HeatCell({ value, size }: { value: number | null | undefined; size: number }) {
  if (value === null || value === undefined) return <TD className="bg-zinc-950/20" />;
  const share = size ? value / size : 0;
  return (
    <TD
      className="tabular text-center text-xs"
      style={{ background: `rgba(129, 140, 248, ${0.06 + share * 0.6})`, color: share > 0.45 ? 'var(--color-zinc-50)' : 'var(--color-zinc-300)' }}
      title={`${formatNumber(value)} of ${pluralize(size, 'person', 'people')}`}
    >
      {pct(share, share >= 0.1 || share === 0 ? 0 : 1)}
    </TD>
  );
}

function CohortTable({ r }: { r: RetentionResult }) {
  const periods = Array.from({ length: r.periods + 1 }, (_, n) => n);
  const total = r.cohorts.reduce((a, c) => a + c.size, 0);
  const fmt = (ms: number) => (r.period === 'month' ? new Date(ms).toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' }) : formatDate(ms));
  return (
    <Table>
      <THead>
        <TH>Cohort</TH>
        <TH className="text-right">People</TH>
        {periods.map((n) => (
          <TH key={n} className="text-center">
            {n === 0 ? `${PERIOD_NAME[r.period]} 0` : n}
          </TH>
        ))}
      </THead>
      <tbody>
        <TR className="bg-zinc-900/60">
          <TD className="font-medium text-zinc-100">All cohorts</TD>
          <TD className="tabular text-right font-medium text-zinc-100">{formatNumber(total)}</TD>
          {r.curve.map((v, n) => (
            <HeatCell key={n} value={v === null ? null : v * 1000} size={1000} />
          ))}
        </TR>
        {r.cohorts.map((c) => (
          <TR key={c.start}>
            <TD className="whitespace-nowrap text-zinc-300">{fmt(c.start)}</TD>
            <TD className="tabular text-right text-zinc-300">{formatNumber(c.size)}</TD>
            {periods.map((n) => (
              <HeatCell key={n} value={c.size ? c.values[n] : null} size={c.size} />
            ))}
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function BreakdownCurves({ r }: { r: RetentionResult }) {
  const periods = Array.from({ length: r.periods + 1 }, (_, n) => n);
  return (
    <Table>
      <THead>
        <TH>Value</TH>
        <TH className="text-right">People</TH>
        {periods.map((n) => (
          <TH key={n} className="text-center">
            {n === 0 ? `${PERIOD_NAME[r.period]} 0` : n}
          </TH>
        ))}
      </THead>
      <tbody>
        {r.breakdowns.map((b) => (
          <TR key={b.value}>
            <TD className="font-medium text-zinc-200">{b.value}</TD>
            <TD className="tabular text-right text-zinc-300">{formatNumber(b.size)}</TD>
            {periods.map((n) => (
              <HeatCell key={n} value={b.curve[n] === null || b.curve[n] === undefined ? null : b.curve[n]! * 1000} size={1000} />
            ))}
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function retentionCsv(r: RetentionResult) {
  const periods = Array.from({ length: r.periods + 1 }, (_, n) => `${r.period}_${n}`);
  return [
    ['cohort_start', 'people', ...periods],
    ...r.cohorts.map((c) => [new Date(c.start).toISOString(), c.size, ...c.values.map((v) => v ?? '')]),
  ];
}
