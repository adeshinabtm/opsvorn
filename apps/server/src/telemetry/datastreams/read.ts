/** Reads dsm_stats for monitors and the API: Datadog tracer stats win over span-derived stats per node. */
import { sql, type SQL } from 'drizzle-orm';
import { sketchMerge, type Sketch } from './sketch';
import { DSM_RETENTION } from './retention';
import { chunks, HOUR_MS, iso, jsonValue, ms, num, rows, textArray, type Executor } from './sql';


/**
 * A node a Datadog tracer reported in a bucket is counted from those stats only (the span-derived rows of
 * the same node, bucket and env are the same messages seen through sampled spans).
 */
export const PREFER_DD = sql`(s.source = 'dd' or not exists (
  select 1 from dsm_stats d where d.res = s.res and d.ts = s.ts and d.node = s.node and d.env = s.env and d.source = 'dd'))`;

export type Res = 60 | 3600;

/** Minute rows for ranges up to 6 hours inside their retention, hour rows otherwise. */
export function resFor(from: number, to: number, now = Date.now()): Res {
  return to - from <= 6 * HOUR_MS && from >= now - DSM_RETENTION.minuteStatsMs + HOUR_MS ? 60 : 3600;
}

export interface StatFilter {
  res: Res;
  /** [from, to) epoch ms; rows are selected by bucket start. */
  from: number;
  to: number;
  pathways?: string[];
  env?: string;
  service?: string;
  system?: string;
  destination?: string;
  group?: string;
  direction?: 'in' | 'out';
}

export interface StatData {
  ts: number;
  pathway: string;
  node: string;
  env: string;
  source: string;
  messages: number;
  errors: number;
  unlinked: number;
  edge: Sketch;
  path: Sketch;
  payload: Sketch;
  payloadSum: number;
  sampleTrace: string | null;
  sampleSpan: string | null;
}

function filters(f: StatFilter): SQL[] {
  const where: SQL[] = [sql`s.res = ${f.res}`, sql`s.ts >= ${iso(f.from)}::timestamptz`, sql`s.ts < ${iso(f.to)}::timestamptz`];
  if (f.env) where.push(sql`s.env = ${f.env}`);
  if (f.service) where.push(sql`p.service = ${f.service}`);
  if (f.system) where.push(sql`p.system = ${f.system}`);
  if (f.destination) where.push(sql`p.destination = ${f.destination}`);
  if (f.group !== undefined) where.push(sql`p.group_name = ${f.group}`);
  if (f.direction) where.push(sql`p.direction = ${f.direction}`);
  where.push(PREFER_DD);
  return where;
}

/** Stat rows matching the filter (with sketches unless `light`). */
export async function loadStats(db: Executor, f: StatFilter, opts: { light?: boolean } = {}): Promise<StatData[]> {
  const cols = opts.light ? sql`` : sql`, s.edge_lat, s.path_lat, s.payload`;
  const run = async (pathways: string[] | null) =>
    rows<Record<string, unknown>>(
      db,
      sql`select s.ts, s.pathway, s.node, s.env, s.source, s.messages, s.errors, s.unlinked, s.payload_sum, s.sample_trace, s.sample_span${cols}
          from dsm_stats s join dsm_pathways p on p.hash = s.pathway
          where ${sql.join([...filters(f), ...(pathways ? [sql`s.pathway = any(${textArray(pathways)}::text[])`] : [])], sql` and `)}
          order by s.ts`,
    );
  const found: Record<string, unknown>[] = [];
  if (f.pathways) {
    if (!f.pathways.length) return [];
    for (const part of chunks(f.pathways, 2000)) found.push(...(await run(part)));
  } else found.push(...(await run(null)));
  return found.map((r) => ({
    ts: ms(r.ts),
    pathway: String(r.pathway),
    node: String(r.node),
    env: String(r.env ?? ''),
    source: String(r.source),
    messages: num(r.messages),
    errors: num(r.errors),
    unlinked: num(r.unlinked),
    edge: opts.light ? {} : jsonValue<Sketch>(r.edge_lat, {}),
    path: opts.light ? {} : jsonValue<Sketch>(r.path_lat, {}),
    payload: opts.light ? {} : jsonValue<Sketch>(r.payload, {}),
    payloadSum: num(r.payload_sum),
    sampleTrace: r.sample_trace ? String(r.sample_trace) : null,
    sampleSpan: r.sample_span ? String(r.sample_span) : null,
  }));
}

export interface Merged {
  messages: number;
  errors: number;
  unlinked: number;
  edge: Sketch;
  path: Sketch;
  payload: Sketch;
  payloadSum: number;
}

export const emptyMerged = (): Merged => ({ messages: 0, errors: 0, unlinked: 0, edge: {}, path: {}, payload: {}, payloadSum: 0 });

export function mergeInto(into: Merged, r: Pick<StatData, 'messages' | 'errors' | 'unlinked' | 'edge' | 'path' | 'payload' | 'payloadSum'>): Merged {
  into.messages += r.messages;
  into.errors += r.errors;
  into.unlinked += r.unlinked;
  sketchMerge(into.edge, r.edge);
  sketchMerge(into.path, r.path);
  sketchMerge(into.payload, r.payload);
  into.payloadSum += r.payloadSum;
  return into;
}

/** Messages in [from, to) from hour rows, counting partial hours in proportion to their overlap. */
export function overlapMessages(hourRows: Pick<StatData, 'ts' | 'messages'>[], from: number, to: number): number {
  let total = 0;
  for (const r of hourRows) {
    const overlap = Math.min(r.ts + HOUR_MS, to) - Math.max(r.ts, from);
    if (overlap > 0) total += (r.messages * overlap) / HOUR_MS;
  }
  return total;
}

export interface PathwayInfo {
  hash: string;
  parentHash: string;
  node: string;
  service: string;
  direction: 'in' | 'out';
  system: string;
  destination: string;
  group: string;
  hops: number;
  chain: Record<string, string>[];
  sources: string;
  firstSeen: number;
  lastSeen: number;
}

/** "checkout → orders → payments": the services and queues of a pathway chain, in order. */
export function pathwayName(chain: Record<string, string>[]): string {
  const parts: string[] = [];
  const push = (v: string | undefined) => {
    if (v && parts[parts.length - 1] !== v) parts.push(v);
  };
  chain.forEach((c, i) => {
    if (c.direction === 'in') {
      const prev = chain[i - 1];
      if (!prev || prev.direction !== 'out' || prev.destination !== c.destination) push(c.destination);
      push(c.service);
    } else {
      push(c.service);
      push(c.destination);
    }
  });
  return parts.join(' → ');
}

export function pathwayFrom(r: Record<string, unknown>): PathwayInfo {
  return {
    hash: String(r.hash),
    parentHash: String(r.parent_hash ?? ''),
    node: String(r.node),
    service: String(r.service),
    direction: r.direction === 'out' ? 'out' : 'in',
    system: String(r.system),
    destination: String(r.destination),
    group: String(r.group_name ?? ''),
    hops: num(r.hops) || 1,
    chain: jsonValue<Record<string, string>[]>(r.chain, []),
    sources: String(r.sources ?? 'spans'),
    firstSeen: ms(r.first_seen),
    lastSeen: ms(r.last_seen),
  };
}

/** Pathway rows by hash. */
export async function loadPathways(db: Executor, hashes: string[]): Promise<Map<string, PathwayInfo>> {
  const out = new Map<string, PathwayInfo>();
  for (const part of chunks([...new Set(hashes)], 2000)) {
    const found = await rows<Record<string, unknown>>(db, sql`select * from dsm_pathways where hash = any(${textArray(part)}::text[])`);
    for (const r of found) out.set(String(r.hash), pathwayFrom(r));
  }
  return out;
}
