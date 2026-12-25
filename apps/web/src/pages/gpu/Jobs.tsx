import { clsx } from 'clsx';
import { ChevronDown, ChevronRight, Cpu, Gauge, Network, Timer, TriangleAlert, Wallet } from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import type { GpuJob } from '@shared/gpu';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { SearchInput } from '../../components/form';
import { Badge } from '../../components/ui';
import { useDebounced, useDocumentTitle } from '../../lib/hooks';
import { deviceHref, useGpuJobs } from './api';
import { GPU_DESCRIPTION, GPU_ICON, GpuNav, hours, money, pct, UtilBar } from './parts';

export default function Jobs() {
  useDocumentTitle('Training jobs');
  const [params, setParams] = useSearchParams();
  const focus = params.get('job');
  const [search, setSearch] = useState('');
  const q = useDebounced(search, 200).trim().toLowerCase();
  const [open, setOpen] = useState<Set<string>>(() => new Set(focus ? [focus] : []));
  const jobs = useGpuJobs();
  const list = useMemo(() => {
    const all = jobs.data?.jobs ?? [];
    const rows = q ? all.filter((j) => [j.job, j.namespace, j.team].some((v) => v?.toLowerCase().includes(q))) : all;
    // Jobs with stragglers first, then by size.
    return [...rows].sort((a, b) => b.stragglers.length - a.stragglers.length || b.gpus - a.gpus || a.job.localeCompare(b.job));
  }, [jobs.data, q]);

  const totals = useMemo(() => {
    const all = jobs.data?.jobs ?? [];
    const eff = all.filter((j) => j.efficiencyPct !== null);
    const gpus = all.reduce((a, j) => a + j.gpus, 0);
    return {
      gpus,
      stragglers: all.reduce((a, j) => a + j.stragglers.length, 0),
      withStragglers: all.filter((j) => j.stragglers.length).length,
      efficiency: eff.length ? eff.reduce((a, j) => a + j.efficiencyPct! * j.gpus, 0) / Math.max(1, eff.reduce((a, j) => a + j.gpus, 0)) : null,
      gpuHours: all.reduce((a, j) => a + j.gpuHours, 0),
      cost: all.reduce((a, j) => a + j.costUsd, 0),
    };
  }, [jobs.data]);

  const toggle = (job: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(job)) next.delete(job);
      else next.add(job);
      if (focus && !next.has(focus)) setParams({}, { replace: true });
      return next;
    });

  return (
    <>
      <PageHeader icon={GPU_ICON} title="GPU monitoring" description={GPU_DESCRIPTION} />
      <GpuNav />
      {jobs.isLoading ? (
        <LoadingState />
      ) : jobs.error ? (
        <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} />
      ) : !jobs.data?.jobs.length ? (
        <EmptyState
          icon={<Network />}
          title="No training jobs yet"
          description="GPUs are grouped into a job from DCGM pod labels (Kubeflow, PyTorchJob, Ray, Volcano or batch Job names), from worker pod names such as llama-ft-worker-3, or from a job tag sent with nvidia-smi samples (x-opsvorn-tags: job=…)."
        />
      ) : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Stat label="Training jobs" value={jobs.data.jobs.length} icon={<Network />} />
            <Stat label="GPUs in jobs" value={totals.gpus} icon={<Cpu />} />
            <Stat
              label="Stragglers"
              value={totals.stragglers}
              sub={totals.withStragglers ? `in ${totals.withStragglers} job${totals.withStragglers === 1 ? '' : 's'}` : 'none'}
              icon={<TriangleAlert />}
              tone={totals.stragglers ? 'rose' : 'emerald'}
            />
            <Stat label="Efficiency" value={pct(totals.efficiency)} sub="SM activity, GPU-weighted" icon={<Gauge />} />
            <Stat label="GPU hours" value={hours(totals.gpuHours)} sub="last 24 hours" icon={<Timer />} />
            <Stat label="Cost" value={money(totals.cost)} sub="last 24 hours" icon={<Wallet />} />
          </div>
          <SectionCard
            title="Jobs"
            description={`Utilization covers the last 15 minutes. A straggler runs at least ${jobs.data.stragglerPct}% below its job's median, which usually means a slow node, a bad NIC or data-loader stalls that hold back every other rank.`}
            icon={<Network />}
            bodyClassName=""
            actions={<SearchInput value={search} onChange={setSearch} placeholder="Search jobs" className="sm:w-52" />}
          >
            {!list.length ? (
              <EmptyState compact icon={<Network />} title="No jobs match" />
            ) : (
              <Table>
                <THead>
                  <TH className="w-8" />
                  <TH>Job</TH>
                  <TH>GPUs</TH>
                  <TH>Utilization</TH>
                  <TH>Efficiency</TH>
                  <TH>Stragglers</TH>
                  <TH className="text-right">GPU hours</TH>
                  <TH className="text-right">Cost</TH>
                  <TH>Started</TH>
                </THead>
                <tbody>
                  {list.map((j) => {
                    const expanded = open.has(j.job);
                    return (
                      <Fragment key={j.job}>
                        <TR onClick={() => toggle(j.job)} selected={expanded}>
                          <TD className="text-zinc-500">{expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</TD>
                          <TD>
                            <div className="font-medium text-zinc-100">{j.job}</div>
                            <div className="text-xs text-zinc-500">{[j.namespace, j.team].filter(Boolean).join(' · ') || '—'}</div>
                          </TD>
                          <TD className="text-zinc-300">
                            {j.gpus} <span className="text-xs text-zinc-500">on {j.hosts} host{j.hosts === 1 ? '' : 's'}</span>
                          </TD>
                          <TD>
                            <UtilBar value={j.avgUtil} />
                          </TD>
                          <TD>
                            <UtilBar value={j.efficiencyPct} />
                          </TD>
                          <TD>{j.stragglers.length ? <Badge tone="rose">{j.stragglers.length} straggler{j.stragglers.length === 1 ? '' : 's'}</Badge> : <span className="text-xs text-zinc-500">None</span>}</TD>
                          <TD className="tabular text-right text-zinc-300">{hours(j.gpuHours)}</TD>
                          <TD className="tabular text-right text-zinc-300">{money(j.costUsd)}</TD>
                          <TD className="text-xs text-zinc-500">
                            <RelativeTime value={new Date(j.firstSeenAt).toISOString()} />
                          </TD>
                        </TR>
                        {expanded && (
                          <tr className="border-b border-zinc-800/60 bg-zinc-950/40">
                            <td colSpan={9} className="px-4 py-4">
                              <JobDevices job={j} />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </Table>
            )}
          </SectionCard>
        </>
      )}
    </>
  );
}

const BAR_H = 96;

/** One bar per GPU (utilization), the job median as a line, stragglers in red. */
function JobDevices({ job }: { job: GpuJob }) {
  const navigate = useNavigate();
  const devices = [...job.devices].sort((a, b) => a.host.localeCompare(b.host) || (a.index ?? 0) - (b.index ?? 0));
  const utils = devices.map((d) => d.util).filter((v): v is number => v !== null);
  const median = job.stragglers[0]?.median ?? (utils.length ? [...utils].sort((a, b) => a - b)[Math.floor(utils.length / 2)]! : null);
  return (
    <div className="space-y-4">
      {job.stragglers.length > 0 && (
        <div className="space-y-1 text-[13px]">
          {job.stragglers.map((s) => (
            <div key={s.uuid} className="flex items-center gap-2 text-zinc-300">
              <TriangleAlert className="size-3.5 text-rose-300" />
              <button type="button" className="font-medium text-zinc-100 hover:text-accent-200" onClick={() => navigate(deviceHref(s.uuid))}>
                {s.host} GPU {s.index ?? '?'}
              </button>
              <span>
                runs at {pct(s.util)} against a job median of {pct(s.median)} ({Math.round(s.gapPct)}% behind).
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="relative overflow-x-auto pb-1">
        <div className="relative flex items-end gap-1" style={{ height: BAR_H }}>
          {median !== null && (
            <div className="pointer-events-none absolute inset-x-0 border-t border-dashed border-zinc-400/60" style={{ bottom: (BAR_H * median) / 100 }}>
              <span className="absolute -top-4 right-0 text-[10px] text-zinc-400">median {pct(median)}</span>
            </div>
          )}
          {devices.map((d) => (
            <button
              type="button"
              key={d.uuid}
              onClick={() => navigate(deviceHref(d.uuid))}
              title={`${d.host} GPU ${d.index ?? '?'} · ${d.model}\nutilization ${pct(d.util)} · SM active ${pct(d.smActive)}${d.straggler ? '\nstraggler' : ''}`}
              className="group flex h-full w-4 shrink-0 items-end rounded-sm bg-zinc-800/50 hover:bg-zinc-700/60"
            >
              <span
                className={clsx('w-full rounded-sm', d.straggler ? 'bg-rose-400' : 'bg-accent-400/80 group-hover:bg-accent-300')}
                style={{ height: `${Math.max(2, Math.min(100, d.util ?? 0))}%` }}
              />
            </button>
          ))}
        </div>
        <div className="mt-1.5 text-[11px] text-zinc-500">
          {devices.length} GPUs across {job.hosts} host{job.hosts === 1 ? '' : 's'} · click a bar to open the GPU
        </div>
      </div>
    </div>
  );
}
