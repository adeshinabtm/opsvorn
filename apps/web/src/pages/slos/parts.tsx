import { clsx } from 'clsx';
import { Activity, Clock, Gauge, Snowflake, Split } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { allowedErrorRate, budgetLeft, SLI_TYPE_META, windowLabel, type SliType, type SloState, type SloStatusInfo, type WindowLike } from '@shared/slo';
import { browserTimezone, formatCompact, formatDuration, formatNumber, timezones, pluralize } from '../../lib/format';
import { Select } from '../../components/form';
import { Badge, type BadgeTone } from '../../components/ui';

export type SloHealth = 'healthy' | 'at_risk' | 'burning' | 'breached' | 'no_data' | 'disabled';

export const SLO_HEALTH: Record<SloHealth, { label: string; tone: BadgeTone; text: string }> = {
  healthy: { label: 'Healthy', tone: 'emerald', text: 'text-emerald-300' },
  at_risk: { label: 'At risk', tone: 'amber', text: 'text-amber-300' },
  burning: { label: 'Burning fast', tone: 'orange', text: 'text-orange-300' },
  breached: { label: 'Breached', tone: 'rose', text: 'text-rose-300' },
  no_data: { label: 'No data', tone: 'slate', text: 'text-zinc-400' },
  disabled: { label: 'Disabled', tone: 'slate', text: 'text-zinc-500' },
};

interface HealthInput {
  enabled?: boolean;
  status: SloStatusInfo;
  pageBurnRate: number;
}

/** One word for an SLO: breached, burning fast (both fast-burn windows over the page rate), at risk… */
export function sloHealth(s: HealthInput): SloHealth {
  const st = s.status;
  if (s.enabled === false) return 'disabled';
  if (st.sli === null || st.budgetRemaining === null || st.state === 'no_data') return 'no_data';
  if (st.state === 'breached' || st.budgetRemaining <= 0) return 'breached';
  const b1h = st.burn?.['1h'] ?? st.burnRate1h;
  const b5m = st.burn?.['5m'] ?? st.burnRate5m;
  if ((b1h ?? 0) >= s.pageBurnRate && (b5m ?? 0) >= s.pageBurnRate) return 'burning';
  if (st.state === 'warning' || st.budgetRemaining < 0.25) return 'at_risk';
  return 'healthy';
}

export function SloHealthBadge({ slo }: { slo: HealthInput }) {
  const h = SLO_HEALTH[sloHealth(slo)];
  return <Badge tone={h.tone}>{h.label}</Badge>;
}

export const STATE_TONE: Record<SloState, BadgeTone> = { ok: 'emerald', warning: 'amber', breached: 'rose', no_data: 'slate' };

export function formatBurn(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  if (rate === 0) return '0×';
  return `${rate < 10 ? rate.toFixed(2) : rate.toFixed(1)}×`;
}

export function burnColor(rate: number | null | undefined, page: number): string {
  if (rate === null || rate === undefined) return 'text-zinc-500';
  if (rate >= page) return 'text-rose-300';
  if (rate >= 6) return 'text-orange-300';
  if (rate > 1) return 'text-amber-300';
  return 'text-zinc-300';
}

/** Remaining error budget as a fraction (1 = untouched, ≤ 0 = exhausted). */
export function BudgetBar({ remaining, className, size = 'sm' }: { remaining: number | null; className?: string; size?: 'sm' | 'lg' }) {
  const pct = remaining === null ? null : remaining * 100;
  const width = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  const color = pct === null ? 'bg-zinc-700' : pct > 50 ? 'bg-emerald-500' : pct > 25 ? 'bg-amber-400' : pct > 0 ? 'bg-orange-500' : 'bg-rose-500';
  return (
    <div className={clsx('flex items-center gap-2', className)}>
      <div className={clsx('flex-1 overflow-hidden rounded-full bg-zinc-800', size === 'lg' ? 'h-2.5' : 'h-1.5')}>
        <div className={clsx('h-full rounded-full transition-[width]', color)} style={{ width: `${width}%` }} />
      </div>
      <span
        className={clsx('tabular shrink-0 text-right', size === 'lg' ? 'w-20 text-sm' : 'w-14 text-xs', pct !== null && pct <= 0 ? 'text-rose-300' : 'text-zinc-300')}
        title={remaining !== null && remaining < 0 ? `${formatCompact(1 - remaining)}× the allowed budget has been used` : undefined}
      >
        {budgetLeft(remaining, 1)}
      </span>
    </div>
  );
}

/** How much downtime / how many failed checks a target allows over a window. */
export function allowance(target: number, windowDays: number): string {
  return formatDuration(((100 - target) / 100) * windowDays * 86_400);
}

/** What a target allows, in the SLI's own terms (events, downtime or bad time over the window). */
export function targetMeaning(sliType: SliType, target: number, windowDays: number): string {
  if (sliType === 'ratio') return `Up to 1 in ${pluralize(Math.round(1 / allowedErrorRate(target)), 'event')} may fail`;
  if (sliType === 'monitor') return `Allows ~${allowance(target, windowDays)} of downtime`;
  return `Allows ${allowance(target, windowDays)} of bad time`;
}

/** Round SLI-axis ticks from at or just below `floor` up to 100%, with at most `maxIntervals` gaps (5 means six ticks). */
export function sliTicks(floor: number, maxIntervals = 5): number[] {
  const lo = Math.max(0, Math.min(floor, 99.999));
  const step = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25].find((s) => (100 - lo) / s <= maxIntervals) ?? 25;
  const ticks: number[] = [];
  for (let i = Math.floor(lo / step + 1e-9); i <= Math.round(100 / step); i++) ticks.push(Number((i * step).toFixed(4)));
  return ticks;
}

const TYPE_ICON: Record<SliType, ReactNode> = {
  monitor: <Activity />,
  monitor_slice: <Clock />,
  ratio: <Split />,
  time_slice: <Gauge />,
};

export function SliTypeBadge({ type }: { type: SliType }) {
  const meta = SLI_TYPE_META[type] ?? SLI_TYPE_META.monitor;
  return (
    <Badge tone="neutral" icon={TYPE_ICON[type] ?? TYPE_ICON.monitor}>
      {meta.label}
    </Badge>
  );
}

export function FrozenBadge({ label = 'Releases frozen' }: { label?: string }) {
  return (
    <Badge tone="sky" icon={<Snowflake />}>
      {label}
    </Badge>
  );
}

export function windowText(w: WindowLike): string {
  return w.windowType === 'calendar' ? windowLabel(w) : `${windowLabel(w)} rolling`;
}

/** "checks", "events", "slices", "minutes": what the SLI counts. */
export function sliUnit(type: SliType): string {
  return (SLI_TYPE_META[type] ?? SLI_TYPE_META.monitor).unit;
}

export function formatUnits(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (Math.abs(n) >= 1000) return formatNumber(Math.round(n));
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function BurnTile({ label, value, page, hint, className }: { label: string; value: number | null | undefined; page: number; hint?: string; className?: string }) {
  return (
    <div className={clsx('rounded-lg border border-zinc-800 bg-zinc-950/40 px-3 py-2', className)}>
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={clsx('tabular mt-0.5 text-base font-semibold', burnColor(value, page))}>{formatBurn(value)}</div>
      {hint && <div className="truncate text-[10px] text-zinc-600">{hint}</div>}
    </div>
  );
}

/** When the budget runs out at the current burn rate, in words. */
export function exhaustionText(at: number | null | undefined, now = Date.now()): string | null {
  if (!at) return null;
  const ms = at - now;
  if (ms <= 0) return 'Budget exhausted';
  const hours = ms / 3_600_000;
  if (hours < 1) return `Budget runs out in ${Math.max(1, Math.round(ms / 60_000))} min at the current burn`;
  if (hours < 48) return `Budget runs out in ${Math.round(hours)} h at the current burn`;
  return `Budget runs out in ${Math.round(hours / 24)} days at the current burn`;
}

export function TimezoneSelect({ value, onChange, className }: { value: string; onChange: (tz: string) => void; className?: string }) {
  const zones = useMemo(() => [...new Set(['UTC', browserTimezone(), ...timezones()])], []);
  return <Select className={className} value={value} onChange={(e) => onChange(e.target.value)} options={zones.map((z) => ({ value: z, label: z }))} />;
}

/** The timezone if the browser knows it, else UTC (an unknown zone makes Intl throw). */
export function safeTimezone(tz: string | null | undefined): string {
  if (!tz) return 'UTC';
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

/** Days in the SLO's window (calendar months and quarters approximated). */
export function periodDays(w: WindowLike): number {
  if (w.windowType !== 'calendar') return Math.max(1, w.windowDays);
  return w.calendarUnit === 'week' ? 7 : w.calendarUnit === 'quarter' ? 91 : 30;
}

/** Share of the whole error budget a burn rate spends over `minutes`: 14.4× for 1 hour of 30 days is 2 %. */
export function budgetShareText(burn: number | null | undefined, minutes: number, days: number): string | undefined {
  if (burn === null || burn === undefined || !Number.isFinite(burn)) return undefined;
  const share = (burn * minutes) / (days * 1440);
  if (share === 0) return 'no budget spent';
  if (share < 0.001) return '<0.1% of budget';
  return `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}% of budget`;
}
