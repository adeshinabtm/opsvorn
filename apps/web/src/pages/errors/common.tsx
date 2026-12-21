// Building blocks shared by the error tracking pages: the section header, issue badges, sparklines,
// assignee labels and URL state helpers.
import { clsx } from 'clsx';
import { CircleCheck, CircleDot, EyeOff, Flame, GitBranch, Archive, OctagonAlert, RotateCcw, Settings2, Sparkles, type LucideIcon } from 'lucide-react';
import { useCallback, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatCompact } from '../../lib/format';
import type { IssuePriority, IssueStatus, IssueSummary } from './types';

export const issueRef = (shortId: number) => `ERR-${shortId}`;
export const issueHref = (issue: Pick<IssueSummary, 'shortId'>) => `/errors/issues/${issueRef(issue.shortId)}`;

// ------------------------------------------------------------------------------------- header

export type ErrorsTab = 'issues' | 'releases' | 'settings';

const TABS: Array<{ value: ErrorsTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'issues', label: 'Issues', path: '/errors', icon: OctagonAlert },
  { value: 'releases', label: 'Releases', path: '/errors/releases', icon: GitBranch },
  { value: 'settings', label: 'Settings', path: '/errors/settings', icon: Settings2 },
];

/** Title row of the error tracking section: name, tabs and actions. */
export function ErrorsHeader({ tab, actions }: { tab: ErrorsTab; actions?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
      <div className="flex min-h-10 items-center gap-2 pb-2">
        <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
          <OctagonAlert className="size-4" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Error tracking</h1>
      </div>
      <nav className="-mb-px flex max-w-full items-center gap-1 self-end overflow-x-auto" aria-label="Error tracking views">
        {TABS.map((t) => {
          const active = t.value === tab;
          const Icon = t.icon;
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
            </Link>
          );
        })}
      </nav>
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2 pb-2">{actions}</div>}
    </div>
  );
}

// ------------------------------------------------------------------------------------- badges

export const STATUS: Record<IssueStatus, { label: string; tone: BadgeTone; icon: LucideIcon }> = {
  unresolved: { label: 'Unresolved', tone: 'rose', icon: CircleDot },
  resolved: { label: 'Resolved', tone: 'emerald', icon: CircleCheck },
  ignored: { label: 'Ignored', tone: 'slate', icon: EyeOff },
  archived: { label: 'Archived', tone: 'slate', icon: Archive },
};

export function StatusBadge({ issue }: { issue: Pick<IssueSummary, 'status' | 'resolveMode' | 'resolvedInRelease' | 'ignoreUntil'> }) {
  const s = STATUS[issue.status] ?? STATUS.unresolved;
  const Icon = s.icon;
  let label = s.label;
  if (issue.status === 'resolved' && issue.resolveMode === 'next_release') label = issue.resolvedInRelease ? `Resolved in ${issue.resolvedInRelease}` : 'Resolved in next release';
  else if (issue.status === 'resolved' && issue.resolveMode === 'in_version' && issue.resolvedInRelease) label = `Resolved in ${issue.resolvedInRelease}`;
  else if (issue.status === 'ignored' && issue.ignoreUntil) label = `Ignored ${ignoreText(issue.ignoreUntil)}`;
  return (
    <Badge tone={s.tone} icon={<Icon />}>
      {label}
    </Badge>
  );
}

export function ignoreText(c: NonNullable<IssueSummary['ignoreUntil']>): string {
  const parts: string[] = [];
  if (c.count) parts.push(`${formatCompact(c.count)} more events`);
  if (c.users) parts.push(`${formatCompact(c.users)} more users`);
  if (c.until) parts.push(`until ${new Date(c.until).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`);
  return parts.length ? `(${parts.join(' or ')})` : '';
}

export const PRIORITY: Record<IssuePriority, { label: string; tone: BadgeTone; dot: string }> = {
  high: { label: 'High', tone: 'rose', dot: 'bg-rose-400' },
  medium: { label: 'Medium', tone: 'amber', dot: 'bg-amber-400' },
  low: { label: 'Low', tone: 'slate', dot: 'bg-zinc-500' },
};

export function PriorityBadge({ priority }: { priority: IssuePriority }) {
  const p = PRIORITY[priority] ?? PRIORITY.medium;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-zinc-300" title={`${p.label} priority`}>
      <span className={clsx('size-2 rounded-full', p.dot)} />
      {p.label}
    </span>
  );
}

const LEVEL_COLORS: Record<string, string> = { fatal: 'bg-rose-500', error: 'bg-rose-400', warning: 'bg-amber-400', info: 'bg-sky-400' };

export function LevelMark({ level, className }: { level: string; className?: string }) {
  return <span className={clsx('inline-block w-1 shrink-0 self-stretch rounded-full', LEVEL_COLORS[level] ?? 'bg-zinc-600', className)} title={`Level: ${level}`} />;
}

export const SOURCE_LABELS: Record<string, string> = { apm: 'APM', rum: 'RUM', logs: 'Logs', mobile: 'Mobile', sdk: 'SDK' };
const SOURCE_TONES: Record<string, BadgeTone> = { apm: 'violet', rum: 'sky', logs: 'amber', mobile: 'emerald', sdk: 'neutral' };

export function SourceBadges({ sources }: { sources: string[] }) {
  return (
    <>
      {sources.map((s) => (
        <Badge key={s} tone={SOURCE_TONES[s] ?? 'neutral'} title={`Seen through ${SOURCE_LABELS[s] ?? s}`}>
          {SOURCE_LABELS[s] ?? s}
        </Badge>
      ))}
    </>
  );
}

export function NewBadges({ issue }: { issue: Pick<IssueSummary, 'isNew' | 'isRegressed' | 'regressedInRelease'> }) {
  return (
    <>
      {issue.isNew && (
        <Badge tone="accent" icon={<Sparkles />} title="First seen in the last 24 hours">
          New
        </Badge>
      )}
      {issue.isRegressed && (
        <Badge tone="orange" icon={<RotateCcw />} title={issue.regressedInRelease ? `Came back in ${issue.regressedInRelease}` : 'Came back after being resolved'}>
          Regressed{issue.regressedInRelease ? ` in ${issue.regressedInRelease}` : ''}
        </Badge>
      )}
    </>
  );
}

export function SpikeBadge() {
  return (
    <Badge tone="rose" icon={<Flame />} title="Events are rising fast">
      Spiking
    </Badge>
  );
}

/** Whether the newest quarter of a sparkline holds most of its events (a burst). */
export function isSpiking(spark: number[]): boolean {
  if (spark.length < 8) return false;
  const total = spark.reduce((a, b) => a + b, 0);
  if (total < 10) return false;
  const tail = spark.slice(-Math.ceil(spark.length / 4)).reduce((a, b) => a + b, 0);
  return tail / total > 0.6;
}

// ------------------------------------------------------------------------------------- charts

/** Event count bars (one per bucket). */
export function SparkBars({ values, width = 96, height = 24, color = 'bg-rose-400/70', className }: { values: number[]; width?: number; height?: number; color?: string; className?: string }) {
  const max = Math.max(1, ...values);
  return (
    <div className={clsx('flex items-end gap-px', className)} style={{ width, height }} aria-hidden>
      {values.map((v, i) => (
        <div key={i} className={clsx('min-h-px flex-1 rounded-[1px]', v ? color : 'bg-zinc-800')} style={{ height: `${v ? Math.max(8, (v / max) * 100) : 4}%` }} />
      ))}
    </div>
  );
}

// ------------------------------------------------------------------------------------- people

/** "team:payments" → "#payments"; users show their name. */
export function assigneeText(assignee: string | null, name: string | null): string {
  if (!assignee) return 'Unassigned';
  if (assignee.startsWith('team:')) return `#${assignee.slice(5)}`;
  return name ?? assignee.replace(/^user:/, '');
}

// ------------------------------------------------------------------------------------- URL state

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
          if (name !== 'offset') p.delete('offset');
          return p;
        },
        { replace: true },
      ),
    [setParams, name, fallback],
  );
  return [value, set];
}

/** Sets several URL parameters at once (separate setters in one tick would overwrite each other). */
export function useSetParams(): (patch: Record<string, string | null>) => void {
  const [, setParams] = useSearchParams();
  return useCallback(
    (patch: Record<string, string | null>) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === '') p.delete(k);
            else p.set(k, v);
          }
          if (!('offset' in patch)) p.delete('offset');
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
}

export function frameLabel(f: { function: string | null; module: string | null; file: string | null; mapped?: { function: string | null; file: string | null } }): string {
  return f.mapped?.function ?? f.function ?? f.module ?? '<anonymous>';
}
