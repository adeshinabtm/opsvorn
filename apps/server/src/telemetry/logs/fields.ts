// SQL building blocks shared by log queries and analytics: field expressions, time ranges and
// query parsing.
import { and, gte, lt, sql, type SQL } from 'drizzle-orm';
import { logs } from '../../db/schema';
import { badRequest } from '../../lib/util';
import { LOG_LIMITS } from '../../shared/logs';
import { type SearchNode, SQL_NUMBER_PATTERN, tryParseSearch } from '../../shared/search';
import { compileSearchSql } from '../search/sql';
import { LOG_SEARCH_SQL } from './search';

const SECOND = 1000;
const DAY = 86_400_000;

const RESERVED: Record<string, SQL> = {
  status: sql`${logs.status}`,
  service: sql`${logs.service}`,
  host: sql`${logs.host}`,
  source: sql`${logs.source}`,
  env: sql`${logs.env}`,
  message: sql`${logs.message}`,
  trace_id: sql`${logs.traceId}`,
  span_id: sql`${logs.spanId}`,
  fingerprint: sql`${logs.fingerprint}`,
};

export interface LogFieldExpr {
  /** Normalized field name as used in queries ("service", "team", "@http.status_code"). */
  field: string;
  kind: 'reserved' | 'tag' | 'attribute';
  /** The value as text (NULL when missing). */
  text: SQL;
  /** The value as double precision when it is numeric, else NULL. */
  number: SQL;
}

const NUMBER_PATTERN = sql.raw(`'${SQL_NUMBER_PATTERN}'`);

export function numericSql(expr: SQL): SQL {
  return sql`(case when ${expr} ~ ${NUMBER_PATTERN} then (${expr})::double precision end)`;
}

/** Postgres text[] literal for a jsonb path, e.g. {"http","status_code"}. */
function pathLiteral(path: string): string {
  return `{${path
    .split('.')
    .map((p) => `"${p.replace(/["\\]/g, '\\$&')}"`)
    .join(',')}}`;
}

/** SQL for a field the way the search language names it: reserved name, tag, or @attribute. */
export function logFieldExpr(raw: string): LogFieldExpr {
  const field = raw.trim();
  const reserved = RESERVED[field.toLowerCase()];
  if (reserved) return { field: field.toLowerCase(), kind: 'reserved', text: reserved, number: numericSql(reserved) };
  if (field.startsWith('@')) {
    const path = field.slice(1);
    const flat = sql`${logs.attributes} ->> ${path}::text`;
    const text = path.includes('.') ? sql`coalesce(${flat}, ${logs.attributes} #>> ${pathLiteral(path)}::text[])` : flat;
    return { field, kind: 'attribute', text, number: numericSql(text) };
  }
  const text = sql`${logs.tags} ->> ${field}::text`;
  return { field, kind: 'tag', text, number: numericSql(text) };
}

/** Validates a facet/group field name. */
export function checkFieldName(field: string): string | null {
  const f = field.trim();
  if (!f || f === '@') return 'Field name is empty';
  if (f.length > 200) return 'Field name is too long';
  if (!/^@?[^\s"'()]+$/.test(f)) return `Invalid field name "${field}"`;
  return null;
}

export function parseLogQuery(query: string | null | undefined): SearchNode {
  const q = (query ?? '').trim();
  if (!q) return { type: 'all' };
  const res = tryParseSearch(q);
  if (res.error) throw badRequest(`Invalid query: ${res.error.message}`);
  return res.node;
}

export interface TimeRange {
  from: number;
  to: number;
}

/** Validates a time range and limits it to the most recent `maxMs`. */
export function clampRange(from: number, to: number, maxMs: number = LOG_LIMITS.maxQueryRangeMs): TimeRange {
  if (!Number.isFinite(from) || !Number.isFinite(to)) throw badRequest('from and to must be epoch milliseconds');
  if (to <= from) throw badRequest('to must be after from');
  return { from: Math.max(Math.floor(from), Math.floor(to) - maxMs), to: Math.floor(to) };
}

/** WHERE clause for a query over [from, to). */
export function logWhere(node: SearchNode, range: TimeRange): SQL {
  const cond = [gte(logs.ts, new Date(range.from)), lt(logs.ts, new Date(range.to))];
  if (node.type !== 'all') cond.push(compileSearchSql(node, LOG_SEARCH_SQL));
  return and(...cond)!;
}

const NICE_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * SECOND);

/**
 * Bucket size for a range: the requested step (rounded up to whole seconds) or a round step
 * giving about `target` buckets, raised as needed to stay within `maxBuckets`.
 */
export function pickStep(range: TimeRange, requested?: number | null, target = 100, maxBuckets: number = LOG_LIMITS.maxHistogramBuckets): number {
  const span = range.to - range.from;
  const min = span / maxBuckets;
  if (requested && requested > 0) {
    const step = Math.max(SECOND, Math.ceil(requested / SECOND) * SECOND);
    if (step >= min) return step;
  }
  const raw = Math.max(min, span / Math.max(1, target));
  return NICE_STEPS.find((s) => s >= raw) ?? Math.ceil(raw / DAY) * DAY;
}

/**
 * Start (a timestamptz, aligned to `step` ms from the epoch) of the row's bucket. Group by it and
 * convert the groups with `bucketMs`: per-row epoch arithmetic (`extract` returns numeric) is
 * several times slower than `date_bin`.
 */
export function bucketSql(step: number): SQL {
  return sql`date_bin(${step}::float8 * interval '1 millisecond', ${logs.ts}, timestamptz 'epoch')`;
}

/** Epoch ms of a bucket produced by `bucketSql`. */
export function bucketMs(bucket: SQL): SQL {
  return sql`(extract(epoch from ${bucket}) * 1000)::float8`;
}

/** Bucket starts covering [from, to). */
export function bucketStarts(range: TimeRange, step: number): number[] {
  const out: number[] = [];
  for (let t = Math.floor(range.from / step) * step; t < range.to; t += step) out.push(t);
  return out;
}

export const tsMs = sql<number>`(extract(epoch from ${logs.ts}) * 1000)::float8`;
