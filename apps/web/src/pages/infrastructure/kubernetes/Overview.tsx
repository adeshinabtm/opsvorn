import { clsx } from 'clsx';
import { EllipsisVertical, Hexagon, History, ShipWheel, Siren, Trash2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { hostUrl, k8sExplorerUrl, severityRank, type K8sClusterSummary, type K8sObject, type K8sProblem, type K8sSeverity } from '@shared/kubernetes';
import { ErrorState, LoadingState, RelativeTime, SectionCard } from '../../../components/data';
import { SegmentedControl } from '../../../components/form';
import { Menu } from '../../../components/overlay';
import { SEVERITY_META, SeverityBadge } from '../../../components/status';
import { Badge, Button, Card } from '../../../components/ui';
import { useCan } from '../../../lib/auth';
import { confirmDialog } from '../../../lib/confirm';
import { pluralize } from '../../../lib/format';
import { useDocumentTitle } from '../../../lib/hooks';
import { useDeleteCluster, useK8sClusters, useK8sObjects, useK8sProblems } from './api';
import { ClusterSelect, K8sEmptyState, K8sHeader, ObjectLink, providerLabel, ResourceBar, SOURCE_LABELS, StatusBadge, useClusterParam } from './parts';

function Fact({ label, value, sub, tone, to }: { label: string; value: string; sub?: string; tone?: 'rose' | 'amber'; to?: string }) {
  const body = (
    <>
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={clsx('tabular mt-0.5 text-lg font-semibold', tone === 'rose' ? 'text-rose-300' : tone === 'amber' ? 'text-amber-300' : 'text-zinc-100')}>{value}</div>
      {sub && <div className="tabular truncate text-[11px] text-zinc-500">{sub}</div>}
    </>
  );
  return to ? (
    <Link to={to} className="min-w-0 rounded-md px-2 py-1.5 transition-colors hover:bg-zinc-800/50">
      {body}
    </Link>
  ) : (
    <div className="min-w-0 px-2 py-1.5">{body}</div>
  );
}

function ProblemPills({ problems, cluster }: { problems: K8sClusterSummary['problems']; cluster: string }) {
  const shown = (['critical', 'high', 'warning'] as const).filter((s) => problems[s] > 0);
  if (!shown.length) return <Badge tone="emerald">No problems</Badge>;
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((s) => (
        <a key={s} href={`#problems-${cluster}`} className="contents">
          <Badge tone={SEVERITY_META[s].tone}>
            {problems[s]} {SEVERITY_META[s].label.toLowerCase()}
          </Badge>
        </a>
      ))}
    </span>
  );
}

/** `wide` lays the facts and the CPU/memory bars side by side, for the one-cluster view. */
function ClusterCard({ cluster, wide = false }: { cluster: K8sClusterSummary; wide?: boolean }) {
  const isAdmin = useCan('admin');
  const remove = useDeleteCluster();
  const provider = providerLabel(cluster);
  const workloads = cluster.workloads.deployments + cluster.workloads.statefulsets + cluster.workloads.daemonsets;
  const onlyMetrics = cluster.sources.length === 1 && cluster.sources[0] === 'metrics';
  const explore = (resource: Parameters<typeof k8sExplorerUrl>[0], extra: Record<string, string> = {}) => k8sExplorerUrl(resource, { cluster: cluster.name, ...extra });
  const onDelete = async () => {
    const ok = await confirmDialog({
      title: `Remove cluster ${cluster.name}?`,
      message: 'Its objects leave the inventory; logs, metrics and traces are kept. If its collectors keep sending, the cluster comes back.',
      confirmLabel: 'Remove cluster',
      danger: true,
    });
    if (ok) remove.mutate(cluster.name);
  };
  return (
    <Card className="flex min-w-0 flex-col p-4">
      <div className="flex flex-wrap items-start gap-2.5 sm:flex-nowrap">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-accent-300">
          <ShipWheel className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Link to={explore('Pod')} className="truncate text-sm font-semibold text-zinc-50 hover:text-accent-200">
              {cluster.name}
            </Link>
            {provider && <Badge tone="sky">{provider}</Badge>}
            {cluster.version && <Badge>{cluster.version}</Badge>}
            {cluster.stale && (
              <Badge tone="amber" title="No data from this cluster for more than 10 minutes">
                Stale
              </Badge>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
            {cluster.sources.map((s) => (
              <span key={s} title={SOURCE_LABELS[s].hint}>
                {SOURCE_LABELS[s].label}
              </span>
            ))}
            {cluster.schemes.length > 0 && <span>· {cluster.schemes.map((s) => (s === 'otel' ? 'OpenTelemetry' : 'Datadog')).join(' + ')} metrics</span>}
            <span>
              · data <RelativeTime value={cluster.lastSeenAt} />
            </span>
          </div>
        </div>
        {/* Below sm the pills get their own line under the name instead of squeezing it. */}
        <div className="order-last basis-full pl-[42px] sm:order-none sm:basis-auto sm:pl-0">
          <ProblemPills problems={cluster.problems} cluster={cluster.name} />
        </div>
        {isAdmin && (
          <Menu
            trigger={({ toggle }) => (
              <button type="button" aria-label={`More actions for ${cluster.name}`} className="focus-ring -mr-1 cursor-pointer rounded p-1 text-zinc-500 hover:text-zinc-200" onClick={toggle}>
                <EllipsisVertical className="size-4" />
              </button>
            )}
            items={[{ label: 'Remove cluster', icon: <Trash2 />, danger: true, onClick: () => void onDelete() }]}
          />
        )}
      </div>
      <div className={clsx(wide ? 'mt-3 grid grid-cols-1 items-center gap-x-8 gap-y-3 border-t border-zinc-800/70 pt-3 lg:grid-cols-2' : 'contents')}>
        <div className={clsx('grid grid-cols-3 gap-1', !wide && 'my-3 border-y border-zinc-800/70 py-1.5')}>
          <Fact
            label="Nodes ready"
            value={`${cluster.nodes.ready}/${cluster.nodes.total}`}
            sub={cluster.nodes.cordoned ? `${cluster.nodes.cordoned} cordoned` : cluster.nodes.ready === cluster.nodes.total ? 'all ready' : 'not ready'}
            tone={cluster.nodes.ready < cluster.nodes.total ? 'rose' : cluster.nodes.cordoned ? 'amber' : undefined}
            to={explore('Node')}
          />
          <Fact
            label="Pods running"
            value={String(cluster.pods.running)}
            sub={[cluster.pods.unready && `${cluster.pods.unready} not ready`, cluster.pods.pending && `${cluster.pods.pending} pending`, cluster.pods.failed && `${cluster.pods.failed} failed`].filter(Boolean).join(' · ') || `${cluster.pods.total} total`}
            tone={cluster.pods.failed ? 'rose' : cluster.pods.unready || cluster.pods.pending ? 'amber' : undefined}
            to={explore('Pod')}
          />
          <Fact label="Workloads" value={String(workloads)} sub={pluralize(cluster.namespaces, 'namespace')} to={explore('Deployment')} />
        </div>
        <div className="space-y-3">
          <ResourceBar resource="cpu" totals={cluster.cpu} />
          <ResourceBar resource="memory" totals={cluster.memory} />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-zinc-800/70 pt-2.5 text-[11px]">
        <Link to={explore('Pod')} className="text-zinc-400 hover:text-zinc-100">
          Pods
        </Link>
        <Link to={explore('Node')} className="text-zinc-400 hover:text-zinc-100">
          Nodes
        </Link>
        <Link to={explore('Deployment')} className="text-zinc-400 hover:text-zinc-100">
          Deployments
        </Link>
        <Link to={`/infrastructure/kubernetes/map?cluster=${encodeURIComponent(cluster.name)}`} className="inline-flex items-center gap-1 text-zinc-400 hover:text-zinc-100">
          <Hexagon className="size-3" /> Pod map
        </Link>
        {onlyMetrics && (
          <span className="ml-auto text-zinc-600" title="Install the Opsvorn chart (or add k8sobjects) for full object state">
            From metrics only
          </span>
        )}
        {!onlyMetrics && cluster.collectorVersion && <span className="ml-auto text-zinc-600">collector {cluster.collectorVersion}</span>}
        {cluster.dropped > 0 && <Badge tone="amber">{cluster.dropped} objects over the limit</Badge>}
      </div>
    </Card>
  );
}

type SeverityFilter = 'all' | K8sSeverity;
const PROBLEMS_SHOWN = 12;

export function ProblemRow({ problem: p, showCluster }: { problem: K8sProblem; showCluster?: boolean }) {
  return (
    <div className="flex gap-3 px-4 py-3" id={`problem-${p.id}`}>
      <span className={clsx('w-1 shrink-0 self-stretch rounded-full', SEVERITY_META[p.severity].bar)} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <SeverityBadge severity={p.severity} />
          <span className="min-w-0 text-[13px] font-medium break-words text-zinc-100">{p.title}</span>
          {/* Other types already put their count (replicas, failed pods, containers) in the title or the detail. */}
          {p.type === 'crashloop' && p.count !== null && p.count !== undefined && p.count > 1 && <Badge title="Restarts in total">×{p.count}</Badge>}
          {p.since && (
            <span className="ml-auto shrink-0 text-[11px] text-zinc-500">
              since <RelativeTime value={p.since} />
            </span>
          )}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-zinc-400">{p.detail}</p>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
          <ObjectLink cluster={p.cluster} object={p.object} showKind showNamespace />
          {p.container && <span className="text-zinc-500">container {p.container}</span>}
          {p.object.node && p.object.kind !== 'Node' && (
            <Link to={hostUrl(p.object.node)} className="text-zinc-500 hover:text-zinc-200">
              node {p.object.node}
            </Link>
          )}
          {showCluster && <span className="text-zinc-500">{p.cluster}</span>}
          {p.links.map((l) => (
            <Link key={l.url + l.label} to={l.url} className="text-accent-300 hover:text-accent-200">
              {l.label}
            </Link>
          ))}
        </div>
      </div>
    </div>
  );
}

function ProblemsCard({ cluster, multiCluster }: { cluster: string | null; multiCluster: boolean }) {
  const query = useK8sProblems(cluster);
  const [severity, setSeverity] = useState<SeverityFilter>('all');
  const [expanded, setExpanded] = useState(false);
  const all = useMemo(() => [...(query.data?.problems ?? [])].sort((a, b) => severityRank(a.severity) - severityRank(b.severity)), [query.data]);
  const counts = useMemo(() => {
    const c: Record<K8sSeverity, number> = { critical: 0, high: 0, warning: 0, info: 0 };
    for (const p of all) c[p.severity]++;
    return c;
  }, [all]);
  const list = severity === 'all' ? all : all.filter((p) => p.severity === severity);
  const shown = expanded ? list : list.slice(0, PROBLEMS_SHOWN);
  const filter = all.length > 0 && (
    <SegmentedControl<SeverityFilter>
      size="sm"
      value={severity}
      onChange={(v) => {
        setSeverity(v);
        setExpanded(false);
      }}
      options={[
        { value: 'all', label: 'All', count: all.length },
        ...(['critical', 'high', 'warning', 'info'] as const).filter((s) => counts[s] > 0).map((s) => ({ value: s, label: SEVERITY_META[s].label, count: counts[s] })),
      ]}
    />
  );
  return (
    <SectionCard
      title="Problems"
      description="What needs attention, most severe first"
      icon={<Siren />}
      bodyClassName=""
      actions={filter && <div className="hidden sm:block">{filter}</div>}
    >
      {/* The header has no room for the filter on phones; it scrolls sideways above the list instead. */}
      {filter && <div className="overflow-x-auto border-b border-zinc-800/60 px-4 py-2 sm:hidden">{filter}</div>}
      {query.error && !query.data ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <LoadingState label="Loading problems…" />
      ) : list.length === 0 ? (
        <div className="flex items-center gap-2 px-4 py-6 text-[13px] text-zinc-400">
          <span className="size-2 rounded-full bg-emerald-500" /> No problems detected{cluster ? ` in ${cluster}` : ''}. Pods are running, nodes are ready.
        </div>
      ) : (
        <div className="divide-y divide-zinc-800/60">
          {shown.map((p) => (
            <ProblemRow key={p.id} problem={p} showCluster={multiCluster && !cluster} />
          ))}
          {list.length > shown.length && (
            <div className="px-4 py-2.5">
              <Button size="sm" variant="ghost" onClick={() => setExpanded(true)}>
                Show all {list.length} problems
              </Button>
            </div>
          )}
        </div>
      )}
    </SectionCard>
  );
}

function terminationText(o: K8sObject): string {
  const t = o.summary.lastTermination;
  if (t?.reason) return `${t.reason}${t.exitCode !== null && t.exitCode !== undefined ? ` (exit ${t.exitCode})` : ''}`;
  if (o.summary.phase === 'Succeeded') return 'Completed';
  return o.status;
}

function TerminatedCard({ cluster, multiCluster }: { cluster: string | null; multiCluster: boolean }) {
  const query = useK8sObjects({ cluster, kinds: ['Pod'], deleted: 'only', sort: 'deleted', order: 'desc', limit: 12 });
  const items = query.data?.items ?? [];
  return (
    <SectionCard
      title="Recently terminated pods"
      description="Pods that went away in the last 24 hours"
      icon={<History />}
      bodyClassName=""
      actions={
        <Link to={k8sExplorerUrl('Pod', { cluster: cluster ?? undefined, deleted: 'only' })} className="text-[11px] text-zinc-500 hover:text-zinc-200">
          View all
        </Link>
      }
    >
      {query.error && !query.data ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <LoadingState />
      ) : items.length === 0 ? (
        <p className="px-4 py-6 text-[13px] text-zinc-500">No pods terminated in the last 24 hours.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/60">
          {items.map((o) => {
            const why = terminationText(o);
            return (
              <li key={o.id} className="flex items-center gap-3 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <ObjectLink cluster={o.cluster} object={o} showNamespace wrap className="max-w-full" />
                  <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-zinc-500">
                    {/* The badge already shows the status from sm up; only a termination reason adds to it. */}
                    <span className={clsx(o.summary.lastTermination?.reason === 'OOMKilled' || o.summary.phase === 'Failed' ? 'text-rose-300' : 'text-zinc-400', why === o.status && 'sm:hidden')}>{why}</span>
                    {o.restarts > 0 && <span>{o.restarts} restarts</span>}
                    {o.node && <span>on {o.node}</span>}
                    {multiCluster && !cluster && <span>{o.cluster}</span>}
                  </div>
                </div>
                {/* A wrapper, since Badge's own inline-flex would override a hidden class on it. */}
                <span className="hidden shrink-0 sm:flex">
                  <StatusBadge status={o.status} health={o.health} deleted />
                </span>
                <span className="shrink-0 text-[11px] text-zinc-500">
                  <RelativeTime value={o.deletedAt} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </SectionCard>
  );
}

export function Overview() {
  useDocumentTitle('Kubernetes');
  const clusters = useK8sClusters();
  const [cluster, setCluster] = useClusterParam();
  const list = clusters.data?.clusters ?? [];
  const shown = cluster ? list.filter((c) => c.name === cluster) : list;
  return (
    <K8sHeader view="overview" actions={list.length > 1 && <ClusterSelect clusters={list} value={cluster} onChange={setCluster} />}>
      {clusters.error && !clusters.data ? (
        <ErrorState error={clusters.error} onRetry={() => void clusters.refetch()} />
      ) : !clusters.data ? (
        <LoadingState label="Loading clusters…" />
      ) : list.length === 0 ? (
        <K8sEmptyState />
      ) : (
        <>
          <div className={clsx('grid grid-cols-1 gap-4', shown.length > 1 && 'lg:grid-cols-2 2xl:grid-cols-3')}>
            {shown.map((c) => (
              <ClusterCard key={c.name} cluster={c} wide={shown.length === 1} />
            ))}
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-5">
            <div className="min-w-0 xl:col-span-3">
              <ProblemsCard cluster={cluster} multiCluster={list.length > 1} />
            </div>
            <div className="min-w-0 xl:col-span-2">
              <TerminatedCard cluster={cluster} multiCluster={list.length > 1} />
            </div>
          </div>
        </>
      )}
    </K8sHeader>
  );
}
