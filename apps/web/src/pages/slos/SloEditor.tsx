import { clsx } from 'clsx';
import { Activity, BellRing, Clock, Gauge, Plus, RotateCcw, Snowflake, Split, Trash2, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { INCIDENT_SEVERITIES, type IncidentSeverity } from '@shared/incidents';
import { MEASURE_AGGS, type MeasureAgg } from '@shared/query';
import {
  CALENDAR_UNITS,
  defaultAlertPolicies,
  describeBudgetPolicy,
  minutesLabel,
  MONITOR_GROUP_KEYS,
  ROLLING_PRESETS,
  RUM_SLI_FIELDS,
  RUM_SLI_MEASURES,
  SLI_SOURCE_LABEL,
  SLI_SOURCES,
  SLI_TYPE_META,
  SLI_TYPES,
  SLICE_OPS,
  SLO_STATE_LABEL,
  windowLabel,
  budgetLeft,
  type CalendarUnit,
  type MonitorSliceSli,
  type RatioSli,
  type SliQuery,
  type SliSource,
  type SliSpec,
  type SliType,
  type SloAlertPolicy,
  type SloBudgetPolicy,
  type TimeSliceSli,
  type WindowType,
} from '@shared/slo';
import { errorMessage } from '../../lib/api';
import { formatDateTime, formatNumber, formatPct, pluralize } from '../../lib/format';
import { useAction, useChannels, useDebounced, useDocumentTitle, useMonitors, useServices } from '../../lib/hooks';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { ErrorState, LoadingState, PageHeader } from '../../components/data';
import { Checkbox, Field, FormGrid, FormSection, Input, MultiSelect, NumberInput, SegmentedControl, Select, TagInput, Textarea, Toggle } from '../../components/form';
import { Badge, Button, Card, CardBody, IconButton, Spinner } from '../../components/ui';
import { sloApi, useSloDetail } from './api';
import { BudgetBar, sliTicks, STATE_TONE, targetMeaning, TimezoneSelect } from './parts';
import type { SloBody, SloDetailData } from './types';

// ---------------------------------------------------------------- draft

interface Draft {
  name: string;
  description: string;
  sliType: SliType;
  monitorIds: string[];
  monitorSlice: MonitorSliceSli;
  ratio: RatioSli;
  timeSlice: TimeSliceSli;
  target: number | null;
  warningTarget: number | null;
  windowType: WindowType;
  windowDays: number | null;
  calendarUnit: CalendarUnit;
  timezone: string;
  groupBy: string[];
  groupLimit: number | null;
  tags: string[];
  team: string;
  serviceId: string;
  burnAlert: boolean;
  alertPolicies: SloAlertPolicy[];
  budgetPolicies: SloBudgetPolicy[];
  enabled: boolean;
}

const emptyQuery = (source: SliSource = 'metrics'): SliQuery => ({ source, query: '' });

function newDraft(params: URLSearchParams): Draft {
  const monitor = params.get('monitor');
  const type = params.get('type');
  return {
    name: '',
    description: '',
    sliType: (SLI_TYPES as readonly string[]).includes(type ?? '') ? (type as SliType) : 'monitor',
    monitorIds: monitor ? [monitor] : [],
    monitorSlice: { sliceMinutes: 5, mode: 'any' },
    ratio: { mode: 'good', numerator: emptyQuery(), total: emptyQuery() },
    timeSlice: { query: emptyQuery(), op: '<', threshold: 300, sliceMinutes: 5, noData: 'skip' },
    target: 99.9,
    warningTarget: null,
    windowType: 'rolling',
    windowDays: 30,
    calendarUnit: 'month',
    timezone: 'UTC',
    groupBy: [],
    groupLimit: 20,
    tags: [],
    team: '',
    serviceId: params.get('service') ?? '',
    burnAlert: true,
    alertPolicies: defaultAlertPolicies(),
    budgetPolicies: [],
    enabled: true,
  };
}

function draftFromSlo(s: SloDetailData): Draft {
  const blank = newDraft(new URLSearchParams());
  return {
    name: s.name,
    description: s.description ?? '',
    sliType: s.sliType,
    monitorIds: s.monitorIds,
    monitorSlice: s.sli.monitorSlice ?? blank.monitorSlice,
    ratio: s.sli.ratio ?? blank.ratio,
    timeSlice: s.sli.timeSlice ?? blank.timeSlice,
    target: s.target,
    warningTarget: s.warningTarget,
    windowType: s.windowType,
    windowDays: s.windowDays,
    calendarUnit: s.calendarUnit ?? 'month',
    timezone: s.timezone,
    groupBy: s.groupBy,
    groupLimit: s.groupLimit,
    tags: s.tags,
    team: s.team ?? '',
    serviceId: s.serviceId ?? '',
    burnAlert: s.burnAlert,
    alertPolicies: s.alertPolicies,
    budgetPolicies: s.budgetPolicies,
    enabled: s.enabled,
  };
}

const monitorBased = (t: SliType) => t === 'monitor' || t === 'monitor_slice';
const needsField = (agg: MeasureAgg | undefined) => !!agg && agg !== 'count' && agg !== 'error_rate';

function cleanQuery(q: SliQuery, withMeasure: boolean): SliQuery {
  const out: SliQuery = { source: q.source, query: q.query.trim() };
  if (q.source === 'spans' && q.entryOnly) out.entryOnly = true;
  if (withMeasure && q.source !== 'metrics' && q.measure) {
    out.measure = needsField(q.measure.agg) ? { agg: q.measure.agg, field: q.measure.field?.trim() || undefined } : { agg: q.measure.agg };
  }
  return out;
}

function sliOf(d: Draft): SliSpec {
  if (d.sliType === 'ratio') return { ratio: { mode: d.ratio.mode, numerator: cleanQuery(d.ratio.numerator, false), total: cleanQuery(d.ratio.total, false) } };
  if (d.sliType === 'time_slice') return { timeSlice: { ...d.timeSlice, query: cleanQuery(d.timeSlice.query, true) } };
  if (d.sliType === 'monitor_slice') return { monitorSlice: d.monitorSlice };
  return {};
}

/** The fields the SLI and its history depend on (all the preview needs). */
function definitionBody(d: Draft): Partial<SloBody> {
  return {
    sliType: d.sliType,
    sli: sliOf(d),
    monitorIds: monitorBased(d.sliType) ? d.monitorIds : [],
    target: d.target ?? 99.9,
    warningTarget: d.warningTarget,
    windowType: d.windowType,
    windowDays: d.windowDays ?? 30,
    calendarUnit: d.windowType === 'calendar' ? d.calendarUnit : null,
    timezone: d.timezone,
    groupBy: d.groupBy,
    groupLimit: d.groupLimit ?? 20,
  };
}

function toBody(d: Draft): SloBody {
  return {
    ...definitionBody(d),
    sliType: d.sliType,
    target: d.target ?? 99.9,
    name: d.name.trim(),
    description: d.description,
    tags: d.tags,
    team: d.team.trim() || null,
    serviceId: d.serviceId || null,
    burnAlert: d.burnAlert && !!d.serviceId,
    alertPolicies: d.alertPolicies,
    budgetPolicies: d.budgetPolicies,
    enabled: d.enabled,
  };
}

/** Problems with the SLI definition (they block the preview too). */
function sliProblems(d: Draft): string[] {
  const out: string[] = [];
  if (monitorBased(d.sliType) && !d.monitorIds.length) out.push('Pick at least one monitor');
  if (d.sliType === 'ratio') {
    if (!d.ratio.numerator.query.trim()) out.push(`Enter the ${d.ratio.mode === 'good' ? 'good' : 'bad'} events query`);
    if (!d.ratio.total.query.trim()) out.push('Enter the valid events query');
  }
  if (d.sliType === 'time_slice') {
    const q = d.timeSlice.query;
    if (!q.query.trim()) out.push('Enter the query to measure');
    if (q.source !== 'metrics' && !q.measure) out.push('Pick what to measure in each slice');
    if (q.source !== 'metrics' && needsField(q.measure?.agg) && !q.measure?.field?.trim()) out.push('Enter the field to aggregate (for example @duration)');
    if (!Number.isFinite(d.timeSlice.threshold)) out.push('Enter a threshold');
  }
  if (d.target === null || d.target < 50 || d.target > 99.999) out.push('The target must be between 50% and 99.999%');
  if (d.warningTarget !== null && d.target !== null && (d.warningTarget <= d.target || d.warningTarget >= 100))
    out.push('The warning target must be above the target and below 100%');
  if (d.windowType === 'rolling' && (d.windowDays === null || d.windowDays < 1 || d.windowDays > 90)) out.push('The window must be 1 to 90 days');
  return out;
}

const POLICY_ID_RE = /^[A-Za-z0-9_.-]{1,60}$/;

function problems(d: Draft): string[] {
  const out = sliProblems(d);
  if (!d.name.trim()) out.unshift('Name the SLO');
  const ids = new Set<string>();
  for (const p of [...d.alertPolicies, ...d.budgetPolicies]) {
    if (!POLICY_ID_RE.test(p.id)) out.push(`Policy id "${p.id}" may only use letters, digits, ".", "_" and "-"`);
    if (ids.has(p.id)) out.push(`Two policies share the id "${p.id}"`);
    ids.add(p.id);
    if (!p.name.trim()) out.push('Every policy needs a name');
  }
  for (const p of d.alertPolicies) {
    if (p.kind === 'burn' && !(p.burnRate && p.burnRate > 0)) out.push(`"${p.name}" needs a burn rate`);
    if (p.kind === 'burn' && !(p.longWindowMinutes && p.longWindowMinutes > 0)) out.push(`"${p.name}" needs a long window`);
    if (p.kind === 'budget' && p.budgetBelow === undefined) out.push(`"${p.name}" needs a budget threshold`);
  }
  return [...new Set(out)];
}

function uniqueId(base: string, taken: string[]): string {
  if (!taken.includes(base)) return base;
  let i = 2;
  while (taken.includes(`${base}-${i}`)) i++;
  return `${base}-${i}`;
}

// ---------------------------------------------------------------- page

export default function SloEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const detail = useSloDetail(id);
  useDocumentTitle(id ? 'Edit SLO' : 'New SLO');
  if (id && detail.isLoading) return <LoadingState />;
  if (id && (detail.error || !detail.data)) return <ErrorState error={detail.error ?? new Error('SLO not found')} onRetry={() => void detail.refetch()} />;
  return <Editor key={id ?? 'new'} id={id} initial={id && detail.data ? draftFromSlo(detail.data) : newDraft(params)} existing={detail.data} />;
}

const TYPE_ICON: Record<SliType, ReactNode> = { monitor: <Activity />, monitor_slice: <Clock />, ratio: <Split />, time_slice: <Gauge /> };

const TYPE_EXAMPLE: Record<SliType, string> = {
  monitor: '99.9% of checkout API checks succeed',
  monitor_slice: 'The login page is up 99.95% of minutes',
  ratio: '99.9% of POST /pay requests return non-5xx',
  time_slice: 'p95 latency is under 300 ms in 99% of 5-minute slices',
};

function Editor({ id, initial, existing }: { id?: string; initial: Draft; existing?: SloDetailData }) {
  const navigate = useNavigate();
  const [d, setD] = useState<Draft>(initial);
  const [tried, setTried] = useState(false);
  const patch = (p: Partial<Draft>) => setD((prev) => ({ ...prev, ...p }));
  const monitors = useMonitors();
  const services = useServices();
  const channels = useChannels();
  const issues = problems(d);
  const grouped = d.groupBy.length > 0;

  const save = useAction(() => (id ? sloApi.update(id, toBody(d)) : sloApi.create(toBody(d))), {
    invalidate: id ? [['slos'], ['slo', id]] : [['slos']],
    success: id ? 'SLO saved' : 'SLO created',
    onSuccess: (s) => navigate(`/slos/${s.id}`),
  });
  const submit = () => {
    setTried(true);
    if (!issues.length) save.mutate();
  };

  const monitorOptions = (monitors.data ?? []).map((m) => ({ value: m.id, label: m.name, hint: m.type }));
  const serviceOptions = (services.data ?? []).map((s) => ({ value: s.id, label: s.name }));
  const channelOptions = (channels.data ?? []).map((c) => ({ value: c.id, label: c.name, hint: c.type }));
  const definitionChanged = !!existing && JSON.stringify(definitionBody(draftFromSlo(existing))) !== JSON.stringify(definitionBody(d));

  return (
    <>
      <PageHeader
        title={id ? `Edit ${existing?.name ?? 'SLO'}` : 'New SLO'}
        description="Define what good looks like, the target and window, and how to react when the error budget burns."
        back={id ? { to: `/slos/${id}`, label: existing?.name ?? 'SLO' } : { to: '/slos', label: 'SLOs' }}
      />
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_380px]">
        <Card>
          <CardBody className="p-6">
            <FormSection title="What to measure" description="The service level indicator: the share of good events, checks or time.">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {SLI_TYPES.map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => patch({ sliType: t, groupBy: monitorBased(t) === monitorBased(d.sliType) ? d.groupBy : [] })}
                    className={clsx(
                      'flex cursor-pointer gap-3 rounded-lg border p-3 text-left transition-colors',
                      d.sliType === t ? 'border-accent-500/60 bg-accent-500/[0.07]' : 'border-zinc-800 hover:border-zinc-700 hover:bg-zinc-800/30',
                    )}
                  >
                    <span className={clsx('mt-0.5 [&_svg]:size-4', d.sliType === t ? 'text-accent-300' : 'text-zinc-500')}>{TYPE_ICON[t]}</span>
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium text-zinc-100">{SLI_TYPE_META[t].label}</span>
                      <span className="mt-0.5 block text-xs text-zinc-500">{SLI_TYPE_META[t].description}</span>
                      <span className="mt-1 block text-[11px] text-zinc-600 italic">{TYPE_EXAMPLE[t]}</span>
                    </span>
                  </button>
                ))}
              </div>

              {monitorBased(d.sliType) && (
                <>
                  <Field label="Monitors" required hint="Checks of every selected monitor (from every location) count towards the SLI.">
                    <MultiSelect options={monitorOptions} value={d.monitorIds} onChange={(v) => patch({ monitorIds: v })} placeholder="Select monitors…" emptyText="No monitors" />
                  </Field>
                  {d.sliType === 'monitor_slice' && (
                    <FormGrid>
                      <Field label="Slice length">
                        <SegmentedControl<'1' | '5'>
                          value={String(d.monitorSlice.sliceMinutes) as '1' | '5'}
                          onChange={(v) => patch({ monitorSlice: { ...d.monitorSlice, sliceMinutes: v === '1' ? 1 : 5 } })}
                          options={[
                            { value: '1', label: '1 minute' },
                            { value: '5', label: '5 minutes' },
                          ]}
                        />
                      </Field>
                      <Field label="A slice is bad when">
                        <SegmentedControl<'any' | 'all'>
                          value={d.monitorSlice.mode}
                          onChange={(v) => patch({ monitorSlice: { ...d.monitorSlice, mode: v } })}
                          options={[
                            { value: 'any', label: 'Any monitor is down' },
                            { value: 'all', label: 'All are down' },
                          ]}
                        />
                      </Field>
                    </FormGrid>
                  )}
                  <Field label="Group by" hint="Track a separate SLI and budget per monitor or per probe location.">
                    <div className="flex gap-4">
                      {MONITOR_GROUP_KEYS.map((k) => (
                        <Checkbox
                          key={k}
                          label={k === 'monitor' ? 'Monitor' : 'Location'}
                          checked={d.groupBy.includes(k)}
                          onChange={(on) => patch({ groupBy: on ? [...d.groupBy, k] : d.groupBy.filter((g) => g !== k) })}
                        />
                      ))}
                    </div>
                  </Field>
                </>
              )}

              {d.sliType === 'ratio' && (
                <>
                  <Field label="The first query counts">
                    <SegmentedControl<'good' | 'bad'>
                      value={d.ratio.mode}
                      onChange={(v) => patch({ ratio: { ...d.ratio, mode: v } })}
                      options={[
                        { value: 'good', label: 'Good events' },
                        { value: 'bad', label: 'Bad events' },
                      ]}
                    />
                  </Field>
                  <QueryField
                    label={d.ratio.mode === 'good' ? 'Good events' : 'Bad events'}
                    role={d.ratio.mode}
                    value={d.ratio.numerator}
                    onChange={(q) => patch({ ratio: { ...d.ratio, numerator: q } })}
                  />
                  <QueryField label="Valid events (total)" role="total" value={d.ratio.total} onChange={(q) => patch({ ratio: { ...d.ratio, total: q } })} />
                  <p className="text-xs text-zinc-500">
                    SLI = {d.ratio.mode === 'good' ? 'good' : 'valid − bad'} ÷ valid, summed over the window. Counter metrics should use <code className="text-zinc-400">.as_count()</code>.
                  </p>
                </>
              )}

              {d.sliType === 'time_slice' && (
                <>
                  <QueryField label="Measure" role="value" value={d.timeSlice.query} onChange={(q) => patch({ timeSlice: { ...d.timeSlice, query: q } })} withMeasure />
                  <FormGrid cols={2}>
                    <Field label="Good when the value is">
                      <Select
                        value={d.timeSlice.op}
                        onChange={(e) => patch({ timeSlice: { ...d.timeSlice, op: e.target.value as TimeSliceSli['op'] } })}
                        options={SLICE_OPS.map((o) => ({ value: o, label: o }))}
                      />
                    </Field>
                    <Field label="Threshold">
                      <NumberInput value={Number.isFinite(d.timeSlice.threshold) ? d.timeSlice.threshold : null} onChange={(v) => patch({ timeSlice: { ...d.timeSlice, threshold: v ?? Number.NaN } })} step={1} />
                    </Field>
                    <Field label="Slice">
                      <Select
                        value={String(d.timeSlice.sliceMinutes)}
                        onChange={(e) => patch({ timeSlice: { ...d.timeSlice, sliceMinutes: e.target.value === '1' ? 1 : 5 } })}
                        options={[
                          { value: '1', label: '1 minute' },
                          { value: '5', label: '5 minutes' },
                        ]}
                      />
                    </Field>
                    <Field label="Slices without data">
                      <Select
                        value={d.timeSlice.noData}
                        onChange={(e) => patch({ timeSlice: { ...d.timeSlice, noData: e.target.value as TimeSliceSli['noData'] } })}
                        options={[
                          { value: 'skip', label: 'Are left out' },
                          { value: 'good', label: 'Count as good' },
                          { value: 'bad', label: 'Count as bad' },
                        ]}
                      />
                    </Field>
                  </FormGrid>
                </>
              )}

              {!monitorBased(d.sliType) && (
                <FormGrid>
                  <Field label="Group by" hint="Up to 3 tags or attributes: one SLI and budget per value.">
                    <TagInput
                      value={d.groupBy}
                      onChange={(v) => patch({ groupBy: v.slice(0, 3) })}
                      placeholder="service, env, @http.route…"
                      suggestions={groupSuggestions(d)}
                      max={3}
                    />
                  </Field>
                  {grouped && (
                    <Field label="Group limit" hint="The busiest groups are tracked.">
                      <NumberInput value={d.groupLimit} onChange={(v) => patch({ groupLimit: v })} min={1} max={100} />
                    </Field>
                  )}
                </FormGrid>
              )}
            </FormSection>

            <FormSection title="Objective" description="The share of good that must be met over the window. The rest is the error budget.">
              <FormGrid>
                <Field label="Target" required hint={d.target !== null ? targetHint(d, d.target) : undefined}>
                  <NumberInput value={d.target} onChange={(v) => patch({ target: v })} min={50} max={99.999} step={0.01} suffix="%" />
                </Field>
                <Field label="Warning target" hint="Optional: show a warning while the SLI is under it but still meets the target.">
                  <NumberInput value={d.warningTarget} onChange={(v) => patch({ warningTarget: v })} min={50} max={99.9999} step={0.01} suffix="%" placeholder="None" />
                </Field>
              </FormGrid>
              <div className="flex flex-wrap gap-1.5">
                {[99, 99.5, 99.9, 99.95, 99.99].map((t) => (
                  <Button key={t} size="sm" variant={d.target === t ? 'primary' : 'secondary'} onClick={() => patch({ target: t })}>
                    {t}%
                  </Button>
                ))}
              </div>
            </FormSection>

            <FormSection title="Time window" description="Rolling windows always cover the last N days. Calendar windows reset every week, month or quarter.">
              <SegmentedControl<WindowType>
                value={d.windowType}
                onChange={(v) => patch({ windowType: v })}
                options={[
                  { value: 'rolling', label: 'Rolling' },
                  { value: 'calendar', label: 'Calendar' },
                ]}
              />
              {d.windowType === 'rolling' ? (
                <div className="flex flex-wrap items-end gap-2">
                  <Field label="Days" className="w-32">
                    <NumberInput value={d.windowDays} onChange={(v) => patch({ windowDays: v })} min={1} max={90} />
                  </Field>
                  {ROLLING_PRESETS.map((n) => (
                    <Button key={n} size="sm" variant={d.windowDays === n ? 'primary' : 'secondary'} onClick={() => patch({ windowDays: n })} className="mb-0.5">
                      {pluralize(n, 'day')}
                    </Button>
                  ))}
                </div>
              ) : (
                <FormGrid>
                  <Field label="Period">
                    <Select
                      value={d.calendarUnit}
                      onChange={(e) => patch({ calendarUnit: e.target.value as CalendarUnit })}
                      options={CALENDAR_UNITS.map((u) => ({ value: u, label: `Calendar ${u}` }))}
                    />
                  </Field>
                  <Field label="Time zone" hint="When the period starts.">
                    <TimezoneSelect value={d.timezone} onChange={(tz) => patch({ timezone: tz })} />
                  </Field>
                </FormGrid>
              )}
            </FormSection>

            <FormSection title="Alerting" description="Multi-window burn-rate policies open alerts on the service, which pages through its escalation policy.">
              <FormGrid>
                <Field label="Service" hint="Alerts and incidents go to this on-call service; its releases freeze when a policy says so.">
                  <MultiSelect single options={serviceOptions} value={d.serviceId ? [d.serviceId] : []} onChange={(v) => patch({ serviceId: v[0] ?? '' })} placeholder="No service" emptyText="No services" />
                </Field>
                <Field label="Team">
                  <Input value={d.team} onChange={(e) => patch({ team: e.target.value })} placeholder="payments" />
                </Field>
              </FormGrid>
              <Toggle
                checked={d.burnAlert && !!d.serviceId}
                disabled={!d.serviceId}
                onChange={(v) => patch({ burnAlert: v })}
                label="Open alerts and page"
                description={d.serviceId ? 'Page and ticket policies open alerts on the service.' : 'Pick a service to page. Without one, policies only notify channels.'}
              />
              <AlertPolicyEditor
                policies={d.alertPolicies}
                onChange={(v) => patch({ alertPolicies: v })}
                grouped={grouped}
                channels={channelOptions}
                legacy={d.burnAlert && !d.alertPolicies.length}
                windowDays={windowDaysOf(d)}
                budgetName={d.windowType === 'calendar' ? `a ${d.calendarUnit}'s budget` : `the ${windowDaysOf(d)}-day budget`}
              />
            </FormSection>

            <FormSection title="Error budget policy" description="What happens automatically when the budget runs low or out: freeze releases, declare an incident, notify, call a webhook.">
              <BudgetPolicyEditor policies={d.budgetPolicies} onChange={(v) => patch({ budgetPolicies: v })} channels={channelOptions} hasService={!!d.serviceId} />
            </FormSection>

            <FormSection title="Details">
              <Field label="Name" required>
                <Input value={d.name} onChange={(e) => patch({ name: e.target.value })} placeholder="Checkout availability" autoFocus={!id} />
              </Field>
              <Field label="Description">
                <Textarea value={d.description} onChange={(e) => patch({ description: e.target.value })} rows={3} placeholder="What the SLO protects and who to talk to." />
              </Field>
              <Field label="Tags">
                <TagInput value={d.tags} onChange={(v) => patch({ tags: v })} placeholder="tier:1, journey:checkout…" />
              </Field>
              <Toggle checked={d.enabled} onChange={(v) => patch({ enabled: v })} label="Enabled" description="Disabled SLOs keep their history but stop computing and alerting." />
            </FormSection>

            {tried && issues.length > 0 && (
              <div className="mb-4 rounded-lg border border-rose-500/30 bg-rose-500/[0.06] px-4 py-3 text-xs text-rose-200">
                <div className="mb-1 flex items-center gap-1.5 font-medium">
                  <TriangleAlert className="size-3.5" /> Fix these first
                </div>
                <ul className="list-disc space-y-0.5 pl-5">
                  {issues.map((i) => (
                    <li key={i}>{i}</li>
                  ))}
                </ul>
              </div>
            )}
            {definitionChanged && (
              <p className="mb-4 text-xs text-amber-300/90">The SLI definition or window changed: saving recomputes the SLO&apos;s history from raw data.</p>
            )}
            <div className="flex justify-end gap-2 border-t border-zinc-800/70 pt-5">
              <Button onClick={() => navigate(id ? `/slos/${id}` : '/slos')}>Cancel</Button>
              <Button variant="primary" loading={save.isPending} onClick={submit}>
                {id ? 'Save SLO' : 'Create SLO'}
              </Button>
            </div>
          </CardBody>
        </Card>
        <div className="xl:sticky xl:top-4">
          <PreviewPanel draft={d} />
        </div>
      </div>
    </>
  );
}

function windowDaysOf(d: Draft): number {
  if (d.windowType === 'calendar') return d.calendarUnit === 'week' ? 7 : d.calendarUnit === 'quarter' ? 91 : 30;
  return d.windowDays ?? 30;
}

function targetHint(d: Draft, target: number): string {
  const meaning = targetMeaning(d.sliType, target, windowDaysOf(d));
  if (d.sliType === 'ratio') return meaning;
  return `${meaning} ${d.windowType === 'calendar' ? `per ${d.calendarUnit}` : `in ${windowDaysOf(d)} days`}`;
}

function groupSuggestions(d: Draft): string[] {
  const src = d.sliType === 'ratio' ? d.ratio.total.source : d.timeSlice.query.source;
  if (src === 'rum') return [...RUM_SLI_FIELDS];
  if (src === 'spans') return ['service', 'resource', 'env', 'operation', '@http.route', '@http.status_code'];
  if (src === 'logs') return ['service', 'host', 'env', 'status'];
  return ['service', 'env', 'region', 'endpoint', 'status'];
}

// ---------------------------------------------------------------- queries

const QUERY_HINTS: Record<SliSource, { good: string; bad: string; total: string; value: string; help: string }> = {
  metrics: {
    good: 'sum:http.requests{service:checkout,outcome:success}.as_count()',
    bad: 'sum:http.requests{service:checkout,outcome:error}.as_count()',
    total: 'sum:http.requests{service:checkout}.as_count()',
    value: 'avg:http.request.duration.p95{service:checkout}',
    help: 'A metric expression: aggregation:metric{tag:value,…}',
  },
  spans: {
    good: 'service:checkout -status:error',
    bad: 'service:checkout status:error',
    total: 'service:checkout',
    value: 'service:checkout resource:"POST /pay"',
    help: 'A trace search: service:, resource:, status:error, @attribute:value',
  },
  logs: {
    good: 'service:checkout status:info',
    bad: 'service:checkout status:error',
    total: 'service:checkout',
    value: 'service:checkout',
    help: 'A log search: service:, status:, free text, @attribute:value',
  },
  rum: {
    good: 'service:shop @lcp:<2500',
    bad: 'service:shop @lcp:>=2500',
    total: 'service:shop',
    value: 'service:shop route:/checkout',
    help: `A page-view search on ${RUM_SLI_FIELDS.slice(0, 6).join(', ')}… and ${RUM_SLI_MEASURES.slice(0, 3).join(', ')}…`,
  },
};

const MEASURE_FIELDS: Record<SliSource, string[]> = { metrics: [], spans: ['@duration'], logs: ['@duration'], rum: [...RUM_SLI_MEASURES] };

function QueryField({
  label,
  role,
  value,
  onChange,
  withMeasure,
}: {
  label: string;
  role: 'good' | 'bad' | 'total' | 'value';
  value: SliQuery;
  onChange: (q: SliQuery) => void;
  withMeasure?: boolean;
}) {
  const hints = QUERY_HINTS[value.source];
  const setSource = (source: SliSource) => {
    const next: SliQuery = { ...value, source };
    if (withMeasure && source !== 'metrics' && !next.measure) next.measure = { agg: 'p95', field: MEASURE_FIELDS[source][0] ?? '' };
    onChange(next);
  };
  const listId = `measure-fields-${role}`;
  return (
    <Field label={label} required hint={hints.help}>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select
          className="sm:w-40"
          aria-label={`${label} source`}
          value={value.source}
          onChange={(e) => setSource(e.target.value as SliSource)}
          options={SLI_SOURCES.map((s) => ({ value: s, label: SLI_SOURCE_LABEL[s] }))}
        />
        <Input mono className="flex-1" value={value.query} onChange={(e) => onChange({ ...value, query: e.target.value })} placeholder={hints[role]} aria-label={`${label} query`} />
      </div>
      {(value.source === 'spans' || (withMeasure && value.source !== 'metrics')) && (
        <div className="flex flex-wrap items-center gap-3">
          {withMeasure && (
            <>
              <Select
                inputSize="sm"
                className="w-32"
                aria-label="Aggregation"
                value={value.measure?.agg ?? 'p95'}
                onChange={(e) => onChange({ ...value, measure: { agg: e.target.value as MeasureAgg, field: value.measure?.field } })}
                options={MEASURE_AGGS.map((a) => ({ value: a, label: a }))}
              />
              {needsField(value.measure?.agg ?? 'p95') && (
                <>
                  <div className="w-44">
                    <Input
                      inputSize="sm"
                      mono
                      list={listId}
                      aria-label="Field"
                      value={value.measure?.field ?? ''}
                      onChange={(e) => onChange({ ...value, measure: { agg: value.measure?.agg ?? 'p95', field: e.target.value } })}
                      placeholder="@duration"
                    />
                  </div>
                  <datalist id={listId}>
                    {MEASURE_FIELDS[value.source].map((f) => (
                      <option key={f} value={f} />
                    ))}
                  </datalist>
                </>
              )}
              <span className="text-xs text-zinc-500">per slice</span>
            </>
          )}
          {value.source === 'spans' && (
            <Checkbox checked={!!value.entryOnly} onChange={(v) => onChange({ ...value, entryOnly: v })} label="Service entry spans only (one per request)" />
          )}
        </div>
      )}
    </Field>
  );
}

// ---------------------------------------------------------------- policies

const ACTION_LABEL: Record<SloAlertPolicy['action'], string> = { page: 'Page', ticket: 'Ticket (low urgency)', notify: 'Notify channels' };
const WINDOW_CHOICES = [5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320, 10080];

function AlertPolicyEditor({
  policies,
  onChange,
  grouped,
  channels,
  legacy,
  windowDays,
  budgetName,
}: {
  policies: SloAlertPolicy[];
  onChange: (p: SloAlertPolicy[]) => void;
  grouped: boolean;
  channels: { value: string; label: string; hint?: string }[];
  legacy: boolean;
  windowDays: number;
  budgetName: string;
}) {
  const set = (i: number, p: Partial<SloAlertPolicy>) => onChange(policies.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const ids = policies.map((p) => p.id);
  const addBurn = () =>
    onChange([...policies, { id: uniqueId('burn', ids), name: 'Burn rate', kind: 'burn', longWindowMinutes: 60, shortWindowMinutes: 5, burnRate: 14.4, action: 'page', enabled: true }]);
  const addBudget = () => onChange([...policies, { id: uniqueId('budget', ids), name: 'Budget running low', kind: 'budget', budgetBelow: 0.25, action: 'notify', enabled: true }]);
  const windowOptions = (current?: number) =>
    [...new Set([...WINDOW_CHOICES, ...(current ? [current] : [])])].sort((a, b) => a - b).map((m) => ({ value: String(m), label: minutesLabel(m) }));

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span className="text-xs font-medium text-zinc-300">Alert policies</span>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" icon={<RotateCcw />} onClick={() => onChange(defaultAlertPolicies())}>
            Recommended
          </Button>
          <Button size="sm" icon={<Plus />} onClick={addBurn}>
            Burn rate
          </Button>
          <Button size="sm" icon={<Plus />} onClick={addBudget}>
            Budget left
          </Button>
        </div>
      </div>
      {legacy && (
        <p className="rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
          No policies: this SLO pages with the original fast-burn rule (14.4× over 1 hour and 5 minutes). Use the recommended policies for slow burns too.
        </p>
      )}
      {!policies.length && !legacy && <p className="text-xs text-zinc-500">No alert policies: the SLO is tracked but never alerts.</p>}
      {policies.map((p, i) => (
        <div key={i} className={clsx('rounded-lg border border-zinc-800 p-3', !p.enabled && 'opacity-60')}>
          <div className="flex items-start gap-2">
            <div className="flex h-7 items-center">
              <Toggle size="sm" checked={p.enabled} onChange={(v) => set(i, { enabled: v })} />
            </div>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
              <Input inputSize="sm" className="min-w-40 flex-1" value={p.name} onChange={(e) => set(i, { name: e.target.value })} aria-label="Policy name" />
              <Select
                inputSize="sm"
                className="w-44"
                aria-label="Action"
                value={p.action}
                onChange={(e) => set(i, { action: e.target.value as SloAlertPolicy['action'] })}
                options={(Object.keys(ACTION_LABEL) as SloAlertPolicy['action'][]).map((a) => ({ value: a, label: ACTION_LABEL[a] }))}
              />
            </div>
            <IconButton size="sm" label="Remove policy" onClick={() => onChange(policies.filter((_, j) => j !== i))}>
              <Trash2 />
            </IconButton>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            {p.kind === 'burn' ? (
              <>
                <span>Fire when both the last</span>
                <Select
                  inputSize="sm"
                  className="w-20"
                  aria-label="Long window"
                  value={String(p.longWindowMinutes ?? 60)}
                  onChange={(e) => {
                    const long = Number(e.target.value);
                    set(i, { longWindowMinutes: long, shortWindowMinutes: Math.max(1, Math.round(long / 12)) });
                  }}
                  options={windowOptions(p.longWindowMinutes)}
                />
                <span>and</span>
                <Select
                  inputSize="sm"
                  className="w-20"
                  aria-label="Short window"
                  value={String(p.shortWindowMinutes ?? Math.max(1, Math.round((p.longWindowMinutes ?? 60) / 12)))}
                  onChange={(e) => set(i, { shortWindowMinutes: Number(e.target.value) })}
                  options={windowOptions(p.shortWindowMinutes ?? Math.max(1, Math.round((p.longWindowMinutes ?? 60) / 12)))}
                />
                <span>burn at least</span>
                <NumberInput inputSize="sm" className="w-28" value={p.burnRate ?? null} onChange={(v) => set(i, { burnRate: v ?? undefined })} min={0.1} step={0.1} suffix="×" />
                {p.burnRate && p.longWindowMinutes ? (
                  <span className="text-zinc-500">≈ {formatPct(Math.min(100, ((p.burnRate * p.longWindowMinutes) / (windowDays * 1440)) * 100), 1)} of {budgetName}</span>
                ) : null}
              </>
            ) : (
              <>
                <span>Fire when less than</span>
                <NumberInput
                  inputSize="sm"
                  className="w-24"
                  value={p.budgetBelow === undefined ? null : Math.round(p.budgetBelow * 1000) / 10}
                  onChange={(v) => set(i, { budgetBelow: v === null ? undefined : v / 100 })}
                  min={-100}
                  max={100}
                  step={5}
                  suffix="%"
                />
                <span>of the error budget is left</span>
              </>
            )}
          </div>
          {(p.action === 'notify' || p.channelIds?.length || grouped) && (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <div className="min-w-60 flex-1">
                <MultiSelect
                  options={channels}
                  value={p.channelIds ?? []}
                  onChange={(v) => set(i, { channelIds: v.length ? v : undefined })}
                  placeholder={p.action === 'notify' ? 'Channels to notify…' : 'Also notify channels…'}
                  emptyText="No channels"
                />
              </div>
              {grouped && <Checkbox checked={!!p.perGroup} onChange={(v) => set(i, { perGroup: v || undefined })} label="One alert per group" />}
              {p.enabled && p.action === 'notify' && !p.channelIds?.length && <p className="basis-full text-xs text-amber-300">Choose a channel, or nobody is told.</p>}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function BudgetPolicyEditor({
  policies,
  onChange,
  channels,
  hasService,
}: {
  policies: SloBudgetPolicy[];
  onChange: (p: SloBudgetPolicy[]) => void;
  channels: { value: string; label: string; hint?: string }[];
  hasService: boolean;
}) {
  const set = (i: number, p: Partial<SloBudgetPolicy>) => onChange(policies.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const ids = policies.map((p) => p.id);
  const add = (preset: 'freeze' | 'warn') =>
    onChange([
      ...policies,
      preset === 'freeze'
        ? { id: uniqueId('freeze', ids), name: 'Freeze releases when the budget is exhausted', when: 'exhausted', freeze: true, declareIncident: false, enabled: true }
        : { id: uniqueId('at-risk', ids), name: 'Warn at 25% budget left', when: 'at_risk', threshold: 0.25, enabled: true },
    ]);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" icon={<Snowflake />} onClick={() => add('freeze')}>
          Release freeze
        </Button>
        <Button size="sm" icon={<BellRing />} onClick={() => add('warn')}>
          Low-budget warning
        </Button>
      </div>
      {!policies.length && <p className="text-xs text-zinc-500">No error budget policies.</p>}
      {policies.map((p, i) => (
        <div key={i} className={clsx('rounded-lg border border-zinc-800 p-3', !p.enabled && 'opacity-60')}>
          <div className="flex flex-wrap items-center gap-2">
            <Toggle size="sm" checked={p.enabled} onChange={(v) => set(i, { enabled: v })} />
            <Input inputSize="sm" className="min-w-40 flex-1" value={p.name} onChange={(e) => set(i, { name: e.target.value })} aria-label="Policy name" />
            <IconButton size="sm" label="Remove policy" onClick={() => onChange(policies.filter((_, j) => j !== i))}>
              <Trash2 />
            </IconButton>
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span>When</span>
            <Select
              inputSize="sm"
              className="w-56"
              aria-label="When"
              value={p.when}
              onChange={(e) => set(i, { when: e.target.value as SloBudgetPolicy['when'], threshold: e.target.value === 'at_risk' ? (p.threshold ?? 0.25) : undefined })}
              options={[
                { value: 'exhausted', label: 'budget is exhausted' },
                { value: 'at_risk', label: 'budget left falls below' },
              ]}
            />
            {p.when === 'at_risk' && (
              <NumberInput
                inputSize="sm"
                className="w-24"
                value={Math.round((p.threshold ?? 0.25) * 1000) / 10}
                onChange={(v) => set(i, { threshold: v === null ? undefined : v / 100 })}
                min={0}
                max={100}
                step={5}
                suffix="%"
              />
            )}
          </div>
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            <Checkbox
              checked={!!p.freeze}
              onChange={(v) => set(i, { freeze: v || undefined })}
              disabled={!hasService}
              label={hasService ? 'Freeze releases of the service' : 'Freeze releases (needs a service)'}
            />
            <div className="flex items-center gap-2">
              <Checkbox checked={!!p.declareIncident} onChange={(v) => set(i, { declareIncident: v || undefined })} label="Declare an incident" />
              {p.declareIncident && (
                <Select
                  inputSize="sm"
                  className="w-28"
                  aria-label="Incident severity"
                  value={p.incidentSeverity ?? 'SEV-3'}
                  onChange={(e) => set(i, { incidentSeverity: e.target.value as IncidentSeverity })}
                  options={INCIDENT_SEVERITIES.filter((s) => s !== 'unknown').map((s) => ({ value: s, label: s }))}
                />
              )}
            </div>
            <MultiSelect
              options={channels}
              value={p.notifyChannelIds ?? []}
              onChange={(v) => set(i, { notifyChannelIds: v.length ? v : undefined })}
              placeholder="Notify channels…"
              emptyText="No channels"
            />
            <Input inputSize="sm" mono value={p.webhookUrl ?? ''} onChange={(e) => set(i, { webhookUrl: e.target.value || undefined })} placeholder="Webhook URL (optional)" />
          </div>
          <p className="mt-2 text-[11px] text-zinc-500">{describeBudgetPolicy(p)}</p>
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- preview

function PreviewPanel({ draft }: { draft: Draft }) {
  const issues = sliProblems(draft);
  const ready = issues.length === 0;
  // Only complete definitions are debounced, so a stale half-typed body is never sent.
  const body = useDebounced(ready ? JSON.stringify(definitionBody(draft)) : '', 600);
  const preview = useQuery({
    queryKey: ['slo-preview', body],
    queryFn: () => sloApi.preview(JSON.parse(body) as Partial<SloBody>),
    enabled: ready && body !== '',
    retry: false,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
  const p = preview.data;
  const target = draft.target ?? 99.9;
  const series = (p?.series ?? []).map((s) => ({ t: s.t, sli: s.sli }));
  const known = series.filter((s) => s.sli !== null).map((s) => s.sli as number);
  const floor = known.length ? Math.max(0, Math.min(target - 0.5, Math.floor(Math.min(...known) * 10) / 10)) : target - 1;
  const axis = sliTicks(floor, 3);
  const days = p ? Math.round((p.to - p.from) / 86_400_000) : null;

  return (
    <Card>
      <CardBody className="p-4">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <div className="text-[13px] font-semibold text-zinc-100">Preview</div>
            <div className="text-[11px] text-zinc-500">{days ? `What this SLI measured over the last ${pluralize(days, 'day')}` : 'What this SLI measured recently'}</div>
          </div>
          {preview.isFetching && <Spinner />}
        </div>
        {!ready ? (
          <ul className="space-y-1 text-xs text-zinc-500">
            {issues.map((i) => (
              <li key={i}>• {i}</li>
            ))}
          </ul>
        ) : preview.error ? (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/[0.06] px-3 py-2 text-xs text-rose-200">{errorMessage(preview.error)}</div>
        ) : !p ? (
          <div className="py-8 text-center text-xs text-zinc-500">Computing…</div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="text-[11px] text-zinc-500">SLI</div>
                <div className="tabular text-xl font-semibold text-zinc-100">{p.sli === null ? '—' : `${p.sli.toFixed(3)}%`}</div>
                <Badge tone={STATE_TONE[p.state]} className="mt-1">
                  {p.state === 'ok' ? `Meets ${target}%` : SLO_STATE_LABEL[p.state]}
                </Badge>
              </div>
              <div>
                <div className="text-[11px] text-zinc-500">Budget left (at this rate)</div>
                <div className="tabular text-xl font-semibold text-zinc-100">{budgetLeft(p.budgetRemaining, 1)}</div>
                <BudgetBar remaining={p.budgetRemaining} className="mt-2" />
              </div>
            </div>
            <div className="text-[11px] text-zinc-500">
              {formatNumber(p.good)} good of {formatNumber(p.total)} {p.sliceMinutes ? `${p.sliceMinutes}-minute slices` : SLI_TYPE_META[draft.sliType].unit} ·{' '}
              {windowLabel({ windowType: draft.windowType, windowDays: draft.windowDays ?? 30, calendarUnit: draft.calendarUnit, timezone: draft.timezone })} window
            </div>
            {known.length > 1 && (
              <div className="h-36">
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <AreaChart data={series} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
                    <defs>
                      <linearGradient id="slo-preview" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#818cf8" stopOpacity={0.35} />
                        <stop offset="100%" stopColor="#818cf8" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <CartesianGrid {...GRID_PROPS} />
                    <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} {...AXIS_PROPS} tickFormatter={(v: number) => new Date(v).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} minTickGap={40} />
                    <YAxis {...AXIS_PROPS} width={56} domain={[axis[0]!, 100]} ticks={axis} allowDataOverflow tickFormatter={(v: number) => `${Number(v.toFixed(4))}%`} />
                    <Tooltip content={(tp) => <ChartTooltip props={tp} title={(l) => formatDateTime(Number(l))} format={(v) => `${v.toFixed(3)}%`} />} />
                    <ReferenceLine y={target} stroke="#fbbf24" strokeDasharray="4 4" strokeOpacity={0.8} />
                    <Area type="stepAfter" dataKey="sli" name="Hourly SLI" stroke="#818cf8" strokeWidth={1.5} fill="url(#slo-preview)" connectNulls={false} isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            )}
            {p.total === 0 && <p className="text-xs text-amber-300/90">No data matched: check the queries or monitors.</p>}
            {p.groups.length > 0 && (
              <div>
                <div className="mb-1 text-[11px] font-medium text-zinc-400">Worst groups</div>
                <div className="divide-y divide-zinc-800/70 rounded-md border border-zinc-800">
                  {p.groups.slice(0, 8).map((g) => (
                    <div key={g.grp} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
                      <span className="truncate text-zinc-300" title={g.label}>
                        {g.label}
                      </span>
                      <span className={clsx('tabular shrink-0', g.sli !== null && g.sli < target ? 'text-rose-300' : 'text-zinc-400')}>
                        {g.sli === null ? '—' : `${g.sli.toFixed(3)}%`}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {p.warnings.map((w) => (
              <p key={w} className="flex gap-1.5 text-xs text-amber-300/90">
                <TriangleAlert className="mt-0.5 size-3.5 shrink-0" /> {w}
              </p>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}
