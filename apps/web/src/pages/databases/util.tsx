import { clsx } from 'clsx';
import { ChevronLeft, ChevronRight, Database, Plus } from 'lucide-react';
import { Fragment, useCallback, useMemo, type ReactNode } from 'react';
import { NavLink, useSearchParams } from 'react-router';
import {
  WAIT_GROUP_COLORS,
  WAIT_GROUP_HELP,
  type DbmInstance,
  type DbmInstanceStatus,
  type DbmMonitor,
  type DbmMonitorState,
  type DbmRecommendationSeverity,
} from '@shared/dbm';
import { EmptyState } from '../../components/data';
import { Select } from '../../components/form';
import { Badge, Button, ButtonLink, type BadgeTone } from '../../components/ui';
import { useCan } from '../../lib/auth';
import { formatBytes, formatCompact, formatDateTime, formatNumber, relativeTime } from '../../lib/format';
import { formatDur } from '../apm/util';

/** Default time range of the database pages: long enough to show a deploy next to the incident it caused. */
export const DBM_RANGE = '4h';

// ------------------------------------------------------------------------------------------ url state

const KEEP = ['t', 'from', 'to'] as const;

/** Links that keep the page's time range. */
export function useDbmLink() {
  const [params] = useSearchParams();
  return useCallback(
    (path: string, extra: Record<string, string | number | null | undefined> = {}) => {
      const [base, own] = path.split('?') as [string, string | undefined];
      const next = new URLSearchParams(own);
      for (const k of KEEP) {
        const v = params.get(k);
        if (v && !next.has(k)) next.set(k, v);
      }
      for (const [k, v] of Object.entries(extra)) {
        if (v === null || v === undefined || v === '') next.delete(k);
        else next.set(k, String(v));
      }
      const qs = next.toString();
      return qs ? `${base}?${qs}` : base;
    },
    [params],
  );
}

/** A view-defining URL parameter; changing it returns to the first page of results. */
export function useDbmParam(name: string, fallback = ''): [string, (v: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(name) ?? fallback;
  const set = useCallback(
    (v: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (v === null || v === '' || v === fallback) next.delete(name);
          else next.set(name, v);
          if (name !== 'page') next.delete('page');
          return next;
        },
        { replace: true },
      ),
    [name, fallback, setParams],
  );
  return [value, set];
}

export const instancePath = (id: string) => `/databases/instances/${id}`;
export const queryPath = (signature: string) => `/databases/queries/${signature}`;
export const planPath = (id: string) => `/databases/plans/${id}`;
export const monitorPath = (id: string) => `/databases/monitors/${id}`;

// ------------------------------------------------------------------------------------------ nav

const NAV = [
  { to: '/databases', label: 'Overview', end: true },
  { to: '/databases/queries', label: 'Queries', end: false },
  { to: '/databases/activity', label: 'Activity', end: false },
  { to: '/databases/recommendations', label: 'Recommendations', end: false },
  { to: '/databases/monitors', label: 'Data monitors', end: false },
  { to: '/databases/instances', label: 'Instances', end: false },
  { to: '/databases/setup', label: 'Setup', end: false },
];

export function DbmNav() {
  const link = useDbmLink();
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="Database Monitoring">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={link(n.to)}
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

// ------------------------------------------------------------------------------------------ badges

const INSTANCE_STATUS: Record<DbmInstanceStatus, { label: string; tone: BadgeTone; dot: string }> = {
  ok: { label: 'Healthy', tone: 'emerald', dot: 'bg-emerald-400' },
  degraded: { label: 'Degraded', tone: 'amber', dot: 'bg-amber-400' },
  error: { label: 'Unreachable', tone: 'rose', dot: 'bg-rose-400' },
  pending: { label: 'Pending', tone: 'sky', dot: 'bg-sky-400' },
  paused: { label: 'Paused', tone: 'neutral', dot: 'bg-zinc-500' },
};

export function InstanceStatusBadge({ status, className }: { status: DbmInstanceStatus; className?: string }) {
  const m = INSTANCE_STATUS[status];
  return (
    <Badge tone={m.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', m.dot)} />
      {m.label}
    </Badge>
  );
}

export function InstanceDot({ status, className }: { status: DbmInstanceStatus; className?: string }) {
  return <span title={INSTANCE_STATUS[status].label} className={clsx('inline-block size-2 shrink-0 rounded-full', INSTANCE_STATUS[status].dot, className)} />;
}

/** "Primary" or "Replica" once the server was reached. */
export function RoleBadge({ instance }: { instance: DbmInstance }) {
  if (!instance.info) return null;
  return instance.info.isReplica ? <Badge tone="violet">Replica</Badge> : <Badge tone="sky">Primary</Badge>;
}

export const MONITOR_STATE: Record<DbmMonitorState, { label: string; tone: BadgeTone; color: string }> = {
  ok: { label: 'OK', tone: 'emerald', color: '#34d399' },
  alert: { label: 'Alert', tone: 'rose', color: '#fb7185' },
  learning: { label: 'Learning', tone: 'sky', color: '#38bdf8' },
  changed: { label: 'Changed', tone: 'violet', color: '#a78bfa' },
  no_data: { label: 'No data', tone: 'neutral', color: '#71717a' },
  error: { label: 'Check failed', tone: 'amber', color: '#fbbf24' },
};

export function MonitorStateBadge({ state, className }: { state: DbmMonitorState; className?: string }) {
  const m = MONITOR_STATE[state];
  return (
    <Badge tone={m.tone} className={className}>
      <span className="size-1.5 rounded-full" style={{ background: m.color }} />
      {m.label}
    </Badge>
  );
}

const SEVERITY_TONE: Record<DbmRecommendationSeverity, BadgeTone> = { critical: 'rose', warning: 'amber', info: 'sky' };

export function RecSeverityBadge({ severity }: { severity: DbmRecommendationSeverity }) {
  return <Badge tone={SEVERITY_TONE[severity]}>{severity === 'critical' ? 'Critical' : severity === 'warning' ? 'Warning' : 'Info'}</Badge>;
}

export function waitColor(group: string): string {
  return WAIT_GROUP_COLORS[group] ?? '#71717a';
}

/** A wait group with its color, e.g. "Lock · transactionid". */
export function WaitLabel({ group, event, className }: { group: string; event?: string | null; className?: string }) {
  return (
    <span className={clsx('inline-flex min-w-0 items-center gap-1.5', className)} title={WAIT_GROUP_HELP[group]}>
      <span className="size-2 shrink-0 rounded-sm" style={{ background: waitColor(group) }} />
      <span className="truncate">
        {group}
        {event && event !== group && <span className="text-zinc-500"> · {event}</span>}
      </span>
    </span>
  );
}

/** Horizontal share bar of wait groups (or anything keyed by a color). */
export function ShareBar({ parts, className }: { parts: Array<{ key: string; value: number; color: string; label?: string }>; className?: string }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  if (!total) return <div className={clsx('h-2 rounded-full bg-zinc-800', className)} />;
  return (
    <div className={clsx('flex h-2 overflow-hidden rounded-full bg-zinc-800', className)}>
      {parts
        .filter((p) => p.value > 0)
        .map((p) => (
          <div key={p.key} title={`${p.label ?? p.key}: ${Math.round((p.value / total) * 100)}%`} style={{ width: `${(p.value / total) * 100}%`, background: p.color }} />
        ))}
    </div>
  );
}

/** A thin bar for a percentage (0-100). */
export function PctBar({ pct, color = '#818cf8', className }: { pct: number; color?: string; className?: string }) {
  return (
    <div className={clsx('h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)}>
      <div className="h-full rounded-full" style={{ width: `${Math.max(1, Math.min(100, pct))}%`, background: color }} />
    </div>
  );
}

// ------------------------------------------------------------------------------------------ formatting

export function formatMs(ms: number | null | undefined): string {
  return ms === 0 ? '0ms' : formatDur(ms);
}

/** Per-second rates keep two decimals below 10/s. */
export function formatRate(v: number | null | undefined, unit = '/s'): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return `0${unit}`;
  if (Math.abs(v) < 0.01) return `<0.01${unit}`;
  if (Math.abs(v) < 10) return `${v.toFixed(2)}${unit}`;
  if (Math.abs(v) < 100) return `${v.toFixed(1)}${unit}`;
  return `${formatCompact(v)}${unit}`;
}

/** Average active sessions (a 15-minute mean, or execution time per second): 0, <0.1, 2.5, 140. */
export function formatSessions(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v > 0 && v < 0.05) return '<0.1';
  return v >= 100 ? formatCompact(v) : String(Number(v.toFixed(1)));
}

/** Session and connection counts on chart axes: whole numbers stay whole, small fractions keep two decimals so ticks stay distinct. */
export function formatCount(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (Number.isInteger(v) || Math.abs(v) >= 10) return formatNumber(Math.round(v));
  return String(Number(v.toFixed(2)));
}

/** Where to start when nothing is chosen: the enabled instance with the most active sessions. */
export function busiestInstance(list: DbmInstance[]): DbmInstance | undefined {
  const enabled = list.filter((i) => i.enabled);
  return [...enabled].sort((a, b) => (b.summary?.activeSessions ?? 0) - (a.summary?.activeSessions ?? 0))[0] ?? list[0];
}

export function formatPct1(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v > 99.9 && v < 100) return '99.9%';
  return `${v >= 10 ? v.toFixed(1) : v.toFixed(2)}%`;
}

/** PostgreSQL blocks are 8 KiB. */
export function formatBlocks(blocks: number | null | undefined): string {
  if (blocks === null || blocks === undefined || !Number.isFinite(blocks)) return '—';
  return formatBytes(blocks * 8192);
}

export function formatMinutes(min: number | null | undefined): string {
  if (min === null || min === undefined || !Number.isFinite(min)) return '—';
  if (min < 1) return `${Math.round(min * 60)}s`;
  if (min < 120) return `${Math.round(min)}m`;
  if (min < 48 * 60) return `${(min / 60).toFixed(min < 600 ? 1 : 0)}h`;
  return `${(min / 1440).toFixed(1)}d`;
}

export function formatSeconds(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
  return formatMinutes(sec / 60);
}

/** A data monitor value in its own unit. */
export function formatMonitorValue(m: Pick<DbmMonitor, 'kind'>, v: number | null | undefined): string {
  if (v === null || v === undefined) return '—';
  switch (m.kind) {
    case 'freshness':
      return formatMinutes(v);
    case 'null_rate':
      return formatPct1(v);
    case 'schema':
      return `${formatNumber(v)} columns`;
    default:
      return formatNumber(Math.round(v));
  }
}

/** "limit 60 min" or "expected 1,200–1,900": what the last value was compared against. */
export function monitorExpectation(m: Pick<DbmMonitor, 'kind' | 'lastLow' | 'lastHigh' | 'config'>): string | null {
  switch (m.kind) {
    case 'freshness':
    case 'null_rate':
      return m.lastHigh !== null ? `limit ${formatMonitorValue(m, m.lastHigh)}` : null;
    case 'volume':
      if (m.lastLow !== null && m.lastHigh !== null) return `expected ${formatMonitorValue(m, m.lastLow)}–${formatMonitorValue(m, m.lastHigh)}`;
      if (m.lastLow !== null) return `at least ${formatMonitorValue(m, m.lastLow)}`;
      if (m.lastHigh !== null) return `at most ${formatMonitorValue(m, m.lastHigh)}`;
      return null;
    case 'schema':
      return null;
  }
}

export function formatRowsPerCall(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  if (v < 10) return v.toFixed(v < 1 ? 2 : 1);
  return formatNumber(Math.round(v));
}

export function formatInterval(sec: number): string {
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}

// ------------------------------------------------------------------------------------------ SQL

const KEYWORDS = new Set(
  (
    'select from where and or not in is null insert into values update set delete join left right inner outer full cross on as group by order having ' +
    'limit offset with returning distinct case when then else end union all exists between like ilike for asc desc nulls first last true false ' +
    'begin commit rollback create table index concurrently alter drop if using lateral over partition window do nothing conflict skip locked nowait ' +
    'share lock vacuum analyze explain any array cast unique primary key references default grant to interval recursive materialized view filter within'
  ).split(' '),
);
const FUNCS = new Set('count sum avg min max coalesce now date_trunc extract greatest least nullif lower upper length jsonb_build_object array_agg string_agg row_number rank'.split(' '));
const CLAUSES = new Set(['from', 'where', 'group', 'order', 'having', 'limit', 'offset', 'values', 'set', 'returning', 'union', 'join', 'left', 'right', 'inner', 'full', 'cross']);
const JOIN_PREFIX = new Set(['left', 'right', 'inner', 'full', 'cross', 'natural', 'outer']);
const SQL_RE = /(--[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^']|'')*'?)|("(?:[^"]|"")*"?)|(\$\d+|\?)|(\b\d+(?:\.\d+)?\b)|([A-Za-z_][A-Za-z0-9_$]*)|(\s+)|([^\sA-Za-z0-9_'"$]+|\$)/g;

type SqlPart = { t: 'comment' | 'str' | 'qid' | 'param' | 'num' | 'kw' | 'fn' | 'id' | 'ws' | 'op'; v: string };

function lexSql(sql: string): SqlPart[] {
  const out: SqlPart[] = [];
  for (const m of sql.matchAll(SQL_RE)) {
    const [v, comment, str, qid, param, num, word, ws] = m;
    if (comment) out.push({ t: 'comment', v });
    else if (str) out.push({ t: 'str', v });
    else if (qid) out.push({ t: 'qid', v });
    else if (param) out.push({ t: 'param', v });
    else if (num) out.push({ t: 'num', v });
    else if (word) {
      const lw = word.toLowerCase();
      out.push({ t: KEYWORDS.has(lw) ? 'kw' : FUNCS.has(lw) ? 'fn' : 'id', v });
    } else if (ws) out.push({ t: 'ws', v });
    else out.push({ t: 'op', v });
  }
  return out;
}

function nextWord(parts: SqlPart[], i: number): string {
  for (let j = i + 1; j < parts.length; j++) {
    const p = parts[j]!;
    if (p.t !== 'ws' && p.t !== 'comment') return p.v.trim().toLowerCase();
  }
  return '';
}

/** Puts the top-level clauses of a long one-line statement on their own lines. */
export function formatSql(sql: string): string {
  if (sql.includes('\n') || sql.length < 80) return sql;
  const parts = lexSql(sql);
  let depth = 0;
  let prev = '';
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.t === 'ws' || p.t === 'comment') continue;
    if (p.t === 'op') for (const ch of p.v) depth += ch === '(' ? 1 : ch === ')' ? -1 : 0;
    const w = p.t === 'kw' ? p.v.toLowerCase() : '';
    const before = parts[i - 1];
    if (w && depth === 0 && before?.t === 'ws') {
      const next = nextWord(parts, i);
      const clause =
        next !== '(' &&
        ((CLAUSES.has(w) && !(w === 'join' && JOIN_PREFIX.has(prev)) && !(w === 'set' && prev === 'update') && !(w === 'from' && prev === 'distinct')) ||
          (w === 'on' && next === 'conflict'));
      if (clause) before.v = '\n';
    }
    prev = p.v.trim().toLowerCase();
  }
  return parts.map((p) => p.v).join('');
}

const SQL_CLASS: Record<SqlPart['t'], string> = {
  comment: 'text-zinc-600 italic',
  str: 'text-emerald-300',
  qid: 'text-zinc-200',
  param: 'text-amber-300',
  num: 'text-sky-300',
  kw: 'text-violet-300',
  fn: 'text-sky-200',
  id: 'text-zinc-200',
  ws: '',
  op: 'text-zinc-500',
};

/** Syntax-highlighted SQL (keeps the original text). */
export function SqlHighlight({ sql }: { sql: string }) {
  const parts = useMemo(() => lexSql(sql), [sql]);
  return (
    <>
      {parts.map((p, i) => (p.t === 'ws' ? <Fragment key={i}>{p.v}</Fragment> : <span key={i} className={SQL_CLASS[p.t]}>{p.v}</span>))}
    </>
  );
}

/** One line of SQL for tables. */
export function SqlLine({ sql, className }: { sql: string; className?: string }) {
  const flat = useMemo(() => sql.replace(/\s+/g, ' ').trim().slice(0, 400), [sql]);
  return (
    <span className={clsx('block truncate font-mono text-xs', className)} title={sql.length < 2000 ? sql : undefined}>
      <SqlHighlight sql={flat} />
    </span>
  );
}

/** A statement in a code block, its clauses on separate lines. */
export function SqlBlock({ sql, className, actions }: { sql: string; className?: string; actions?: ReactNode }) {
  const pretty = useMemo(() => formatSql(sql), [sql]);
  return (
    <div className={clsx('relative rounded-lg border border-zinc-800 bg-zinc-950/70', className)}>
      {actions && <div className="absolute top-2 right-2 flex items-center gap-1">{actions}</div>}
      <pre className="max-h-80 overflow-auto px-4 py-3 pr-24 font-mono text-[12.5px] leading-relaxed break-words whitespace-pre-wrap">
        <SqlHighlight sql={pretty} />
      </pre>
    </div>
  );
}

// ------------------------------------------------------------------------------------------ pickers and shared bits

export function InstancePicker({
  instances,
  value,
  onChange,
  allowAll = true,
  className,
}: {
  instances: DbmInstance[];
  value: string;
  onChange: (id: string) => void;
  allowAll?: boolean;
  className?: string;
}) {
  return (
    <Select
      aria-label="Instance"
      className={clsx('w-48', className)}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={allowAll ? 'All instances' : undefined}
      options={instances.map((i) => ({ value: i.id, label: i.name }))}
    />
  );
}

export function Pager({ offset, limit, total, onOffset }: { offset: number; limit: number; total: number; onOffset: (offset: number) => void }) {
  if (total <= limit && offset === 0) return null;
  const end = Math.min(total, offset + limit);
  return (
    <div className="flex items-center justify-end gap-2 border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500">
      <span className="tabular">
        {formatNumber(Math.min(total, offset + 1))}–{formatNumber(end)} of {formatNumber(total)}
      </span>
      <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))} aria-label="Previous page">
        Prev
      </Button>
      <Button size="xs" variant="ghost" disabled={end >= total} onClick={() => onOffset(offset + limit)} aria-label="Next page">
        Next
        <ChevronRight className="size-3.5" />
      </Button>
    </div>
  );
}

/** Connections in use against max_connections. */
export function ConnUse({ connections, max, className }: { connections: number | null | undefined; max: number | null | undefined; className?: string }) {
  if (connections === null || connections === undefined) return <span className="text-zinc-600">—</span>;
  const pct = max ? (connections / max) * 100 : null;
  return (
    <div className={clsx('w-28', className)}>
      <div className="tabular text-xs text-zinc-300">
        {connections}
        {max ? <span className="text-zinc-500"> / {max}</span> : null}
      </div>
      {pct !== null && <PctBar pct={pct} color={pct > 85 ? '#fb7185' : pct > 70 ? '#fbbf24' : '#34d399'} className="mt-1" />}
    </div>
  );
}

export function AddDatabaseButton({ size = 'md' }: { size?: 'sm' | 'md' }) {
  const admin = useCan('admin');
  if (!admin) return null;
  return (
    <ButtonLink to="/databases/instances?add=1" variant="primary" size={size} icon={<Plus />}>
      Add database
    </ButtonLink>
  );
}

/** Shown on the data pages until a database is connected. */
export function NoInstances({ compact }: { compact?: boolean }) {
  const admin = useCan('admin');
  return (
    <EmptyState
      compact={compact}
      icon={<Database />}
      title="Connect a PostgreSQL database"
      description="Opsvorn reads pg_stat_statements, pg_stat_activity and the statistics views with a read-only monitoring role, so you get query performance, live sessions, explain plans and recommendations without an agent."
      action={
        <>
          {admin && (
            <ButtonLink to="/databases/instances?add=1" variant="primary" size="sm" icon={<Plus />}>
              Add database
            </ButtonLink>
          )}
          <ButtonLink to="/databases/setup" size="sm">
            Setup guide
          </ButtonLink>
        </>
      }
    />
  );
}

/** Joins the parts of a caption that have something to show with middle dots. */
export function caption(...parts: ReactNode[]): ReactNode {
  const shown = parts.filter((part) => part !== null && part !== undefined && part !== false && part !== '');
  if (!shown.length) return null;
  return shown.map((part, i) => (
    <Fragment key={i}>
      {i > 0 && ' · '}
      {part}
    </Fragment>
  ));
}

/** Relative time with the exact time on hover. */
export function Ago({ ts, fallback = '—', className }: { ts: number | null | undefined; fallback?: string; className?: string }) {
  if (!ts) return <span className={className}>{fallback}</span>;
  return (
    <time dateTime={new Date(ts).toISOString()} title={formatDateTime(ts)} className={className}>
      {relativeTime(ts)}
    </time>
  );
}
