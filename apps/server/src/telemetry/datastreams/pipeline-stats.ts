/**
 * Datadog Data Streams Monitoring compatibility. Tracers with DD_DATA_STREAMS_ENABLED=true send pipeline
 * stats to the agent (`POST /v0.1/pipeline_stats`, gzip msgpack). The wire receiver decodes the body and
 * calls ingestPipelineStats with the decoded object. Points map onto the same nodes and pathways as the
 * span-derived checkpoints (source 'dd' in dsm_stats; reads prefer dd over spans per node and minute, so
 * a service reporting both is never counted twice) and backlogs become offsets in dsm_backlog.
 *
 * Datadog pathway hashes chain over the parent hash, so each one is mapped to an Opsvorn pathway once its
 * parent is known (dsm_dd_hashes). Points whose parent has not been seen yet wait in dsm_dd_pending
 * (dsm.dd-pending loop) and start a new pathway after DD_PENDING_ROOT_AFTER_MS.
 */
import { sql } from 'drizzle-orm';
import { dsmDdPending } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { ddIndexingFor, decodeDdSketch } from './ddsketch';
import { nodeHash, normalizeSystem, pathwayHash, type DsmNode } from './model';
import { sketchCount, sketchMean, type Sketch } from './sketch';
import { bulkInsert, chunks, iso, jsonParam, jsonValue, ms, num, rows, textArray, type Executor } from './sql';
import { emitStatsMetrics } from './metrics';
import { pathwayRow, StatsAccumulator, writeBacklog, writePathways, writeStats, type BacklogPoint, type PathwayRow } from './write';

export const DD_PENDING_ROOT_AFTER_MS = 10 * 60_000;
const MAX_PAST_MS = 24 * 3_600_000;
const MAX_FUTURE_MS = 10 * 60_000;


export interface PipelineStatsMeta {
  /** Env used when the payload has none (the agent's DD_ENV, a request header ...). */
  env?: string | null;
  /** Clock override (tests). */
  now?: number;
}

export interface PipelineStatsResult {
  /** Stats points accepted (mapped now or waiting for their parent). */
  points: number;
  messages: number;
  /** Points mapped to a pathway in this call. */
  mapped: number;
  /** Points waiting for their parent pathway (dsm_dd_pending). */
  pending: number;
  backlogs: number;
  /** Points and backlogs that were malformed, out of range or origin-timestamped duplicates. */
  skipped: number;
}

interface DdPoint {
  id?: number;
  hash: string;
  parent: string;
  node: DsmNode;
  env: string;
  atMs: number;
  count: number;
  edge: Sketch;
  path: Sketch;
  payload: Sketch;
  payloadSum: number;
  receivedAt: number;
}

/** Field access tolerant of key case and Map-decoded objects. */
function field(o: unknown, name: string): unknown {
  if (!o || typeof o !== 'object') return undefined;
  if (o instanceof Map) return o.get(name) ?? o.get(name.toLowerCase());
  const r = o as Record<string, unknown>;
  if (name in r) return r[name];
  const lower = name.toLowerCase();
  for (const k of Object.keys(r)) if (k.toLowerCase() === lower) return r[k];
  return undefined;
}

const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '');
const strArr = (v: unknown): string[] => arr(v).map(str).filter(Boolean);
const clean = (s: string, max = 200) => s.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);

/** uint64 (bigint, number or decimal string; int64-decoded negatives wrap) as a decimal string. */
function u64(v: unknown): string | null {
  try {
    if (typeof v === 'bigint') return (v < 0n ? v + (1n << 64n) : v).toString();
    if (typeof v === 'number' && Number.isFinite(v)) {
      const b = BigInt(Math.trunc(v));
      return (b < 0n ? b + (1n << 64n) : b).toString();
    }
    if (typeof v === 'string' && /^\d{1,20}$/.test(v)) return BigInt(v).toString();
  } catch {
    return null;
  }
  return null;
}

function nsToMs(v: unknown): number | null {
  try {
    if (typeof v === 'bigint') return Number(v / 1_000_000n);
    if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v / 1e6);
    if (typeof v === 'string' && /^\d{1,20}$/.test(v)) return Number(BigInt(v) / 1_000_000n);
  } catch {
    return null;
  }
  return null;
}

function bytesOf(v: unknown): Uint8Array | null {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (Array.isArray(v) && v.every((n) => typeof n === 'number')) return Uint8Array.from(v as number[]);
  if (typeof v === 'string' && v) return Buffer.from(v, 'base64');
  return null;
}

function tagMap(tags: string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const t of tags) {
    const i = t.indexOf(':');
    if (i > 0) m.set(t.slice(0, i).trim().toLowerCase(), t.slice(i + 1).trim());
  }
  return m;
}

/** Queue URLs and ARNs become their last segment, like the span extractor. */
function shortDestination(d: string): string {
  if (d.startsWith('arn:')) return d.slice(d.lastIndexOf(':') + 1);
  if (/^https?:\/\//.test(d)) return d.replace(/\/+$/, '').slice(d.replace(/\/+$/, '').lastIndexOf('/') + 1);
  return d;
}

/** Datadog edge tags (direction:, type:, topic:, exchange:, group:) → an Opsvorn node. */
export function ddNode(service: string, edgeTags: string[]): DsmNode | null {
  const tags = tagMap(edgeTags);
  const direction = tags.get('direction');
  if (direction !== 'in' && direction !== 'out') return null;
  const type = tags.get('type') ?? '';
  const raw = tags.get('topic') || tags.get('exchange') || tags.get('queue') || tags.get('stream') || tags.get('subscription') || '';
  const destination = clean(shortDestination(raw)) || (type === 'internal' ? '(internal)' : '');
  const svc = clean(service);
  if (!destination || !svc) return null;
  return {
    service: svc,
    direction,
    system: normalizeSystem(type || 'unknown'),
    destination,
    group: direction === 'in' ? clean(tags.get('group') || tags.get('consumer_group') || '') : '',
  };
}

/** Backlog tags: type:kafka_produce | kafka_commit | kafka_high_watermark, topic, partition, consumer_group. */
export function ddBacklog(tags: string[], value: unknown, env: string, atMs: number): BacklogPoint | null {
  const t = tagMap(tags);
  const v = typeof value === 'bigint' ? Number(value) : typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  const topic = clean(t.get('topic') ?? '');
  const partition = Number(t.get('partition'));
  if (!Number.isFinite(v) || v < 0 || !topic) return null;
  const base = { system: 'kafka', topic, partition: Number.isInteger(partition) ? partition : -1, env, atMs };
  switch (t.get('type')) {
    // The produce offset is the offset of the last record written; the high watermark is the next one.
    case 'kafka_produce':
      return { ...base, kind: 'produce', value: v + 1 };
    case 'kafka_high_watermark':
      return { ...base, kind: 'produce', value: v };
    case 'kafka_commit': {
      const group = clean(t.get('consumer_group') ?? t.get('group') ?? '');
      return group ? { ...base, group, kind: 'commit', value: v } : null;
    }
    default:
      return null;
  }
}

const insertPending = bulkInsert<{
  ddHash: string;
  ddParent: string;
  node: DsmNode;
  env: string;
  ts: string;
  messages: number;
  edgeLat: Sketch;
  pathLat: Sketch;
  payload: Sketch;
  payloadSum: number;
  receivedAt: string;
}>(dsmDdPending, ['id'], '');

/** Maps ingested Datadog stats points; the caller passes the points decoded from one payload. */
export async function ingestPipelineStats(ctx: Pick<Ctx, 'db' | 'log'>, payload: unknown, meta: PipelineStatsMeta = {}): Promise<PipelineStatsResult> {
  const now = meta.now ?? Date.now();
  const result: PipelineStatsResult = { points: 0, messages: 0, mapped: 0, pending: 0, backlogs: 0, skipped: 0 };
  if (!payload || typeof payload !== 'object') return result;
  const env = clean(str(field(payload, 'Env')) || meta.env || '', 100);
  const service = str(field(payload, 'Service'));
  const indexing = ddIndexingFor(str(field(payload, 'Lang')));
  const points: DdPoint[] = [];
  const backlog: BacklogPoint[] = [];
  for (const bucket of arr(field(payload, 'Stats'))) {
    const stats = arr(field(bucket, 'Stats'));
    const backlogs = arr(field(bucket, 'Backlogs'));
    const startMs = nsToMs(field(bucket, 'Start'));
    const durationMs = nsToMs(field(bucket, 'Duration')) ?? 10_000;
    if (startMs === null || startMs < now - MAX_PAST_MS || startMs > now + MAX_FUTURE_MS) {
      result.skipped += stats.length + backlogs.length;
      continue;
    }
    // Every checkpoint is reported twice: in the bucket of its own time ("current") and in the bucket of
    // its pathway's start ("origin"). Only the current copy is used.
    const bucketOrigin = str(field(bucket, 'TimestampType')).toLowerCase() === 'origin';
    for (const p of stats) {
      if (bucketOrigin || str(field(p, 'TimestampType')).toLowerCase() === 'origin') {
        result.skipped++;
        continue;
      }
      const hash = u64(field(p, 'Hash'));
      const parent = u64(field(p, 'ParentHash')) ?? '0';
      const node = ddNode(str(field(p, 'Service')) || service, strArr(field(p, 'EdgeTags')));
      if (!hash || hash === '0' || !node) {
        result.skipped++;
        continue;
      }
      const path: Sketch = {};
      const edge: Sketch = {};
      const size: Sketch = {};
      let count = 0;
      try {
        const pl = bytesOf(field(p, 'PathwayLatency'));
        const el = bytesOf(field(p, 'EdgeLatency'));
        const ps = bytesOf(field(p, 'PayloadSize'));
        // Latencies are in seconds; stats keep milliseconds.
        if (pl) count = decodeDdSketch(pl, path, { scale: 1000, indexing });
        if (el) count = Math.max(count, decodeDdSketch(el, edge, { scale: 1000, indexing }));
        if (ps) count = Math.max(count, decodeDdSketch(ps, size, { scale: 1, indexing }));
      } catch {
        result.skipped++;
        continue;
      }
      if (!(count > 0)) {
        result.skipped++;
        continue;
      }
      points.push({ hash, parent, node, env, atMs: startMs, count, edge, path, payload: size, payloadSum: (sketchMean(size) ?? 0) * sketchCount(size), receivedAt: now });
    }
    for (const b of backlogs) {
      const point = ddBacklog(strArr(field(b, 'Tags')), field(b, 'Value'), env, Math.min(now, startMs + durationMs));
      if (point) backlog.push(point);
      else result.skipped++;
    }
  }
  result.points = points.length;
  result.messages = points.reduce((s, p) => s + p.count, 0);
  result.backlogs = backlog.length;
  if (!points.length && !backlog.length) return result;

  const { mapped, unresolved } = await resolvePoints(ctx.db, points, () => false);
  result.mapped = mapped.length;
  result.pending = unresolved.length;
  const written = await ctx.db.transaction(async (tx) => {
    const acc = await writeResolved(tx, mapped, now);
    for (const part of chunks(unresolved, 500)) {
      await tx.execute(
        insertPending(
          part.map((p) => ({
            ddHash: p.hash,
            ddParent: p.parent,
            node: p.node,
            env: p.env,
            ts: iso(p.atMs),
            messages: p.count,
            edgeLat: p.edge,
            pathLat: p.path,
            payload: p.payload,
            payloadSum: p.payloadSum,
            receivedAt: iso(p.receivedAt),
          })),
        ),
      );
    }
    if (backlog.length) await writeBacklog(tx, backlog, 'dd');
    return acc;
  });
  if (written) await emitStatsMetrics(ctx, written, 'dd', now);
  return result;
}

interface Mapped {
  point: DdPoint;
  pathway: string;
  /** Set when this call created the mapping (a new pathway row is written). */
  row: PathwayRow | null;
}

/**
 * Maps points to Opsvorn pathways: a known hash keeps its pathway; otherwise the pathway extends the
 * parent's (resolved from dsm_dd_hashes or from points earlier in the same batch). Points whose parent is
 * unknown stay unresolved unless `asRoot` says to start a new pathway.
 */
async function resolvePoints(db: Executor, points: DdPoint[], asRoot: (p: DdPoint) => boolean): Promise<{ mapped: Mapped[]; unresolved: DdPoint[] }> {
  const mapping = new Map<string, string>();
  const hashes = [...new Set(points.flatMap((p) => [p.hash, p.parent]).filter((h) => h !== '0'))];
  for (const part of chunks(hashes, 2000)) {
    for (const r of await rows<{ dd_hash: string; pathway: string }>(db, sql`select dd_hash, pathway from dsm_dd_hashes where dd_hash = any(${textArray(part)}::text[])`)) {
      mapping.set(r.dd_hash, r.pathway);
    }
  }
  const parents = new Map<string, { chain: Record<string, string>[]; hops: number }>();
  const known = [...new Set(points.map((p) => mapping.get(p.parent)).filter((h): h is string => !!h))];
  for (const part of chunks(known, 2000)) {
    for (const r of await rows<{ hash: string; chain: unknown; hops: unknown }>(db, sql`select hash, chain, hops from dsm_pathways where hash = any(${textArray(part)}::text[])`)) {
      parents.set(r.hash, { chain: jsonValue<Record<string, string>[]>(r.chain, []), hops: num(r.hops) || 1 });
    }
  }

  const mapped: Mapped[] = [];
  let pending = [...points].sort((a, b) => a.atMs - b.atMs);
  for (let pass = 0; pending.length && pass < 64; pass++) {
    const next: DdPoint[] = [];
    for (const p of pending) {
      const existing = mapping.get(p.hash);
      if (existing) {
        mapped.push({ point: p, pathway: existing, row: null });
        continue;
      }
      const parentPathway = p.parent === '0' ? '' : mapping.get(p.parent);
      if (parentPathway === undefined) {
        next.push(p);
        continue;
      }
      const pathway = pathwayHash(parentPathway, p.node);
      const up = parentPathway ? parents.get(parentPathway) : undefined;
      const hops = (up?.hops ?? 0) + 1;
      const row = pathwayRow(pathway, parentPathway, p.node, up?.chain ?? null, hops, 'dd', p.atMs);
      parents.set(pathway, { chain: row.chain, hops });
      mapping.set(p.hash, pathway);
      mapped.push({ point: p, pathway, row });
    }
    if (next.length === pending.length) {
      // No progress: points old enough start a new pathway (their parent never reported).
      const roots = next.filter(asRoot);
      if (!roots.length) {
        pending = next;
        break;
      }
      for (const p of roots) p.parent = '0';
    }
    pending = next;
  }
  return { mapped, unresolved: pending };
}

async function writeResolved(tx: Executor, mapped: Mapped[], now: number): Promise<StatsAccumulator | null> {
  if (!mapped.length) return null;
  const acc = new StatsAccumulator();
  for (const m of mapped) {
    acc.addSketches({
      atMs: m.point.atMs,
      pathway: m.pathway,
      node: nodeHash(m.point.node),
      env: m.point.env,
      messages: m.point.count,
      edge: m.point.edge,
      path: m.point.path,
      payload: m.point.payload,
      payloadSum: m.point.payloadSum,
    });
  }
  const created = mapped.filter((m) => m.row).map((m) => m.row!);
  await writePathways(tx, created);
  const touched = [...new Set(mapped.filter((m) => !m.row).map((m) => m.pathway))];
  for (const part of chunks(touched, 1000)) {
    await tx.execute(sql`
      update dsm_pathways set last_seen = greatest(last_seen, ${iso(now)}::timestamptz),
        sources = case when sources = 'dd' then sources else 'both' end
      where hash = any(${textArray(part)}::text[])`);
  }
  const hashes = new Map<string, { ddHash: string; ddParent: string; pathway: string }>();
  for (const m of mapped) hashes.set(m.point.hash, { ddHash: m.point.hash, ddParent: m.point.parent, pathway: m.pathway });
  const list = [...hashes.values()].sort((a, b) => a.ddHash.localeCompare(b.ddHash));
  for (const part of chunks(list, 1000)) {
    await tx.execute(sql`
      insert into dsm_dd_hashes (dd_hash, dd_parent, pathway, last_seen)
      select r."ddHash", r."ddParent", r."pathway", ${iso(now)}::timestamptz
      from jsonb_to_recordset(${jsonParam(part)}::jsonb) as r("ddHash" text, "ddParent" text, "pathway" text)
      on conflict (dd_hash) do update set last_seen = excluded.last_seen`);
  }
  await writeStats(tx, acc, 'dd');
  return acc;
}

/** dsm.dd-pending: maps waiting points whose parent arrived since, or that waited long enough. */
export async function resolveDdPending(ctx: Pick<Ctx, 'db'>, opts: { now?: number; limit?: number } = {}): Promise<{ mapped: number; remaining: number }> {
  const now = opts.now ?? Date.now();
  const found = await rows(
    ctx.db,
    sql`select id, dd_hash, dd_parent, node, env, ts, messages, edge_lat, path_lat, payload, payload_sum, received_at
        from dsm_dd_pending order by id limit ${opts.limit ?? 5000}`,
  );
  if (!found.length) return { mapped: 0, remaining: 0 };
  const points: DdPoint[] = found.map((r) => ({
    id: num(r.id),
    hash: String(r.dd_hash),
    parent: String(r.dd_parent),
    node: jsonValue<DsmNode>(r.node, { service: '', direction: 'in', system: '', destination: '', group: '' }),
    env: String(r.env ?? ''),
    atMs: ms(r.ts),
    count: num(r.messages),
    edge: jsonValue<Sketch>(r.edge_lat, {}),
    path: jsonValue<Sketch>(r.path_lat, {}),
    payload: jsonValue<Sketch>(r.payload, {}),
    payloadSum: num(r.payload_sum),
    receivedAt: ms(r.received_at),
  }));
  const { mapped, unresolved } = await resolvePoints(ctx.db, points, (p) => now - p.receivedAt >= DD_PENDING_ROOT_AFTER_MS);
  if (!mapped.length) return { mapped: 0, remaining: unresolved.length };
  const written = await ctx.db.transaction(async (tx) => {
    const acc = await writeResolved(tx, mapped, now);
    const ids = mapped.map((m) => m.point.id!).filter((id) => Number.isFinite(id));
    for (const part of chunks(ids, 2000)) await tx.execute(sql`delete from dsm_dd_pending where id = any(${`{${part.join(',')}}`}::bigint[])`);
    return acc;
  });
  if (written) await emitStatsMetrics(ctx, written, 'dd', now);
  return { mapped: mapped.length, remaining: unresolved.length };
}
