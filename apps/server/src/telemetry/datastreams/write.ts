/** Writers shared by the span processor, Datadog pipeline stats and lag readers. */
import { dsmBacklog, dsmPathways, dsmStats } from '../../db/schema';
import type { DsmNode } from './model';
import { nodeHash } from './model';
import { sketchAddValue, sketchCompact, sketchMerge, sketchMergeSql, type Sketch } from './sketch';
import { bulkInsert, chunks, floorTo, HOUR_MS, iso, MINUTE_MS, type Executor } from './sql';


export type StatsSource = 'spans' | 'dd';

interface StatRow {
  res: number;
  ts: string;
  pathway: string;
  node: string;
  env: string;
  source: string;
  messages: number;
  errors: number;
  unlinked: number;
  edgeLat: Sketch;
  pathLat: Sketch;
  payload: Sketch;
  payloadSum: number;
  sampleTrace: string | null;
  sampleSpan: string | null;
}

const MERGE = (c: string) => `${c} = ${sketchMergeSql(`t.${c}`, `excluded.${c}`)}`;
const upsertStatRows = bulkInsert<StatRow>(
  dsmStats,
  [],
  `on conflict (res, ts, pathway, env, source) do update set
    messages = t.messages + excluded.messages,
    errors = t.errors + excluded.errors,
    unlinked = t.unlinked + excluded.unlinked,
    ${MERGE('edge_lat')}, ${MERGE('path_lat')}, ${MERGE('payload')},
    payload_sum = t.payload_sum + excluded.payload_sum,
    sample_trace = coalesce(excluded.sample_trace, t.sample_trace),
    sample_span = coalesce(excluded.sample_span, t.sample_span)`,
);

export interface MinuteAgg {
  /** Minute start (epoch ms). */
  ts: number;
  pathway: string;
  node: string;
  env: string;
  messages: number;
  errors: number;
  unlinked: number;
  edge: Sketch;
  path: Sketch;
  payload: Sketch;
  payloadSum: number;
}

interface Agg extends MinuteAgg {
  sampleTrace: string | null;
  sampleSpan: string | null;
  sampleScore: number;
}

/** Accumulates per (minute, pathway, env) and writes both the minute and the hour rollup rows. */
export class StatsAccumulator {
  private aggs = new Map<string, Agg>();

  get size(): number {
    return this.aggs.size;
  }

  private agg(atMs: number, pathway: string, node: string, env: string): Agg {
    const ts = floorTo(atMs, MINUTE_MS);
    const key = `${ts}|${pathway}|${env}`;
    let a = this.aggs.get(key);
    if (!a) {
      a = { ts, pathway, node, env, messages: 0, errors: 0, unlinked: 0, edge: {}, path: {}, payload: {}, payloadSum: 0, sampleTrace: null, sampleSpan: null, sampleScore: -1 };
      this.aggs.set(key, a);
    }
    return a;
  }

  /** One observation: `count` messages (already weighted) with optional latencies in ms. */
  add(o: {
    atMs: number;
    pathway: string;
    node: string;
    env: string;
    count: number;
    error?: boolean;
    unlinked?: boolean;
    edgeMs?: number | null;
    pathMs?: number | null;
    payloadBytes?: number | null;
    traceId?: string;
    spanId?: string;
  }): void {
    if (!(o.count > 0)) return;
    const a = this.agg(o.atMs, o.pathway, o.node, o.env);
    a.messages += o.count;
    if (o.error) a.errors += o.count;
    if (o.unlinked) a.unlinked += o.count;
    if (o.edgeMs != null && Number.isFinite(o.edgeMs)) sketchAddValue(a.edge, Math.max(0, o.edgeMs), o.count);
    if (o.pathMs != null && Number.isFinite(o.pathMs)) sketchAddValue(a.path, Math.max(0, o.pathMs), o.count);
    if (o.payloadBytes != null && o.payloadBytes >= 0) {
      sketchAddValue(a.payload, o.payloadBytes, o.count);
      a.payloadSum += o.payloadBytes * o.count;
    }
    if (o.traceId && o.spanId) {
      // Keep the slowest message of the minute as its sample (errors first).
      const score = (o.error ? 1e15 : 0) + (o.pathMs ?? o.edgeMs ?? 0);
      if (score > a.sampleScore) {
        a.sampleScore = score;
        a.sampleTrace = o.traceId;
        a.sampleSpan = o.spanId;
      }
    }
  }

  /** Pre-aggregated sketches (Datadog pipeline stats). */
  addSketches(o: {
    atMs: number;
    pathway: string;
    node: string;
    env: string;
    messages: number;
    edge?: Sketch | null;
    path?: Sketch | null;
    payload?: Sketch | null;
    payloadSum?: number;
  }): void {
    if (!(o.messages > 0)) return;
    const a = this.agg(o.atMs, o.pathway, o.node, o.env);
    a.messages += o.messages;
    sketchMerge(a.edge, o.edge);
    sketchMerge(a.path, o.path);
    sketchMerge(a.payload, o.payload);
    a.payloadSum += o.payloadSum ?? 0;
  }

  /** The minute aggregates (deltas) collected so far, for the data_streams.* metrics. */
  minutes(): readonly MinuteAgg[] {
    return [...this.aggs.values()];
  }

  rows(source: StatsSource): StatRow[] {
    const minute: StatRow[] = [];
    const hours = new Map<string, StatRow>();
    for (const a of this.aggs.values()) {
      const base = {
        pathway: a.pathway,
        node: a.node,
        env: a.env,
        source,
        messages: round(a.messages),
        errors: round(a.errors),
        unlinked: round(a.unlinked),
        payloadSum: round(a.payloadSum),
        sampleTrace: a.sampleTrace,
        sampleSpan: a.sampleSpan,
      };
      minute.push({ ...base, res: 60, ts: iso(a.ts), edgeLat: sketchCompact(a.edge), pathLat: sketchCompact(a.path), payload: sketchCompact(a.payload) });
      const hourTs = floorTo(a.ts, HOUR_MS);
      const hk = `${hourTs}|${a.pathway}|${a.env}`;
      const h = hours.get(hk);
      if (!h) hours.set(hk, { ...base, res: 3600, ts: iso(hourTs), edgeLat: { ...a.edge }, pathLat: { ...a.path }, payload: { ...a.payload } });
      else {
        h.messages = round(h.messages + a.messages);
        h.errors = round(h.errors + a.errors);
        h.unlinked = round(h.unlinked + a.unlinked);
        h.payloadSum = round(h.payloadSum + a.payloadSum);
        sketchMerge(h.edgeLat, a.edge);
        sketchMerge(h.pathLat, a.path);
        sketchMerge(h.payload, a.payload);
        if (a.sampleTrace) {
          h.sampleTrace = a.sampleTrace;
          h.sampleSpan = a.sampleSpan;
        }
      }
    }
    const hourRows = [...hours.values()].map((h) => ({ ...h, edgeLat: sketchCompact(h.edgeLat), pathLat: sketchCompact(h.pathLat), payload: sketchCompact(h.payload) }));
    return [...minute, ...hourRows];
  }
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export async function writeStats(db: Executor, acc: StatsAccumulator, source: StatsSource): Promise<number> {
  const rows = acc.rows(source);
  // Deterministic order keeps concurrent upserts of the same keys from deadlocking on Postgres.
  rows.sort((a, b) => a.res - b.res || a.ts.localeCompare(b.ts) || a.pathway.localeCompare(b.pathway) || a.env.localeCompare(b.env));
  for (const part of chunks(rows, 500)) await db.execute(upsertStatRows(part));
  return rows.length;
}

export interface PathwayRow {
  hash: string;
  parentHash: string;
  node: string;
  service: string;
  direction: string;
  system: string;
  destination: string;
  groupName: string;
  hops: number;
  chain: Record<string, string>[];
  sources: string;
  firstSeen: string;
  lastSeen: string;
}

const upsertPathwayRows = bulkInsert<PathwayRow>(
  dsmPathways,
  [],
  `on conflict (hash) do update set
    first_seen = least(t.first_seen, excluded.first_seen),
    last_seen = greatest(t.last_seen, excluded.last_seen),
    sources = case when t.sources = excluded.sources then t.sources else 'both' end`,
);

export const MAX_CHAIN = 16;

export function pathwayRow(hash: string, parentHash: string, node: DsmNode, parentChain: Record<string, string>[] | null, hops: number, source: StatsSource, atMs: number): PathwayRow {
  const entry = { service: node.service, direction: node.direction, system: node.system, destination: node.destination, group: node.group };
  const chain = [...(parentChain ?? []), entry].slice(-MAX_CHAIN);
  return {
    hash,
    parentHash,
    node: nodeHash(node),
    service: node.service,
    direction: node.direction,
    system: node.system,
    destination: node.destination,
    groupName: node.group,
    hops,
    chain,
    sources: source,
    firstSeen: iso(atMs),
    lastSeen: iso(atMs),
  };
}

export async function writePathways(db: Executor, rows: Iterable<PathwayRow>): Promise<void> {
  const byHash = new Map<string, PathwayRow>();
  for (const r of rows) {
    const cur = byHash.get(r.hash);
    if (!cur) byHash.set(r.hash, r);
    else {
      if (r.firstSeen < cur.firstSeen) cur.firstSeen = r.firstSeen;
      if (r.lastSeen > cur.lastSeen) cur.lastSeen = r.lastSeen;
    }
  }
  const all = [...byHash.values()].sort((a, b) => a.hash.localeCompare(b.hash));
  for (const part of chunks(all, 500)) await db.execute(upsertPathwayRows(part));
}

export type BacklogKind = 'produce' | 'commit' | 'lag' | 'depth' | 'age';
export type BacklogSource = 'dd' | 'spans' | 'metrics' | 'poller' | 'api';

export interface BacklogPoint {
  system: string;
  topic: string;
  group?: string;
  partition?: number;
  kind: BacklogKind;
  env?: string;
  value: number;
  atMs: number;
}

interface BacklogRow {
  system: string;
  topic: string;
  groupName: string;
  partition: number;
  kind: string;
  env: string;
  source: string;
  ts: string;
  value: number;
  at: number;
}

const upsertBacklogRows = bulkInsert<BacklogRow>(
  dsmBacklog,
  [],
  `on conflict (system, topic, group_name, partition, kind, env, source, ts) do update set
    value = case when t.kind in ('produce', 'commit') then greatest(t.value, excluded.value)
                 when excluded.at >= t.at then excluded.value else t.value end,
    at = greatest(t.at, excluded.at)`,
);

/** Offsets keep their maximum per minute; lag, depth and age keep their latest value. */
export async function writeBacklog(db: Executor, points: BacklogPoint[], source: BacklogSource): Promise<number> {
  const byKey = new Map<string, BacklogRow>();
  for (const p of points) {
    if (!Number.isFinite(p.value) || !Number.isFinite(p.atMs) || !p.topic) continue;
    const row: BacklogRow = {
      system: p.system.slice(0, 64),
      topic: p.topic.slice(0, 250),
      groupName: (p.group ?? '').slice(0, 250),
      partition: Number.isInteger(p.partition) ? p.partition! : -1,
      kind: p.kind,
      env: (p.env ?? '').slice(0, 100),
      source,
      ts: iso(floorTo(p.atMs, MINUTE_MS)),
      value: p.value,
      at: p.atMs,
    };
    const key = `${row.system}|${row.topic}|${row.groupName}|${row.partition}|${row.kind}|${row.env}|${row.ts}`;
    const cur = byKey.get(key);
    if (!cur) byKey.set(key, row);
    else if (row.kind === 'produce' || row.kind === 'commit') {
      cur.value = Math.max(cur.value, row.value);
      cur.at = Math.max(cur.at, row.at);
    } else if (row.at >= cur.at) {
      cur.value = row.value;
      cur.at = row.at;
    }
  }
  const rows = [...byKey.values()];
  for (const part of chunks(rows, 500)) await db.execute(upsertBacklogRows(part));
  return rows.length;
}
