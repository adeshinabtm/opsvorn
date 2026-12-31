// Shared building blocks of the Kubernetes views: health colors, kind icons, resource bars, the
// cluster picker, the section header and the empty state.
import { clsx } from 'clsx';
import {
  ArrowUpDown,
  BookOpen,
  Box,
  CalendarClock,
  Copy,
  Database,
  Folder,
  Globe,
  HardDrive,
  Hexagon,
  LayoutDashboard,
  LayoutGrid,
  Layers,
  List,
  Network,
  Play,
  Server,
  ServerCog,
  ShipWheel,
  TableProperties,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import {
  formatCores,
  formatK8sBytes,
  K8S_KIND_LABELS,
  k8sObjectUrl,
  type K8sClusterSummary,
  type K8sHealth,
  type K8sKind,
  type K8sObject,
  type K8sObjectRef,
  type K8sResourceTotals,
  type K8sSource,
} from '@shared/kubernetes';
import { CodeBlock, PageHeader, Tabs } from '../../../components/data';
import { Select } from '../../../components/form';
import { Badge, ButtonLink, Card, type BadgeTone } from '../../../components/ui';
import { useHostSummary } from '../api';
import { helmInstallCommand } from './install';

// ---------------------------------------------------------------- health

export const HEALTH_META: Record<K8sHealth, { label: string; tone: BadgeTone; dot: string; text: string; color: string }> = {
  critical: { label: 'Critical', tone: 'rose', dot: 'bg-rose-500', text: 'text-rose-300', color: '#f43f5e' },
  warning: { label: 'Warning', tone: 'amber', dot: 'bg-amber-400', text: 'text-amber-300', color: '#fbbf24' },
  ok: { label: 'Healthy', tone: 'emerald', dot: 'bg-emerald-500', text: 'text-emerald-300', color: '#10b981' },
  neutral: { label: 'Done', tone: 'neutral', dot: 'bg-zinc-500', text: 'text-zinc-400', color: '#71717a' },
};

export function HealthDot({ health, className }: { health: K8sHealth; className?: string }) {
  return <span className={clsx('inline-block size-2 shrink-0 rounded-full', HEALTH_META[health].dot, className)} aria-label={HEALTH_META[health].label} />;
}

/** kubectl-style status ("CrashLoopBackOff", "2/3", "Ready") colored by health. */
export function StatusBadge({ status, health, deleted, className }: { status: string; health: K8sHealth; deleted?: boolean; className?: string }) {
  return (
    <Badge tone={deleted ? 'neutral' : HEALTH_META[health].tone} className={clsx('max-w-56', className)} title={status}>
      <HealthDot health={deleted ? 'neutral' : health} className="size-1.5" />
      {/* Badge sets leading-none; truncate would clip descenders (the "g" of "Running") without a taller line. */}
      <span className="truncate leading-normal">{deleted ? `${status} (gone)` : status}</span>
    </Badge>
  );
}

// ---------------------------------------------------------------- kinds

const KIND_ICONS: Record<K8sKind, typeof Box> = {
  Node: Server,
  Namespace: Folder,
  Pod: Box,
  Deployment: Layers,
  ReplicaSet: Copy,
  StatefulSet: Database,
  DaemonSet: LayoutGrid,
  Job: Play,
  CronJob: CalendarClock,
  Service: Network,
  Ingress: Globe,
  PersistentVolumeClaim: HardDrive,
  HorizontalPodAutoscaler: ArrowUpDown,
};

export function KindIcon({ kind, className }: { kind: K8sKind | string; className?: string }) {
  const Icon = KIND_ICONS[kind as K8sKind] ?? Box;
  return <Icon className={clsx('shrink-0', className)} aria-hidden />;
}

export const kindLabel = (kind: string) => K8S_KIND_LABELS[kind as K8sKind]?.one ?? kind;

/** Link to an object's page, with its kind icon. */
export function ObjectLink({
  cluster,
  object,
  showKind,
  showNamespace,
  wrap,
  className,
}: {
  cluster: string;
  object: Pick<K8sObjectRef, 'kind' | 'namespace' | 'name'>;
  showKind?: boolean;
  showNamespace?: boolean;
  /** Wrap long names instead of truncating them, where rows differ only in a pod's suffix. */
  wrap?: boolean;
  className?: string;
}) {
  return (
    <Link
      to={k8sObjectUrl({ cluster, kind: object.kind, namespace: object.namespace, name: object.name })}
      className={clsx('inline-flex min-w-0 gap-1.5 text-zinc-200 hover:text-accent-200', wrap ? 'items-start' : 'items-center', className)}
      title={`${object.kind} ${object.namespace ? `${object.namespace}/` : ''}${object.name}`}
    >
      <KindIcon kind={object.kind} className={clsx('size-3.5 text-zinc-500', wrap && 'mt-0.5')} />
      {showKind && <span className="shrink-0 text-zinc-500">{kindLabel(object.kind)}</span>}
      <span className={clsx('font-mono text-[12px]', wrap ? 'min-w-0 [overflow-wrap:anywhere]' : 'truncate')}>
        {showNamespace && object.namespace && <span className="text-zinc-500">{object.namespace}/</span>}
        {object.name}
      </span>
    </Link>
  );
}

export const SOURCE_LABELS: Record<K8sSource, { label: string; hint: string }> = {
  snapshot: { label: 'Objects', hint: 'Object state pulled from the Kubernetes API (k8sobjects)' },
  watch: { label: 'Events', hint: 'Watch events from the Kubernetes API' },
  metrics: { label: 'Metrics', hint: 'Derived from kube-state / kubelet metrics only' },
};

const PROVIDERS: Record<string, string> = { aws: 'AWS', gcp: 'Google Cloud', azure: 'Azure', 'on-prem': 'On-prem' };
const DISTRIBUTIONS: Record<string, string> = { eks: 'EKS', gke: 'GKE', aks: 'AKS', openshift: 'OpenShift', k3s: 'k3s', kind: 'kind', minikube: 'minikube', rke2: 'RKE2' };

export function providerLabel(c: Pick<K8sClusterSummary, 'provider' | 'distribution'>): string | null {
  if (c.distribution) return DISTRIBUTIONS[c.distribution] ?? c.distribution;
  if (c.provider) return PROVIDERS[c.provider] ?? c.provider;
  return null;
}

// ---------------------------------------------------------------- resource bars

export type ResourceKind = 'cpu' | 'memory';
export const formatResource = (v: number | null | undefined, r: ResourceKind) => (r === 'cpu' ? formatCores(v) : formatK8sBytes(v));

/** Color of a "percent of limit" value. */
export function pctTone(pct: number | null | undefined): string {
  if (pct === null || pct === undefined) return 'bg-zinc-600';
  if (pct >= 90) return 'bg-rose-500';
  if (pct >= 75) return 'bg-amber-400';
  return 'bg-emerald-500';
}

/**
 * Usage against requests, limits and allocatable capacity. The track is the allocatable capacity
 * (or the largest value when it is unknown); requests are a hatched band, usage a solid bar and
 * limits a tick.
 */
export function ResourceBar({ resource, totals, className }: { resource: ResourceKind; totals: K8sResourceTotals; className?: string }) {
  const { usage, requests, limits, allocatable } = totals;
  const scale = Math.max(allocatable, requests, usage ?? 0, 1e-9);
  const pct = (v: number) => `${Math.min(100, (v / scale) * 100).toFixed(2)}%`;
  const usedPct = usage !== null && allocatable > 0 ? (usage / allocatable) * 100 : null;
  const reqPct = allocatable > 0 ? (requests / allocatable) * 100 : null;
  const fmt = (v: number | null) => formatResource(v, resource);
  const label = resource === 'cpu' ? 'CPU' : 'Memory';
  return (
    <div className={clsx('min-w-0', className)}>
      <div className="mb-1 flex items-baseline justify-between gap-2 text-[11px]">
        <span className="font-medium text-zinc-400">{label}</span>
        <span className="tabular truncate text-zinc-500">
          <span className="text-zinc-200">{fmt(usage)}</span> used · <span className="text-zinc-300">{fmt(requests)}</span> requested
          {allocatable > 0 && <> · {fmt(allocatable)} allocatable</>}
        </span>
      </div>
      <div
        className="relative h-2.5 overflow-hidden rounded-full bg-zinc-800"
        role="img"
        aria-label={`${label}: ${fmt(usage)} used, ${fmt(requests)} requested, ${fmt(limits)} limits, ${fmt(allocatable)} allocatable`}
      >
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-sky-400/25"
          style={{ width: pct(requests), backgroundImage: 'repeating-linear-gradient(135deg, rgba(56,189,248,0.35) 0 3px, transparent 3px 6px)' }}
        />
        {usage !== null && <div className={clsx('absolute inset-y-0 left-0 rounded-full', pctTone(usedPct))} style={{ width: pct(usage) }} />}
        {limits > 0 && limits <= scale && <div className="absolute inset-y-0 w-0.5 bg-zinc-100/70" style={{ left: pct(limits) }} title={`Limits: ${fmt(limits)}`} />}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-zinc-600">
        <span className="tabular">{usedPct !== null ? `${Math.round(usedPct)}% used` : 'no usage metrics'}</span>
        <span className="tabular">
          {reqPct !== null ? `${Math.round(reqPct)}% requested` : ''}
          {limits > 0 && allocatable > 0 ? ` · ${Math.round((limits / allocatable) * 100)}% limits` : ''}
        </span>
      </div>
    </div>
  );
}

/** Small bar for "memory vs limit" (or usage vs allocatable) in table cells. */
export function MiniPctBar({ pct, className, title }: { pct: number | null | undefined; className?: string; title?: string }) {
  return (
    <span className={clsx('relative inline-block h-1.5 w-14 overflow-hidden rounded-full bg-zinc-800', className)} title={title}>
      {pct !== null && pct !== undefined && <span className={clsx('absolute inset-y-0 left-0 rounded-full', pctTone(pct))} style={{ width: `${Math.min(100, Math.max(2, pct))}%` }} />}
    </span>
  );
}

/**
 * CPU or memory cell: usage, and against the limit (memory) or the request (CPU).
 * `compact` stacks the bar under the value for narrow tables.
 */
export function UsageCell({ object, resource, compact = false }: { object: K8sObject; resource: ResourceKind; compact?: boolean }) {
  const u = object.usage;
  const value = resource === 'cpu' ? (u?.cpu ?? null) : (u?.memory ?? null);
  let pct: number | null;
  let title: string | undefined;
  let bar: boolean;
  if (object.kind === 'Node') {
    const alloc = resource === 'cpu' ? object.summary.allocatable?.cpu : object.summary.allocatable?.memory;
    pct = value !== null && alloc ? (value / alloc) * 100 : null;
    title = pct !== null ? `${Math.round(pct)}% of ${formatResource(alloc, resource)} allocatable` : undefined;
    bar = true;
  } else {
    const limit = resource === 'cpu' ? object.summary.limits?.cpu : object.summary.limits?.memory;
    const request = resource === 'cpu' ? object.summary.requests?.cpu : object.summary.requests?.memory;
    pct = resource === 'memory' ? (u?.memoryPctOfLimit ?? (value !== null && limit ? (value / limit) * 100 : null)) : value !== null && limit ? (value / limit) * 100 : null;
    title = [limit ? `limit ${formatResource(limit, resource)}` : 'no limit', request ? `request ${formatResource(request, resource)}` : null].filter(Boolean).join(' · ');
    bar = Boolean(limit);
  }
  const noLimit = value === null ? '' : 'no limit';
  if (compact) {
    return (
      <span className="inline-flex flex-col items-start gap-1" title={title}>
        <span className="tabular">{formatResource(value, resource)}</span>
        {bar ? <MiniPctBar pct={pct} className="w-12" /> : <span className="text-[10px] leading-none text-zinc-600">{noLimit}</span>}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-2" title={title}>
      <span className="tabular w-14 text-right">{formatResource(value, resource)}</span>
      {bar ? <MiniPctBar pct={pct} /> : <span className="w-14 text-[10px] text-zinc-600">{noLimit}</span>}
    </span>
  );
}

/** ip-10-0-1-23.ec2.internal → ip-10-0-1-23: the first label tells the nodes of a cluster apart. */
export function shortNodeName(name: string): string {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return name;
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

// ---------------------------------------------------------------- cluster picker and header

export function useClusterParam(): [string | null, (c: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const cluster = params.get('cluster') || null;
  const set = (c: string | null) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (c) next.set('cluster', c);
        else next.delete('cluster');
        next.delete('cursor');
        return next;
      },
      { replace: true },
    );
  return [cluster, set];
}

export function ClusterSelect({ clusters, value, onChange, className }: { clusters: K8sClusterSummary[]; value: string | null; onChange: (c: string | null) => void; className?: string }) {
  return (
    <Select
      aria-label="Cluster"
      inputSize="sm"
      className={clsx('w-44', className)}
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      placeholder="All clusters"
      options={clusters.map((c) => ({ value: c.name, label: c.name }))}
    />
  );
}

export type K8sView = 'overview' | 'explore' | 'map';

/** The Infrastructure page header and tabs, with Kubernetes selected, and the Kubernetes sub-views. */
export function K8sHeader({ view, actions, children }: { view: K8sView; actions?: ReactNode; children?: ReactNode }) {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const hosts = useHostSummary();
  const cluster = params.get('cluster');
  const keep = cluster ? `?${new URLSearchParams({ cluster })}` : '';
  const views: Array<{ value: K8sView; label: string; icon: ReactNode; to: string }> = [
    { value: 'overview', label: 'Overview', icon: <LayoutDashboard />, to: `/infrastructure/kubernetes${keep}` },
    { value: 'explore', label: 'Explorer', icon: <TableProperties />, to: `/infrastructure/kubernetes/explore/pods${keep}` },
    { value: 'map', label: 'Pod map', icon: <Hexagon />, to: `/infrastructure/kubernetes/map${keep}` },
  ];
  return (
    <>
      <PageHeader
        icon={<ServerCog />}
        title="Infrastructure"
        description="Kubernetes clusters, nodes, workloads and pods, with what is broken first."
        actions={
          <ButtonLink to="/data-sources?source=kubernetes-helm" size="sm" icon={<BookOpen />}>
            Install on a cluster
          </ButtonLink>
        }
      />
      <Tabs<'hosts' | 'map' | 'kubernetes'>
        className="mb-4"
        value="kubernetes"
        onChange={(t) => navigate(t === 'kubernetes' ? '/infrastructure/kubernetes' : t === 'map' ? '/infrastructure/map' : '/infrastructure')}
        tabs={[
          { value: 'hosts', label: 'Hosts', icon: <List className="size-3.5" />, count: hosts.data?.total },
          { value: 'map', label: 'Host map', icon: <Hexagon className="size-3.5" /> },
          { value: 'kubernetes', label: 'Kubernetes', icon: <ShipWheel className="size-3.5" /> },
        ]}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <nav className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950/60 p-0.5" aria-label="Kubernetes views">
          {views.map((v) => (
            <Link
              key={v.value}
              to={v.to}
              aria-current={view === v.value ? 'page' : undefined}
              className={clsx(
                'focus-ring inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors [&_svg]:size-3.5',
                view === v.value ? 'bg-zinc-800 text-zinc-100 shadow-sm shadow-black/40' : 'text-zinc-500 hover:text-zinc-200',
              )}
            >
              {v.icon}
              {v.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>
      </div>
      {children}
    </>
  );
}

// ---------------------------------------------------------------- empty state

export function K8sEmptyState() {
  const base = typeof window === 'undefined' ? 'https://opsvorn.example.com' : window.location.origin;
  return (
    <Card className="overflow-hidden">
      <div className="grid grid-cols-1 gap-8 p-6 lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.3fr)] lg:p-8">
        <div>
          <div className="mb-4 flex size-11 items-center justify-center rounded-xl border border-zinc-700/70 bg-gradient-to-b from-zinc-800 to-zinc-900 text-accent-300 shadow-lg shadow-black/40">
            <ShipWheel className="size-5" />
          </div>
          <h2 className="text-lg font-semibold text-zinc-50">No Kubernetes clusters yet</h2>
          <p className="mt-2 max-w-md text-[13px] leading-relaxed text-zinc-400">
            Install the Opsvorn collectors with one Helm command. Every node, workload, pod and container shows up here within a minute, problems first: crash
            loops, OOM kills, pending pods, failing image pulls and nodes that are not ready.
          </p>
          <ul className="mt-4 space-y-1.5 text-xs text-zinc-500">
            <li>• Logs, traces and metrics are tagged with pod, namespace, workload and node</li>
            <li>• Kubernetes events land in the Log Explorer; rollouts and scaling in the change timeline</li>
            <li>• Already run an OpenTelemetry Collector or a compatible agent? Point it at Opsvorn instead</li>
          </ul>
          <div className="mt-5 flex flex-wrap gap-2">
            <ButtonLink to="/data-sources?source=kubernetes-helm" size="sm" variant="primary" icon={<BookOpen />}>
              Open the Helm guide
            </ButtonLink>
            <ButtonLink to="/data-sources?source=kubernetes-otel-collector" size="sm">
              Existing collector
            </ButtonLink>
            <ButtonLink to="/data-sources?source=kubernetes-datadog-agent" size="sm">
              Datadog Agent
            </ButtonLink>
          </div>
        </div>
        <div className="min-w-0">
          <p className="mb-2 text-xs font-medium text-zinc-400">Install with Helm (create an ingest key under Data sources → Ingest keys)</p>
          <CodeBlock code={helmInstallCommand({ base, key: '<YOUR_INGEST_KEY>' })} />
        </div>
      </div>
    </Card>
  );
}
