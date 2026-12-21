// Shared pieces of the Data explorer pages: the section header, URL state, value formatting and
// downloads.
import { clsx } from 'clsx';
import { Bookmark, CalendarClock, Code2, Sheet, Siren, Table2, type LucideIcon } from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Badge, type BadgeTone } from '../../components/ui';
import { useSavedQueries, useSqlMonitors, useUserTables, useReports, type ColType } from './api';

export type ExplorerTab = 'editor' | 'queries' | 'tables' | 'reports' | 'monitors';

const TABS: Array<{ value: ExplorerTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'editor', label: 'Editor', path: '/explorer', icon: Code2 },
  { value: 'queries', label: 'Saved queries', path: '/explorer/queries', icon: Bookmark },
  { value: 'tables', label: 'Tables & views', path: '/explorer/tables', icon: Table2 },
  { value: 'reports', label: 'Reports', path: '/explorer/reports', icon: CalendarClock },
  { value: 'monitors', label: 'SQL monitors', path: '/explorer/monitors', icon: Siren },
];

export function ExplorerHeader({ tab, actions }: { tab: ExplorerTab; actions?: ReactNode }) {
  const queries = useSavedQueries();
  const tables = useUserTables();
  const reports = useReports();
  const monitors = useSqlMonitors();
  const alerting = monitors.data?.filter((m) => m.status === 'alert').length ?? 0;
  const counts: Partial<Record<ExplorerTab, { n: number; hot?: boolean; title: string }>> = {
    queries: queries.data ? { n: queries.data.length, title: `${queries.data.length} saved queries` } : undefined,
    tables: tables.data ? { n: tables.data.length, title: `${tables.data.length} reference tables and views` } : undefined,
    reports: reports.data ? { n: reports.data.length, title: `${reports.data.length} scheduled reports` } : undefined,
    monitors: monitors.data
      ? alerting
        ? { n: alerting, hot: true, title: `${alerting} monitors alerting` }
        : { n: monitors.data.length, title: `${monitors.data.length} SQL monitors` }
      : undefined,
  };
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
      <div className="flex min-h-10 items-center gap-2 pb-2">
        <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
          <Sheet className="size-4" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Data explorer</h1>
      </div>
      <nav className="-mb-px flex max-w-full items-center gap-1 self-end overflow-x-auto" aria-label="Data explorer views">
        {TABS.map((t) => {
          const active = t.value === tab;
          const Icon = t.icon;
          const c = counts[t.value];
          return (
            <Link
              key={t.value}
              to={t.path}
              aria-current={active ? 'page' : undefined}
              className={clsx(
                'flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium transition-colors',
                active ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
              )}
            >
              <Icon className="size-3.5" />
              {t.label}
              {c && (
                <span
                  title={c.title}
                  className={clsx(
                    'tabular rounded-full px-1.5 py-px text-[10px]',
                    c.hot ? 'bg-rose-500/15 text-rose-300' : active ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800 text-zinc-400',
                  )}
                >
                  {c.n}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
    </div>
  );
}

/** A query-string backed value ("" and the fallback are left out of the URL). */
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

// ------------------------------------------------------------------ values

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Timestamps in local time, to the millisecond when there is one. */
export function formatTimestamp(v: string): string {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  const ms = d.getMilliseconds();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${ms ? `.${pad(ms, 3)}` : ''}`;
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
const DAY_MS = 86_400_000;

/**
 * Display type per column: timestamp columns whose values all fall on UTC midnight (CSV dates,
 * daily buckets) read as calendar dates instead of shifting to the evening before in local time.
 */
export function displayTypes(columns: Array<{ type: string }>, rows: unknown[][]): string[] {
  const sample = rows.length > 5000 ? rows.slice(0, 5000) : rows;
  return columns.map((c, i) => {
    if (c.type !== 'timestamp') return c.type;
    let seen = false;
    for (const r of sample) {
      const v = r[i];
      if (v === null || v === undefined) continue;
      const t = typeof v === 'string' ? Date.parse(v) : NaN;
      if (Number.isNaN(t) || t % DAY_MS !== 0) return c.type;
      seen = true;
    }
    return seen ? 'date' : c.type;
  });
}

/** Display text of a result cell. */
export function displayValue(v: unknown, type: ColType | string): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return numberFormat.format(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (type === 'timestamp' && typeof v === 'string') return formatTimestamp(v);
  if (type === 'date' && typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? v : new Date(t).toISOString().slice(0, 10);
  }
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Raw text of a cell for copying and exports. */
export function rawValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export const TYPE_TONES: Record<string, string> = {
  number: 'text-sky-300',
  text: 'text-emerald-300',
  bool: 'text-violet-300',
  timestamp: 'text-amber-300',
  interval: 'text-orange-300',
  json: 'text-pink-300',
  uuid: 'text-zinc-400',
  computed: 'text-accent-300',
};

export function TypeTag({ type, className }: { type: string; className?: string }) {
  const short: Record<string, string> = { number: 'num', text: 'text', bool: 'bool', timestamp: 'time', interval: 'intv', json: 'json', uuid: 'uuid', computed: 'calc' };
  return <span className={clsx('font-mono text-[10px] tracking-tight', TYPE_TONES[type] ?? 'text-zinc-500', className)}>{short[type] ?? type}</span>;
}

// ------------------------------------------------------------------ downloads

/** CSV with formula-looking cells prefixed so spreadsheets do not evaluate them. */
export function toCsv(columns: Array<{ name: string }>, rows: unknown[][]): string {
  const esc = (s: string) => {
    const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const lines = [columns.map((c) => esc(c.name)).join(',')];
  for (const r of rows) lines.push(r.map((v) => (typeof v === 'number' ? String(v) : esc(rawValue(v)))).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

export function toJsonRows(columns: Array<{ name: string }>, rows: unknown[][]): string {
  return JSON.stringify(
    rows.map((r) => Object.fromEntries(columns.map((c, i) => [c.name, r[i] ?? null]))),
    null,
    2,
  );
}

export function downloadFile(name: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function fileSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'query';
}

// ------------------------------------------------------------------ statuses

const STATUS: Record<string, { tone: BadgeTone; dot: string; label: string }> = {
  ok: { tone: 'emerald', dot: 'bg-emerald-400', label: 'OK' },
  alert: { tone: 'rose', dot: 'bg-rose-400', label: 'Alerting' },
  pending: { tone: 'slate', dot: 'bg-slate-400', label: 'Pending' },
  disabled: { tone: 'neutral', dot: 'bg-zinc-500', label: 'Disabled' },
  error: { tone: 'orange', dot: 'bg-orange-400', label: 'Error' },
  success: { tone: 'emerald', dot: 'bg-emerald-400', label: 'Delivered' },
  partial: { tone: 'amber', dot: 'bg-amber-400', label: 'Partly delivered' },
  failed: { tone: 'rose', dot: 'bg-rose-400', label: 'Failed' },
  done: { tone: 'emerald', dot: 'bg-emerald-400', label: 'Done' },
  cancelled: { tone: 'neutral', dot: 'bg-zinc-500', label: 'Cancelled' },
  timeout: { tone: 'amber', dot: 'bg-amber-400', label: 'Timed out' },
  empty: { tone: 'slate', dot: 'bg-slate-400', label: 'No rows' },
};

export function StatusBadge({ status, label, title }: { status: string; label?: string; title?: string }) {
  const s = STATUS[status] ?? { tone: 'neutral' as BadgeTone, dot: 'bg-zinc-500', label: status };
  return (
    <Badge tone={s.tone} title={title}>
      <span className={clsx('size-1.5 rounded-full', s.dot)} />
      {label ?? s.label}
    </Badge>
  );
}

export function minutesLabel(m: number | null | undefined): string {
  if (m === null || m === undefined) return '—';
  if (m % 1440 === 0) return `${m / 1440}d`;
  if (m % 60 === 0) return `${m / 60}h`;
  return `${m}m`;
}
