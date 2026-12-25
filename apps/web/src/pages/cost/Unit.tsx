import { clsx } from 'clsx';
import { Gauge, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from 'recharts';
import { COST_METRIC_HINTS, COST_METRIC_LABELS, COST_METRICS, formatBucket, formatCost, type CostMetric, type CostUnitMetric, type CostUnitPoint, type CostUnitSeries } from '@shared/cost';
import type { TelemetryQuery } from '@shared/query';
import { AXIS_PROPS, BAR_CURSOR, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat } from '../../components/data';
import { Field, FormGrid, Input, NumberInput, Select } from '../../components/form';
import { Menu, Modal } from '../../components/overlay';
import { Badge, Button, Card, IconButton } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { confirmDialog } from '../../lib/confirm';
import { formatCompact, formatNumber } from '../../lib/format';
import { useAction, useDebounced, useDocumentTitle } from '../../lib/hooks';
import { costApi, useUnitMetrics, useUnitPreview, useUnitSeries, type CostRange, type CostUnitMetricInput } from './api';
import { axisMoney, CostNav, Delta, FilterChips, FilterEditor, money, niceTicks, RangePicker, shortDay, Sparkline, TelemetryQueryEditor, useCostRange, useRecentRange } from './parts';

/** Cost per unit keeps its precision for fractions of a cent. */
export function perUnit(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v >= 10) return formatCost(v);
  if (v >= 0.1) return `$${v.toFixed(3)}`;
  if (v >= 0.001) return `$${v.toFixed(4)}`;
  return `$${v.toPrecision(2)}`;
}

/** Lets a long query wrap after its punctuation rather than in the middle of a name. */
const breakable = (text: string) => text.split(/(?<=[{},.:])/).flatMap((part, i) => (i ? [<wbr key={i} />, part] : [part]));

const axisPerUnit = (v: number) => (v === 0 ? '$0' : perUnit(v).replace(/(\.\d{2}\d*?)0+$/, '$1'));

export default function UnitEconomics() {
  useDocumentTitle('Unit economics');
  const responder = useCan('responder');
  const range = useCostRange('30d');
  const metrics = useUnitMetrics();
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ metric?: CostUnitMetric } | null>(null);
  const remove = useAction((id: string) => costApi.deleteUnit(id), { invalidate: [['cost']], success: 'Unit metric deleted' });

  const list = metrics.data?.metrics ?? [];
  const current = list.find((m) => m.id === selected) ?? list[0];
  const span: CostRange = { from: range.from, to: range.to };

  return (
    <>
      <PageHeader
        icon={<Gauge />}
        title="Unit economics"
        description="Cost per order, request, conversation or customer: a slice of the bill divided by a business metric from your telemetry, so efficiency shows apart from growth."
        actions={
          <>
            <RangePicker range={range} />
            {responder && (
              <Button variant="primary" icon={<Plus />} onClick={() => setEditing({})}>
                New unit metric
              </Button>
            )}
          </>
        }
      />
      <CostNav />
      {metrics.error ? (
        <ErrorState error={metrics.error} onRetry={() => void metrics.refetch()} />
      ) : metrics.isLoading ? (
        <LoadingState />
      ) : !list.length || !current ? (
        <Card>
          <EmptyState
            icon={<Gauge />}
            title="No unit metrics yet"
            description="Pick the costs to count (say, the checkout service) and a telemetry query for the units (say, sum:orders.placed). Opsvorn divides one by the other every day."
            action={
              responder && (
                <Button variant="primary" icon={<Plus />} onClick={() => setEditing({})}>
                  Create a unit metric
                </Button>
              )
            }
          />
        </Card>
      ) : (
        <div className="space-y-5">
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {list.map((m) => (
              <UnitCard
                key={m.id}
                metric={m}
                range={span}
                ready={range.ready}
                selected={m.id === current.id}
                onSelect={() => setSelected(m.id)}
                onEdit={responder ? () => setEditing({ metric: m }) : undefined}
                onDelete={
                  responder
                    ? async () => {
                        if (await confirmDialog({ title: `Delete "${m.name}"?`, message: 'The metric definition is removed; costs and telemetry are not touched.', confirmLabel: 'Delete', danger: true }))
                          remove.mutate(m.id);
                      }
                    : undefined
                }
              />
            ))}
          </div>
          <UnitDetail metric={current} range={span} ready={range.ready} />
        </div>
      )}
      {editing && <UnitEditor metric={editing.metric} onClose={() => setEditing(null)} />}
    </>
  );
}

function TargetBadge({ value, target }: { value: number | null; target: number | null }) {
  if (target === null || value === null) return null;
  return value > target ? <Badge tone="rose">Above target</Badge> : <Badge tone="emerald">On target</Badge>;
}

function UnitCard({
  metric,
  range,
  ready,
  selected,
  onSelect,
  onEdit,
  onDelete,
}: {
  metric: CostUnitMetric;
  range: CostRange;
  ready: boolean;
  selected: boolean;
  onSelect: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const series = useUnitSeries(metric.id, range, ready);
  const s = series.data;
  return (
    <Card
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onSelect()}
      className={clsx('cursor-pointer p-4 transition-colors', selected ? 'border-accent-500/60 bg-accent-500/[0.04]' : 'hover:border-zinc-700')}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium text-zinc-100">{metric.name}</div>
          <div className="text-xs text-zinc-500">Cost per {metric.unit}</div>
        </div>
        <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          <TargetBadge value={s?.totals.perUnit ?? null} target={metric.target} />
          {(onEdit || onDelete) && (
            <Menu
              trigger={({ toggle }) => (
                <IconButton label="Unit metric actions" size="sm" onClick={toggle}>
                  <MoreHorizontal />
                </IconButton>
              )}
              items={[
                ...(onEdit ? [{ label: 'Edit', icon: <Pencil />, onClick: onEdit }] : []),
                ...(onDelete ? [{ label: 'Delete', icon: <Trash2 />, danger: true, onClick: onDelete }] : []),
              ]}
            />
          )}
        </div>
      </div>
      <div className="mt-3 flex items-end justify-between gap-3">
        <div>
          <div className="tabular text-2xl font-semibold tracking-tight text-zinc-50">{s ? perUnit(s.totals.perUnit) : '…'}</div>
          <div className="mt-0.5 text-xs text-zinc-500">
            {s && s.previous.perUnit !== null ? (
              <>
                <Delta value={s.totals.perUnit} previous={s.previous.perUnit} /> vs {perUnit(s.previous.perUnit)} before
              </>
            ) : (
              'No earlier period to compare'
            )}
          </div>
        </div>
        {s && <Sparkline values={s.points.map((p) => p.perUnit)} width={110} height={32} color={metric.target !== null && (s.totals.perUnit ?? 0) > metric.target ? '#fb7185' : '#818cf8'} />}
      </div>
      <div className="mt-3 border-t border-zinc-800/80 pt-2 text-xs text-zinc-500">
        {s ? (
          <>
            {money(s.totals.cost)} for {formatCompact(s.totals.units)} {metric.unit}s{metric.target !== null && <> · target {perUnit(metric.target)}</>}
          </>
        ) : series.error ? (
          <span className="text-rose-300">Could not compute</span>
        ) : (
          'Computing…'
        )}
      </div>
    </Card>
  );
}

function UnitDetail({ metric, range, ready }: { metric: CostUnitMetric; range: CostRange; ready: boolean }) {
  const series = useUnitSeries(metric.id, range, ready);
  const s = series.data;
  return (
    <SectionCard
      title={metric.name}
      description={
        s
          ? `${shortDay(s.from)} – ${shortDay(s.to)}: daily cost per ${metric.unit} (line)${metric.target !== null ? `, the ${perUnit(metric.target)} target (dashed)` : ''} and cost (bars)`
          : undefined
      }
      actions={<FilterChips filter={metric.filter} empty={<span className="text-xs text-zinc-500">All costs</span>} />}
    >
      {series.error ? (
        <ErrorState error={series.error} onRetry={() => void series.refetch()} />
      ) : !s ? (
        <LoadingState />
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={`Cost per ${metric.unit}`} value={perUnit(s.totals.perUnit)} sub={<TargetLine value={s.totals.perUnit} target={metric.target} />} />
            <Stat label="Cost" value={money(s.totals.cost)} sub={<><Delta value={s.totals.cost} previous={s.previous.cost} /> vs the period before</>} />
            <Stat label={`${metric.unit[0]!.toUpperCase()}${metric.unit.slice(1)}s`} value={formatCompact(s.totals.units)} sub={<><Delta value={s.totals.units} previous={s.previous.units} invert /> vs the period before</>} />
            <Stat label="Units query" value={<span className="block font-mono text-xs leading-5 font-normal text-zinc-300 [overflow-wrap:anywhere]">{metric.query.query ? breakable(metric.query.query) : '(all)'}</span>} sub={`${metric.query.source}, ${COST_METRIC_LABELS[metric.metric].toLowerCase()} cost`} />
          </div>
          <UnitChart points={s.points} unit={metric.unit} target={metric.target} />
          {s.warnings.length > 0 && (
            <ul className="space-y-1 text-xs text-amber-300/80">
              {s.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function TargetLine({ value, target }: { value: number | null; target: number | null }) {
  if (target === null) return <>No target set</>;
  if (value === null) return <>Target {perUnit(target)}</>;
  const diff = (value - target) / target;
  return (
    <span className={value > target ? 'text-rose-300' : 'text-emerald-300'}>
      {value > target ? `${Math.round(diff * 100)}% above` : `${Math.round(-diff * 100)}% below`} the {perUnit(target)} target
    </span>
  );
}

function UnitChart({ points, unit, target, height = 260 }: { points: CostUnitPoint[]; unit: string; target: number | null; height?: number }) {
  const ticks = niceTicks(Math.max(target ?? 0, ...points.map((p) => p.perUnit ?? 0)) * 1.08);
  // The cost axis gets as many steps as the unit axis so both sit on the same gridlines.
  const costStep = niceTicks(Math.max(0, ...points.map((p) => p.cost)) * 1.02, ticks.length - 1)[1] ?? 1;
  const costTicks = ticks.map((_, i) => Number((i * costStep).toPrecision(12)));
  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={points} margin={{ top: 12, right: 4, bottom: 0, left: 0 }}>
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={(d: string) => formatBucket(d, 'day')} minTickGap={28} interval="equidistantPreserveStart" />
          <YAxis yAxisId="unit" {...AXIS_PROPS} width={64} domain={[0, ticks[ticks.length - 1]!]} ticks={ticks} tickFormatter={axisPerUnit} />
          <YAxis yAxisId="cost" orientation="right" {...AXIS_PROPS} width={56} domain={[0, costTicks[costTicks.length - 1]!]} ticks={costTicks} tickFormatter={(v: number) => axisMoney(v)} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p: TooltipContentProps) => {
              if (!p.active || !p.payload?.length) return null;
              const row = p.payload[0]?.payload as CostUnitPoint;
              return (
                <div className="min-w-48 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60">
                  <div className="mb-1.5 font-medium text-zinc-300">{formatBucket(row.day, 'day')}</div>
                  <Row color="#818cf8" label={`Cost per ${unit}`} value={perUnit(row.perUnit)} />
                  <Row color="var(--color-zinc-700)" label="Cost" value={formatCost(row.cost)} />
                  <Row color="transparent" label={`${unit}s`} value={row.units === null ? 'No data' : formatNumber(Math.round(row.units))} />
                </div>
              );
            }}
          />
          <Bar yAxisId="cost" dataKey="cost" fill="var(--color-zinc-700)" radius={[2, 2, 0, 0]} isAnimationActive={false} maxBarSize={18} />
          <Line yAxisId="unit" dataKey="perUnit" type="monotone" stroke="#818cf8" strokeWidth={2} dot={false} connectNulls={false} isAnimationActive={false} />
          {target !== null && (
            <ReferenceLine yAxisId="unit" y={target} stroke="#fb7185" strokeDasharray="5 4" />
          )}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function Row({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 py-0.5">
      <span className="size-2 shrink-0 rounded-sm" style={{ background: color }} />
      <span className="flex-1 text-zinc-400">{label}</span>
      <span className="tabular font-medium text-zinc-100">{value}</span>
    </div>
  );
}

// ---------------------------------------------------------------- editor

function UnitEditor({ metric, onClose }: { metric?: CostUnitMetric; onClose: () => void }) {
  const [draft, setDraft] = useState<CostUnitMetricInput>(() => ({
    name: metric?.name ?? '',
    query: metric?.query ?? ({ source: 'metrics', query: '' } satisfies TelemetryQuery),
    unit: metric?.unit ?? '',
    filter: metric?.filter ?? {},
    metric: metric?.metric ?? 'effective',
    target: metric?.target ?? null,
  }));
  const set = (patch: Partial<CostUnitMetricInput>) => setDraft((d) => ({ ...d, ...patch }));
  const recent = useRecentRange(30);
  const body = useMemo(() => ({ query: draft.query, filter: draft.filter, metric: draft.metric, ...recent }), [draft.query, draft.filter, draft.metric, recent]);
  const debounced = useDebounced(body, 500);
  const hasQuery = debounced.query.source !== 'metrics' || debounced.query.query.trim().length > 0;
  const preview = useUnitPreview(debounced, hasQuery);
  const unit = draft.unit.trim() || 'unit';

  const problem = !draft.name.trim() ? 'Give the metric a name' : draft.query.source === 'metrics' && !draft.query.query.trim() ? 'Write the units query' : null;
  const save = useAction(
    () => {
      const b: CostUnitMetricInput = { ...draft, name: draft.name.trim(), unit: unit };
      return metric ? costApi.updateUnit(metric.id, b) : costApi.createUnit(b);
    },
    { invalidate: [['cost']], success: metric ? 'Unit metric saved' : 'Unit metric created', onSuccess: onClose },
  );

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      icon={<Gauge />}
      title={metric ? 'Edit unit metric' : 'New unit metric'}
      footer={
        <>
          {problem && <span className="mr-auto text-xs text-zinc-500">{problem}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => save.mutate()} loading={save.isPending} disabled={Boolean(problem)}>
            {metric ? 'Save' : 'Create'}
          </Button>
        </>
      }
    >
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,20rem)]">
        <div className="space-y-4">
          <FormGrid cols={2}>
            <Field label="Name" required>
              <Input value={draft.name} onChange={(e) => set({ name: e.target.value })} placeholder="Cost per order" />
            </Field>
            <Field label="Unit" hint="Singular, e.g. order, request, conversation">
              <Input value={draft.unit} onChange={(e) => set({ unit: e.target.value })} placeholder="order" />
            </Field>
          </FormGrid>
          <Field label="Units" hint="Summed per day. Metrics use the expression's value; logs and spans count matching events, or a measure.">
            <TelemetryQueryEditor value={draft.query} onChange={(query) => set({ query })} />
          </Field>
          <Field label="Costs to count" hint="Only costs matching every filter. No filters counts the whole bill.">
            <FilterEditor value={draft.filter} onChange={(filter) => set({ filter })} range={recent} />
          </Field>
          <FormGrid cols={2}>
            <Field label="Cost" hint={COST_METRIC_HINTS[draft.metric]}>
              <Select value={draft.metric} onChange={(e) => set({ metric: e.target.value as CostMetric })} options={COST_METRICS.map((m) => ({ value: m, label: COST_METRIC_LABELS[m] }))} />
            </Field>
            <Field label={`Target per ${unit}`} hint="Optional; shown on the chart">
              <NumberInput value={draft.target} onChange={(target) => set({ target: target && target > 0 ? target : null })} min={0} step={0.001} placeholder="0.05" suffix="USD" />
            </Field>
          </FormGrid>
        </div>
        <UnitPreviewPanel series={preview.data} loading={preview.isFetching} error={preview.error} enabled={hasQuery} unit={unit} target={draft.target} />
      </div>
    </Modal>
  );
}

function UnitPreviewPanel({ series, loading, error, enabled, unit, target }: { series?: CostUnitSeries; loading: boolean; error: Error | null; enabled: boolean; unit: string; target: number | null }) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
      <div className="text-[13px] font-semibold text-zinc-100">Last 30 days</div>
      {!enabled ? (
        <div className="flex flex-1 items-center justify-center py-10 text-center text-xs text-zinc-500">Write the units query to preview the cost per {unit}.</div>
      ) : error ? (
        <div className="py-10 text-center text-xs text-rose-300">{error.message}</div>
      ) : !series ? (
        <LoadingState label="Computing…" />
      ) : (
        <>
          <div>
            <div className="tabular text-2xl font-semibold text-zinc-50">{perUnit(series.totals.perUnit)}</div>
            <div className="text-xs text-zinc-500">per {unit}</div>
          </div>
          <UnitChart points={series.points} unit={unit} target={target} height={150} />
          <dl className="grid grid-cols-2 gap-y-1.5 text-xs">
            <dt className="text-zinc-500">Cost</dt>
            <dd className="tabular text-right text-zinc-200">{money(series.totals.cost)}</dd>
            <dt className="text-zinc-500">{unit}s</dt>
            <dd className="tabular text-right text-zinc-200">{formatNumber(Math.round(series.totals.units))}</dd>
            <dt className="text-zinc-500">Days with units</dt>
            <dd className="tabular text-right text-zinc-200">
              {series.points.filter((p) => p.units !== null).length} of {series.points.length}
            </dd>
          </dl>
          {series.warnings.length > 0 && (
            <ul className="space-y-1 text-xs text-amber-300/80">
              {series.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          )}
          {loading && <div className="text-xs text-zinc-500">Updating…</div>}
        </>
      )}
    </div>
  );
}
