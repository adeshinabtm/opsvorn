// Small building blocks shared by the telemetry monitor editor and detail page.
import { clsx } from 'clsx';
import { CircleAlert, CircleCheck, CircleDot } from 'lucide-react';
import type { ReactNode } from 'react';
import type { GroupStatus, MonitorPreview } from '@shared/monitorquery';
import { Select } from '../../../components/form';
import { Badge, type BadgeTone } from '../../../components/ui';
import { pluralize } from '../../../lib/format';
import type { DraftIssue } from './model';

export const GROUP_STATUS_META: Record<GroupStatus, { label: string; tone: BadgeTone; dot: string; text: string }> = {
  alert: { label: 'Alert', tone: 'rose', dot: 'bg-rose-500', text: 'text-rose-300' },
  warn: { label: 'Warn', tone: 'amber', dot: 'bg-amber-400', text: 'text-amber-300' },
  no_data: { label: 'No data', tone: 'neutral', dot: 'bg-zinc-500', text: 'text-zinc-400' },
  ok: { label: 'OK', tone: 'emerald', dot: 'bg-emerald-500', text: 'text-emerald-300' },
};

export function GroupStatusBadge({ status, className }: { status: GroupStatus; className?: string }) {
  const meta = GROUP_STATUS_META[status];
  return (
    <Badge tone={meta.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', meta.dot)} />
      {meta.label}
    </Badge>
  );
}

type EvalStatus = MonitorPreview['evaluation']['status'];

/** What a preview's monitor status would mean, worded for the editor. */
export const EVAL_STATUS_META: Record<EvalStatus, { label: string; tone: BadgeTone }> = {
  down: { label: 'Would alert', tone: 'rose' },
  degraded: { label: 'Would warn', tone: 'amber' },
  up: { label: 'OK', tone: 'emerald' },
  pending: { label: 'No data', tone: 'neutral' },
};

/** A numbered step of the telemetry monitor form. */
export function Step({
  n,
  title,
  description,
  aside,
  children,
  id,
}: {
  n: number;
  title: ReactNode;
  description?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section id={id} className="scroll-mt-20 border-t border-zinc-800/70 py-6 first:border-t-0 first:pt-0 last:pb-0">
      <div className="mb-4 flex items-start gap-3">
        <span className="mt-px flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-500/15 text-[11px] font-semibold text-accent-200 ring-1 ring-accent-500/30 ring-inset">
          {n}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
          {description && <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">{description}</p>}
        </div>
        {aside && <div className="flex shrink-0 items-center gap-2">{aside}</div>}
      </div>
      <div className="flex min-w-0 flex-col gap-4 sm:pl-9">{children}</div>
    </section>
  );
}

export function IssueList({ issues, className }: { issues: Pick<DraftIssue, 'message'>[]; className?: string }) {
  if (!issues.length) return null;
  const messages = [...new Set(issues.map((i) => i.message))];
  return (
    <ul className={clsx('flex flex-col gap-1', className)} role="alert">
      {messages.map((m) => (
        <li key={m} className="flex items-start gap-1.5 text-xs text-rose-300">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          <span>{m}</span>
        </li>
      ))}
    </ul>
  );
}

const UNITS: Array<[number, string]> = [
  [604_800, 'week'],
  [86_400, 'day'],
  [3600, 'hour'],
  [60, 'minute'],
  [1, 'second'],
];

/** 300 -> "5 minutes", 86400 -> "1 day", 90 -> "90 seconds". */
export function durationWords(seconds: number): string {
  for (const [size, word] of UNITS) {
    if (seconds >= size && seconds % size === 0) {
      const n = seconds / size;
      return `${n} ${word}${n === 1 ? '' : 's'}`;
    }
  }
  return pluralize(seconds, 'second');
}

/** A duration picked from presets (seconds); a stored value outside them stays selectable. */
export function DurationSelect({
  value,
  onChange,
  presets,
  label,
  className,
  invalid,
  zero,
}: {
  value: number;
  onChange: (seconds: number) => void;
  presets: number[];
  label: string;
  /** Replaces the default inline width. */
  className?: string;
  invalid?: boolean;
  /** Label for 0 seconds, e.g. "No delay". */
  zero?: string;
}) {
  const options = [...new Set([...presets, value])].sort((a, b) => a - b).map((s) => ({ value: String(s), label: s === 0 && zero ? zero : durationWords(s) }));
  return (
    <Select
      aria-label={label}
      aria-invalid={invalid || undefined}
      inputSize="sm"
      className={className ?? 'w-auto min-w-28'}
      value={String(value)}
      options={options}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

/** A one-line code input (searches, formulas, expressions). */
export const codeInputClass = (invalid?: boolean, className?: string) =>
  clsx(
    'block h-8 w-full rounded-md border bg-zinc-950/60 px-2.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 focus:ring-2 focus:outline-none',
    invalid ? 'border-rose-500/50 focus:ring-rose-500/20' : 'border-zinc-800 hover:border-zinc-700 focus:border-accent-500/70 focus:ring-accent-500/20',
    className,
  );

/** Inline words between the controls of a condition sentence. */
export function Words({ children }: { children: ReactNode }) {
  return <span className="text-[13px] whitespace-nowrap text-zinc-400">{children}</span>;
}

/** A selectable card in a radio group (alert grouping, error triggers). */
export function RadioCard({
  checked,
  disabled,
  onSelect,
  icon,
  title,
  description,
  testId,
}: {
  checked: boolean;
  disabled?: boolean;
  onSelect: () => void;
  icon: ReactNode;
  title: ReactNode;
  description: ReactNode;
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      data-testid={testId}
      onClick={onSelect}
      className={clsx(
        'flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'border-accent-500/60 bg-accent-500/[0.07] ring-1 ring-accent-500/25' : 'border-zinc-800 bg-zinc-950/30 hover:border-zinc-700',
      )}
    >
      <span
        className={clsx(
          'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md [&_svg]:size-3.5',
          checked ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800/80 text-zinc-400',
        )}
      >
        {icon}
      </span>
      <span className="min-w-0">
        <span className={clsx('block text-[13px] font-medium', checked ? 'text-zinc-50' : 'text-zinc-200')}>{title}</span>
        <span className="mt-0.5 block text-xs leading-relaxed text-zinc-500">{description}</span>
      </span>
    </button>
  );
}

/** Whether a composite's sub-monitor counts as triggered. */
export function TruthChip({ value }: { value: boolean }) {
  return (
    <span
      className={clsx(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ring-1 ring-inset',
        value ? 'bg-rose-500/10 text-rose-300 ring-rose-500/25' : 'bg-zinc-800/60 text-zinc-400 ring-zinc-700/60',
      )}
    >
      {value ? <CircleDot className="size-3" /> : <CircleCheck className="size-3" />}
      {value ? 'Triggered' : 'Not triggered'}
    </span>
  );
}
