import clsx from 'clsx';
import {
  Activity,
  ArrowRight,
  BellRing,
  Boxes,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleMinus,
  CirclePlus,
  CircleX,
  Cloud,
  Equal,
  FolderGit2,
  Gauge,
  GitBranch,
  Globe,
  LayoutDashboard,
  Lock,
  PanelsTopLeft,
  PencilLine,
  Siren,
  TriangleAlert,
  UserRound,
  Workflow,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useMemo, useState, type ReactNode, type Ref } from 'react';
import { useSearchParams } from 'react-router';
import { Badge, Button, type BadgeTone } from '../../components/ui';
import type { ApplyItem, ChangeAction, DiffEntry, DriftStatus, PlanChange, PlanDetail, PlanIssue, PlanStatus, PlanSummary, SourceType } from './api';

// ------------------------------------------------------------------ URL state

/** A search param as state; the fallback value is kept out of the URL. */
export function useParam(name: string, fallback = ''): [string, (v: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const value = params.get(name) ?? fallback;
  const set = useCallback(
    (v: string | null) =>
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (v === null || v === '' || v === fallback) next.delete(name);
          else next.set(name, v);
          return next;
        },
        { replace: true },
      ),
    [name, fallback, setParams],
  );
  return [value, set];
}

/** Switches to another tab of the page, optionally with that tab's params. */
export function useGoToTab() {
  const [, setParams] = useSearchParams();
  return useCallback(
    (tab: string, extra: Record<string, string> = {}) => setParams(tab === 'overview' ? extra : { tab, ...extra }, { replace: false }),
    [setParams],
  );
}

// ------------------------------------------------------------------ labels

export const KIND_ICONS: Record<string, LucideIcon> = {
  Monitor: Activity,
  NotificationChannel: BellRing,
  SLO: Gauge,
  MaintenanceWindow: Wrench,
  StatusPage: PanelsTopLeft,
  User: UserRound,
  Schedule: CalendarClock,
  EscalationPolicy: Siren,
  Service: Boxes,
  Dashboard: LayoutDashboard,
  LogPipeline: Workflow,
  CloudAccount: Cloud,
};

export function KindIcon({ kind, className }: { kind: string; className?: string }) {
  const Icon = KIND_ICONS[kind] ?? Boxes;
  return <Icon className={clsx('size-3.5 shrink-0 text-zinc-500', className)} />;
}

/** Where a resource of a kind is edited in the app. */
export function resourceHref(kind: string, id: string): string | null {
  const e = encodeURIComponent(id);
  switch (kind) {
    case 'Monitor':
      return `/monitors/${e}`;
    case 'NotificationChannel':
      return '/channels';
    case 'SLO':
      return `/slos/${e}`;
    case 'MaintenanceWindow':
      return '/maintenance';
    case 'StatusPage':
      return `/status-pages/${e}`;
    case 'User':
      return '/users';
    case 'Schedule':
      return `/schedules/${e}`;
    case 'EscalationPolicy':
      return `/escalation-policies/${e}`;
    case 'Service':
      return `/services/${e}`;
    case 'Dashboard':
      return `/dashboards/${e}`;
    case 'Powerpack':
      return `/powerpacks/${e}`;
    case 'LogPipeline':
      return `/logs/pipelines/${e}`;
    case 'CloudAccount':
      return '/data-sources/cloud';
    default:
      return null;
  }
}

export const ORIGIN_LABELS: Record<string, string> = { ui: 'Web UI', cli: 'opsvornctl', api: 'API', sync: 'Git sync', import: 'Import' };
export const originLabel = (o: string | null | undefined) => (o ? (ORIGIN_LABELS[o] ?? o) : '—');

export const SOURCE_TYPE_LABELS: Record<SourceType, string> = { github: 'GitHub', https: 'HTTPS archive', directory: 'Directory' };
const SOURCE_TYPE_ICONS: Record<SourceType, LucideIcon> = { github: GitBranch, https: Globe, directory: FolderGit2 };

export function SourceTypeIcon({ type, className }: { type: SourceType; className?: string }) {
  const Icon = SOURCE_TYPE_ICONS[type] ?? GitBranch;
  return <Icon className={clsx('size-3.5 shrink-0', className)} />;
}

/** Where a source reads from, in one line. */
export function sourceLocation(s: { type: SourceType; config: Record<string, unknown> }): string {
  const c = s.config;
  const path = typeof c.path === 'string' && c.path ? `/${c.path.replace(/^\/+/, '')}` : '';
  if (s.type === 'github') return `${String(c.repo ?? '')}@${String(c.branch ?? 'main')}${path}`;
  if (s.type === 'https') return `${String(c.url ?? '')}${path ? ` (${path.slice(1)})` : ''}`;
  return `${String(c.dir ?? '')}${path}`;
}

/** Git SHAs and content hashes ("dir:…", "sha256:…") in a short form. */
export function shortCommit(c: string | null | undefined): string {
  if (!c) return '';
  const bare = c.replace(/^(?:dir|sha256):/, '');
  return /^[0-9a-f]{12,}$/i.test(bare) ? bare.slice(0, 10) : c.length > 24 ? `${c.slice(0, 23)}…` : c;
}

export function CommitChip({ commit, href, className }: { commit: string | null | undefined; href?: string | null; className?: string }) {
  if (!commit) return null;
  const cls = clsx('inline-flex items-center rounded bg-zinc-800/80 px-1.5 py-px font-mono text-[11px] text-zinc-300', className);
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" title={commit} className={clsx(cls, 'hover:text-accent-200')} onClick={(e) => e.stopPropagation()}>
      {shortCommit(commit)}
    </a>
  ) : (
    <span title={commit} className={cls}>
      {shortCommit(commit)}
    </span>
  );
}

// ------------------------------------------------------------------ status badges

export const PLAN_STATUS: Record<PlanStatus, { label: string; tone: BadgeTone }> = {
  planned: { label: 'Planned', tone: 'sky' },
  pending_approval: { label: 'Awaiting approval', tone: 'amber' },
  applying: { label: 'Applying', tone: 'sky' },
  applied: { label: 'Applied', tone: 'emerald' },
  partial: { label: 'Partially applied', tone: 'orange' },
  failed: { label: 'Failed', tone: 'rose' },
  invalid: { label: 'Invalid', tone: 'rose' },
  noop: { label: 'No changes', tone: 'neutral' },
  discarded: { label: 'Discarded', tone: 'slate' },
  superseded: { label: 'Superseded', tone: 'slate' },
};

export function PlanStatusBadge({ status }: { status: PlanStatus }) {
  const s = PLAN_STATUS[status] ?? { label: status, tone: 'neutral' as const };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

const SOURCE_STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  never: { label: 'Never synced', tone: 'neutral' },
  ok: { label: 'Synced', tone: 'emerald' },
  noop: { label: 'Up to date', tone: 'emerald' },
  pending_approval: { label: 'Awaiting approval', tone: 'amber' },
  partial: { label: 'Partially applied', tone: 'orange' },
  failed: { label: 'Failed', tone: 'rose' },
  discarded: { label: 'Plan discarded', tone: 'slate' },
};

export function SourceStatusBadge({ status, enabled = true }: { status: string; enabled?: boolean }) {
  if (!enabled) return <Badge tone="slate">Paused</Badge>;
  const s = SOURCE_STATUS[status] ?? { label: status, tone: 'neutral' as const };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export const DRIFT_STATUS: Record<DriftStatus, { label: string; tone: BadgeTone }> = {
  in_sync: { label: 'In sync', tone: 'emerald' },
  drifted: { label: 'Drifted', tone: 'amber' },
  missing: { label: 'Deleted outside code', tone: 'rose' },
  error: { label: 'Check failed', tone: 'rose' },
};

export function DriftBadge({ status }: { status: DriftStatus | null | undefined }) {
  if (!status) return null;
  const s = DRIFT_STATUS[status] ?? { label: status, tone: 'neutral' as const };
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

const ACTIONS: Record<ChangeAction, { label: string; tone: BadgeTone; icon: LucideIcon; text: string }> = {
  create: { label: 'Create', tone: 'emerald', icon: CirclePlus, text: 'text-emerald-400' },
  update: { label: 'Update', tone: 'amber', icon: PencilLine, text: 'text-amber-400' },
  delete: { label: 'Delete', tone: 'rose', icon: CircleMinus, text: 'text-rose-400' },
  noop: { label: 'Unchanged', tone: 'neutral', icon: Equal, text: 'text-zinc-500' },
};

/** "+2 ~1 −1" chips for a plan summary. */
export function SummaryChips({ summary, className }: { summary: Partial<PlanSummary> | null | undefined; className?: string }) {
  const s = summary ?? {};
  const parts: Array<[string, number, string]> = [
    ['create', s.create ?? 0, 'bg-emerald-500/12 text-emerald-300'],
    ['update', s.update ?? 0, 'bg-amber-500/12 text-amber-300'],
    ['delete', s.delete ?? 0, 'bg-rose-500/12 text-rose-300'],
  ];
  const adopt = s.adopt ?? 0;
  const work = parts.some(([, n]) => n > 0) || adopt > 0;
  return (
    <span className={clsx('inline-flex flex-wrap items-center gap-1', className)}>
      {work ? (
        parts
          .filter(([, n]) => n > 0)
          .map(([k, n, cls]) => (
            <span key={k} title={`${n} to ${k}`} className={clsx('tabular rounded px-1.5 py-px font-mono text-[11px]', cls)}>
              {k === 'create' ? '+' : k === 'update' ? '~' : '−'}
              {n}
            </span>
          ))
      ) : (
        <span className="text-xs text-zinc-500">No changes</span>
      )}
      {adopt > 0 && (
        <span title={`${adopt} existing resource${adopt === 1 ? '' : 's'} adopted`} className="tabular rounded bg-sky-500/12 px-1.5 py-px font-mono text-[11px] text-sky-300">
          ⤓{adopt}
        </span>
      )}
      {(s.errors ?? 0) > 0 && <span className="tabular rounded bg-rose-500/12 px-1.5 py-px text-[11px] text-rose-300">{s.errors} error{s.errors === 1 ? '' : 's'}</span>}
    </span>
  );
}

// ------------------------------------------------------------------ diffs

const isSecretMarker = (v: unknown) => typeof v === 'string' && /^\(secret:[^)]*\)$/.test(v);

function DiffValue({ value, secret, tone }: { value: unknown; secret?: boolean; tone: 'before' | 'after' }) {
  const cls = tone === 'before' ? 'bg-rose-500/10 text-rose-200' : 'bg-emerald-500/10 text-emerald-200';
  if (secret || isSecretMarker(value)) {
    return (
      <span className={clsx('inline-flex items-center gap-1 rounded px-1.5 py-px', cls)}>
        <Lock className="size-3" />
        secret
      </span>
    );
  }
  const text = value === undefined ? '' : typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value, null, typeof value === 'object' && value !== null ? 2 : 0);
  const long = text.length > 80 || text.includes('\n');
  return long ? (
    <pre className={clsx('mt-1 max-h-60 overflow-auto rounded px-2 py-1 whitespace-pre-wrap break-all', cls)}>{text}</pre>
  ) : (
    <span className={clsx('rounded px-1.5 py-px break-all', cls)}>{text}</span>
  );
}

/** Field-level diff. `before` and `after` are labeled by the caller (live → in code, applied → live now). */
export function DiffView({
  entries,
  beforeLabel = 'Live',
  afterLabel = 'In code',
  empty = 'No field differences',
  className,
}: {
  entries: DiffEntry[];
  beforeLabel?: string;
  afterLabel?: string;
  empty?: ReactNode;
  className?: string;
}) {
  if (!entries.length) return <p className={clsx('text-xs text-zinc-500', className)}>{empty}</p>;
  return (
    <div className={clsx('overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950/50 font-mono text-[11.5px]', className)}>
      <div className="flex items-center gap-2 border-b border-zinc-800/80 px-3 py-1.5 font-sans text-[11px] text-zinc-500">
        <span className="text-rose-300/80">{beforeLabel}</span>
        <ArrowRight className="size-3" />
        <span className="text-emerald-300/80">{afterLabel}</span>
        <span className="ml-auto">
          {entries.length} field{entries.length === 1 ? '' : 's'}
        </span>
      </div>
      <div className="divide-y divide-zinc-800/60">
        {entries.map((e, i) => (
          <div key={`${e.path}-${i}`} className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2 px-3 py-1.5 sm:grid-cols-[1rem_minmax(8rem,14rem)_minmax(0,1fr)]">
            <span className={clsx('select-none', e.op === 'add' ? 'text-emerald-400' : e.op === 'remove' ? 'text-rose-400' : 'text-amber-400')}>
              {e.op === 'add' ? '+' : e.op === 'remove' ? '−' : '~'}
            </span>
            <span className="truncate text-zinc-300" title={e.path}>
              {e.path}
            </span>
            <span className="col-start-2 flex min-w-0 flex-wrap items-center gap-1.5 text-zinc-400 sm:col-start-3">
              {e.op !== 'add' && <DiffValue value={e.before} secret={e.secret} tone="before" />}
              {e.op === 'replace' && <ArrowRight className="size-3 shrink-0 text-zinc-600" />}
              {e.op !== 'remove' && <DiffValue value={e.after} secret={e.secret} tone="after" />}
              {e.op === 'remove' && <span className="font-sans text-[11px] text-zinc-500">removed</span>}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ plans

export function IssueList({ issues, tone, title }: { issues: PlanIssue[]; tone: 'error' | 'warning'; title: string }) {
  if (!issues.length) return null;
  const Icon = tone === 'error' ? CircleX : TriangleAlert;
  return (
    <div className={clsx('rounded-lg border px-3 py-2.5', tone === 'error' ? 'border-rose-500/30 bg-rose-500/[0.06]' : 'border-amber-500/25 bg-amber-500/[0.05]')}>
      <div className={clsx('mb-1.5 flex items-center gap-1.5 text-xs font-semibold', tone === 'error' ? 'text-rose-300' : 'text-amber-300')}>
        <Icon className="size-3.5" />
        {title}
      </div>
      <ul className="space-y-1 text-xs text-zinc-300">
        {issues.slice(0, 50).map((x, i) => (
          <li key={i} className="flex flex-wrap items-baseline gap-x-2">
            {(x.kind || x.name) && (
              <span className="font-mono text-[11px] text-zinc-400">
                {x.kind}
                {x.name ? `/${x.name}` : ''}
              </span>
            )}
            <span className="min-w-0 break-words">{x.message}</span>
            {x.file && (
              <span className="font-mono text-[11px] text-zinc-500">
                {x.file}
                {x.index !== undefined ? ` #${x.index + 1}` : ''}
              </span>
            )}
          </li>
        ))}
        {issues.length > 50 && <li className="text-zinc-500">…and {issues.length - 50} more</li>}
      </ul>
    </div>
  );
}

const ACTION_ORDER: ChangeAction[] = ['create', 'update', 'delete', 'noop'];

function ResultBadge({ result }: { result: ApplyItem | undefined }) {
  if (!result) return null;
  if (result.skipped) return <Badge tone="slate" title={result.skipped}>Skipped</Badge>;
  return result.ok ? (
    <Badge tone="emerald" icon={<CircleCheck />}>
      Done
    </Badge>
  ) : (
    <Badge tone="rose" icon={<CircleX />} title={result.error}>
      Failed
    </Badge>
  );
}

function ChangeRow({ change, result, open, onToggle }: { change: PlanChange; result?: ApplyItem; open: boolean; onToggle: () => void }) {
  const a = ACTIONS[change.action];
  const Icon = a.icon;
  const expandable = change.diff.length > 0 || change.warnings.length > 0 || !!result?.error;
  return (
    <div className="border-b border-zinc-800/60 last:border-b-0">
      <button
        type="button"
        onClick={expandable ? onToggle : undefined}
        className={clsx('flex w-full items-center gap-2.5 px-3 py-2 text-left', expandable ? 'cursor-pointer hover:bg-zinc-800/30' : 'cursor-default')}
      >
        <span className="w-3.5 text-zinc-600">{expandable ? open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" /> : null}</span>
        <Icon className={clsx('size-4 shrink-0', a.text)} />
        <KindIcon kind={change.kind} />
        <span className="min-w-0 flex-1 truncate text-[13px]">
          <span className="text-zinc-500">{change.kind}/</span>
          <span className="font-medium text-zinc-100">{change.name}</span>
          {change.display && change.display !== change.name && <span className="ml-2 text-xs text-zinc-500">{change.display}</span>}
        </span>
        {change.adopt && (
          <Badge tone="sky" title="An existing resource becomes managed by code">
            Adopt
          </Badge>
        )}
        {change.renamedFrom && <Badge tone="violet">Renamed from {change.renamedFrom}</Badge>}
        {change.takeOver && (
          <Badge tone="orange" title="Moves from another source">
            Take over
          </Badge>
        )}
        {change.warnings.length > 0 && <TriangleAlert className="size-3.5 text-amber-400" />}
        {change.action === 'update' && <span className="text-[11px] text-zinc-500">{change.diff.length} field{change.diff.length === 1 ? '' : 's'}</span>}
        {change.file && (
          <span className="hidden max-w-[14rem] truncate font-mono text-[11px] text-zinc-600 md:inline" title={change.file}>
            {change.file}
            {change.index !== undefined ? ` #${change.index + 1}` : ''}
          </span>
        )}
        <ResultBadge result={result} />
      </button>
      {open && expandable && (
        <div className="space-y-2 px-3 pb-3 pl-[3.25rem]">
          {result?.error && <p className="rounded-md bg-rose-500/10 px-2 py-1.5 text-xs text-rose-200">{result.error}</p>}
          {change.warnings.map((w, i) => (
            <p key={i} className="flex items-start gap-1.5 text-xs text-amber-200/90">
              <TriangleAlert className="mt-0.5 size-3 shrink-0" />
              {w}
            </p>
          ))}
          {change.diff.length > 0 && <DiffView entries={change.diff} beforeLabel={change.action === 'create' ? 'Nothing' : 'Live'} afterLabel={change.action === 'delete' ? 'Deleted' : 'In code'} />}
        </div>
      )}
    </div>
  );
}

/** Changes of a plan grouped by action, with expandable diffs and apply results. */
export function ChangeList({ changes, results }: { changes: PlanChange[]; results?: ApplyItem[] }) {
  const [open, setOpen] = useState<Set<string>>(() => {
    // Small plans open their updates so the diff is visible right away.
    const updates = changes.filter((c) => c.action === 'update');
    return new Set(updates.length <= 3 ? updates.map((c) => `${c.kind}/${c.name}`) : []);
  });
  const [showNoop, setShowNoop] = useState(false);
  const byKey = useMemo(() => new Map((results ?? []).map((r) => [`${r.kind}/${r.name}`, r])), [results]);
  const work = changes.filter((c) => c.action !== 'noop' || c.adopt || c.renamedFrom || c.takeOver);
  const noop = changes.length - work.length;
  const visible = (showNoop ? changes : work).slice().sort((x, y) => ACTION_ORDER.indexOf(x.action) - ACTION_ORDER.indexOf(y.action));
  const toggle = (k: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const expandable = visible.filter((c) => c.diff.length || c.warnings.length);
  const allOpen = expandable.length > 0 && expandable.every((c) => open.has(`${c.kind}/${c.name}`));
  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">
          Changes <span className="font-normal text-zinc-600 normal-case">({work.length})</span>
        </h4>
        <div className="flex items-center gap-1">
          {noop > 0 && (
            <Button size="xs" variant="ghost" onClick={() => setShowNoop((v) => !v)}>
              {showNoop ? 'Hide' : 'Show'} {noop} unchanged
            </Button>
          )}
          {expandable.length > 1 && (
            <Button size="xs" variant="ghost" onClick={() => setOpen(allOpen ? new Set() : new Set(expandable.map((c) => `${c.kind}/${c.name}`)))}>
              {allOpen ? 'Collapse all' : 'Expand all'}
            </Button>
          )}
        </div>
      </div>
      {visible.length ? (
        <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/30">
          {visible.map((c) => {
            const k = `${c.kind}/${c.name}`;
            return <ChangeRow key={`${k}-${c.action}`} change={c} result={byKey.get(k)} open={open.has(k)} onToggle={() => toggle(k)} />;
          })}
        </div>
      ) : (
        <p className="rounded-lg border border-dashed border-zinc-800 px-3 py-4 text-center text-xs text-zinc-500">
          Everything already matches the documents{noop ? ` (${noop} resource${noop === 1 ? '' : 's'} unchanged)` : ''}.
        </p>
      )}
    </div>
  );
}

/** Summary, problems and changes of a plan (stored or transient). */
export function PlanBody({ plan }: { plan: PlanDetail }) {
  const failed = (plan.results ?? []).filter((r) => !r.ok && !r.skipped);
  return (
    <div className="space-y-4">
      {plan.error && <IssueList tone="error" title="The run failed" issues={[{ message: plan.error }]} />}
      <IssueList tone="error" title={`${plan.errors.length} error${plan.errors.length === 1 ? '' : 's'}: nothing can be applied until they are fixed`} issues={plan.errors} />
      {failed.length > 0 && (
        <IssueList tone="error" title={`${failed.length} change${failed.length === 1 ? '' : 's'} failed to apply`} issues={failed.map((r) => ({ kind: r.kind, name: r.name, message: r.error ?? 'Failed' }))} />
      )}
      <IssueList tone="warning" title={`${plan.warnings.length} warning${plan.warnings.length === 1 ? '' : 's'}`} issues={plan.warnings} />
      {plan.prune && (
        <p className="text-xs text-zinc-500">
          Prune is on: managed resources missing from the documents are deleted
          {plan.pruneKinds.length ? ` (only ${plan.pruneKinds.join(', ')})` : ''}.
        </p>
      )}
      <ChangeList changes={plan.changes} results={plan.results} />
    </div>
  );
}

/** A labeled block in a drawer or card. */
export function Section({ title, actions, children, className, ref }: { title: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; ref?: Ref<HTMLElement> }) {
  return (
    <section ref={ref} className={className}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h4 className="text-xs font-semibold tracking-wide text-zinc-400 uppercase">{title}</h4>
        <div className="flex flex-wrap items-center justify-end gap-2">{actions}</div>
      </div>
      {children}
    </section>
  );
}
