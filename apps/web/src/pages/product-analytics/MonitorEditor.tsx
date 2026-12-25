import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { ArrowLeft, BellRing, ChartLine, Funnel, Plus, Siren, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { EmptyState, ErrorState, LoadingState, SectionCard } from '../../components/data';
import { Field, Input, MultiSelect, NumberInput, SegmentedControl, Select } from '../../components/form';
import { TimeseriesChart } from '../../components/timeseries';
import { Badge, Button, ButtonLink, IconButton } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useAction, useChannels, useDebounced, useDocumentTitle, useServices } from '../../lib/hooks';
import { analyticsApi, useAnalyticsMonitor, type EventMatcher, type FunnelOrder, type InsightSeries, type MonitorCondition, type MonitorInput, type MonitorQuery, type PropFilter } from './api';
import { EventSelect, FilterChips, Inline, PaHeader, SegmentSelect, WINDOW_OPTIONS, paHref } from './common';
import { MATHS, NumericPropertySelect } from './Insights';
import { conditionText, monitorValue, queryText } from './Monitors';

type Kind = 'insight' | 'funnel';

interface Draft {
  name: string;
  kind: Kind;
  series: InsightSeries;
  steps: EventMatcher[];
  funnelWindow: number;
  order: FunnelOrder;
  filters: PropFilter[];
  segmentId: string | null;
  condition: MonitorCondition;
  windowMinutes: number;
  lagMinutes: number;
  minSample: number;
  intervalMinutes: number;
  action: 'notify' | 'page';
  channelIds: string[];
  serviceId: string | null;
  severity: MonitorInput['severity'];
}

const EMPTY: Draft = {
  name: '',
  kind: 'insight',
  series: { event: '', math: 'total' },
  steps: [{ event: '' }, { event: '' }],
  funnelWindow: 60,
  order: 'ordered',
  filters: [],
  segmentId: null,
  condition: { type: 'threshold', op: 'below', value: 10 },
  windowMinutes: 60,
  lagMinutes: 0,
  minSample: 0,
  intervalMinutes: 5,
  action: 'notify',
  channelIds: [],
  serviceId: null,
  severity: 'high',
};

const EVAL_WINDOWS = [
  { value: '5', label: '5 minutes' },
  { value: '15', label: '15 minutes' },
  { value: '30', label: '30 minutes' },
  { value: '60', label: '1 hour' },
  { value: '180', label: '3 hours' },
  { value: '360', label: '6 hours' },
  { value: '720', label: '12 hours' },
  { value: '1440', label: '1 day' },
  { value: '10080', label: '7 days' },
];
const INTERVALS = [
  { value: '1', label: 'Every minute' },
  { value: '5', label: 'Every 5 minutes' },
  { value: '15', label: 'Every 15 minutes' },
  { value: '30', label: 'Every 30 minutes' },
  { value: '60', label: 'Every hour' },
  { value: '1440', label: 'Every day' },
];
const SEVERITIES: Array<{ value: MonitorInput['severity']; label: string }> = [
  { value: 'critical', label: 'Critical' },
  { value: 'high', label: 'High' },
  { value: 'warning', label: 'Warning' },
  { value: 'info', label: 'Info' },
];
const ORDERS: Array<{ value: FunnelOrder; label: string }> = [
  { value: 'ordered', label: 'In order' },
  { value: 'strict', label: 'Strict' },
  { value: 'any', label: 'Any order' },
];

function withOption(options: Array<{ value: string; label: string }>, v: number, label: (n: number) => string) {
  return options.some((o) => Number(o.value) === v) ? options : [...options, { value: String(v), label: label(v) }];
}

function fromQuery(q: Partial<MonitorQuery> & { kind?: Kind }): Partial<Draft> {
  if (q.kind === 'funnel') {
    const steps = Array.isArray(q.steps) && q.steps.length >= 2 ? q.steps : EMPTY.steps;
    return {
      kind: 'funnel',
      steps,
      funnelWindow: q.windowMinutes ?? 60,
      order: q.order ?? 'ordered',
      filters: q.filters ?? [],
      segmentId: q.segmentId ?? null,
      condition: { type: 'threshold', op: 'below', value: 30 },
      minSample: 20,
    };
  }
  if (q.kind === 'insight' && q.series) {
    return { kind: 'insight', series: { ...q.series, math: q.series.math ?? 'total' }, filters: q.filters ?? [], segmentId: q.segmentId ?? null };
  }
  return {};
}

function toInput(d: Draft): MonitorInput {
  const query: MonitorQuery =
    d.kind === 'funnel'
      ? { kind: 'funnel', steps: d.steps, windowMinutes: d.funnelWindow, order: d.order, filters: d.filters, segmentId: d.segmentId }
      : { kind: 'insight', series: d.series, filters: d.filters, segmentId: d.segmentId };
  return {
    name: d.name.trim(),
    enabled: true,
    query,
    condition: d.condition,
    windowMinutes: d.windowMinutes,
    lagMinutes: d.lagMinutes,
    minSample: d.minSample,
    intervalMinutes: d.intervalMinutes,
    action: d.action,
    channelIds: d.action === 'notify' ? d.channelIds : [],
    serviceId: d.action === 'page' ? d.serviceId : null,
    severity: d.severity,
  };
}

function suggestName(d: Draft): string {
  const q = toInput({ ...d, name: 'x' }).query;
  return `${queryText(q)} ${conditionText(d.kind, d.condition)}`;
}

export default function MonitorEditor() {
  const { id } = useParams();
  const existing = useAnalyticsMonitor(id);
  if (id && existing.error) return <ErrorState error={existing.error} />;
  if (id && !existing.data) return <LoadingState />;
  return <Editor key={id ?? 'new'} initial={existing.data ?? null} />;
}

function Editor({ initial }: { initial: (MonitorInput & { id: string; kind: Kind }) | null }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  useDocumentTitle(initial ? `Edit ${initial.name} · Monitors` : 'New monitor · Product analytics');
  const [draft, setDraftState] = useState<Draft>(() => {
    if (initial) {
      const q = initial.query;
      return {
        ...EMPTY,
        ...fromQuery(q),
        name: initial.name,
        condition: initial.condition,
        windowMinutes: initial.windowMinutes ?? 60,
        lagMinutes: initial.lagMinutes ?? 0,
        minSample: initial.minSample ?? 0,
        intervalMinutes: initial.intervalMinutes ?? 5,
        action: initial.action ?? 'notify',
        channelIds: initial.channelIds ?? [],
        serviceId: initial.serviceId ?? null,
        severity: initial.severity ?? 'high',
      };
    }
    let seed: Partial<Draft> = {};
    try {
      const raw = params.get('q');
      if (raw) seed = fromQuery(JSON.parse(raw) as MonitorQuery);
    } catch {
      seed = {};
    }
    return { ...EMPTY, ...seed };
  });
  const [nameTouched, setNameTouched] = useState(Boolean(initial));
  const set = (patch: Partial<Draft> | ((d: Draft) => Partial<Draft>)) => setDraftState((d) => ({ ...d, ...(typeof patch === 'function' ? patch(d) : patch) }));
  const channels = useChannels();
  const services = useServices();

  const ready = draft.kind === 'funnel' ? draft.steps.length >= 2 && draft.steps.every((s) => s.event) : Boolean(draft.series.event);
  const name = nameTouched ? draft.name : ready ? suggestName(draft) : '';
  const input = useMemo(() => toInput({ ...draft, name: name || 'Untitled monitor' }), [draft, name]);
  const previewBody = useDebounced(JSON.stringify({ ...input, action: 'notify', channelIds: [], serviceId: null }), 400);
  const preview = useQuery({
    queryKey: ['analytics', 'monitor-preview', previewBody],
    queryFn: () => analyticsApi.previewMonitor(JSON.parse(previewBody) as MonitorInput),
    enabled: ready,
    placeholderData: keepPreviousData,
    retry: false,
  });

  const save = useAction(() => (initial ? analyticsApi.updateMonitor(initial.id, { ...input, name }) : analyticsApi.createMonitor({ ...input, name })), {
    invalidate: [['analytics', 'monitors'], ['analytics', 'monitor']],
    success: initial ? 'Monitor updated' : 'Monitor created',
    onSuccess: (m) => navigate(paHref(`monitors/${m.id}`)),
  });
  const missing = !ready ? 'Choose what to measure' : !name.trim() ? 'Name the monitor' : draft.action === 'page' && !draft.serviceId ? 'Pick the service to page' : null;

  const setStep = (i: number, patch: Partial<EventMatcher>) => set((d) => ({ steps: d.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const unit = draft.kind === 'funnel' ? '%' : undefined;

  return (
    <div>
      <PaHeader tab="monitors" />
      <div className="mb-3 flex items-center gap-2">
        <ButtonLink to={initial ? paHref(`monitors/${initial.id}`) : paHref('monitors')} size="xs" variant="ghost" icon={<ArrowLeft />}>
          {initial ? 'Back to monitor' : 'All monitors'}
        </ButtonLink>
      </div>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <SectionCard title="1. What to measure" icon={draft.kind === 'funnel' ? <Funnel /> : <ChartLine />}>
            <div className="flex flex-col gap-3">
              <SegmentedControl<Kind>
                value={draft.kind}
                onChange={(kind) => set({ kind, condition: kind === 'funnel' ? { type: 'threshold', op: 'below', value: 30 } : { type: 'threshold', op: 'below', value: 10 } })}
                options={[
                  { value: 'insight', label: 'Event metric', icon: <ChartLine /> },
                  { value: 'funnel', label: 'Funnel conversion', icon: <Funnel /> },
                ]}
              />
              {draft.kind === 'insight' ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    aria-label="Measure"
                    inputSize="sm"
                    className="w-48"
                    value={draft.series.math ?? 'total'}
                    onChange={(e) => set((d) => ({ series: { ...d.series, math: e.target.value as InsightSeries['math'] } }))}
                    options={MATHS.map((m) => ({ value: m.value, label: m.label }))}
                  />
                  {MATHS.find((m) => m.value === draft.series.math)?.property && (
                    <NumericPropertySelect event={draft.series.event} value={draft.series.property ?? ''} onChange={(property) => set((d) => ({ series: { ...d.series, property: property || undefined } }))} />
                  )}
                  <span className="text-xs text-zinc-500">of</span>
                  <EventSelect any value={draft.series.event} placeholder="Choose an event…" onChange={(event) => set((d) => ({ series: { ...d.series, event } }))} />
                  <FilterChips value={draft.series.filters} onChange={(filters) => set((d) => ({ series: { ...d.series, filters } }))} event={draft.series.event} label="Where" />
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {draft.steps.map((s, i) => (
                    <div key={i} className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-800/70 bg-zinc-950/30 px-2.5 py-2">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-500/15 text-xs font-semibold text-accent-200">{i + 1}</span>
                      <EventSelect value={s.event} placeholder="Choose an event…" onChange={(event) => setStep(i, { event })} label={`Step ${i + 1} event`} />
                      <FilterChips value={s.filters} onChange={(filters) => setStep(i, { filters })} event={s.event} label="Where" />
                      <IconButton label="Remove step" size="sm" className="ml-auto" disabled={draft.steps.length <= 2} onClick={() => set((d) => ({ steps: d.steps.filter((_, j) => j !== i) }))}>
                        <Trash2 />
                      </IconButton>
                    </div>
                  ))}
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <Button size="xs" variant="ghost" icon={<Plus />} disabled={draft.steps.length >= 20} onClick={() => set((d) => ({ steps: [...d.steps, { event: '' }] }))}>
                      Add step
                    </Button>
                    <Inline label="Converted within">
                      <Select
                        aria-label="Conversion window"
                        inputSize="sm"
                        className="w-32"
                        value={String(draft.funnelWindow)}
                        onChange={(e) => set({ funnelWindow: Number(e.target.value) })}
                        options={withOption(WINDOW_OPTIONS, draft.funnelWindow, (n) => pluralize(n, 'minute'))}
                      />
                    </Inline>
                    <Inline label="Order">
                      <SegmentedControl<FunnelOrder> size="sm" value={draft.order} onChange={(order) => set({ order })} options={ORDERS} />
                    </Inline>
                  </div>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-zinc-800/70 pt-3">
                <Inline label="Only events where">
                  <FilterChips value={draft.filters} onChange={(filters) => set({ filters })} />
                </Inline>
                <Inline label="Users in">
                  <SegmentSelect value={draft.segmentId} onChange={(segmentId) => set({ segmentId })} />
                </Inline>
              </div>
            </div>
          </SectionCard>

          <SectionCard title="2. When to alert" icon={<BellRing />}>
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[13px] text-zinc-400">Alert when the {draft.kind === 'funnel' ? 'conversion' : 'value'}</span>
                <Select
                  aria-label="Condition"
                  inputSize="sm"
                  className="w-44"
                  value={`${draft.condition.type}:${draft.condition.op}`}
                  onChange={(e) => {
                    const [type, op] = e.target.value.split(':') as [MonitorCondition['type'], string];
                    set((d) => ({
                      condition:
                        type === 'threshold'
                          ? { type, op: op as 'below' | 'above', value: d.condition.type === 'threshold' ? d.condition.value : d.kind === 'funnel' ? 30 : 10 }
                          : { type, op: op as 'drop' | 'rise', pct: d.condition.type === 'change' ? d.condition.pct : 25, compareTo: d.condition.type === 'change' ? d.condition.compareTo : '1w' },
                    }));
                  }}
                  options={[
                    { value: 'threshold:below', label: 'is below' },
                    { value: 'threshold:above', label: 'is above' },
                    { value: 'change:drop', label: 'drops by' },
                    { value: 'change:rise', label: 'rises by' },
                  ]}
                />
                {draft.condition.type === 'threshold' ? (
                  <NumberInput
                    inputSize="sm"
                    className="w-32"
                    value={draft.condition.value}
                    suffix={unit}
                    onChange={(v) => set((d) => (d.condition.type === 'threshold' ? { condition: { ...d.condition, value: v ?? 0 } } : {}))}
                  />
                ) : (
                  <>
                    <NumberInput
                      inputSize="sm"
                      className="w-28"
                      min={1}
                      value={draft.condition.pct}
                      suffix="%"
                      onChange={(v) => set((d) => (d.condition.type === 'change' ? { condition: { ...d.condition, pct: v ?? 25 } } : {}))}
                    />
                    <span className="text-[13px] text-zinc-400">compared with</span>
                    <Select
                      aria-label="Compare to"
                      inputSize="sm"
                      className="w-36"
                      value={draft.condition.compareTo}
                      onChange={(e) => set((d) => (d.condition.type === 'change' ? { condition: { ...d.condition, compareTo: e.target.value as '1d' | '1w' } } : {}))}
                      options={[
                        { value: '1d', label: 'a day earlier' },
                        { value: '1w', label: 'a week earlier' },
                      ]}
                    />
                  </>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Measured over" hint="The rolling window each check looks at.">
                  <Select
                    inputSize="sm"
                    value={String(draft.windowMinutes)}
                    onChange={(e) => set({ windowMinutes: Number(e.target.value) })}
                    options={withOption(EVAL_WINDOWS, draft.windowMinutes, (n) => pluralize(n, 'minute'))}
                  />
                </Field>
                <Field label="Delay" hint="Ignore the newest minutes, for late events.">
                  <NumberInput inputSize="sm" min={0} max={1440} value={draft.lagMinutes} suffix="min" onChange={(v) => set({ lagMinutes: v ?? 0 })} />
                </Field>
                <Field label="Minimum sample" hint={`Fewer ${draft.kind === 'funnel' ? 'people' : 'events'} means no data, not an alert.`}>
                  <NumberInput inputSize="sm" min={0} value={draft.minSample} onChange={(v) => set({ minSample: v ?? 0 })} />
                </Field>
                <Field label="Check">
                  <Select
                    inputSize="sm"
                    value={String(draft.intervalMinutes)}
                    onChange={(e) => set({ intervalMinutes: Number(e.target.value) })}
                    options={withOption(INTERVALS, draft.intervalMinutes, (n) => `Every ${pluralize(n, 'minute')}`)}
                  />
                </Field>
              </div>
            </div>
          </SectionCard>

          <SectionCard title="3. Who to tell" icon={<Siren />}>
            <div className="flex flex-col gap-3">
              <SegmentedControl<'notify' | 'page'>
                value={draft.action}
                onChange={(action) => set({ action })}
                options={[
                  { value: 'notify', label: 'Notify channels', icon: <BellRing /> },
                  { value: 'page', label: 'Page on-call', icon: <Siren /> },
                ]}
              />
              {draft.action === 'notify' ? (
                <Field label="Channels" hint="Slack, email, webhooks… Leave empty to only record the alert.">
                  <MultiSelect
                    value={draft.channelIds}
                    onChange={(channelIds) => set({ channelIds })}
                    placeholder="Choose channels…"
                    emptyText="No channels configured"
                    options={(channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }))}
                  />
                </Field>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Service" required hint="Opens an alert on this service and follows its escalation policy.">
                    <Select
                      inputSize="sm"
                      value={draft.serviceId ?? ''}
                      placeholder="Choose a service…"
                      onChange={(e) => set({ serviceId: e.target.value || null })}
                      options={(services.data ?? []).map((s) => ({ value: s.id, label: s.name }))}
                    />
                  </Field>
                  <Field label="Severity">
                    <Select inputSize="sm" value={draft.severity} onChange={(e) => set({ severity: e.target.value as MonitorInput['severity'] })} options={SEVERITIES} />
                  </Field>
                </div>
              )}
            </div>
          </SectionCard>

          <SectionCard title="4. Name">
            <Input
              value={name}
              placeholder="e.g. Checkout conversion below 30%"
              onChange={(e) => {
                setNameTouched(true);
                set({ name: e.target.value });
              }}
              aria-label="Monitor name"
            />
          </SectionCard>

          <div className="flex items-center justify-end gap-2">
            {missing && <span className="text-xs text-zinc-500">{missing}</span>}
            <ButtonLink variant="ghost" to={initial ? paHref(`monitors/${initial.id}`) : paHref('monitors')}>
              Cancel
            </ButtonLink>
            <Button variant="primary" disabled={Boolean(missing)} loading={save.isPending} onClick={() => save.mutate(undefined)}>
              {initial ? 'Save monitor' : 'Create monitor'}
            </Button>
          </div>
        </div>

        <div className="xl:sticky xl:top-4 xl:self-start">
          <SectionCard
            title="Preview"
            description={`How this monitor would have behaved over the last ${pluralize(24, 'window')}`}
            actions={preview.isFetching ? <Badge tone="slate">updating…</Badge> : null}
          >
            {!ready ? (
              <EmptyState compact icon={<ChartLine className="size-6" />} title="Choose what to measure" description="The preview replays the monitor over recent data." />
            ) : preview.error ? (
              <ErrorState error={preview.error} />
            ) : !preview.data ? (
              <LoadingState />
            ) : (
              <PreviewChart kind={draft.kind} condition={draft.condition} points={preview.data.points} />
            )}
            <p className="mt-3 text-xs text-zinc-500">
              {ready ? (
                <>
                  Alert when {queryText(input.query).replace(/^./, (c) => c.toLowerCase())} is {conditionText(draft.kind, draft.condition)}.{' '}
                  {draft.action === 'page'
                    ? `Pages ${services.data?.find((s) => s.id === draft.serviceId)?.name ?? 'the chosen service'} at ${draft.severity} severity.`
                    : draft.channelIds.length
                      ? `Notifies ${draft.channelIds.length} channel${draft.channelIds.length === 1 ? '' : 's'}.`
                      : 'Records the alert without notifying anyone.'}
                </>
              ) : (
                `Pick ${draft.kind === 'funnel' ? 'the funnel steps' : 'an event'} to see the preview.`
              )}
            </p>
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function PreviewChart({ kind, condition, points }: { kind: Kind; condition: MonitorCondition; points: Array<{ ts: string; value: number | null; baseline: number | null; breached: boolean; state: string; sample: number }> }) {
  const pts = points.map((p) => ({ ...p, at: Date.parse(p.ts) }));
  const breaches = pts.filter((p) => p.breached).length;
  const noData = pts.filter((p) => p.state === 'no_data').length;
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <Badge tone={breaches ? 'rose' : 'emerald'}>{breaches ? `${breaches} of ${pluralize(pts.length, 'window')} would alert` : 'Would not have alerted'}</Badge>
        {noData > 0 && <Badge tone="slate">{noData} without enough data</Badge>}
        <span className="text-zinc-500">latest {monitorValue(kind, pts[pts.length - 1]?.value)}</span>
      </div>
      <TimeseriesChart
        height={240}
        format={(v) => monitorValue(kind, v)}
        thresholds={condition.type === 'threshold' ? [{ value: condition.value, label: `${condition.op} ${monitorValue(kind, condition.value)}`, color: '#f43f5e', extendDomain: true }] : []}
        markers={pts.filter((p, i) => p.breached && !pts[i - 1]?.breached).map((p) => ({ at: p.at, label: 'would alert', color: '#f43f5e' }))}
        series={[
          { key: 'value', label: kind === 'funnel' ? 'Conversion' : 'Value', points: pts.map((p) => [p.at, p.value]) },
          ...(condition.type === 'change' ? [{ key: 'baseline', label: 'Baseline', color: '#71717a', points: pts.map((p) => [p.at, p.baseline] as [number, number | null]) }] : []),
        ]}
      />
    </div>
  );
}
