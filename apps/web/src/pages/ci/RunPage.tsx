import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, ExternalLink, FlaskConical, GitBranch, GitPullRequest, Network, User, Workflow } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import type { CiJob, CiRunDetail, CiTestRun } from '@shared/devtools';
import { sourceLabel } from '@shared/devtools';
import { ErrorState, LoadingState, PageHeader, SectionCard } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { inkColor } from '../../lib/colors';
import { formatDateTime, pluralize, relativeTime } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { tracePath } from '../apm/util';
import { fmtSpan, MonitorThis } from '../delivery/parts';
import { SourceLink } from '../delivery/SourceLink';
import { useRun } from './api';
import { CI_STATUS, CiStatusBadge, pipelineMonitors, runPath } from './parts';

const QUEUE_STRIPES = 'repeating-linear-gradient(135deg, rgba(161,161,170,0.32) 0 3px, rgba(161,161,170,0.1) 3px 6px)';
/** Name, track, duration. On phones the track takes a line of its own below the other two. */
const ROW = 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-3 sm:grid-cols-[minmax(200px,300px)_1fr_auto]';
const TRACK = 'relative min-w-40 max-sm:order-last max-sm:col-span-2';
const ts = (v: string | number | null | undefined): number | null => (v === null || v === undefined ? null : typeof v === 'number' ? v : Date.parse(v));

function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <Card className="flex flex-col gap-0.5 px-4 py-3">
      <span className="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">{label}</span>
      <span className="tabular text-lg font-semibold text-zinc-50">{value}</span>
      {hint && <span className="text-xs text-zinc-500">{hint}</span>}
    </Card>
  );
}

function Bar({ from, to, start, span, color, striped, thin, title }: { from: number; to: number; start: number; span: number; color?: string; striped?: boolean; thin?: boolean; title: string }) {
  const left = ((from - start) / span) * 100;
  const width = Math.max(0.4, ((to - from) / span) * 100);
  return (
    <div
      className={clsx('absolute top-1/2 -translate-y-1/2 rounded-sm', thin ? 'h-1.5' : 'h-3')}
      style={{ left: `${left}%`, width: `${width}%`, background: striped ? QUEUE_STRIPES : color }}
      title={title}
    />
  );
}

function JobRow({ job, start, span, now, traceId, open, onToggle }: { job: CiJob; start: number; span: number; now: number; traceId: string | null; open: boolean; onToggle: () => void }) {
  const q = ts(job.queuedAt);
  const s = ts(job.startedAt);
  const f = ts(job.finishedAt) ?? (job.status === 'running' ? now : null);
  const meta = CI_STATUS[job.status];
  return (
    <>
      <div className={clsx(ROW, 'items-center py-1.5 hover:bg-zinc-800/25')}>
        <button type="button" onClick={onToggle} className="flex min-w-0 cursor-pointer items-center gap-1.5 text-left" disabled={!job.steps.length} aria-expanded={open}>
          {job.steps.length ? open ? <ChevronDown className="size-3.5 shrink-0 text-zinc-500" /> : <ChevronRight className="size-3.5 shrink-0 text-zinc-500" /> : <span className="w-3.5 shrink-0" />}
          <span className="shrink-0 [&_svg]:size-3.5" style={{ color: inkColor(meta?.color ?? 'var(--color-zinc-500)') }}>
            {meta?.icon}
          </span>
          <span className="truncate text-[13px] text-zinc-100" title={job.name}>
            {job.name}
          </span>
          {job.stage && <span className="shrink-0 text-[11px] text-zinc-500">{job.stage}</span>}
          {job.allowFailure && job.status === 'failed' && <Badge tone="neutral">allowed to fail</Badge>}
        </button>
        <div className={clsx(TRACK, 'h-5 rounded bg-zinc-800/20')}>
          {q !== null && s !== null && s > q && <Bar from={q} to={s} start={start} span={span} striped title={`Queued ${fmtSpan(s - q)}${job.runner ? ` for ${job.runner}` : ''}`} />}
          {s !== null && f !== null && <Bar from={s} to={f} start={start} span={span} color={meta?.color} title={`${meta?.label ?? job.status} in ${fmtSpan(f - s)}`} />}
        </div>
        <div className="flex items-center justify-end gap-2 text-xs sm:w-36">
          <span className="tabular text-zinc-300">{job.durationMs !== null ? fmtSpan(job.durationMs) : s !== null && f !== null ? fmtSpan(f - s) : '—'}</span>
          {job.queueMs !== null && job.queueMs > 0 && <span className="tabular text-zinc-500" title="Queue time">+{fmtSpan(job.queueMs)}</span>}
          {traceId && job.spanId && (
            <Link to={tracePath(traceId, job.spanId)} title="Open the job span in APM" className="text-zinc-500 hover:text-accent-200">
              <Network className="size-3.5" />
            </Link>
          )}
          {job.url && (
            <a href={job.url} target="_blank" rel="noreferrer" title="Open in the CI provider" className="text-zinc-500 hover:text-zinc-200">
              <ExternalLink className="size-3.5" />
            </a>
          )}
        </div>
      </div>
      {open &&
        job.steps.map((st) => {
          const ss = ts(st.startedAt);
          const sf = ts(st.finishedAt) ?? (st.status === 'running' ? now : null);
          const sm = CI_STATUS[st.status];
          return (
            <div key={`${job.id}:${st.number ?? st.name}`} className={clsx(ROW, 'items-center py-1')}>
              <span className="flex min-w-0 items-center gap-1.5 pl-9 text-xs text-zinc-400">
                <span className="size-1.5 shrink-0 rounded-full" style={{ background: sm?.color }} />
                <span className="truncate" title={st.name}>
                  {st.name}
                </span>
              </span>
              <div className={clsx(TRACK, 'h-4')}>{ss !== null && sf !== null && <Bar from={ss} to={sf} start={start} span={span} color={sm?.color} thin title={`${st.name}: ${fmtSpan(sf - ss)}`} />}</div>
              <span className="tabular text-right text-[11px] text-zinc-500 sm:w-36">{ss !== null && sf !== null ? fmtSpan(sf - ss) : sm?.label}</span>
            </div>
          );
        })}
      {open && job.failureReason && <div className="px-3 pb-2 pl-12 text-xs text-rose-300/90">{job.failureReason}</div>}
    </>
  );
}

function Waterfall({ detail }: { detail: CiRunDetail }) {
  const { run, jobs } = detail;
  const now = Date.now();
  const sorted = useMemo(() => [...jobs].sort((a, b) => (ts(a.startedAt) ?? ts(a.queuedAt) ?? Infinity) - (ts(b.startedAt) ?? ts(b.queuedAt) ?? Infinity)), [jobs]);
  const [open, setOpen] = useState<Set<string>>(() => new Set(jobs.filter((j) => j.status === 'failed' && !j.allowFailure).map((j) => j.id)));
  const starts = [ts(run.queuedAt)!, ...jobs.map((j) => ts(j.queuedAt) ?? ts(j.startedAt)).filter((v): v is number => v !== null)];
  const ends = [ts(run.finishedAt) ?? now, ...jobs.map((j) => ts(j.finishedAt) ?? (j.status === 'running' ? now : null)).filter((v): v is number => v !== null)];
  const start = Math.min(...starts);
  const span = Math.max(1000, Math.max(...ends) - start);
  if (!jobs.length) return <p className="px-4 py-6 text-center text-xs text-zinc-500">The provider has not reported any jobs for this run yet.</p>;
  return (
    <div className="flex flex-col py-2" data-testid="ci-waterfall">
      <div className={clsx(ROW, 'pb-1 text-[11px] text-zinc-500')}>
        <span>{pluralize(jobs.length, 'job')}</span>
        <div className={clsx(TRACK, 'h-4')}>
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <span key={f} className={clsx('tabular absolute whitespace-nowrap', f === 1 ? '-translate-x-full' : f > 0 && '-translate-x-1/2')} style={{ left: `${f * 100}%` }}>
              {f === 0 ? '0s' : fmtSpan(span * f)}
            </span>
          ))}
        </div>
        <span className="text-right sm:w-36">run + queue</span>
      </div>
      {sorted.map((j) => (
        <JobRow
          key={j.id}
          job={j}
          start={start}
          span={span}
          now={now}
          traceId={detail.traced ? run.traceId : null}
          open={open.has(j.id)}
          onToggle={() =>
            setOpen((prev) => {
              const next = new Set(prev);
              if (next.has(j.id)) next.delete(j.id);
              else next.add(j.id);
              return next;
            })
          }
        />
      ))}
      <div className="flex items-center gap-4 px-3 pt-2 text-[11px] text-zinc-500">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-5 rounded-sm" style={{ background: QUEUE_STRIPES }} />
          Queued (waiting for a runner)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-5 rounded-sm bg-emerald-400" />
          Running
        </span>
      </div>
    </div>
  );
}

function FailureItem({ t }: { t: CiTestRun }) {
  const [expanded, setExpanded] = useState(false);
  const first = t.error?.split('\n')[0] ?? '';
  return (
    <li className="flex flex-col gap-1 px-4 py-2.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="truncate text-[13px] text-zinc-100" title={t.name}>
          {t.name}
        </span>
        {t.flaky && <Badge tone="amber">Flaky</Badge>}
        {t.errorType === 'error' && <Badge tone="orange">Error</Badge>}
        <span className="truncate font-mono text-[11px] text-zinc-500">{t.suite}</span>
        <Link to={`/ci?tab=tests&test=${encodeURIComponent(t.testId)}`} className="ml-auto text-xs text-sky-300 hover:underline">
          History
        </Link>
      </div>
      {t.error && (
        <button type="button" onClick={() => setExpanded(!expanded)} className="cursor-pointer text-left">
          <pre className={clsx('overflow-x-auto rounded-md bg-zinc-950/60 px-2.5 py-1.5 font-mono text-[11px] whitespace-pre-wrap text-rose-200/90', !expanded && 'line-clamp-2')}>
            {expanded ? t.error : first}
          </pre>
        </button>
      )}
      {t.file && <span className="font-mono text-[11px] text-zinc-500">{t.file}</span>}
    </li>
  );
}

function TestsCard({ detail }: { detail: CiRunDetail }) {
  const t = detail.tests;
  return (
    <SectionCard
      title="Tests"
      icon={<FlaskConical />}
      description={t.total ? `${t.passed} passed · ${t.failed} failed · ${t.skipped} skipped${t.flaky ? ` · ${t.flaky} flaky` : ''}` : undefined}
      bodyClassName="p-0"
    >
      {!t.total ? (
        <p className="px-4 py-5 text-xs text-zinc-500">
          No test results for this run. Upload JUnit XML from the job (see the CI guides) to see failures, flaky tests and slow tests.
        </p>
      ) : t.failures.length ? (
        <ul className="divide-y divide-zinc-800/60">
          {t.failures.map((f) => (
            <FailureItem key={f.id} t={f} />
          ))}
        </ul>
      ) : (
        <p className="px-4 py-5 text-xs text-emerald-300/90">All {pluralize(t.total, 'test')} passed.</p>
      )}
    </SectionCard>
  );
}

export function RunPage() {
  const { id } = useParams();
  const q = useRun(id);
  const d = q.data;
  useDocumentTitle(d ? `${d.run.pipeline}${d.run.number !== null ? ` #${d.run.number}` : ''}` : 'Pipeline run');
  if (q.isLoading) return <LoadingState />;
  if (q.error || !d) return <ErrorState error={q.error ?? new Error('Run not found')} onRetry={() => void q.refetch()} />;
  const r = d.run;
  const monitors = pipelineMonitors({ repo: r.repo, pipeline: r.pipeline, defaultBranch: r.defaultBranch ? r.branch : null });
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        className="mb-0!"
        back={{ to: '/ci', label: 'CI Visibility' }}
        icon={<Workflow />}
        title={
          <span className="flex flex-wrap items-center gap-2">
            {r.pipeline}
            {r.number !== null && <span className="font-mono text-base text-zinc-500">#{r.number}</span>}
            <CiStatusBadge status={r.status} />
          </span>
        }
        description={r.commitMessage?.split('\n')[0] ?? r.repo}
        meta={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-zinc-400">
            <span className="font-mono">{r.repo}</span>
            {(r.branch || r.tag) && (
              <span className="inline-flex items-center gap-1 font-mono">
                <GitBranch className="size-3.5" />
                {r.branch ?? r.tag}
                {r.defaultBranch && <Badge tone="accent">default</Badge>}
              </span>
            )}
            <SourceLink repoUrl={r.repoUrl} sha={r.sha} />
            {r.prNumber !== null && (
              <span className="inline-flex items-center gap-1">
                <GitPullRequest className="size-3.5" />#{r.prNumber}
              </span>
            )}
            {r.author && (
              <span className="inline-flex items-center gap-1">
                <User className="size-3.5" />
                {r.author}
              </span>
            )}
            {r.trigger && <span>triggered by {r.trigger}</span>}
            <span title={formatDateTime(r.queuedAt)}>{relativeTime(r.queuedAt)}</span>
          </span>
        }
        actions={
          <>
            {d.traced && r.traceId && (
              <ButtonLink to={tracePath(r.traceId)} icon={<Network />}>
                View trace
              </ButtonLink>
            )}
            {r.url && (
              <a
                href={r.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1.5 rounded-md border border-zinc-700/80 px-3 text-[13px] text-zinc-200 hover:bg-zinc-800"
              >
                <ExternalLink className="size-3.5" />
                {r.provider === 'otel' ? 'Open run' : `Open in ${sourceLabel(r.provider)}`}
              </a>
            )}
          </>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label="Duration" value={fmtSpan(r.durationMs)} hint={r.finishedAt ? `finished ${relativeTime(r.finishedAt)}` : CI_STATUS[r.status]?.label} />
        <Stat label="Queue time" value={fmtSpan(r.queueMs)} hint="before the first job started" />
        <Stat label="Jobs" value={`${r.jobCount - r.failedJobs}/${r.jobCount}`} hint={r.failedJobs ? `${r.failedJobs} failed` : 'all passed or skipped'} />
        <Stat label="Tests" value={d.tests.total ? `${d.tests.passed}/${d.tests.total - d.tests.skipped}` : '—'} hint={d.tests.total ? `${d.tests.failed} failed, ${d.tests.flaky} flaky` : 'no reports'} />
      </div>

      {d.attempts.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
          Re-runs:
          {d.attempts.map((a) => (
            <Link
              key={a.id}
              to={runPath(a.id)}
              className={clsx('inline-flex items-center gap-1.5 rounded-md border px-2 py-1', a.id === r.id ? 'border-accent-500/50 bg-accent-500/10 text-zinc-100' : 'border-zinc-800 hover:bg-zinc-800/50')}
            >
              <span className="size-1.5 rounded-full" style={{ background: CI_STATUS[a.status]?.color }} />
              Attempt {a.attempt}
              <span className="text-zinc-500">{fmtSpan(a.durationMs)}</span>
            </Link>
          ))}
        </div>
      )}

      <SectionCard
        title="Jobs"
        icon={<Workflow />}
        description="Queue time and run time of every job; expand a job for its steps."
        actions={
          <span className="flex items-center gap-3">
            <MonitorThis expr={monitors.failures} label="Monitor failures" />
            <MonitorThis expr={monitors.duration} label="Monitor p95 duration" />
          </span>
        }
        bodyClassName="p-0"
      >
        <Waterfall detail={d} />
      </SectionCard>

      <TestsCard detail={d} />
    </div>
  );
}
