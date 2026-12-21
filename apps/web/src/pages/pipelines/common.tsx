// Shared parts of the pipelines pages: the area header, query input, switches and small displays.
import { PROCESSOR_INFO, type DestinationStatus, type PipelineProcessor, type PipelineSignal, type ProcessorType } from '@shared/pipelines';
import { tryParseSearch } from '@shared/search';
import { clsx } from 'clsx';
import {
  ArchiveRestore,
  ArrowRightLeft,
  BarChart3,
  Copy,
  EyeOff,
  Filter,
  Gauge,
  Layers,
  ListX,
  type LucideIcon,
  Scale,
  Scissors,
  Send,
  Tags,
  Timer,
  Workflow,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Input } from '../../components/form';
import { Badge, ButtonLink, type BadgeTone } from '../../components/ui';
import { formatCompact, formatNumber } from '../../lib/format';

export type PipelinesTab = 'overview' | 'pipelines' | 'quotas' | 'destinations' | 'rehydration';

export const TABS: Array<{ value: PipelinesTab; label: string; icon: LucideIcon }> = [
  { value: 'overview', label: 'Overview', icon: Gauge },
  { value: 'pipelines', label: 'Pipelines', icon: Workflow },
  { value: 'quotas', label: 'Quotas', icon: Scale },
  { value: 'destinations', label: 'Archives & forwarding', icon: Send },
  { value: 'rehydration', label: 'Rehydration', icon: ArchiveRestore },
];

export const isTab = (v: string | null): v is PipelinesTab => TABS.some((t) => t.value === v);

/** Link to a tab, keeping the time range. */
export function useTabHref() {
  const [params] = useSearchParams();
  return (tab: PipelinesTab, extra: Record<string, string> = {}) => {
    const next = new URLSearchParams();
    for (const k of ['t', 'from', 'to']) {
      const v = params.get(k);
      if (v) next.set(k, v);
    }
    if (tab !== 'overview') next.set('tab', tab);
    for (const [k, v] of Object.entries(extra)) next.set(k, v);
    const s = next.toString();
    return `/pipelines${s ? `?${s}` : ''}`;
  };
}

export function PipelinesHeader({ tab, actions, children }: { tab: PipelinesTab; actions?: ReactNode; children?: ReactNode }) {
  const href = useTabHref();
  return (
    <div className="mb-4 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
            <Filter className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Data pipelines</h1>
        </div>
        <nav className="flex items-center gap-1 self-end overflow-x-auto" aria-label="Pipelines views">
          {TABS.map((t) => {
            const active = t.value === tab;
            return (
              <Link
                key={t.value}
                to={href(t.value)}
                aria-current={active ? 'page' : undefined}
                className={clsx(
                  '-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium transition-colors',
                  active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
                )}
              >
                <t.icon className="size-3.5" />
                {t.label}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">
          {actions}
          <ButtonLink to="/sensitive-data" size="sm" variant="ghost" icon={<EyeOff />}>
            Sensitive data
          </ButtonLink>
        </div>
      </div>
      {children}
    </div>
  );
}

/** A switch with an accessible name (Toggle without a visible label has none). */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
  size = 'sm',
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  size?: 'sm' | 'md';
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={clsx(
        'focus-ring relative inline-flex shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'h-4 w-7' : 'h-5 w-9',
        checked ? 'border-accent-500/50 bg-accent-600' : 'border-zinc-700 bg-zinc-800',
      )}
    >
      <span
        className={clsx(
          'inline-block rounded-full bg-white shadow transition-transform',
          size === 'sm' ? 'size-3' : 'size-4',
          checked ? (size === 'sm' ? 'translate-x-3.5' : 'translate-x-[18px]') : 'translate-x-0.5',
        )}
      />
    </button>
  );
}

export function queryProblem(query: string | undefined): string | null {
  if (!query?.trim()) return null;
  const parsed = tryParseSearch(query);
  return parsed.error ? parsed.error.message : null;
}

/** Search-language input that shows syntax errors as you type. */
export function QueryInput({
  value,
  onChange,
  placeholder,
  disabled,
  id,
  inputSize = 'sm',
  className,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  inputSize?: 'sm' | 'md';
  className?: string;
}) {
  const problem = queryProblem(value);
  return (
    <div className={clsx('flex min-w-0 flex-col gap-1', className)}>
      <Input
        id={id}
        inputSize={inputSize}
        mono
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        disabled={disabled}
        spellCheck={false}
        aria-invalid={Boolean(problem)}
        className={clsx(problem && 'border-rose-500/60')}
      />
      {problem && <span className="text-[11px] text-rose-300">{problem}</span>}
    </div>
  );
}

/** A query shown inline ("all logs" when empty). */
export function QueryText({ query, signal, className }: { query: string; signal: PipelineSignal; className?: string }) {
  if (!query.trim()) return <span className={clsx('text-zinc-500', className)}>all {signal}</span>;
  return (
    <code className={clsx('truncate rounded bg-zinc-900 px-1.5 py-px font-mono text-[11px] text-zinc-300', className)} title={query}>
      {query}
    </code>
  );
}

export function SignalBadge({ signal }: { signal: PipelineSignal }) {
  return (
    <Badge tone={signal === 'logs' ? 'sky' : 'violet'} className="capitalize">
      {signal}
    </Badge>
  );
}

export const PROCESSOR_ICONS: Record<ProcessorType, LucideIcon> = {
  exclusion: ListX,
  dedupe: Copy,
  throttle: Timer,
  add_fields: Tags,
  remove_fields: Scissors,
  rename_field: ArrowRightLeft,
  truncate: Layers,
  generate_metrics: BarChart3,
};

const list = (v: string[]) => (v.length ? v.join(', ') : '');

/** One line describing what a processor does. */
export function processorSummary(p: PipelineProcessor): string {
  switch (p.type) {
    case 'exclusion':
      if (p.keepPercent >= 100) return 'keeps every event (paused)';
      return `${p.keepPercent > 0 ? `keeps ${p.keepPercent}%` : 'drops all'}${p.keepErrors ? ', always keeps errors' : ''}${p.keepPercent > 0 && p.sampleBy ? ` by ${p.sampleBy}` : ''}`;
    case 'dedupe':
      return `identical ${list(p.fields) || 'events'} within ${p.windowSeconds}s`;
    case 'throttle':
      return `${formatNumber(p.limit)} per ${p.windowSeconds}s${p.groupBy.length ? ` per ${list(p.groupBy)}` : ''}`;
    case 'add_fields': {
      const parts = [...Object.entries(p.tags).map(([k, v]) => `${k}:${v}`), ...Object.entries(p.attributes).map(([k, v]) => `@${k}=${v}`)];
      return parts.length ? parts.join(' ') : 'nothing to add yet';
    }
    case 'remove_fields':
      return list(p.fields) || 'no fields yet';
    case 'rename_field':
      return p.from && p.to ? `${p.from} → ${p.to}${p.keepSource ? ' (copy)' : ''}` : 'choose the fields';
    case 'truncate':
      return `messages over ${formatNumber(p.maxMessageLength)} characters`;
    case 'generate_metrics':
      return p.metric ? `${p.metric} (${p.measure}${p.measure !== 'count' && p.field ? ` of ${p.field}` : ''})${p.groupBy.length ? ` by ${list(p.groupBy)}` : ''}` : 'name the metric';
  }
}

export const processorLabel = (p: PipelineProcessor) => p.name.trim() || PROCESSOR_INFO[p.type].label;

const STATUS_TONE: Record<DestinationStatus, BadgeTone> = { active: 'emerald', pending: 'sky', failed: 'rose', disabled: 'neutral' };

export function DestinationStatusBadge({ status, message }: { status: DestinationStatus; message?: string | null }) {
  return (
    <Badge tone={STATUS_TONE[status]} title={message ?? undefined} className="capitalize">
      {status}
    </Badge>
  );
}

/** A compact number with the exact value on hover. */
export function Num({ value, className, zero = 'text-zinc-600' }: { value: number | null | undefined; className?: string; zero?: string }) {
  return (
    <span className={clsx('tabular-nums', !value && zero, className)} title={formatNumber(value ?? 0)}>
      {formatCompact(value ?? 0)}
    </span>
  );
}

/** A horizontal usage bar (0–100+). */
export function Meter({ percent, warnAt, className }: { percent: number; warnAt?: number; className?: string }) {
  const tone = percent >= 100 ? 'bg-rose-500' : warnAt !== undefined && percent >= warnAt ? 'bg-amber-400' : 'bg-accent-500';
  return (
    <div className={clsx('relative h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}>
      <div className={clsx('h-full rounded-full transition-[width]', tone)} style={{ width: `${Math.min(100, Math.max(percent > 0 ? 1.5 : 0, percent))}%` }} />
      {warnAt !== undefined && warnAt < 100 && <div className="absolute inset-y-0 w-px bg-zinc-500/70" style={{ left: `${warnAt}%` }} />}
    </div>
  );
}

export const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);
