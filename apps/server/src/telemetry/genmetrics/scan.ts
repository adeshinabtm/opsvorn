// Reads retained logs, spans and RUM events for previews and backfills, in keyset order, and counts
// them through the same matchers and readers as the live taps. A conservative SQL prefilter (exact
// equality terms on indexed columns) narrows the rows read; the in-memory matcher decides.
import { type SQL, sql } from 'drizzle-orm';
import type { SearchNode } from '../../shared/search';
import type { WorkingLog } from '../logs/processors';
import { query, type MetricsDb } from '../metrics/db';
import { addGrouped, type Aggregator } from './aggregator';
import { type CompiledShape, readLog, readRumGroup, readSpan, type RumRecord, type SpanItem, type SpanLike } from './fields';

/** Keyset position after a row (its key columns as text) and the row's event time. */
export interface ScanPosition {
  pos: string[];
  t: number;
}

export interface ScanResult {
  /** Rows taken (counted or filtered out); the position after them is `last`. */
  rows: number;
  /** Events counted (weighted). */
  events: number;
  last: ScanPosition | null;
  /** The range holds no rows after `last`. */
  done: boolean;
}

export interface ScanOptions {
  limit: number;
  /** Newest first (previews); backfills read oldest first. */
  desc?: boolean;
  /**
   * Oldest-first scans only: a full chunk stops before the aligned window (e.g. a 5-minute rollup
   * window) of its last row, so the next chunk starts on a window boundary. A window that alone
   * fills a chunk is still split.
   */
  alignMs?: number;
}

/** How many of the rows read to take (see ScanOptions.alignMs). */
function take<T>(rows: T[], opts: ScanOptions, tOf: (r: T) => number): number {
  if (!opts.alignMs || opts.desc || rows.length < opts.limit) return rows.length;
  const cut = Math.floor(tOf(rows[rows.length - 1]!) / opts.alignMs) * opts.alignMs;
  let k = rows.length;
  while (k > 0 && tOf(rows[k - 1]!) >= cut) k--;
  return k > 0 ? k : rows.length;
}

// ---------------------------------------------------------------- prefilter

interface Column {
  col: SQL;
  lower: boolean;
}

type Plan = { sup: SQL | true; sub: SQL | false };

const TRUE: Plan = { sup: true, sub: false };

function and(parts: Plan[]): Plan {
  if (!parts.length) return TRUE;
  const sups = parts.map((p) => p.sup).filter((x): x is SQL => x !== true);
  const anyFalseSub = parts.some((p) => p.sub === false);
  return {
    sup: sups.length ? sql`(${sql.join(sups, sql` and `)})` : true,
    sub: anyFalseSub ? false : sql`(${sql.join(parts.map((p) => p.sub as SQL), sql` and `)})`,
  };
}

function or(parts: Plan[]): Plan {
  if (!parts.length) return TRUE;
  const subs = parts.map((p) => p.sub).filter((x): x is SQL => x !== false);
  const anyTrueSup = parts.some((p) => p.sup === true);
  return {
    sup: anyTrueSup ? true : sql`(${sql.join(parts.map((p) => p.sup as SQL), sql` or `)})`,
    sub: subs.length ? sql`(${sql.join(subs, sql` or `)})` : false,
  };
}

const isNumeric = (v: string) => v.trim() !== '' && Number.isFinite(Number(v));

/**
 * A superset of the rows the query matches: exact equality terms on plain columns become SQL, any
 * other condition becomes "true" (and "false" under a negation).
 */
function plan(node: SearchNode, columns: Record<string, Column>): Plan {
  switch (node.type) {
    case 'all':
      return TRUE;
    case 'and':
      return and(node.children.map((c) => plan(c, columns)));
    case 'or':
      return or(node.children.map((c) => plan(c, columns)));
    case 'not': {
      const inner = plan(node.child, columns);
      return {
        sup: inner.sub === false ? true : sql`not ${inner.sub}`,
        sub: inner.sup === true ? false : sql`not ${inner.sup}`,
      };
    }
    case 'term': {
      const c = columns[node.field];
      if (!c || node.wildcard || isNumeric(node.value)) return TRUE;
      const cond = sql`coalesce(${c.col} = ${c.lower ? node.value.toLowerCase() : node.value}, false)`;
      return { sup: cond, sub: cond };
    }
    default:
      return TRUE;
  }
}

function prefilter(node: SearchNode, columns: Record<string, Column>): SQL {
  const p = plan(node, columns);
  return p.sup === true ? sql`` : sql` and ${p.sup}`;
}

const col = (name: string, lower = false): Column => ({ col: sql.raw(name), lower });

const LOG_COLUMNS: Record<string, Column> = {
  status: col('status', true),
  service: col('service'),
  host: col('host'),
  source: col('source'),
  env: col('env'),
  trace_id: col('trace_id', true),
  span_id: col('span_id', true),
};

const SPAN_COLUMNS: Record<string, Column> = {
  service: col('service'),
  env: col('env'),
  host: col('host'),
  version: col('version'),
  status: col('status', true),
  kind: col('kind', true),
  resource: col('resource'),
  resource_name: col('resource'),
  name: col('name'),
  operation_name: col('name'),
  trace_id: col('trace_id', true),
  span_id: col('span_id', true),
  parent_id: col('parent_span_id', true),
};

const RUM_EVENT_COLUMNS: Record<string, Column> = {
  env: col('e.env'),
  version: col('e.version'),
  browser: col('e.browser'),
  os: col('e.os'),
  device: col('e.device'),
  country: col('e.country'),
  kind: col('e.kind'),
  name: col('e.name'),
  view: col('e.route'),
  'view.name': col('e.route'),
  '@view.name': col('e.route'),
  route: col('e.route'),
  url: col('e.url'),
  host: col('e.host'),
  path: col('e.path'),
};

const RUM_SESSION_COLUMNS: Record<string, Column> = {
  env: col('s.env'),
  version: col('s.version'),
  browser: col('s.browser'),
  os: col('s.os'),
  device: col('s.device'),
  country: col('s.country'),
};

// ---------------------------------------------------------------- scans

const keyset = (cols: string, after: ScanPosition | null, casts: string[], desc: boolean): SQL => {
  if (!after) return sql``;
  const values = after.pos.map((v, i) => sql`${v}::${sql.raw(casts[i]!)}`);
  return sql` and (${sql.raw(cols)}) ${sql.raw(desc ? '<' : '>')} (${sql.join(values, sql`, `)})`;
};

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/** Reads one chunk of the shape's source in [from, to) after `after` and counts it into `agg`. */
export async function scanChunk(
  ctx: MetricsDb,
  shape: CompiledShape,
  range: { from: number; to: number },
  after: ScanPosition | null,
  opts: ScanOptions,
  agg: Aggregator,
): Promise<ScanResult> {
  if (shape.source === 'logs') return scanLogs(ctx, shape, range, after, opts, agg);
  if (shape.source === 'spans') return scanSpans(ctx, shape, range, after, opts, agg);
  if (shape.rumEvent === 'session') return scanSessions(ctx, shape, range, after, opts, agg);
  return scanRumEvents(ctx, shape, range, after, opts, agg);
}

interface LogRow {
  id: string;
  pos: string;
  t: number;
  status: string;
  service: string | null;
  host: string | null;
  source: string | null;
  env: string | null;
  message: string;
  attributes: Record<string, unknown> | null;
  tags: Record<string, string> | null;
  trace_id: string | null;
  span_id: string | null;
}

async function scanLogs(ctx: MetricsDb, shape: CompiledShape, range: { from: number; to: number }, after: ScanPosition | null, opts: ScanOptions, agg: Aggregator): Promise<ScanResult> {
  const dir = sql.raw(opts.desc ? 'desc' : 'asc');
  const rows = await query<LogRow>(
    ctx,
    sql`select id::text as id, ts::text as pos, (extract(epoch from ts) * 1000)::float8 as t, status, service, host, source, env,
          message, attributes, tags, trace_id, span_id
        from logs
        where ts >= ${new Date(range.from)} and ts < ${new Date(range.to)}${keyset('ts, id', after, ['timestamptz', 'bigint'], !!opts.desc)}${prefilter(shape.node, LOG_COLUMNS)}
        order by ts ${dir}, id ${dir}
        limit ${opts.limit}`,
  );
  const { match, value } = shape.log!;
  const n = take(rows, opts, (r) => Number(r.t));
  let events = 0;
  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    const t = Number(r.t);
    const l: WorkingLog = {
      timestamp: t,
      status: r.status as WorkingLog['status'],
      message: r.message ?? '',
      service: r.service,
      host: r.host,
      source: r.source,
      env: r.env,
      attributes: (r.attributes ?? {}) as WorkingLog['attributes'],
      tags: r.tags ?? {},
      traceId: r.trace_id,
      spanId: r.span_id,
    };
    if (match && !match(l)) continue;
    let v = 0;
    if (value) {
      const x = value(l);
      if (x === null || !Number.isFinite(x)) continue;
      v = x;
    }
    addGrouped(agg, shape.groupBy, l, readLog, t, v, 1);
    events++;
  }
  const last = rows[n - 1];
  return { rows: n, events, last: last ? { pos: [last.pos, last.id], t: Number(last.t) } : null, done: rows.length < opts.limit };
}

interface SpanRow {
  pos: string;
  start_us: string | number;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  service: string;
  name: string;
  resource: string;
  kind: string;
  duration_ms: number;
  status: string;
  is_entry: boolean;
  env: string | null;
  host: string | null;
  version: string | null;
  http_status: number | null;
  peer_service: string | null;
  attributes: Record<string, unknown> | null;
  resource_attributes: Record<string, unknown> | null;
  weight: number;
}

async function scanSpans(ctx: MetricsDb, shape: CompiledShape, range: { from: number; to: number }, after: ScanPosition | null, opts: ScanOptions, agg: Aggregator): Promise<ScanResult> {
  const dir = sql.raw(opts.desc ? 'desc' : 'asc');
  const rows = await query<SpanRow>(
    ctx,
    sql`select start_time::text as pos, (extract(epoch from start_time) * 1000000)::bigint::text as start_us, trace_id, span_id,
          parent_span_id, service, name, resource, kind, duration_ms, status, is_entry, env, host, version, http_status,
          peer_service, attributes, resource_attributes, weight
        from spans
        where start_time >= ${new Date(range.from)} and start_time < ${new Date(range.to)}${keyset('start_time, trace_id, span_id', after, ['timestamptz', 'text', 'text'], !!opts.desc)}${
          shape.entryOnly ? sql` and is_entry` : sql``
        }${shape.errorsOnly ? sql` and status = 'error'` : sql``}${prefilter(shape.node, SPAN_COLUMNS)}
        order by start_time ${dir}, trace_id ${dir}, span_id ${dir}
        limit ${opts.limit}`,
  );
  const { match, value } = shape.span!;
  const n = take(rows, opts, (r) => Number(r.start_us) / 1000);
  let events = 0;
  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    const startUs = Number(r.start_us);
    const span: SpanLike = {
      traceId: r.trace_id,
      spanId: r.span_id,
      parentSpanId: r.parent_span_id,
      service: r.service,
      name: r.name,
      resource: r.resource,
      kind: r.kind as SpanLike['kind'],
      startUs,
      durationMs: Number(r.duration_ms),
      status: r.status as SpanLike['status'],
      env: r.env,
      host: r.host,
      version: r.version,
      httpStatus: num(r.http_status),
      peerService: r.peer_service,
      attributes: r.attributes ?? {},
      resourceAttributes: r.resource_attributes ?? {},
    };
    const item: SpanItem = { span, isEntry: !!r.is_entry };
    if (match && !match(item)) continue;
    let v = 0;
    if (value) {
      const x = value(item);
      if (x === null || !Number.isFinite(x)) continue;
      v = x;
    }
    const w = Number(r.weight) > 0 ? Number(r.weight) : 1;
    addGrouped(agg, shape.groupBy, item, readSpan, startUs / 1000, v, w);
    events += w;
  }
  const last = rows[n - 1];
  return {
    rows: n,
    events,
    last: last ? { pos: [last.pos, last.trace_id, last.span_id], t: Number(last.start_us) / 1000 } : null,
    done: rows.length < opts.limit,
  };
}

interface RumEventRow {
  id: string;
  pos: string;
  t: number;
  app_id: string;
  app_name: string | null;
  service: string | null;
  env: string | null;
  version: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  synthetic: boolean;
  session_id: string;
  view_id: string | null;
  kind: string | null;
  name: string | null;
  route: string | null;
  url: string | null;
  host: string | null;
  path: string | null;
  status: number | null;
  duration_ms: number | null;
  frustration: string | null;
  attributes: Record<string, unknown> | null;
  lcp_ms: number | null;
  inp_ms: number | null;
  cls: number | null;
  fcp_ms: number | null;
  ttfb_ms: number | null;
  loading_time_ms: number | null;
}

async function scanRumEvents(ctx: MetricsDb, shape: CompiledShape, range: { from: number; to: number }, after: ScanPosition | null, opts: ScanOptions, agg: Aggregator): Promise<ScanResult> {
  const dir = sql.raw(opts.desc ? 'desc' : 'asc');
  const type = shape.rumEvent!;
  const vital = shape.rum!.vital;
  const rows = await query<RumEventRow>(
    ctx,
    sql`select e.id::text as id, e.ts::text as pos, (extract(epoch from e.ts) * 1000)::float8 as t, e.app_id, a.name as app_name,
          coalesce(s.service, a.service) as service, e.env, e.version, e.browser, e.os, e.device, e.country, e.synthetic,
          e.session_id, e.view_id, e.kind, e.name, e.route, e.url, e.host, e.path, e.status, e.duration_ms, e.frustration,
          e.attributes, e.lcp_ms, e.inp_ms, e.cls, e.fcp_ms, e.ttfb_ms, e.loading_time_ms
        from rum_events e
        join rum_apps a on a.id = e.app_id
        left join rum_sessions s on s.app_id = e.app_id and s.id = e.session_id
        where e.type = ${type} and e.ts >= ${new Date(range.from)} and e.ts < ${new Date(range.to)}${keyset('e.ts, e.id', after, ['timestamptz', 'bigint'], !!opts.desc)}${
          shape.includeSynthetic ? sql`` : sql` and not e.synthetic`
        }${vital ? sql` and ${sql.raw(VITAL_COLUMNS[vital])} is not null` : sql``}${prefilter(shape.node, RUM_EVENT_COLUMNS)}
        order by e.ts ${dir}, e.id ${dir}
        limit ${opts.limit}`,
  );
  const { match, value } = shape.rum!;
  const n = take(rows, opts, (r) => Number(r.t));
  let events = 0;
  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    const t = Number(r.t);
    const attributes = r.attributes ?? {};
    const rec: RumRecord = {
      type,
      t,
      appId: r.app_id,
      appName: r.app_name,
      service: r.service,
      env: r.env,
      version: r.version,
      browser: r.browser,
      os: r.os,
      device: r.device,
      country: r.country,
      synthetic: !!r.synthetic,
      sessionId: r.session_id,
      viewId: r.view_id,
      kind: r.kind,
      name: r.name,
      route: r.route,
      viewUrl: type === 'resource' ? (typeof attributes.pageUrl === 'string' ? attributes.pageUrl : null) : r.url,
      url: r.url,
      host: r.host,
      path: r.path,
      status: num(r.status),
      durationMs: num(r.duration_ms),
      frustration: r.frustration ? r.frustration.split(',') : null,
      attributes,
      vitals:
        type === 'view'
          ? { lcp: num(r.lcp_ms), inp: num(r.inp_ms), cls: num(r.cls), fcp: num(r.fcp_ms), ttfb: num(r.ttfb_ms), loading_time: num(r.loading_time_ms) }
          : {},
    };
    if (match && !match(rec)) continue;
    let v = 0;
    if (value) {
      const x = value(rec);
      if (x === null || x === undefined || !Number.isFinite(x)) continue;
      v = x;
    }
    addGrouped(agg, shape.groupBy, rec, readRumGroup, t, v, 1);
    events++;
  }
  const last = rows[n - 1];
  return { rows: n, events, last: last ? { pos: [last.pos, last.id], t: Number(last.t) } : null, done: rows.length < opts.limit };
}

const VITAL_COLUMNS: Record<string, string> = {
  lcp: 'e.lcp_ms',
  inp: 'e.inp_ms',
  cls: 'e.cls',
  fcp: 'e.fcp_ms',
  ttfb: 'e.ttfb_ms',
  loading_time: 'e.loading_time_ms',
};

interface SessionRow {
  id: string;
  app_id: string;
  pos: string;
  t: number;
  app_name: string | null;
  service: string | null;
  env: string | null;
  version: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  synthetic: boolean;
}

async function scanSessions(ctx: MetricsDb, shape: CompiledShape, range: { from: number; to: number }, after: ScanPosition | null, opts: ScanOptions, agg: Aggregator): Promise<ScanResult> {
  const dir = sql.raw(opts.desc ? 'desc' : 'asc');
  const rows = await query<SessionRow>(
    ctx,
    sql`select s.id, s.app_id::text as app_id, s.started_at::text as pos, (extract(epoch from s.started_at) * 1000)::float8 as t,
          a.name as app_name, coalesce(s.service, a.service) as service, s.env, s.version, s.browser, s.os, s.device, s.country, s.synthetic
        from rum_sessions s
        join rum_apps a on a.id = s.app_id
        where s.started_at >= ${new Date(range.from)} and s.started_at < ${new Date(range.to)}${keyset('s.started_at, s.app_id, s.id', after, ['timestamptz', 'uuid', 'text'], !!opts.desc)}${
          shape.includeSynthetic ? sql`` : sql` and not s.synthetic`
        }${prefilter(shape.node, RUM_SESSION_COLUMNS)}
        order by s.started_at ${dir}, s.app_id ${dir}, s.id ${dir}
        limit ${opts.limit}`,
  );
  const { match } = shape.rum!;
  const n = take(rows, opts, (r) => Number(r.t));
  let events = 0;
  for (let i = 0; i < n; i++) {
    const r = rows[i]!;
    const t = Number(r.t);
    const rec: RumRecord = {
      type: 'session',
      t,
      appId: r.app_id,
      appName: r.app_name,
      service: r.service,
      env: r.env,
      version: r.version,
      browser: r.browser,
      os: r.os,
      device: r.device,
      country: r.country,
      synthetic: !!r.synthetic,
      sessionId: r.id,
      viewId: null,
      kind: null,
      name: null,
      route: null,
      viewUrl: null,
      url: null,
      host: null,
      path: null,
      status: null,
      durationMs: null,
      frustration: null,
      attributes: {},
      vitals: {},
    };
    if (match && !match(rec)) continue;
    addGrouped(agg, shape.groupBy, rec, readRumGroup, t, 0, 1);
    events++;
  }
  const last = rows[n - 1];
  return { rows: n, events, last: last ? { pos: [last.pos, last.app_id, last.id], t: Number(last.t) } : null, done: rows.length < opts.limit };
}
