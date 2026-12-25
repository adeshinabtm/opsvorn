import { clsx } from 'clsx';
import { Ban, CheckCircle2, CircleDashed, CircleSlash, Loader2, PauseCircle, XCircle } from 'lucide-react';
import type { ReactNode } from 'react';
import type { CiStatus, CiTestStatus } from '@shared/devtools';
import { Badge, type BadgeTone } from '../../components/ui';
import { metricExpr } from '../delivery/parts';

export const CI_STATUS: Record<CiStatus, { label: string; tone: BadgeTone; color: string; icon: ReactNode }> = {
  success: { label: 'Passed', tone: 'emerald', color: '#34d399', icon: <CheckCircle2 /> },
  failed: { label: 'Failed', tone: 'rose', color: '#fb7185', icon: <XCircle /> },
  canceled: { label: 'Canceled', tone: 'slate', color: '#71717a', icon: <Ban /> },
  skipped: { label: 'Skipped', tone: 'neutral', color: '#52525b', icon: <CircleSlash /> },
  running: { label: 'Running', tone: 'sky', color: '#38bdf8', icon: <Loader2 className="animate-spin" /> },
  blocked: { label: 'Waiting', tone: 'amber', color: '#fbbf24', icon: <PauseCircle /> },
};

export const TEST_STATUS: Record<CiTestStatus, { label: string; tone: BadgeTone; color: string }> = {
  passed: { label: 'Passed', tone: 'emerald', color: '#34d399' },
  failed: { label: 'Failed', tone: 'rose', color: '#fb7185' },
  skipped: { label: 'Skipped', tone: 'neutral', color: '#52525b' },
};

export function CiStatusBadge({ status, className }: { status: CiStatus; className?: string }) {
  const m = CI_STATUS[status] ?? { label: status, tone: 'neutral' as const, icon: <CircleDashed /> };
  return (
    <Badge tone={m.tone} icon={m.icon} className={className}>
      {m.label}
    </Badge>
  );
}

/** Small squares, oldest first: the latest runs of a pipeline at a glance. */
export function StatusStrip({ statuses, className }: { statuses: CiStatus[]; className?: string }) {
  return (
    <div className={clsx('flex items-center gap-[3px]', className)} aria-label="Recent runs">
      {statuses.map((s, i) => (
        <span key={i} className="h-3.5 w-1.5 rounded-[2px]" style={{ background: CI_STATUS[s]?.color ?? 'var(--color-zinc-700)' }} title={CI_STATUS[s]?.label ?? s} />
      ))}
    </div>
  );
}

/** Metric expressions for "Monitor this" on a pipeline (default-branch failures and p95 duration). */
export function pipelineMonitors(p: { repo: string; pipeline: string; defaultBranch: string | null }) {
  const tags = { repo: p.repo, pipeline: p.pipeline, ...(p.defaultBranch ? { branch: p.defaultBranch } : {}) };
  return {
    failures: metricExpr('sum', 'ci.pipeline.runs', { ...tags, status: 'failed' }, '.as_count()'),
    duration: metricExpr('p95', 'ci.pipeline.duration', tags),
  };
}

export const runPath = (id: string) => `/ci/runs/${id}`;
