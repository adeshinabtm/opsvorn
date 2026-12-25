// The default UsageSource: container, node and service usage from Opsvorn's own metric store (in the
// OpenTelemetry, Datadog or cAdvisor naming scheme, detected per cluster) and APM spans.
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import { workloadKey } from '../../shared/optimization';
import { query } from '../metrics/db';
import { runTelemetryQuery } from '../query';
import { metricExpr, metricSeries, SCHEMES, tagOf, workloadFromPod, type GroupSeries, type MetricScheme, type SchemeMetric } from './metrics';
import { distinctSteps, percentile, type Sample } from './stats';
import { nodeKey, type ContainerUsage, type HealthSignals, type InvWorkload, type NodeUsage, type PodUsage, type UsageRange, type UsageSource, type WorkloadUsage } from './types';

type Pt = [number, number | null];

/** How one cluster's container metrics are named. */
export interface Binding {
  scheme: MetricScheme;
  cpu: SchemeMetric;
  /** Tag holding the cluster name; null when the series carry none. */
  clusterKey: string | null;
  series: number;
}

const samples = (points: Pt[], scale = 1): Sample[] => {
  const out: Sample[] = [];
  for (const [t, v] of points) if (v !== null && Number.isFinite(v)) out.push([t, v * scale]);
  return out;
};

/** Cluster name → metric scheme, from the series seen since `since` (the scheme with most series wins). */
export async function detectBindings(ctx: Ctx, since: number): Promise<Map<string, Binding>> {
  const out = new Map<string, Binding>();
  const at = new Date(since);
  for (const scheme of SCHEMES) {
    for (const cpu of scheme.cpu) {
      const found = new Map<string, { key: string | null; n: number }>();
      let untagged = 0;
      for (const key of scheme.tags.cluster) {
        const res = await query<{ cluster: string | null; n: number | string }>(
          ctx,
          sql`select tags->>${key} as cluster, count(*) as n from metric_series where name = ${cpu.name} and last_seen_at >= ${at} group by 1`,
        );
        untagged = 0;
        for (const r of res) {
          if (r.cluster === null || r.cluster === '' || r.cluster === 'N/A') untagged += Number(r.n);
          else if (!found.has(r.cluster)) found.set(r.cluster, { key, n: Number(r.n) });
        }
      }
      if (untagged) found.set('', { key: null, n: untagged });
      for (const [cluster, f] of found) {
        const prev = out.get(cluster);
        if (!prev || f.n > prev.series) out.set(cluster, { scheme, cpu, clusterKey: f.key, series: f.n });
      }
    }
  }
  return out;
}

const bindingFor = (bindings: Map<string, Binding>, cluster: string) => bindings.get(cluster) ?? bindings.get('') ?? null;

function workloadFilter(b: Binding, w: InvWorkload): { filter: Array<[string, string]>; byPod: boolean } {
  const filter: Array<[string, string]> = [];
  if (b.clusterKey) filter.push([b.clusterKey, w.cluster]);
  filter.push([b.scheme.tags.namespace[0]!, w.namespace]);
  const tag = b.scheme.tags.workload.find(([kind]) => kind === w.kind)?.[1];
  if (tag) return { filter: [...filter, [tag, w.name]], byPod: false };
  filter.push([b.scheme.tags.pod[0]!, w.kind === 'Pod' ? w.name : `${w.name}-*`]);
  return { filter, byPod: true };
}

interface SeriesKey {
  pod: string;
  container: string;
  node: string | null;
}

function seriesKey(b: Binding, w: InvWorkload, byPod: boolean, group: Record<string, string>): SeriesKey | null {
  const pod = tagOf(group, b.scheme.tags.pod) ?? '*';
  const container = tagOf(group, b.scheme.tags.container);
  if (!container || container === 'POD') return null;
  if (byPod && w.kind !== 'Pod' && workloadFromPod(pod).name !== w.name) return null;
  return { pod, container, node: tagOf(group, b.scheme.tags.node) };
}

/** Times a cumulative gauge went up (one entry per unit, capped), or a delta counter was non-zero. */
function eventTimes(points: Pt[], counter: boolean, cap = 50): number[] {
  const out: number[] = [];
  let prev: number | null = null;
  for (const [t, v] of points) {
    if (v === null) continue;
    const n = counter ? v : prev === null ? 0 : v - prev;
    if (!counter) prev = v;
    for (let i = 0; i < Math.min(cap, Math.round(n)); i++) out.push(t);
  }
  return out;
}

const firstSample = (points: Pt[]) => points.find((p) => p[1] !== null)?.[0] ?? null;

interface FetchResult {
  usage: WorkloadUsage;
  /** Restart and OOM metrics were found at all (else restarts and OOMs are unknown). */
  restartsKnown: boolean;
  throttled: number;
  periods: number;
}

/** Usage of one workload's containers over the range. */
async function fetchWorkload(ctx: Ctx, b: Binding, w: InvWorkload, range: UsageRange, warnings: string[]): Promise<FetchResult> {
  const s = b.scheme;
  const { filter, byPod } = workloadFilter(b, w);
  const win = { from: range.from, to: range.to, step: range.stepMs };
  const podBy = [...s.tags.pod, ...s.tags.container, ...s.tags.node];
  const containerBy = [...s.tags.container];

  // CPU per pod and container (per container only when there are too many pod series).
  let cpu = await metricSeries(ctx, metricExpr(b.cpu, filter, podBy, { rate: true }), win, warnings);
  let perPod = true;
  if (cpu.truncated) {
    perPod = false;
    warnings.push(`${workloadKey(w)}: too many pod series; using per-container averages`);
    cpu = await metricSeries(ctx, metricExpr(b.cpu, filter, containerBy, { agg: 'avg', rate: true }), win, warnings);
  }
  const by = perPod ? podBy : containerBy;
  let memory: GroupSeries[] = [];
  let memScale = 1;
  for (const m of s.memory) {
    memory = (await metricSeries(ctx, metricExpr(m, filter, by, { agg: 'max', rollup: 'max' }), win, warnings)).series;
    memScale = m.scale;
    if (memory.length) break;
  }

  const pods = new Map<string, PodUsage & { container: string }>();
  const podOf = (k: SeriesKey) => {
    const id = `${k.container}\u0000${k.pod}`;
    let p = pods.get(id);
    if (!p) {
      p = { container: k.container, pod: k.pod, node: k.node, cpu: [], memory: [], starts: [] };
      pods.set(id, p);
    }
    if (!p.node && k.node) p.node = k.node;
    return p;
  };
  for (const ser of cpu.series) {
    const k = seriesKey(b, w, byPod && perPod, ser.group);
    if (!k) continue;
    const p = podOf(perPod ? k : { ...k, pod: '*' });
    p.cpu.push(...samples(ser.points, b.cpu.scale));
    const first = firstSample(ser.points);
    if (perPod && first !== null && first > range.from + range.stepMs) p.starts.push(first);
  }
  for (const ser of memory) {
    const k = seriesKey(b, w, byPod && perPod, ser.group);
    if (!k) continue;
    podOf(perPod ? k : { ...k, pod: '*' }).memory.push(...samples(ser.points, memScale));
  }

  // Restarts and OOM kills per pod and container.
  const restartTimes = new Map<string, number[]>();
  const oomTimes = new Map<string, number[]>();
  let restartsKnown = false;
  const restartBy = [...s.tags.pod, ...s.tags.container];
  for (const m of s.restarts) {
    const res = await metricSeries(ctx, metricExpr(m, filter, restartBy, m.counter ? {} : { agg: 'max', rollup: 'max' }), win, warnings);
    if (!res.series.length) continue;
    restartsKnown = true;
    for (const ser of res.series) {
      const k = seriesKey(b, w, byPod, ser.group);
      if (!k) continue;
      const times = eventTimes(ser.points, !!m.counter);
      if (!times.length) continue;
      const id = `${k.container}\u0000${k.pod}`;
      restartTimes.set(id, [...(restartTimes.get(id) ?? []), ...times]);
    }
    break;
  }
  if (s.oomReason) {
    const res = await metricSeries(ctx, metricExpr(s.oomReason, filter, restartBy, { agg: 'max', rollup: 'max' }), win, warnings);
    for (const ser of res.series) {
      const k = seriesKey(b, w, byPod, ser.group);
      if (!k) continue;
      const id = `${k.container}\u0000${k.pod}`;
      const flagged = (t: number) => ser.points.some(([pt, v]) => v !== null && v > 0 && pt >= t && pt <= t + range.stepMs);
      const restarts = restartTimes.get(id) ?? [];
      let hits = restarts.filter(flagged);
      if (!restarts.length) {
        // No restart counter: count each rise of the OOMKilled reason gauge.
        hits = [];
        let prev: number | null = null;
        for (const [t, v] of ser.points) {
          if (v !== null && v > 0 && prev !== null && !(prev > 0)) hits.push(t);
          if (v !== null) prev = v;
        }
        if (hits.length) restartTimes.set(id, hits);
      }
      if (hits.length) oomTimes.set(id, hits);
    }
  }

  // CFS throttling per container.
  const throttling = new Map<string, { throttled: number; periods: number; series: Sample[] }>();
  if (s.throttling) {
    const th = await metricSeries(ctx, metricExpr(s.throttling.throttled, filter, containerBy, { agg: 'sum' }), win, warnings);
    const pe = await metricSeries(ctx, metricExpr(s.throttling.periods, filter, containerBy, { agg: 'sum' }), win, warnings);
    for (const ser of pe.series) {
      const container = tagOf(ser.group, s.tags.container);
      if (!container || container === 'POD') continue;
      const thr = th.series.find((x) => tagOf(x.group, s.tags.container) === container);
      const thrAt = new Map(samples(thr?.points ?? []));
      const slot = { throttled: 0, periods: 0, series: [] as Sample[] };
      for (const [t, v] of samples(ser.points)) {
        const tv = thrAt.get(t) ?? 0;
        if (v > 0) {
          slot.throttled += tv;
          slot.periods += v;
          slot.series.push([t, Math.min(1, tv / v)]);
        }
      }
      if (slot.periods > 0) throttling.set(container, slot);
    }
  }

  // Assemble per container.
  const names = new Set<string>([...w.containers.map((c) => c.name), ...[...pods.values()].map((p) => p.container)]);
  const containers: ContainerUsage[] = [];
  let throttledSum = 0;
  let periodsSum = 0;
  for (const name of names) {
    const list = [...pods.values()].filter((p) => p.container === name);
    const restarts: number[] = [];
    const ooms: number[] = [];
    for (const p of list) {
      const id = `${name}\u0000${p.pod}`;
      const r = restartTimes.get(id) ?? [];
      p.starts.push(...r);
      p.starts.sort((a, b2) => a - b2);
      restarts.push(...r);
      ooms.push(...(oomTimes.get(id) ?? []));
    }
    if (!perPod) {
      for (const [id, r] of restartTimes) if (id.startsWith(`${name}\u0000`)) restarts.push(...r);
      for (const [id, o] of oomTimes) if (id.startsWith(`${name}\u0000`)) ooms.push(...o);
    }
    const th = throttling.get(name);
    if (th) {
      throttledSum += th.throttled;
      periodsSum += th.periods;
    }
    containers.push({
      name,
      pods: list.map(({ container: _c, ...p }) => p),
      throttling: th ? th.throttled / th.periods : null,
      throttlingSeries: th?.series ?? [],
      oomTimes: ooms.sort((a, b2) => a - b2),
      restartTimes: restarts.sort((a, b2) => a - b2),
    });
  }

  // Running pods per step.
  let replicas: Sample[] = [];
  if (perPod) {
    const at = new Map<number, Set<string>>();
    for (const p of pods.values()) {
      for (const [t] of p.cpu) {
        const set = at.get(t) ?? new Set<string>();
        set.add(p.pod);
        at.set(t, set);
      }
    }
    replicas = [...at.entries()].sort((a, b2) => a[0] - b2[0]).map(([t, set]): Sample => [t, set.size]);
  } else {
    const first = w.containers[0]?.name;
    const res = await metricSeries(ctx, metricExpr(b.cpu, first ? [...filter, [s.tags.container[0]!, first]] : filter, [], { agg: 'count' }), win, warnings);
    replicas = samples(res.series[0]?.points ?? []);
  }

  const traffic = w.service ? await trafficFor(ctx, w.service, range.idleFrom ?? range.from, range.from, range.to, warnings) : null;
  return { usage: { containers, replicas, traffic }, restartsKnown, throttled: throttledSum, periods: periodsSum };
}

const searchValue = (v: string) => (/^[\w.\-/:@]+$/.test(v) ? v : `"${v.replace(/["\\]/g, (c) => `\\${c}`)}"`);

/** APM requests (entry spans) since `idleFrom`; null when the service has no spans in the whole range. */
async function trafficFor(ctx: Ctx, service: string, idleFrom: number, from: number, to: number, warnings: string[]): Promise<number | null> {
  try {
    const res = await runTelemetryQuery(ctx, { source: 'spans', query: `service:${searchValue(service)}`, measure: { agg: 'count' }, entryOnly: true }, { from, to, step: 3_600_000, maxPoints: 1500 });
    let total = 0;
    let recent = 0;
    for (const ser of res.series) {
      for (const [t, v] of ser.points) {
        if (v === null) continue;
        total += v;
        if (t >= idleFrom) recent += v;
      }
    }
    return total > 0 ? recent : null;
  } catch (err) {
    warnings.push(`APM traffic for ${service}: ${errorMessage(err)}`);
    return null;
  }
}

/** Request-weighted p95 latency (ms) and error rate (0-1) of a service's entry spans. */
export async function serviceStats(ctx: Ctx, service: string, from: number, to: number): Promise<{ requests: number; latencyP95Ms: number | null; errorRate: number | null }> {
  const step = Math.max(300_000, Math.ceil((to - from) / 288 / 300_000) * 300_000);
  const q = { source: 'spans' as const, query: `service:${searchValue(service)}`, entryOnly: true };
  const range = { from, to, step, maxPoints: 1500 };
  const points = async (measure: { agg: 'count' | 'p95' | 'error_rate'; field?: string }) => {
    const res = await runTelemetryQuery(ctx, { ...q, measure }, range);
    const out = new Map<number, number>();
    for (const ser of res.series) for (const [t, v] of ser.points) if (v !== null && t >= from - 1) out.set(t, (out.get(t) ?? 0) + v);
    return out;
  };
  const counts = await points({ agg: 'count' });
  const requests = [...counts.values()].reduce((a, v) => a + v, 0);
  if (!requests) return { requests: 0, latencyP95Ms: null, errorRate: null };
  const p95 = await points({ agg: 'p95', field: '@duration' });
  const err = await points({ agg: 'error_rate' });
  let wLat = 0;
  let nLat = 0;
  let wErr = 0;
  let nErr = 0;
  for (const [t, c] of counts) {
    if (!c) continue;
    const l = p95.get(t);
    if (l !== undefined) {
      wLat += l * c;
      nLat += c;
    }
    const e = err.get(t);
    if (e !== undefined) {
      wErr += (e / 100) * c;
      nErr += c;
    }
  }
  return { requests, latencyP95Ms: nLat ? wLat / nLat : null, errorRate: nErr ? wErr / nErr : null };
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  });
  await Promise.all(workers);
}

/** Node usage from the scheme's node metrics, or the sum of its containers. */
async function nodeUsage(ctx: Ctx, b: Binding, cluster: string, range: UsageRange, warnings: string[]): Promise<Map<string, NodeUsage>> {
  const s = b.scheme;
  const filter: Array<[string, string]> = b.clusterKey ? [[b.clusterKey, cluster]] : [];
  const win = { from: range.from, to: range.to, step: range.stepMs };
  const out = new Map<string, NodeUsage>();
  const read = async (nodeMetrics: SchemeMetric[], containerMetric: SchemeMetric | undefined, set: (u: NodeUsage, v: Sample[]) => void) => {
    let series: GroupSeries[] = [];
    let scale = 1;
    for (const m of nodeMetrics) {
      series = (await metricSeries(ctx, metricExpr(m, filter, s.tags.node, { agg: 'sum', rate: true }), win, warnings)).series;
      scale = m.scale;
      if (series.length) break;
    }
    if (!series.length && containerMetric) {
      const containerFilter: Array<[string, string]> = [...filter, [s.tags.container[0]!, '*']];
      series = (await metricSeries(ctx, metricExpr(containerMetric, containerFilter, s.tags.node, { agg: 'sum', rate: true }), win, warnings)).series;
      scale = containerMetric.scale;
    }
    for (const ser of series) {
      const node = tagOf(ser.group, s.tags.node);
      if (!node) continue;
      const key = nodeKey({ cluster, name: node });
      const u = out.get(key) ?? { cpu: [], memory: [] };
      set(u, samples(ser.points, scale));
      out.set(key, u);
    }
  };
  await read(s.nodeCpu, b.cpu, (u, v) => (u.cpu = v));
  await read(s.nodeMemory, s.memory[0], (u, v) => (u.memory = v));
  return out;
}

export const metricsUsageSource: UsageSource = {
  name: 'metrics+apm',
  async workloads(ctx, workloads, range) {
    const warnings: string[] = [];
    const usage = new Map<string, WorkloadUsage>();
    let bindings: Map<string, Binding>;
    try {
      bindings = await detectBindings(ctx, range.from);
    } catch (err) {
      return { usage, warnings: [`metric scheme detection failed: ${errorMessage(err)}`] };
    }
    const unbound = new Set<string>();
    await pool(workloads, 4, async (w) => {
      const b = bindingFor(bindings, w.cluster);
      if (!b) {
        unbound.add(w.cluster);
        return;
      }
      try {
        usage.set(workloadKey(w), (await fetchWorkload(ctx, b, w, range, warnings)).usage);
      } catch (err) {
        warnings.push(`${workloadKey(w)}: ${errorMessage(err)}`);
      }
    });
    for (const c of unbound) warnings.push(`No container CPU metrics for cluster ${c}`);
    return { usage, warnings: warnings.slice(0, 50) };
  },
  async nodes(ctx, nodes, range) {
    const out = new Map<string, NodeUsage>();
    const warnings: string[] = [];
    const bindings = await detectBindings(ctx, range.from);
    for (const cluster of new Set(nodes.map((n) => n.cluster))) {
      const b = bindingFor(bindings, cluster);
      if (!b) continue;
      for (const [k, v] of await nodeUsage(ctx, b, cluster, range, warnings)) out.set(k, v);
    }
    if (warnings.length) ctx.log.debug(`rightsizing: node usage: ${warnings.slice(0, 3).join('; ')}`);
    return out;
  },
  async health(ctx, w, { from, to }) {
    const stepMs = Math.max(300_000, Math.ceil((to - from) / 500 / 300_000) * 300_000);
    const empty: HealthSignals = { ooms: null, restarts: null, throttling: null, latencyP95Ms: null, errorRate: null, cpuP95: null, memoryMax: null, coverage: 0 };
    const warnings: string[] = [];
    const bindings = await detectBindings(ctx, from);
    const b = bindingFor(bindings, w.cluster);
    let signals = empty;
    if (b) {
      const res = await fetchWorkload(ctx, b, { ...w, service: null }, { from, to, stepMs }, warnings);
      const podCpu = new Map<string, number>();
      const podMem = new Map<string, number>();
      for (const c of res.usage.containers) {
        for (const p of c.pods) {
          for (const [t, v] of p.cpu) podCpu.set(`${p.pod}@${t}`, (podCpu.get(`${p.pod}@${t}`) ?? 0) + v);
          for (const [t, v] of p.memory) podMem.set(`${p.pod}@${t}`, (podMem.get(`${p.pod}@${t}`) ?? 0) + v);
        }
      }
      const cpuValues = [...podCpu.values()].sort((a, b2) => a - b2);
      const steps = distinctSteps(res.usage.containers.flatMap((c) => c.pods.flatMap((p) => p.cpu)), stepMs);
      signals = {
        ooms: res.restartsKnown || b.scheme.oomReason ? res.usage.containers.reduce((a, c) => a + c.oomTimes.length, 0) : null,
        restarts: res.restartsKnown ? res.usage.containers.reduce((a, c) => a + c.restartTimes.length, 0) : null,
        throttling: res.periods > 0 ? res.throttled / res.periods : null,
        latencyP95Ms: null,
        errorRate: null,
        cpuP95: percentile(cpuValues, 95),
        memoryMax: podMem.size ? Math.max(...podMem.values()) : null,
        coverage: Math.min(1, steps / Math.max(1, Math.round((to - from) / stepMs))),
      };
    }
    if (w.service) {
      try {
        const svc = await serviceStats(ctx, w.service, from, to);
        signals = { ...signals, latencyP95Ms: svc.latencyP95Ms, errorRate: svc.errorRate };
      } catch (err) {
        ctx.log.debug(`rightsizing: APM health of ${w.service}: ${errorMessage(err)}`);
      }
    }
    return signals;
  },
};

let usageSource: UsageSource = metricsUsageSource;

/** Replaces the usage source (null restores the metric store). */
export function setUsageSource(source: UsageSource | null) {
  usageSource = source ?? metricsUsageSource;
}

export const currentUsageSource = () => usageSource;
