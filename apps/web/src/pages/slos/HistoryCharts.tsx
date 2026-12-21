import { Target } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { formatSli, windowShortLabel } from '@shared/slo';
import { formatNumber } from '../../lib/format';
import { AXIS_PROPS, ChartTooltip, GRID_PROPS } from '../../components/charts';
import { EmptyState, ErrorState, LoadingState, SectionCard } from '../../components/data';
import { SegmentedControl, Select } from '../../components/form';
import { Card, Spinner } from '../../components/ui';
import { useSloHistory } from './api';
import { safeTimezone, sliTicks, sliUnit } from './parts';
import type { SloDetailData } from './types';

type Range = 'window' | '24h' | '7d' | '30d' | '90d';

const HOUR = 3_600_000;

function tickFormat(bucket: 'hour' | 'day', tz: string, spanMs: number) {
  return (v: number | string) => {
    const d = new Date(Number(v));
    if (Number.isNaN(d.getTime())) return '';
    if (bucket === 'day') return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: tz });
    if (spanMs <= 36 * HOUR) return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: tz });
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', timeZone: tz });
  };
}

function titleFormat(bucket: 'hour' | 'day', tz: string) {
  return (v: string | number | undefined) => {
    const d = new Date(Number(v));
    if (v === undefined || Number.isNaN(d.getTime())) return '';
    if (bucket === 'day') return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: tz });
    const end = new Date(d.getTime() + HOUR);
    const from = d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: tz });
    return `${from} – ${end.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', timeZone: tz })}`;
  };
}

/** Round budget-axis ticks from 0% (or below, once breached) to 100%, at most about six of them. */
function budgetTicks(values: number[]): number[] {
  let lo = 0;
  for (const v of values) if (Number.isFinite(v)) lo = Math.min(lo, v);
  let step = 25;
  for (let i = 0; 100 / step - Math.floor(lo / step) > 6; i++) step *= [2, 2, 2.5][i % 3]!;
  const ticks: number[] = [];
  for (let v = Math.floor(lo / step) * step; v < 100; v += step) ticks.push(v);
  return [...ticks, 100];
}

/** Budget, SLI and bad-unit charts of an SLO (or one of its groups) over its window or a fixed range. */
export function HistoryCharts({ slo, group, onGroup }: { slo: SloDetailData; group: string; onGroup: (grp: string) => void }) {
  const [range, setRange] = useState<Range>('window');
  const history = useSloHistory(slo.id, range, group);
  const tz = safeTimezone(slo.timezone);
  const unit = sliUnit(slo.sliType);
  const h = history.data;
  const bucket = h?.bucket ?? 'day';
  const data = useMemo(
    () =>
      (h?.points ?? []).map((p) => ({
        t: p.t,
        budget: p.budgetRemaining === null ? null : p.budgetRemaining * 100,
        sli: p.sli,
        windowSli: p.windowSli,
        bad: Math.max(0, p.total - p.good),
        total: p.total,
      })),
    [h],
  );
  const hasData = data.some((d) => d.total > 0);
  const tick = tickFormat(bucket, tz, h ? h.to - h.from : 0);
  const title = titleFormat(bucket, tz);
  const groups = slo.status.groups ?? [];
  const windowShort = windowShortLabel(slo);
  const ranges: Array<{ value: Range; label: string }> = [
    { value: 'window', label: windowShort },
    ...(['24h', '7d', '30d', '90d'] as const).filter((r) => r !== windowShort).map((r) => ({ value: r, label: r })),
  ];
  // keep the target and the window SLI in view; deep dips of single buckets are clipped (the tooltip has them)
  const lows = data.map((d) => d.windowSli).filter((v): v is number => v !== null);
  const sliFloor = Math.max(0, Math.floor(Math.min(slo.target - 2 * (100 - slo.target), ...lows) * 100) / 100);
  const budgetAxis = budgetTicks(data.map((d) => d.budget).filter((v): v is number => v !== null));
  const sliAxis = sliTicks(sliFloor);
  const scope = group ? (groups.find((g) => g.grp === group)?.label ?? group) : null;
  const span = range === 'window' ? slo.status.windowLabel ?? windowShort : `the last ${range}`;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <SegmentedControl<Range> value={range} onChange={setRange} options={ranges} />
        {groups.length > 0 && (
          <Select
            aria-label="Group"
            className="w-64"
            value={group}
            onChange={(e) => onGroup(e.target.value)}
            placeholder="All groups"
            options={groups.map((g) => ({ value: g.grp, label: g.label }))}
          />
        )}
        {history.isFetching && <Spinner />}
        <span className="ml-auto text-[11px] text-zinc-500">
          {bucket === 'day' ? 'Daily' : 'Hourly'} buckets · {tz}
        </span>
      </div>

      {history.error ? (
        <ErrorState error={history.error} onRetry={() => void history.refetch()} />
      ) : !h ? (
        <LoadingState />
      ) : !hasData ? (
        <Card>
          <EmptyState
            icon={<Target />}
            title="No data in this range"
            description={slo.status.backfilling ? 'History is still being computed.' : `The charts fill in as ${unit} are recorded.`}
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <SectionCard
            title="Error budget remaining"
            description={`${scope ? `${scope}: c` : 'C'}umulative over ${span}; 0% means the objective is breached.`}
          >
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <AreaChart data={data} margin={{ top: 5, right: 8, left: -8, bottom: 0 }}>
                  <defs>
                    <linearGradient id="slo-budget-fill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--color-emerald-400)" stopOpacity={0.35} />
                      <stop offset="100%" stopColor="var(--color-emerald-400)" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid {...GRID_PROPS} />
                  <XAxis dataKey="t" {...AXIS_PROPS} tickFormatter={tick} minTickGap={40} />
                  <YAxis
                    {...AXIS_PROPS}
                    width={52}
                    tickFormatter={(v: number) => `${Math.round(v)}%`}
                    ticks={budgetAxis}
                    domain={[budgetAxis[0], budgetAxis[budgetAxis.length - 1]]}
                  />
                  <Tooltip content={(p) => <ChartTooltip props={p} title={title} format={(v) => `${v.toFixed(1)}%`} />} />
                  <ReferenceLine y={0} stroke="#f43f5e" strokeDasharray="4 4" strokeOpacity={0.7} />
                  <Area
                    type="monotone"
                    dataKey="budget"
                    name="Budget left"
                    stroke="var(--color-emerald-400)"
                    strokeWidth={1.75}
                    fill="url(#slo-budget-fill)"
                    connectNulls
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </SectionCard>

          <SectionCard
            title="SLI"
            description={`Per ${bucket} and window to date, against the ${slo.target}% target${slo.warningTarget !== null ? ` (warning under ${slo.warningTarget}%)` : ''}.`}
          >
            <div className="h-56">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <LineChart data={data} margin={{ top: 5, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid {...GRID_PROPS} />
                  <XAxis dataKey="t" {...AXIS_PROPS} tickFormatter={tick} minTickGap={40} />
                  <YAxis {...AXIS_PROPS} width={60} domain={[sliAxis[0]!, 100]} ticks={sliAxis} allowDataOverflow tickFormatter={(v: number) => `${Number(v.toFixed(4))}%`} />
                  <Tooltip content={(p) => <ChartTooltip props={p} title={title} format={(v) => formatSli(v, 3)} />} />
                  <ReferenceLine y={slo.target} stroke="var(--color-amber-400)" strokeDasharray="4 4" strokeOpacity={0.8} />
                  {slo.warningTarget !== null && <ReferenceLine y={slo.warningTarget} stroke="var(--color-zinc-400)" strokeDasharray="2 4" strokeOpacity={0.6} />}
                  <Line type="monotone" dataKey="sli" name={bucket === 'day' ? 'Daily SLI' : 'Hourly SLI'} stroke="var(--color-zinc-500)" strokeWidth={1.25} dot={false} isAnimationActive={false} />
                  <Line type="monotone" dataKey="windowSli" name="Window SLI" stroke="var(--color-indigo-400)" strokeWidth={2} dot={false} connectNulls isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          </SectionCard>

          <SectionCard className="xl:col-span-2" title={`Bad ${unit}`} description={`Bad ${unit} per ${bucket}${scope ? ` in ${scope}` : ''}: each one spends error budget.`}>
            <div className="h-40">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <BarChart data={data} margin={{ top: 5, right: 8, left: 0, bottom: 0 }} barCategoryGap={2}>
                  <CartesianGrid {...GRID_PROPS} />
                  <XAxis dataKey="t" {...AXIS_PROPS} tickFormatter={tick} minTickGap={40} />
                  <YAxis {...AXIS_PROPS} width={52} allowDecimals={false} tickFormatter={(v: number) => formatNumber(v)} />
                  <Tooltip
                    cursor={{ fill: 'rgba(255,255,255,0.04)' }}
                    content={(p) => <ChartTooltip props={p} title={title} format={(v) => formatNumber(v)} />}
                  />
                  <Bar dataKey="bad" name={`Bad ${unit}`} fill="#f43f5e" fillOpacity={0.75} radius={[2, 2, 0, 0]} isAnimationActive={false} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </SectionCard>
        </div>
      )}
    </div>
  );
}
