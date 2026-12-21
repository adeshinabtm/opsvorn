// Problem detection over normalized Kubernetes objects: pure functions, no database access.
import {
  formatAge,
  formatK8sBytes,
  k8sEventQuery,
  k8sExplorerUrl,
  k8sLogQuery,
  k8sMonitorLinks,
  k8sObjectUrl,
  k8sUsageQueries,
  hostUrl,
  logsUrl,
  metricsUrl,
  severityRank,
  shortImage,
  type K8sContainer,
  type K8sLink,
  type K8sMetricScheme,
  type K8sObject,
  type K8sProblem,
  type K8sProblemType,
  type K8sSeverity,
  K8S_SEVERITIES,
} from '../../shared/kubernetes';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Pending pods, unavailable replicas and pending claims become problems after this long. */
export const PROBLEM_GRACE_MS = 5 * MINUTE;
/** Restarts within about an hour above this are a problem. */
export const RESTART_THRESHOLD = 3;
/** Memory usage above this % of the limit is a problem. */
export const MEMORY_LIMIT_PCT = 90;

const IMAGE_PULL = new Set(['ImagePullBackOff', 'ErrImagePull', 'InvalidImageName', 'ErrImageNeverPull', 'RegistryUnavailable']);
const CONFIG_ERRORS = new Set(['CreateContainerConfigError', 'CreateContainerError', 'RunContainerError', 'PreCreateHookError', 'PostStartHookError']);
const PRESSURES = ['MemoryPressure', 'DiskPressure', 'PIDPressure', 'NetworkUnavailable'];

/** An object plus the metric scheme its usage comes from (for metric links). */
export type ProblemInput = K8sObject & { scheme?: K8sMetricScheme | null };

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

const ago = (t: number | null, now: number) => (t === null ? '' : `${formatAge(t, now)} ago`);

function ref(o: ProblemInput): K8sProblem['object'] {
  return {
    id: o.id,
    kind: o.kind,
    namespace: o.namespace,
    name: o.name,
    status: o.status,
    health: o.health,
    node: o.node,
    workloadKind: o.workloadKind,
    workloadName: o.workloadName,
  };
}

function clip(s: string | null | undefined, max = 240): string {
  if (!s) return '';
  // Trailing periods are dropped: messages are embedded in sentences that add their own punctuation.
  const one = s.replace(/\s+/g, ' ').trim().replace(/\.+$/, '');
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function exitText(code: number | null | undefined, reason: string | null | undefined): string {
  // Metrics-only clusters (kube-state-metrics, Datadog) report the reason without the code.
  if (code === null || code === undefined) return reason ? `(${reason})` : 'for an unknown reason';
  return `code ${code}${reason ? ` (${reason})` : ''}`;
}

// ---------------------------------------------------------------- links

function eventsLink(o: ProblemInput): K8sLink {
  return { label: 'Events', url: logsUrl(k8sEventQuery(o), { t: '1d' }) };
}

function logsLink(o: ProblemInput, around: number | null, label = 'Logs around the last restart'): K8sLink {
  return around ? { label, url: logsUrl(k8sLogQuery(o), { around }) } : { label: 'Logs', url: logsUrl(k8sLogQuery(o)) };
}

function memoryLink(o: ProblemInput): K8sLink {
  return { label: 'Memory usage', url: metricsUrl(k8sUsageQueries(o, o.scheme ?? 'otel').memory) };
}

function monitorLink(o: ProblemInput, label: string): K8sLink[] {
  const link = k8sMonitorLinks(o, o.scheme ?? 'otel').find((l) => l.label === label);
  return link ? [{ label: `Monitor: ${label.toLowerCase()}`, url: link.url }] : [];
}

function podsLink(o: ProblemInput): K8sLink {
  if (o.kind === 'Node') return { label: 'Pods on this node', url: k8sExplorerUrl('Pod', { cluster: o.cluster, node: o.name }) };
  return { label: 'Pods', url: k8sExplorerUrl('Pod', { cluster: o.cluster, namespace: o.namespace, workload: `${o.kind}/${o.name}` }) };
}

// ---------------------------------------------------------------- builders

function problem(
  o: ProblemInput,
  type: K8sProblemType,
  severity: K8sSeverity,
  title: string,
  detail: string,
  since: number | null,
  links: K8sLink[],
  extra: { container?: string | null; count?: number | null } = {},
): K8sProblem {
  return {
    id: `${type}:${o.id}${extra.container ? `:${extra.container}` : ''}`,
    type,
    severity,
    cluster: o.cluster,
    object: ref(o),
    container: extra.container ?? null,
    title,
    // A clipped message ends in "…"; the sentence around it must not add a period after that.
    detail: detail.replace(/…\./g, '…'),
    since: since === null ? null : new Date(since).toISOString(),
    count: extra.count ?? null,
    links,
  };
}

function containerLimit(c: K8sContainer): string | null {
  return c.limits?.memory ? formatK8sBytes(c.limits.memory) : null;
}

function podProblems(o: ProblemInput, now: number): K8sProblem[] {
  const s = o.summary;
  if (s.terminating || s.phase === 'Succeeded') return [];
  const out: K8sProblem[] = [];
  const jobDone = o.ownerKind === 'Job' && s.phase === 'Failed';
  const containers = (s.containers ?? []).filter((c) => c.name);
  const flagged = new Set<string>();
  const since = ms(o.unhealthySince);
  for (const c of containers) {
    const reason = c.state === 'waiting' ? (c.reason ?? '') : '';
    const last = c.lastTermination ?? null;
    const lastAt = ms(last?.finishedAt);
    if (reason === 'CrashLoopBackOff' && !jobDone) {
      flagged.add(c.name);
      const limit = containerLimit(c);
      const oom = last?.reason === 'OOMKilled' || last?.exitCode === 137;
      let detail = `Container "${c.name}" keeps crashing and Kubernetes is backing off its restarts`;
      if (last) {
        detail += `; last exit ${exitText(last.exitCode, last.reason)}${lastAt ? ` ${ago(lastAt, now)}` : ''}`;
        if (oom) detail += limit ? `: it exceeded its ${limit} memory limit` : ': it ran out of memory';
      }
      detail += `. ${c.restarts} restart${c.restarts === 1 ? '' : 's'} in total.`;
      out.push(
        problem(o, 'crashloop', 'critical', `${c.name} is crash-looping${oom ? ' (OOMKilled)' : ''}`, detail, since ?? lastAt, [
          logsLink(o, lastAt),
          eventsLink(o),
          ...(oom ? [memoryLink(o)] : []),
          ...monitorLink(o, 'Container restarts'),
        ], { container: c.name, count: c.restarts }),
      );
      continue;
    }
    if (IMAGE_PULL.has(reason)) {
      flagged.add(c.name);
      out.push(
        problem(
          o,
          'image_pull',
          'critical',
          `Cannot pull image ${shortImage(c.image) || '(none)'}`,
          `Container "${c.name}" is stuck in ${reason}${c.message ? `: ${clip(c.message)}` : ''}. Check the image name, tag and registry credentials.`,
          since,
          [eventsLink(o)],
          { container: c.name },
        ),
      );
      continue;
    }
    if (CONFIG_ERRORS.has(reason)) {
      flagged.add(c.name);
      out.push(
        problem(
          o,
          'config_error',
          'critical',
          `${c.name} cannot start (${reason})`,
          `Container "${c.name}" cannot be created${c.message ? `: ${clip(c.message)}` : ''}.`,
          since,
          [eventsLink(o)],
          { container: c.name },
        ),
      );
      continue;
    }
    if (last && (last.reason === 'OOMKilled' || (last.exitCode === 137 && last.reason !== 'Error')) && lastAt !== null && now - lastAt < HOUR) {
      flagged.add(c.name);
      const limit = containerLimit(c);
      out.push(
        problem(
          o,
          'oom_killed',
          'high',
          `${c.name} was OOMKilled`,
          `Container "${c.name}" was killed ${ago(lastAt, now)} for using more memory than ${limit ? `its ${limit} limit` : 'it was allowed'}; it has restarted since.`,
          lastAt,
          [logsLink(o, lastAt), memoryLink(o), eventsLink(o)],
          { container: c.name },
        ),
      );
    }
  }
  if (s.phase === 'Pending' && !out.length) {
    const start = since ?? ms(o.createdAt);
    if (start !== null && now - start >= PROBLEM_GRACE_MS) {
      const why = s.schedulerMessage ? `: ${clip(s.schedulerMessage)}` : s.waitingReason ? ` (${s.waitingReason})` : '';
      out.push(
        problem(o, 'pending', 'high', s.schedulerMessage ? 'Pod cannot be scheduled' : 'Pod stuck in Pending', `Pending for ${formatAge(start, now)}${why}.`, start, [
          eventsLink(o),
          { label: 'Node capacity', url: k8sExplorerUrl('Node', { cluster: o.cluster }) },
        ]),
      );
    }
  }
  if (o.recentRestarts > RESTART_THRESHOLD && !containers.some((c) => flagged.has(c.name) && c.state === 'waiting')) {
    const last = s.lastTermination ?? null;
    const lastAt = ms(last?.finishedAt);
    const container = last?.container ?? null;
    if (!container || !flagged.has(container)) {
      out.push(
        problem(
          o,
          'restarts',
          'warning',
          `Restarted ${o.recentRestarts} times in the last hour`,
          `Containers restarted ${o.recentRestarts} times in about an hour${last ? `; last exit ${exitText(last.exitCode, last.reason)}${container ? ` in "${container}"` : ''}${lastAt ? ` ${ago(lastAt, now)}` : ''}` : ''}.`,
          lastAt,
          [logsLink(o, lastAt), eventsLink(o), ...monitorLink(o, 'Container restarts')],
          { count: o.recentRestarts },
        ),
      );
    }
  }
  const pct = o.usage?.memoryPctOfLimit ?? null;
  if (pct !== null && pct >= MEMORY_LIMIT_PCT && !containers.some((c) => flagged.has(c.name) && c.state === 'waiting')) {
    const limit = s.limits?.memory ?? null;
    const used = o.usage?.memory ?? null;
    out.push(
      problem(
        o,
        'memory_near_limit',
        'warning',
        `Using ${Math.round(pct)}% of its memory limit`,
        `Memory is at ${Math.round(pct)}% of the limit${used !== null && limit ? ` (${formatK8sBytes(used)} of ${formatK8sBytes(limit)})` : ''}; the next spike may get it OOMKilled.`,
        ms(o.usage?.at),
        [memoryLink(o), ...monitorLink(o, 'Memory near limit')],
      ),
    );
  }
  if (!o.workloadKind && (s.missingLimits ?? 0) > 0 && s.phase === 'Running') out.push(noLimits(o, s.missingLimits!));
  return out;
}

function noLimits(o: ProblemInput, n: number): K8sProblem {
  const what = o.kind === 'Pod' ? 'this pod' : `this ${o.kind}'s pods`;
  return problem(
    o,
    'no_limits',
    'info',
    `${n} container${n === 1 ? '' : 's'} without a memory limit`,
    `${n === 1 ? 'One container' : `${n} containers`} of ${what} can use all of the node's memory and starve its neighbors; set resources.limits.memory.`,
    null,
    [],
    { count: n },
  );
}

function workloadProblems(o: ProblemInput, now: number): K8sProblem[] {
  const out: K8sProblem[] = [];
  const r = o.summary.replicas;
  const since = ms(o.unhealthySince);
  if (o.status === 'Stalled') {
    const cond = o.summary.conditions?.find((c) => c.type === 'Progressing');
    out.push(
      problem(o, 'unavailable', 'high', 'Rollout stalled', `The rollout exceeded its progress deadline${cond?.message ? `: ${clip(cond.message)}` : ''}.`, since, [
        podsLink(o),
        eventsLink(o),
      ]),
    );
  } else if (r && r.desired && r.desired > 0) {
    const available = r.available ?? r.ready ?? 0;
    const start = since ?? ms(o.lastSeenAt);
    if (available < r.desired && start !== null && now - start >= PROBLEM_GRACE_MS) {
      const none = available === 0;
      out.push(
        problem(
          o,
          'unavailable',
          none ? 'critical' : 'high',
          none ? 'No replicas available' : `${r.desired - available} of ${r.desired} replicas unavailable`,
          `${available}/${r.desired} replicas available for ${formatAge(start, now)}${none ? '; the workload is down' : ''}.`,
          start,
          [podsLink(o), eventsLink(o), ...monitorLink(o, 'Unavailable replicas')],
          { count: r.desired - available },
        ),
      );
    }
  }
  if (o.kind !== 'ReplicaSet' && (o.summary.missingLimits ?? 0) > 0 && (r?.desired ?? 1) > 0) out.push(noLimits(o, o.summary.missingLimits!));
  return out;
}

function jobProblems(o: ProblemInput): K8sProblem[] {
  if (o.status !== 'Failed') return [];
  const j = o.summary.job;
  const reason = o.summary.reason;
  const detail = `The job failed${reason ? ` (${reason})` : ''}${o.summary.message ? `: ${clip(o.summary.message)}` : ''}${j ? `; ${j.failed} failed pod${j.failed === 1 ? '' : 's'}` : ''}.`;
  return [problem(o, 'job_failed', 'high', 'Job failed', detail, ms(o.unhealthySince), [logsLink(o, null), eventsLink(o)], { count: j?.failed ?? null })];
}

function nodeProblems(o: ProblemInput, now: number): K8sProblem[] {
  const out: K8sProblem[] = [];
  const conds = o.summary.conditions ?? [];
  const ready = conds.find((c) => c.type === 'Ready');
  const links = [{ label: 'Host', url: hostUrl(o.name) }, podsLink(o), eventsLink(o)];
  if (o.status.startsWith('NotReady') || o.status.startsWith('Unknown')) {
    const since = ms(ready?.since) ?? ms(o.unhealthySince);
    const why = ready?.message ? `: ${clip(ready.message)}` : ready?.reason ? ` (${ready.reason})` : '';
    out.push(
      problem(o, 'node_not_ready', 'critical', `Node is ${o.status.split(',')[0]}`, `The node stopped reporting ready${since ? ` ${ago(since, now)}` : ''}${why}; its pods may be evicted.`, since, [
        ...links,
        ...monitorLink(o, 'Node not ready'),
      ]),
    );
  }
  const pressures = conds.filter((c) => PRESSURES.includes(c.type) && c.status === 'True');
  if (pressures.length) {
    const since = Math.min(...pressures.map((c) => ms(c.since) ?? now));
    out.push(
      problem(
        o,
        'node_pressure',
        'high',
        `Node under ${pressures.map((c) => c.type.replace(/Pressure$/, '').replace('NetworkUnavailable', 'network')).join(', ').toLowerCase()} pressure`,
        `${pressures.map((c) => `${c.type}${c.message ? `: ${clip(c.message, 160)}` : ''}`).join('; ')}. The kubelet may evict pods.`,
        since,
        links,
      ),
    );
  }
  if (o.summary.unschedulable) {
    out.push(problem(o, 'node_cordoned', 'warning', 'Node is cordoned', 'The node is marked unschedulable: no new pods will be placed on it until it is uncordoned.', ms(o.unhealthySince), links));
  }
  return out;
}

function hpaProblems(o: ProblemInput): K8sProblem[] {
  const h = o.summary.hpa;
  if (!h || h.max === null || h.current === null || h.current < h.max || (h.desired !== null && h.desired < h.max)) return [];
  const target = h.target.kind && h.target.name ? [{ label: `${h.target.kind} ${h.target.name}`, url: k8sObjectUrl({ cluster: o.cluster, kind: h.target.kind, namespace: o.namespace, name: h.target.name }) }] : [];
  return [
    problem(
      o,
      'hpa_maxed',
      'warning',
      `Autoscaler at its maximum (${h.max})`,
      `Running ${h.current}/${h.max} replicas${h.metrics?.length ? ` with ${h.metrics.join(', ')}` : ''}; it cannot add capacity if load keeps growing.`,
      ms(o.unhealthySince),
      [...target, eventsLink(o)],
    ),
  ];
}

function pvcProblems(o: ProblemInput, now: number): K8sProblem[] {
  const p = o.summary.pvc;
  if (!p || p.phase !== 'Pending') return [];
  const start = ms(o.unhealthySince) ?? ms(o.createdAt);
  if (start === null || now - start < PROBLEM_GRACE_MS) return [];
  return [
    problem(
      o,
      'pvc_pending',
      'warning',
      'Volume claim pending',
      `The claim has been Pending for ${formatAge(start, now)}${p.storageClass ? ` (storage class ${p.storageClass})` : ' (no storage class)'}; pods using it cannot start.`,
      start,
      [eventsLink(o)],
    ),
  ];
}

/** Problems of one object. */
export function objectProblems(o: ProblemInput, now = Date.now()): K8sProblem[] {
  if (o.deletedAt) return [];
  switch (o.kind) {
    case 'Pod':
      return podProblems(o, now);
    case 'Deployment':
    case 'StatefulSet':
    case 'DaemonSet':
      return workloadProblems(o, now);
    case 'Job':
      return jobProblems(o);
    case 'CronJob':
      return (o.summary.missingLimits ?? 0) > 0 && !o.summary.cronjob?.suspend ? [noLimits(o, o.summary.missingLimits!)] : [];
    case 'Node':
      return nodeProblems(o, now);
    case 'HorizontalPodAutoscaler':
      return hpaProblems(o);
    case 'PersistentVolumeClaim':
      return pvcProblems(o, now);
    default:
      return [];
  }
}

export function compareProblems(a: K8sProblem, b: K8sProblem): number {
  const s = severityRank(a.severity) - severityRank(b.severity);
  if (s) return s;
  const at = a.since ? Date.parse(a.since) : 0;
  const bt = b.since ? Date.parse(b.since) : 0;
  if (at !== bt) return bt - at;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** All problems of a set of objects, most severe first (newest first within a severity). */
export function detectProblems(objects: ProblemInput[], now = Date.now()): K8sProblem[] {
  const out: K8sProblem[] = [];
  for (const o of objects) out.push(...objectProblems(o, now));
  return out.sort(compareProblems);
}

export function emptySeverityCounts(): Record<K8sSeverity, number> {
  return Object.fromEntries(K8S_SEVERITIES.map((s) => [s, 0])) as Record<K8sSeverity, number>;
}

/** Problem counts per cluster and severity. */
export function countProblems(problems: K8sProblem[]): Record<string, Record<K8sSeverity, number>> {
  const out: Record<string, Record<K8sSeverity, number>> = {};
  for (const p of problems) (out[p.cluster] ??= emptySeverityCounts())[p.severity]++;
  return out;
}
