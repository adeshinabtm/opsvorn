import { clsx } from 'clsx';
import {
  Ban,
  Bot,
  CalendarClock,
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Code,
  Database,
  Globe,
  Hand,
  Hourglass,
  Inbox,
  KeyRound,
  LayoutTemplate,
  ListTodo,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Siren,
  TimerOff,
  TriangleAlert,
  Bug,
  Webhook,
  type LucideIcon,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router';
import type { RpaBotListItem, RpaRun, RpaRunStatus, RpaRunTrigger, RpaStepStatus, RpaTriggerType } from '@shared/rpa';
import { Table, TD, TH, THead, TR } from '../../components/data';
import { Modal } from '../../components/overlay';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatDuration, formatMs, relativeTime, pluralize } from '../../lib/format';
import { artifactUrl, useRpaOverview } from './api';

// ------------------------------------------------------------------ navigation

const NAV = [
  { to: '/rpa', label: 'Overview', end: true },
  { to: '/rpa/bots', label: 'Bots', end: false },
  { to: '/rpa/runs', label: 'Runs', end: false },
  { to: '/rpa/approvals', label: 'Approvals', end: false },
  { to: '/rpa/queues', label: 'Work queues', end: false },
  { to: '/rpa/datasets', label: 'Datasets', end: false },
  { to: '/rpa/vault', label: 'Vault', end: false },
  { to: '/rpa/templates', label: 'Templates', end: false },
];

/** Sub-navigation shared by every RPA page. */
export function RpaNav() {
  const overview = useRpaOverview();
  const pending = overview.data?.pendingApprovals ?? 0;
  return (
    <nav className="-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800" aria-label="RPA">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) =>
            clsx(
              'relative -mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium transition-colors',
              isActive ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
            )
          }
        >
          {n.label}
          {n.to === '/rpa/approvals' && pending > 0 && (
            <span className="tabular rounded-full bg-amber-500/20 px-1.5 text-[10px] leading-4 font-semibold text-amber-300">{pending}</span>
          )}
        </NavLink>
      ))}
    </nav>
  );
}

// ------------------------------------------------------------------ run status

export const RUN_STATUS_META: Record<RpaRunStatus, { label: string; tone: BadgeTone; icon: LucideIcon; text: string; bar: string }> = {
  queued: { label: 'Queued', tone: 'slate', icon: CircleDashed, text: 'text-zinc-400', bar: 'bg-zinc-600' },
  running: { label: 'Running', tone: 'sky', icon: LoaderCircle, text: 'text-sky-300', bar: 'bg-sky-400' },
  waiting: { label: 'Awaiting approval', tone: 'amber', icon: CirclePause, text: 'text-amber-300', bar: 'bg-amber-400' },
  succeeded: { label: 'Succeeded', tone: 'emerald', icon: CircleCheck, text: 'text-emerald-300', bar: 'bg-emerald-500' },
  failed: { label: 'Failed', tone: 'rose', icon: CircleX, text: 'text-rose-300', bar: 'bg-rose-500' },
  cancelled: { label: 'Cancelled', tone: 'neutral', icon: Ban, text: 'text-zinc-400', bar: 'bg-zinc-500' },
  timed_out: { label: 'Timed out', tone: 'orange', icon: TimerOff, text: 'text-orange-300', bar: 'bg-orange-500' },
};

export function RunStatusBadge({ status, className }: { status: RpaRunStatus; className?: string }) {
  const m = RUN_STATUS_META[status] ?? RUN_STATUS_META.queued;
  const Icon = m.icon;
  return (
    <Badge tone={m.tone} className={className} icon={<Icon className={clsx(status === 'running' && 'animate-spin')} />}>
      {m.label}
    </Badge>
  );
}

export const STEP_STATUS_META: Record<RpaStepStatus, { label: string; icon: LucideIcon; text: string; ring: string }> = {
  running: { label: 'Running', icon: LoaderCircle, text: 'text-sky-300', ring: 'ring-sky-500/40 bg-sky-500/10' },
  succeeded: { label: 'Succeeded', icon: CircleCheck, text: 'text-emerald-400', ring: 'ring-emerald-500/30 bg-emerald-500/10' },
  failed: { label: 'Failed', icon: CircleX, text: 'text-rose-400', ring: 'ring-rose-500/40 bg-rose-500/10' },
  skipped: { label: 'Skipped', icon: CircleDashed, text: 'text-zinc-500', ring: 'ring-zinc-700 bg-zinc-800/50' },
  warning: { label: 'Continued after an error', icon: TriangleAlert, text: 'text-amber-300', ring: 'ring-amber-500/40 bg-amber-500/10' },
};

export const TRIGGER_META: Record<RpaRunTrigger, { label: string; icon: LucideIcon }> = {
  manual: { label: 'Manual', icon: Hand },
  schedule: { label: 'Schedule', icon: CalendarClock },
  webhook: { label: 'Webhook', icon: Webhook },
  api: { label: 'API', icon: Code },
  alert: { label: 'Alert', icon: Siren },
  retry: { label: 'Retry', icon: RotateCcw },
  rerun: { label: 'Re-run', icon: RefreshCw },
  debug: { label: 'Debug', icon: Bug },
  dataset: { label: 'Dataset', icon: Database },
  queue: { label: 'Work queue', icon: ListTodo },
};

export const TRIGGER_TYPE_META: Record<RpaTriggerType, { label: string; icon: LucideIcon; description: string }> = {
  schedule: { label: 'Schedule', icon: CalendarClock, description: 'Cron in a timezone, optionally only within business hours.' },
  webhook: { label: 'Webhook', icon: Webhook, description: 'A secret URL that starts a run; the JSON body becomes the inputs.' },
  alert: { label: 'On alert', icon: Siren, description: 'Runs a remediation bot when an Opsvorn alert opens for chosen services.' },
  queue: { label: 'Work queue', icon: ListTodo, description: 'Processes the items of a work queue, one run per item.' },
};

export function TriggerLabel({ trigger, className }: { trigger: RpaRunTrigger; className?: string }) {
  const m = TRIGGER_META[trigger] ?? TRIGGER_META.manual;
  const Icon = m.icon;
  return (
    <span className={clsx('inline-flex items-center gap-1.5 text-zinc-400', className)}>
      <Icon className="size-3.5 text-zinc-500" />
      {m.label}
    </span>
  );
}

export function BotKindBadge({ kind }: { kind: 'browser' | 'api' }) {
  return kind === 'api' ? (
    <Badge tone="violet" icon={<Code />} title="Runs without a browser: starts instantly and can run on lightweight runners">
      API bot
    </Badge>
  ) : (
    <Badge tone="sky" icon={<Globe />} title="Drives a headless Chromium browser">
      Browser bot
    </Badge>
  );
}

// ------------------------------------------------------------------ numbers

export function successTone(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return 'text-zinc-500';
  if (rate >= 0.98) return 'text-emerald-300';
  if (rate >= 0.9) return 'text-amber-300';
  return 'text-rose-300';
}

export function formatRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return '—';
  const pct = rate * 100;
  return pct === 100 ? '100%' : `${pct >= 99.95 ? pct.toFixed(2) : pct.toFixed(1)}%`;
}

/** Fourteen tiny day bars: green height for successes, red for failures. */
export function DailyBars({ daily, className }: { daily: Array<{ day: string; succeeded: number; failed: number }>; className?: string }) {
  const max = Math.max(1, ...daily.map((d) => d.succeeded + d.failed));
  return (
    <div className={clsx('flex h-7 items-end gap-[2px]', className)} aria-label="Runs per day, last 14 days">
      {daily.map((d) => {
        const total = d.succeeded + d.failed;
        const h = total ? Math.max(3, Math.round((total / max) * 28)) : 2;
        const failH = total ? Math.max(d.failed ? 2 : 0, Math.round((d.failed / total) * h)) : 0;
        return (
          <div
            key={d.day}
            className="flex w-[5px] flex-col justify-end overflow-hidden rounded-[1px]"
            style={{ height: h }}
            title={`${d.day}: ${d.succeeded} succeeded, ${d.failed} failed`}
          >
            {total === 0 ? (
              <div className="h-full bg-zinc-800" />
            ) : (
              <>
                {failH > 0 && <div className="bg-rose-500" style={{ height: failH }} />}
                <div className="flex-1 bg-emerald-500/80" />
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ runs table

/** Milliseconds under a minute, then minutes and seconds (bots often run for minutes). */
export function formatRunMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return ms < 60_000 ? formatMs(ms) : formatDuration(ms / 1000);
}

export function runLabel(run: Pick<RpaRun, 'number' | 'botName'>, withBot = false) {
  return withBot ? `${run.botName} #${run.number}` : `Run #${run.number}`;
}

/** `compact` drops the version and result columns for narrow cards. */
export function RunsTable({ runs, showBot = false, compact = false, empty }: { runs: RpaRun[]; showBot?: boolean; compact?: boolean; empty?: ReactNode }) {
  const navigate = useNavigate();
  if (!runs.length) return <>{empty ?? null}</>;
  return (
    <Table>
      <THead>
        <TH>Run</TH>
        <TH>Status</TH>
        <TH>Trigger</TH>
        {!compact && <TH>Version</TH>}
        <TH>Started</TH>
        <TH className="text-right">Duration</TH>
        {!compact && <TH>Result</TH>}
      </THead>
      <tbody>
        {runs.map((r) => (
          <TR key={r.id} onClick={() => navigate(`/rpa/runs/${r.id}`)}>
            <TD className={clsx('whitespace-nowrap', compact && 'max-w-[16rem] truncate')}>
              <Link to={`/rpa/runs/${r.id}`} className="font-medium text-zinc-100 hover:text-accent-200" onClick={(e) => e.stopPropagation()} title={showBot ? r.botName : undefined}>
                {showBot ? r.botName : 'Run'} <span className="tabular text-zinc-500">#{r.number}</span>
              </Link>
              {r.attempt > 1 && <span className="ml-1.5 text-[11px] text-zinc-500">attempt {r.attempt}</span>}
            </TD>
            <TD>
              <div className="flex items-center gap-1.5">
                <RunStatusBadge status={r.status} />
                {r.slaBreached && (
                  <Badge tone="rose" title="Finished after its SLA">
                    SLA
                  </Badge>
                )}
              </div>
            </TD>
            <TD className="whitespace-nowrap">
              <TriggerLabel trigger={r.trigger} />
            </TD>
            {!compact && <TD className="tabular text-zinc-400">{r.version ? `v${r.version}` : r.trigger === 'debug' ? 'draft' : '—'}</TD>}
            <TD className="whitespace-nowrap text-zinc-400" title={r.startedAt ?? r.queuedAt}>
              {relativeTime(r.startedAt ?? r.queuedAt)}
            </TD>
            <TD className="tabular whitespace-nowrap text-right text-zinc-300">{r.durationMs !== null ? formatRunMs(r.durationMs) : r.status === 'running' ? '…' : '—'}</TD>
            {!compact && (
              <TD className="max-w-[28rem]">
                <span className={clsx('line-clamp-1 text-xs', r.error ? 'text-rose-300/90' : 'text-zinc-500')} title={r.error ?? r.message ?? ''}>
                  {r.error ?? r.message ?? (r.status === 'running' ? `${pluralize(r.stepsDone, 'step')} done` : '')}
                </span>
              </TD>
            )}
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

// ------------------------------------------------------------------ screenshots

/** A screenshot thumbnail that opens full size when clicked. */
export function Screenshot({ name, alt, className, caption }: { name: string; alt: string; className?: string; caption?: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={clsx('group relative block cursor-zoom-in overflow-hidden rounded-md border border-zinc-800 bg-zinc-950 hover:border-zinc-600', className)}
        title="Click to zoom"
      >
        <img src={artifactUrl(name)} alt={alt} loading="lazy" className="h-full w-full object-cover object-top" />
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={alt} description={caption} size="full">
        <img src={artifactUrl(name)} alt={alt} className="w-full rounded-lg border border-zinc-800" />
      </Modal>
    </>
  );
}

// ------------------------------------------------------------------ values

/** Short, readable rendering of an input or output value. */
export function ValueText({ value }: { value: unknown }) {
  if (value === null || value === undefined || value === '') return <span className="text-zinc-600">—</span>;
  if (typeof value === 'boolean') return <span className="text-zinc-200">{value ? 'true' : 'false'}</span>;
  if (typeof value === 'number') return <span className="tabular text-zinc-100">{value.toLocaleString()}</span>;
  if (typeof value === 'string') return <span className="break-words text-zinc-200">{value.length > 300 ? `${value.slice(0, 300)}…` : value}</span>;
  const json = JSON.stringify(value);
  return <code className="font-mono text-xs break-all text-zinc-300">{json.length > 400 ? `${json.slice(0, 400)}…` : json}</code>;
}

export function KeyValues({ values, empty }: { values: Record<string, unknown>; empty: string }) {
  const entries = Object.entries(values ?? {});
  if (!entries.length) return <p className="text-sm text-zinc-500">{empty}</p>;
  return (
    <dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-4 gap-y-1.5 text-sm">
      {entries.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="font-mono text-xs leading-5 text-zinc-500">{k}</dt>
          <dd className="min-w-0">
            <ValueText value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? '');
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
}

export function readText(file: File): Promise<string> {
  return file.text();
}

// ------------------------------------------------------------------ bot bits

export function BotIcon({ bot, className }: { bot: Pick<RpaBotListItem, 'kind' | 'enabled'>; className?: string }) {
  return (
    <span
      className={clsx(
        'flex size-8 shrink-0 items-center justify-center rounded-lg ring-1 ring-inset [&_svg]:size-4',
        !bot.enabled ? 'bg-zinc-800/60 text-zinc-500 ring-zinc-700' : bot.kind === 'api' ? 'bg-violet-500/10 text-violet-300 ring-violet-500/25' : 'bg-sky-500/10 text-sky-300 ring-sky-500/25',
        className,
      )}
    >
      {bot.kind === 'api' ? <Code /> : <Bot />}
    </span>
  );
}

export const SECTION_ICONS = { bots: Bot, approvals: Inbox, datasets: Database, vault: KeyRound, queues: ListTodo, templates: LayoutTemplate, runs: Play, waiting: Hourglass };
