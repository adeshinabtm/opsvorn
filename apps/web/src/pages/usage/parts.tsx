// Building blocks shared by the usage pages: the section nav, money and quantity formatting, the
// month chart, sparklines and budget status badges.
import { clsx } from 'clsx';
import { RefreshCw } from 'lucide-react';
import { useMemo, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import { Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from 'recharts';
import { formatCost, formatUsage, usageProduct, type UsageBudgetStatus, type UsageDailyCost } from '@shared/metering';
import { AXIS_PROPS, BAR_CURSOR, GRID_PROPS } from '../../components/charts';
import { Field, Select } from '../../components/form';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { lineColor } from '../../lib/colors';
import { countOf } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import { usageApi } from './api';

// ---------------------------------------------------------------- navigation

const NAV = [
  { to: '/usage', label: 'Overview', end: true },
  { to: '/usage/attribution', label: 'Attribution' },
  { to: '/usage/metrics', label: 'Metrics' },
  { to: '/usage/budgets', label: 'Budgets' },
  { to: '/usage/prices', label: 'Price list' },
  { to: '/usage/settings', label: 'Settings' },
];

export function UsageNav() {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Usage and metering">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px shrink-0 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
        </NavLink>
      ))}
    </nav>
  );
}

/** Collects usage now (admins); the server does it every five minutes on its own. */
export function RefreshButton() {
  const isAdmin = useCan('admin');
  const refresh = useAction(usageApi.refresh, { invalidate: ['usage'], success: 'Usage refreshed' });
  if (!isAdmin) return null;
  return (
    <Button size="sm" icon={<RefreshCw />} loading={refresh.isPending} onClick={() => refresh.mutate()}>
      Refresh
    </Button>
  );
}

// ---------------------------------------------------------------- formatting

export const money = (v: number | null | undefined, currency = 'USD') => formatCost(v, currency);

/** A price per block: rates under a dollar keep the digits that cents would round away ($0.061). */
export const rate = (v: number, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: v < 1 ? 4 : 2 }).format(v);

/** Whether using the product costs anything; the rest is metered for information. */
export const isBilled = (p: { unitPrice: number; onDemandPrice?: number | null; committed: number }) => p.unitPrice > 0 || (p.onDemandPrice ?? 0) > 0 || p.committed > 0;

export function productLabel(id: string): string {
  return id === '*' ? 'All products' : (usageProduct(id)?.label ?? id);
}

export function quantity(v: number | null | undefined, unit: string): string {
  return formatUsage(v, unit);
}

/** The label of a usage dimension value: blanks are "unattributed". */
export function dimValue(v: string, keyNames?: Record<string, string>, dim?: string): string {
  if (!v) return 'Unattributed';
  if (dim === 'ingest_key') return keyNames?.[v] ?? v.slice(0, 8);
  if (dim === 'product') return productLabel(v);
  return v;
}

export function dimLabel(d: string): string {
  if (d.startsWith('tag:')) return d.slice(4);
  return { team: 'Team', service: 'Service', env: 'Environment', ingest_key: 'Ingest key', product: 'Product' }[d] ?? d;
}

export function monthLabel(month: string): string {
  const d = new Date(`${month}-01T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? month : d.toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** The current month and the twelve before it, newest first. */
export function recentMonths(count = 13): string[] {
  const now = new Date();
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

export function MonthPicker({ value, onChange, className }: { value: string; onChange: (m: string) => void; className?: string }) {
  const months = recentMonths();
  return (
    <Select
      inputSize="sm"
      aria-label="Month"
      className={clsx('w-52', className)}
      value={value || months[0]}
      onChange={(e) => onChange(e.target.value === months[0] ? '' : e.target.value)}
      options={months.map((m, i) => ({ value: m, label: i === 0 ? `${monthLabel(m)} (current)` : monthLabel(m) }))}
    />
  );
}

export function ChangeBadge({ value, invert }: { value: number | null | undefined; invert?: boolean }) {
  if (value === null || value === undefined || !Number.isFinite(value)) return <span className="text-xs text-zinc-600">—</span>;
  const up = value > 0.5;
  const down = value < -0.5;
  const bad = invert ? down : up;
  return (
    <span className={clsx('tabular text-xs font-medium', bad ? 'text-rose-300' : up || down ? 'text-emerald-300' : 'text-zinc-500')}>
      {value > 0 ? '+' : value < 0 ? '−' : ''}
      {Math.abs(value).toFixed(Math.abs(value) >= 100 ? 0 : 1)}%
    </span>
  );
}

// ---------------------------------------------------------------- budget status

const BUDGET_STATUS: Record<UsageBudgetStatus['status'], { label: string; tone: BadgeTone; bar: string }> = {
  ok: { label: 'On track', tone: 'emerald', bar: 'bg-emerald-500' },
  forecast: { label: 'Forecast over', tone: 'amber', bar: 'bg-amber-500' },
  soft: { label: 'Over soft limit', tone: 'orange', bar: 'bg-orange-500' },
  hard: { label: 'Over hard limit', tone: 'rose', bar: 'bg-rose-500' },
};

export function BudgetStatusBadge({ status, enabled = true }: { status: UsageBudgetStatus['status']; enabled?: boolean }) {
  if (!enabled) return <Badge tone="slate">Paused</Badge>;
  const meta = BUDGET_STATUS[status] ?? BUDGET_STATUS.ok;
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

/** Used (solid) and forecast (faded) share of the budget's limit. */
export function BudgetBar({ budget, className }: { budget: UsageBudgetStatus; className?: string }) {
  const limit = budget.hardLimit ?? budget.softLimit ?? 0;
  const used = limit > 0 ? Math.min(100, (budget.value / limit) * 100) : 0;
  const forecast = limit > 0 ? Math.min(100, (budget.forecast / limit) * 100) : 0;
  const soft = budget.softLimit && budget.hardLimit ? (budget.softLimit / budget.hardLimit) * 100 : null;
  const meta = BUDGET_STATUS[budget.status] ?? BUDGET_STATUS.ok;
  return (
    <div className={clsx('relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)}>
      <div className={clsx('absolute inset-y-0 left-0 rounded-full opacity-30', meta.bar)} style={{ width: `${forecast}%` }} />
      <div className={clsx('absolute inset-y-0 left-0 rounded-full', meta.bar)} style={{ width: `${used}%` }} />
      {soft !== null && <div className="absolute inset-y-0 w-px bg-zinc-300/70" style={{ left: `${soft}%` }} />}
    </div>
  );
}

/**
 * A budget amount: money, or for quantity budgets (counted in billing blocks) the raw quantity the
 * blocks stand for.
 */
export function budgetAmount(b: Pick<UsageBudgetStatus, 'measure' | 'product'>, v: number | null | undefined, currency = 'USD'): string {
  if (v === null || v === undefined) return '—';
  if (b.measure === 'cost') return money(v, currency);
  const p = usageProduct(b.product);
  return p ? formatUsage(v * p.blockSize, p.unit) : countOf(v, 'block');
}

/** The limit `projectedDay` refers to: the soft one until it is passed, then the hard one. */
export function nextLimitName(b: Pick<UsageBudgetStatus, 'status' | 'softLimit'>): string {
  return b.status === 'soft' || !b.softLimit || b.softLimit <= 0 ? 'hard limit' : 'soft limit';
}

/** What one billing block is: "per million log events" -> "million log events". */
export function blockNoun(blockLabel: string): string {
  return blockLabel.replace(/^per\s+/, '').replace(/\s*\/\s*month$/, '');
}

// ---------------------------------------------------------------- charts

export function Sparkline({ values, color = '#818cf8', width = 112, height = 28, className }: { values: number[]; color?: string; width?: number; height?: number; className?: string }) {
  const path = useMemo(() => {
    if (values.length < 2) return '';
    const max = Math.max(...values, 0);
    const min = Math.min(...values, 0);
    const span = max - min || 1;
    return values.map((v, i) => `${i ? 'L' : 'M'}${((i / (values.length - 1)) * width).toFixed(1)},${(height - 2 - ((v - min) / span) * (height - 4)).toFixed(1)}`).join(' ');
  }, [values, width, height]);
  if (!path) return <div style={{ width, height }} className={className} />;
  return (
    <svg width={width} height={height} className={className} aria-hidden>
      <path d={`${path} L${width},${height} L0,${height} Z`} fill={color} opacity={0.12} />
      <path d={path} fill="none" stroke={lineColor(color)} strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  );
}

function shortDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

/**
 * Daily cost of the month: actual bars, predicted bars for the rest of the month, and the cumulative
 * month-to-date line (scaled to the forecast bill) against budget limits.
 */
export function MonthChart({
  daily,
  forecastCost,
  currency,
  limits = [],
  height = 260,
}: {
  daily: UsageDailyCost[];
  forecastCost: number;
  currency: string;
  limits?: Array<{ value: number; label: string; tone: 'soft' | 'hard' }>;
  height?: number;
}) {
  const data = useMemo(() => {
    const totals = daily.map((d) => (d.forecast ?? d.actual ?? 0) || 0);
    const sum = totals.reduce((a, b) => a + b, 0);
    const scale = sum > 0 && forecastCost > 0 ? forecastCost / sum : 1;
    let acc = 0;
    return daily.map((d, i) => {
      acc += totals[i]! * scale;
      const actual = d.actual ?? 0;
      const predicted = d.forecast === null ? 0 : Math.max(0, d.forecast - (d.actual ?? 0));
      return { day: d.day, actual: d.actual === null ? null : actual, predicted: predicted || null, cumulative: acc };
    });
  }, [daily, forecastCost]);
  const peak = Math.max(1e-9, ...data.map((d) => d.cumulative), ...limits.map((l) => l.value));
  // Labels of limits closer than a line of text alternate sides instead of overlapping.
  const marks = [...limits].sort((a, b) => a.value - b.value).map((l) => ({ ...l, right: false }));
  marks.forEach((m, i) => {
    const below = marks[i - 1];
    if (below && ((m.value - below.value) / (peak * 1.08)) * (height - 40) < 16) m.right = !below.right;
  });

  return (
    <div style={{ height }} className="w-full min-w-0">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="18%">
          <CartesianGrid {...GRID_PROPS} />
          <XAxis dataKey="day" {...AXIS_PROPS} tickFormatter={shortDay} minTickGap={28} />
          <YAxis yAxisId="day" {...AXIS_PROPS} width={56} tickFormatter={(v: number) => money(v, currency).replace(/\.00$/, '')} />
          <YAxis yAxisId="cum" orientation="right" {...AXIS_PROPS} width={60} domain={[0, peak * 1.08]} tickFormatter={(v: number) => money(v, currency).replace(/\.00$/, '')} />
          <Tooltip
            cursor={BAR_CURSOR}
            content={(p: TooltipContentProps) => {
              if (!p.active || !p.payload?.length) return null;
              const row = p.payload[0]?.payload as { day: string; actual: number | null; predicted: number | null; cumulative: number };
              return (
                <div className="min-w-48 rounded-lg border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 text-xs shadow-2xl shadow-black/60 backdrop-blur">
                  <div className="mb-1.5 font-medium text-zinc-300">{shortDay(row.day)}</div>
                  {row.actual !== null && <TipRow color="#818cf8" label="Actual" value={money(row.actual, currency)} />}
                  {row.predicted !== null && <TipRow color="#818cf866" label="Predicted" value={money(row.predicted, currency)} />}
                  <TipRow color="#fbbf24" label="Month to date" value={money(row.cumulative, currency)} />
                </div>
              );
            }}
          />
          <Bar yAxisId="day" dataKey="actual" name="Actual" stackId="d" fill="#818cf8" isAnimationActive={false} />
          <Bar yAxisId="day" dataKey="predicted" name="Predicted" stackId="d" fill="#818cf8" fillOpacity={0.3} stroke="#818cf8" strokeOpacity={0.5} strokeDasharray="3 2" isAnimationActive={false} />
          <Line yAxisId="cum" dataKey="cumulative" name="Month to date" type="monotone" stroke={lineColor('#fbbf24')} strokeWidth={1.75} dot={false} isAnimationActive={false} />
          {marks.map((l) => (
            <ReferenceLine
              key={`${l.label}-${l.value}`}
              yAxisId="cum"
              y={l.value}
              stroke={l.tone === 'hard' ? '#fb7185' : '#fb923c'}
              strokeDasharray="5 4"
              label={{ value: l.label, position: l.right ? 'insideTopRight' : 'insideTopLeft', fill: l.tone === 'hard' ? 'var(--color-rose-300)' : 'var(--color-orange-300)', fontSize: 11 }}
            />
          ))}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function TipRow({ color, label, value }: { color: string; label: string; value: string }) {
  return (
    <div className="flex items-center gap-2 py-0.5">
      <span className="size-2 shrink-0 rounded-sm" style={{ background: color }} />
      <span className="flex-1 text-zinc-400">{label}</span>
      <span className="tabular font-medium text-zinc-100">{value}</span>
    </div>
  );
}

/** Horizontal share bar used in attribution tables. */
export function ShareBar({ share, className }: { share: number; className?: string }) {
  return (
    <div className={clsx('flex items-center gap-2', className)}>
      <div className="h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800">
        <div className="h-full rounded-full bg-accent-500" style={{ width: `${Math.max(0, Math.min(100, share * 100))}%` }} />
      </div>
      <span className="tabular w-12 text-right text-xs text-zinc-400">{(share * 100).toFixed(share >= 0.1 ? 0 : 1)}%</span>
    </div>
  );
}

export function LabeledValue({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Field label={label} className={className}>
      <div className="text-[13px] text-zinc-200">{children}</div>
    </Field>
  );
}
