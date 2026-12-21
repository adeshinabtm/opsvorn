// Shared pieces of the code security pages: severity/state chips, production context, the section
// header with its sub-navigation and small formatting helpers.
import {
  ACTIVE_STATES,
  CODE_SEVERITIES,
  cweName,
  type CodeFindingSummary,
  type CodeSeverity,
  type FindingState,
  type ProductionContext,
} from '@shared/codesec';
import { clsx } from 'clsx';
import {
  Activity,
  Bug,
  ChevronLeft,
  ChevronRight,
  FileCode2,
  FolderGit2,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  Settings2,
  Terminal,
  TriangleAlert,
  Upload,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import { formatCompact, formatDate, formatNumber } from '../../lib/format';
import { useCodeOverview } from './api';

// ----------------------------------------------------------------------------------- severity

export const CODE_SEV_META: Record<CodeSeverity, { label: string; tone: BadgeTone; bar: string; text: string; hex: string }> = {
  critical: { label: 'Critical', tone: 'rose', bar: 'bg-rose-500', text: 'text-rose-300', hex: '#f43f5e' },
  high: { label: 'High', tone: 'orange', bar: 'bg-orange-400', text: 'text-orange-300', hex: '#fb923c' },
  medium: { label: 'Medium', tone: 'amber', bar: 'bg-amber-400', text: 'text-amber-300', hex: '#fbbf24' },
  low: { label: 'Low', tone: 'sky', bar: 'bg-sky-400', text: 'text-sky-300', hex: '#38bdf8' },
  info: { label: 'Info', tone: 'slate', bar: 'bg-slate-400', text: 'text-slate-300', hex: '#94a3b8' },
};

export const SEVERITY_DESC: CodeSeverity[] = [...CODE_SEVERITIES];

export function CodeSeverityBadge({ severity, className }: { severity: CodeSeverity; className?: string }) {
  const m = CODE_SEV_META[severity];
  return (
    <Badge tone={m.tone} className={className}>
      <span className={clsx('size-1.5 rounded-full', m.bar)} />
      {m.label}
    </Badge>
  );
}

/** Stacked bar of open findings by severity. */
export function SeverityBar({ counts, className }: { counts: Record<CodeSeverity, number>; className?: string }) {
  const total = SEVERITY_DESC.reduce((n, s) => n + (counts[s] ?? 0), 0);
  return (
    <div
      className={clsx('flex h-1.5 overflow-hidden rounded-full bg-zinc-800', className)}
      title={SEVERITY_DESC.filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`).join(', ') || 'No open findings'}
    >
      {total > 0 && SEVERITY_DESC.map((s) => (counts[s] ? <div key={s} className={CODE_SEV_META[s].bar} style={{ width: `${(counts[s] / total) * 100}%` }} /> : null))}
    </div>
  );
}

/** "2 C · 5 H · 1 M" style compact counters. */
export function SeverityCounts({ counts, className }: { counts: Record<CodeSeverity, number>; className?: string }) {
  const shown = SEVERITY_DESC.filter((s) => s !== 'info' && counts[s]);
  if (!shown.length) return <span className={clsx('text-xs text-zinc-600', className)}>None open</span>;
  return (
    <span className={clsx('tabular flex items-center gap-2 text-xs', className)}>
      {shown.map((s) => (
        <span key={s} className={CODE_SEV_META[s].text} title={`${counts[s]} ${s}`}>
          {counts[s]}
          <span className="ml-0.5 text-[10px] text-zinc-500 uppercase">{s[0]}</span>
        </span>
      ))}
    </span>
  );
}

// -------------------------------------------------------------------------------------- state

export const STATE_META: Record<FindingState, { label: string; tone: BadgeTone }> = {
  new: { label: 'New', tone: 'accent' },
  open: { label: 'Open', tone: 'amber' },
  reopened: { label: 'Reopened', tone: 'rose' },
  fixed: { label: 'Fixed', tone: 'emerald' },
  ignored: { label: 'Ignored', tone: 'slate' },
};

export function FindingStateBadge({ state }: { state: FindingState }) {
  return <Badge tone={STATE_META[state].tone}>{STATE_META[state].label}</Badge>;
}

export const isActive = (state: FindingState) => ACTIVE_STATES.includes(state);

// -------------------------------------------------------------------------- production context

export function formatRequests(n: number | undefined): string {
  if (n === undefined) return '';
  return `${formatCompact(n)} req/day`;
}

export function ProductionBadge({ production, compact }: { production: ProductionContext | null; compact?: boolean }) {
  if (!production?.reachable) return null;
  const where = production.route ? `${production.route.method} ${production.route.path}` : production.resource;
  const title = [
    `Seen in production${production.service ? ` (${production.service}${production.env ? `, ${production.env}` : ''})` : ''}`,
    where && `Handler: ${where}`,
    production.requestsPerDay !== undefined && `${formatCompact(production.requestsPerDay)} requests per day`,
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <Badge tone="violet" icon={<Activity />} title={title}>
      {compact ? 'Prod' : production.requestsPerDay !== undefined ? formatRequests(production.requestsPerDay) : 'In production'}
    </Badge>
  );
}

// ----------------------------------------------------------------------------------------- SLA

export function SlaCell({ finding }: { finding: Pick<CodeFindingSummary, 'slaDueAt' | 'slaBreached' | 'state'> }) {
  if (!finding.slaDueAt || !isActive(finding.state)) return <span className="text-zinc-600">—</span>;
  const ms = Date.parse(finding.slaDueAt) - Date.now();
  const breached = finding.slaBreached || ms < 0;
  const span = Math.abs(ms);
  const amount = span < 86_400_000 ? `${Math.max(1, Math.floor(span / 3_600_000))}h` : `${Math.floor(span / 86_400_000)}d`;
  return (
    <span
      title={`Fix by ${formatDate(finding.slaDueAt)}`}
      className={clsx('tabular inline-flex items-center gap-1 text-xs whitespace-nowrap', breached ? 'text-rose-300' : ms <= 3 * 86_400_000 ? 'text-amber-300' : 'text-zinc-400')}
    >
      {breached && <TriangleAlert className="size-3" />}
      {breached ? `${amount} overdue` : `${amount} left`}
    </span>
  );
}

// ------------------------------------------------------------------------------------- helpers

/** For a wrapped CodeBlock: break lines at spaces, and inside a word only when it is longer than the line. */
export const WRAP_AT_SPACES = '[&_pre]:[word-break:normal] [&_pre]:[overflow-wrap:anywhere]';

export const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : '—');

export function CweChips({ cwe, max = 2, link = true }: { cwe: string[]; max?: number; link?: boolean }) {
  if (!cwe.length) return null;
  const shown = cwe.slice(0, max);
  return (
    <span className="flex flex-wrap items-center gap-1">
      {shown.map((c) =>
        link ? (
          <Link
            key={c}
            to={`/code-security/findings?cwe=${encodeURIComponent(c)}`}
            title={cweName(c)}
            onClick={(e) => e.stopPropagation()}
            className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[10px] text-zinc-400 hover:bg-zinc-700 hover:text-zinc-200"
          >
            {c}
          </Link>
        ) : (
          <span key={c} title={cweName(c)} className="rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[10px] text-zinc-400">
            {c}
          </span>
        ),
      )}
      {cwe.length > max && <span className="text-[10px] text-zinc-500">+{cwe.length - max}</span>}
    </span>
  );
}

/** File path with the directory dimmed. */
export function PathLine({ path, line, className }: { path: string; line?: number; className?: string }) {
  const i = path.lastIndexOf('/');
  return (
    <span className={clsx('min-w-0 truncate font-mono text-xs', className)} title={line ? `${path}:${line}` : path}>
      {i >= 0 && <span className="text-zinc-500">{path.slice(0, i + 1)}</span>}
      <span className="text-zinc-300">{path.slice(i + 1)}</span>
      {line ? <span className="text-zinc-500">:{line}</span> : null}
    </span>
  );
}

export function ToolBadge({ tool }: { tool: string }) {
  if (tool === 'vigil') return null;
  return (
    <Badge tone="neutral" title={`Imported from ${tool} (SARIF)`}>
      {tool}
    </Badge>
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
          p.delete('page');
          return p;
        },
        { replace: true },
      ),
    [setParams, name, fallback],
  );
  return [value, set];
}

/** 1-based page number kept in the query string. */
export function usePage(): [number, (n: number) => void] {
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Math.floor(Number(params.get('page'))) || 1);
  const set = useCallback(
    (n: number) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (n <= 1) p.delete('page');
          else p.set('page', String(n));
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [page, set];
}

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (n: number) => void }) {
  if (!total) return null;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav className="flex items-center justify-between gap-3 border-t border-zinc-800/70 px-4 py-2 text-xs text-zinc-500" aria-label="Pagination">
      <span className="tabular">
        {from > total ? 0 : formatNumber(from)}–{formatNumber(to)} of {formatNumber(total)}
      </span>
      {pages > 1 && (
        <div className="flex items-center gap-1">
          <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={page <= 1} onClick={() => onPage(page - 1)}>
            Previous
          </Button>
          <span className="tabular px-1.5">
            {page} / {pages}
          </span>
          <Button size="xs" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            Next
            <ChevronRight />
          </Button>
        </div>
      )}
    </nav>
  );
}

// ---------------------------------------------------------------------------------- page chrome

export type CodeTab = 'overview' | 'findings' | 'repos' | 'secrets' | 'rules' | 'sarif' | 'setup' | 'settings';

const TABS: Array<{ value: CodeTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'overview', label: 'Overview', path: '/code-security', icon: LayoutDashboard },
  { value: 'findings', label: 'Findings', path: '/code-security/findings', icon: Bug },
  { value: 'repos', label: 'Repositories', path: '/code-security/repos', icon: FolderGit2 },
  { value: 'secrets', label: 'Secrets', path: '/code-security/secrets', icon: KeyRound },
  { value: 'rules', label: 'Rules', path: '/code-security/rules', icon: ListChecks },
  { value: 'sarif', label: 'SARIF', path: '/code-security/sarif', icon: Upload },
  { value: 'setup', label: 'CLI & CI', path: '/code-security/setup', icon: Terminal },
  { value: 'settings', label: 'Settings', path: '/code-security/settings', icon: Settings2 },
];

/** Section title with the code security sub-navigation and page actions. */
export function CodeSecHeader({ tab, actions }: { tab: CodeTab; actions?: ReactNode }) {
  const overview = useCodeOverview();
  const o = overview.data;
  const counts: Partial<Record<CodeTab, { n: number; hot: boolean; title: string }>> = o
    ? {
        findings: { n: o.openTotal, hot: o.open.critical > 0, title: `${o.openTotal} open findings` },
        repos: { n: o.repos.length, hot: false, title: `${o.repos.length} repositories` },
        secrets: o.secrets ? { n: o.secrets, hot: true, title: `${o.secrets} leaked secrets still present` } : undefined,
      }
    : {};
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
      <div className="flex min-h-10 items-center gap-2 pb-2">
        <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
          <FileCode2 className="size-4" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Code security</h1>
      </div>
      <nav className="-mb-px flex max-w-full items-center gap-1 self-end overflow-x-auto" aria-label="Code security views">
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

/** Small key/value chip used in headers ("branch main", "commit 1a2b3c4"). */
export function MetaChip({ label, children, mono = true }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900/60 px-1.5 py-0.5 text-[11px]">
      <span className="text-zinc-500">{label}</span>
      <span className={clsx('text-zinc-200', mono && 'font-mono')}>{children}</span>
    </span>
  );
}
