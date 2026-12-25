import { useQuery } from '@tanstack/react-query';
import { clsx } from 'clsx';
import { ArrowDown, BellRing, Clock, Lightbulb, MonitorPlay, Plus, Trash2, Users, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { EmptyState, ErrorState, LoadingState, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { AXIS_PROPS, BAR_CURSOR, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { Input, Select, SegmentedControl } from '../../components/form';
import { Drawer } from '../../components/overlay';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatDateTime, formatNumber, relativeTime, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import {
  analyticsApi,
  useAnalysis,
  type Breakdown,
  type DropFactor,
  type EventMatcher,
  type FunnelOrder,
  type FunnelPerson,
  type FunnelResult,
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
  SaveAnalysisButton,
  SavedBadge,
  SegmentSelect,
  Took,
  WINDOW_OPTIONS,
  chartMarkers,
  eventLabel,
  paHref,
  pct,
  personName,
  rumSessionHref,
  shortDuration,
  useAnalysisState,
  userHref,
} from './common';

export interface FunnelState {
  steps: EventMatcher[];
  range: RangeKey;
  windowMinutes: number;
  order: FunnelOrder;
  breakdown: Breakdown | null;
  filters: PropFilter[];
  segmentId: string | null;
}

const DEFAULTS: FunnelState = {
  steps: [{ event: '' }, { event: '' }],
  range: '30d',
  windowMinutes: 1440,
  order: 'ordered',
  breakdown: null,
  filters: [],
  segmentId: null,
};

const ORDERS: Array<{ value: FunnelOrder; label: string }> = [
  { value: 'ordered', label: 'In order' },
  { value: 'strict', label: 'Strict order' },
  { value: 'any', label: 'Any order' },
];

type ResultTab = 'trend' | 'time' | 'breakdown';
/** A window dragged out on the conversion trend, to explain a dip rather than the whole range. */
type Focus = { from: number; to: number };
type WhySelection = { step: number; focus: Focus | null };
type StepFall = { step: number; window: number; overall: number };

export default function Funnels() {
  useDocumentTitle('Funnels · Product analytics');
  const { state, setState, saved, setSavedId } = useAnalysisState<FunnelState>('funnel', DEFAULTS);
  const ready = state.steps.length >= 2 && state.steps.every((s) => s.event);
  const result = useAnalysis('funnel', analyticsApi.funnel, state, ready);
  const [why, setWhy] = useState<WhySelection | null>(null);
  const [focus, setFocus] = useState<Focus | null>(null);
  const focusBody = useMemo(() => (focus ? { ...state, from: Math.floor(focus.from), to: Math.ceil(focus.to) } : null), [state, focus]);
  const focused = useQuery({
    queryKey: ['analytics', 'funnel', focusBody],
    queryFn: () => analyticsApi.funnel(focusBody),
    enabled: ready && focusBody !== null,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [persons, setPersons] = useState<{ step: number; status: 'converted' | 'dropped' | 'reached'; breakdownValue?: string } | null>(null);
  const [tab, setTab] = useState<ResultTab>('trend');
  const canWrite = useCan('responder');
  const setStep = (i: number, patch: Partial<EventMatcher>) => setState((s) => ({ ...s, steps: s.steps.map((x, j) => (j === i ? { ...x, ...patch } : x)) }));

  return (
    <div>
      <PaHeader
        tab="funnels"
        actions={
          <>
            <SavedBadge saved={saved} />
            {canWrite && (
              <ButtonLink
                size="sm"
                variant="ghost"
                icon={<BellRing />}
                to={`${paHref('monitors/new')}?q=${encodeURIComponent(
                  JSON.stringify({ kind: 'funnel', steps: state.steps, windowMinutes: state.windowMinutes, order: state.order, filters: state.filters, segmentId: state.segmentId }),
                )}`}
              >
                Monitor
              </ButtonLink>
            )}
            <SaveAnalysisButton kind="funnel" query={state} saved={saved} onSaved={(s) => setSavedId(s.id)} />
          </>
        }
      />
      <div className="flex flex-col gap-4">
        <BuilderCard>
          <div className="flex flex-col gap-1.5">
            {state.steps.map((s, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800/70 bg-zinc-950/30 px-2.5 py-2">
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-500/15 text-xs font-semibold text-accent-200">{i + 1}</span>
                <EventSelect value={s.event} placeholder="Choose an event…" onChange={(event) => setStep(i, { event })} label={`Step ${i + 1} event`} />
                <FilterChips value={s.filters} onChange={(filters) => setStep(i, { filters })} event={s.event} label="Where" />
                <Input
                  inputSize="sm"
                  className="ml-auto w-40"
                  placeholder="Label (optional)"
                  value={s.label ?? ''}
                  onChange={(e) => setStep(i, { label: e.target.value || undefined })}
                  aria-label={`Step ${i + 1} label`}
                />
                <IconButton
                  label="Remove step"
                  size="sm"
                  disabled={state.steps.length <= 2}
                  onClick={() => setState((st) => ({ ...st, steps: st.steps.filter((_, j) => j !== i) }))}
                >
                  <Trash2 />
                </IconButton>
              </div>
            ))}
            <div>
              <Button
                size="xs"
                variant="ghost"
                icon={<Plus />}
                disabled={state.steps.length >= 20}
                onClick={() => setState((s) => ({ ...s, steps: [...s.steps, { event: '' }] }))}
              >
                Add step
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800/70 pt-3">
            <Inline label="Converted within">
              <Select
                aria-label="Conversion window"
                inputSize="sm"
                className="w-32"
                value={String(state.windowMinutes)}
                onChange={(e) => setState({ windowMinutes: Number(e.target.value) })}
                options={WINDOW_OPTIONS}
              />
            </Inline>
            <Inline label="Order">
              <SegmentedControl<FunnelOrder> size="sm" value={state.order} onChange={(order) => setState({ order })} options={ORDERS} />
            </Inline>
            <Inline label="Where">
              <FilterChips value={state.filters} onChange={(filters) => setState({ filters })} />
            </Inline>
            <Inline label="Users in">
              <SegmentSelect value={state.segmentId} onChange={(segmentId) => setState({ segmentId })} />
            </Inline>
            <Inline label="Breakdown">
              <BreakdownSelect value={state.breakdown} onChange={(breakdown) => setState({ breakdown })} event={state.steps[0]?.event} />
            </Inline>
          </div>
        </BuilderCard>

        {!ready ? (
          <EmptyState icon={<Users className="size-6" />} title="Choose the steps of the funnel" description="Pick at least two events, such as checkout_started then order_completed." />
        ) : result.error ? (
          <ErrorState error={result.error} onRetry={() => void result.refetch()} />
        ) : !result.data ? (
          <LoadingState />
        ) : (
          <div className={clsx('flex flex-col gap-4 transition-opacity', result.isFetching && 'opacity-60')}>
            <SectionCard
              title="Conversion"
              description={<Took ms={result.data.tookMs} />}
              actions={
                <>
                  <RangeSelect
                    value={state.range}
                    onChange={(range) => {
                      setState({ range });
                      setFocus(null);
                    }}
                  />
                  <CsvButton filename="funnel" rows={() => funnelCsv(result.data!)} />
                </>
              }
            >
              <FunnelSummary r={result.data} />
              <FunnelBars r={result.data} onWhy={(step) => setWhy({ step, focus: null })} onPersons={(step, status) => setPersons({ step, status })} />
            </SectionCard>
            <SectionCard
              title={tab === 'trend' ? 'Conversion over time' : tab === 'time' ? 'Time to convert' : 'Conversion by breakdown'}
              actions={
                <SegmentedControl<ResultTab>
                  size="sm"
                  value={tab}
                  onChange={setTab}
                  options={[
                    { value: 'trend', label: 'Over time' },
                    { value: 'time', label: 'Time to convert' },
                    { value: 'breakdown', label: 'Breakdown', count: result.data.breakdowns.length || undefined },
                  ]}
                />
              }
            >
              {tab === 'trend' && (
                <ConversionTrend
                  r={result.data}
                  focus={focus}
                  fall={focused.data ? fallingStep(focused.data, result.data) : null}
                  onFocus={setFocus}
                  onWhy={(f, step) => setWhy({ step, focus: f })}
                />
              )}
              {tab === 'time' && <TimeToConvert r={result.data} />}
              {tab === 'breakdown' && (
                <BreakdownTable r={result.data} breakdown={state.breakdown} onPersons={(value) => setPersons({ step: 0, status: 'reached', breakdownValue: value })} />
              )}
            </SectionCard>
          </div>
        )}
      </div>
      <WhyDrawer query={state} selection={why} onClose={() => setWhy(null)} />
      <PersonsDrawer query={state} selection={persons} steps={result.data?.steps.map((s) => s.label) ?? []} onClose={() => setPersons(null)} />
    </div>
  );
}

function FunnelSummary({ r }: { r: FunnelResult }) {
  const last = r.steps[r.steps.length - 1];
  return (
    <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Stat label="Overall conversion" value={pct(last?.overall ?? 0)} tone="accent" sub={`${formatNumber(last?.count ?? 0)} of ${pluralize(r.steps[0]?.count ?? 0, 'person', 'people')}`} />
      <Stat label="People entered" value={formatNumber(r.people)} icon={<Users />} />
      <Stat label="Median time to convert" value={shortDuration(r.timeToConvert.medianMs)} icon={<Clock />} />
      <Stat label="90th percentile" value={shortDuration(r.timeToConvert.p90Ms)} icon={<Clock />} />
    </div>
  );
}

function FunnelBars({ r, onWhy, onPersons }: { r: FunnelResult; onWhy: (step: number) => void; onPersons: (step: number, status: 'converted' | 'dropped') => void }) {
  const top = Math.max(r.steps[0]?.count ?? 0, 1);
  return (
    <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${r.steps.length}, minmax(0, 1fr))` }}>
      {r.steps.map((s, i) => {
        const prevShare = i === 0 ? 1 : (r.steps[i - 1]!.count ?? 0) / top;
        const share = s.count / top;
        const next = r.steps[i + 1];
        return (
          <div key={i} className="flex min-w-0 flex-col gap-2">
            <div className="min-w-0">
              <div className="truncate text-[13px] font-medium text-zinc-100" title={s.label}>
                <span className="mr-1.5 text-zinc-500">{i + 1}.</span>
                {s.label || eventLabel(s.event)}
              </div>
              <div className="tabular text-xs text-zinc-500">
                {pluralize(s.count, 'person', 'people')} · {pct(s.overall)}
              </div>
            </div>
            <div className="relative h-52 overflow-hidden rounded-md bg-zinc-950/60">
              <div
                className="absolute inset-x-0 bottom-0 bg-[repeating-linear-gradient(135deg,rgba(244,63,94,0.18)_0_6px,transparent_6px_12px)]"
                style={{ height: `${prevShare * 100}%` }}
                title={i ? `${formatNumber(r.steps[i - 1]!.count - s.count)} dropped before this step` : undefined}
              />
              <button
                type="button"
                onClick={() => onPersons(i, 'converted')}
                className="absolute inset-x-0 bottom-0 bg-accent-500/70 transition-colors hover:bg-accent-400/80"
                style={{ height: `${Math.max(share * 100, s.count ? 1 : 0)}%` }}
                aria-label={`People who reached step ${i + 1}`}
              />
              <span className="tabular pointer-events-none absolute top-2 left-2 text-lg font-semibold text-zinc-50 drop-shadow">{pct(s.overall)}</span>
            </div>
            {next ? (
              <div className="flex flex-col gap-1 rounded-md border border-zinc-800/70 bg-zinc-950/30 px-2 py-1.5 text-xs">
                <div className="flex flex-wrap items-center gap-1 text-zinc-400">
                  <ArrowDown className="size-3 text-zinc-500" />
                  <span className="tabular font-medium text-zinc-200">{pct(next.conversion)}</span> continue
                  {next.medianMsFromPrev !== null && (
                    <span className="tabular ml-auto flex items-center gap-1 whitespace-nowrap text-zinc-500" title="Median time from the previous step">
                      <Clock className="size-3" />
                      {shortDuration(next.medianMsFromPrev)}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <button type="button" className="text-rose-300 hover:underline" onClick={() => onPersons(i, 'dropped')}>
                    {formatNumber(s.dropped)} dropped
                  </button>
                  {s.dropped > 0 && (
                    <Button size="xs" variant="subtle" className="ml-auto" icon={<Lightbulb />} onClick={() => onWhy(i)}>
                      Why?
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="rounded-md border border-emerald-500/20 bg-emerald-500/5 px-2 py-1.5 text-xs text-emerald-300">
                {formatNumber(s.count)} converted
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The step most people stopped at over the whole range. */
function mostDroppedStep(r: FunnelResult) {
  let best = 0;
  for (let i = 1; i < r.steps.length - 1; i++) if (r.steps[i]!.dropped > r.steps[best]!.dropped) best = i;
  return best;
}

/** The step whose conversion to the next fell the most in a window, compared with the whole range. */
function fallingStep(win: FunnelResult, all: FunnelResult): StepFall | null {
  let out: StepFall | null = null;
  let worst = 0;
  for (let k = 0; k < Math.min(win.steps.length, all.steps.length) - 1; k++) {
    const entered = win.steps[k]!.count;
    if (!entered || !all.steps[k]!.count) continue;
    const inWindow = win.steps[k + 1]!.conversion;
    const overall = all.steps[k + 1]!.conversion;
    // People who would have continued at the usual rate, so a fall on a busy step outranks noise on a quiet one.
    const lost = (overall - inWindow) * entered;
    if (lost > worst) {
      worst = lost;
      out = { step: k, window: inWindow, overall };
    }
  }
  return out;
}

const stepName = (s: FunnelResult['steps'][number] | undefined) => (s ? s.label || eventLabel(s.event) : '');

function ConversionTrend({
  r,
  focus,
  fall,
  onFocus,
  onWhy,
}: {
  r: FunnelResult;
  focus: Focus | null;
  fall: StepFall | null;
  onFocus: (f: Focus | null) => void;
  onWhy: (f: Focus, step: number) => void;
}) {
  const t = r.overTime;
  if (!t.buckets.length) return <EmptyState compact title="No data" />;
  // Dragging selects bucket starts; the window runs to the end of the last bucket.
  const step = t.buckets.length > 1 ? t.buckets[1]! - t.buckets[0]! : 0;
  const inFocus = focus ? t.buckets.map((b, j) => [b, j] as const).filter(([b]) => b >= focus.from && b < focus.to) : [];
  const entered = inFocus.reduce((n, [, j]) => n + (t.entered[j] ?? 0), 0);
  const converted = inFocus.reduce((n, [, j]) => n + (t.converted[j] ?? 0), 0);
  const first = r.steps[0]?.count ?? 0;
  const overall = first ? (r.steps[r.steps.length - 1]?.count ?? 0) / first : 0;
  return (
    <div className="flex flex-col gap-4">
      {focus ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-[13px] text-zinc-200">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span>
              <span className="font-medium">
                {formatDateTime(focus.from)} – {formatDateTime(focus.to)}
              </span>
              {': '}
              {entered ? (
                <>
                  <span className="tabular font-semibold">{pct(converted / entered)}</span> converted ({formatNumber(converted)} of {formatNumber(entered)}) vs{' '}
                  {pct(overall)} over the whole range
                </>
              ) : (
                'nobody entered the funnel in this window'
              )}
            </span>
            {entered > 0 && fall && (
              <span className="text-xs text-zinc-400">
                Biggest fall: <span className="text-zinc-200">{stepName(r.steps[fall.step])}</span> →{' '}
                <span className="text-zinc-200">{stepName(r.steps[fall.step + 1])}</span>, <span className="tabular">{pct(fall.window)}</span> continued vs{' '}
                <span className="tabular">{pct(fall.overall)}</span>
              </span>
            )}
          </span>
          <span className="ml-auto flex items-center gap-1.5">
            <Button size="xs" variant="subtle" icon={<Lightbulb />} onClick={() => onWhy(focus, fall?.step ?? mostDroppedStep(r))} disabled={!entered}>
              Why did they drop here?
            </Button>
            <IconButton label="Clear selection" size="sm" onClick={() => onFocus(null)}>
              <X />
            </IconButton>
          </span>
        </div>
      ) : (
        <p className="-mb-2 text-xs text-zinc-500">Drag across the chart to select a dip and explain the drop-offs in that window.</p>
      )}
      <TimeseriesChart
        height={240}
        format={(v) => `${Number(v.toFixed(1))}%`}
        from={t.buckets[0]}
        to={t.buckets[t.buckets.length - 1]}
        onZoom={(from, to) => onFocus({ from, to: Math.min(to + step, Date.now()) })}
        markers={[
          ...chartMarkers(r.markers, t.buckets[0], t.buckets[t.buckets.length - 1]),
          ...(focus
            ? [
                { at: focus.from, label: 'selection', color: '#fbbf24' },
                { at: focus.to, label: '', color: '#fbbf24' },
              ]
            : []),
        ]}
        series={[{ key: 'conversion', label: 'Conversion', points: t.buckets.map((b, j) => [b, t.conversion[j] === null ? null : (t.conversion[j] ?? 0) * 100]) }]}
        yMin={0}
        legend="none"
      />
      <TimeseriesChart
        type="bars"
        height={140}
        from={t.buckets[0]}
        to={t.buckets[t.buckets.length - 1]}
        series={[
          { key: 'entered', label: 'Entered', points: t.buckets.map((b, j) => [b, t.entered[j] ?? 0]), color: '#52525b' },
          { key: 'converted', label: 'Converted', points: t.buckets.map((b, j) => [b, t.converted[j] ?? 0]) },
        ]}
      />
    </div>
  );
}

function TimeToConvert({ r }: { r: FunnelResult }) {
  const data = r.timeToConvert.bins.map((b) => ({ label: shortDuration(b.fromMs), range: `${shortDuration(b.fromMs)} – ${shortDuration(b.toMs)}`, count: b.count }));
  if (!data.some((d) => d.count)) return <EmptyState compact title="Nobody converted in this range" />;
  return (
    <div className="h-64">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} barCategoryGap="12%" margin={{ top: 4, right: 4, left: -12, bottom: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="label" {...AXIS_PROPS} interval="preserveStartEnd" minTickGap={12} />
          <YAxis {...AXIS_PROPS} width={44} allowDecimals={false} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p) => (
              <ChartTooltip props={p} format={(v) => pluralize(v, 'person', 'people')} title={(_l, payload) => (payload as { range?: string } | undefined)?.range ?? ''} />
            )}
          />
          <Bar dataKey="count" name="Converted" fill="#818cf8" fillOpacity={0.8} radius={[2, 2, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

function BreakdownTable({ r, breakdown, onPersons }: { r: FunnelResult; breakdown: Breakdown | null; onPersons: (value: string) => void }) {
  if (!breakdown) return <EmptyState compact title="No breakdown" description="Choose a breakdown property above to compare conversion between groups." />;
  if (!r.breakdowns.length) return <EmptyState compact title="No values" />;
  return (
    <Table>
      <THead>
        <TH>{breakdown.key}</TH>
        {r.steps.map((s, i) => (
          <TH key={i} className="text-right">
            {i + 1}. {s.label}
          </TH>
        ))}
        <TH className="text-right">Conversion</TH>
      </THead>
      <tbody>
        {r.breakdowns.map((b) => (
          <TR key={b.value} onClick={() => onPersons(b.value)}>
            <TD className="font-medium text-zinc-200">{b.value}</TD>
            {b.counts.map((c, i) => (
              <TD key={i} className="tabular text-right text-zinc-300">
                {formatNumber(c)}
                {i > 0 && <span className="ml-1 text-xs text-zinc-500">({pct(b.counts[0] ? c / b.counts[0] : 0, 0)})</span>}
              </TD>
            ))}
            <TD className="tabular text-right font-medium text-zinc-100">{pct(b.conversion)}</TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function funnelCsv(r: FunnelResult) {
  return [
    ['step', 'event', 'people', 'conversion_from_previous', 'overall_conversion', 'dropped', 'median_ms_from_previous'],
    ...r.steps.map((s) => [s.index + 1, s.label, s.count, s.conversion, s.overall, s.dropped, s.medianMsFromPrev]),
  ];
}

// ------------------------------------------------------------------------------------- why

const DIMENSION_TONE: Record<string, 'rose' | 'amber' | 'sky' | 'violet' | 'neutral'> = {
  slow_request: 'amber',
  error: 'rose',
  error_message: 'rose',
  lcp: 'amber',
  inp: 'amber',
  version: 'violet',
};

function WhyDrawer({ query, selection, onClose }: { query: FunnelState; selection: WhySelection | null; onClose: () => void }) {
  const body = useMemo(
    () =>
      selection === null
        ? null
        : { ...query, step: selection.step, ...(selection.focus ? { from: Math.floor(selection.focus.from), to: Math.ceil(selection.focus.to) } : {}) },
    [query, selection],
  );
  const focus = selection?.focus;
  const why = useQuery({
    queryKey: ['analytics', 'why', body],
    queryFn: () => analyticsApi.why(body),
    enabled: body !== null,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [open, setOpen] = useState<string | null>(null);
  return (
    <Drawer
      open={selection !== null}
      onClose={onClose}
      size="lg"
      title="Why did they drop?"
      description={why.data ? `${why.data.from} → ${why.data.to}${focus ? ` · ${formatDateTime(focus.from)} – ${formatDateTime(focus.to)}` : ''}` : undefined}
    >
      {why.error ? (
        <ErrorState error={why.error} />
      ) : !why.data ? (
        <LoadingState label="Comparing the people who dropped with those who continued…" />
      ) : (
        <div className="flex flex-col gap-4">
          <div className="rounded-lg border border-accent-500/25 bg-accent-500/[0.06] p-3 text-[13px] leading-relaxed text-zinc-200">
            <Lightbulb className="mr-1.5 -mt-0.5 inline size-4 text-accent-300" />
            {why.data.summary}
          </div>
          <div className="grid grid-cols-3 gap-3">
            <Stat label="Reached the step" value={formatNumber(why.data.reached)} />
            <Stat label="Dropped" value={formatNumber(why.data.dropped)} sub={pct(why.data.dropRate)} tone="rose" />
            <Stat label="With RUM data" value={pct(why.data.perfCoverage, 0)} sub="Performance factors need RUM" />
          </div>
          {why.data.factors.length ? (
            <div className="flex flex-col gap-2">
              {why.data.factors.map((f) => {
                const key = `${f.dimension}:${f.value}`;
                return <FactorCard key={key} f={f} open={open === key} onToggle={() => setOpen(open === key ? null : key)} />;
              })}
            </div>
          ) : (
            <EmptyState compact title="No attribute stands out" description="Drop-offs are spread evenly across the attributes compared." />
          )}
          <p className="text-[11px] text-zinc-600">
            Attributes compared: browser, OS, device, country, app version, feature flags, user properties, page load (LCP) and interaction (INP) speed, slow API calls
            and errors seen in RUM sessions. Factors need p &lt; 0.05 and at least a 1.2× higher drop rate. <Took ms={why.data.tookMs} />
          </p>
        </div>
      )}
    </Drawer>
  );
}

function FactorCard({ f, open, onToggle }: { f: DropFactor; open: boolean; onToggle: () => void }) {
  return (
    <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/30">
      <button type="button" onClick={onToggle} className="flex w-full flex-col gap-2 px-3 py-2.5 text-left hover:bg-zinc-800/20">
        <div className="flex items-center gap-2">
          <Badge tone={DIMENSION_TONE[f.dimension] ?? 'neutral'}>{f.dimension.replace(/_/g, ' ')}</Badge>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-100">{f.label}</span>
          <span className="tabular text-sm font-semibold text-rose-300">{f.lift.toFixed(1)}×</span>
        </div>
        <div className="grid grid-cols-4 gap-2 text-xs">
          <Metric label="Drop rate" value={pct(f.dropRate)} />
          <Metric label="Everyone else" value={pct(f.otherDropRate)} />
          <Metric label="Share of drop-offs" value={pct(f.share)} />
          <Metric label="People" value={`${formatNumber(f.dropped)} / ${formatNumber(f.reached)}`} />
        </div>
        <div className="flex h-1.5 overflow-hidden rounded-full bg-zinc-800" title={`${pct(f.share)} of all drop-offs`}>
          <div className="bg-rose-400/70" style={{ width: `${Math.min(1, f.share) * 100}%` }} />
        </div>
      </button>
      {open && (
        <div className="border-t border-zinc-800/70 px-3 py-2">
          <div className="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
            People who dropped · p = {f.pValue < 0.0001 ? '<0.0001' : f.pValue.toFixed(4)}
          </div>
          {f.examples.length ? <PersonList persons={f.examples} /> : <p className="text-xs text-zinc-500">No examples</p>}
        </div>
      )}
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-zinc-500">{label}</div>
      <div className="tabular font-medium text-zinc-200">{value}</div>
    </div>
  );
}

function PersonList({ persons, steps }: { persons: FunnelPerson[]; steps?: string[] }) {
  return (
    <ul className="flex flex-col divide-y divide-zinc-800/60">
      {persons.map((p) => (
        <li key={p.personId} className="flex items-center gap-3 py-1.5 text-[13px]">
          <Link to={userHref(p)} className="min-w-0 flex-1 truncate text-accent-300 hover:underline">
            {personName(p)}
          </Link>
          {steps && <span className="truncate text-xs text-zinc-500">reached {steps[p.reached] ?? `step ${p.reached + 1}`}</span>}
          <span className="tabular w-20 text-right text-xs text-zinc-500">{relativeTime(p.lastTs)}</span>
          {p.rumSession ? (
            <ButtonLink to={rumSessionHref(p.rumSession)} size="xs" variant="ghost" icon={<MonitorPlay />}>
              Session
            </ButtonLink>
          ) : (
            <span className="w-[76px]" />
          )}
        </li>
      ))}
    </ul>
  );
}

function PersonsDrawer({
  query,
  selection,
  steps,
  onClose,
}: {
  query: FunnelState;
  selection: { step: number; status: 'converted' | 'dropped' | 'reached'; breakdownValue?: string } | null;
  steps: string[];
  onClose: () => void;
}) {
  const body = useMemo(() => (selection ? { ...query, ...selection, limit: 100 } : null), [query, selection]);
  const persons = useQuery({
    queryKey: ['analytics', 'funnel-persons', body],
    queryFn: () => analyticsApi.funnelPersons(body),
    enabled: body !== null,
    retry: false,
  });
  const title = !selection
    ? ''
    : selection.breakdownValue !== undefined
      ? `People with ${selection.breakdownValue}`
      : selection.status === 'dropped'
        ? `Dropped after “${steps[selection.step] ?? `step ${selection.step + 1}`}”`
        : `Reached “${steps[selection.step] ?? `step ${selection.step + 1}`}”`;
  return (
    <Drawer open={selection !== null} onClose={onClose} title={title} description={persons.data ? `${pluralize(persons.data.total, 'person', 'people')}, latest first` : undefined}>
      {persons.error ? (
        <ErrorState error={persons.error} />
      ) : !persons.data ? (
        <LoadingState />
      ) : persons.data.persons.length ? (
        <PersonList persons={persons.data.persons} steps={steps} />
      ) : (
        <EmptyState compact title="Nobody here" />
      )}
    </Drawer>
  );
}
