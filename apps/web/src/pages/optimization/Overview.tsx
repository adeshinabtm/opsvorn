import { clsx } from 'clsx';
import { Boxes, Database, GitPullRequestArrow, ListFilter, ShieldAlert, TrendingDown } from 'lucide-react';
import { Link } from 'react-router';
import { displayCpu, displayMemory, type OptOverview, type OptRun } from '@shared/optimization';
import { EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Stat, Table, TD, TH, THead, TR } from '../../components/data';
import { ButtonLink, Card } from '../../components/ui';
import { pluralize } from '../../lib/format';
import { useDocumentTitle } from '../../lib/hooks';
import { useOptOverview } from './api';
import { ActionBadge, OptNav, PackingBar, pct, perMonth, ResourceChange, RiskBadge, RunNowButton, Savings, SmallLink, podTotal, WorkloadName } from './parts';

export default function Overview() {
  useDocumentTitle('Resource optimization');
  const overview = useOptOverview();
  const data = overview.data;
  return (
    <>
      <PageHeader
        icon={<TrendingDown />}
        title="Resource optimization"
        description="Right-size Kubernetes workloads from their real CPU and memory use, find idle workloads and nodes, and ship the change as a patch, Helm values or a pull request that Opsvorn verifies afterwards."
        meta={data?.lastRun ? <RunMeta run={data.lastRun} data={data} /> : undefined}
        actions={
          <>
            <ButtonLink to="/optimization/workloads" icon={<ListFilter />}>
              All workloads
            </ButtonLink>
            <RunNowButton variant="primary" />
          </>
        }
      />
      <OptNav />
      {data ? (
        data.lastRun ? (
          <OverviewBody data={data} />
        ) : (
          <Card>
            <NoAnalysis />
          </Card>
        )
      ) : overview.error ? (
        <ErrorState error={overview.error} onRetry={() => void overview.refetch()} />
      ) : (
        <LoadingState />
      )}
    </>
  );
}

function RunMeta({ run, data }: { run: OptRun; data: OptOverview }) {
  return (
    <>
      <span>
        Last analysis <RelativeTime value={run.finishedAt ?? run.startedAt} />
      </span>
      <span className="text-zinc-700">·</span>
      <span>
        {pluralize(data.workloads, 'workload')} over {pluralize(run.windowDays, 'day')}
      </span>
      {data.clusters.length > 0 && (
        <>
          <span className="text-zinc-700">·</span>
          <span>{data.clusters.join(', ')}</span>
        </>
      )}
      {run.status === 'failed' && <span className="text-rose-400">The last run failed: {run.error}</span>}
    </>
  );
}

export function NoAnalysis() {
  return (
    <EmptyState
      icon={<TrendingDown />}
      title="No analysis yet"
      description="Opsvorn sizes workloads from container CPU and memory metrics (the OpenTelemetry kubeletstats and k8s_cluster receivers, or Prometheus cAdvisor and kube-state-metrics) and from workload specs, which come from the Kubernetes integration or an uploaded manifest snapshot."
      action={
        <>
          <RunNowButton variant="primary" />
          <ButtonLink to="/optimization/data" icon={<Database />}>
            Data sources
          </ButtonLink>
        </>
      }
    />
  );
}

function OverviewBody({ data }: { data: OptOverview }) {
  const c = data.currency;
  const eff = data.efficiency;
  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat
          label="Potential savings"
          value={perMonth(data.potentialSavings, c)}
          sub={`${pluralize(data.overProvisioned, 'over-provisioned workload')}${data.idle ? `, ${data.idle} idle` : ''}`}
          tone={data.potentialSavings > 0 ? 'emerald' : 'neutral'}
          to="/optimization/workloads?action=downsize,idle"
        />
        <Stat
          label="Request efficiency"
          value={pct(eff)}
          sub={<span title="Share of requested CPU and memory that is used, weighted by what each resource costs">of requested CPU and memory is used</span>}
          tone={eff === null ? 'neutral' : eff >= 0.6 ? 'emerald' : eff >= 0.35 ? 'amber' : 'rose'}
        />
        <Stat
          label="Under-provisioned"
          value={data.underProvisioned}
          sub={data.underProvisioned ? `${data.highRisk} high risk · +${perMonth(data.addedCost, c)} to fix` : 'Nothing is short of CPU or memory'}
          tone={data.highRisk ? 'rose' : data.underProvisioned ? 'amber' : 'neutral'}
          to="/optimization/workloads?action=upsize,resize"
        />
        <Stat
          label="Idle nodes"
          value={data.idleNodes}
          sub={data.nodeSavings > 0 ? `${perMonth(data.nodeSavings, c)} by consolidating pools` : 'Pools are well packed'}
          tone={data.idleNodes ? 'amber' : 'neutral'}
          to="/optimization/nodes"
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <SectionCard
          className="lg:col-span-2"
          title="Biggest savings"
          description="Open recommendations, largest monthly saving first"
          actions={<SmallLink to="/optimization/workloads">All workloads</SmallLink>}
          bodyClassName="p-0"
        >
          {data.top.length ? (
            <Table>
              <THead>
                <TH>Workload</TH>
                <TH>Action</TH>
                <TH>CPU request</TH>
                <TH>Memory request</TH>
                <TH priority={3}>Risk</TH>
                <TH className="text-right">Saving</TH>
              </THead>
              <tbody>
                {data.top.slice(0, 8).map((w) => {
                  const now = podTotal(w.containers, 'current');
                  const next = podTotal(w.containers, 'recommended');
                  return (
                    <TR key={w.id}>
                      <TD className="max-w-56">
                        <WorkloadName w={w} />
                      </TD>
                      <TD>
                        <ActionBadge action={w.action} />
                      </TD>
                      <TD>
                        <ResourceChange kind="cpu" before={now.cpu} after={next.cpu} compact />
                      </TD>
                      <TD>
                        <ResourceChange kind="memory" before={now.memory} after={next.memory} compact />
                      </TD>
                      <TD priority={3}>
                        <RiskBadge risk={w.risk} reasons={w.riskReasons} />
                      </TD>
                      <TD className="text-right">
                        <Savings value={w.cost.savings} currency={c} />
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
          ) : (
            <EmptyState compact title="Nothing to save" description="Every analysed workload requests about what it uses." />
          )}
        </SectionCard>

        <SectionCard title="Needs attention" description="Workloads short of memory or CPU" icon={<ShieldAlert />}>
          {data.atRisk.length ? (
            <ul className="-my-1 divide-y divide-zinc-800/60">
              {data.atRisk.slice(0, 6).map((w) => (
                <li key={w.id} className="py-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <WorkloadName w={w} />
                    <div className="flex shrink-0 gap-1">
                      <ActionBadge action={w.action} />
                      <RiskBadge risk={w.risk} reasons={w.riskReasons} />
                    </div>
                  </div>
                  {w.riskReasons[0] && <p className="mt-1 text-xs leading-relaxed text-zinc-400">{w.riskReasons[0]}</p>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-zinc-500">No OOM kills, CPU throttling or crash loops tied to undersized requests.</p>
          )}
        </SectionCard>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <SectionCard title="Requests now and after" description="Sum over analysed workloads, all replicas">
          <div className="space-y-4">
            <Compare label="CPU" now={data.requested.cpu} next={data.recommended.cpu} format={displayCpu} />
            <Compare label="Memory" now={data.requested.memory} next={data.recommended.memory} format={displayMemory} />
            <Compare label="Monthly cost" now={data.requested.monthly} next={data.recommended.monthly} format={(v) => perMonth(v, c)} />
          </div>
        </SectionCard>

        <SectionCard
          className="lg:col-span-2"
          title="Node pools"
          description="Requested (bar) and used (blue) share of allocatable capacity"
          actions={<SmallLink to="/optimization/nodes">Nodes</SmallLink>}
          icon={<Boxes />}
        >
          {data.pools.length ? (
            <ul className="-my-1 divide-y divide-zinc-800/60">
              {data.pools.map((p) => (
                <li key={`${p.cluster}/${p.pool}`} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_auto] items-center gap-4 py-2.5">
                  <div className="min-w-0">
                    <Link to={`/optimization/nodes?cluster=${encodeURIComponent(p.cluster)}&pool=${encodeURIComponent(p.pool)}`} className="truncate font-medium text-zinc-100 hover:text-accent-200">
                      {p.pool}
                    </Link>
                    <div className="truncate text-[11px] text-zinc-500">
                      {p.cluster} · {pluralize(p.nodes, 'node')} · {p.instanceTypes.join(', ') || 'unknown type'}
                    </div>
                  </div>
                  <div>
                    <PackingBar requested={p.packing} used={p.utilization} />
                    <div className="mt-1 flex justify-between text-[11px] text-zinc-500">
                      <span>
                        {pct(p.packing)} packed · {pct(p.utilization)} used
                      </span>
                      {p.idleNodes > 0 && <span className="text-violet-300">{pluralize(p.idleNodes, 'idle node')}</span>}
                    </div>
                  </div>
                  <div className="text-right">
                    <Savings value={p.savings} currency={c} />
                    <div className="tabular text-[11px] text-zinc-500">of {perMonth(p.monthlyCost, c)}</div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-zinc-500">No node metrics yet. Pools show up once node CPU and memory are reported.</p>
          )}
        </SectionCard>
      </div>

      <SectionCard
        title="Applied changes"
        description={`Each change is watched for regressions after it ships; a regression pages on-call`}
        icon={<GitPullRequestArrow />}
        actions={<SmallLink to="/optimization/changes">All changes</SmallLink>}
      >
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          <MiniStat label="Applied" value={data.changes.applied} to="/optimization/changes?status=applied" />
          <MiniStat label="Watching" value={data.changes.watching} tone="text-sky-300" to="/optimization/changes?verify=watching" />
          <MiniStat label="Verified" value={data.changes.ok} tone="text-emerald-300" to="/optimization/changes?verify=ok" />
          <MiniStat label="Regressed" value={data.changes.regressed} tone={data.changes.regressed ? 'text-rose-300' : undefined} to="/optimization/changes?verify=regressed" />
          <MiniStat label="Saving per month" value={perMonth(data.changes.savings, c)} tone="text-emerald-300" />
        </div>
      </SectionCard>
    </div>
  );
}

function Compare({ label, now, next, format }: { label: string; now: number; next: number; format: (v: number) => string }) {
  const max = Math.max(now, next) || 1;
  const down = next < now;
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between text-xs">
        <span className="font-medium text-zinc-300">{label}</span>
        <span className={clsx('tabular', down ? 'text-emerald-300' : next > now ? 'text-amber-300' : 'text-zinc-500')}>
          {now ? `${down ? '−' : '+'}${Math.abs(Math.round(((next - now) / now) * 100))}%` : '—'}
        </span>
      </div>
      <div className="space-y-1">
        <Bar width={now / max} className="bg-zinc-500/60" label={`Now ${format(now)}`} />
        <Bar width={next / max} className={down ? 'bg-emerald-500/60' : 'bg-amber-500/60'} label={`After ${format(next)}`} />
      </div>
    </div>
  );
}

function Bar({ width, className, label }: { width: number; className: string; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-zinc-800">
        <div className={clsx('h-full rounded-full', className)} style={{ width: `${Math.max(1, width * 100)}%` }} />
      </div>
      <span className="tabular w-28 shrink-0 text-right text-[11px] text-zinc-400">{label}</span>
    </div>
  );
}

function MiniStat({ label, value, tone, to }: { label: string; value: number | string; tone?: string; to?: string }) {
  const body = (
    <>
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={clsx('tabular mt-0.5 text-lg font-semibold', tone ?? 'text-zinc-100')}>{value}</div>
    </>
  );
  return to ? (
    <Link to={to} className="rounded-lg px-1 transition-colors hover:bg-zinc-800/30">
      {body}
    </Link>
  ) : (
    <div className="px-1">{body}</div>
  );
}
