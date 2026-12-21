import { clsx } from 'clsx';
import {
  BellPlus,
  ChevronRight,
  CircleCheck,
  CircleX,
  Cpu,
  Hourglass,
  LineChart,
  MemoryStick,
  Radio,
  ScrollText,
  Server,
  SearchX,
  Siren,
  Tags,
  Waypoints,
} from 'lucide-react';
import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import {
  formatAge,
  formatCores,
  formatK8sBytes,
  hostUrl,
  K8S_CLUSTER_SCOPED,
  K8S_KIND_LABELS,
  K8S_WORKLOAD_KINDS,
  k8sExplorerUrl,
  k8sObjectUrl,
  k8sUsageQueries,
  logsUrl,
  parseK8sKind,
  shortImage,
  apmServiceUrl,
  type K8sContainer,
  type K8sEvent,
  type K8sMetricScheme,
  type K8sObject,
  type K8sObjectDetail,
} from '@shared/kubernetes';
import type { MetricQueryRequest } from '@shared/metrics';
import { DescriptionList, EmptyState, ErrorState, LoadingState, PageHeader, RelativeTime, SectionCard, Table, TD, TH, THead, TR } from '../../../components/data';
import { SegmentedControl } from '../../../components/form';
import { Menu } from '../../../components/overlay';
import { TimeRangePicker, useTimeRange, type TimeRangeState } from '../../../components/timerange';
import { TimeseriesChart, type TimeseriesSeries, type TimeseriesThreshold } from '../../../components/timeseries';
import { Badge, ButtonLink, Card } from '../../../components/ui';
import { ApiError } from '../../../lib/api';
import { useCan } from '../../../lib/auth';
import { formatDateTime } from '../../../lib/format';
import { useDocumentTitle } from '../../../lib/hooks';
import { useMetricQuery } from '../../metrics/api';
import { useK8sObject } from './api';
import { ProblemRow } from './Overview';
import { HEALTH_META, KindIcon, kindLabel, ObjectLink, shortNodeName, SOURCE_LABELS, StatusBadge, UsageCell } from './parts';

const MIN_STEP_MS = 30_000;
const PODS_SHOWN = 50;

// ---------------------------------------------------------------- charts

type Resource = 'cpu' | 'memory';

function UsageChart({
  title,
  icon,
  query,
  scale,
  resource,
  range,
  thresholds,
  hint,
}: {
  title: string;
  icon: ReactNode;
  query: string;
  scale: number;
  resource: Resource;
  range: TimeRangeState;
  thresholds: TimeseriesThreshold[];
  hint?: ReactNode;
}) {
  const step = Math.max(range.step(), MIN_STEP_MS);
  const request = useMemo<MetricQueryRequest>(() => ({ queries: { a: query }, from: range.from, to: range.to, step, maxSeries: 20 }), [query, range.from, range.to, step]);
  const result = useMetricQuery(request);
  const series = useMemo<TimeseriesSeries[]>(
    () =>
      (result.data?.series ?? [])
        .filter((s) => !s.band && s.points.some((p) => p[1] !== null))
        .map((s) => ({
          key: s.id,
          label: Object.values(s.group).filter(Boolean).join(' · ') || (resource === 'cpu' ? 'CPU' : 'Memory'),
          points: s.points.map(([t, v]): [number, number | null] => [t, v === null ? null : v * scale]),
        })),
    [result.data, scale, resource],
  );
  const format = resource === 'cpu' ? (v: number) => formatCores(v) : (v: number) => formatK8sBytes(v);
  return (
    <Card className="min-w-0 p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-zinc-100 [&_svg]:size-3.5 [&_svg]:text-zinc-500">
          {icon}
          {title}
        </h3>
        <Link to={`/metrics?${new URLSearchParams({ q: query })}`} className="text-[11px] text-zinc-500 hover:text-zinc-200">
          Open in Metrics
        </Link>
      </div>
      {result.error && !result.data ? (
        <ErrorState error={result.error} onRetry={() => void result.refetch()} />
      ) : (
        <TimeseriesChart
          series={series}
          height={190}
          from={range.from}
          to={range.to}
          format={format}
          onZoom={range.setAbsolute}
          thresholds={thresholds}
          loading={result.isLoading}
          emptyLabel="No usage metrics in this time range"
          syncId="k8s-object"
        />
      )}
      {hint && <p className="mt-1.5 text-[11px] text-zinc-500">{hint}</p>}
    </Card>
  );
}

const LIMIT_COLOR = '#f43f5e';
const REQUEST_COLOR = '#38bdf8';

function threshold(value: number | null | undefined, label: string, color: string): TimeseriesThreshold[] {
  return value && value > 0 ? [{ value, label, color, extendDomain: true }] : [];
}

function UsageCharts({ object, scheme, range }: { object: K8sObject; scheme: K8sMetricScheme; range: TimeRangeState }) {
  const kind = object.kind;
  const [byContainer, setByContainer] = useState(false);
  const containers = object.summary.containers?.filter((c) => !c.init).length ?? 0;
  const q = k8sUsageQueries(object, scheme, { byContainer: kind === 'Pod' && byContainer });
  const podKey = scheme === 'otel' ? 'k8s.pod.name' : 'pod_name';
  const perPod = K8S_WORKLOAD_KINDS.has(kind) || kind === 'Namespace';
  const cpu = perPod ? `${q.cpu} by {${podKey}}` : q.cpu;
  const memory = perPod ? `${q.memory} by {${podKey}}` : q.memory;
  const s = object.summary;
  let cpuT: TimeseriesThreshold[] = [];
  let memT: TimeseriesThreshold[] = [];
  let hint: ReactNode = null;
  if (kind === 'Node') {
    cpuT = threshold(s.allocatable?.cpu, 'Allocatable', LIMIT_COLOR);
    memT = threshold(s.allocatable?.memory, 'Allocatable', LIMIT_COLOR);
  } else if (kind === 'Pod' && !byContainer) {
    cpuT = [...threshold(s.limits?.cpu, 'Limit', LIMIT_COLOR), ...threshold(s.requests?.cpu, 'Request', REQUEST_COLOR)];
    memT = s.missingLimits ? threshold(s.requests?.memory, 'Request', REQUEST_COLOR) : [...threshold(s.limits?.memory, 'Limit', LIMIT_COLOR), ...threshold(s.requests?.memory, 'Request', REQUEST_COLOR)];
    if (s.missingLimits) hint = `${s.missingLimits} container${s.missingLimits === 1 ? ' has' : 's have'} no memory limit: the pod can use all of the node's memory.`;
  } else if (perPod && kind !== 'Namespace') {
    cpuT = threshold(s.limits?.cpu, 'Limit per pod', LIMIT_COLOR);
    memT = s.missingLimits ? [] : threshold(s.limits?.memory, 'Limit per pod', LIMIT_COLOR);
    hint = 'One line per pod.';
  } else if (kind === 'Namespace') hint = 'One line per pod (top 20).';
  return (
    <div className="mb-4">
      {kind === 'Pod' && containers > 1 && (
        <div className="mb-2 flex justify-end">
          <SegmentedControl<'pod' | 'container'>
            size="sm"
            value={byContainer ? 'container' : 'pod'}
            onChange={(v) => setByContainer(v === 'container')}
            options={[
              { value: 'pod', label: 'Pod total' },
              { value: 'container', label: 'By container' },
            ]}
          />
        </div>
      )}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <UsageChart title="CPU" icon={<Cpu />} query={cpu} scale={q.cpuScale} resource="cpu" range={range} thresholds={cpuT} />
        <UsageChart title="Memory (working set)" icon={<MemoryStick />} query={memory} scale={1} resource="memory" range={range} thresholds={memT} hint={hint} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- containers

function ContainerState({ c }: { c: K8sContainer }) {
  if (c.state === 'running')
    return (
      <Badge tone={c.ready ? 'emerald' : 'amber'} icon={c.ready ? <CircleCheck /> : <Hourglass />}>
        {c.ready ? 'Running' : 'Running, not ready'}
      </Badge>
    );
  if (c.state === 'waiting') {
    const bad = /BackOff|Err|Invalid|Config/i.test(c.reason ?? '');
    return (
      <Badge tone={bad ? 'rose' : 'amber'} icon={bad ? <CircleX /> : <Hourglass />} title={c.message ?? undefined}>
        {c.reason ?? 'Waiting'}
      </Badge>
    );
  }
  if (c.state === 'terminated') {
    const ok = c.exitCode === 0;
    return (
      <Badge tone={ok ? 'neutral' : 'rose'} title={c.message ?? undefined}>
        {c.reason ?? 'Terminated'}
        {c.exitCode !== null && c.exitCode !== undefined && ` (exit ${c.exitCode})`}
      </Badge>
    );
  }
  return <Badge>Unknown</Badge>;
}

function resourcePair(r: { cpu?: number | null; memory?: number | null } | undefined): ReactNode {
  if (!r || (!r.cpu && !r.memory)) return <span className="text-zinc-600">none</span>;
  return (
    <span className="tabular">
      {r.cpu ? formatCores(r.cpu) : <span className="text-zinc-600">–</span>} / {r.memory ? formatK8sBytes(r.memory) : <span className="text-zinc-600">–</span>}
    </span>
  );
}

function ResourceLine({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <span className="mr-1.5 inline-block w-5 text-[10px] text-zinc-500 uppercase">{label}</span>
      {children}
    </div>
  );
}

function ContainersCard({ object }: { object: K8sObject }) {
  const containers = object.summary.containers ?? [];
  if (!containers.length) return null;
  const usage = object.usage?.containers ?? {};
  return (
    <SectionCard title="Containers" icon={<Radio />} bodyClassName="" className="mb-4">
      <Table>
        <THead>
          <TH>Container</TH>
          <TH>State</TH>
          <TH>Restarts</TH>
          <TH>Last termination</TH>
          <TH title="CPU / memory: in use (working set), requested and limit">Resources</TH>
        </THead>
        <tbody>
          {containers.map((c) => {
            const t = c.lastTermination;
            const u = usage[c.name];
            const memPct = u?.memory && c.limits?.memory ? (u.memory / c.limits.memory) * 100 : null;
            return (
              <TR key={`${c.init ? 'init:' : ''}${c.name}`}>
                <TD className="max-w-72">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-mono text-[12px] font-medium text-zinc-100">{c.name}</span>
                    {c.init && <Badge tone="slate">init</Badge>}
                  </div>
                  <div className="truncate font-mono text-[11px] text-zinc-500" title={c.image}>
                    {shortImage(c.image)}
                  </div>
                </TD>
                <TD>
                  <ContainerState c={c} />
                  {c.state === 'running' && c.startedAt && (
                    <div className="mt-0.5 text-[11px] text-zinc-500">
                      since <RelativeTime value={c.startedAt} />
                    </div>
                  )}
                </TD>
                <TD className={clsx('tabular', c.restarts ? 'text-amber-300' : 'text-zinc-500')}>{c.restarts}</TD>
                <TD className="text-[12px]">
                  {t ? (
                    <div>
                      <span className={clsx(t.reason === 'OOMKilled' || (t.exitCode ?? 0) !== 0 ? 'text-rose-300' : 'text-zinc-300')}>
                        {t.reason ?? 'Terminated'}
                        {t.exitCode !== null && ` · exit ${t.exitCode}`}
                      </span>
                      {t.finishedAt && (
                        <div className="text-[11px] text-zinc-500">
                          <RelativeTime value={t.finishedAt} />
                          {' · '}
                          <Link
                            to={logsUrl(`(k8s.pod.name:${object.name} OR pod_name:${object.name}) (k8s.container.name:${c.name} OR kube_container_name:${c.name})`, { around: Date.parse(t.finishedAt) })}
                            className="text-accent-300 hover:text-accent-200"
                            title="Logs from just before it ended"
                          >
                            logs
                          </Link>
                        </div>
                      )}
                    </div>
                  ) : (
                    <span className="text-zinc-600">–</span>
                  )}
                </TD>
                <TD className="text-[12px] whitespace-nowrap">
                  <ResourceLine label="use">
                    {u ? (
                      <span className="tabular" title={memPct !== null ? `${Math.round(memPct)}% of the memory limit` : undefined}>
                        {formatCores(u.cpu)} / <span className={clsx(memPct !== null && memPct >= 90 ? 'text-rose-300' : memPct !== null && memPct >= 75 ? 'text-amber-300' : '')}>{formatK8sBytes(u.memory)}</span>
                      </span>
                    ) : (
                      <span className="text-zinc-600">–</span>
                    )}
                  </ResourceLine>
                  <ResourceLine label="req">{resourcePair(c.requests)}</ResourceLine>
                  <ResourceLine label="lim">{resourcePair(c.limits)}</ResourceLine>
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- related objects

/** Pods (or child objects) in the main column: the name and status share a cell so the table fits beside the details. */
function PodsCard({ title, pods, cluster, more, showNode = true }: { title: string; pods: K8sObject[]; cluster: string; more?: string; showNode?: boolean }) {
  const navigate = useNavigate();
  if (!pods.length) return null;
  const sorted = [...pods].sort((a, b) => ['critical', 'warning', 'ok', 'neutral'].indexOf(a.health) - ['critical', 'warning', 'ok', 'neutral'].indexOf(b.health) || a.name.localeCompare(b.name));
  const shown = sorted.slice(0, PODS_SHOWN);
  const isPods = pods.every((p) => p.kind === 'Pod');
  const nodeColumn = isPods && showNode;
  const sameKind = pods.every((p) => p.kind === pods[0].kind) ? K8S_KIND_LABELS[pods[0].kind] : null;
  const noun = isPods ? (pods.length === 1 ? 'pod' : 'pods') : pods.length === 1 ? (sameKind?.one ?? 'object') : (sameKind?.many ?? 'objects');
  return (
    <SectionCard
      title={title}
      description={`${pods.length}${pods.length >= 200 ? '+' : ''} ${noun}`}
      icon={<KindIcon kind={isPods ? 'Pod' : 'Deployment'} />}
      bodyClassName=""
      className="mb-4"
      actions={
        more && (
          <Link to={more} className="text-[11px] text-zinc-500 hover:text-zinc-200">
            Open in explorer
          </Link>
        )
      }
    >
      <Table>
        <THead>
          <TH>Name · status</TH>
          {isPods && <TH>Ready</TH>}
          {isPods && <TH>Restarts</TH>}
          <TH>CPU</TH>
          <TH>Memory</TH>
          {nodeColumn && <TH>Node</TH>}
          <TH>Age</TH>
        </THead>
        <tbody>
          {shown.map((p) => (
            <TR key={p.id} onClick={() => navigate(k8sObjectUrl(p))}>
              <TD className="max-w-80">
                <ObjectLink cluster={cluster} object={p} showKind={!isPods} className="max-w-full" />
                <div className="mt-1">
                  <StatusBadge status={p.status} health={p.health} />
                </div>
              </TD>
              {isPods && (
                <TD className="tabular text-[12px]">
                  {p.summary.readyContainers ?? 0}/{p.summary.totalContainers ?? 0}
                </TD>
              )}
              {isPods && (
                <TD className={clsx('tabular text-[12px]', p.recentRestarts ? 'text-amber-300' : p.restarts ? 'text-zinc-300' : 'text-zinc-600')}>
                  {p.restarts}
                  {p.recentRestarts > 0 && <span className="ml-1 text-[11px] text-rose-300">+{p.recentRestarts}/h</span>}
                </TD>
              )}
              <TD className="text-[12px]">
                <UsageCell object={p} resource="cpu" compact />
              </TD>
              <TD className="text-[12px]">
                <UsageCell object={p} resource="memory" compact />
              </TD>
              {nodeColumn && (
                <TD className="max-w-40 text-[11px]">
                  {p.node ? (
                    <Link to={hostUrl(p.node)} onClick={(e) => e.stopPropagation()} className="block truncate font-mono text-zinc-400 hover:text-zinc-100" title={p.node}>
                      {shortNodeName(p.node)}
                    </Link>
                  ) : (
                    <span className="text-zinc-600">–</span>
                  )}
                </TD>
              )}
              <TD className="tabular text-[12px] text-zinc-400">{formatAge(p.createdAt)}</TD>
            </TR>
          ))}
        </tbody>
      </Table>
      {pods.length > shown.length && more && (
        <div className="border-t border-zinc-800/70 px-4 py-2.5 text-xs">
          <Link to={more} className="text-accent-300 hover:text-accent-200">
            All {pods.length} in the explorer
          </Link>
        </div>
      )}
    </SectionCard>
  );
}

const EVENTS_SHOWN = 12;

/** "over 78m" for an event seen more than once, like kubectl describe. */
function eventSpan(e: K8sEvent): string {
  const last = Date.parse(e.timestamp);
  return last - Date.parse(e.firstSeen) >= 60_000 ? ` over ${formatAge(e.firstSeen, last)}` : '';
}

function EventsCard({ events, link }: { events: K8sEvent[]; link: string }) {
  const [warningsOnly, setWarningsOnly] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const warnings = events.filter((e) => e.type === 'Warning').length;
  const filtered = warningsOnly ? events.filter((e) => e.type === 'Warning') : events;
  const shown = expanded ? filtered : filtered.slice(0, EVENTS_SHOWN);
  const filter = warnings > 0 && (
    <SegmentedControl<'all' | 'warn'>
      size="sm"
      value={warningsOnly ? 'warn' : 'all'}
      onChange={(v) => setWarningsOnly(v === 'warn')}
      options={[
        { value: 'all', label: 'All', count: events.length },
        { value: 'warn', label: 'Warnings', count: warnings },
      ]}
    />
  );
  return (
    <SectionCard
      title="Events"
      description="Kubernetes events from the last day"
      icon={<ScrollText />}
      bodyClassName=""
      className="mb-4"
      actions={
        <>
          {filter && <div className="hidden sm:block">{filter}</div>}
          <Link to={link} className="ml-1 text-[11px] text-zinc-500 hover:text-zinc-200">
            In Log Explorer
          </Link>
        </>
      }
    >
      {/* On phones the filter would squeeze the title, so it sits above the list. */}
      {filter && <div className="border-b border-zinc-800/60 px-4 py-2 sm:hidden">{filter}</div>}
      {shown.length === 0 ? (
        <p className="px-4 py-5 text-[13px] text-zinc-500">No events in the last day.</p>
      ) : (
        <ul className="divide-y divide-zinc-800/60">
          {shown.map((e) => (
            <li key={e.id} className="flex gap-3 px-4 py-2.5">
              <span className={clsx('mt-1.5 size-2 shrink-0 rounded-full', e.type === 'Warning' ? 'bg-amber-400' : 'bg-zinc-600')} aria-label={e.type} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className={clsx('text-[12px] font-semibold', e.type === 'Warning' ? 'text-amber-200' : 'text-zinc-200')}>{e.reason}</span>
                  {e.count > 1 && (
                    <span className="text-[11px] text-zinc-500">
                      ×{e.count}
                      {eventSpan(e)}
                    </span>
                  )}
                  {e.object && (
                    <span className="truncate font-mono text-[11px] text-zinc-500">
                      {e.object.kind}/{e.object.name}
                    </span>
                  )}
                  <span className="ml-auto shrink-0 text-[11px] text-zinc-500">
                    <RelativeTime value={e.timestamp} />
                  </span>
                </div>
                <p className="mt-0.5 text-xs break-words text-zinc-400">{e.message}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
      {filtered.length > shown.length && (
        <div className="border-t border-zinc-800/70 px-4 py-2.5 text-xs">
          <button type="button" onClick={() => setExpanded(true)} className="text-accent-300 hover:text-accent-200">
            Show {filtered.length - shown.length} more
          </button>
        </div>
      )}
    </SectionCard>
  );
}

// ---------------------------------------------------------------- details

const dash = <span className="text-zinc-600">–</span>;
const mono = (v: ReactNode) => <span className="font-mono text-[12px]">{v}</span>;
const time = (v: string | null | undefined) => (v ? <span title={formatDateTime(v)}>{formatDateTime(v)}</span> : dash);

function detailItems(o: K8sObject): Array<[ReactNode, ReactNode] | null | false> {
  const s = o.summary;
  const items: Array<[ReactNode, ReactNode] | null | false> = [];
  const res = (label: string, r: typeof s.requests): [ReactNode, ReactNode] | null => (r && (r.cpu || r.memory) ? [label, resourcePair(r)] : null);
  switch (o.kind) {
    case 'Pod':
      items.push(
        ['Phase', s.phase ?? dash],
        s.reason ? ['Reason', s.reason] : null,
        s.schedulerMessage ? ['Scheduler', <span className="text-amber-200">{s.schedulerMessage}</span>] : null,
        ['Node', o.node ? <Link to={hostUrl(o.node)} className="font-mono text-[12px] text-accent-300 hover:text-accent-200">{o.node}</Link> : dash],
        ['Pod IP', s.podIP ? mono(s.podIP) : dash],
        ['QoS class', s.qosClass ?? dash],
        res('Requests', s.requests),
        res('Limits', s.limits),
        s.serviceAccount ? ['Service account', mono(s.serviceAccount)] : null,
        s.priorityClass ? ['Priority class', mono(s.priorityClass)] : null,
        s.claims?.length ? ['Volume claims', mono(s.claims.join(', '))] : null,
        ['Started', time(s.startTime)],
      );
      break;
    case 'Deployment':
    case 'StatefulSet':
    case 'DaemonSet':
    case 'ReplicaSet': {
      const r = s.replicas;
      items.push(
        r
          ? [
              'Replicas',
              <span className="tabular">
                {[`${r.ready ?? 0} ready`, `${r.available ?? 0} available`, `${r.updated ?? 0} up-to-date of ${r.desired ?? '–'}`].map((part, i) => (
                  <Fragment key={i}>
                    {i > 0 && ' · '}
                    <span className="whitespace-nowrap">{part}</span>
                  </Fragment>
                ))}
              </span>,
            ]
          : null,
        r?.unavailable ? ['Unavailable', <span className="text-amber-300">{r.unavailable}</span>] : null,
        s.strategy ? ['Strategy', s.strategy] : null,
        s.revision ? ['Revision', mono(s.revision)] : null,
        s.paused ? ['Rollout', <Badge tone="amber">Paused</Badge>] : null,
        res('Requests per pod', s.requests),
        res('Limits per pod', s.limits),
        s.selector && Object.keys(s.selector).length ? ['Selector', mono(Object.entries(s.selector).map(([k, v]) => `${k}=${v}`).join(', '))] : null,
      );
      break;
    }
    case 'Job': {
      const j = s.job;
      items.push(
        j ? ['Completions', <span className="tabular">{`${j.succeeded} succeeded · ${j.failed} failed · ${j.active} active of ${j.completions ?? 1}`}</span>] : null,
        j?.parallelism ? ['Parallelism', j.parallelism] : null,
        j?.backoffLimit !== null && j?.backoffLimit !== undefined ? ['Backoff limit', j.backoffLimit] : null,
        ['Started', time(j?.startTime)],
        ['Completed', time(j?.completionTime)],
      );
      break;
    }
    case 'CronJob': {
      const c = s.cronjob;
      items.push(
        ['Schedule', c?.schedule ? mono(c.schedule) : dash],
        c?.suspend ? ['Suspended', <Badge tone="amber">Yes</Badge>] : null,
        ['Active jobs', c?.active ?? 0],
        ['Last scheduled', time(c?.lastScheduleTime)],
        ['Last success', time(c?.lastSuccessfulTime)],
      );
      break;
    }
    case 'Node':
      items.push(
        s.roles?.length ? ['Roles', s.roles.join(', ')] : null,
        ['Kubelet', s.kubeletVersion ? mono(s.kubeletVersion) : dash],
        ['OS', s.osImage ?? s.os ?? dash],
        s.kernel ? ['Kernel', mono(s.kernel)] : null,
        s.arch ? ['Architecture', s.arch] : null,
        s.containerRuntime ? ['Runtime', mono(s.containerRuntime)] : null,
        s.internalIP ? ['Internal IP', mono(s.internalIP)] : null,
        s.instanceType ? ['Instance type', s.instanceType] : null,
        s.zone || s.region ? ['Zone', [s.region, s.zone].filter(Boolean).join(' / ')] : null,
        s.capacity ? ['Capacity', <span className="tabular">{`${formatCores(s.capacity.cpu)} CPU · ${formatK8sBytes(s.capacity.memory)} · ${s.capacity.pods ?? '–'} pods`}</span>] : null,
        s.allocatable ? ['Allocatable', <span className="tabular">{`${formatCores(s.allocatable.cpu)} CPU · ${formatK8sBytes(s.allocatable.memory)} · ${s.allocatable.pods ?? '–'} pods`}</span>] : null,
        s.unschedulable ? ['Scheduling', <Badge tone="amber">Cordoned</Badge>] : null,
        s.taints?.length
          ? [
              'Taints',
              <div className="flex flex-col gap-0.5">
                {s.taints.map((t) => (
                  <span key={`${t.key}:${t.effect}`} className="font-mono text-[11px]">
                    {t.key}
                    {t.value ? `=${t.value}` : ''}:{t.effect}
                  </span>
                ))}
              </div>,
            ]
          : null,
      );
      break;
    case 'Service': {
      const v = s.service;
      items.push(
        ['Type', v?.type ?? dash],
        ['Cluster IP', v?.clusterIP ? mono(v.clusterIP) : dash],
        v?.externalIPs?.length ? ['External IPs', mono(v.externalIPs.join(', '))] : null,
        ['Ports', v?.ports.length ? mono(v.ports.join(', ')) : dash],
        s.selector && Object.keys(s.selector).length ? ['Selector', mono(Object.entries(s.selector).map(([k, x]) => `${k}=${x}`).join(', '))] : null,
      );
      break;
    }
    case 'Ingress': {
      const i = s.ingress;
      items.push(
        ['Class', i?.className ?? dash],
        ['Hosts', i?.hosts.length ? mono(i.hosts.join(', ')) : '*'],
        ['Addresses', i?.addresses.length ? mono(i.addresses.join(', ')) : dash],
        ['TLS', i?.tls ? 'Yes' : 'No'],
        i?.backends.length ? ['Backends', mono(i.backends.join(', '))] : null,
      );
      break;
    }
    case 'PersistentVolumeClaim': {
      const p = s.pvc;
      items.push(
        ['Phase', p?.phase ?? dash],
        ['Storage class', p?.storageClass ?? dash],
        ['Capacity', p?.capacity ? formatK8sBytes(p.capacity) : dash],
        p?.requested ? ['Requested', formatK8sBytes(p.requested)] : null,
        p?.accessModes?.length ? ['Access modes', mono(p.accessModes.join(', '))] : null,
        p?.volumeName ? ['Volume', mono(p.volumeName)] : null,
      );
      break;
    }
    case 'HorizontalPodAutoscaler': {
      const h = s.hpa;
      items.push(
        h ? ['Target', mono(`${h.target.kind}/${h.target.name}`)] : null,
        h ? ['Replicas', <span className="tabular">{`${h.current ?? '–'} current · ${h.desired ?? '–'} desired (min ${h.min ?? '–'}, max ${h.max ?? '–'})`}</span>] : null,
        h?.metrics?.length ? ['Metrics', mono(h.metrics.join(', '))] : null,
        ['Last scaled', time(h?.lastScaleTime)],
      );
      break;
    }
    default:
      break;
  }
  if (s.apmService) items.push(['APM service', <Link to={apmServiceUrl(s.apmService, s.env)} className="text-accent-300 hover:text-accent-200">{s.apmService}</Link>]);
  if (s.version) items.push(['Version', mono(s.version)]);
  if (s.env) items.push(['Env', s.env]);
  if (s.images?.length && o.kind !== 'Pod') items.push(['Images', <div className="flex flex-col gap-0.5">{s.images.map((i) => <span key={i} className="truncate font-mono text-[11px]" title={i}>{shortImage(i)}</span>)}</div>]);
  items.push(
    ['Created', time(o.createdAt)],
    o.uid ? ['UID', <span className="font-mono text-[11px] text-zinc-500">{o.uid}</span>] : null,
    ['Known from', <span title={SOURCE_LABELS[o.source].hint}>{SOURCE_LABELS[o.source].label.toLowerCase()} · seen <RelativeTime value={o.lastSeenAt} /></span>],
  );
  return items;
}

function KeyValues({ entries, empty }: { entries: Array<[string, string]>; empty: string }) {
  const [all, setAll] = useState(false);
  if (!entries.length) return <p className="text-[12px] text-zinc-500">{empty}</p>;
  const shown = all ? entries : entries.slice(0, 12);
  return (
    <div className="flex flex-wrap gap-1.5">
      {shown.map(([k, v]) => (
        <span key={k} className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-zinc-800 bg-zinc-900/60 font-mono text-[11px]" title={`${k}=${v}`}>
          <span className="truncate px-1.5 py-0.5 text-zinc-500">{k}</span>
          {v !== '' && <span className="truncate border-l border-zinc-800 px-1.5 py-0.5 text-zinc-200">{v}</span>}
        </span>
      ))}
      {entries.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="cursor-pointer text-[11px] text-accent-300 hover:text-accent-200">
          +{entries.length - shown.length} more
        </button>
      )}
    </div>
  );
}

function ConditionsCard({ object }: { object: K8sObject }) {
  const conditions = object.summary.conditions ?? [];
  if (!conditions.length) return null;
  // For nodes, "True" is bad for the pressure conditions.
  const good = (c: { type: string; status: string }) => (/Pressure|NetworkUnavailable/.test(c.type) ? c.status === 'False' : c.status === 'True');
  return (
    <SectionCard title="Conditions" className="mb-4">
      <ul className="space-y-2">
        {conditions.map((c) => (
          <li key={c.type} className="flex gap-2 text-[12px]">
            {good(c) ? <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-400" /> : <CircleX className="mt-0.5 size-3.5 shrink-0 text-rose-400" />}
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-zinc-200">{c.type}</span>
                <span className="text-zinc-500">{c.status}</span>
                {c.reason && <span className="text-zinc-400">{c.reason}</span>}
                {c.since && (
                  <span className="text-[11px] text-zinc-600">
                    <RelativeTime value={c.since} />
                  </span>
                )}
              </div>
              {c.message && <p className="mt-0.5 break-words text-zinc-500">{c.message}</p>}
            </div>
          </li>
        ))}
      </ul>
    </SectionCard>
  );
}

// ---------------------------------------------------------------- header

function Breadcrumbs({ detail }: { detail: K8sObjectDetail }) {
  const o = detail.object;
  const crumbs: ReactNode[] = [
    <Link key="cluster" to={k8sExplorerUrl('Pod', { cluster: o.cluster })} className="hover:text-zinc-200">
      {o.cluster}
    </Link>,
  ];
  if (o.namespace)
    crumbs.push(
      <Link key="ns" to={k8sObjectUrl({ cluster: o.cluster, kind: 'Namespace', namespace: '', name: o.namespace })} className="hover:text-zinc-200">
        {o.namespace}
      </Link>,
    );
  for (const ref of detail.ownerChain) {
    crumbs.push(
      <Link key={`${ref.kind}/${ref.name}`} to={k8sObjectUrl({ cluster: o.cluster, kind: ref.kind, namespace: ref.namespace, name: ref.name })} className="inline-flex items-center gap-1 hover:text-zinc-200">
        <KindIcon kind={ref.kind} className="size-3" />
        <span className="text-zinc-600">{kindLabel(ref.kind)}</span> {ref.name}
      </Link>,
    );
  }
  crumbs.push(
    <span key="self" className="inline-flex items-center gap-1 text-zinc-300">
      <KindIcon kind={o.kind} className="size-3" />
      <span className="text-zinc-500">{kindLabel(o.kind)}</span> {o.name}
    </span>,
  );
  return (
    <nav aria-label="Owners" className="mb-3 flex flex-wrap items-center gap-1 font-mono text-[11px] text-zinc-500">
      {crumbs.map((c, i) => (
        <span key={i} className="inline-flex items-center gap-1">
          {i > 0 && <ChevronRight className="size-3 text-zinc-700" />}
          {c}
        </span>
      ))}
    </nav>
  );
}

function LinkBar({ detail }: { detail: K8sObjectDetail }) {
  const canRespond = useCan('responder');
  const l = detail.links;
  const cls =
    'focus-ring inline-flex h-7 items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900/40 px-2.5 text-xs font-medium text-zinc-300 transition-colors hover:border-zinc-700 hover:text-zinc-100 [&_svg]:size-3.5 [&_svg]:text-zinc-500';
  return (
    <nav className="flex flex-wrap items-center gap-1.5" aria-label="Related views">
      <Link to={l.logs} className={cls}>
        <ScrollText />
        Logs
      </Link>
      <Link to={l.traces} className={cls}>
        <Waypoints />
        Traces
      </Link>
      <Link to={l.metrics} className={cls}>
        <LineChart />
        Metrics
      </Link>
      <Link to={l.events} className={cls}>
        <Siren />
        Events
      </Link>
      {l.host && detail.object.kind !== 'Node' && (
        <Link to={l.host} className={cls}>
          <Server />
          Host
        </Link>
      )}
      {detail.object.kind === 'Node' && (
        <Link to={hostUrl(detail.object.name)} className={cls}>
          <Server />
          Host page
        </Link>
      )}
      {detail.apmServices.map((s) => (
        <Link key={s} to={apmServiceUrl(s, detail.object.summary.env)} className={cls}>
          <Waypoints />
          APM: {s}
        </Link>
      ))}
      {canRespond && l.monitors.length > 0 && (
        <Menu
          align="left"
          width="w-56"
          trigger={({ toggle }) => (
            <button type="button" onClick={toggle} className={clsx(cls, 'cursor-pointer')}>
              <BellPlus />
              Monitor this
            </button>
          )}
          items={l.monitors.map((m) => ({ label: m.label, icon: <BellPlus />, href: m.url }))}
        />
      )}
    </nav>
  );
}

// ---------------------------------------------------------------- page

export function ObjectPage() {
  const { cluster = '', resource = '', namespace = '_', name = '' } = useParams();
  const kind = parseK8sKind(resource);
  const locator = kind && cluster && name ? { cluster, kind, namespace: namespace === '_' ? '' : namespace, name } : null;
  const query = useK8sObject(locator);
  const range = useTimeRange('1h');
  useDocumentTitle(name ? `${name} · ${kind ? K8S_KIND_LABELS[kind].one : 'Kubernetes'}` : 'Kubernetes');
  const back = { to: kind ? k8sExplorerUrl(kind === 'ReplicaSet' ? 'Deployment' : kind, { cluster }) : '/infrastructure/kubernetes', label: 'Kubernetes' };

  if (!locator || (query.error instanceof ApiError && query.error.status === 404)) {
    return (
      <>
        <PageHeader title={name || 'Not found'} back={back} icon={<SearchX />} />
        <Card>
          <EmptyState
            icon={<SearchX />}
            title={`${kind ? K8S_KIND_LABELS[kind].one : 'Object'} not found`}
            description={`Opsvorn has no ${kind ? K8S_KIND_LABELS[kind].one.toLowerCase() : 'object'} named “${name}”${namespace !== '_' ? ` in namespace ${namespace}` : ''} in cluster ${cluster}. Terminated objects stay visible for 24 hours.`}
            action={
              <ButtonLink to={back.to} size="sm">
                Back to the explorer
              </ButtonLink>
            }
          />
        </Card>
      </>
    );
  }
  if (!query.data) return query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : <LoadingState label="Loading…" />;

  const detail = query.data;
  const o = detail.object;
  const hasUsage = o.kind === 'Pod' || o.kind === 'Node' || o.kind === 'Namespace' || K8S_WORKLOAD_KINDS.has(o.kind);
  const labels = Object.entries(o.labels).sort(([a], [b]) => a.localeCompare(b));
  const annotations = Object.entries(detail.annotations).sort(([a], [b]) => a.localeCompare(b));
  const podsLink = (filter: Record<string, string>) => k8sExplorerUrl('Pod', { cluster: o.cluster, ...filter });
  const workloadRef = `${o.kind}/${o.name}`;

  return (
    <>
      <PageHeader
        back={back}
        icon={<KindIcon kind={o.kind} />}
        title={o.name}
        className="mb-2"
        meta={
          <>
            <StatusBadge status={o.status} health={o.health} deleted={Boolean(o.deletedAt)} />
            <Badge tone="slate">{K8S_KIND_LABELS[o.kind].one}</Badge>
            {o.unhealthySince && o.health !== 'ok' && (
              <span className={clsx('text-xs', HEALTH_META[o.health].text)}>
                {HEALTH_META[o.health].label.toLowerCase()} since <RelativeTime value={o.unhealthySince} />
              </span>
            )}
            {o.kind === 'Pod' && o.restarts > 0 && (
              <span className={clsx('text-xs', o.recentRestarts ? 'text-amber-300' : 'text-zinc-400')}>
                {o.restarts} restart{o.restarts === 1 ? '' : 's'}
                {o.recentRestarts ? ` (${o.recentRestarts} in the last hour)` : ''}
              </span>
            )}
            <span className="text-xs text-zinc-500">age {formatAge(o.createdAt)}</span>
          </>
        }
      />
      <Breadcrumbs detail={detail} />
      {o.deletedAt && (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-zinc-700 bg-zinc-900/60 px-3.5 py-2.5 text-[13px] text-zinc-300">
          <Hourglass className="mt-0.5 size-4 shrink-0 text-zinc-500" />
          <span>
            This {K8S_KIND_LABELS[o.kind].one.toLowerCase()} is gone: it left the cluster <RelativeTime value={o.deletedAt} />. Its last known state is shown below.
          </span>
        </div>
      )}
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <LinkBar detail={detail} />
        {hasUsage && <TimeRangePicker value={range} className="self-start sm:self-auto" />}
      </div>

      {detail.problems.length > 0 && (
        <Card className="mb-4 overflow-hidden border-rose-500/25">
          <div className="flex items-center gap-2 border-b border-zinc-800/70 px-4 py-2.5 text-[13px] font-semibold text-zinc-100">
            <Siren className="size-4 text-rose-400" /> {detail.problems.length === 1 ? 'Problem' : `${detail.problems.length} problems`}
          </div>
          <div className="divide-y divide-zinc-800/60">
            {detail.problems.slice(0, 20).map((p) => (
              <ProblemRow key={p.id} problem={p} />
            ))}
          </div>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="min-w-0 xl:col-span-2">
          {hasUsage &&
            (detail.scheme ? (
              <UsageCharts object={o} scheme={detail.scheme} range={range} />
            ) : (
              <Card className="mb-4 px-4 py-5 text-[13px] text-zinc-500">
                No CPU or memory metrics for this {K8S_KIND_LABELS[o.kind].one.toLowerCase()} yet. The Opsvorn chart's node collector sends them every 30 seconds (kubeletstats).
              </Card>
            ))}
          {o.kind === 'Pod' && <ContainersCard object={o} />}
          {o.kind === 'Deployment' && <PodsCard title="ReplicaSets" pods={detail.children} cluster={o.cluster} />}
          {o.kind === 'CronJob' && <PodsCard title="Jobs" pods={detail.children} cluster={o.cluster} more={k8sExplorerUrl('Job', { cluster: o.cluster, workload: workloadRef })} />}
          {o.kind === 'Namespace' && <PodsCard title="Workloads" pods={detail.children} cluster={o.cluster} more={k8sExplorerUrl('Deployment', { cluster: o.cluster, namespace: o.name })} />}
          {detail.pods.length > 0 && (
            <PodsCard
              title={o.kind === 'Node' ? 'Pods on this node' : 'Pods'}
              pods={detail.pods}
              cluster={o.cluster}
              showNode={o.kind !== 'Node'}
              more={o.kind === 'Node' ? podsLink({ node: o.name }) : o.kind === 'Namespace' ? podsLink({ namespace: o.name }) : podsLink({ namespace: o.namespace, workload: workloadRef })}
            />
          )}
          {o.kind !== 'Namespace' || detail.events.length > 0 ? <EventsCard events={detail.events} link={detail.links.events} /> : null}
        </div>
        <div className="min-w-0">
          <SectionCard title="Details" className="mb-4">
            <DescriptionList items={detailItems(o)} className="grid-cols-[minmax(96px,auto)_1fr]" />
          </SectionCard>
          <ConditionsCard object={o} />
          {detail.services.length > 0 && (
            <SectionCard title="Services" className="mb-4">
              <ul className="space-y-1.5">
                {detail.services.map((s) => (
                  <li key={s.name}>
                    <ObjectLink cluster={o.cluster} object={s} />
                  </li>
                ))}
              </ul>
            </SectionCard>
          )}
          {detail.hosts.length > 0 && o.kind !== 'Node' && o.kind !== 'Pod' && (
            <SectionCard title="Nodes" description="Where its pods run" className="mb-4">
              <div className="flex flex-wrap gap-1.5">
                {detail.hosts.map((h) => (
                  <Link key={h} to={hostUrl(h)} className="rounded-md border border-zinc-800 bg-zinc-900/60 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 hover:text-zinc-100">
                    {h}
                  </Link>
                ))}
              </div>
            </SectionCard>
          )}
          <SectionCard title="Labels" icon={<Tags />} className="mb-4">
            <KeyValues entries={labels} empty="No labels." />
          </SectionCard>
          {annotations.length > 0 && (
            <SectionCard title="Annotations" className="mb-4">
              <KeyValues entries={annotations} empty="No annotations." />
            </SectionCard>
          )}
          {!K8S_CLUSTER_SCOPED.has(o.kind) && o.kind !== 'Pod' && o.kind !== 'Service' && (
            <ButtonLink to={podsLink({ namespace: o.namespace })} size="sm" variant="ghost" icon={<KindIcon kind="Pod" />}>
              All pods in {o.namespace}
            </ButtonLink>
          )}
        </div>
      </div>
    </>
  );
}

