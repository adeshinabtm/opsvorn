// Log queries: search with keyset paging, single logs and their context, the status histogram,
// facets, field discovery and patterns.
import { and, asc, desc, eq, gte, lt, sql, type SQL } from 'drizzle-orm';
import { logs } from '../../db/schema';
import type { SearchNode } from '../../shared/search';
import type { Ctx } from '../../engine/context';
import { badRequest } from '../../lib/util';
import {
  LOG_DEFAULT_FACETS,
  LOG_LIMITS,
  LOG_STATUSES,
  type LogContextResponse,
  type LogEntry,
  type LogFacet,
  type LogFacetsResponse,
  type LogField,
  type LogFieldsResponse,
  type LogFieldType,
  type LogHistogramResponse,
  type LogPattern,
  type LogPatternsResponse,
  type LogSearchResponse,
  type LogSort,
  type LogStatus,
} from '../../shared/logs';
import { isPlainObject } from './attrs';
import { LOG_ENTRY_COLUMNS, type LogEntryRow, rowToEntry } from './entry';
import { bucketMs, bucketSql, bucketStarts, checkFieldName, clampRange, logFieldExpr, logWhere, numericSql, parseLogQuery, pickStep, type TimeRange, tsMs } from './fields';
import { logTemplate } from './fingerprint';
import { rows as resultRows } from './sqlrows';

const clampInt = (v: unknown, def: number, min: number, max: number) => {
  const n = Number(v);
  if (v === undefined || v === null || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

// ------------------------------------------------------------------------------------- search

interface Cursor {
  sort: LogSort;
  ts: number;
  id: string;
}

export function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify([c.sort === 'asc' ? 1 : 0, c.ts, c.id])).toString('base64url');
}

export function decodeCursor(raw: string): Cursor {
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(v) && v.length === 3 && (v[0] === 0 || v[0] === 1) && Number.isFinite(v[1]) && typeof v[2] === 'string' && /^\d{1,19}$/.test(v[2])) {
      return { sort: v[0] === 1 ? 'asc' : 'desc', ts: v[1] as number, id: v[2] };
    }
  } catch {
    // fall through
  }
  throw badRequest('Invalid cursor');
}

export interface SearchLogsOptions {
  query?: string | null;
  from: number;
  to: number;
  limit?: number;
  cursor?: string | null;
  sort?: LogSort;
}

/** True when the GIN full-text index can drive the query: every match must contain an indexed word or phrase. */
export function isTextDriven(node: SearchNode): boolean {
  switch (node.type) {
    case 'text':
      return !node.wildcard && /[\p{L}\p{N}]/u.test(node.value);
    case 'and':
      return node.children.some(isTextDriven);
    case 'or':
      return node.children.length > 0 && node.children.every(isTextDriven);
    default:
      return false;
  }
}

/** Full-text searches over long ranges first look at the newest (or oldest) slice of this size or 1/16 of the range. */
const TEXT_SLICE_MS = 15 * 60_000;

export async function searchLogs(ctx: Ctx, opts: SearchLogsOptions): Promise<LogSearchResponse> {
  const node = parseLogQuery(opts.query);
  const range = clampRange(opts.from, opts.to);
  const sort: LogSort = opts.sort ?? 'desc';
  const limit = clampInt(opts.limit, LOG_LIMITS.defaultSearchLimit, 1, LOG_LIMITS.maxSearchLimit);
  const conds: SQL[] = [logWhere(node, range)];
  let lo = range.from;
  let hi = range.to;
  if (opts.cursor) {
    const c = decodeCursor(opts.cursor);
    if (c.sort !== sort) throw badRequest('The cursor belongs to a search with another sort order');
    const at = new Date(c.ts);
    conds.push(sort === 'desc' ? sql`(${logs.ts}, ${logs.id}) < (${at}, ${c.id}::bigint)` : sql`(${logs.ts}, ${logs.id}) > (${at}, ${c.id}::bigint)`);
    if (sort === 'desc') hi = Math.min(hi, Math.floor(c.ts) + 1);
    else lo = Math.max(lo, Math.floor(c.ts));
  }
  const desc_ = sort === 'desc';
  const select = (where: SQL[], orderBy: SQL[], n: number) =>
    ctx.db
      .select(LOG_ENTRY_COLUMNS)
      .from(logs)
      .where(and(...where))
      .orderBy(...orderBy)
      .limit(n) as Promise<LogEntryRow[]>;
  const order = desc_ ? [desc(logs.ts), desc(logs.id)] : [asc(logs.ts), asc(logs.id)];
  let list: LogEntryRow[];
  const slice = Math.max(TEXT_SLICE_MS, Math.ceil((hi - lo) / 16));
  if (isTextDriven(node) && hi - lo > 2 * slice) {
    // Planners walk the time index hoping to meet `limit` matches early, which scans the whole range
    // when a word is rare. So read the newest slice that way (bounded), then the rest ordered by an
    // expression the time index cannot provide, which lets the full-text index drive the scan.
    const split = new Date(desc_ ? hi - slice : lo + slice);
    list = await select([...conds, desc_ ? gte(logs.ts, split) : lt(logs.ts, split)], order, limit + 1);
    if (list.length <= limit) {
      const shifted = sql`(${logs.ts} + interval '0 seconds')`;
      const rest = await select(
        [...conds, desc_ ? lt(logs.ts, split) : gte(logs.ts, split)],
        desc_ ? [sql`${shifted} desc`, desc(logs.id)] : [sql`${shifted} asc`, asc(logs.id)],
        limit + 1 - list.length,
      );
      list = list.concat(rest);
    }
  } else {
    list = await select(conds, order, limit + 1);
  }
  const more = list.length > limit;
  const page = more ? list.slice(0, limit) : list;
  const last = page[page.length - 1];
  return {
    logs: page.map(rowToEntry),
    nextCursor: more && last ? encodeCursor({ sort, ts: Number(last.ts), id: String(last.id) }) : null,
  };
}

// ------------------------------------------------------------------------------------- single logs

const isLogId = (id: string) => /^\d{1,19}$/.test(id) && BigInt(id) <= 9223372036854775807n;

export async function getLog(ctx: Ctx, id: string): Promise<LogEntry | null> {
  if (!isLogId(id)) return null;
  const [row] = (await ctx.db
    .select(LOG_ENTRY_COLUMNS)
    .from(logs)
    .where(sql`${logs.id} = ${id}::bigint`)
    .limit(1)) as LogEntryRow[];
  return row ? rowToEntry(row) : null;
}

export async function logContext(ctx: Ctx, id: string, opts: { before?: number; after?: number } = {}): Promise<LogContextResponse | null> {
  const log = await getLog(ctx, id);
  if (!log) return null;
  const before = clampInt(opts.before, 20, 0, 200);
  const after = clampInt(opts.after, 20, 0, 200);
  const by: LogContextResponse['by'] = log.host ? 'host' : log.service ? 'service' : 'all';
  const scope = by === 'host' ? eq(logs.host, log.host!) : by === 'service' ? eq(logs.service, log.service!) : undefined;
  const at = new Date(log.timestamp);
  const [older, newer] = await Promise.all([
    before === 0
      ? []
      : ctx.db
          .select(LOG_ENTRY_COLUMNS)
          .from(logs)
          .where(and(scope, sql`(${logs.ts}, ${logs.id}) < (${at}, ${id}::bigint)`))
          .orderBy(desc(logs.ts), desc(logs.id))
          .limit(before),
    after === 0
      ? []
      : ctx.db
          .select(LOG_ENTRY_COLUMNS)
          .from(logs)
          .where(and(scope, sql`(${logs.ts}, ${logs.id}) > (${at}, ${id}::bigint)`))
          .orderBy(asc(logs.ts), asc(logs.id))
          .limit(after),
  ]);
  return {
    log,
    before: (older as LogEntryRow[]).map(rowToEntry).reverse(),
    after: (newer as LogEntryRow[]).map(rowToEntry),
    by,
  };
}

// ------------------------------------------------------------------------------------- histogram

export async function logHistogram(ctx: Ctx, opts: { query?: string | null; from: number; to: number; step?: number | null }): Promise<LogHistogramResponse> {
  const node = parseLogQuery(opts.query);
  const range = clampRange(opts.from, opts.to);
  const step = pickStep(range, opts.step);
  const res = await ctx.db.execute(sql`
    select ${bucketMs(sql`s.b`)} as b, s.status, count(*)::int as n
    from (select ${bucketSql(step)} as b, ${logs.status} as status from ${logs} where ${logWhere(node, range)}) s
    group by s.b, s.status`);
  const buckets = bucketStarts(range, step);
  const index = new Map(buckets.map((t, i) => [t, i]));
  const counts = new Map<string, number[]>();
  let total = 0;
  for (const r of resultRows<{ b: number | string; status: string; n: number }>(res)) {
    const i = index.get(Number(r.b));
    if (i === undefined) continue;
    let arr = counts.get(r.status);
    if (!arr) {
      arr = new Array<number>(buckets.length).fill(0);
      counts.set(r.status, arr);
    }
    arr[i]! += r.n;
    total += r.n;
  }
  const order = [...LOG_STATUSES] as string[];
  const statuses = [...counts.keys()].sort((a, b) => rank(order, a) - rank(order, b));
  return {
    from: buckets[0] ?? range.from,
    to: range.to,
    step,
    total,
    series: statuses.map((status) => ({
      status: status as LogStatus,
      points: buckets.map((t, i) => [t, counts.get(status)![i]!] as [number, number]),
    })),
  };
}

function rank(order: string[], v: string) {
  const i = order.indexOf(v);
  return i === -1 ? order.length : i;
}

// ------------------------------------------------------------------------------------- facets

export interface FacetsOptions {
  query?: string | null;
  from: number;
  to: number;
  facets?: string[];
  limit?: number;
  /** Override the sample size (tests). */
  sampleSize?: number;
}

export async function logFacets(ctx: Ctx, opts: FacetsOptions): Promise<LogFacetsResponse> {
  const node = parseLogQuery(opts.query);
  const range = clampRange(opts.from, opts.to);
  const limit = clampInt(opts.limit, 10, 1, 50);
  const sampleSize = opts.sampleSize ?? LOG_LIMITS.facetSampleSize;
  const fields: string[] = [];
  for (const f of [...LOG_DEFAULT_FACETS, ...(opts.facets ?? [])]) {
    const problem = checkFieldName(f);
    if (problem) throw badRequest(problem);
    const name = logFieldExpr(f).field;
    if (!fields.includes(name)) fields.push(name);
  }
  // Facet expressions run against the sample (aliased "logs"; its columns mirror the table). One
  // pass per facet: group by value, then window functions over the groups give the distinct count,
  // the number of logs having the field and the numeric range.
  const branches = fields.map((f, i) => {
    const e = logFieldExpr(f);
    return sql`(select ${i}::int as f, v, n, (count(*) over ())::int as d, (sum(n) over ())::int as present,
        (sum(case when num is null then 0 else n end) over ())::int as numeric, min(num) over () as lo, max(num) over () as hi
      from (select v, count(*)::int as n, ${numericSql(sql`v`)} as num from (select ${e.text} as v from s as logs) x where v is not null group by v) g
      order by n desc, v limit ${limit})`;
  });
  const message = fields.includes('message') ? sql`${logs.message}` : sql`null::text`;
  const res = await ctx.db.execute(sql`
    with s as materialized (
      select ${logs.ts} as ts, ${logs.status} as status, ${logs.service} as service, ${logs.host} as host, ${logs.source} as source,
        ${logs.env} as env, ${message} as message, ${logs.traceId} as trace_id, ${logs.spanId} as span_id,
        ${logs.fingerprint} as fingerprint, ${logs.attributes} as attributes, ${logs.tags} as tags
      from ${logs} where ${logWhere(node, range)} order by ${logs.ts} desc limit ${sampleSize + 1}
    ),
    meta as (select count(*)::int as total, (extract(epoch from min(ts)) * 1000)::float8 as oldest from s)
    select -1 as f, null::text as v, total as n, null::int as d, null::int as present, null::int as numeric, oldest as lo, null::float8 as hi from meta
    union all ${sql.join(branches, sql` union all `)}`);
  const facets: LogFacet[] = fields.map((field) => ({ field, values: [], distinct: 0, present: 0, numeric: null }));
  let total = 0;
  let oldest: number | null = null;
  type Row = { f: number; v: string | null; n: number; d: number | null; present: number | null; numeric: number | null; lo: number | null; hi: number | null };
  for (const r of resultRows<Row>(res)) {
    if (r.f === -1) {
      total = r.n;
      oldest = r.lo === null ? null : Number(r.lo);
      continue;
    }
    const facet = facets[r.f];
    if (!facet) continue;
    facet.values.push({ value: r.v ?? '', count: r.n });
    if (facet.values.length > 1) continue;
    facet.distinct = r.d ?? 0;
    facet.present = r.present ?? 0;
    if (facet.present > 0 && r.numeric === r.present && r.lo !== null && r.hi !== null) facet.numeric = { min: Number(r.lo), max: Number(r.hi) };
  }
  for (const facet of facets) facet.values.sort((a, b) => b.count - a.count || a.value.localeCompare(b.value));
  const sampled = total > sampleSize;
  return { facets, total: Math.min(total, sampleSize), sampled, sampleFrom: sampled ? oldest : null };
}

// ------------------------------------------------------------------------------------- fields

const RESERVED_FIELDS: Array<{ field: string; key: keyof LogEntry }> = [
  { field: 'status', key: 'status' },
  { field: 'service', key: 'service' },
  { field: 'host', key: 'host' },
  { field: 'source', key: 'source' },
  { field: 'env', key: 'env' },
  { field: 'trace_id', key: 'traceId' },
  { field: 'span_id', key: 'spanId' },
];

const FIELD_SAMPLE = 2000;
const MAX_FIELDS = 500;

function typeOf(v: unknown): LogFieldType {
  if (Array.isArray(v)) return 'array';
  if (isPlainObject(v)) return 'object';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'boolean') return 'boolean';
  return 'string';
}

export async function logFields(ctx: Ctx, opts: { query?: string | null; from: number; to: number }): Promise<LogFieldsResponse> {
  const node = parseLogQuery(opts.query);
  const range = clampRange(opts.from, opts.to);
  const list = (await ctx.db
    .select(LOG_ENTRY_COLUMNS)
    .from(logs)
    .where(logWhere(node, range))
    .orderBy(desc(logs.ts))
    .limit(FIELD_SAMPLE)) as LogEntryRow[];
  interface Acc {
    kind: LogField['kind'];
    types: Set<LogFieldType>;
    count: number;
    /** The log counted last: a column repeated as a tag counts once. */
    log: number;
    examples: Set<string>;
  }
  const acc = new Map<string, Acc>();
  let log = 0;
  const add = (field: string, kind: LogField['kind'], value: unknown) => {
    let a = acc.get(field);
    if (!a) {
      if (acc.size >= MAX_FIELDS * 2) return;
      a = { kind, types: new Set(), count: 0, log: 0, examples: new Set() };
      acc.set(field, a);
    }
    if (a.log !== log) a.count++;
    a.log = log;
    a.types.add(typeOf(value));
    if (a.examples.size < 3 && value !== null && typeof value !== 'object') {
      const s = String(value);
      if (s.length <= 200) a.examples.add(s);
    }
  };
  const walk = (value: unknown, path: string, depth: number) => {
    if (isPlainObject(value) && depth < 8 && Object.keys(value).length > 0) {
      for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k, depth + 1);
    } else if (path) add(`@${path}`, 'attribute', value);
  };
  for (const row of list) {
    log++;
    const entry = rowToEntry(row);
    for (const { field, key } of RESERVED_FIELDS) {
      const v = entry[key];
      if (v !== null && v !== undefined && v !== '') add(field, 'reserved', v);
    }
    for (const [k, v] of Object.entries(entry.tags)) add(k, 'tag', v);
    walk(entry.attributes, '', 0);
  }
  const n = list.length;
  const kindRank = { reserved: 0, tag: 1, attribute: 2 } as const;
  const fields: LogField[] = [...acc.entries()]
    .map(([field, a]) => ({ field, kind: a.kind, types: [...a.types].sort(), frequency: n ? a.count / n : 0, examples: [...a.examples] }))
    .sort((a, b) => kindRank[a.kind] - kindRank[b.kind] || b.frequency - a.frequency || a.field.localeCompare(b.field))
    .slice(0, MAX_FIELDS);
  return { fields, sampleSize: n };
}

// ------------------------------------------------------------------------------------- patterns

const SPARK_BUCKETS = 24;

export interface PatternsOptions {
  query?: string | null;
  from: number;
  to: number;
  limit?: number;
  sampleSize?: number;
}

export async function logPatterns(ctx: Ctx, opts: PatternsOptions): Promise<LogPatternsResponse> {
  const node = parseLogQuery(opts.query);
  const range = clampRange(opts.from, opts.to);
  const limit = clampInt(opts.limit, 50, 1, 200);
  const sampleSize = opts.sampleSize ?? LOG_LIMITS.patternSampleSize;
  // Every CTE is materialized: the correlated subqueries below would otherwise re-run them per pattern.
  const res = await ctx.db.execute(sql`
    with s as materialized (
      select ${logs.id} as id, ${tsMs} as t, ${logs.status} as status, ${logs.service} as service, coalesce(${logs.fingerprint}, '') as fp
      from ${logs} where ${logWhere(node, range)} order by ${logs.ts} desc limit ${sampleSize + 1}
    ),
    meta as materialized (
      select count(*)::int as total,
        case when count(*) > ${sampleSize} then min(t) else ${range.from}::float8 end as start
      from s
    ),
    top as materialized (
      select fp, count(*)::int as n, min(t) as first_t, max(t) as last_t, max(id) as sample_id
      from s group by fp order by n desc, fp limit ${limit}
    ),
    g as materialized (
      select fp, status, service, b, grouping(status, service, b)::int as k, count(*)::int as n
      from (
        select s.fp, s.status, s.service,
          least(${SPARK_BUCKETS - 1}, greatest(0, floor((s.t - meta.start) / greatest(1, (${range.to}::float8 - meta.start) / ${SPARK_BUCKETS}))))::int as b
        from s cross join meta where s.fp in (select fp from top)
      ) x
      group by grouping sets ((fp, status), (fp, service), (fp, b))
    )
    select top.fp, top.n, top.first_t, top.last_t, top.sample_id::text as sample_id, meta.total, meta.start,
      (select ${logs.message} from ${logs} where ${logs.id} = top.sample_id) as message,
      (select json_object_agg(g.status, g.n) from g where g.fp = top.fp and g.k = 3 and g.status is not null) as statuses,
      (select json_agg(g.service order by g.n desc, g.service) from g where g.fp = top.fp and g.k = 5 and g.service is not null) as services,
      (select json_agg(json_build_array(g.b, g.n)) from g where g.fp = top.fp and g.k = 6) as spark
    from top cross join meta
    order by top.n desc, top.fp`);
  type Row = {
    fp: string;
    n: number;
    first_t: number | string;
    last_t: number | string;
    sample_id: string;
    total: number;
    start: number | string;
    message: string | null;
    statuses: Record<string, number> | string | null;
    services: string[] | string | null;
    spark: Array<[number, number]> | string | null;
  };
  const json = <T>(v: T | string | null): T | null => (typeof v === 'string' ? (JSON.parse(v) as T) : v);
  const list = resultRows<Row>(res);
  const total = list[0]?.total ?? 0;
  const start = list[0] ? Number(list[0].start) : range.from;
  const sampled = total > sampleSize;
  const patterns: LogPattern[] = list.map((r) => {
    const sparkline = new Array<number>(SPARK_BUCKETS).fill(0);
    for (const [b, n] of json(r.spark) ?? []) if (b >= 0 && b < SPARK_BUCKETS) sparkline[b]! += n;
    const message = r.message ?? '';
    return {
      fingerprint: r.fp,
      template: logTemplate(message),
      sample: message.length > 2000 ? `${message.slice(0, 2000)}…` : message,
      sampleId: r.sample_id,
      count: r.n,
      statuses: json(r.statuses) ?? {},
      services: (json(r.services) ?? []).slice(0, 10),
      firstSeen: new Date(Number(r.first_t)).toISOString(),
      lastSeen: new Date(Number(r.last_t)).toISOString(),
      sparkline,
    };
  });
  return {
    patterns,
    total: Math.min(total, sampleSize),
    sampled,
    sampleFrom: sampled ? start : null,
    step: Math.max(1, (range.to - start) / SPARK_BUCKETS),
    from: start,
    to: range.to,
  };
}

export type { TimeRange };
