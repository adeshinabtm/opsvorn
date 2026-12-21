import { clsx } from 'clsx';
import { Check, ChevronLeft, CircleX, Copy, Inbox, Lock, RefreshCw } from 'lucide-react';
import { useEffect, useState, type ReactNode, type TdHTMLAttributes, type ThHTMLAttributes } from 'react';
import { Link } from 'react-router';
import { ApiError, errorMessage } from '../lib/api';
import { useCan } from '../lib/auth';
import { formatDateTime, relativeTime } from '../lib/format';
import { toast } from '../lib/toast';
import type { Role } from '../lib/types';
import { Button, Card, Spinner } from './ui';

export function PageHeader({
  title,
  description,
  actions,
  back,
  icon,
  meta,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  back?: { to: string; label: string };
  icon?: ReactNode;
  meta?: ReactNode;
  className?: string;
}) {
  return (
    <div className={clsx('mb-6 flex flex-col gap-3', className)}>
      {back && (
        <Link to={back.to} className="inline-flex w-fit items-center gap-1 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
          <ChevronLeft className="size-3.5" />
          {back.label}
        </Link>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3 sm:max-w-max sm:grow sm:basis-80">
          {icon && <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 [&_svg]:size-[18px]">{icon}</div>}
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold tracking-tight text-zinc-50">{title}</h1>
            {description && <p className="mt-1 max-w-3xl text-[13px] leading-relaxed text-zinc-500">{description}</p>}
            {meta && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500">{meta}</div>}
          </div>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 sm:ml-auto sm:justify-end">{actions}</div>}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
  compact,
}: {
  icon?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
  compact?: boolean;
}) {
  return (
    <div className={clsx('flex flex-col items-center justify-center text-center', compact ? 'px-4 py-8' : 'px-6 py-16', className)}>
      <div className="relative mb-4">
        <div className="absolute inset-0 rounded-2xl bg-accent-500/10 blur-xl" />
        <div className="relative flex size-11 items-center justify-center rounded-xl border border-zinc-700/70 bg-gradient-to-b from-zinc-800 to-zinc-900 text-zinc-400 shadow-sm [&_svg]:size-5">
          {icon ?? <Inbox />}
        </div>
      </div>
      <h3 className="text-sm font-semibold text-zinc-100">{title}</h3>
      {description && <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-zinc-500">{description}</p>}
      {action && <div className="mt-5 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

/** Shows a failed load. A 403 (or an explicit `denied`) reads as an access notice rather than a failure. */
export function ErrorState({
  error,
  onRetry,
  className,
  denied,
}: {
  error: unknown;
  onRetry?: () => void;
  className?: string;
  denied?: boolean;
}) {
  const noAccess = denied ?? (error instanceof ApiError && error.status === 403);
  return (
    <div className={clsx('flex flex-col items-center justify-center px-6 py-14 text-center', className)}>
      <div
        className={clsx(
          'mb-3 flex size-10 items-center justify-center rounded-xl border',
          noAccess ? 'border-zinc-700/70 bg-zinc-800/60 text-zinc-400' : 'border-rose-500/30 bg-rose-500/10 text-rose-400',
        )}
      >
        {noAccess ? <Lock className="size-5" /> : <CircleX className="size-5" />}
      </div>
      <h3 className="text-sm font-semibold text-zinc-100">{noAccess ? "You don't have access" : 'Something went wrong'}</h3>
      <p className="mt-1 max-w-md text-xs break-words text-zinc-500">{errorMessage(error)}</p>
      {onRetry && (
        <Button size="sm" className="mt-4" icon={<RefreshCw />} onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}

/** Shows its children to users with at least `role`, and an access notice to everyone else. */
export function RequireRole({ role, to, children }: { role: Role; to: string; children: ReactNode }) {
  const allowed = useCan(role);
  return allowed ? <>{children}</> : <ErrorState denied error={new Error(`You need the ${role} role or higher to ${to}.`)} />;
}

export function LoadingState({ label = 'Loading…', className }: { label?: string; className?: string }) {
  return (
    <div className={clsx('flex items-center justify-center gap-2 py-16 text-xs text-zinc-500', className)}>
      <Spinner />
      {label}
    </div>
  );
}

/** Renders loading / error states for a query and the children once data is available. */
export function QueryState<T>({
  query,
  children,
  loading,
}: {
  query: { data: T | undefined; isLoading: boolean; error: unknown; refetch: () => unknown };
  children: (data: T) => ReactNode;
  loading?: ReactNode;
}) {
  if (query.data !== undefined) return <>{children(query.data)}</>;
  if (query.error) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return <>{loading ?? <LoadingState />}</>;
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  className,
}: {
  tabs: Array<{ value: T; label: ReactNode; count?: number | null; icon?: ReactNode }>;
  value: T;
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div className={clsx('flex items-center gap-1 overflow-x-auto border-b border-zinc-800', className)} role="tablist">
      {tabs.map((t) => (
        <button
          key={t.value}
          type="button"
          role="tab"
          aria-selected={value === t.value}
          onClick={() => onChange(t.value)}
          className={clsx(
            'relative -mb-px flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors [&_svg]:size-3.5',
            value === t.value ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
          )}
        >
          {t.icon}
          {t.label}
          {t.count !== undefined && t.count !== null && (
            <span className={clsx('tabular rounded-full px-1.5 py-px text-[10px]', value === t.value ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800 text-zinc-400')}>
              {t.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

export function Table({ children, className }: { children: ReactNode; className?: string }) {
  // relative: keeps absolutely positioned cells (sr-only header labels) inside the scroll box instead of widening the page.
  return (
    <div className={clsx('relative overflow-x-auto', className)}>
      <table className="w-full border-collapse text-left text-[13px]">{children}</table>
    </div>
  );
}

export function THead({ children }: { children: ReactNode }) {
  return (
    <thead className="border-b border-zinc-800/80 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
      <tr>{children}</tr>
    </thead>
  );
}

export function TH({ className, children, ...rest }: ThHTMLAttributes<HTMLTableCellElement>) {
  return (
    <th className={clsx('px-3 py-2 font-medium whitespace-nowrap first:pl-4 last:pr-4', className)} {...rest}>
      {children}
    </th>
  );
}

export function TR({
  children,
  className,
  onClick,
  selected,
}: {
  children: ReactNode;
  className?: string;
  onClick?: () => void;
  selected?: boolean;
}) {
  return (
    <tr
      onClick={onClick}
      className={clsx(
        'border-b border-zinc-800/50 transition-colors last:border-b-0',
        onClick && 'cursor-pointer',
        selected ? 'bg-accent-500/[0.06]' : 'hover:bg-zinc-800/25',
        className,
      )}
    >
      {children}
    </tr>
  );
}

export function TD({ className, children, ...rest }: TdHTMLAttributes<HTMLTableCellElement>) {
  return (
    <td className={clsx('px-3 py-2.5 align-middle first:pl-4 last:pr-4', className)} {...rest}>
      {children}
    </td>
  );
}

export function Stat({
  label,
  value,
  sub,
  icon,
  tone,
  to,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  sub?: ReactNode;
  icon?: ReactNode;
  tone?: 'emerald' | 'rose' | 'amber' | 'sky' | 'accent' | 'neutral';
  to?: string;
  className?: string;
}) {
  const tones = {
    emerald: 'text-emerald-300',
    rose: 'text-rose-300',
    amber: 'text-amber-300',
    sky: 'text-sky-300',
    accent: 'text-accent-200',
    neutral: 'text-zinc-50',
  };
  const inner = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-zinc-500">{label}</span>
        {icon && <span className="text-zinc-600 [&_svg]:size-4">{icon}</span>}
      </div>
      <div className={clsx('tabular mt-2 text-2xl font-semibold tracking-tight', tones[tone ?? 'neutral'])}>{value}</div>
      {sub && <div className="mt-1 text-xs break-words text-zinc-500">{sub}</div>}
    </>
  );
  const cls = clsx('block min-w-0 rounded-xl border border-zinc-800 bg-zinc-900 p-3 shadow-xs sm:p-4', to && 'transition-colors hover:border-zinc-700 hover:bg-zinc-900/70', className);
  return to ? (
    <Link to={to} className={cls}>
      {inner}
    </Link>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function CopyButton({ text, label, className, size = 'sm' }: { text: string; label?: string; className?: string; size?: 'xs' | 'sm' }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <Button
      size={size}
      variant="ghost"
      className={clsx(!label && 'px-1.5', className)}
      aria-label={label ?? 'Copy to clipboard'}
      title="Copy to clipboard"
      icon={copied ? <Check className="text-emerald-400" /> : <Copy />}
      onClick={async (e) => {
        e.stopPropagation();
        if (await copyText(text)) setCopied(true);
        else toast.error('Could not copy to clipboard');
      }}
    >
      {label && (copied ? 'Copied' : label)}
    </Button>
  );
}

export function CodeBlock({ code, className, label, wrap }: { code: string; className?: string; label?: string; wrap?: boolean }) {
  return (
    <div className={clsx('group relative overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950', className)}>
      {label && <div className="border-b border-zinc-800/80 px-3 py-1.5 text-[11px] font-medium text-zinc-500">{label}</div>}
      <pre className={clsx('overflow-x-auto p-3 pr-10 font-mono text-xs leading-relaxed text-zinc-300', wrap ? 'break-all whitespace-pre-wrap' : 'whitespace-pre')}>{code}</pre>
      <div className={clsx('absolute right-1.5', label ? 'top-9' : 'top-1.5')}>
        <CopyButton text={code} size="xs" />
      </div>
    </div>
  );
}

/** Inline copyable value, e.g. a URL or token. */
export function CopyField({ value, className, mono = true }: { value: string; className?: string; mono?: boolean }) {
  return (
    <div className={clsx('flex min-w-0 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-950/70 py-0.5 pr-0.5 pl-2.5', className)}>
      <span className={clsx('min-w-0 flex-1 truncate text-xs text-zinc-200', mono && 'font-mono')} title={value}>
        {value}
      </span>
      <CopyButton text={value} size="xs" />
    </div>
  );
}

let tickListeners = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | undefined;
function useTick(intervalMs = 30_000) {
  const [, setN] = useState(0);
  useEffect(() => {
    const l = () => setN((n) => n + 1);
    tickListeners.add(l);
    if (!tickTimer) tickTimer = setInterval(() => tickListeners.forEach((f) => f()), intervalMs);
    return () => {
      tickListeners.delete(l);
      if (!tickListeners.size && tickTimer) {
        clearInterval(tickTimer);
        tickTimer = undefined;
        tickListeners = new Set();
      }
    };
  }, [intervalMs]);
}

export function RelativeTime({ value, className, fallback = '—' }: { value: string | null | undefined; className?: string; fallback?: string }) {
  useTick();
  if (!value) return <span className={clsx('text-zinc-500', className)}>{fallback}</span>;
  return (
    <time dateTime={value} title={formatDateTime(value, { year: 'numeric', second: '2-digit' })} className={clsx('whitespace-nowrap', className)}>
      {relativeTime(value)}
    </time>
  );
}

export function DescriptionList({ items, className }: { items: Array<[ReactNode, ReactNode] | null | false | undefined | ''>; className?: string }) {
  return (
    <dl className={clsx('grid grid-cols-[minmax(110px,auto)_1fr] gap-x-4 gap-y-2.5 text-[13px]', className)}>
      {items.filter(Boolean).map((item, i) => {
        const [k, v] = item as [ReactNode, ReactNode];
        return (
          <div key={i} className="contents">
            <dt className="text-zinc-500">{k}</dt>
            <dd className="min-w-0 break-words text-zinc-200">{v}</dd>
          </div>
        );
      })}
    </dl>
  );
}

export function SectionCard({
  title,
  description,
  actions,
  children,
  className,
  bodyClassName,
  icon,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  icon?: ReactNode;
}) {
  return (
    <Card className={className}>
      <div className="flex items-start justify-between gap-3 border-b border-zinc-800/70 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          {icon && <span className="text-zinc-500 [&_svg]:size-4">{icon}</span>}
          <div className="min-w-0">
            <h3 className="text-[13px] font-semibold text-zinc-100">{title}</h3>
            {description && <p className="mt-0.5 text-xs text-zinc-500">{description}</p>}
          </div>
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
      </div>
      <div className={bodyClassName ?? 'p-4'}>{children}</div>
    </Card>
  );
}

/** Sticky selection bar shown when rows are selected in a table. */
export function BulkBar({ count, onClear, children }: { count: number; onClear: () => void; children: ReactNode }) {
  if (!count) return null;
  return (
    <div className="sticky bottom-4 z-30 mx-auto mt-4 flex w-fit max-w-full animate-pop-in flex-wrap items-center gap-2 rounded-xl border border-zinc-700/80 bg-zinc-900/95 px-3 py-2 shadow-2xl shadow-black/60 backdrop-blur">
      <span className="tabular px-1 text-xs font-medium text-zinc-200">{count} selected</span>
      <div className="h-4 w-px bg-zinc-700" />
      {children}
      <Button size="sm" variant="ghost" onClick={onClear}>
        Clear
      </Button>
    </div>
  );
}
