import { clsx } from 'clsx';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, SearchX, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  formatAge,
  formatCores,
  formatK8sBytes,
  hostUrl,
  K8S_CLUSTER_SCOPED,
  K8S_KIND_LABELS,
  K8S_SORTS,
  k8sObjectUrl,
  parseK8sKind,
  shortImage,
  splitK8sStatuses,
  type K8sDeletedFilter,
  type K8sHealth,
  type K8sKind,
  type K8sNamespaceSummary,
  type K8sObject,
  type K8sSort,
} from '@shared/kubernetes';
import { EmptyState, ErrorState, LoadingState, Table, TD, TH, THead, TR } from '../../../components/data';
import { SearchInput, Select, Toggle } from '../../../components/form';
import { Badge, Button, Card } from '../../../components/ui';
import { formatNumber } from '../../../lib/format';
import { useDebounced, useDocumentTitle } from '../../../lib/hooks';
import NotFound from '../../NotFound';
import { useK8sClusters, useK8sNamespaces, useK8sObjects, type K8sListParams } from './api';
import { ClusterSelect, HEALTH_META, HealthDot, K8sEmptyState, K8sHeader, KindIcon, shortNodeName, StatusBadge, UsageCell, useClusterParam } from './parts';

const PAGE_SIZE = 100;

interface ExplorerTab {
  resource: string;
  label: string;
  kinds: K8sKind[];
}

const TABS: ExplorerTab[] = [
  { resource: 'pods', label: 'Pods', kinds: ['Pod'] },
  { resource: 'deployments', label: 'Deployments', kinds: ['Deployment'] },
  { resource: 'statefulsets', label: 'StatefulSets', kinds: ['StatefulSet'] },
  { resource: 'daemonsets', label: 'DaemonSets', kinds: ['DaemonSet'] },
  { resource: 'jobs', label: 'Jobs', kinds: ['CronJob', 'Job'] },
  { resource: 'nodes', label: 'Nodes', kinds: ['Node'] },
  { resource: 'services', label: 'Services', kinds: ['Service'] },
  { resource: 'namespaces', label: 'Namespaces', kinds: ['Namespace'] },
];

function resolveTab(resource: string): (ExplorerTab & { extra: boolean }) | null {
  const known = TABS.find((t) => t.resource === resource);
  if (known) return { ...known, extra: false };
  const kind = parseK8sKind(resource);
  if (!kind) return null;
  const tab = TABS.find((t) => t.kinds.length === 1 && t.kinds[0] === kind);
  if (tab) return { ...tab, extra: false };
  return { resource, label: K8S_KIND_LABELS[kind].many, kinds: [kind], extra: true };
}

/** Text-like columns sort ascending first, measurements and times descending (same as the API). */
const defaultOrder = (sort: K8sSort): 'asc' | 'desc' => (sort === 'restarts' || sort === 'cpu' || sort === 'memory' || sort === 'deleted' ? 'desc' : 'asc');

// ---------------------------------------------------------------- columns

interface Column {
  key: string;
  label: ReactNode;
  sort?: K8sSort;
  title?: string;
  className?: string;
  align?: 'right';
  render: (o: K8sObject) => ReactNode;
}

const dim = (v: ReactNode) => <span className="text-zinc-600">{v}</span>;
const num = (v: number | null | undefined) => (v === null || v === undefined ? dim('–') : <span className="tabular">{formatNumber(v)}</span>);

function NameCell({ o, showNamespace, showCluster, showKind }: { o: K8sObject; showNamespace: boolean; showCluster: boolean; showKind: boolean }) {
  return (
    <div className="flex min-w-0 flex-col">
      <Link
        to={k8sObjectUrl(o)}
        onClick={(e) => e.stopPropagation()}
        className="flex min-w-0 items-center gap-1.5 font-medium text-zinc-100 hover:text-accent-200 hover:underline"
        title={o.name}
      >
        {showKind && <KindIcon kind={o.kind} className="size-3.5 text-zinc-500" />}
        <span className="truncate font-mono text-[12px]">{o.name}</span>
      </Link>
      {(showNamespace || showCluster || showKind) && (
        <span className="truncate text-[11px] text-zinc-500">
          {[showKind ? K8S_KIND_LABELS[o.kind].one : null, showNamespace && o.namespace ? o.namespace : null, showCluster ? o.cluster : null].filter(Boolean).join(' · ')}
        </span>
      )}
    </div>
  );
}

function readyText(o: K8sObject): ReactNode {
  const s = o.summary;
  if (o.kind === 'Pod') return s.totalContainers ? <span className="tabular">{`${s.readyContainers ?? 0}/${s.totalContainers}`}</span> : dim('–');
  const r = s.replicas;
  if (!r || r.desired === null) return dim('–');
  const ready = r.ready ?? r.available ?? 0;
  return <span className={clsx('tabular', ready < r.desired && 'text-amber-300')}>{`${ready}/${r.desired}`}</span>;
}

function restartsCell(o: K8sObject): ReactNode {
  if (!o.restarts) return dim('0');
  return (
    <span className="tabular" title={o.recentRestarts ? `${o.recentRestarts} in about the last hour` : 'None in the last hour'}>
      <span className={clsx(o.recentRestarts ? 'text-amber-300' : 'text-zinc-300')}>{o.restarts}</span>
      {o.recentRestarts > 0 && <span className="ml-1 text-[11px] text-rose-300">+{o.recentRestarts}/h</span>}
    </span>
  );
}

function imageCell(o: K8sObject): ReactNode {
  const images = o.summary.images ?? [];
  if (!images.length) return dim('–');
  return (
    <span className="flex min-w-0 items-center gap-1" title={images.join('\n')}>
      <span className="truncate font-mono text-[11px] text-zinc-400">{shortImage(images[0])}</span>
      {images.length > 1 && <span className="shrink-0 text-[10px] text-zinc-600">+{images.length - 1}</span>}
    </span>
  );
}

function nodeCell(o: K8sObject): ReactNode {
  if (!o.node) return dim('–');
  return (
    <Link to={hostUrl(o.node)} onClick={(e) => e.stopPropagation()} className="block truncate font-mono text-[11px] text-zinc-400 hover:text-zinc-100" title={o.node}>
      {shortNodeName(o.node)}
    </Link>
  );
}

function ageCell(o: K8sObject): ReactNode {
  return (
    <span className="tabular text-zinc-400" title={o.createdAt ?? undefined}>
      {formatAge(o.createdAt)}
    </span>
  );
}

function durationText(start: string | null | undefined, end: string | null | undefined): string | null {
  if (!start) return null;
  const a = Date.parse(start);
  const b = end ? Date.parse(end) : Date.now();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return formatAge(a, b);
}

function columnsFor(kinds: K8sKind[], opts: { namespace: boolean; cluster: boolean }): Column[] {
  const kind = kinds.length === 1 ? kinds[0]! : null;
  const clusterScoped = kind !== null && K8S_CLUSTER_SCOPED.has(kind);
  const status: Column = { key: 'status', label: 'Status', sort: 'status', className: 'w-40', render: (o) => <StatusBadge status={o.status} health={o.health} deleted={Boolean(o.deletedAt)} /> };
  const name: Column = {
    key: 'name',
    label: 'Name',
    sort: 'name',
    className: 'max-w-80',
    render: (o) => <NameCell o={o} showNamespace={!clusterScoped && !opts.namespace} showCluster={opts.cluster} showKind={kind === null} />,
  };
  const age: Column = { key: 'age', label: 'Age', sort: 'age', render: ageCell };
  const cpu: Column = { key: 'cpu', label: 'CPU', sort: 'cpu', title: 'CPU in use (cores) against the CPU limit', render: (o) => <UsageCell object={o} resource="cpu" /> };
  const memory: Column = { key: 'memory', label: 'Memory', sort: 'memory', title: 'Working set against the memory limit', render: (o) => <UsageCell object={o} resource="memory" /> };
  const image: Column = { key: 'image', label: 'Image', sort: 'image', className: 'max-w-64', render: imageCell };
  // Pods and workloads already fill a laptop screen; their images show on wide screens and detail pages.
  const wideImage: Column = { ...image, className: 'max-w-64 hidden min-[1700px]:table-cell' };
  const ready: Column = { key: 'ready', label: 'Ready', sort: 'ready', render: readyText };
  switch (kind) {
    case 'Pod':
      return [status, name, ready, { key: 'restarts', label: 'Restarts', sort: 'restarts', render: restartsCell }, cpu, memory, { key: 'node', label: 'Node', sort: 'node', className: 'max-w-40', render: nodeCell }, age, wideImage];
    case 'Deployment':
    case 'StatefulSet':
    case 'DaemonSet':
    case 'ReplicaSet':
      return [
        status,
        name,
        ready,
        { key: 'updated', label: 'Up-to-date', title: 'Replicas running the latest template', render: (o) => num(o.summary.replicas?.updated) },
        { key: 'available', label: 'Available', render: (o) => num(o.summary.replicas?.available) },
        cpu,
        memory,
        age,
        wideImage,
      ];
    case 'Node':
      return [
        status,
        name,
        { key: 'roles', label: 'Roles', render: (o) => (o.summary.roles?.length ? <span className="text-zinc-300">{o.summary.roles.join(', ')}</span> : dim('–')) },
        { ...cpu, title: 'CPU in use against allocatable CPU' },
        { ...memory, title: 'Working set against allocatable memory' },
        { key: 'version', label: 'Version', render: (o) => (o.summary.kubeletVersion ? <span className="font-mono text-[11px] text-zinc-400">{o.summary.kubeletVersion}</span> : dim('–')) },
        {
          key: 'where',
          label: 'Instance',
          render: (o) => {
            const t = [o.summary.instanceType, o.summary.zone].filter(Boolean).join(' · ');
            return t ? <span className="text-[11px] text-zinc-400">{t}</span> : dim('–');
          },
        },
        age,
      ];
    case 'Service':
      return [
        name,
        { key: 'type', label: 'Type', render: (o) => <Badge>{o.summary.service?.type ?? '–'}</Badge> },
        { key: 'ip', label: 'Cluster IP', render: (o) => <span className="font-mono text-[11px] text-zinc-400">{o.summary.service?.clusterIP === 'None' ? 'None (headless)' : (o.summary.service?.clusterIP ?? '–')}</span> },
        { key: 'ports', label: 'Ports', className: 'max-w-64', render: (o) => <span className="truncate font-mono text-[11px] text-zinc-400">{o.summary.service?.ports.join(', ') || '–'}</span> },
        age,
      ];
    case 'Ingress':
      return [
        status,
        name,
        { key: 'class', label: 'Class', render: (o) => o.summary.ingress?.className ?? dim('–') },
        { key: 'hosts', label: 'Hosts', className: 'max-w-72', render: (o) => <span className="truncate font-mono text-[11px] text-zinc-400">{o.summary.ingress?.hosts.join(', ') || '*'}</span> },
        { key: 'address', label: 'Address', render: (o) => <span className="font-mono text-[11px] text-zinc-400">{o.summary.ingress?.addresses.join(', ') || '–'}</span> },
        age,
      ];
    case 'PersistentVolumeClaim':
      return [
        status,
        name,
        { key: 'capacity', label: 'Capacity', render: (o) => <span className="tabular">{formatK8sBytes(o.summary.pvc?.capacity ?? o.summary.pvc?.requested)}</span> },
        { key: 'class', label: 'Storage class', render: (o) => o.summary.pvc?.storageClass ?? dim('–') },
        { key: 'modes', label: 'Access', render: (o) => <span className="font-mono text-[11px] text-zinc-400">{o.summary.pvc?.accessModes?.join(', ') || '–'}</span> },
        age,
      ];
    case 'HorizontalPodAutoscaler':
      return [
        status,
        name,
        { key: 'target', label: 'Target', render: (o) => (o.summary.hpa ? <span className="font-mono text-[11px] text-zinc-400">{`${o.summary.hpa.target.kind}/${o.summary.hpa.target.name}`}</span> : dim('–')) },
        { key: 'range', label: 'Min / max', render: (o) => <span className="tabular">{o.summary.hpa ? `${o.summary.hpa.min ?? '–'} / ${o.summary.hpa.max ?? '–'}` : '–'}</span> },
        { key: 'replicas', label: 'Replicas', render: (o) => <span className="tabular">{o.summary.hpa ? `${o.summary.hpa.current ?? '–'} → ${o.summary.hpa.desired ?? '–'}` : '–'}</span> },
        age,
      ];
    default:
      // Jobs and CronJobs (the Jobs tab), or a single Job / CronJob kind.
      return [
        status,
        name,
        {
          key: 'progress',
          label: 'Completions',
          title: 'Jobs: succeeded / completions. CronJobs: schedule',
          render: (o) => {
            if (o.kind === 'CronJob') return <span className="font-mono text-[11px] text-zinc-400">{o.summary.cronjob?.schedule ?? '–'}</span>;
            const j = o.summary.job;
            if (!j) return dim('–');
            return (
              <span className="tabular">
                {j.succeeded}/{j.completions ?? 1}
                {j.failed > 0 && <span className="ml-1.5 text-[11px] text-rose-300">{j.failed} failed</span>}
              </span>
            );
          },
        },
        {
          key: 'last',
          label: 'Duration / last run',
          render: (o) => {
            if (o.kind === 'CronJob') {
              const c = o.summary.cronjob;
              if (!c) return dim('–');
              return (
                <span className="text-[11px] text-zinc-400">
                  {c.suspend ? <Badge tone="amber">Suspended</Badge> : c.lastScheduleTime ? `${formatAge(c.lastScheduleTime)} ago` : 'never ran'}
                  {c.active > 0 && <span className="ml-1.5 text-sky-300">{c.active} active</span>}
                </span>
              );
            }
            const d = durationText(o.summary.job?.startTime, o.summary.job?.completionTime);
            return d ? <span className="tabular text-zinc-400">{d}</span> : dim('–');
          },
        },
        age,
        image,
      ];
  }
}

function SortTH({ column, sort, order, onSort }: { column: Column; sort: K8sSort; order: 'asc' | 'desc'; onSort: (s: K8sSort, o: 'asc' | 'desc') => void }) {
  if (!column.sort) {
    return (
      <TH className={column.className} title={column.title}>
        {column.label}
      </TH>
    );
  }
  const active = sort === column.sort;
  const Arrow = order === 'asc' ? ArrowUp : ArrowDown;
  const key = column.sort;
  return (
    <TH className={column.className} aria-sort={active ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button
        type="button"
        title={column.title ?? `Sort by ${String(column.label).toLowerCase()}`}
        onClick={() => onSort(key, active ? (order === 'asc' ? 'desc' : 'asc') : defaultOrder(key))}
        className={clsx('group inline-flex cursor-pointer items-center gap-1 tracking-wide uppercase transition-colors hover:text-zinc-200', active && 'text-zinc-200')}
      >
        {column.label}
        <Arrow className={clsx('size-3', active ? 'opacity-90' : 'opacity-0 group-hover:opacity-40')} aria-hidden />
      </button>
    </TH>
  );
}

// ---------------------------------------------------------------- filters

function StatusChips({ counts, healths, selected, onToggle }: { counts: Record<string, number>; healths: Record<string, K8sHealth>; selected: string[]; onToggle: (s: string) => void }) {
  const entries = Object.entries(counts)
    .filter(([s]) => s)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const s of selected) if (!entries.some(([e]) => e === s)) entries.push([s, 0]);
  if (entries.length < 2 && !selected.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by status">
      {entries.slice(0, 14).map(([s, n]) => {
        const active = selected.includes(s);
        return (
          <button
            key={s}
            type="button"
            aria-pressed={active}
            onClick={() => onToggle(s)}
            className={clsx(
              'focus-ring inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium whitespace-nowrap transition-colors',
              active ? 'border-accent-500/50 bg-accent-500/10 text-zinc-100' : 'border-zinc-800 bg-zinc-900/40 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
            )}
          >
            <HealthDot health={healths[s] ?? 'neutral'} className="size-1.5" />
            {s}
            <span className="tabular text-zinc-500">{formatNumber(n)}</span>
          </button>
        );
      })}
    </div>
  );
}

function HealthSummary({ counts, active, onPick }: { counts: Record<K8sHealth, number>; active: K8sHealth[]; onPick: (h: K8sHealth[]) => void }) {
  const parts = (['critical', 'warning', 'ok', 'neutral'] as const).filter((h) => counts[h] > 0);
  if (!parts.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      {parts.map((h) => {
        const on = active.length === 1 && active[0] === h;
        return (
          <button
            key={h}
            type="button"
            onClick={() => onPick(on ? [] : [h])}
            className={clsx('inline-flex cursor-pointer items-center gap-1.5 rounded px-1 transition-colors hover:text-zinc-100', on ? 'text-zinc-100 underline underline-offset-4' : HEALTH_META[h].text)}
          >
            <HealthDot health={h} />
            <span className="tabular font-medium">{formatNumber(counts[h])}</span>
            <span className="text-zinc-500">{HEALTH_META[h].label.toLowerCase()}</span>
          </button>
        );
      })}
    </div>
  );
}

function FilterChip({ label, value, onRemove }: { label: string; value: string; onRemove: () => void }) {
  return (
    <span className="inline-flex h-7 items-center gap-1.5 rounded-md border border-accent-500/40 bg-accent-500/10 pr-1 pl-2 text-[11px] text-zinc-200">
      <span className="text-zinc-500">{label}</span>
      <span className="max-w-56 truncate font-mono">{value}</span>
      <button type="button" aria-label={`Remove ${label} filter`} onClick={onRemove} className="cursor-pointer rounded p-0.5 text-zinc-400 hover:text-zinc-100">
        <X className="size-3" />
      </button>
    </span>
  );
}

// ---------------------------------------------------------------- namespaces tab

function NamespacesTable({ items, q, showCluster }: { items: K8sNamespaceSummary[]; q: string; showCluster: boolean }) {
  const navigate = useNavigate();
  const needle = q.trim().toLowerCase();
  const rows = items
    .filter((n) => !needle || n.name.toLowerCase().includes(needle))
    .sort((a, b) => (a.health === b.health ? a.name.localeCompare(b.name) : ['critical', 'warning', 'ok', 'neutral'].indexOf(a.health) - ['critical', 'warning', 'ok', 'neutral'].indexOf(b.health)));
  if (!rows.length) return <EmptyState icon={<SearchX />} title="No namespaces match" description="Try a different search." />;
  return (
    <Table>
      <THead>
        <TH>Status</TH>
        <TH>Name</TH>
        <TH>Pods</TH>
        <TH>Pending</TH>
        <TH>Failed</TH>
        <TH>Workloads</TH>
        <TH>Problems</TH>
        <TH>CPU</TH>
        <TH>Memory</TH>
        <TH>Age</TH>
      </THead>
      <tbody>
        {rows.map((n) => {
          const url = k8sObjectUrl({ cluster: n.cluster, kind: 'Namespace', namespace: '', name: n.name });
          return (
            <TR key={`${n.cluster}/${n.name}`} onClick={() => navigate(url)}>
              <TD className="w-40">
                <StatusBadge status={n.status} health={n.health} />
              </TD>
              <TD>
                <Link to={url} onClick={(e) => e.stopPropagation()} className="font-mono text-[12px] font-medium text-zinc-100 hover:text-accent-200 hover:underline">
                  {n.name}
                </Link>
                {showCluster && <div className="text-[11px] text-zinc-500">{n.cluster}</div>}
              </TD>
              <TD className="tabular">
                {n.pods.running}/{n.pods.total}
              </TD>
              <TD className={clsx('tabular', n.pods.pending ? 'text-amber-300' : 'text-zinc-600')}>{n.pods.pending}</TD>
              <TD className={clsx('tabular', n.pods.failed ? 'text-rose-300' : 'text-zinc-600')}>{n.pods.failed}</TD>
              <TD className="tabular">{n.workloads}</TD>
              <TD>{n.problems ? <Badge tone={n.health === 'critical' ? 'rose' : 'amber'}>{n.problems}</Badge> : dim('0')}</TD>
              <TD className="tabular">{n.cpu === null ? dim('–') : formatCores(n.cpu)}</TD>
              <TD className="tabular">{n.memory === null ? dim('–') : formatK8sBytes(n.memory)}</TD>
              <TD className="tabular text-zinc-400">{formatAge(n.createdAt)}</TD>
            </TR>
          );
        })}
      </tbody>
    </Table>
  );
}

// ---------------------------------------------------------------- page

export function Explorer() {
  const { resource = 'pods' } = useParams();
  const tab = resolveTab(resource);
  if (!tab) return <NotFound />;
  return <ExplorerView key={tab.resource} tab={tab} />;
}

function ExplorerView({ tab }: { tab: ExplorerTab & { extra: boolean } }) {
  useDocumentTitle(`${tab.label} · Kubernetes`);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [cluster, setCluster] = useClusterParam();
  const clusters = useK8sClusters();
  const clusterList = clusters.data?.clusters ?? [];
  const isNamespaces = tab.resource === 'namespaces';

  const namespace = params.get('namespace') || null;
  const node = params.get('node') || null;
  const workload = params.get('workload') || null;
  const urlQ = params.get('q') ?? '';
  const status = useMemo(() => splitK8sStatuses(params.get('status') ?? ''), [params]);
  const problemsOnly = params.get('problems') === '1';
  const healthParam = useMemo(() => (params.get('health') ?? '').split(',').filter((h): h is K8sHealth => h in HEALTH_META), [params]);
  const health: K8sHealth[] = problemsOnly ? ['critical', 'warning'] : healthParam;
  const deletedParam = params.get('deleted');
  const deleted: K8sDeletedFilter = deletedParam === 'include' || deletedParam === 'only' ? deletedParam : 'exclude';
  const sortParam = params.get('sort');
  const sort: K8sSort = (K8S_SORTS as readonly string[]).includes(sortParam ?? '') ? (sortParam as K8sSort) : 'status';
  const order: 'asc' | 'desc' = params.get('order') === 'desc' ? 'desc' : params.get('order') === 'asc' ? 'asc' : defaultOrder(sort);

  const [search, setSearch] = useState(urlQ);
  const debounced = useDebounced(search, 300);
  useEffect(() => setSearch(urlQ), [urlQ]);

  const update = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === '') next.delete(k);
          else next.set(k, v);
        }
        return next;
      },
      { replace: true },
    );

  useEffect(() => {
    if (debounced.trim() !== urlQ.trim()) update({ q: debounced.trim() || null });
  }, [debounced]);

  const listParams: K8sListParams = { cluster, kinds: tab.kinds, namespace, node, workload, q: urlQ || null, status, health, deleted, sort, order, limit: PAGE_SIZE };
  const filterKey = JSON.stringify(listParams);
  const [pages, setPages] = useState<{ key: string; cursors: Array<string | null> }>({ key: filterKey, cursors: [null] });
  const cursors = pages.key === filterKey ? pages.cursors : [null];
  const cursor = cursors[cursors.length - 1] ?? null;
  const list = useK8sObjects({ ...listParams, cursor }, !isNamespaces);
  const namespaces = useK8sNamespaces(cluster);

  const nsOptions = useMemo(() => [...new Set((namespaces.data?.namespaces ?? []).map((n) => n.name))].sort().map((n) => ({ value: n, label: n })), [namespaces.data]);
  const multiCluster = clusterList.length > 1 && !cluster;
  const columns = columnsFor(tab.kinds, { namespace: Boolean(namespace), cluster: multiCluster });
  const clusterScoped = tab.kinds.every((k) => K8S_CLUSTER_SCOPED.has(k));
  const filtered = Boolean(namespace || node || workload || urlQ || status.length || health.length || deleted !== 'exclude');

  const tabs = tab.extra ? [...TABS, { resource: tab.resource, label: tab.label, kinds: tab.kinds }] : TABS;
  const go = (resource: string) => {
    const keep = new URLSearchParams();
    if (cluster) keep.set('cluster', cluster);
    if (namespace && resource !== 'nodes' && resource !== 'namespaces') keep.set('namespace', namespace);
    const search = keep.toString();
    navigate(`/infrastructure/kubernetes/explore/${resource}${search ? `?${search}` : ''}`);
  };

  const data = list.data;
  const first = (cursors.length - 1) * PAGE_SIZE;

  if (clusters.data && clusterList.length === 0) {
    return (
      <K8sHeader view="explore">
        <K8sEmptyState />
      </K8sHeader>
    );
  }

  return (
    <K8sHeader view="explore" actions={clusterList.length > 1 && <ClusterSelect clusters={clusterList} value={cluster} onChange={setCluster} />}>
      <div className="mb-3 flex gap-1 overflow-x-auto border-b border-zinc-800" role="tablist" aria-label="Object kinds">
        {tabs.map((t) => {
          const active = t.resource === tab.resource;
          return (
            <button
              key={t.resource}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => go(t.resource)}
              className={clsx(
                'focus-ring -mb-px inline-flex cursor-pointer items-center gap-1.5 border-b-2 px-3 py-2 text-[13px] font-medium whitespace-nowrap transition-colors',
                active ? 'border-accent-400 text-zinc-50' : 'border-transparent text-zinc-500 hover:text-zinc-200',
              )}
            >
              <KindIcon kind={t.kinds[0]!} className="size-3.5" />
              {t.label}
              {active && !isNamespaces && data && <span className="tabular rounded bg-zinc-800 px-1.5 text-[11px] text-zinc-300">{formatNumber(data.counts.total)}</span>}
            </button>
          );
        })}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <SearchInput
          value={search}
          onChange={setSearch}
          placeholder={isNamespaces ? 'Filter namespaces…' : 'Search names, images, nodes… (label:value, image:, status:, -ns:kube-system)'}
          className="min-w-64 flex-1"
        />
        {!clusterScoped && (
          <Select
            aria-label="Namespace"
            inputSize="sm"
            className="w-48"
            value={namespace ?? ''}
            onChange={(e) => update({ namespace: e.target.value || null })}
            placeholder="All namespaces"
            options={namespace && !nsOptions.some((o) => o.value === namespace) ? [{ value: namespace, label: namespace }, ...nsOptions] : nsOptions}
          />
        )}
        {!isNamespaces && (
          <>
            <Toggle size="sm" checked={problemsOnly} onChange={(v) => update({ problems: v ? '1' : null, health: null })} label="Problems only" />
            <Toggle size="sm" checked={deleted !== 'exclude'} onChange={(v) => update({ deleted: v ? 'include' : null })} label="Show terminated" />
          </>
        )}
      </div>

      {(node || workload || (deleted === 'only') || (healthParam.length > 0 && !problemsOnly)) && (
        <div className="mb-3 flex flex-wrap items-center gap-1.5">
          {node && <FilterChip label="node" value={node} onRemove={() => update({ node: null })} />}
          {workload && <FilterChip label="workload" value={workload} onRemove={() => update({ workload: null })} />}
          {deleted === 'only' && <FilterChip label="showing" value="terminated only" onRemove={() => update({ deleted: null })} />}
          {healthParam.length > 0 && !problemsOnly && <FilterChip label="health" value={healthParam.join(', ')} onRemove={() => update({ health: null })} />}
        </div>
      )}

      {!isNamespaces && data && (
        <div className="mb-3 flex flex-col gap-2 xl:flex-row xl:items-center xl:justify-between">
          <HealthSummary counts={data.counts.health} active={health} onPick={(h) => update({ health: h.join(',') || null, problems: null })} />
          <StatusChips counts={data.counts.status} healths={data.counts.statusHealth} selected={status} onToggle={(s) => update({ status: (status.includes(s) ? status.filter((x) => x !== s) : [...status, s]).join(',') || null })} />
        </div>
      )}

      {isNamespaces ? (
        <Card className="overflow-hidden">
          {namespaces.error && !namespaces.data ? (
            <ErrorState error={namespaces.error} onRetry={() => void namespaces.refetch()} />
          ) : !namespaces.data ? (
            <LoadingState label="Loading namespaces…" />
          ) : (
            <NamespacesTable items={namespaces.data.namespaces} q={search} showCluster={multiCluster} />
          )}
        </Card>
      ) : !data ? (
        <Card>{list.error ? <ErrorState error={list.error} onRetry={() => void list.refetch()} /> : <LoadingState label={`Loading ${tab.label.toLowerCase()}…`} />}</Card>
      ) : data.items.length === 0 ? (
        <Card>
          <EmptyState
            icon={<SearchX />}
            title={filtered ? `No ${tab.label.toLowerCase()} match` : `No ${tab.label.toLowerCase()} yet`}
            description={filtered ? 'Try a different search or filter.' : `Opsvorn has not seen any ${tab.label.toLowerCase()}${cluster ? ` in ${cluster}` : ''}.`}
            action={
              filtered ? (
                <Button size="sm" onClick={() => update({ namespace: null, node: null, workload: null, q: null, status: null, health: null, problems: null, deleted: null })}>
                  Clear filters
                </Button>
              ) : undefined
            }
          />
        </Card>
      ) : (
        <Card className={clsx('overflow-hidden transition-opacity', list.isPlaceholderData && 'opacity-60')}>
          <Table>
            <THead>
              {columns.map((c) => (
                <SortTH key={c.key} column={c} sort={sort} order={order} onSort={(s, o) => update({ sort: s === 'status' && o === 'asc' ? null : s, order: o === defaultOrder(s) ? null : o })} />
              ))}
            </THead>
            <tbody>
              {data.items.map((o) => (
                <TR key={o.id} onClick={() => navigate(k8sObjectUrl(o))} className={clsx(o.deletedAt && 'opacity-60')}>
                  {columns.map((c) => (
                    <TD key={c.key} className={clsx('text-[12px]', c.className)}>
                      {c.render(o)}
                    </TD>
                  ))}
                </TR>
              ))}
            </tbody>
          </Table>
          <div className="flex items-center justify-between gap-3 border-t border-zinc-800/70 px-4 py-2.5 text-xs text-zinc-500">
            <span className="tabular">
              {data.counts.total > PAGE_SIZE
                ? `${formatNumber(first + 1)}–${formatNumber(first + data.items.length)} of ${formatNumber(data.counts.total)}`
                : `${formatNumber(data.counts.total)} ${data.counts.total === 1 ? K8S_KIND_LABELS[tab.kinds[0]!].one.toLowerCase() : tab.label.toLowerCase()}`}
            </span>
            {(cursors.length > 1 || data.nextCursor) && (
              <div className="flex items-center gap-1.5">
                <Button size="xs" variant="ghost" icon={<ChevronLeft />} disabled={cursors.length <= 1} onClick={() => setPages({ key: filterKey, cursors: cursors.slice(0, -1) })}>
                  Previous
                </Button>
                <span className="tabular px-1">page {cursors.length}</span>
                <Button size="xs" variant="ghost" disabled={!data.nextCursor} onClick={() => data.nextCursor && setPages({ key: filterKey, cursors: [...cursors, data.nextCursor] })}>
                  Next
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}
    </K8sHeader>
  );
}

