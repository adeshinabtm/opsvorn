import { Link } from 'react-router';
import type { CiSlowJob } from '@shared/devtools';
import { Table, TD, TH, THead, TR } from '../../components/data';
import { formatPct } from '../../lib/format';
import { DurationBar } from '../apm/util';
import { fmtSpan, metricExpr, MonitorThis } from '../delivery/parts';
import { runPath } from './parts';

/** Jobs ranked by p95 duration: where CI time goes. */
export function SlowJobsTable({ jobs }: { jobs: CiSlowJob[] }) {
  const max = Math.max(1, ...jobs.map((j) => j.p95Ms ?? 0));
  return (
    <Table>
      <THead>
        <TH>Job</TH>
        <TH>p95 duration</TH>
        <TH className="text-right">p50</TH>
        <TH className="text-right">Avg queue</TH>
        <TH className="text-right">Runs</TH>
        <TH className="text-right">Failure rate</TH>
        <TH>Monitor</TH>
      </THead>
      <tbody>
        {jobs.map((j) => (
          <TR key={`${j.repo}\u0000${j.pipeline}\u0000${j.name}`}>
            <TD className="max-w-96">
              <div className="flex min-w-0 flex-col gap-0.5">
                <Link to={runPath(j.lastRunId)} className="truncate text-[13px] text-zinc-100 hover:text-accent-200" title={`${j.name}: open the latest run`}>
                  {j.name}
                </Link>
                <span className="truncate text-[11px] text-zinc-500">
                  {j.pipeline} · <span className="font-mono">{j.repo}</span>
                </span>
              </div>
            </TD>
            <TD>{j.p95Ms !== null ? <DurationBar value={j.p95Ms} max={max} color="#818cf8" label={fmtSpan(j.p95Ms)} className="w-48" /> : '—'}</TD>
            <TD className="tabular text-right text-xs text-zinc-300">{fmtSpan(j.p50Ms)}</TD>
            <TD className="tabular text-right text-xs text-zinc-400">{fmtSpan(j.avgQueueMs)}</TD>
            <TD className="tabular text-right text-xs text-zinc-300">{j.runs}</TD>
            <TD className={`tabular text-right text-xs ${j.failures ? 'text-rose-300' : 'text-zinc-500'}`}>{j.runs ? formatPct((j.failures / j.runs) * 100, 1) : '—'}</TD>
            <TD>
              <MonitorThis expr={metricExpr('p95', 'ci.job.duration', { repo: j.repo, pipeline: j.pipeline, job: j.name })} label="p95 duration" />
            </TD>
          </TR>
        ))}
      </tbody>
    </Table>
  );
}
