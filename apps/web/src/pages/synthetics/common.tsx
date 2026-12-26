// Small building blocks shared by the Synthetics pages.
import { clsx } from 'clsx';
import {
  Ban,
  Bot,
  CalendarClock,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  FlaskConical,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Globe,
  Hand,
  Layers,
  Loader2,
  Monitor,
  OctagonAlert,
  Smartphone,
  Tablet,
  TabletSmartphone,
  TriangleAlert,
  Waypoints,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { NavLink } from 'react-router';
import type { BatchStatus, CiMetadata, LocationResult, RunCounts, RunStatus, RunTrigger, SyntheticBatch } from '@shared/synthetics';
import { DEVICES } from '@shared/synthetics';
import { formatMs, relativeTime } from '../../lib/format';
import { Badge, type BadgeTone } from '../../components/ui';
import { isBrowserDevice, isMobileTestType } from './mobile';

// ------------------------------------------------------------------ section navigation

const NAV = [
  { to: '/synthetics', label: 'Tests', end: true },
  { to: '/mobile-tests', label: 'Mobile', end: false },
  { to: '/synthetics/ci', label: 'CI batches', end: false },
  { to: '/synthetics/suites', label: 'Suites', end: false },
  { to: '/synthetics/variables', label: 'Variables', end: false },
  { to: '/synthetics/coverage', label: 'RUM coverage', end: false },
];

/** Tabs across the Synthetics pages. */
export function SyntheticsNav({ className }: { className?: string }) {
  return (
    <nav className={clsx('-mt-2 mb-5 flex items-center gap-1 overflow-x-auto border-b border-zinc-800', className)} aria-label="Synthetics">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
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
      <NavLink to="/locations" className="ml-auto shrink-0 px-3 py-2 text-xs text-zinc-500 transition-colors hover:text-zinc-200">
        Private locations →
      </NavLink>
    </nav>
  );
}

// ------------------------------------------------------------------ statuses

export const RUN_STATUS_META: Record<RunStatus, { label: string; tone: BadgeTone; icon: ReactNode; text: string }> = {
  queued: { label: 'Queued', tone: 'slate', icon: <CircleDashed />, text: 'text-zinc-400' },
  running: { label: 'Running', tone: 'sky', icon: <Loader2 className="animate-spin" />, text: 'text-sky-300' },
  passed: { label: 'Passed', tone: 'emerald', icon: <CircleCheck />, text: 'text-emerald-300' },
  failed: { label: 'Failed', tone: 'rose', icon: <CircleX />, text: 'text-rose-300' },
  cancelled: { label: 'Cancelled', tone: 'neutral', icon: <Ban />, text: 'text-zinc-400' },
  error: { label: 'Error', tone: 'orange', icon: <OctagonAlert />, text: 'text-orange-300' },
};

export function RunStatusBadge({ status, flaky, blocking = true, className }: { status: RunStatus; flaky?: boolean; blocking?: boolean; className?: string }) {
  const meta = RUN_STATUS_META[status] ?? RUN_STATUS_META.error;
  const failed = status === 'failed' || status === 'error';
  return (
    <span className={clsx('inline-flex items-center gap-1', className)}>
      <Badge tone={failed && !blocking ? 'amber' : meta.tone} icon={meta.icon}>
        {failed && !blocking ? 'Failed · non-blocking' : meta.label}
      </Badge>
      {flaky && (
        <Badge tone="violet" title="Passed only after a retry">
          Flaky
        </Badge>
      )}
    </span>
  );
}

export const BATCH_STATUS_META: Record<BatchStatus, { label: string; tone: BadgeTone; icon: ReactNode }> = {
  running: { label: 'Running', tone: 'sky', icon: <Loader2 className="animate-spin" /> },
  passed: { label: 'Passed', tone: 'emerald', icon: <CircleCheck /> },
  failed: { label: 'Failed', tone: 'rose', icon: <CircleX /> },
  cancelled: { label: 'Cancelled', tone: 'neutral', icon: <Ban /> },
};

export function BatchStatusBadge({ status }: { status: BatchStatus }) {
  const meta = BATCH_STATUS_META[status] ?? BATCH_STATUS_META.failed;
  return (
    <Badge tone={meta.tone} icon={meta.icon}>
      {meta.label}
    </Badge>
  );
}

const TRIGGER_META: Record<RunTrigger, { label: string; icon: ReactNode }> = {
  schedule: { label: 'Scheduled', icon: <CalendarClock /> },
  manual: { label: 'Run now', icon: <Hand /> },
  ci: { label: 'CI', icon: <GitBranch /> },
  preview: { label: 'Test run', icon: <FlaskConical /> },
};

export function TriggerBadge({ trigger }: { trigger: RunTrigger }) {
  const meta = TRIGGER_META[trigger] ?? TRIGGER_META.manual;
  return (
    <Badge tone="slate" icon={meta.icon}>
      {meta.label}
    </Badge>
  );
}

export function TestTypeBadge({ type }: { type: string }) {
  if (isMobileTestType(type)) return <Badge tone="emerald" icon={<TabletSmartphone />}>Mobile</Badge>;
  return type === 'browser' ? (
    <Badge tone="violet" icon={<Globe />}>
      Browser
    </Badge>
  ) : (
    <Badge tone="sky" icon={<Waypoints />}>
      API
    </Badge>
  );
}

export function TestTypeIcon({ type, className }: { type: string | null | undefined; className?: string }) {
  if (type && isMobileTestType(type)) return <TabletSmartphone className={clsx('text-emerald-300', className)} />;
  return type === 'browser' ? <Globe className={clsx('text-violet-300', className)} /> : <Waypoints className={clsx('text-sky-300', className)} />;
}

export function DeviceIcon({ device, className }: { device: string | null | undefined; className?: string }) {
  if (device === 'iphone' || device === 'android') return <Smartphone className={className} />;
  if (device === 'tablet') return <Tablet className={className} />;
  if (device && !isBrowserDevice(device)) return <Smartphone className={className} />;
  return <Monitor className={className} />;
}

export function deviceLabel(device: string | null | undefined): string {
  return device ? (isBrowserDevice(device) ? DEVICES[device].label : device) : 'Default viewport';
}

export function DeviceBadge({ device }: { device: string | null | undefined }) {
  if (!device) return null;
  return (
    <Badge tone="neutral" icon={<DeviceIcon device={device} />} title={deviceLabel(device)}>
      {deviceLabel(device).replace(/\s*\(.*\)$/, '')}
    </Badge>
  );
}

// ------------------------------------------------------------------ last result per location

export function LocationResults({ results, names, expected }: { results: LocationResult[]; names: Map<string, string>; expected?: string[] }) {
  const ids = [...new Set([...(expected ?? []), ...results.map((r) => r.locationId)])];
  if (!ids.length) return <span className="text-xs text-zinc-600">—</span>;
  return (
    <div className="flex flex-wrap items-center gap-1">
      {ids.map((id) => {
        const r = results.find((x) => x.locationId === id);
        const name = names.get(id) ?? id;
        const title = r ? `${name}: ${r.status === 'up' ? 'passed' : 'failed'} · ${formatMs(r.latencyMs)} · ${relativeTime(r.at)}` : `${name}: no result yet`;
        return (
          <span
            key={id}
            title={title}
            className={clsx(
              'inline-flex h-5 items-center gap-1 rounded px-1.5 text-[10.5px] font-medium ring-1 ring-inset',
              !r && 'text-zinc-500 ring-zinc-700/60',
              r?.status === 'up' && 'bg-emerald-500/10 text-emerald-300 ring-emerald-500/25',
              r?.status === 'down' && 'bg-rose-500/10 text-rose-300 ring-rose-500/30',
            )}
          >
            <span className={clsx('size-1.5 rounded-full', !r ? 'bg-zinc-600' : r.status === 'up' ? 'bg-emerald-400' : 'bg-rose-400')} />
            {shortLocation(name)}
          </span>
        );
      })}
    </div>
  );
}

/** "Frankfurt (eu-central-1)" → "Frankfurt". */
export function shortLocation(name: string): string {
  return name.replace(/\s*\(.*\)$/, '').slice(0, 24);
}

// ------------------------------------------------------------------ CI metadata

/** Web links for a batch's commit, pull request and pipeline. */
export function ciLinks(m: CiMetadata): { commit?: string; pullRequest?: string; pipeline?: string; branch?: string } {
  const repo = m.repository && /^https?:\/\//.test(m.repository) ? m.repository.replace(/\.git$/, '').replace(/\/$/, '') : undefined;
  let commit: string | undefined;
  if (repo && m.commit) commit = m.provider === 'gitlab' ? `${repo}/-/commit/${m.commit}` : m.provider === 'github' || /github/.test(repo) ? `${repo}/commit/${m.commit}` : undefined;
  let branch: string | undefined;
  if (repo && m.branch) branch = m.provider === 'gitlab' ? `${repo}/-/tree/${m.branch}` : m.provider === 'github' || /github/.test(repo) ? `${repo}/tree/${m.branch}` : undefined;
  const pullRequest = m.pullRequest && /^https?:\/\//.test(m.pullRequest) ? m.pullRequest : undefined;
  const pipeline = m.pipelineUrl && /^https?:\/\//.test(m.pipelineUrl) ? m.pipelineUrl : undefined;
  return { commit, pullRequest, pipeline, branch };
}

export function prLabel(m: CiMetadata): string | null {
  if (!m.pullRequest) return null;
  const n = /(?:pull|merge_requests)\/(\d+)/.exec(m.pullRequest)?.[1] ?? (/^\d+$/.test(m.pullRequest) ? m.pullRequest : null);
  return n ? `#${n}` : 'Pull request';
}

export function repoLabel(m: CiMetadata): string | null {
  if (!m.repository) return null;
  return m.repository.replace(/^https?:\/\/[^/]+\//, '').replace(/\.git$/, '');
}

function MetaLink({ href, icon, children, mono }: { href?: string; icon: ReactNode; children: ReactNode; mono?: boolean }) {
  const cls = clsx('inline-flex min-w-0 items-center gap-1 [&_svg]:size-3.5 [&_svg]:shrink-0', mono && 'font-mono');
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className={clsx(cls, 'text-zinc-300 hover:text-accent-200')} onClick={(e) => e.stopPropagation()}>
      {icon}
      <span className="truncate">{children}</span>
    </a>
  ) : (
    <span className={clsx(cls, 'text-zinc-400')}>
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

/** Branch · commit · PR line of a CI batch. */
export function CiMetaLine({ metadata, className }: { metadata: CiMetadata; className?: string }) {
  const links = ciLinks(metadata);
  const pr = prLabel(metadata);
  if (!metadata.branch && !metadata.commit && !pr) return null;
  return (
    <div className={clsx('flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs', className)}>
      {metadata.branch && (
        <MetaLink href={links.branch} icon={<GitBranch />}>
          {metadata.branch}
        </MetaLink>
      )}
      {metadata.commit && (
        <MetaLink href={links.commit} icon={<GitCommitHorizontal />} mono>
          {metadata.commit.slice(0, 7)}
        </MetaLink>
      )}
      {pr && (
        <MetaLink href={links.pullRequest} icon={<GitPullRequest />}>
          {pr}
        </MetaLink>
      )}
    </div>
  );
}

const PROVIDERS: Record<string, string> = {
  github: 'GitHub Actions',
  gitlab: 'GitLab CI',
  circleci: 'CircleCI',
  buildkite: 'Buildkite',
  azure: 'Azure Pipelines',
  jenkins: 'Jenkins',
  ci: 'CI',
  local: 'Local',
};

export const providerLabel = (p: string) => PROVIDERS[p] ?? p.charAt(0).toUpperCase() + p.slice(1);

/** What a batch is about: its commit, else its suite, its job or the tests it ran. */
export function batchTitle(b: SyntheticBatch): string {
  if (b.metadata.commitMessage) return b.metadata.commitMessage.split('\n')[0]!;
  if (b.suiteName) return b.suiteName;
  if (b.metadata.jobName) return b.metadata.jobName;
  const tests = b.testNames ?? [];
  if (tests.length) return tests.length === 1 ? tests[0]! : `${tests[0]} and ${tests.length - 1} more`;
  if (b.source === 'manual') return 'Run now';
  return b.source === 'ci' ? 'CI run' : 'API run';
}

/** A batch's title in lists, with the suite it ran next to a commit message. */
export function BatchTitle({ batch, className }: { batch: SyntheticBatch; className?: string }) {
  const title = batchTitle(batch);
  const chip = Boolean(batch.suiteName) && title !== batch.suiteName;
  return (
    <>
      {batch.suiteName && !chip && <Layers className="size-3.5 shrink-0 text-zinc-500" />}
      <span className={clsx('truncate', className)} title={title}>
        {title}
      </span>
      {chip && <SuiteChip name={batch.suiteName!} />}
    </>
  );
}

export function SuiteChip({ name }: { name: string }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-700/70 px-1.5 py-px text-[11px] text-zinc-400" title={`Suite: ${name}`}>
      <Layers className="size-3" />
      {name}
    </span>
  );
}

export function SourceBadge({ source }: { source: 'ci' | 'manual' | 'api' }) {
  if (source === 'ci')
    return (
      <Badge tone="accent" icon={<GitBranch />}>
        CI
      </Badge>
    );
  if (source === 'api')
    return (
      <Badge tone="slate" icon={<Bot />}>
        API
      </Badge>
    );
  return (
    <Badge tone="slate" icon={<Hand />}>
      Manual
    </Badge>
  );
}

// ------------------------------------------------------------------ misc

export function Duration({ ms, className }: { ms: number | null | undefined; className?: string }) {
  if (ms === null || ms === undefined) return <span className={clsx('text-zinc-600', className)}>—</span>;
  return (
    <span className={clsx('tabular inline-flex items-center gap-1 text-zinc-300', className)}>
      <Clock className="size-3 text-zinc-500" />
      {formatMs(ms)}
    </span>
  );
}

/** Flakiness share as a coloured percentage. */
export function Flakiness({ value }: { value: number }) {
  if (!value) return <span className="tabular text-zinc-500">0%</span>;
  const pct = Math.round(value * 100);
  return (
    <span className={clsx('tabular inline-flex items-center gap-1', pct >= 20 ? 'text-rose-300' : pct >= 5 ? 'text-amber-300' : 'text-zinc-300')} title="Share of consecutive runs that flipped between pass and fail">
      {pct >= 5 && <TriangleAlert className="size-3" />}
      {pct}%
    </span>
  );
}

/** Pass/fail/flaky/running counts as a segmented bar. */
export function CountsBar({ counts, className }: { counts: RunCounts; className?: string }) {
  const total = Math.max(counts.total, 1);
  const seg = (n: number, cls: string, label: string) =>
    n > 0 ? <span key={label} title={`${n} ${label}`} className={clsx('h-full', cls)} style={{ width: `${(n / total) * 100}%` }} /> : null;
  return (
    <div className={clsx('flex h-1.5 w-full overflow-hidden rounded-full bg-zinc-800', className)}>
      {seg(counts.passed, 'bg-emerald-500', 'passed')}
      {seg(counts.blockingFailed, 'bg-rose-500', 'failed')}
      {seg(counts.nonBlockingFailed, 'bg-amber-500', 'non-blocking failures')}
      {seg(counts.running + counts.queued, 'animate-pulse bg-sky-500', 'running')}
      {seg(counts.cancelled, 'bg-zinc-600', 'cancelled')}
    </div>
  );
}
