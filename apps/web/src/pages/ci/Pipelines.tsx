import { GitBranch, Workflow } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { CiPipelineSummary, CiRun } from '@shared/devtools';
import { EmptyState, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge } from '../../components/ui';
import { inkColor } from '../../lib/colors';
import { formatDateTime, formatPct, relativeTime } from '../../lib/format';
import { Sparkline, SortTH, sortRows, type SortState } from '../apm/util';
import { fmtSpan, MonitorThis, ProviderBadge } from '../delivery/parts';
import { SourceLink } from '../delivery/SourceLink';
import { CI_STATUS, CiStatusBadge, pipelineMonitors, runPath, StatusStrip } from './parts';

type PipelineSort = 'pipeline' | 'success' | 'p50' | 'p95' | 'runs' | 'last';

function successTone(rate: number | null): string {
  if (rate === null) return 'text-zinc-500';
  if (rate >= 0.95) return 'text-emerald-300';
  if (rate >= 0.8) return 'text-amber-300';
  return 'text-rose-300';
}

export function NoCiData({ filtered }: { filtered: boolean }) {
  return (
    <EmptyState
      compact
      icon={<Workflow />}
      title={filtered ? 'No pipeline runs match these filters' : 'No pipelines yet'}
      description={
        filtered ? (
          'Try a longer time range or clear the filters.'
        ) : (
          <>
            Connect GitHub Actions, GitLab CI, CircleCI, Buildkite or Jenkins under{' '}
            <Link to="/data-sources/devtools" className="text-accent-300 hover:underline">
              Data sources → Dev tools
            </Link>
            , or upload JUnit reports to <code className="font-mono text-zinc-300">/intake/v1/ci/junit</code>.
          </>
        )
      }
    />
  );
}

export function PipelinesTable({ pipelines, onPipeline }: { pipelines: CiPipelineSummary[]; onPipeline: (p: CiPipelineSummary) => void }) {
  const [sort, setSort] = useState<SortState<PipelineSort> | null>(null);
  const rows = sort
    ? sortRows(pipelines, sort, (p, k) =>
        k === 'pipeline' ? `${p.repo}/${p.pipeline}` : k === 'success' ? p.successRate : k === 'p50' ? p.p50DurationMs : k === 'p95' ? p.p95DurationMs : k === 'runs' ? p.runs : Date.parse(p.lastRun.queuedAt),
      )
    : pipelines;
  const s = sort ?? { key: 'last' as PipelineSort, dir: 'desc' as const };
  return (
    <Table>
      <THead>
        <SortTH k="pipeline" sort={s} onSort={setSort} defaultDir="asc">
          Pipeline
        </SortTH>
        <TH>Last run</TH>
        <TH>Recent runs</TH>
        <TH priority={3}>Duration trend</TH>
        <SortTH k="p50" sort={s} onSort={setSort} className="text-right">
          p50
        </SortTH>
        <SortTH k="p95" sort={s} onSort={setSort} className="text-right">
          p95
        </SortTH>
        <SortTH k="success" sort={s} onSort={setSort} className="text-right">
          Success
        </SortTH>
        <SortTH k="runs" sort={s} onSort={setSort} className="text-right">
          Runs
        </SortTH>
        <TH>Monitor</TH>
      </THead>
      <tbody>
        {rows.map((p) => {
          const m = pipelineMonitors(p);
          return (
            <TR key={p.key} onClick={() => onPipeline(p)}>
              <TD className="max-w-72">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="truncate font-medium text-zinc-100">{p.pipeline}</span>
                  <span className="flex min-w-0 items-center gap-1.5 text-[11px] text-zinc-500">
                    <span className="truncate font-mono">{p.repo}</span>
                    <ProviderBadge provider={p.provider} />
                  </span>
                </div>
              </TD>
              <TD>
                <Link to={runPath(p.lastRun.id)} onClick={(e) => e.stopPropagation()} className="flex min-w-0 flex-col gap-0.5 hover:opacity-90">
                  <span className="flex items-center gap-1.5">
                    <CiStatusBadge status={p.lastRun.status} />
                    {p.lastRun.branch && (
                      <span className="inline-flex max-w-32 items-center gap-1 truncate font-mono text-[11px] text-zinc-400">
                        <GitBranch className="size-3 shrink-0" />
                        {p.lastRun.branch}
                      </span>
                    )}
                  </span>
                  <span className="text-[11px] text-zinc-500" title={formatDateTime(p.lastRun.queuedAt)}>
                    {relativeTime(p.lastRun.queuedAt)}
                    {p.lastRun.durationMs !== null && ` · ${fmtSpan(p.lastRun.durationMs)}`}
                  </span>
                </Link>
              </TD>
              <TD>
                <StatusStrip statuses={p.recent} />
              </TD>
              <TD priority={3}>
                <Sparkline points={p.durations} color="#818cf8" width={110} height={24} />
              </TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-200">{fmtSpan(p.p50DurationMs)}</TD>
              <TD className="tabular text-right whitespace-nowrap text-zinc-200">{fmtSpan(p.p95DurationMs)}</TD>
              <TD className={`tabular text-right ${successTone(p.successRate)}`}>{p.successRate === null ? '—' : formatPct(p.successRate * 100, 1)}</TD>
              <TD className="tabular text-right text-zinc-300">
                {p.runs}
                {p.failures > 0 && <div className="text-[11px] text-rose-300/80">{p.failures} failed</div>}
              </TD>
              <TD>
                <div className="flex flex-col gap-0.5 whitespace-nowrap">
                  <MonitorThis expr={m.failures} label="Failures" />
                  <MonitorThis expr={m.duration} label="p95 duration" />
                </div>
              </TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

export function RunsTable({ runs }: { runs: CiRun[] }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>Status</TH>
        <TH>Pipeline</TH>
        <TH>Branch</TH>
        <TH>Commit</TH>
        <TH priority={3}>Author</TH>
        <TH className="text-right">Jobs</TH>
        <TH priority={2} className="text-right">Queued</TH>
        <TH className="text-right">Duration</TH>
        <TH className="text-right">Started</TH>
      </THead>
      <tbody>
        {runs.map((r) => (
          <TR key={r.id} onClick={() => navigate(runPath(r.id))}>
            <TD>
              <CiStatusBadge status={r.status} />
            </TD>
            <TD className="max-w-60">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-zinc-100">{r.pipeline}</span>
                  {r.number !== null && <span className="shrink-0 font-mono text-[11px] text-zinc-500">#{r.number}</span>}
                  {r.attempt > 1 && (
                    <Badge tone="amber" title="Re-run">
                      attempt {r.attempt}
                    </Badge>
                  )}
                </span>
                <span className="truncate font-mono text-[11px] text-zinc-500">{r.repo}</span>
              </div>
            </TD>
            <TD className="max-w-40">
              <span className="flex min-w-0 items-center gap-1.5">
                <span className="truncate font-mono text-xs text-zinc-300">{r.branch ?? r.tag ?? '—'}</span>
                {r.defaultBranch && <Badge tone="accent">default</Badge>}
                {r.prNumber !== null && <span className="text-[11px] text-zinc-500">PR #{r.prNumber}</span>}
              </span>
            </TD>
            <TD className="max-w-72">
              <div className="flex min-w-0 items-center gap-2">
                <SourceLink repoUrl={r.repoUrl} sha={r.sha} />
                {r.commitMessage && <span className="truncate text-xs text-zinc-400">{r.commitMessage.split('\n')[0]}</span>}
              </div>
            </TD>
            <TD priority={3} className="max-w-32 truncate text-xs text-zinc-300">{r.author ?? '—'}</TD>
            <TD className="tabular text-right text-xs">
              {r.failedJobs > 0 ? <span className="text-rose-300">{r.failedJobs} failed</span> : null}
              <span className="text-zinc-500">{r.failedJobs > 0 ? ' / ' : ''}{r.jobCount}</span>
            </TD>
            <TD priority={2} className="tabular text-right text-xs text-zinc-400">{fmtSpan(r.queueMs)}</TD>
            <TD className="tabular text-right text-xs text-zinc-200">{r.durationMs !== null ? fmtSpan(r.durationMs) : <span style={{ color: inkColor(CI_STATUS[r.status]?.color ?? 'var(--color-zinc-500)') }}>{CI_STATUS[r.status]?.label}</span>}</TD>
            <TD className="text-right text-xs whitespace-nowrap text-zinc-400" title={formatDateTime(r.startedAt ?? r.queuedAt)}>
              {relativeTime(r.startedAt ?? r.queuedAt)}
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
