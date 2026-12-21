// Shared pieces of the fleet pages: section chrome, status badges, the selector editor, diffs and event lists.
import {
  describeSelector,
  FLEET_CONFIG_STATE_LABELS,
  FLEET_HEALTH_LABELS,
  FLEET_KIND_LABELS,
  FLEET_ROLLOUT_STATUS_LABELS,
  FLEET_TARGET_STATUS_LABELS,
  type DiffLine,
  type FleetAgent,
  type FleetConfigIssue,
  type FleetConfigState,
  type FleetEvent,
  type FleetHealth,
  type FleetKind,
  type FleetRollout,
  type FleetRolloutStatus,
  type FleetSelector,
  type FleetSignals,
  type FleetTargetStatus,
} from '@shared/fleet';
import { clsx } from 'clsx';
import {
  Bell,
  Bot,
  Boxes,
  Braces,
  CircleArrowUp,
  CircleCheck,
  CircleDot,
  CircleX,
  FileCode2,
  GitCompare,
  HeartPulse,
  LayoutGrid,
  ListTree,
  Pause,
  PlugZap,
  Power,
  Radar,
  Rocket,
  Satellite,
  Ship,
  Siren,
  SkipForward,
  Terminal,
  Trash2,
  TriangleAlert,
  Undo2,
  Unplug,
  type LucideIcon,
} from 'lucide-react';
import { Fragment, useCallback, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { RelativeTime } from '../../components/data';
import { Checkbox, Field, FormGrid, Input, KeyValueEditor, TagInput } from '../../components/form';
import { Badge, type BadgeTone } from '../../components/ui';
import { formatCompact } from '../../lib/format';
import { useFleetOverview } from './api';

// ---------------------------------------------------------------------------------- page chrome

export type FleetTab = 'overview' | 'inventory' | 'configs' | 'rollouts' | 'rules' | 'upgrades' | 'setup';

const TABS: Array<{ value: FleetTab; label: string; path: string; icon: LucideIcon }> = [
  { value: 'overview', label: 'Overview', path: '/fleet', icon: LayoutGrid },
  { value: 'inventory', label: 'Inventory', path: '/fleet/inventory', icon: ListTree },
  { value: 'configs', label: 'Configurations', path: '/fleet/configs', icon: FileCode2 },
  { value: 'rollouts', label: 'Rollouts', path: '/fleet/rollouts', icon: Rocket },
  { value: 'rules', label: 'Alert rules', path: '/fleet/rules', icon: Bell },
  { value: 'upgrades', label: 'Upgrades', path: '/fleet/upgrades', icon: CircleArrowUp },
  { value: 'setup', label: 'Connect', path: '/fleet/setup', icon: PlugZap },
];

/** Section title with the fleet sub-navigation and page actions. */
export function FleetHeader({ tab, actions }: { tab: FleetTab; actions?: ReactNode }) {
  const o = useFleetOverview().data;
  const active = o?.rollouts.filter((r) => r.status === 'running' || r.status === 'paused') ?? [];
  const behind = o?.versions.reduce((n, v) => n + v.running.filter((r) => r.behind).reduce((m, r) => m + r.count, 0), 0) ?? 0;
  const counts: Partial<Record<FleetTab, { n: number; hot: boolean; title: string }>> = o
    ? {
        inventory: { n: o.total, hot: false, title: `${o.total} senders` },
        rollouts: active.length
          ? { n: active.length, hot: active.some((r) => r.status === 'paused'), title: `${active.length} in progress${active.some((r) => r.status === 'paused') ? ', paused' : ''}` }
          : undefined,
        rules: o.violations ? { n: o.violations, hot: true, title: `${o.violations} agents breaking a rule` } : undefined,
        upgrades: behind ? { n: behind, hot: true, title: `${behind} behind their upgrade target` } : undefined,
      }
    : {};
  return (
    <div className="mb-5 flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-zinc-800">
      <div className="flex min-h-10 items-center gap-2 pb-2">
        <div className="flex size-7 items-center justify-center rounded-md border border-zinc-800 bg-zinc-900 text-zinc-300">
          <Satellite className="size-4" />
        </div>
        <h1 className="text-lg font-semibold tracking-tight text-zinc-50">Fleet automation</h1>
      </div>
      <nav className="-mb-px flex max-w-full items-center gap-1 self-end overflow-x-auto" aria-label="Fleet views">
        {TABS.map((t) => {
          const on = t.value === tab;
          const Icon = t.icon;
          const c = counts[t.value];
          return (
            <Link
              key={t.value}
              to={t.path}
              aria-current={on ? 'page' : undefined}
              className={clsx(
                'flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 pt-1 pb-2 text-[13px] font-medium transition-colors',
                on ? 'border-accent-500 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
              )}
            >
              <Icon className="size-3.5" />
              {t.label}
              {c && (
                <span
                  title={c.title}
                  className={clsx(
                    'tabular rounded-full px-1.5 py-px text-[10px]',
                    c.hot ? 'bg-amber-500/15 text-amber-300' : on ? 'bg-accent-500/20 text-accent-200' : 'bg-zinc-800 text-zinc-400',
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

/** Sets several query parameters in one navigation (separate setters in one tick overwrite each other). */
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
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
}

// ---------------------------------------------------------------------------------- kinds and states

export const KIND_ICONS: Record<FleetKind, LucideIcon> = {
  collector: Boxes,
  agent: Bot,
  runner: Radar,
  sdk: Braces,
  shipper: Ship,
};

export function KindIcon({ kind, className }: { kind: FleetKind; className?: string }) {
  const Icon = KIND_ICONS[kind] ?? CircleDot;
  return <Icon className={clsx('size-3.5 shrink-0 text-zinc-400', className)} />;
}

export function KindBadge({ kind }: { kind: FleetKind }) {
  return (
    <Badge icon={<KindIcon kind={kind} className="text-zinc-300" />} tone="neutral">
      {FLEET_KIND_LABELS[kind] ?? kind}
    </Badge>
  );
}

export const HEALTH_META: Record<FleetHealth, { tone: BadgeTone; dot: string; bar: string }> = {
  healthy: { tone: 'emerald', dot: 'bg-emerald-400', bar: 'bg-emerald-500' },
  degraded: { tone: 'amber', dot: 'bg-amber-400', bar: 'bg-amber-500' },
  unhealthy: { tone: 'rose', dot: 'bg-rose-500', bar: 'bg-rose-500' },
  silent: { tone: 'orange', dot: 'bg-orange-400', bar: 'bg-orange-500' },
  disconnected: { tone: 'slate', dot: 'bg-zinc-500', bar: 'bg-zinc-500' },
  unknown: { tone: 'neutral', dot: 'bg-zinc-600', bar: 'bg-zinc-700' },
};

export function HealthDot({ health, className }: { health: FleetHealth; className?: string }) {
  return <span className={clsx('inline-block size-2 shrink-0 rounded-full', HEALTH_META[health].dot, health === 'unhealthy' && 'animate-pulse', className)} />;
}

export function HealthBadge({ health, title }: { health: FleetHealth; title?: string }) {
  return (
    <Badge tone={HEALTH_META[health].tone} title={title} icon={<HealthDot health={health} className="size-1.5" />}>
      {FLEET_HEALTH_LABELS[health]}
    </Badge>
  );
}

export const CONFIG_STATE_META: Record<FleetConfigState, { tone: BadgeTone; bar: string }> = {
  unmanaged: { tone: 'neutral', bar: 'bg-zinc-700' },
  unsupported: { tone: 'slate', bar: 'bg-zinc-800' },
  pending: { tone: 'sky', bar: 'bg-sky-600' },
  applying: { tone: 'sky', bar: 'bg-sky-400' },
  applied: { tone: 'emerald', bar: 'bg-emerald-500' },
  failed: { tone: 'rose', bar: 'bg-rose-500' },
  drifted: { tone: 'amber', bar: 'bg-amber-500' },
};

export function ConfigStateBadge({ state, title }: { state: FleetConfigState; title?: string }) {
  return (
    <Badge tone={CONFIG_STATE_META[state].tone} title={title}>
      {FLEET_CONFIG_STATE_LABELS[state]}
    </Badge>
  );
}

export const ROLLOUT_STATUS_META: Record<FleetRolloutStatus, { tone: BadgeTone; icon: LucideIcon }> = {
  running: { tone: 'sky', icon: Rocket },
  paused: { tone: 'amber', icon: Pause },
  completed: { tone: 'emerald', icon: CircleCheck },
  rolled_back: { tone: 'rose', icon: Undo2 },
};

export function RolloutStatusBadge({ status }: { status: FleetRolloutStatus }) {
  const m = ROLLOUT_STATUS_META[status];
  const Icon = m.icon;
  return (
    <Badge tone={m.tone} icon={<Icon />}>
      {FLEET_ROLLOUT_STATUS_LABELS[status]}
    </Badge>
  );
}

export const TARGET_STATUS_META: Record<FleetTargetStatus, { tone: BadgeTone; bar: string }> = {
  pending: { tone: 'neutral', bar: 'bg-zinc-700' },
  applying: { tone: 'sky', bar: 'bg-sky-500' },
  verifying: { tone: 'violet', bar: 'bg-violet-500' },
  succeeded: { tone: 'emerald', bar: 'bg-emerald-500' },
  failed: { tone: 'rose', bar: 'bg-rose-500' },
  rolled_back: { tone: 'orange', bar: 'bg-orange-500' },
  skipped: { tone: 'slate', bar: 'bg-zinc-500' },
};

export function TargetStatusBadge({ status }: { status: FleetTargetStatus }) {
  return <Badge tone={TARGET_STATUS_META[status].tone}>{FLEET_TARGET_STATUS_LABELS[status]}</Badge>;
}

/** A stacked bar of counts; segments in the order given. */
export function StackedBar({
  segments,
  total,
  className,
}: {
  segments: Array<{ key: string; n: number; cls: string; label: string }>;
  total?: number;
  className?: string;
}) {
  const sum = total ?? segments.reduce((n, s) => n + s.n, 0);
  return (
    <div className={clsx('flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800/80', className)}>
      {sum > 0 &&
        segments
          .filter((s) => s.n > 0)
          .map((s) => <div key={s.key} className={clsx('h-full', s.cls)} style={{ width: `${(s.n / sum) * 100}%` }} title={`${s.label}: ${s.n}`} />)}
    </div>
  );
}

/** Bar order for target states: finished agents first, then the ones in progress (waiting ones stay empty). */
const PROGRESS_ORDER: FleetTargetStatus[] = ['succeeded', 'skipped', 'failed', 'rolled_back', 'verifying', 'applying'];

export const targetSegments = (counts: Partial<Record<FleetTargetStatus, number>>) =>
  PROGRESS_ORDER.map((s) => ({ key: s, n: counts[s] ?? 0, cls: TARGET_STATUS_META[s].bar, label: FLEET_TARGET_STATUS_LABELS[s] }));

/** Rollout progress: a bar of target states plus "batch 2 of 3". */
export function RolloutProgress({ rollout, className }: { rollout: FleetRollout; className?: string }) {
  const done = (rollout.counts.succeeded ?? 0) + (rollout.counts.skipped ?? 0);
  return (
    <div className={clsx('min-w-40', className)}>
      <StackedBar
        total={rollout.total}
        segments={targetSegments(rollout.counts)}
      />
      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
        <span className="tabular">
          {done} of {rollout.total} done
          {rollout.counts.failed ? <span className="text-rose-300"> · {rollout.counts.failed} failed</span> : null}
        </span>
        {rollout.batches.length > 0 && (
          <span className="tabular">
            {rollout.status === 'completed' ? `${rollout.batches.length} batches` : `Batch ${Math.min(rollout.currentBatch + 1, rollout.batches.length)} of ${rollout.batches.length}`}
          </span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------- small cells

export const shortHash = (h: string | null | undefined) => (h ? h.slice(0, 10) : '—');

export function formatSeconds(s: number): string {
  if (s < 60) return `${s}s`;
  if (s < 3600) return s % 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s / 60}m`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m ? `${h}h ${m}m` : `${h}h`;
}

export function VersionCell({ agent }: { agent: Pick<FleetAgent, 'version' | 'versionLag' | 'targetVersion'> }) {
  if (!agent.version) return <span className="text-zinc-600">—</span>;
  const lag = agent.versionLag;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="font-mono text-xs text-zinc-200">{agent.version}</span>
      {lag?.behind && (
        <Badge tone={lag.minors >= 2 ? 'amber' : 'neutral'} title={`Target ${agent.targetVersion}`}>
          {lag.label}
        </Badge>
      )}
    </span>
  );
}

export function signalsText(s: FleetSignals): string {
  const parts: string[] = [];
  if (s.spans) parts.push(`${formatCompact(s.spans)} spans`);
  if (s.logs) parts.push(`${formatCompact(s.logs)} logs`);
  if (s.metrics) parts.push(`${formatCompact(s.metrics)} metrics`);
  if (s.checks) parts.push(`${formatCompact(s.checks)} checks`);
  return parts.join(' · ');
}

export function SignalsCell({ agent }: { agent: Pick<FleetAgent, 'signals' | 'lastDataAt'> & { kind?: FleetAgent['kind'] } }) {
  const text = agent.signals ? signalsText(agent.signals) : '';
  if (!text && (agent.kind === 'collector' || agent.kind === 'agent'))
    return (
      <span className="text-xs text-zinc-600" title="What a collector forwards is counted against the services that produced it">
        Not counted
      </span>
    );
  if (!text) return <span className="text-xs text-zinc-600">{agent.lastDataAt ? 'Quiet this hour' : 'No data'}</span>;
  return <span className="text-xs whitespace-nowrap text-zinc-300">{text}</span>;
}

export function SelectorSummary({ selector, className }: { selector: FleetSelector | null | undefined; className?: string }) {
  const text = describeSelector(selector);
  return (
    <span className={clsx('text-xs', text === 'All agents' ? 'text-zinc-500' : 'text-zinc-300', className)} title={text}>
      {text}
    </span>
  );
}

// ---------------------------------------------------------------------------------- selector editor

/** Edits a FleetSelector; empty fields match everything. Remount (key) it to load a new value. */
export function SelectorEditor({
  value,
  onChange,
  kinds,
  envs = [],
}: {
  value: FleetSelector;
  onChange: (v: FleetSelector) => void;
  /** Kinds offered as checkboxes; hidden when only one applies. */
  kinds: readonly FleetKind[];
  envs?: string[];
}) {
  const set = <K extends keyof FleetSelector>(k: K, v: FleetSelector[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="flex flex-col gap-4">
      {kinds.length > 1 && (
        <Field label="Kinds" hint="Leave all unchecked to match every kind.">
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {kinds.map((k) => (
              <Checkbox
                key={k}
                label={FLEET_KIND_LABELS[k]}
                checked={value.kinds?.includes(k) ?? false}
                onChange={(on) => set('kinds', on ? [...(value.kinds ?? []), k] : (value.kinds ?? []).filter((x) => x !== k))}
              />
            ))}
          </div>
        </Field>
      )}
      <FormGrid>
        <Field label="Environments">
          <TagInput value={value.envs ?? []} onChange={(v) => set('envs', v)} placeholder="production, staging…" suggestions={envs} />
        </Field>
        <Field label="Services" hint="Glob patterns, e.g. checkout or pay*">
          <TagInput value={value.services ?? []} onChange={(v) => set('services', v)} placeholder="Add a service…" />
        </Field>
        <Field label="Hosts" hint="Glob patterns, e.g. edge-*">
          <TagInput value={value.hosts ?? []} onChange={(v) => set('hosts', v)} placeholder="Add a host pattern…" />
        </Field>
        <Field label="Names" hint="Glob patterns on the agent name">
          <TagInput value={value.names ?? []} onChange={(v) => set('names', v)} placeholder="Add a name pattern…" />
        </Field>
        <Field label="Version" hint="A comparison like >=0.110.0, <1.5 or 1.4.*">
          <Input mono value={value.version ?? ''} onChange={(e) => set('version', e.target.value || undefined)} placeholder="Any version" />
        </Field>
        <Field label="Tags and attributes" hint="Every pair must match; values may use *">
          <KeyValueEditor value={value.tags} onChange={(v) => set('tags', v)} keyPlaceholder="role" valuePlaceholder="gateway" addLabel="Add a tag" />
        </Field>
      </FormGrid>
    </div>
  );
}

/** Drops empty fields so the selector stays minimal (the server does the same). */
export function cleanSelector(s: FleetSelector): FleetSelector {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (Array.isArray(v) ? v.length : typeof v === 'string' ? v.trim() : v && Object.keys(v).length) out[k] = typeof v === 'string' ? v.trim() : v;
  }
  return out as FleetSelector;
}

// ---------------------------------------------------------------------------------- diffs and issues

/** A unified line diff; long unchanged runs fold down to `context` lines around each change. */
export function DiffView({ lines, context = 3, className, empty = 'No changes' }: { lines: DiffLine[]; context?: number; className?: string; empty?: string }) {
  const [open, setOpen] = useState<Set<number>>(new Set());
  if (!lines.some((l) => l.op !== 'eq')) return <div className={clsx('rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-4 text-center text-xs text-zinc-500', className)}>{empty}</div>;
  const near = lines.map(() => false);
  lines.forEach((l, i) => {
    if (l.op === 'eq') return;
    for (let j = Math.max(0, i - context); j <= Math.min(lines.length - 1, i + context); j++) near[j] = true;
  });
  const rows: ReactNode[] = [];
  for (let i = 0; i < lines.length; ) {
    if (near[i] || open.has(i)) {
      const l = lines[i]!;
      rows.push(
        <div
          key={i}
          className={clsx(
            'grid grid-cols-[2.5rem_2.5rem_1rem_1fr]',
            l.op === 'add' && 'bg-emerald-500/10 text-emerald-200',
            l.op === 'del' && 'bg-rose-500/10 text-rose-200',
            l.op === 'eq' && 'text-zinc-400',
          )}
        >
          <span className="pr-2 text-right text-zinc-600 select-none">{l.a ?? ''}</span>
          <span className="pr-2 text-right text-zinc-600 select-none">{l.b ?? ''}</span>
          <span className="select-none">{l.op === 'add' ? '+' : l.op === 'del' ? '−' : ' '}</span>
          <span className="pr-3 whitespace-pre">{l.text || ' '}</span>
        </div>,
      );
      i++;
      continue;
    }
    let j = i;
    while (j < lines.length && !near[j] && !open.has(j)) j++;
    const start = i;
    const end = j;
    rows.push(
      <button
        key={`fold-${start}`}
        type="button"
        onClick={() => setOpen((s) => new Set([...s, ...Array.from({ length: end - start }, (_, k) => start + k)]))}
        className="block w-full cursor-pointer bg-zinc-900/80 py-0.5 text-center text-[11px] text-zinc-500 hover:text-zinc-200"
      >
        ⋯ {end - start} unchanged line{end - start === 1 ? '' : 's'}
      </button>,
    );
    i = j;
  }
  return <div className={clsx('overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 py-1 font-mono text-xs leading-relaxed', className)}>{rows}</div>;
}

export function IssuesList({ issues, className, onSelect }: { issues: FleetConfigIssue[]; className?: string; onSelect?: (issue: FleetConfigIssue) => void }) {
  if (!issues.length)
    return (
      <div className={clsx('flex items-center gap-2 text-xs text-emerald-300', className)}>
        <CircleCheck className="size-3.5" />
        No problems found
      </div>
    );
  return (
    <ul className={clsx('flex flex-col gap-1.5', className)}>
      {issues.map((it, i) => {
        const inner = (
          <>
            {it.level === 'error' ? <CircleX className="mt-px size-3.5 shrink-0 text-rose-400" /> : <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber-400" />}
            {it.line !== undefined && <span className="tabular shrink-0 rounded bg-zinc-800 px-1 font-mono text-[10px] text-zinc-400">L{it.line}</span>}
            <span className={it.level === 'error' ? 'text-rose-200' : 'text-amber-200'}>{it.message}</span>
          </>
        );
        return (
          <li key={i} className="text-xs">
            {onSelect && it.line !== undefined ? (
              <button type="button" onClick={() => onSelect(it)} className="flex w-full cursor-pointer items-start gap-2 rounded text-left hover:bg-zinc-800/50">
                {inner}
              </button>
            ) : (
              <div className="flex items-start gap-2">{inner}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

// ---------------------------------------------------------------------------------- events

const EVENT_META: Record<string, { icon: LucideIcon; cls: string }> = {
  registered: { icon: PlugZap, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
  discovered: { icon: Radar, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
  connected: { icon: PlugZap, cls: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25' },
  disconnected: { icon: Unplug, cls: 'text-zinc-400 bg-zinc-800 ring-zinc-700' },
  version_changed: { icon: CircleArrowUp, cls: 'text-violet-300 bg-violet-500/10 ring-violet-500/25' },
  config_assigned: { icon: FileCode2, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
  config_unassigned: { icon: FileCode2, cls: 'text-zinc-400 bg-zinc-800 ring-zinc-700' },
  config_sent: { icon: FileCode2, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
  config_applied: { icon: CircleCheck, cls: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25' },
  config_failed: { icon: CircleX, cls: 'text-rose-300 bg-rose-500/10 ring-rose-500/25' },
  config_drift: { icon: GitCompare, cls: 'text-amber-300 bg-amber-500/10 ring-amber-500/25' },
  health_changed: { icon: HeartPulse, cls: 'text-amber-300 bg-amber-500/10 ring-amber-500/25' },
  restart_requested: { icon: Power, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
  restart_sent: { icon: Power, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
  resend_requested: { icon: FileCode2, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
  removed: { icon: Trash2, cls: 'text-zinc-400 bg-zinc-800 ring-zinc-700' },
  rollout_started: { icon: Rocket, cls: 'text-accent-200 bg-accent-500/10 ring-accent-500/25' },
  rollout_batch: { icon: Rocket, cls: 'text-accent-200 bg-accent-500/10 ring-accent-500/25' },
  rollout_resumed: { icon: Rocket, cls: 'text-accent-200 bg-accent-500/10 ring-accent-500/25' },
  rollout_completed: { icon: CircleCheck, cls: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25' },
  rollout_paused: { icon: Pause, cls: 'text-amber-300 bg-amber-500/10 ring-amber-500/25' },
  rollout_rolled_back: { icon: Undo2, cls: 'text-rose-300 bg-rose-500/10 ring-rose-500/25' },
  rollout_target_failed: { icon: CircleX, cls: 'text-rose-300 bg-rose-500/10 ring-rose-500/25' },
  rollout_target_skipped: { icon: SkipForward, cls: 'text-zinc-400 bg-zinc-800 ring-zinc-700' },
  alert_fired: { icon: Siren, cls: 'text-rose-300 bg-rose-500/10 ring-rose-500/25' },
  alert_resolved: { icon: CircleCheck, cls: 'text-emerald-300 bg-emerald-500/10 ring-emerald-500/25' },
  command: { icon: Terminal, cls: 'text-sky-300 bg-sky-500/10 ring-sky-500/25' },
};

/** Long messages (collector errors) stay at two lines until clicked. */
function EventMessage({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= 140) return <p className="text-[13px] leading-snug break-words text-zinc-200">{text}</p>;
  return (
    <button
      type="button"
      onClick={() => setOpen((o) => !o)}
      title={open ? undefined : text}
      aria-expanded={open}
      className={clsx('w-full cursor-pointer text-left text-[13px] leading-snug break-words text-zinc-200 hover:text-zinc-50', open ? 'block' : 'line-clamp-2')}
    >
      {text}
    </button>
  );
}

export function EventList({ events, empty = 'Nothing has happened yet', className, linkAgents }: { events: FleetEvent[]; empty?: string; className?: string; linkAgents?: boolean }) {
  if (!events.length) return <p className={clsx('py-6 text-center text-xs text-zinc-500', className)}>{empty}</p>;
  return (
    <ol className={clsx('flex flex-col', className)}>
      {events.map((e, i) => {
        const m = EVENT_META[e.type] ?? { icon: CircleDot, cls: 'text-zinc-400 bg-zinc-800 ring-zinc-700' };
        const Icon = m.icon;
        return (
          <li key={e.id} className="relative flex gap-3 pb-3 last:pb-0">
            {i < events.length - 1 && <span className="absolute top-6 bottom-0 left-[11px] w-px bg-zinc-800" />}
            <span className={clsx('relative mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full ring-1 ring-inset', m.cls)}>
              <Icon className="size-3" />
            </span>
            <div className="min-w-0 flex-1">
              <EventMessage text={e.message} />
              <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-zinc-500">
                <RelativeTime value={e.at} />
                {linkAgents && e.agentId && e.agentName && (
                  <Fragment>
                    <span>·</span>
                    <Link to={`/fleet/inventory?agent=${e.agentId}`} className="hover:text-zinc-200">
                      {e.agentName}
                    </Link>
                  </Fragment>
                )}
                {e.rolloutId && (
                  <Fragment>
                    <span>·</span>
                    <Link to={`/fleet/rollouts/${e.rolloutId}`} className="hover:text-zinc-200">
                      rollout
                    </Link>
                  </Fragment>
                )}
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
