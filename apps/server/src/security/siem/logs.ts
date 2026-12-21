// Log access for detection rules: fetching matching logs, grouped counts and entity extraction.
import { and, asc, desc, sql, type SQL } from 'drizzle-orm';
import { rows } from '../../api/helpers';
import { logs } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import type { LogEntry } from '../../shared/logs';
import { andSearch, getAttribute, type SearchNode } from '../../shared/search';
import { ENTITY_FIELDS, ENTITY_TYPES, type SiemEntity } from '../../shared/siem';
import { LOG_ENTRY_COLUMNS, rowToEntry, type LogEntryRow } from '../../telemetry/logs/entry';
import { logFieldExpr, logWhere, parseLogQuery, type TimeRange } from '../../telemetry/logs/fields';

/** A rule query with the suppression queries that apply to it removed. */
export function ruleSearch(query: string, suppressions: SearchNode[] = []): SearchNode {
  const base = parseLogQuery(query);
  if (suppressions.length === 0) return base;
  return andSearch(base, ...suppressions.map((s): SearchNode => ({ type: 'not', child: s })));
}

/** Condition "field = value" for each group field (group values come from `fieldText`). */
export function groupWhere(values: Record<string, string>): SQL[] {
  return Object.entries(values).map(([field, value]) => sql`${logFieldExpr(field).text} = ${value}`);
}

export async function fetchLogs(
  ctx: Ctx,
  node: SearchNode,
  range: TimeRange,
  opts: { limit: number; order?: 'asc' | 'desc'; extra?: SQL[]; after?: { ts: number; id: string } | null } = { limit: 100 },
): Promise<LogEntry[]> {
  const cond: SQL[] = [logWhere(node, range), ...(opts.extra ?? [])];
  if (opts.after) cond.push(sql`(${logs.ts}, ${logs.id}) > (${new Date(opts.after.ts)}, ${Number(opts.after.id)})`);
  const order = opts.order === 'desc' ? [desc(logs.ts), desc(logs.id)] : [asc(logs.ts), asc(logs.id)];
  const res = await ctx.db
    .select(LOG_ENTRY_COLUMNS)
    .from(logs)
    .where(and(...cond))
    .orderBy(...order)
    .limit(opts.limit);
  return (res as LogEntryRow[]).map(rowToEntry);
}

export async function countLogs(ctx: Ctx, node: SearchNode, range: TimeRange, extra: SQL[] = []): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(logs)
    .where(and(logWhere(node, range), ...extra));
  return Number(row?.n ?? 0);
}

/** Matching logs per time bucket. */
export async function logCountSeries(ctx: Ctx, node: SearchNode, range: TimeRange, step: number, extra: SQL[] = []): Promise<Map<number, number>> {
  const bucket = sql`date_bin(${step}::float8 * interval '1 millisecond', ${logs.ts}, timestamptz 'epoch')`;
  const res = await ctx.db.execute(sql`
    select (extract(epoch from ${bucket}) * 1000)::float8 as t, count(*)::int as n
    from ${logs} where ${and(logWhere(node, range), ...extra)}
    group by 1`);
  const out = new Map<number, number>();
  for (const r of rows<{ t: number | string; n: number | string }>(res)) out.set(Number(r.t), Number(r.n));
  return out;
}

function scalar(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) {
    for (const x of v) {
      const s = scalar(x);
      if (s) return s;
    }
    return null;
  }
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') return JSON.stringify(v);
  return null;
}

/** Value of a field (reserved name, tag or @attribute) in a stored log; arrays give their first value. */
export function logValue(entry: LogEntry, field: string): string | null {
  const f = field.trim();
  switch (f.toLowerCase()) {
    case 'status':
      return entry.status;
    case 'service':
      return entry.service;
    case 'host':
      return entry.host;
    case 'source':
      return entry.source;
    case 'env':
      return entry.env;
    case 'message':
      return entry.message;
    case 'trace_id':
      return entry.traceId;
    case 'span_id':
      return entry.spanId;
  }
  if (f.startsWith('@')) return scalar(getAttribute(entry.attributes, f.slice(1)));
  return scalar(entry.tags[f]);
}

const MAX_ENTITY_VALUE = 300;

/** The user, IP, host, service and resource a log is about (first matching field of each type). */
export function extractEntities(entry: LogEntry, extra: { type: SiemEntity['type']; field: string }[] = []): SiemEntity[] {
  const out: SiemEntity[] = [];
  const seen = new Set<string>();
  const push = (type: SiemEntity['type'], value: string | null) => {
    if (!value || value.length > MAX_ENTITY_VALUE) return;
    const key = `${type}\u0000${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ type, value });
  };
  for (const e of extra) push(e.type, logValue(entry, e.field));
  for (const type of ENTITY_TYPES) {
    if (out.some((e) => e.type === type)) continue;
    for (const field of ENTITY_FIELDS[type]) {
      const v = logValue(entry, field);
      if (v) {
        push(type, v);
        break;
      }
    }
  }
  return out;
}

/** Merges entity lists, keeping order and at most `max` entries. */
export function mergeEntities(a: SiemEntity[], b: SiemEntity[], max = 25): SiemEntity[] {
  const out: SiemEntity[] = [];
  const seen = new Set<string>();
  for (const e of [...a, ...b]) {
    const key = `${e.type}\u0000${e.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
    if (out.length >= max) break;
  }
  return out;
}

/** The entity type a field most likely holds (for group-by fields of custom rules). */
export function entityTypeOfField(field: string): SiemEntity['type'] | null {
  for (const type of ENTITY_TYPES) if (ENTITY_FIELDS[type].includes(field)) return type;
  const f = field.toLowerCase();
  if (/(^|[._])(ip|ip_?address|client_?ip|source_?ip|remote_?addr)s?$/.test(f) || f.endsWith('sourceipaddress')) return 'ip';
  if (/(^|[._@])(usr|user|username|user_?name|email|actor|principal)([._](name|email|id))?$/.test(f) || f.includes('alternateid')) return 'user';
  if (f === 'host' || /hostname$/.test(f)) return 'host';
  return null;
}

/** Most recent logs of a group (signal samples). */
export async function groupSamples(ctx: Ctx, node: SearchNode, range: TimeRange, values: Record<string, string>, limit = 5): Promise<LogEntry[]> {
  return fetchLogs(ctx, node, range, { limit, order: 'desc', extra: groupWhere(values) });
}
