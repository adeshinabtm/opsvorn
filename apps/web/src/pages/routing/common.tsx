import clsx from 'clsx';
import { useMemo, type ReactNode } from 'react';
import { NavLink } from 'react-router';
import { WEEKDAYS, type CanaryRunStatus, type ConditionOp, type RuleAction, type RuleCondition, type TimeWindow, CONDITION_FIELDS, OP_LABELS } from '@shared/paging';
import { Input, Select } from '../../components/form';
import { Badge } from '../../components/ui';
import { browserTimezone, timezones } from '../../lib/format';
import { useServices } from '../../lib/hooks';

const NAV: Array<{ to: string; label: string; end?: boolean }> = [
  { to: '/routing', label: 'Overview', end: true },
  { to: '/routing/rules', label: 'Rules' },
  { to: '/routing/simulate', label: 'Simulator' },
  { to: '/routing/services', label: 'Grouping & urgency' },
  { to: '/routing/sources', label: 'Inbound sources' },
  { to: '/routing/health', label: 'Paging health' },
  { to: '/routing/noise', label: 'Noise' },
  { to: '/routing/hotlines', label: 'Hotlines' },
  { to: '/routing/settings', label: 'Settings' },
];

export function RoutingNav() {
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Paging">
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

/** Service id -> name, plus select options. */
export function useServiceNames() {
  const services = useServices();
  return useMemo(() => {
    const list = services.data ?? [];
    const names = new Map(list.map((s) => [s.id, s.name]));
    return {
      loading: services.isLoading,
      list,
      name: (id: string | null | undefined) => (id ? (names.get(id) ?? 'Unknown service') : 'Global'),
      options: list.map((s) => ({ value: s.id, label: s.name })),
    };
  }, [services.data, services.isLoading]);
}

// ------------------------------------------------------------------ describing rules

export function windowLabel(w: TimeWindow | null | undefined): string {
  if (!w) return '';
  const days = w.days?.length ? [...w.days].sort((a, b) => a - b) : [1, 2, 3, 4, 5, 6, 7];
  const short = (d: number) => WEEKDAYS.find((x) => x.value === d)?.short ?? String(d);
  const contiguous = days.every((d, i) => i === 0 || d === days[i - 1]! + 1);
  const label =
    days.length === 7 ? 'Every day' : contiguous && days.length > 2 ? `${short(days[0]!)}–${short(days.at(-1)!)}` : days.map(short).join(', ');
  return `${label} ${w.start}–${w.end} (${w.timezone || 'UTC'})`;
}

export function fieldLabel(field: string): string {
  if (field.startsWith('meta.')) return field;
  return CONDITION_FIELDS.find((f) => f.value === field)?.label.toLowerCase() ?? field;
}

export function conditionText(c: RuleCondition, serviceName: (id: string) => string): string {
  const field = fieldLabel(c.field);
  const op = OP_LABELS[c.op] ?? c.op;
  if (c.op === 'exists' || c.op === 'not_exists') return `${field} ${op}`;
  if (c.op === 'within' || c.op === 'outside') return `${c.op === 'within' ? 'during' : 'outside'} ${windowLabel(c.value as TimeWindow)}`;
  const show = (v: string) => (c.field === 'service' ? serviceName(v) : v);
  const value = Array.isArray(c.value) ? c.value.map(show).join(', ') : show(String(c.value ?? ''));
  return `${field} ${op} ${c.op === 'matches' || c.op === 'not_matches' ? `/${value}/` : `“${value}”`}`;
}

export function actionText(a: RuleAction, serviceName: (id: string) => string): string {
  switch (a.type) {
    case 'route':
      return `route to ${serviceName(a.serviceId)}`;
    case 'set_severity':
      return `severity → ${a.severity}`;
    case 'set_urgency':
      return `${a.urgency} urgency`;
    case 'suppress':
      return a.mode === 'drop' ? 'drop the event' : 'record without paging';
    case 'dedup_key':
      return `dedup key ${a.template}`;
    case 'set_summary':
      return `summary → ${a.template}`;
    case 'extract':
      return `extract ${a.target} from ${a.source}`;
    case 'note':
      return `note “${a.text}”`;
    case 'delay':
      return `wait ${a.minutes} min before paging`;
  }
}

export const ACTION_TONE: Record<RuleAction['type'], 'accent' | 'emerald' | 'rose' | 'amber' | 'sky' | 'violet' | 'neutral' | 'orange'> = {
  route: 'violet',
  set_severity: 'orange',
  set_urgency: 'sky',
  suppress: 'rose',
  dedup_key: 'neutral',
  set_summary: 'neutral',
  extract: 'neutral',
  note: 'neutral',
  delay: 'amber',
};

// ------------------------------------------------------------------ condition kinds and operators

export type FieldKind = (typeof CONDITION_FIELDS)[number]['kind'];

export function fieldKind(field: string): FieldKind {
  if (field.startsWith('meta.')) return 'meta';
  return CONDITION_FIELDS.find((f) => f.value === field)?.kind ?? 'text';
}

const TEXT_OPS: ConditionOp[] = ['equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with', 'matches', 'not_matches', 'in', 'not_in', 'exists', 'not_exists'];

export function opsFor(kind: FieldKind): ConditionOp[] {
  switch (kind) {
    case 'time':
      return ['within', 'outside'];
    case 'severity':
    case 'service':
    case 'monitor_type':
      return ['equals', 'not_equals', 'in', 'not_in'];
    case 'tags':
      return ['contains', 'not_contains', 'in', 'not_in', 'exists', 'not_exists'];
    case 'meta':
      return [...TEXT_OPS, 'gt', 'lt'];
    default:
      return TEXT_OPS;
  }
}

// ------------------------------------------------------------------ time windows

export function defaultWindow(): TimeWindow {
  return { timezone: browserTimezone(), days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };
}

export function DayPicker({ value, onChange, disabled }: { value: number[]; onChange: (v: number[]) => void; disabled?: boolean }) {
  return (
    <div className="inline-flex flex-wrap gap-1" role="group" aria-label="Days">
      {WEEKDAYS.map((d) => {
        const on = value.includes(d.value);
        return (
          <button
            key={d.value}
            type="button"
            disabled={disabled}
            aria-pressed={on}
            onClick={() => onChange(on ? value.filter((x) => x !== d.value) : [...value, d.value].sort((a, b) => a - b))}
            className={clsx(
              'h-7 w-10 cursor-pointer rounded-md text-xs font-medium ring-1 transition-colors ring-inset disabled:cursor-not-allowed disabled:opacity-50',
              on ? 'bg-accent-500/20 text-accent-100 ring-accent-500/50' : 'bg-zinc-900 text-zinc-500 ring-zinc-800 hover:text-zinc-200',
            )}
          >
            {d.short}
          </button>
        );
      })}
    </div>
  );
}

export function WindowEditor({ value, onChange, disabled }: { value: TimeWindow; onChange: (v: TimeWindow) => void; disabled?: boolean }) {
  const zones = useMemo(() => {
    const all = timezones();
    return (all.includes(value.timezone) ? all : [value.timezone, ...all]).map((z) => ({ value: z, label: z }));
  }, [value.timezone]);
  return (
    <div className="flex flex-col gap-2">
      <DayPicker value={value.days} onChange={(days) => onChange({ ...value, days })} disabled={disabled} />
      <div className="flex flex-wrap items-center gap-2">
        <Input type="time" inputSize="sm" className="w-28" value={value.start} disabled={disabled} onChange={(e) => onChange({ ...value, start: e.target.value })} aria-label="Start" />
        <span className="text-xs text-zinc-500">to</span>
        <Input type="time" inputSize="sm" className="w-28" value={value.end} disabled={disabled} onChange={(e) => onChange({ ...value, end: e.target.value })} aria-label="End" />
        <Select inputSize="sm" className="min-w-0 flex-1" options={zones} value={value.timezone} disabled={disabled} onChange={(e) => onChange({ ...value, timezone: e.target.value })} aria-label="Timezone" />
      </div>
      {value.end <= value.start && value.end !== value.start && <p className="text-[11px] text-zinc-500">Overnight: runs past midnight into the next day.</p>}
    </div>
  );
}

// ------------------------------------------------------------------ statuses

const CANARY_TONE: Record<CanaryRunStatus, 'emerald' | 'rose' | 'amber' | 'sky' | 'neutral'> = {
  confirmed: 'emerald',
  delivered: 'emerald',
  pending: 'sky',
  failed: 'rose',
  timeout: 'rose',
};

export function CanaryStatus({ status }: { status: CanaryRunStatus | null }) {
  if (!status) return <Badge tone="neutral">Never run</Badge>;
  return <Badge tone={CANARY_TONE[status]}>{status === 'timeout' ? 'Timed out' : status[0]!.toUpperCase() + status.slice(1)}</Badge>;
}

export function canaryDot(status: CanaryRunStatus): string {
  return CANARY_TONE[status] === 'emerald' ? 'bg-emerald-500' : CANARY_TONE[status] === 'rose' ? 'bg-rose-500' : 'bg-sky-500';
}

const DELIVERY_TONE: Record<string, 'emerald' | 'rose' | 'amber' | 'sky' | 'neutral'> = {
  sent: 'sky',
  delivered: 'emerald',
  read: 'emerald',
  answered: 'emerald',
  queued: 'neutral',
  failed: 'rose',
  undelivered: 'rose',
  'no-answer': 'amber',
  busy: 'amber',
};

export function DeliveryStatus({ status }: { status: string }) {
  return <Badge tone={DELIVERY_TONE[status] ?? 'neutral'}>{status.replace(/[-_]/g, ' ')}</Badge>;
}

/** A dim uppercase label used above groups of controls. */
export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('text-[11px] font-medium tracking-wide text-zinc-500 uppercase', className)}>{children}</div>;
}

export function pct(v: number | null | undefined): string {
  return v === null || v === undefined ? '—' : `${Math.round(v * 1000) / 10}%`;
}
