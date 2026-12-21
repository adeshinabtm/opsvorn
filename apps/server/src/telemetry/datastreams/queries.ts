/** Read models behind /api/v1/data-streams: map, pathways, queues, services and setup status. */
import { sql } from 'drizzle-orm';
import type { Ctx } from '../../engine/context';
import { allGroupLags, groupLagTimeline, LAG_METRICS, loadBacklog, loadOffsetTotals, loadRates, offsetCounts, offsetRates, type GroupLag, type PartitionLag } from './lag';
import { emptyMerged, loadPathways, loadStats, mergeInto, pathwayFrom, resFor, type Merged, type PathwayInfo, type Res, type StatData } from './read';
import { sketchCount, sketchMean, sketchMerge, sketchQuantiles, type Sketch } from './sketch';
import { floorTo, HOUR_MS, jsonParam, ms, MINUTE_MS, num, numOrNull, rows, textArray } from './sql';

type Db = Pick<Ctx, 'db'>;

export interface Range {
  from: number;
  to: number;
  env?: string;
  now?: number;
}

export interface Latency {
  p50: number | null;
  p95: number | null;
  p99: number | null;
  avg: number | null;
  count: number;
}

const r1 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

export function latencyOf(s: Sketch): Latency {
  const count = sketchCount(s);
  if (!count) return { p50: null, p95: null, p99: null, avg: null, count: 0 };
  const [p50, p95, p99] = sketchQuantiles(s, [0.5, 0.95, 0.99]);
  return { p50: r1(p50), p95: r1(p95), p99: r1(p99), avg: r1(sketchMean(s)), count: r3(count) };
}

const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440].map((m) => m * MINUTE_MS);

/** Time-series step: at least the stats resolution, at most about 180 points. */
export function stepFor(from: number, to: number, res: Res, maxPoints = 180): number {
  for (const s of STEPS) if (s >= res * 1000 && (to - from) / s <= maxPoints) return s;
  return STEPS[STEPS.length - 1]!;
}

function bucketTimes(from: number, to: number, step: number): number[] {
  const out: number[] = [];
  for (let t = floorTo(from, step); t < to; t += step) out.push(t);
  return out;
}

/** Merges stat rows into time buckets. */
function bucketize(stats: StatData[], from: number, to: number, step: number): { times: number[]; merged: Merged[] } {
  const times = bucketTimes(from, to, step);
  const merged = times.map(() => emptyMerged());
  const first = times[0] ?? from;
  for (const s of stats) {
    const i = Math.floor((s.ts - first) / step);
    if (i >= 0 && i < merged.length) mergeInto(merged[i]!, s);
  }
  return { times, merged };
}

const rangeSecs = (q: Range) => Math.max(1, (q.to - q.from) / 1000);

// ---------------------------------------------------------------- filters

export async function dataStreamFilters(ctx: Db, q: Range) {
  const [envs, nodes] = await Promise.all([
    rows<{ env: string }>(ctx.db, sql`select distinct env from dsm_stats where res = 3600 and ts >= ${new Date(floorTo(q.from, HOUR_MS)).toISOString()}::timestamptz order by env`),
    rows<{ service: string; system: string; destination: string; direction: string }>(
      ctx.db,
      sql`select distinct service, system, destination, direction from dsm_pathways where last_seen >= ${new Date(q.from - HOUR_MS).toISOString()}::timestamptz`,
    ),
  ]);
  const queues = new Map<string, { system: string; topic: string }>();
  for (const n of nodes) queues.set(`${n.system}/${n.destination}`, { system: n.system, topic: n.destination });
  return {
    envs: envs.map((e) => e.env).filter(Boolean),
    systems: [...new Set(nodes.map((n) => n.system))].sort(),
    services: [...new Set(nodes.map((n) => n.service))].sort(),
    queues: [...queues.values()].sort((a, b) => a.system.localeCompare(b.system) || a.topic.localeCompare(b.topic)),
  };
}

// ---------------------------------------------------------------- shared aggregation

interface NodeAgg {
  service: string;
  direction: 'in' | 'out';
  system: string;
  destination: string;
  group: string;
  m: Merged;
  pathways: Set<string>;
}

function aggregateNodes(stats: StatData[], pathways: Map<string, PathwayInfo>): Map<string, NodeAgg> {
  const out = new Map<string, NodeAgg>();
  for (const s of stats) {
    const p = pathways.get(s.pathway);
    if (!p) continue;
    const k = `${p.service}|${p.direction}|${p.system}|${p.destination}|${p.group}`;
    let a = out.get(k);
    if (!a) {
      a = { service: p.service, direction: p.direction, system: p.system, destination: p.destination, group: p.group, m: emptyMerged(), pathways: new Set() };
      out.set(k, a);
    }
    mergeInto(a.m, s);
    a.pathways.add(s.pathway);
  }
  return out;
}

export interface LagView {
  group: string;
  env: string;
  lag: number;
  lagSeconds: number | null;
  drainSeconds: number | null;
  trend: GroupLag['trend'];
  basis: GroupLag['basis'];
  produceRate: number | null;
  consumeRate: number | null;
  partitions: PartitionLag[];
}

const lagView = (l: GroupLag): LagView => ({
  group: l.group,
  env: l.env,
  lag: r3(l.lag),
  lagSeconds: r1(l.lagSeconds),
  drainSeconds: r1(l.drainSeconds),
  trend: l.trend,
  basis: l.basis,
  produceRate: l.produceRate === null ? null : r3(l.produceRate),
  consumeRate: l.consumeRate === null ? null : r3(l.consumeRate),
  partitions: l.partitions,
});

/** Current lag (at the end of the range) of every group, keyed system|topic. */
async function lagsAt(ctx: Db, q: Range, filter: { system?: string; topic?: string } = {}): Promise<Map<string, GroupLag[]>> {
  const at = Math.min(q.to, q.now ?? Date.now());
  const data = await loadBacklog(ctx.db, { from: at - 30 * MINUTE_MS, to: at, system: filter.system, topic: filter.topic, env: q.env });
  const out = new Map<string, GroupLag[]>();
  if (!data.groups.length && !data.queues.length) return out;
  const rates = await loadRates(ctx.db, at, undefined, { system: filter.system, topic: filter.topic, env: q.env });
  for (const l of allGroupLags(data, at, rates)) {
    const k = `${l.system}|${l.topic}`;
    out.set(k, [...(out.get(k) ?? []), l]);
  }
  return out;
}

// ---------------------------------------------------------------- map

export interface MapNode {
  id: string;
  kind: 'service' | 'queue' | 'group';
  label: string;
  system?: string;
  service?: string;
  inRate: number;
  outRate: number;
  errors: number;
  maxLagSeconds: number | null;
  lag: number | null;
}

export interface MapEdge {
  id: string;
  from: string;
  to: string;
  kind: 'produce' | 'consume';
  service: string;
  system: string;
  topic: string;
  group: string;
  messages: number;
  rate: number;
  errors: number;
  unlinked: number;
  payloadAvg: number | null;
  /** produce: time spent in the service since its upstream consume; consume: time in the queue. */
  latency: Latency;
  /** consume: end-to-end latency since the pathways started. */
  pathLatency: Latency | null;
  lag: LagView | null;
  pathways: number;
}

export async function dataStreamsMap(ctx: Db, q: Range & { system?: string; service?: string }) {
  const now = q.now ?? Date.now();
  const res = resFor(q.from, q.to, now);
  const stats = await loadStats(ctx.db, { res, from: floorTo(q.from, res * 1000), to: q.to, env: q.env, system: q.system });
  const pathways = await loadPathways(ctx.db, stats.map((s) => s.pathway));
  const nodes = aggregateNodes(stats, pathways);
  const lags = await lagsAt(ctx, q, { system: q.system });
  const secs = rangeSecs(q);

  const mapNodes = new Map<string, MapNode>();
  const node = (id: string, init: () => MapNode) => {
    let n = mapNodes.get(id);
    if (!n) {
      n = init();
      mapNodes.set(id, n);
    }
    return n;
  };
  const svc = (service: string) => node(`svc:${service}`, () => ({ id: `svc:${service}`, kind: 'service', label: service, service, inRate: 0, outRate: 0, errors: 0, maxLagSeconds: null, lag: null }));
  const queue = (system: string, topic: string) =>
    node(`q:${system}/${topic}`, () => ({ id: `q:${system}/${topic}`, kind: 'queue', label: topic, system, inRate: 0, outRate: 0, errors: 0, maxLagSeconds: null, lag: null }));

  const edges: MapEdge[] = [];
  const consumedGroups = new Set<string>();
  for (const a of nodes.values()) {
    const s = svc(a.service);
    const qn = queue(a.system, a.destination);
    const rate = a.m.messages / secs;
    let lag: LagView | null = null;
    if (a.direction === 'in') {
      const l = lags.get(`${a.system}|${a.destination}`)?.find((x) => x.group === a.group) ?? (a.group ? undefined : lags.get(`${a.system}|${a.destination}`)?.find((x) => x.basis === 'depth'));
      if (l) {
        lag = lagView(l);
        consumedGroups.add(`${a.system}|${a.destination}|${l.group}`);
      }
      s.inRate += rate;
      qn.outRate += rate;
    } else {
      s.outRate += rate;
      qn.inRate += rate;
    }
    s.errors += a.m.errors;
    edges.push({
      id: `${a.direction}:${a.service}:${a.system}/${a.destination}:${a.group}`,
      from: a.direction === 'out' ? s.id : qn.id,
      to: a.direction === 'out' ? qn.id : s.id,
      kind: a.direction === 'out' ? 'produce' : 'consume',
      service: a.service,
      system: a.system,
      topic: a.destination,
      group: a.group,
      messages: r3(a.m.messages),
      rate: r3(rate),
      errors: r3(a.m.errors),
      unlinked: r3(a.m.unlinked),
      payloadAvg: a.m.messages > 0 && a.m.payloadSum > 0 ? r1(a.m.payloadSum / a.m.messages) : null,
      latency: latencyOf(a.m.edge),
      pathLatency: a.direction === 'in' ? latencyOf(a.m.path) : null,
      lag,
      pathways: a.pathways.size,
    });
  }
  // Consumer groups known only from offsets or lag metrics (their services are not traced).
  for (const [k, list] of lags) {
    const [system, topic] = k.split('|') as [string, string];
    for (const l of list) {
      const qn = queue(system, topic);
      qn.maxLagSeconds = Math.max(qn.maxLagSeconds ?? 0, l.lagSeconds ?? 0);
      qn.lag = (qn.lag ?? 0) + l.lag;
      if (consumedGroups.has(`${system}|${topic}|${l.group}`) || (!l.group && l.basis === 'depth' && edges.some((e) => e.kind === 'consume' && e.system === system && e.topic === topic))) continue;
      if (!l.group) continue;
      const gid = `grp:${system}/${topic}/${l.group}`;
      node(gid, () => ({ id: gid, kind: 'group', label: l.group, system, inRate: 0, outRate: 0, errors: 0, maxLagSeconds: l.lagSeconds, lag: l.lag }));
      edges.push({
        id: `group:${system}/${topic}:${l.group}`,
        from: qn.id,
        to: gid,
        kind: 'consume',
        service: '',
        system,
        topic,
        group: l.group,
        messages: 0,
        rate: l.consumeRate ?? 0,
        errors: 0,
        unlinked: 0,
        payloadAvg: null,
        latency: latencyOf({}),
        pathLatency: null,
        lag: lagView(l),
        pathways: 0,
      });
    }
  }
  for (const n of mapNodes.values()) {
    n.inRate = r3(n.inRate);
    n.outRate = r3(n.outRate);
  }

  let keptEdges = edges;
  if (q.service) {
    const queues = new Set(edges.filter((e) => e.service === q.service).map((e) => `q:${e.system}/${e.topic}`));
    keptEdges = edges.filter((e) => e.service === q.service || queues.has(e.kind === 'produce' ? e.to : e.from));
  }
  const used = new Set(keptEdges.flatMap((e) => [e.from, e.to]));
  return {
    from: q.from,
    to: q.to,
    nodes: [...mapNodes.values()].filter((n) => used.has(n.id)),
    edges: keptEdges,
  };
}

// ---------------------------------------------------------------- pathways

export interface PathwaySummary {
  hash: string;
  service: string;
  direction: 'in' | 'out';
  system: string;
  destination: string;
  group: string;
  hops: number;
  chain: Record<string, string>[];
  sources: string;
  messages: number;
  rate: number;
  errors: number;
  unlinked: number;
  e2e: Latency;
  edge: Latency;
  /** e2e p95 per bucket (ms, null when idle). */
  spark: (number | null)[];
  lastSeen: number;
}

export async function listPathways(ctx: Db, q: Range & { system?: string; service?: string; search?: string; all?: boolean; limit?: number }) {
  const now = q.now ?? Date.now();
  const res = resFor(q.from, q.to, now);
  const from = floorTo(q.from, res * 1000);
  const stats = await loadStats(ctx.db, { res, from, to: q.to, env: q.env });
  const pathways = await loadPathways(ctx.db, stats.map((s) => s.pathway));
  const step = stepFor(from, q.to, res, 30);
  const times = bucketTimes(from, q.to, step);
  const per = new Map<string, { m: Merged; buckets: Sketch[] }>();
  const parents = new Set<string>();
  for (const p of pathways.values()) if (p.parentHash) parents.add(p.parentHash);
  for (const s of stats) {
    let a = per.get(s.pathway);
    if (!a) {
      a = { m: emptyMerged(), buckets: times.map(() => ({})) };
      per.set(s.pathway, a);
    }
    mergeInto(a.m, s);
    const i = Math.floor((s.ts - times[0]!) / step);
    if (i >= 0 && i < a.buckets.length) sketchMerge(a.buckets[i]!, s.path);
  }
  const secs = rangeSecs(q);
  const search = q.search?.trim().toLowerCase();
  const out: PathwaySummary[] = [];
  for (const [hash, a] of per) {
    const p = pathways.get(hash);
    if (!p) continue;
    // End-to-end pathways: those ending at a consumer, or at a publish nothing traced consumes.
    if (!q.all && p.direction === 'out' && parents.has(hash)) continue;
    if (q.system && !p.chain.some((c) => c.system === q.system)) continue;
    if (q.service && !p.chain.some((c) => c.service === q.service)) continue;
    if (search && !p.chain.some((c) => `${c.service} ${c.destination} ${c.group ?? ''}`.toLowerCase().includes(search))) continue;
    out.push({
      hash,
      service: p.service,
      direction: p.direction,
      system: p.system,
      destination: p.destination,
      group: p.group,
      hops: p.hops,
      chain: p.chain,
      sources: p.sources,
      messages: r3(a.m.messages),
      rate: r3(a.m.messages / secs),
      errors: r3(a.m.errors),
      unlinked: r3(a.m.unlinked),
      e2e: latencyOf(a.m.path),
      edge: latencyOf(a.m.edge),
      spark: a.buckets.map((b) => (sketchCount(b) ? r1(sketchQuantiles(b, [0.95])[0]) : null)),
      lastSeen: p.lastSeen,
    });
  }
  out.sort((a, b) => b.hops - a.hops || b.messages - a.messages);
  return { from: q.from, to: q.to, step, pathways: out.slice(0, q.limit ?? 500), total: out.length };
}

export interface HopView {
  hash: string;
  service: string;
  direction: 'in' | 'out';
  system: string;
  destination: string;
  group: string;
  messages: number;
  errors: number;
  edge: Latency;
  path: Latency;
  baselineEdgeP95: number | null;
  baselinePathP95: number | null;
  /** Start of the hop on the waterfall: sum of the upstream hops' median edge latency (ms). */
  offset: number;
}

export async function pathwayDetail(ctx: Db, hash: string, q: Range) {
  const now = q.now ?? Date.now();
  const self = (await loadPathways(ctx.db, [hash])).get(hash);
  if (!self) return null;
  const chain: PathwayInfo[] = [self];
  for (let cur = self; cur.parentHash && chain.length < 32; ) {
    const up = (await loadPathways(ctx.db, [cur.parentHash])).get(cur.parentHash);
    if (!up) break;
    chain.unshift(up);
    cur = up;
  }
  const hashes = chain.map((h) => h.hash);
  const res = resFor(q.from, q.to, now);
  const from = floorTo(q.from, res * 1000);
  const span = q.to - q.from;
  const baseRes = resFor(q.from - span, q.from, now);
  const [stats, baseStats] = await Promise.all([
    loadStats(ctx.db, { res, from, to: q.to, pathways: hashes, env: q.env }),
    loadStats(ctx.db, { res: baseRes, from: floorTo(q.from - span, baseRes * 1000), to: floorTo(q.from, baseRes * 1000), pathways: hashes, env: q.env }),
  ]);
  const sum = (list: StatData[]) => {
    const m = new Map<string, Merged>(hashes.map((h) => [h, emptyMerged()]));
    for (const s of list) mergeInto(m.get(s.pathway)!, s);
    return m;
  };
  const cur = sum(stats);
  const base = sum(baseStats);
  let offset = 0;
  const hops: HopView[] = chain.map((h) => {
    const m = cur.get(h.hash)!;
    const b = base.get(h.hash)!;
    const edge = latencyOf(m.edge);
    const view: HopView = {
      hash: h.hash,
      service: h.service,
      direction: h.direction,
      system: h.system,
      destination: h.destination,
      group: h.group,
      messages: r3(m.messages),
      errors: r3(m.errors),
      edge,
      path: latencyOf(m.path),
      baselineEdgeP95: latencyOf(b.edge).p95,
      baselinePathP95: latencyOf(b.path).p95,
      offset: r1(offset) ?? 0,
    };
    offset += edge.p50 ?? 0;
    return view;
  });

  // Bottleneck: the hop whose edge p95 grew the most while the end-to-end p95 grew.
  const last = hops[hops.length - 1]!;
  let bottleneck: null | { hop: number; service: string; destination: string; direction: string; deltaMs: number; share: number; before: number; after: number; totalBefore: number; totalAfter: number } = null;
  if (last.path.p95 !== null && last.baselinePathP95 !== null && last.path.p95 > last.baselinePathP95 * 1.1 && last.path.p95 - last.baselinePathP95 >= 5) {
    const deltas = hops.map((h) => (h.edge.p95 !== null && h.baselineEdgeP95 !== null ? h.edge.p95 - h.baselineEdgeP95 : 0));
    const positive = deltas.reduce((s, d) => s + Math.max(0, d), 0);
    let worst = -1;
    for (let i = 0; i < deltas.length; i++) if (deltas[i]! > 0 && (worst < 0 || deltas[i]! > deltas[worst]!)) worst = i;
    if (worst >= 0) {
      const h = hops[worst]!;
      bottleneck = {
        hop: worst,
        service: h.service,
        destination: h.destination,
        direction: h.direction,
        deltaMs: r1(deltas[worst]!) ?? 0,
        share: positive > 0 ? Math.round((deltas[worst]! / positive) * 100) / 100 : 1,
        before: h.baselineEdgeP95 ?? 0,
        after: h.edge.p95 ?? 0,
        totalBefore: last.baselinePathP95,
        totalAfter: last.path.p95,
      };
    }
  }
  let slowest = -1;
  hops.forEach((h, i) => {
    if (h.edge.p95 !== null && (slowest < 0 || h.edge.p95 > (hops[slowest]!.edge.p95 ?? 0))) slowest = i;
  });

  const own = stats.filter((s) => s.pathway === hash);
  const step = stepFor(from, q.to, res);
  const { times, merged } = bucketize(own, from, q.to, step);
  const timeseries = times.map((t, i) => {
    const m = merged[i]!;
    const l = latencyOf(m.path);
    return { t, messages: r3(m.messages), rate: r3(m.messages / (step / 1000)), errors: r3(m.errors), p50: l.p50, p95: l.p95, p99: l.p99, edgeP95: latencyOf(m.edge).p95 };
  });

  // Sample traces: the slowest message per minute (errors first), with latencies while checkpoints are kept.
  const sampleKeys = [...new Map(own.filter((s) => s.sampleTrace && s.sampleSpan).reverse().map((s) => [s.sampleTrace!, { t: s.sampleTrace!, s: s.sampleSpan!, at: s.ts }])).values()].slice(0, 12);
  const cps = sampleKeys.length
    ? await rows<Record<string, unknown>>(
        ctx.db,
        sql`select c.trace_id, c.span_id, c.service, c.start_us, c.origin_us, c.up_start_us, c.duration_ms, c.error
            from dsm_checkpoints c join jsonb_to_recordset(${jsonParam(sampleKeys)}::jsonb) as k(t text, s text) on c.trace_id = k.t and c.span_id = k.s`,
      )
    : [];
  const cpBy = new Map(cps.map((c) => [`${c.trace_id}|${c.span_id}`, c]));
  const samples = sampleKeys.map((k) => {
    const c = cpBy.get(`${k.t}|${k.s}`);
    const start = c ? num(c.start_us) : null;
    return {
      traceId: k.t,
      spanId: k.s,
      at: start !== null ? Math.round(start / 1000) : k.at,
      e2eMs: c && c.origin_us !== null && start !== null ? r1((start - num(c.origin_us)) / 1000) : null,
      edgeMs: c && c.up_start_us !== null && start !== null ? r1((start - num(c.up_start_us)) / 1000) : null,
      error: c ? c.error === true || c.error === 't' : false,
    };
  });

  const children = await rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_pathways where parent_hash = ${hash} order by service, destination`);
  const childInfos = children.map(pathwayFrom);
  const childStats = childInfos.length ? await loadStats(ctx.db, { res, from, to: q.to, pathways: childInfos.map((c) => c.hash), env: q.env }) : [];
  const childAgg = new Map<string, Merged>();
  for (const s of childStats) mergeInto(childAgg.get(s.pathway) ?? childAgg.set(s.pathway, emptyMerged()).get(s.pathway)!, s);

  return {
    from: q.from,
    to: q.to,
    step,
    pathway: { ...self, chain: self.chain },
    hops,
    bottleneck,
    slowestHop: slowest,
    timeseries,
    samples,
    children: childInfos.map((c) => {
      const m = childAgg.get(c.hash) ?? emptyMerged();
      return { hash: c.hash, service: c.service, direction: c.direction, system: c.system, destination: c.destination, group: c.group, messages: r3(m.messages), e2e: latencyOf(m.path) };
    }),
    totals: { messages: last.messages, errors: last.errors, rate: r3(last.messages / rangeSecs(q)), e2e: last.path },
  };
}

// ---------------------------------------------------------------- queues

export interface QueueSummary {
  system: string;
  topic: string;
  producers: string[];
  consumers: { group: string; services: string[] }[];
  inRate: number;
  outRate: number;
  /** Rates (partly) counted from broker offsets because no traced service produces or consumes them. */
  fromOffsets: { inRate: boolean; outRate: boolean };
  errors: number;
  payloadAvg: number | null;
  queueLatency: Latency;
  lag: number | null;
  maxLagSeconds: number | null;
  trend: GroupLag['trend'] | null;
}

export async function listQueues(ctx: Db, q: Range & { system?: string; search?: string }) {
  const now = q.now ?? Date.now();
  const res = resFor(q.from, q.to, now);
  const stats = await loadStats(ctx.db, { res, from: floorTo(q.from, res * 1000), to: q.to, env: q.env, system: q.system });
  const pathways = await loadPathways(ctx.db, stats.map((s) => s.pathway));
  const nodes = aggregateNodes(stats, pathways);
  const lags = await lagsAt(ctx, q, { system: q.system });
  const offsets = await loadOffsetTotals(ctx.db, { from: q.from, to: Math.min(q.to, now), system: q.system, env: q.env });
  const secs = rangeSecs(q);
  const queues = new Map<string, { s: QueueSummary; latency: Sketch; payloadSum: number; payloadN: number; groups: Map<string, Set<string>> }>();
  const get = (system: string, topic: string) => {
    const k = `${system}|${topic}`;
    let e = queues.get(k);
    if (!e) {
      e = {
        s: {
          system,
          topic,
          producers: [],
          consumers: [],
          inRate: 0,
          outRate: 0,
          fromOffsets: { inRate: false, outRate: false },
          errors: 0,
          payloadAvg: null,
          queueLatency: latencyOf({}),
          lag: null,
          maxLagSeconds: null,
          trend: null,
        },
        latency: {},
        payloadSum: 0,
        payloadN: 0,
        groups: new Map(),
      };
      queues.set(k, e);
    }
    return e;
  };
  for (const a of nodes.values()) {
    const e = get(a.system, a.destination);
    e.s.errors += a.m.errors;
    if (a.direction === 'out') {
      if (!e.s.producers.includes(a.service)) e.s.producers.push(a.service);
      e.s.inRate += a.m.messages / secs;
      if (a.m.payloadSum > 0) {
        e.payloadSum += a.m.payloadSum;
        e.payloadN += a.m.messages;
      }
    } else {
      e.groups.set(a.group, (e.groups.get(a.group) ?? new Set()).add(a.service));
      e.s.outRate += a.m.messages / secs;
      sketchMerge(e.latency, a.m.edge);
    }
  }
  for (const [k, list] of lags) {
    const [system, topic] = k.split('|') as [string, string];
    const e = get(system, topic);
    for (const l of list) {
      if (l.group && !e.groups.has(l.group)) e.groups.set(l.group, new Set());
      e.s.lag = (e.s.lag ?? 0) + l.lag;
      if (l.lagSeconds !== null && (e.s.maxLagSeconds === null || l.lagSeconds > e.s.maxLagSeconds)) {
        e.s.maxLagSeconds = r1(l.lagSeconds);
        e.s.trend = l.trend;
      }
    }
  }
  // Producers and groups nobody traces: count their messages from the broker offsets instead.
  for (const [k, n] of offsets.produced) {
    const [system, topic] = k.split('|') as [string, string];
    const e = get(system, topic);
    if (n <= 0 || e.s.producers.length) continue;
    e.s.inRate += n / secs;
    e.s.fromOffsets.inRate = true;
  }
  for (const [k, n] of offsets.committed) {
    const [system, topic, ...rest] = k.split('|') as [string, string, ...string[]];
    const group = rest.join('|');
    if (!group) continue;
    const e = get(system, topic);
    const services = e.groups.get(group) ?? new Set<string>();
    if (services.size) continue;
    e.groups.set(group, services);
    if (n <= 0) continue;
    e.s.outRate += n / secs;
    e.s.fromOffsets.outRate = true;
  }
  const search = q.search?.trim().toLowerCase();
  const out = [...queues.values()]
    .map((e) => ({
      ...e.s,
      inRate: r3(e.s.inRate),
      outRate: r3(e.s.outRate),
      errors: r3(e.s.errors),
      producers: e.s.producers.sort(),
      consumers: [...e.groups].map(([group, services]) => ({ group, services: [...services].sort() })).sort((a, b) => a.group.localeCompare(b.group)),
      payloadAvg: e.payloadN > 0 ? r1(e.payloadSum / e.payloadN) : null,
      queueLatency: latencyOf(e.latency),
      lag: e.s.lag === null ? null : r3(e.s.lag),
    }))
    .filter((s) => !search || `${s.system} ${s.topic} ${s.producers.join(' ')} ${s.consumers.map((c) => `${c.group} ${c.services.join(' ')}`).join(' ')}`.toLowerCase().includes(search))
    .sort((a, b) => (b.maxLagSeconds ?? -1) - (a.maxLagSeconds ?? -1) || b.inRate + b.outRate - (a.inRate + a.outRate));
  return { from: q.from, to: q.to, queues: out };
}

export async function queueDetail(ctx: Db, system: string, topic: string, q: Range) {
  const now = q.now ?? Date.now();
  const res = resFor(q.from, q.to, now);
  const from = floorTo(q.from, res * 1000);
  const stats = await loadStats(ctx.db, { res, from, to: q.to, env: q.env, system, destination: topic });
  const pathways = await loadPathways(ctx.db, stats.map((s) => s.pathway));
  const known = await rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_pathways where system = ${system} and destination = ${topic}`);
  if (!stats.length && !known.length) {
    const [any] = await rows(ctx.db, sql`select 1 from dsm_backlog where system = ${system} and topic = ${topic} limit 1`);
    if (!any) return null;
  }
  const secs = rangeSecs(q);
  const nodes = aggregateNodes(stats, pathways);
  const producers = [...nodes.values()]
    .filter((a) => a.direction === 'out')
    .map((a) => ({
      service: a.service,
      messages: r3(a.m.messages),
      rate: r3(a.m.messages / secs),
      errors: r3(a.m.errors),
      payloadAvg: a.m.messages > 0 && a.m.payloadSum > 0 ? r1(a.m.payloadSum / a.m.messages) : null,
      payload: latencyOf(a.m.payload),
      pathways: a.pathways.size,
    }))
    .sort((a, b) => b.messages - a.messages);

  const backlogFrom = Math.max(q.from, now - 2 * 24 * HOUR_MS);
  const data = await loadBacklog(ctx.db, { from: backlogFrom - 30 * MINUTE_MS, to: q.to, system, topic, env: q.env });
  const at = Math.min(q.to, now);
  const rates = await loadRates(ctx.db, at, undefined, { system, topic, env: q.env });
  const current = allGroupLags(data, at, rates).filter((l) => l.topic === topic);
  const step = stepFor(from, q.to, res);
  const bt = bucketTimes(from, q.to, step);
  // Throughput is measured per bucket; the newest one, still filling, over the step before `at` like the
  // others (a partial bucket would dip, or spike when a batch consumer commits in it). Lag charts show
  // each window's peak, at its end.
  const windows = bt.map((t): [number, number] => (t + step <= at ? [t, t + step] : t < at ? [at - step, at] : [at, at]));
  const span = [q.from, at];
  const sum = (list: number[]) => list.reduce((s, v) => s + v, 0);
  const producedByOffsets = producers.length ? null : offsetCounts(data, 'produce', { system, topic, group: '' }, span);
  const producedRates = producedByOffsets ? offsetRates(data, 'produce', { system, topic, group: '' }, windows) : null;
  const consumedRates = new Map<string, number[]>();

  const consumerAgg = new Map<string, { group: string; services: Set<string>; m: Merged }>();
  for (const a of nodes.values()) {
    if (a.direction !== 'in') continue;
    const e = consumerAgg.get(a.group) ?? { group: a.group, services: new Set<string>(), m: emptyMerged() };
    e.services.add(a.service);
    mergeInto(e.m, a.m);
    consumerAgg.set(a.group, e);
  }
  for (const l of current) if (!consumerAgg.has(l.group) && l.group) consumerAgg.set(l.group, { group: l.group, services: new Set(), m: emptyMerged() });
  const groups = [...consumerAgg.values()].map((g) => {
    const lag = current.find((l) => l.group === g.group) ?? (g.group ? undefined : current.find((l) => l.basis === 'depth'));
    const env = lag?.env ?? q.env ?? '';
    const counted = g.services.size || !g.group ? null : offsetCounts(data, 'commit', { system, topic, group: g.group }, span);
    if (counted) consumedRates.set(g.group, offsetRates(data, 'commit', { system, topic, group: g.group }, windows) ?? []);
    const messages = counted ? counted[0]! : g.m.messages;
    return {
      group: g.group,
      services: [...g.services].sort(),
      messages: r3(messages),
      rate: r3(messages / secs),
      fromOffsets: counted !== null,
      errors: r3(g.m.errors),
      unlinked: r3(g.m.unlinked),
      queueLatency: latencyOf(g.m.edge),
      e2e: latencyOf(g.m.path),
      lag: lag ? lagView(lag) : null,
      timeline: lag ? groupLagTimeline(data, { system, topic, group: lag.group, env }, windows, rates).map((p) => ({ t: p.t, lag: p.lag === null ? null : r3(p.lag), lagSeconds: r1(p.lagSeconds) })) : [],
    };
  });
  groups.sort((a, b) => (b.lag?.lagSeconds ?? -1) - (a.lag?.lagSeconds ?? -1) || a.group.localeCompare(b.group));

  const outStats = stats.filter((s) => pathways.get(s.pathway)?.direction === 'out');
  const inStats = stats.filter((s) => pathways.get(s.pathway)?.direction === 'in');
  const { merged: inB } = bucketize(outStats, from, q.to, step);
  const { merged: outB } = bucketize(inStats, from, q.to, step);
  // Traced messages per second in a bucket's window; stats are kept from `from`.
  const tracedRate = (list: StatData[], merged: Merged[], i: number) => {
    const [ws, we] = windows[i]!;
    if (we <= ws) return 0;
    if (we === bt[i]! + step) return merged[i]!.messages / ((we - Math.max(ws, from)) / 1000);
    const start = Math.max(floorTo(ws, res * 1000), from);
    let messages = 0;
    for (const s of list) if (s.ts >= start && s.ts < we) messages += s.messages;
    return messages / Math.max((we - start) / 1000, res);
  };
  const throughput = bt.map((t, i) => ({
    t,
    produced: r3(producedRates ? producedRates[i] ?? 0 : tracedRate(outStats, inB, i)),
    consumed: r3(tracedRate(inStats, outB, i) + sum([...consumedRates.values()].map((c) => c[i] ?? 0))),
    queueP95: latencyOf(outB[i]!.edge).p95,
    payloadAvg: inB[i]!.messages > 0 && inB[i]!.payloadSum > 0 ? r1(inB[i]!.payloadSum / inB[i]!.messages) : null,
  }));
  const payloadAll = emptyMerged();
  for (const s of stats) if (pathways.get(s.pathway)?.direction === 'out') mergeInto(payloadAll, s);

  const [schemas, samples] = await Promise.all([
    rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_schemas where system = ${system} and topic = ${topic} order by last_seen desc limit 50`),
    rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_message_samples where system = ${system} and topic = ${topic} order by at desc, id desc limit 25`),
  ]);
  return {
    from: q.from,
    to: q.to,
    step,
    system,
    topic,
    producers,
    groups,
    throughput,
    payload: { ...latencyOf(payloadAll.payload), avg: payloadAll.messages > 0 && payloadAll.payloadSum > 0 ? r1(payloadAll.payloadSum / payloadAll.messages) : null },
    totals: {
      inRate: r3(producedByOffsets ? producedByOffsets[0]! / secs : producers.reduce((s, p) => s + p.rate, 0)),
      outRate: r3(groups.reduce((s, g) => s + g.rate, 0)),
      fromOffsets: { inRate: producedByOffsets !== null, outRate: consumedRates.size > 0 },
      lag: current.length ? r3(current.reduce((s, l) => s + l.lag, 0)) : null,
      maxLagSeconds: current.length ? r1(Math.max(...current.map((l) => l.lagSeconds ?? 0))) : null,
    },
    schemas: schemas.map((s) => ({
      schemaId: String(s.schema_id),
      name: s.schema_name ? String(s.schema_name) : null,
      type: s.schema_type ? String(s.schema_type) : null,
      services: Array.isArray(s.services) ? (s.services as string[]) : [],
      messages: r3(num(s.messages)),
      firstSeen: ms(s.first_seen),
      lastSeen: ms(s.last_seen),
    })),
    samples: samples.map((s) => ({
      traceId: String(s.trace_id),
      spanId: String(s.span_id),
      service: String(s.service),
      direction: String(s.direction),
      env: String(s.env ?? ''),
      at: ms(s.at),
      partition: numOrNull(s.partition),
      offset: numOrNull(s.msg_offset),
      key: s.message_key ? String(s.message_key) : null,
      payloadBytes: numOrNull(s.payload_bytes),
      schemaId: s.schema_id ? String(s.schema_id) : null,
    })),
  };
}

// ---------------------------------------------------------------- services

export async function serviceStreams(ctx: Db, service: string, q: Range) {
  const now = q.now ?? Date.now();
  const res = resFor(q.from, q.to, now);
  const from = floorTo(q.from, res * 1000);
  const known = (await rows<Record<string, unknown>>(ctx.db, sql`select * from dsm_pathways where service = ${service}`)).map(pathwayFrom);
  const destinations = [...new Map(known.map((p) => [`${p.system}|${p.destination}`, { system: p.system, destination: p.destination }])).values()];
  // Every node on the queues the service uses (its own and the other side's producers and consumers).
  const related = destinations.length
    ? await rows<{ hash: string }>(
        ctx.db,
        sql`select p.hash from dsm_pathways p join jsonb_to_recordset(${jsonParam(destinations)}::jsonb) as k(system text, destination text)
            on p.system = k.system and p.destination = k.destination`,
      )
    : [];
  const touching = related.length ? await loadStats(ctx.db, { res, from, to: q.to, env: q.env, pathways: related.map((r) => r.hash) }) : [];
  const pathways = await loadPathways(ctx.db, touching.map((s) => s.pathway));
  const nodes = aggregateNodes(touching, pathways);
  const lags = await lagsAt(ctx, q);
  const secs = rangeSecs(q);
  const all = [...nodes.values()];
  const inbound = all
    .filter((a) => a.service === service && a.direction === 'in')
    .map((a) => {
      const l = lags.get(`${a.system}|${a.destination}`)?.find((x) => x.group === a.group);
      return {
        system: a.system,
        topic: a.destination,
        group: a.group,
        producers: [...new Set(all.filter((o) => o.direction === 'out' && o.system === a.system && o.destination === a.destination).map((o) => o.service))].sort(),
        messages: r3(a.m.messages),
        rate: r3(a.m.messages / secs),
        errors: r3(a.m.errors),
        unlinked: r3(a.m.unlinked),
        queueLatency: latencyOf(a.m.edge),
        e2e: latencyOf(a.m.path),
        lag: l ? lagView(l) : null,
      };
    });
  const outbound = all
    .filter((a) => a.service === service && a.direction === 'out')
    .map((a) => ({
      system: a.system,
      topic: a.destination,
      consumers: all
        .filter((o) => o.direction === 'in' && o.system === a.system && o.destination === a.destination)
        .map((o) => ({ service: o.service, group: o.group, rate: r3(o.m.messages / secs), queueLatency: latencyOf(o.m.edge) })),
      messages: r3(a.m.messages),
      rate: r3(a.m.messages / secs),
      errors: r3(a.m.errors),
      payloadAvg: a.m.messages > 0 && a.m.payloadSum > 0 ? r1(a.m.payloadSum / a.m.messages) : null,
      serviceTime: latencyOf(a.m.edge),
    }));
  const pathwayCount = new Set(touching.filter((s) => pathways.get(s.pathway)?.chain.some((c) => c.service === service)).map((s) => s.pathway)).size;
  return { service, from: q.from, to: q.to, known: known.length > 0, inbound, outbound, pathways: pathwayCount };
}

// ---------------------------------------------------------------- setup

export async function setupStatus(ctx: Db, now = Date.now()) {
  const hourAgo = new Date(now - HOUR_MS).toISOString();
  const [cps, pathways, dd, backlog, lagMetrics, monitors, systems] = await Promise.all([
    rows<{ state: string; n: unknown }>(ctx.db, sql`select state, count(*) as n from dsm_checkpoints where ingested_at >= ${hourAgo}::timestamptz group by state`),
    rows<{ sources: string; n: unknown }>(ctx.db, sql`select sources, count(*) as n from dsm_pathways group by sources`),
    rows<{ hashes: unknown; pending: unknown; last: unknown }>(
      ctx.db,
      sql`select (select count(*) from dsm_dd_hashes) as hashes, (select count(*) from dsm_dd_pending) as pending,
                 (select max(ts) from dsm_stats where res = 60 and source = 'dd') as last`,
    ),
    rows<{ source: string; queues: unknown; last: unknown }>(
      ctx.db,
      sql`select source, count(distinct system || '/' || topic) as queues, max(ts) as last from dsm_backlog where ts >= ${hourAgo}::timestamptz group by source`,
    ),
    rows<{ name: string }>(ctx.db, sql`select distinct name from metric_series where name = any(${textArray(LAG_METRICS.map((m) => m.name))}::text[])`),
    rows<{ n: unknown }>(ctx.db, sql`select count(*) as n from dsm_monitors`),
    rows<{ system: string; n: unknown; last: unknown }>(ctx.db, sql`select system, count(*) as n, max(last_seen) as last from dsm_pathways group by system order by system`),
  ]);
  const byState = Object.fromEntries(cps.map((r) => [r.state, num(r.n)]));
  return {
    checkpoints: { lastHour: Object.values(byState).reduce((s, n) => s + n, 0), pending: byState.pending ?? 0, linked: byState.done ?? 0, duplicates: byState.dup ?? 0 },
    pathways: { total: pathways.reduce((s, r) => s + num(r.n), 0), bySource: Object.fromEntries(pathways.map((r) => [r.sources, num(r.n)])) },
    datadog: { hashes: num(dd[0]?.hashes), pending: num(dd[0]?.pending), lastStats: dd[0]?.last ? ms(dd[0].last) : null },
    backlog: backlog.map((r) => ({ source: r.source, queues: num(r.queues), last: ms(r.last) })),
    lagMetrics: lagMetrics.map((r) => r.name).sort(),
    monitors: num(monitors[0]?.n),
    systems: systems.map((r) => ({ system: r.system, pathways: num(r.n), lastSeen: ms(r.last) })),
  };
}
