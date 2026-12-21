// Recommendations: rules over the server's own statistics (tables, indexes, databases, replication,
// settings) and what the collectors stored (query stats, plans, sessions, snapshots).
//
// evaluateRules is pure. runRecommendations gathers its input; saveFindings keeps one row per finding
// (kind + target) and resolves rows whose finding is gone, but only for the kinds a run could
// evaluate: a database that could not be read never resolves its table findings.
import { eq, sql } from 'drizzle-orm';
import { dbmInstances, dbmRecommendations } from '../../db/schema';
import type { Ctx } from '../../engine/context';
import { errorMessage } from '../../lib/util';
import {
  type DbmInstanceOptions,
  type DbmRecommendationKind,
  type DbmRecommendationSeverity,
  type DbmServerInfo,
  parsePlan,
  planNodes,
  type SqlToken,
  sqlTokens,
} from '../../shared/dbm';
import { getLive, type InstanceWithService, type Live, loadInstances, refreshInfo } from './collect';
import { databasesOf, normalizeOptions, type InstanceRow, withTimeout } from './instances';
import { quoteIdent, type RawDatabaseStats, type RawIndexStats, type RawReplication, type RawTableStats } from './source';
import { at, num, rows, strArray, textArray } from './sql';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const CATALOG_TIMEOUT_MS = 30 * SEC;
/** Scan rates need table counters at least this old (a little under the loop's 5 minutes). */
const BASELINE_MIN_MS = 4 * MIN;
/** Runs this close together (an API-triggered collection, then the loop) are not repeated. */
const MIN_RUN_GAP_MS = 4 * MIN;
const XID_LIMIT = 2 ** 31;

export const RULES = {
  seqScansPerHour: 60,
  rowsPerScan: 10_000,
  minTableRows: 10_000,
  unusedIndexBytes: 1 << 20,
  bloatDeadPct: 20,
  bloatDeadRows: 10_000,
  cacheHitPct: 95,
  cacheHitCriticalPct: 80,
  cacheMinBlocks: 10_000,
  connectionsWarnPct: 80,
  connectionsCritPct: 90,
  tempBlocksPerCall: 1000,
  tempMinCalls: 5,
  lagWarnMs: 30 * SEC,
  lagCritMs: 5 * MIN,
  xidWarnPct: 40,
  xidCritPct: 70,
};

// ------------------------------------------------------------------------------ input

export interface TableScan {
  database: string;
  stats: RawTableStats;
  /** Sequential scans per hour since the previous run (null without a baseline). */
  seqPerHour: number | null;
  /** Rows read per sequential scan since the previous run. */
  rowsPerScan: number | null;
}

export interface RuleQuery {
  signature: string;
  query: string;
  database: string | null;
  user: string | null;
  /** Totals over the last hour. */
  calls: number;
  totalMs: number;
  rows: number;
  tempBlks: number;
  sharedRead: number;
  /** Relations the statement's latest plan reads with a sequential scan. */
  seqScans: string[];
}

export interface RuleSession {
  pid: number;
  durationMs: number;
  query: string;
  signature: string | null;
  database: string | null;
  user: string | null;
  application: string | null;
}

export interface RuleInput {
  now: number;
  instanceName: string;
  info: DbmServerInfo;
  options: DbmInstanceOptions;
  /** Null when the catalog of a monitored database could not be read. */
  tables: TableScan[] | null;
  /** False until every database has a scan baseline: the missing index and scan rules wait for it. */
  scanRates: boolean;
  indexes: RawIndexStats[] | null;
  dbStats: RawDatabaseStats[] | null;
  replication: RawReplication | null;
  /** Statements of the last hour, most expensive first (empty without pg_stat_statements). */
  queries: RuleQuery[];
  statementsAvailable: boolean;
  /** Shared buffer hits and reads over the last hour. */
  cache: { hit: number; read: number } | null;
  /** The latest activity snapshot (last 5 minutes). */
  snapshot: { connections: number; idleInTransaction: number } | null;
  /** Sessions idle in a transaction longer than the instance's threshold in the last 10 minutes. */
  idleInTransaction: RuleSession[];
}

export interface Finding {
  key: string;
  kind: DbmRecommendationKind;
  severity: DbmRecommendationSeverity;
  title: string;
  target: string;
  why: string;
  fix: string;
  details: Record<string, unknown>;
  signature: string | null;
}

// --------------------------------------------------------------------------- formatting

const int = (n: number) => Math.round(n).toLocaleString('en-US');

function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}k`;
  return int(n);
}

export function fmtBytes(n: number): string {
  const units = ['B', 'kB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 || v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / SEC);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)} days`;
}

const list = (items: string[]) => (items.length <= 1 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const pct = (n: number) => `${n >= 10 ? Math.round(n) : n.toFixed(1)}%`;

const RESERVED = new Set(
  'all analyse analyze and any array as asc asymmetric both case cast check collate column constraint create current_date current_role current_time current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign from grant group having in initially intersect into lateral leading limit localtime localtimestamp not null offset on only or order placing primary references returning select session_user some symmetric table then to trailing true union unique user using variadic when where window with'.split(
    ' ',
  ),
);

/** An identifier as it must be written in SQL (quoted only when needed). */
export function sqlIdent(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) && !RESERVED.has(name) ? name : quoteIdent(name);
}

const rel = (schema: string, name: string) => `${sqlIdent(schema)}.${sqlIdent(name)}`;

function shortQuery(q: string, max = 90): string {
  const one = q.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

// ------------------------------------------------------------------- statement parsing

interface ColRef {
  alias: string | null;
  column: string;
}

/** What an index could serve in a statement: its tables, equality and range predicates, ORDER BY. */
export interface ParsedQuery {
  /** Alias (or table name) → table name. */
  aliases: Map<string, string>;
  tables: string[];
  equality: ColRef[];
  range: ColRef[];
  order: ColRef[];
  /** ORDER BY has positions or expressions, so no index can return rows in that order. */
  orderComplex: boolean;
}

const CLAUSE_WORDS = new Set(['where', 'group', 'order', 'limit', 'offset', 'for', 'having', 'window', 'union', 'except', 'intersect', 'returning', 'fetch', 'set', 'on', 'using']);
const JOIN_WORDS = new Set(['join', 'inner', 'left', 'right', 'full', 'cross', 'natural', 'outer', 'lateral']);
const WHERE_END = new Set(['group', 'order', 'limit', 'offset', 'for', 'having', 'window', 'union', 'except', 'intersect', 'returning', 'fetch']);
const ORDER_END = new Set(['limit', 'offset', 'for', 'fetch', 'union', 'except', 'intersect']);
const NOT_COLUMNS = new Set([
  'interval',
  'current_date',
  'current_timestamp',
  'current_time',
  'localtimestamp',
  'localtime',
  'current_user',
  'session_user',
  'null',
  'array',
  'not',
  'exists',
  'any',
  'all',
  'some',
  'case',
  'when',
  'then',
  'else',
  'end',
  'and',
  'or',
  'is',
  'distinct',
  'from',
  'select',
  'at',
  'time',
  'zone',
  'with',
  'without',
  'true',
  'false',
  'unknown',
  'precision',
  'varying',
  'like',
  'ilike',
  'similar',
  'escape',
]);
const RANGE_OPS: Record<string, string> = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };

const nameOf = (t: SqlToken | undefined): string | null => (!t ? null : t.k === 'ident' ? t.v.slice(1, -1).replace(/""/g, '"') : t.k === 'word' ? t.v : null);

/** Light parse of one SELECT, UPDATE or DELETE (null for anything else). */
export function parseQuery(text: string): ParsedQuery | null {
  const toks = sqlTokens(text);
  const verb = toks[0]?.v;
  if (verb !== 'select' && verb !== 'update' && verb !== 'delete') return null;
  const depth: number[] = [];
  const close: number[] = new Array(toks.length).fill(-1);
  const open: number[] = [];
  let d = 0;
  toks.forEach((t, i) => {
    if (t.k === 'punct' && t.v === '(') {
      depth.push(d++);
      open.push(i);
    } else if (t.k === 'punct' && t.v === ')') {
      d = Math.max(0, d - 1);
      depth.push(d);
      const o = open.pop();
      if (o !== undefined) close[o] = i;
    } else depth.push(d);
  });
  const top = (i: number) => depth[i] === 0;
  const isWord = (i: number, words: Set<string>) => toks[i]?.k === 'word' && words.has(toks[i]!.v) && top(i);
  const find = (word: string, from: number) => {
    for (let i = from; i < toks.length; i++) if (top(i) && toks[i]!.k === 'word' && toks[i]!.v === word) return i;
    return -1;
  };

  // FROM list (or the UPDATE / DELETE target).
  let start: number;
  if (verb === 'select') start = find('from', 1) + 1;
  else if (verb === 'delete') start = toks[1]?.v === 'from' ? 2 : -1;
  else start = 1;
  if (start <= 0) return null;
  let end = start;
  while (end < toks.length && !(isWord(end, CLAUSE_WORDS) && toks[end]!.v !== 'on' && toks[end]!.v !== 'using') && toks[end]!.v !== ';') end++;
  const aliases = new Map<string, string>();
  const tables: string[] = [];
  let expect = true;
  for (let i = start; i < end; ) {
    const t = toks[i]!;
    if (!top(i)) {
      i++;
      continue;
    }
    if (t.v === ',') {
      expect = true;
      i++;
      continue;
    }
    if (t.k === 'word' && JOIN_WORDS.has(t.v)) {
      if (t.v === 'join') expect = true;
      i++;
      continue;
    }
    if (t.k === 'word' && (t.v === 'on' || t.v === 'using')) {
      expect = false;
      i++;
      continue;
    }
    if (!expect) {
      i++;
      continue;
    }
    expect = false;
    if (t.v === '(') {
      i = (close[i] ?? end) + 1;
      continue;
    }
    let j = i;
    if (t.k === 'word' && t.v === 'only') j++;
    let table = nameOf(toks[j]);
    if (!table) {
      i = j + 1;
      continue;
    }
    j++;
    if (toks[j]?.v === '.' && nameOf(toks[j + 1])) {
      table = nameOf(toks[j + 1])!;
      j += 2;
    }
    if (toks[j]?.v === '(') {
      // A function in FROM (unnest, generate_series …).
      i = (close[j] ?? end) + 1;
      continue;
    }
    tables.push(table);
    aliases.set(table, table);
    if (toks[j]?.k === 'word' && toks[j]!.v === 'as') j++;
    const a = toks[j];
    if (a && (a.k === 'ident' || (a.k === 'word' && !CLAUSE_WORDS.has(a.v) && !JOIN_WORDS.has(a.v) && a.v !== 'only')) && j < end) {
      aliases.set(nameOf(a)!, table);
      j++;
    }
    i = j;
  }
  if (!tables.length) return null;

  const colAt = (c: SqlToken[], i: number): { ref: ColRef; next: number } | null => {
    const a = c[i];
    if (!a || (a.k !== 'word' && a.k !== 'ident') || (a.k === 'word' && NOT_COLUMNS.has(a.v))) return null;
    if (c[i + 1]?.v === '.') {
      const b = c[i + 2];
      if (!b || (b.k !== 'word' && b.k !== 'ident')) return null;
      if (c[i + 3]?.v === '(' || c[i + 3]?.v === '.') return null;
      return { ref: { alias: nameOf(a), column: nameOf(b)! }, next: i + 3 };
    }
    if (c[i + 1]?.v === '(') return null;
    return { ref: { alias: null, column: nameOf(a)! }, next: i + 1 };
  };
  /** A comparison's other side must not reference a column (that would be a join). */
  const isValue = (c: SqlToken[]) =>
    c.length > 0 &&
    c.every((t, i) => {
      if (t.k === 'ident') return false;
      if (t.k !== 'word') return true;
      if (c[i - 1]?.v === '::' || c[i + 1]?.v === '(' || NOT_COLUMNS.has(t.v)) return true;
      return false;
    });

  const equality: ColRef[] = [];
  const range: ColRef[] = [];
  const w = find('where', end);
  if (w >= 0) {
    let we = w + 1;
    while (we < toks.length && !isWord(we, WHERE_END) && toks[we]!.v !== ';') we++;
    const conjuncts: SqlToken[][] = [];
    let cur: SqlToken[] = [];
    let between = false;
    let hasOr = false;
    for (let i = w + 1; i < we; i++) {
      const t = toks[i]!;
      if (top(i) && t.k === 'word' && t.v === 'or') hasOr = true;
      if (top(i) && t.k === 'word' && t.v === 'between') between = true;
      if (top(i) && t.k === 'word' && t.v === 'and') {
        if (between) between = false;
        else {
          conjuncts.push(cur);
          cur = [];
          continue;
        }
      }
      cur.push(t);
    }
    conjuncts.push(cur);
    if (!hasOr) {
      for (const c of conjuncts) {
        const left = colAt(c, 0);
        if (left) {
          const op = c[left.next];
          const rest = c.slice(left.next + 1);
          if (!op) continue;
          if (op.v === '=' && (rest[0]?.v === 'any' || isValue(rest))) equality.push(left.ref);
          else if (op.v in RANGE_OPS && isValue(rest)) range.push(left.ref);
          else if (op.k === 'word' && op.v === 'in' && rest[0]?.v === '(') equality.push(left.ref);
          else if (op.k === 'word' && op.v === 'between' && isValue(rest.filter((t) => !(t.k === 'word' && t.v === 'and')))) range.push(left.ref);
          continue;
        }
        // "? < created_at" written the other way round.
        const opIdx = c.findIndex((t) => t.k === 'punct' && (t.v === '=' || t.v in RANGE_OPS));
        if (opIdx > 0) {
          const right = colAt(c, opIdx + 1);
          if (right && right.next === c.length && isValue(c.slice(0, opIdx))) (c[opIdx]!.v === '=' ? equality : range).push(right.ref);
        }
      }
    }
  }

  const order: ColRef[] = [];
  let orderComplex = false;
  const o = find('order', end);
  if (o >= 0 && toks[o + 1]?.v === 'by') {
    let item: SqlToken[] = [];
    const flush = () => {
      if (!item.length) return;
      const c = colAt(item, 0);
      const restOk = c && item.slice(c.next).every((t) => t.k === 'word' && ['asc', 'desc', 'nulls', 'first', 'last'].includes(t.v));
      if (c && restOk) order.push(c.ref);
      else orderComplex = true;
      item = [];
    };
    for (let i = o + 2; i < toks.length; i++) {
      if (isWord(i, ORDER_END) || toks[i]!.v === ';') break;
      if (top(i) && toks[i]!.v === ',') flush();
      else item.push(toks[i]!);
    }
    flush();
  }
  return { aliases, tables, equality, range, order, orderComplex };
}

/** Columns an index on `table` should have for this statement: equality, then one range, else ORDER BY. */
export function indexCandidate(q: ParsedQuery, table: string, columns: string[]): { columns: string[]; equality: string[]; range: string[]; order: string[] } | null {
  if (!q.tables.includes(table)) return null;
  const mine = (r: ColRef) => (!r.alias || q.aliases.get(r.alias) === table) && columns.includes(r.column);
  const uniq = (refs: ColRef[]) => [...new Set(refs.filter(mine).map((r) => r.column))];
  const equality = uniq(q.equality);
  const range = uniq(q.range).filter((c) => !equality.includes(c));
  const order = !q.orderComplex && q.order.length && q.order.every(mine) ? uniq(q.order).filter((c) => !equality.includes(c)) : [];
  const out = [...equality];
  if (range.length) out.push(range[0]!);
  else out.push(...order);
  if (!out.length) return null;
  return { columns: out.slice(0, 4), equality, range: range.slice(0, 1), order: range.length ? [] : order };
}

// ------------------------------------------------------------------------------- rules

function scanRules(input: RuleInput, parsed: Map<string, ParsedQuery | null>, out: Finding[]): void {
  const { tables, indexes, queries, info } = input;
  if (!tables) return;
  for (const t of tables) {
    const s = t.stats;
    if (t.seqPerHour === null || t.rowsPerScan === null) continue;
    if (t.seqPerHour < RULES.seqScansPerHour || t.rowsPerScan < RULES.rowsPerScan || s.liveTup < RULES.minTableRows) continue;
    const rowsPerHour = t.seqPerHour * t.rowsPerScan;
    const tableIndexes = (indexes ?? []).filter((ix) => ix.database === t.database && ix.schema === s.schema && ix.table === s.table);
    const related = queries
      .filter((q) => (q.database === null || q.database === t.database) && parsed.get(q.signature)?.tables.includes(s.table))
      .sort((a, b) => Number(b.seqScans.includes(s.table)) - Number(a.seqScans.includes(s.table)) || b.totalMs - a.totalMs)
      .slice(0, 8);
    let missing: Finding | null = null;
    for (const q of related) {
      const cand = indexCandidate(parsed.get(q.signature)!, s.table, s.columns);
      if (!cand) continue;
      const used = [...cand.equality, ...cand.range, ...(cand.equality.length || cand.range.length ? [] : cand.order)];
      const existing = tableIndexes.find((ix) => !ix.partial && !ix.expression && ix.columns.length > 0 && used.includes(ix.columns[0]!));
      if (existing) continue;
      const name = `${s.table}_${cand.columns.join('_')}_idx`.slice(0, 63);
      const how: string[] = [];
      if (cand.equality.length) how.push(`filters on ${list(cand.equality)}`);
      if (cand.range.length) how.push(`a range of ${cand.range[0]}`);
      if (cand.order.length) how.push(`sorts by ${list(cand.order)}`);
      const meanMs = q.calls > 0 ? q.totalMs / q.calls : 0;
      missing = {
        key: `missing_index:${t.database}.${s.schema}.${s.table}:${cand.columns.join(',')}`,
        kind: 'missing_index',
        severity: rowsPerHour >= 1e9 ? 'critical' : 'warning',
        title: `Add an index on ${s.table} (${cand.columns.join(', ')})`,
        target: `${s.schema}.${s.table}`,
        why:
          `${s.table} (${compact(s.liveTup)} rows) is read by about ${int(t.seqPerHour)} sequential scans an hour, ${compact(t.rowsPerScan)} rows each. ` +
          `The statement below ${list(how)} (${int(q.calls)} calls in the last hour, ${meanMs >= 100 ? int(meanMs) : meanMs.toFixed(1)} ms on average)` +
          `${q.seqScans.includes(s.table) ? ', its plan reads the whole table,' : ''} and no index on ${s.table} starts with ${cand.columns.length > 1 || used.length > 1 ? 'any of these columns' : 'this column'}.`,
        fix:
          `CREATE INDEX CONCURRENTLY ${sqlIdent(name)} ON ${rel(s.schema, s.table)} (${cand.columns.map(sqlIdent).join(', ')});` +
          (info.isReplica ? '\n-- Run it on the primary: the index replicates to this standby.' : ''),
        details: {
          database: t.database,
          schema: s.schema,
          table: s.table,
          columns: cand.columns,
          seqScansPerHour: t.seqPerHour,
          rowsPerScan: t.rowsPerScan,
          liveRows: s.liveTup,
          calls: q.calls,
          meanMs,
          planSeqScan: q.seqScans.includes(s.table),
          replica: info.isReplica,
        },
        signature: q.signature,
      };
      break;
    }
    if (missing) {
      out.push(missing);
      continue;
    }
    const scanner = related.find((q) => q.seqScans.includes(s.table)) ?? related[0] ?? null;
    out.push({
      key: `seq_scan:${t.database}.${s.schema}.${s.table}`,
      kind: 'seq_scan',
      severity: rowsPerHour >= 1e8 ? 'warning' : 'info',
      title: `Frequent sequential scans on ${s.table}`,
      target: `${s.schema}.${s.table}`,
      why:
        `${s.table} (${compact(s.liveTup)} rows, ${fmtBytes(s.sizeBytes)}) is read by about ${int(t.seqPerHour)} sequential scans an hour, ${compact(t.rowsPerScan)} rows each` +
        (scanner ? (scanner.seqScans.includes(s.table) ? '; the plan of the statement below reads the whole table.' : '; the statement below is the most expensive one that reads it.') : '.') +
        (tableIndexes.length ? ` Existing indexes (${list(tableIndexes.map((ix) => ix.index))}) do not cover what it filters or joins on.` : ''),
      fix:
        `-- Index what the scanning statements filter or join on, or run reports and exports on a replica.\n-- Stale statistics can also make the planner skip an index:\nANALYZE ${rel(s.schema, s.table)};`,
      details: { database: t.database, schema: s.schema, table: s.table, seqScansPerHour: t.seqPerHour, rowsPerScan: t.rowsPerScan, liveRows: s.liveTup, sizeBytes: s.sizeBytes },
      signature: scanner?.signature ?? null,
    });
  }
}

function indexRules(input: RuleInput, out: Finding[]): void {
  const { indexes, tables } = input;
  if (!indexes || input.info.isReplica) return;
  // Plain btree indexes only: opclasses, collations and sort orders change what an index can serve.
  const btree = (ix: RawIndexStats) =>
    /\busing btree\b/i.test(ix.definition) && !/_ops\b|\bcollate\b|\bdesc\b|\bnulls\b/i.test(ix.definition) && !ix.partial && !ix.expression && ix.columns.length > 0;
  const groups = new Map<string, RawIndexStats[]>();
  for (const ix of indexes) {
    const k = `${ix.database}.${ix.schema}.${ix.table}`;
    groups.set(k, [...(groups.get(k) ?? []), ix]);
  }
  const redundant = new Set<string>();
  for (const list of groups.values()) {
    for (const a of list) {
      if (a.unique || a.primary || !btree(a)) continue;
      const by = list.find((b) => {
        if (b === a || !btree(b) || b.columns.length < a.columns.length) return false;
        if (!a.columns.every((c, i) => b.columns[i] === c)) return false;
        if (b.columns.length > a.columns.length || b.unique || b.primary) return true;
        return a.idxScan < b.idxScan || (a.idxScan === b.idxScan && a.index > b.index);
      });
      if (!by) continue;
      redundant.add(`${a.database}.${a.schema}.${a.index}`);
      const same = by.columns.length === a.columns.length;
      out.push({
        key: `duplicate_index:${a.database}.${a.schema}.${a.index}`,
        kind: 'duplicate_index',
        severity: 'warning',
        title: `Drop redundant index ${a.index}`,
        target: `${a.schema}.${a.index}`,
        why:
          (same
            ? `${a.index} and ${by.index} index the same columns (${a.columns.join(', ')}) of ${a.table}.`
            : `${a.index} (${a.columns.join(', ')}) is a prefix of ${by.index} (${by.columns.join(', ')}), which serves the same lookups.`) +
          ` Dropping it frees ${fmtBytes(a.sizeBytes)} and saves an index write on every change to ${a.table}.`,
        fix: `DROP INDEX CONCURRENTLY ${rel(a.schema, a.index)};`,
        details: { database: a.database, schema: a.schema, table: a.table, index: a.index, columns: a.columns, coveredBy: by.index, coveredByColumns: by.columns, sizeBytes: a.sizeBytes, scans: a.idxScan },
        signature: null,
      });
    }
  }
  const rowsOf = new Map((tables ?? []).map((t) => [`${t.database}.${t.stats.schema}.${t.stats.table}`, t.stats.liveTup]));
  for (const ix of indexes) {
    if (ix.idxScan > 0 || ix.unique || ix.primary || ix.sizeBytes < RULES.unusedIndexBytes) continue;
    if (redundant.has(`${ix.database}.${ix.schema}.${ix.index}`)) continue;
    const liveRows = rowsOf.get(`${ix.database}.${ix.schema}.${ix.table}`);
    out.push({
      key: `unused_index:${ix.database}.${ix.schema}.${ix.index}`,
      kind: 'unused_index',
      severity: ix.sizeBytes >= 50 * 1024 * 1024 ? 'warning' : 'info',
      title: `Drop unused index ${ix.index}`,
      target: `${ix.schema}.${ix.index}`,
      why: `${ix.index} on ${ix.table} (${fmtBytes(ix.sizeBytes)}) has not served a single scan since statistics were last reset, yet every insert and update${liveRows !== undefined ? ` on ${ix.table}'s ${compact(liveRows)} rows` : ''} still maintains it.`,
      fix: `DROP INDEX CONCURRENTLY ${rel(ix.schema, ix.index)};\n-- Scans on read replicas are counted there, not here: check them before dropping.`,
      details: { database: ix.database, schema: ix.schema, table: ix.table, index: ix.index, columns: ix.columns, sizeBytes: ix.sizeBytes },
      signature: null,
    });
  }
}

function bloatRules(input: RuleInput, out: Finding[]): void {
  if (!input.tables || input.info.isReplica) return;
  for (const t of input.tables) {
    const s = t.stats;
    const total = s.liveTup + s.deadTup;
    if (s.deadTup < RULES.bloatDeadRows || total <= 0) continue;
    const deadPct = (100 * s.deadTup) / total;
    if (deadPct < RULES.bloatDeadPct) continue;
    const vacuumed = s.lastVacuum === null ? 'it has never been vacuumed' : `it was last vacuumed ${fmtDuration(Math.max(0, input.now - s.lastVacuum))} ago`;
    out.push({
      key: `bloat:${t.database}.${s.schema}.${s.table}`,
      kind: 'bloat',
      severity: deadPct >= 60 ? 'critical' : 'warning',
      title: `${s.table} is ${pct(deadPct)} dead rows`,
      target: `${s.schema}.${s.table}`,
      why:
        `${int(s.deadTup)} dead and ${int(s.liveTup)} live rows; ${vacuumed}. Dead rows make every scan of ${s.table} and its indexes read more pages than it needs.` +
        (input.idleInTransaction.length ? ' Sessions idle in a transaction keep vacuum from removing them.' : ''),
      fix: `VACUUM (ANALYZE) ${rel(s.schema, s.table)};\n-- Let autovacuum visit it sooner:\nALTER TABLE ${rel(s.schema, s.table)} SET (autovacuum_vacuum_scale_factor = 0.02);`,
      details: { database: t.database, schema: s.schema, table: s.table, deadRows: s.deadTup, liveRows: s.liveTup, deadPct, lastVacuum: s.lastVacuum },
      signature: null,
    });
  }
}

function cacheRule(input: RuleInput, out: Finding[]): void {
  const c = input.cache;
  if (!c) return;
  const total = c.hit + c.read;
  if (total < RULES.cacheMinBlocks) return;
  const ratio = (100 * c.hit) / total;
  if (ratio >= RULES.cacheHitPct) return;
  const reader = [...input.queries].sort((a, b) => b.sharedRead - a.sharedRead)[0];
  const sb = Number(input.info.settings.shared_buffers);
  const current = Number.isFinite(sb) && sb > 0 ? sb * 8192 : null;
  const suggest = current ? `${Math.max(1, Math.round((current * 2) / 1024 ** 3))}GB` : '25% of RAM';
  out.push({
    key: 'cache_hit',
    kind: 'cache_hit',
    severity: ratio < RULES.cacheHitCriticalPct ? 'critical' : 'warning',
    title: `Buffer cache hit ratio is ${ratio.toFixed(1)}%`,
    target: 'shared_buffers',
    why:
      `In the last hour ${ratio.toFixed(1)}% of the ${compact(total)} blocks read were already in shared_buffers; the other ${compact(c.read)} came from disk or the OS cache.` +
      (reader && reader.sharedRead > 0 ? ` The statement below read the most (${compact(reader.sharedRead)} blocks).` : ''),
    fix:
      `-- Cut what the top statements read (Queries sorted by I/O), or give PostgreSQL more cache${current ? ` (shared_buffers is ${fmtBytes(current)})` : ''}; needs a restart:\n` +
      `ALTER SYSTEM SET shared_buffers = '${suggest}';`,
    details: { hitPct: ratio, hit: c.hit, read: c.read, sharedBuffersBytes: current },
    signature: reader && reader.sharedRead > 0 ? reader.signature : null,
  });
}

function connectionRule(input: RuleInput, out: Finding[]): void {
  const snap = input.snapshot;
  const usable = input.info.maxConnections - input.info.reservedConnections;
  if (!snap || usable <= 0) return;
  const used = (100 * snap.connections) / usable;
  if (used < RULES.connectionsWarnPct) return;
  out.push({
    key: 'connections',
    kind: 'connections',
    severity: used >= RULES.connectionsCritPct ? 'critical' : 'warning',
    title: `${pct(used)} of connections in use`,
    target: 'max_connections',
    why:
      `${int(snap.connections)} of ${int(usable)} usable connections (max_connections ${input.info.maxConnections}, ${input.info.reservedConnections} reserved for superusers) were open at the last snapshot` +
      (snap.idleInTransaction ? `, ${snap.idleInTransaction} of them idle in a transaction.` : '.') +
      ' New clients fail with "too many clients already" once none are left.',
    fix: `-- Pool connections (PgBouncer in transaction mode) rather than raising the limit. Who holds them:\nSELECT usename, application_name, state, count(*) FROM pg_stat_activity GROUP BY 1, 2, 3 ORDER BY 4 DESC;`,
    details: { connections: snap.connections, usable, maxConnections: input.info.maxConnections, idleInTransaction: snap.idleInTransaction, pct: used },
    signature: null,
  });
}

function idleRule(input: RuleInput, out: Finding[]): void {
  if (!input.idleInTransaction.length) return;
  const byPid = new Map<number, RuleSession>();
  for (const s of input.idleInTransaction) {
    const prev = byPid.get(s.pid);
    if (!prev || s.durationMs > prev.durationMs) byPid.set(s.pid, s);
  }
  const sessions = [...byPid.values()].sort((a, b) => b.durationMs - a.durationMs);
  const longest = sessions[0]!;
  const apps = [...new Set(sessions.map((s) => s.application).filter((a): a is string => !!a))];
  const sigCount = new Map<string, number>();
  for (const s of sessions) if (s.signature) sigCount.set(s.signature, (sigCount.get(s.signature) ?? 0) + 1);
  const signature = [...sigCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const user = longest.user ?? sessions.find((s) => s.user)?.user ?? null;
  const timeout = Math.max(60, input.options.idleInTransactionSec * 2);
  const n = sessions.length;
  out.push({
    key: 'idle_in_transaction',
    kind: 'idle_in_transaction',
    severity: longest.durationMs >= 10 * MIN ? 'critical' : 'warning',
    title: `${n} session${n === 1 ? '' : 's'} idle in transaction`,
    target: apps.length ? list(apps.slice(0, 3)) : 'sessions',
    why: `In the last 10 minutes ${n} session${n === 1 ? '' : 's'} sat idle inside an open transaction for up to ${fmtDuration(longest.durationMs)}${apps.length ? ` (${list(apps.slice(0, 3))})` : ''}. They keep their row locks, block other writers and stop vacuum from removing dead rows.`,
    fix: `-- Commit or roll back promptly in the application. As a safety net:\nALTER ROLE ${user ? sqlIdent(user) : 'app_user'} SET idle_in_transaction_session_timeout = '${timeout}s';`,
    details: {
      sessions: sessions.slice(0, 10).map((s) => ({ pid: s.pid, durationMs: s.durationMs, user: s.user, application: s.application, database: s.database, query: s.query, signature: s.signature })),
      longestMs: longest.durationMs,
    },
    signature,
  });
}

function tempRules(input: RuleInput, out: Finding[]): void {
  const workMemKb = Number(input.info.settings.work_mem);
  for (const q of input.queries) {
    if (q.calls < RULES.tempMinCalls) continue;
    const perCall = q.tempBlks / q.calls;
    if (perCall < RULES.tempBlocksPerCall) continue;
    const bytesPerCall = perCall * 8192;
    const suggestMb = Math.min(2048, 2 ** Math.ceil(Math.log2(Math.max(8, (bytesPerCall * 2) / 1024 ** 2))));
    out.push({
      key: `temp_spill:${q.signature}`,
      kind: 'temp_spill',
      severity: 'warning',
      title: `Statement writes ${fmtBytes(bytesPerCall)} of temp files per call`,
      target: shortQuery(q.query),
      why: `Each of its ${int(q.calls)} calls in the last hour spilled about ${fmtBytes(bytesPerCall)} to temporary files: its sorts or hashes do not fit in work_mem${Number.isFinite(workMemKb) && workMemKb > 0 ? ` (${fmtBytes(workMemKb * 1024)})` : ''}.`,
      fix: q.user
        ? `-- Give the role that runs it more memory per sort or hash:\nALTER ROLE ${sqlIdent(q.user)} SET work_mem = '${suggestMb}MB';\n-- or add an index that returns the rows already sorted.`
        : `-- In the session that runs it:\nSET work_mem = '${suggestMb}MB';\n-- or add an index that returns the rows already sorted.`,
      details: { calls: q.calls, tempBlocksPerCall: perCall, tempBytesPerCall: bytesPerCall, suggestedWorkMemMb: suggestMb, user: q.user },
      signature: q.signature,
    });
  }
}

function replicationRule(input: RuleInput, out: Finding[]): void {
  const r = input.replication;
  if (!r) return;
  const fix = `-- On the standby: is replay waiting on queries (pg_stat_database_conflicts), disk or CPU? On the primary:\nSELECT application_name, state, write_lag, flush_lag, replay_lag FROM pg_stat_replication;`;
  const push = (key: string, title: string, lagMs: number, name: string) =>
    out.push({
      key,
      kind: 'replication_lag',
      severity: lagMs >= RULES.lagCritMs ? 'critical' : 'warning',
      title,
      target: name,
      why: `Replay is ${fmtDuration(lagMs)} behind: reads on the standby return data that old, and a failover now would lose up to that much.`,
      fix,
      details: { lagMs, standby: name },
      signature: null,
    });
  if (r.isReplica) {
    if (r.lagMs !== null && r.lagMs >= RULES.lagWarnMs) push('replication_lag', `Replica is ${fmtDuration(r.lagMs)} behind the primary`, r.lagMs, input.instanceName);
    return;
  }
  for (const s of r.replicas) if (s.lagMs !== null && s.lagMs >= RULES.lagWarnMs) push(`replication_lag:${s.name}`, `Standby ${s.name} is ${fmtDuration(s.lagMs)} behind`, s.lagMs, s.name);
}

function xidRule(input: RuleInput, out: Finding[]): void {
  if (!input.dbStats || input.info.isReplica) return;
  for (const d of input.dbStats) {
    const used = (100 * d.xidAge) / XID_LIMIT;
    if (used < RULES.xidWarnPct) continue;
    out.push({
      key: `xid_wraparound:${d.database}`,
      kind: 'xid_wraparound',
      severity: used >= RULES.xidCritPct ? 'critical' : 'warning',
      title: `${d.database} has used ${pct(used)} of its transaction IDs`,
      target: d.database,
      why: `The oldest unfrozen transaction ID in ${d.database} is ${compact(d.xidAge)} transactions old. Near 2.1 billion PostgreSQL stops accepting writes to prevent wraparound; autovacuum should freeze rows long before that.`,
      fix: `-- In ${d.database}: the tables holding the oldest IDs, then freeze them.\nSELECT c.oid::regclass, age(c.relfrozenxid) FROM pg_class c WHERE c.relkind IN ('r', 'm', 't') ORDER BY 2 DESC LIMIT 10;\nVACUUM (FREEZE, VERBOSE) <table>;`,
      details: { database: d.database, xidAge: d.xidAge, pct: used },
      signature: null,
    });
  }
}

function setupRules(input: RuleInput, out: Finding[]): void {
  const { info, options } = input;
  if (options.collectStatements && !info.statementsEnabled) {
    out.push({
      key: 'setup:pg_stat_statements',
      kind: 'setup',
      severity: 'warning',
      title: 'Enable pg_stat_statements',
      target: 'pg_stat_statements',
      why: `${(info.statementsError ?? 'pg_stat_statements is not installed').replace(/\.$/, '')}. Without it Opsvorn has no per-statement metrics, only sampled sessions.`,
      fix: `-- postgresql.conf (needs a restart):\nshared_preload_libraries = 'pg_stat_statements'\n-- then in ${info.database}:\nCREATE EXTENSION IF NOT EXISTS pg_stat_statements;`,
      details: {},
      signature: null,
    });
  }
  if (info.settings.track_io_timing === 'off') {
    out.push({
      key: 'setup:track_io_timing',
      kind: 'setup',
      severity: 'info',
      title: 'Turn on track_io_timing',
      target: 'track_io_timing',
      why: 'Without it the time statements spend reading from disk is always 0, so I/O-bound statements look CPU-bound.',
      fix: 'ALTER SYSTEM SET track_io_timing = on;\nSELECT pg_reload_conf();',
      details: {},
      signature: null,
    });
  }
  if (!info.monitorRole) {
    out.push({
      key: 'setup:pg_monitor',
      kind: 'setup',
      severity: 'info',
      title: `Grant pg_monitor to ${info.user}`,
      target: info.user,
      why: `${info.user} is not a member of pg_monitor, so statements and sessions of other users show as <insufficient privilege>.`,
      fix: `GRANT pg_monitor TO ${sqlIdent(info.user)};`,
      details: {},
      signature: null,
    });
  }
}

/** Runs every rule; `evaluated` lists the kinds whose input was complete (only those may resolve). */
export function evaluateRules(input: RuleInput): { findings: Finding[]; evaluated: Set<DbmRecommendationKind> } {
  const evaluated = new Set<DbmRecommendationKind>(['setup']);
  const findings: Finding[] = [];
  const parsed = new Map(input.queries.map((q) => [q.signature, parseQuery(q.query)]));
  if (input.tables) {
    evaluated.add('bloat');
    if (input.scanRates) evaluated.add('missing_index').add('seq_scan');
  }
  if (input.indexes) evaluated.add('unused_index').add('duplicate_index');
  if (input.dbStats) evaluated.add('xid_wraparound');
  if (input.replication) evaluated.add('replication_lag');
  if (input.cache) evaluated.add('cache_hit');
  if (input.snapshot) evaluated.add('connections');
  if (input.options.collectSamples) evaluated.add('idle_in_transaction');
  if (input.statementsAvailable) evaluated.add('temp_spill');
  if (input.scanRates) scanRules(input, parsed, findings);
  indexRules(input, findings);
  bloatRules(input, findings);
  cacheRule(input, findings);
  connectionRule(input, findings);
  idleRule(input, findings);
  tempRules(input, findings);
  replicationRule(input, findings);
  xidRule(input, findings);
  setupRules(input, findings);
  const unique = new Map(findings.map((f) => [f.key, f]));
  return { findings: [...unique.values()], evaluated };
}

// ------------------------------------------------------------------------------ gathering

const tableKey = (s: RawTableStats) => `${s.schema}.${s.table}`;

/** Scan rates since the previous run; the baseline moves forward once it is old enough. */
export function scanRates(live: Live, database: string, current: RawTableStats[], now: number): { scans: TableScan[]; usable: boolean } {
  const base = live.tableBaseline.get(database);
  const usable = !!base && now - base.at >= BASELINE_MIN_MS;
  const scans = current.map((s): TableScan => {
    const p = usable ? base!.tables.get(tableKey(s)) : undefined;
    if (!p || s.seqScan < p.seqScan) return { database, stats: s, seqPerHour: null, rowsPerScan: null };
    const hours = (now - base!.at) / HOUR;
    const scansDelta = s.seqScan - p.seqScan;
    return { database, stats: s, seqPerHour: scansDelta / hours, rowsPerScan: scansDelta > 0 ? Math.max(0, s.seqTupRead - p.seqTupRead) / scansDelta : 0 };
  });
  if (!base || usable || now < base.at) live.tableBaseline.set(database, { at: now, tables: new Map(current.map((s) => [tableKey(s), s])) });
  return { scans, usable };
}

async function storedInput(ctx: Ctx, row: InstanceRow, options: DbmInstanceOptions, now: number) {
  const id = row.id;
  const from = at(now - HOUR);
  const to = at(now);
  const top = await rows<Record<string, unknown>>(
    ctx.db,
    sql`SELECT s.signature, sum(s.calls) AS calls, sum(s.total_ms) AS total_ms, sum(s.rows) AS rows, sum(s.temp_blks) AS temp_blks,
               sum(s.shared_read) AS shared_read, q.query, q.databases, q.users
          FROM dbm_query_stats s JOIN dbm_queries q ON q.instance_id = s.instance_id AND q.signature = s.signature
         WHERE s.instance_id = ${id} AND s.ts > ${from} AND s.ts <= ${to}
         GROUP BY s.signature, q.query, q.databases, q.users
         ORDER BY sum(s.total_ms) DESC
         LIMIT 300`,
  );
  const sigs = top.map((r) => String(r.signature));
  const plans = sigs.length
    ? await rows<{ signature: string; plan: unknown }>(
        ctx.db,
        sql`SELECT DISTINCT ON (signature) signature, plan FROM dbm_plans
             WHERE instance_id = ${id} AND signature = ANY(${textArray(sigs)}::text[]) AND first_seen_at <= ${to}
             ORDER BY signature, last_seen_at DESC`,
      )
    : [];
  const seqScans = new Map<string, string[]>();
  for (const p of plans) {
    const root = parsePlan(typeof p.plan === 'string' ? JSON.parse(p.plan) : p.plan);
    if (!root) continue;
    seqScans.set(
      p.signature,
      planNodes(root)
        .filter((n) => /Seq Scan$/.test(n.type) && n.relation)
        .map((n) => n.relation!),
    );
  }
  const queries: RuleQuery[] = top.map((r) => ({
    signature: String(r.signature),
    query: String(r.query ?? ''),
    database: strArray(r.databases)[0] ?? null,
    user: strArray(r.users)[0] ?? null,
    calls: num(r.calls),
    totalMs: num(r.total_ms),
    rows: num(r.rows),
    tempBlks: num(r.temp_blks),
    sharedRead: num(r.shared_read),
    seqScans: seqScans.get(String(r.signature)) ?? [],
  }));

  const [blocks] = await rows<{ hit: unknown; read: unknown; n: unknown }>(
    ctx.db,
    sql`SELECT sum(("values"->>'blocksHit')::float8) AS hit, sum(("values"->>'blocksRead')::float8) AS read, count(*) AS n
          FROM dbm_instance_stats WHERE instance_id = ${id} AND ts > ${from} AND ts <= ${to} AND ("values"->>'blocksHit') IS NOT NULL`,
  );
  let cache: RuleInput['cache'] = blocks && num(blocks.n) >= 3 ? { hit: num(blocks.hit), read: num(blocks.read) } : null;
  if (!cache && queries.length) {
    const [q] = await rows<{ hit: unknown; read: unknown }>(
      ctx.db,
      sql`SELECT sum(shared_hit) AS hit, sum(shared_read) AS read FROM dbm_query_stats WHERE instance_id = ${id} AND ts > ${from} AND ts <= ${to}`,
    );
    if (q && num(q.hit) + num(q.read) > 0) cache = { hit: num(q.hit), read: num(q.read) };
  }

  const [snap] = await rows<{ connections: unknown; idle_in_transaction: unknown }>(
    ctx.db,
    sql`SELECT connections, idle_in_transaction FROM dbm_snapshots
         WHERE instance_id = ${id} AND ts > ${at(now - 5 * MIN)} AND ts <= ${to} ORDER BY ts DESC LIMIT 1`,
  );
  const idle = options.collectSamples
    ? await rows<Record<string, unknown>>(
        ctx.db,
        sql`SELECT pid, duration_ms, query, signature, database, username, application FROM dbm_samples
             WHERE instance_id = ${id} AND ts > ${at(now - 10 * MIN)} AND ts <= ${to}
               AND state LIKE 'idle in transaction%' AND duration_ms >= ${options.idleInTransactionSec * 1000}
             ORDER BY duration_ms DESC LIMIT 200`,
      )
    : [];
  return {
    queries,
    cache,
    snapshot: snap ? { connections: num(snap.connections), idleInTransaction: num(snap.idle_in_transaction) } : null,
    idleInTransaction: idle.map(
      (r): RuleSession => ({
        pid: num(r.pid),
        durationMs: num(r.duration_ms),
        query: String(r.query ?? ''),
        signature: (r.signature as string | null) ?? null,
        database: (r.database as string | null) ?? null,
        user: (r.username as string | null) ?? null,
        application: (r.application as string | null) ?? null,
      }),
    ),
  };
}

/** Upserts findings and resolves the ones that went away (for the evaluated kinds only). */
export async function saveFindings(ctx: Ctx, instanceId: string, findings: Finding[], evaluated: Set<DbmRecommendationKind>, now: number): Promise<{ opened: number; resolved: number }> {
  const existing = await ctx.db
    .select({ id: dbmRecommendations.id, key: dbmRecommendations.key, kind: dbmRecommendations.kind, status: dbmRecommendations.status })
    .from(dbmRecommendations)
    .where(eq(dbmRecommendations.instanceId, instanceId));
  const byKey = new Map(existing.map((r) => [r.key, r]));
  const ts = new Date(now);
  let opened = 0;
  for (const f of findings) {
    const values = { kind: f.kind, severity: f.severity, title: f.title, target: f.target, why: f.why, fix: f.fix, details: f.details, signature: f.signature, lastSeenAt: ts };
    const prev = byKey.get(f.key);
    if (!prev) {
      const inserted = await ctx.db
        .insert(dbmRecommendations)
        .values({ instanceId, key: f.key, ...values, status: 'open', firstSeenAt: ts })
        .onConflictDoNothing()
        .returning({ id: dbmRecommendations.id });
      opened += inserted.length;
      continue;
    }
    const reopen = prev.status === 'resolved';
    if (reopen) opened++;
    await ctx.db
      .update(dbmRecommendations)
      .set({ ...values, ...(reopen ? { status: 'open', firstSeenAt: ts, resolvedAt: null } : {}) })
      .where(eq(dbmRecommendations.id, prev.id));
  }
  const seen = new Set(findings.map((f) => f.key));
  const gone = existing.filter((r) => r.status !== 'resolved' && evaluated.has(r.kind as DbmRecommendationKind) && !seen.has(r.key));
  for (const r of gone) await ctx.db.update(dbmRecommendations).set({ status: 'resolved', resolvedAt: ts }).where(eq(dbmRecommendations.id, r.id));
  return { opened, resolved: gone.length };
}

/** One recommendations run for one instance. `live` overrides the shared connection (demo backfill). */
export async function runRecommendations(
  ctx: Ctx,
  row: InstanceRow,
  opts: { now?: number; live?: Live } = {},
): Promise<{ findings: number; opened: number; resolved: number; error: string | null }> {
  const now = opts.now ?? Date.now();
  const options = normalizeOptions(row.options);
  const live = opts.live ?? getLive(ctx, row);
  const { info } = await refreshInfo(live, now);
  let tables: TableScan[] | null = [];
  let indexes: RawIndexStats[] | null = [];
  let ratesReady = true;
  let error: string | null = null;
  for (const db of databasesOf(info, options)) {
    try {
      const [t, ix] = await Promise.all([
        withTimeout(live.source.tables(db), CATALOG_TIMEOUT_MS, `tables of ${db}`),
        withTimeout(live.source.indexes(db), CATALOG_TIMEOUT_MS, `indexes of ${db}`),
      ]);
      const { scans, usable } = scanRates(live, db, t, now);
      if (!usable) ratesReady = false;
      tables?.push(...scans);
      indexes?.push(...ix);
    } catch (err) {
      error = `${db}: ${errorMessage(err)}`;
      tables = null;
      indexes = null;
      ratesReady = false;
      break;
    }
  }
  const [dbStats, replication] = await Promise.all([live.source.databaseStats().catch(() => null), live.source.replication().catch(() => null)]);
  const stored = await storedInput(ctx, row, options, now);
  const { findings, evaluated } = evaluateRules({
    now,
    instanceName: row.name,
    info,
    options,
    tables,
    scanRates: ratesReady,
    indexes,
    dbStats,
    replication,
    statementsAvailable: options.collectStatements && info.statementsEnabled,
    ...stored,
  });
  const saved = await saveFindings(ctx, row.id, findings, evaluated, now);
  await ctx.db.update(dbmInstances).set({ lastRecommendationsAt: new Date(now) }).where(eq(dbmInstances.id, row.id));
  return { findings: findings.length, ...saved, error };
}

/** Loop pass: every enabled, reachable instance with recommendations on. */
export async function recommendDue(ctx: Ctx): Promise<number> {
  const now = Date.now();
  const due = (await loadInstances(ctx, { due: true })).filter(
    (i: InstanceWithService) =>
      normalizeOptions(i.row.options).recommendations &&
      i.row.status !== 'error' &&
      i.row.status !== 'pending' &&
      (!i.row.lastRecommendationsAt || now - i.row.lastRecommendationsAt.getTime() >= MIN_RUN_GAP_MS),
  );
  for (const item of due) {
    try {
      const r = await runRecommendations(ctx, item.row);
      if (r.error) ctx.log.debug('dbm: recommendations skipped a database', { instance: item.row.name, error: r.error });
    } catch (err) {
      ctx.log.debug('dbm: recommendations failed', { instance: item.row.name, error: errorMessage(err) });
    }
  }
  return due.length;
}

export const RECOMMENDATION_INTERVAL_MS = 5 * MIN;
