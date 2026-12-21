// Building blocks shared by the logs pages: status colors, the section header with its tabs,
// URL/localStorage state and small renderers (highlighted text, sparklines, field values).
import { LOG_STATUSES, type LogEntry, type LogStatus } from '@shared/logs';
import { getAttribute } from '@shared/search';
import { clsx } from 'clsx';
import { ChartColumnBig, Logs, ScanSearch, Shapes, Workflow, type LucideIcon } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import type { BadgeTone } from '../../components/ui';
import { highlightRanges } from './query';

// ------------------------------------------------------------------------------------- statuses

export const LOG_STATUS_META: Record<LogStatus, { label: string; color: string; bar: string; text: string; tone: BadgeTone }> = {
  critical: { label: 'Critical', color: '#e11d48', bar: 'bg-rose-600', text: 'text-rose-300', tone: 'rose' },
  error: { label: 'Error', color: '#f87171', bar: 'bg-red-400', text: 'text-red-300', tone: 'rose' },
  warn: { label: 'Warn', color: '#fbbf24', bar: 'bg-amber-400', text: 'text-amber-300', tone: 'amber' },
  info: { label: 'Info', color: '#38bdf8', bar: 'bg-sky-400/80', text: 'text-sky-300', tone: 'sky' },
  debug: { label: 'Debug', color: '#a1a1aa', bar: 'bg-zinc-400/70', text: 'text-zinc-300', tone: 'slate' },
  trace: { label: 'Trace', color: '#71717a', bar: 'bg-zinc-600', text: 'text-zinc-400', tone: 'neutral' },
};

/** Severity rank (0 = most severe). */
export const statusRank = (s: string) => {
  const i = (LOG_STATUSES as readonly string[]).indexOf(s);
  return i < 0 ? LOG_STATUSES.length : i;
};

export const statusMeta = (s: string) => LOG_STATUS_META[s as LogStatus] ?? LOG_STATUS_META.info;

export function StatusPill({ status, className }: { status: string; className?: string }) {
  const m = statusMeta(status);
  return (
    <span className={clsx('inline-flex h-5 items-center gap-1.5 rounded-md bg-zinc-800/80 px-1.5 text-[11px] font-medium text-zinc-200', className)}>
      <span className={clsx('size-2 rounded-full', m.bar)} />
      {m.label}
    </span>
  );
}

// ------------------------------------------------------------------------------------- URL state

const RANGE_PARAMS = ['q', 't', 'from', 'to'];

/** The query string, kept in the URL as `q`. Changing it closes the open log. */
export function useQueryParam(): [string, (q: string) => void] {
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const setQ = useCallback(
    (next: string) =>
      setParams((prev) => {
        const p = new URLSearchParams(prev);
        if (next.trim()) p.set('q', next.trim());
        else p.delete('q');
        p.delete('log');
        return p;
      }),
    [setParams],
  );
  return [q, setQ];
}

/** A URL parameter with a default, written with `replace` so it does not pile up history. */
export function useParam(name: string, fallback = ''): [string, (v: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(name) ?? fallback;
  const set = useCallback(
    (v: string | null) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (v === null || v === '' || v === fallback) p.delete(name);
          else p.set(name, v);
          return p;
        },
        { replace: true },
      ),
    [setParams, name, fallback],
  );
  return [value, set];
}

/** URL of a logs page that keeps the current query and time range. */
export function useLogsHref() {
  const [params] = useSearchParams();
  return useCallback(
    (path: string, overrides: Record<string, string | null> = {}) => {
      const p = new URLSearchParams();
      for (const k of RANGE_PARAMS) {
        const v = params.get(k);
        if (v) p.set(k, v);
      }
      for (const [k, v] of Object.entries(overrides)) {
        if (v === null || v === '') p.delete(k);
        else p.set(k, v);
      }
      const s = p.toString();
      return s ? `${path}?${s}` : path;
    },
    [params],
  );
}

/** Explorer URL for a query over an absolute time range. */
export function explorerUrl(query: string, from?: number, to?: number): string {
  const p = new URLSearchParams();
  if (query) p.set('q', query);
  if (from !== undefined && to !== undefined) {
    p.set('from', String(Math.round(from)));
    p.set('to', String(Math.round(to)));
  }
  const s = p.toString();
  return s ? `/logs?${s}` : '/logs';
}

// ------------------------------------------------------------------------------------- local state

/** useState persisted in localStorage (JSON). */
export function useStoredState<T>(key: string, initial: T): [T, (v: T | ((prev: T) => T)) => void] {
  const storageKey = `vigil.logs.${key}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(storageKey);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(value));
    } catch {
      /* storage full or disabled */
    }
  }, [storageKey, value]);
  return [value, setValue];
}

// ------------------------------------------------------------------------------------- header

type LogsTab = 'explorer' | 'patterns' | 'analytics' | 'pipelines';

const TABS: Array<{ value: LogsTab; label: string; path: string; icon: LucideIcon; keep: boolean }> = [
  { value: 'explorer', label: 'Explorer', path: '/logs', icon: ScanSearch, keep: true },
  { value: 'patterns', label: 'Patterns', path: '/logs/patterns', icon: Shapes, keep: true },
  { value: 'analytics', label: 'Analytics', path: '/logs/analytics', icon: ChartColumnBig, keep: true },
  { value: 'pipelines', label: 'Pipelines', path: '/logs/pipelines', icon: Workflow, keep: false },
];

/** Title row of the logs section: name, tabs and page actions. */
export function LogsHeader({ tab, actions, children }: { tab: LogsTab; actions?: ReactNode; children?: ReactNode }) {
  const href = useLogsHref();
  const location = useLocation();
  return (
    <div className="mb-3 flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
        <div className="flex min-h-10 items-center gap-2 pb-2">
          <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
            <Logs className="size-4" />
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Logs</h1>
        </div>
        <nav className="flex max-w-full flex-wrap items-center gap-1 self-end" aria-label="Logs views">
          {TABS.map((t) => {
            const active = t.value === tab;
            const Icon = t.icon;
            return (
              <Link
                key={t.value}
                to={t.keep ? href(t.path) : t.path}
                aria-current={active ? 'page' : undefined}
                state={location.state}
                className={clsx(
                  '-mb-px flex items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium transition-colors',
                  active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5" />
                {t.label}
              </Link>
            );
          })}
        </nav>
        {actions && <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

/** Search examples shown in the search bar help on the logs pages. */
export const LOG_SEARCH_EXAMPLES: Array<[string, string]> = [
  ['service:checkout status:error', 'Errors from one service'],
  ['@http.status_code:>=500', 'Server errors (attribute comparison)'],
  ['"connection refused"', 'Exact phrase in the message'],
  ['trace_id:4bf92f3577b34da6a3ce929d0e0e4736', 'Logs of one trace'],
  ['@duration_ms:>1000 -env:staging', 'Slow requests outside staging'],
];

// ------------------------------------------------------------------------------------- values

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  fractionalSecondDigits: 3,
  hourCycle: 'h23',
});

/** "Dec 11 14:03:22.123" in local time. */
export function formatLogTime(iso: string | number): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : TIME_FORMAT.format(d).replace(',', '');
}

/** Display value of a column: reserved fields, tags (`team`) or attributes (`@http.method`). */
export function fieldValue(log: LogEntry, field: string): unknown {
  if (field.startsWith('@')) return getAttribute(log.attributes, field.slice(1));
  switch (field) {
    case 'status':
    case 'service':
    case 'host':
    case 'source':
    case 'env':
    case 'message':
    case 'fingerprint':
      return log[field];
    case 'trace_id':
      return log.traceId;
    case 'span_id':
      return log.spanId;
    default:
      return log.tags[field];
  }
}

export function displayValue(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** Text with the given ranges wrapped in <mark>. */
export const Highlighted = memo(function Highlighted({ text, patterns, className }: { text: string; patterns: RegExp[]; className?: string }) {
  const parts = useMemo(() => {
    if (!patterns.length || !text) return null;
    const ranges = highlightRanges(text, patterns);
    if (!ranges.length) return null;
    const out: ReactNode[] = [];
    let at = 0;
    ranges.forEach(([a, b], i) => {
      if (a > at) out.push(text.slice(at, a));
      out.push(
        <mark key={i} className="rounded-[2px] bg-amber-300/25 text-amber-100">
          {text.slice(a, b)}
        </mark>,
      );
      at = b;
    });
    if (at < text.length) out.push(text.slice(at));
    return out;
  }, [text, patterns]);
  return <span className={className}>{parts ?? text}</span>;
});

/** Tiny bar sparkline. */
export function Sparkline({ values, color = '#818cf8', width = 120, height = 24, className }: { values: number[]; color?: string; width?: number; height?: number; className?: string }) {
  const max = Math.max(1, ...values);
  const w = values.length ? width / values.length : width;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={clsx('shrink-0', className)} aria-hidden>
      <line x1={0} x2={width} y1={height - 0.5} y2={height - 0.5} stroke="#27272a" />
      {values.map((v, i) => {
        if (!v) return null;
        const h = Math.max(1.5, (v / max) * (height - 2));
        return <rect key={i} x={i * w + 0.5} y={height - h} width={Math.max(1, w - 1)} height={h} rx={0.5} fill={color} fillOpacity={0.8} />;
      })}
    </svg>
  );
}

/** Horizontal stacked bar of status counts. */
export function StatusMix({ statuses, className }: { statuses: Partial<Record<string, number>>; className?: string }) {
  const entries = Object.entries(statuses)
    .filter(([, n]) => (n ?? 0) > 0)
    .sort((a, b) => statusRank(a[0]) - statusRank(b[0]));
  const total = entries.reduce((s, [, n]) => s + (n ?? 0), 0) || 1;
  return (
    <div
      className={clsx('flex h-1.5 w-24 overflow-hidden rounded-full bg-zinc-800', className)}
      title={entries.map(([s, n]) => `${statusMeta(s).label}: ${n}`).join(' · ')}
    >
      {entries.map(([s, n]) => (
        <div key={s} style={{ width: `${((n ?? 0) / total) * 100}%`, background: statusMeta(s).color }} />
      ))}
    </div>
  );
}

/** Rounded, readable number for measures (durations stay in their unit). */
export function formatMeasure(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(abs >= 1e10 ? 0 : 1)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e4) return `${(v / 1e3).toFixed(abs >= 1e5 ? 0 : 1)}k`;
  if (Number.isInteger(v)) return v.toLocaleString();
  return v.toLocaleString(undefined, { maximumFractionDigits: abs >= 100 ? 0 : abs >= 1 ? 2 : 4 });
}
