import { clsx } from 'clsx';
import { Activity, ArrowRight, CircleDollarSign, Flame, Gauge, HeartPulse, Microchip, PiggyBank, Plug, Sparkles, Workflow } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { GpuGroupRow, GpuOverview } from '@shared/gpu';
import { EmptyState, ErrorState, LoadingState, PageHeader, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { Badge, ButtonLink, Card } from '../../components/ui';
import { formatBytes, formatMs, pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { deviceHref, useGpuHeatmap, useGpuOverview } from './api';
import { EngineBadge, EventTable, GPU_DESCRIPTION, GPU_ICON, GpuNav, gpuName, Heatmap, MemBar, money, pct, Placement, rate, UtilBar } from './parts';
import { SetupGuide } from './Setup';

export default function Overview() {
  useDocumentTitle('GPU monitoring');
  const overview = useGpuOverview();
  return (
    <>
      <PageHeader
        icon={GPU_ICON}
        title="GPU monitoring"
        description={GPU_DESCRIPTION}
        actions={
          <ButtonLink to="/gpu/settings#setup" variant="secondary" size="sm" icon={<Plug className="size-3.5" />}>
            Connect GPUs
          </ButtonLink>
        }
      />
      <GpuNav />
      {overview.isLoading ? (
        <LoadingState />
      ) : overview.error ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : overview.data && overview.data.devices.total === 0 ? (
        <FirstRun />
      ) : overview.data ? (
        <OverviewBody o={overview.data} />
      ) : null}
    </>
  );
}

function FirstRun() {
  return (
    <Card className="overflow-hidden">
      <div className="grid grid-cols-1 gap-8 p-6 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.4fr)] lg:p-8">
        <div>
          <div className="mb-4 flex size-11 items-center justify-center rounded-xl border border-zinc-700/70 bg-gradient-to-b from-zinc-800 to-zinc-900 text-zinc-300 [&_svg]:size-5">
            <Microchip />
          </div>
          <h2 className="text-lg font-semibold text-zinc-50">No GPUs reporting yet</h2>
          <p className="mt-2 text-[13px] leading-relaxed text-zinc-400">
            Connect NVIDIA&apos;s DCGM exporter or post nvidia-smi output to see every GPU: utilization and SM activity, memory, power, temperature, XID and ECC errors, the pod and team using it,
            and what idle GPUs cost.
          </p>
          <ul className="mt-4 space-y-2 text-xs text-zinc-400">
            {[
              'Health events for XID, ECC and lost GPUs that page the on-call',
              'Idle and underused GPU cost per team, namespace and model',
              'vLLM, TGI and Triton latency, queueing and KV-cache use',
              'Straggling GPUs in distributed training jobs',
            ].map((t) => (
              <li key={t} className="flex gap-2">
                <span className="mt-1.5 size-1 shrink-0 rounded-full bg-accent-400" />
                {t}
              </li>
            ))}
          </ul>
        </div>
        <SetupGuide />
      </div>
    </Card>
  );
}

function OverviewBody({ o }: { o: GpuOverview }) {
  const d = o.devices;
  const issues = d.critical + d.lost;
  const cur = o.cost.currency;
  const breaches = o.serving.filter((s) => s.breach).length;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="GPUs" icon={<Microchip />} value={d.total} sub={`${pluralize(o.hosts, 'host')}${d.mig ? ` · ${d.mig} MIG` : ''}`} to="/gpu/fleet" />
        <Stat label="Allocated" icon={<Workflow />} value={`${d.allocated} / ${d.total}`} sub={`${d.idle} idle · ${d.underused} underused`} tone={d.idle ? 'amber' : 'neutral'} to="/gpu/fleet?state=idle" />
        <Stat label="Avg utilization" icon={<Gauge />} value={pct(o.avgUtil)} sub={`SM active ${pct(o.avgSmActive)} · memory ${pct(o.avgMemUtil)}`} />
        <Stat label="Spend rate" icon={<CircleDollarSign />} value={`${money(o.cost.hourly, cur)}/h`} sub={`≈ ${money(o.cost.hourly * 24, cur, { compact: true })} a day${o.cost.estimate ? ' · list prices' : ''}`} to="/gpu/cost" />
        <Stat
          label="Idle spend"
          icon={<PiggyBank />}
          value={`${money(o.cost.idlePerDay, cur, { compact: true })}/day`}
          sub={`+ ${money(o.cost.underusedPerDay, cur, { compact: true })}/day underused`}
          tone={o.cost.idlePerDay > 0 ? 'rose' : 'emerald'}
          to="/gpu/cost"
        />
        <Stat
          label="Health"
          icon={<HeartPulse />}
          value={issues ? `${issues} failing` : 'Healthy'}
          sub={`${d.warning} warning · ${d.stale} stale · ${pluralize(o.events.length, 'open event')}`}
          tone={issues ? 'rose' : d.warning ? 'amber' : 'emerald'}
          to="/gpu/fleet?state=issues"
        />
      </div>

      <HeatmapCard />

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <SectionCard
          title="Open health events"
          description="XID, ECC, row-remap and lost GPUs. Critical events page the GPU alert service."
          icon={<HeartPulse />}
          bodyClassName=""
          actions={<Badge tone={o.events.length ? 'rose' : 'emerald'}>{o.events.length} open</Badge>}
        >
          <EventTable events={o.events.slice(0, 8)} compact />
        </SectionCard>
        <IdleGpus o={o} />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <GroupTable title="By team" description="Teams come from pod labels, x-opsvorn-tags or the namespace map in Settings." rows={o.byTeam} currency={cur} link={(k) => `/gpu/fleet?team=${encodeURIComponent(k)}`} />
        <GroupTable title="By model" description="Hourly cost uses the price list in Settings." rows={o.byModel} currency={cur} link={(k) => `/gpu/fleet?model=${encodeURIComponent(k)}`} />
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <SectionCard
          title="Inference serving"
          description="Model servers scraped from vLLM, TGI and Triton."
          icon={<Sparkles />}
          bodyClassName=""
          actions={
            <>
              {breaches > 0 && <Badge tone="rose">{breaches} over TTFT SLO</Badge>}
              <ButtonLink to="/gpu/serving" variant="ghost" size="xs">
                All models <ArrowRight className="size-3" />
              </ButtonLink>
            </>
          }
        >
          {o.serving.length ? (
            <Table>
              <THead>
                <TH>Model</TH>
                <TH className="text-right">Requests</TH>
                <TH className="text-right">TTFT p95</TH>
                <TH>KV cache</TH>
                <TH className="text-right">Queue</TH>
              </THead>
              <tbody>
                {o.serving.slice(0, 6).map((s) => (
                  <TR key={s.key}>
                    <TD className="max-w-64 sm:w-full sm:max-w-0">
                      <div className="flex min-w-0 items-center gap-2">
                        <EngineBadge engine={s.engine} />
                        <span className="truncate text-zinc-100" title={s.model}>
                          {s.model}
                        </span>
                      </div>
                      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-zinc-500">
                        <span className="truncate" title={s.server}>
                          {s.server}
                        </span>
                        {s.stale && (
                          <Badge tone="slate" title="No successful scrape for more than 10 minutes">
                            Stale
                          </Badge>
                        )}
                      </div>
                    </TD>
                    <TD className="tabular text-right whitespace-nowrap text-zinc-300">{rate(s.requestRate)}</TD>
                    <TD className={clsx('tabular text-right whitespace-nowrap', s.breach ? 'font-medium text-rose-300' : 'text-zinc-300')}>{s.ttftP95Ms === null ? '—' : formatMs(s.ttftP95Ms)}</TD>
                    <TD>
                      <UtilBar value={s.kvCachePct} width="w-12" />
                    </TD>
                    <TD className="tabular text-right text-zinc-300">{s.queueSize ?? '—'}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact icon={<Sparkles />} title="No model servers yet" description="Add vLLM, TGI or Triton /metrics endpoints under Settings." />
          )}
        </SectionCard>
        <SectionCard
          title="Training jobs"
          description="GPUs grouped by the job tag or label; stragglers run well below the job median."
          icon={<Activity />}
          actions={
            <ButtonLink to="/gpu/jobs" variant="ghost" size="xs">
              Jobs <ArrowRight className="size-3" />
            </ButtonLink>
          }
        >
          <div className="grid grid-cols-2 gap-3">
            <MiniStat label="Running jobs" value={o.jobs} />
            <MiniStat label="Straggling GPUs" value={o.stragglers} tone={o.stragglers ? 'text-amber-300' : undefined} />
            <MiniStat label="Power draw" value={o.powerW >= 10_000 ? `${(o.powerW / 1000).toFixed(1)} kW` : `${Math.round(o.powerW)} W`} />
            <MiniStat label="Sources" value={`${o.sources.dcgm} DCGM · ${o.sources.nvidiaSmi} smi`} />
          </div>
        </SectionCard>
      </div>

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
        <SectionCard title="Top pods" description="Pods holding the most GPUs." icon={<Flame />} bodyClassName="">
          {o.topPods.length ? (
            <Table>
              <THead>
                <TH>Pod</TH>
                <TH className="text-right">GPUs</TH>
                <TH>Utilization</TH>
                <TH className="text-right">Memory</TH>
              </THead>
              <tbody>
                {o.topPods.slice(0, 8).map((p) => (
                  <TR key={`${p.namespace}/${p.pod}`}>
                    <TD>
                      <Placement d={{ pod: p.pod, namespace: p.namespace, workload: null, allocated: true }} />
                    </TD>
                    <TD className="tabular text-right text-zinc-300">{p.gpus}</TD>
                    <TD>
                      <UtilBar value={p.avgUtil} />
                    </TD>
                    <TD className="tabular text-right text-zinc-300">{formatBytes(p.memUsedBytes)}</TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact title="No pods" description="Pods appear when DCGM pod labels or tags attribute the GPUs." />
          )}
        </SectionCard>
        <SectionCard title="Memory pressure" description="GPUs closest to running out of memory." icon={<Gauge />} bodyClassName="">
          {o.memoryPressure.length ? (
            <DeviceMiniTable devices={o.memoryPressure.slice(0, 8)} kind="memory" />
          ) : (
            <EmptyState compact title="No memory data" />
          )}
        </SectionCard>
      </div>
    </div>
  );
}

function MiniStat({ label, value, tone }: { label: string; value: ReactNode; tone?: string }) {
  return (
    <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/40 px-3 py-2.5">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={clsx('tabular mt-1 truncate text-lg font-semibold', tone ?? 'text-zinc-100')}>{value}</div>
    </div>
  );
}

function HeatmapCard() {
  const map = useGpuHeatmap({ range: '6h', metric: 'util', limit: 64 });
  return (
    <SectionCard
      title="GPU utilization, last 6 hours"
      description="Each row is a GPU; dark cells are idle. Click a row to open the GPU."
      icon={<Activity />}
      actions={
        <ButtonLink to="/gpu/fleet" variant="ghost" size="xs">
          Fleet heatmap <ArrowRight className="size-3" />
        </ButtonLink>
      }
    >
      {map.isLoading ? <LoadingState /> : map.error ? <ErrorState error={map.error} /> : map.data ? <Heatmap map={map.data} rowHeight={9} maxRows={48} /> : null}
    </SectionCard>
  );
}

function IdleGpus({ o }: { o: GpuOverview }) {
  const idle = o.allocatedIdle.filter((d) => d.idle);
  const list = idle.length ? idle : o.allocatedIdle;
  return (
    <SectionCard
      title="Allocated but idle"
      description="GPUs held by a pod that barely use them, lowest utilization first."
      icon={<PiggyBank />}
      bodyClassName=""
      actions={idle.length > 0 && <Badge tone="amber">{money(idle.reduce((s, d) => s + (d.hourlyPrice ?? 0), 0) * 24, o.cost.currency, { compact: true })}/day</Badge>}
    >
      {list.length ? <DeviceMiniTable devices={list.slice(0, 8)} kind="idle" /> : <EmptyState compact icon={<PiggyBank />} title="No allocated GPUs" />}
    </SectionCard>
  );
}

function DeviceMiniTable({ devices, kind }: { devices: GpuOverview['allocatedIdle']; kind: 'idle' | 'memory' }) {
  const navigate = useNavigate();
  return (
    <Table>
      <THead>
        <TH>GPU · pod</TH>
        <TH>{kind === 'idle' ? 'Utilization' : 'Memory'}</TH>
        {kind === 'idle' && <TH className="text-right">Cost/h</TH>}
      </THead>
      <tbody>
        {devices.map((d) => (
          <TR key={d.uuid} onClick={() => navigate(deviceHref(d.uuid))}>
            <TD className="max-w-64 sm:w-full sm:max-w-0">
              <div className="truncate" title={`${d.host} · ${gpuName(d)} · ${d.modelLabel}`}>
                <span className="text-zinc-100">{d.host}</span>
                <span className="text-zinc-500">
                  {' '}
                  · {gpuName(d)} · {d.modelLabel}
                </span>
              </div>
              <div className="truncate text-xs">
                <Placement d={d} />
              </div>
            </TD>
            <TD className="whitespace-nowrap">{kind === 'idle' ? <UtilBar value={d.state.util} idleBelow={10} /> : <MemBar used={d.state.memUsedBytes} total={d.state.memTotalBytes ?? d.memoryTotalBytes} />}</TD>
            {kind === 'idle' && <TD className="tabular text-right whitespace-nowrap text-zinc-300">{money(d.hourlyPrice)}</TD>}
          </TR>
        ))}
      </tbody>
    </Table>
  );
}

function GroupTable({ title, description, rows, currency, link }: { title: string; description: string; rows: GpuGroupRow[]; currency: string; link: (key: string) => string }) {
  return (
    <SectionCard title={title} description={description} bodyClassName="">
      {rows.length ? (
        <Table>
          <THead>
            <TH>{title.replace('By ', '').replace(/^./, (c) => c.toUpperCase())}</TH>
            <TH className="text-right" title="Allocated / total">
              GPUs
            </TH>
            <TH>Utilization</TH>
            <TH className="text-right">Memory</TH>
            <TH className="text-right">Cost/h</TH>
          </THead>
          <tbody>
            {rows.slice(0, 10).map((r) => (
              <TR key={r.key}>
                <TD className="max-w-56 sm:w-full sm:max-w-0">
                  <Link to={link(r.key)} className="block truncate text-zinc-100 hover:text-accent-200" title={r.key}>
                    {r.key || '—'}
                  </Link>
                  {r.issues > 0 && <span className="text-[11px] text-rose-300">{pluralize(r.issues, 'issue')}</span>}
                </TD>
                <TD className="tabular text-right whitespace-nowrap text-zinc-300">
                  {r.allocated}/{r.gpus}
                  {r.idle > 0 && <div className="text-[11px] text-amber-300">{r.idle} idle</div>}
                </TD>
                <TD className="whitespace-nowrap">
                  <UtilBar value={r.avgUtil} />
                </TD>
                <TD className="tabular text-right text-xs whitespace-nowrap text-zinc-400">
                  {formatBytes(r.memUsedBytes)} / {formatBytes(r.memTotalBytes)}
                </TD>
                <TD className="tabular text-right whitespace-nowrap text-zinc-200">{money(r.hourlyCost, currency)}</TD>
              </TR>
            ))}
          </tbody>
        </Table>
      ) : (
        <EmptyState compact title="Nothing to group yet" />
      )}
    </SectionCard>
  );
}
