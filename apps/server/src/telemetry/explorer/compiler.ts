// Compiler of the Data explorer SQL dialect. A parsed query becomes one SELECT statement over the
// catalog's virtual tables:
// - every table is a derived subquery that reads only the columns the query uses, inside a bounded
//   time range (from the query's own conditions, the time picker or a default window);
// - user values (literals and {{params}}) are always bound parameters, and every name in the output
//   text is an internal one (t1, q1, c1), so nothing the user typed is spliced into SQL;
// - the row count is capped (one extra row is fetched to detect truncation);
// - types are checked here, so most mistakes are reported with their position in the query.
import type { Role } from '../../shared/types';
import type { Expr, FrameBound, FromItem, OrderItem, Query, SelectCore, SelectItem, WindowSpec } from './ast';
import { compileCall, datePart, timeValue, type CallHost } from './calls';
import { canSee, catalogTable, TABLES, USER_SCHEMAS, userTable, type BuildArgs, type CatalogTable, type ColType, type UserTableInfo } from './catalog';
import { constString as evalString, evalInterval, evalNumber, evalTime, substParams, type ConstEnv, type ConstInterval } from './consteval';
import { EMPTY, Frag, ident, join, Param, q, raw, textParam } from './frag';
import { hasLoneSurrogate, SqlError, withPosition } from './lexer';
import { parseSql } from './parser';
import { DAY, HOUR, MINUTE, parseTimestamp } from './timeparse';
import {
  coerce,
  colType,
  common,
  didYouMean,
  fail,
  fromLiteral,
  LABEL,
  nullOf,
  numberLiteral,
  safeBool,
  safeNumber,
  safeTimestamp,
  suggest,
  textLiteral,
  toText,
  typedParam,
  type Clause,
  type CxBase,
  type E,
  type T,
} from './typing';

export const DEFAULT_LIMIT = 1000;
export const MAX_LIMIT = 100_000;
export const DEFAULT_MAX_RANGE_DAYS = 400;
const MAX_OFFSET = 10_000_000;
const MAX_COLUMNS = 1000;
const MAX_TABLE_REFS = 64;
const MAX_IN_LIST = 10_000;
/** Expression nodes compiled per query (select aliases can be expanded more than once). */
const MAX_WORK = 200_000;
const MIN_TIME = Date.UTC(1900, 0, 1);
const MAX_TIME = Date.UTC(9999, 11, 31);
const ROLLUP_MS = 5 * MINUTE;
const RAW_METRIC_DAYS = 3;

export interface CompileOptions {
  role: Role;
  userId: string;
  /** now() of the query, epoch milliseconds (default: the current time). */
  now?: number;
  /** The time picker's range, used for tables the query does not bound itself. */
  range?: { from: number; to: number } | null;
  /** {{param}} values by name. */
  params?: Record<string, string>;
  /** Row cap of the result (default 1,000, at most 100,000). */
  limit?: number;
  /** reference.* and views.* tables the query may read. */
  userTables?: UserTableInfo[];
  /** Metrics: raw points are read from this instant on, 5-minute rollups before it. */
  metricsCutoff?: number;
  /** Longest time range a table may be read over (default 400 days). */
  maxRangeDays?: number;
}

export interface OutputColumn {
  /** Name shown to the user (aliases, deduplicated). */
  name: string;
  /** Internal name of the column in the compiled statement. */
  key: string;
  type: ColType;
}

export interface TimeRange {
  table: string;
  alias: string;
  from: number;
  /** null: up to now (open-ended). */
  to: number | null;
  source: 'where' | 'picker' | 'default';
}

/** Rows of a computed table (on-call schedules) that the executor fills in before running. */
export interface ComputedRequest {
  kind: 'oncall_shifts' | 'oncall_now';
  param: Param;
  from: number;
  to: number;
}

export interface CompiledQuery {
  frag: Frag;
  columns: OutputColumn[];
  /** Row cap of the result. */
  limit: number;
  /** The statement fetches limit + 1 rows: an extra row means the result was truncated. */
  probe: boolean;
  /** Catalog and user tables read. */
  tables: string[];
  timeRanges: TimeRange[];
  computed: ComputedRequest[];
  warnings: string[];
  /** Internal names (t1, q1, c1) and what the user calls them, for database error messages. */
  names: Map<string, string>;
  now: number;
}

type ColNode = Extract<Expr, { k: 'col' }>;
type TableItem = Extract<FromItem, { k: 'table' }>;

interface ColRef {
  type: ColType;
  ref: Frag;
}

/** A table, CTE or subquery in a FROM clause. */
interface ScopeItem {
  /** The name the query uses for it (its alias, else the table name). */
  alias: string;
  /** Internal alias (tN). */
  internal: string;
  /** Columns in `SELECT *` order. */
  cols: Map<string, ColRef>;
  /** Catalog or user table (time ranges, columns read). */
  table?: CatalogTable;
  used: Set<string>;
  /** Bounds of the time column from the query's conditions. */
  lo?: number;
  hi?: number;
  range?: { from: number; to: number | null };
  computed?: Param;
  render(): Frag;
}

interface Cx extends CxBase {
  scope: ScopeItem[];
  /** SELECT aliases usable in HAVING and ORDER BY expressions (null: the alias is ambiguous). */
  aliases?: Map<string, Expr | null>;
}

/** A compiled select-list item. */
interface Output {
  e: E;
  name: string;
  /** Source of a non-star item, for GROUP BY / ORDER BY matching. */
  shape?: string;
}

interface Compiled {
  frag: Frag;
  columns: OutputColumn[];
  probe: boolean;
}

/** One SELECT of a query: its outputs, and its text once the output types and names are known. */
interface Member {
  pos: number;
  outs: Output[];
  assemble(types: ColType[], keys: string[]): Frag;
}

interface CteInfo {
  internal: string;
  columns: OutputColumn[];
}

interface HintSource {
  e: Expr;
  /** Scope the condition was compiled in (to resolve unqualified columns). */
  scope: ScopeItem[];
  /** Items whose rows the condition filters (a LEFT JOIN condition only filters the joined table). */
  items: ScopeItem[];
}

type CompareOp = '<' | '<=' | '>' | '>=' | '=';

const FLIP: Record<string, CompareOp | undefined> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '=': '=' };

const CAST_TYPE: Record<Extract<Expr, { k: 'cast' }>['type'], ColType> = {
  number: 'number',
  integer: 'number',
  text: 'text',
  boolean: 'bool',
  timestamp: 'timestamp',
  date: 'timestamp',
  interval: 'interval',
  json: 'json',
};

const OP_VERB: Record<string, string> = { '+': 'add', '-': 'subtract', '*': 'multiply', '/': 'divide', '%': 'take the remainder of' };

/** Top-level AND-ed conditions. */
function conjuncts(e: Expr, out: Expr[] = []): Expr[] {
  if (e.k === 'bin' && e.op === 'and') {
    conjuncts(e.l, out);
    conjuncts(e.r, out);
  } else out.push(e);
  return out;
}

/** An expression's structure without positions, to recognize the same expression written twice. */
function shape(e: Expr): string {
  return JSON.stringify(e, (k, v: unknown) => (k === 'pos' || k === 'fieldPos' || k === 'aliasPos' || k === 'raw' ? undefined : v));
}

/** The column name PostgreSQL would give an unaliased select item (roughly). */
function defaultName(e: Expr): string {
  switch (e.k) {
    case 'col':
      return e.name;
    case 'fn':
      return e.name;
    case 'cast': {
      const n = defaultName(e.e);
      return n === '?column?' ? e.type : n;
    }
    case 'subscript':
      if (e.key.k === 'lit' && typeof e.key.value === 'string' && e.key.value) return e.key.value;
      return defaultName(e.e);
    case 'extract':
      return e.field.toLowerCase();
    case 'case':
      return 'case';
    case 'now':
      return e.what === 'now' ? 'now' : 'current_date';
    case 'typed':
      return e.type;
    default:
      return '?column?';
  }
}

/** Unique output names: repeated names get _2, _3, … */
function dedupe(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((n) => {
    let out = n;
    for (let i = 2; seen.has(out); i++) out = `${n.slice(0, 56)}_${i}`;
    seen.add(out);
    return out;
  });
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** A duration for messages: 1 hour, 30 days. */
function duration(ms: number): string {
  if (ms % DAY === 0) return plural(ms / DAY, 'day');
  if (ms % HOUR === 0) return plural(ms / HOUR, 'hour');
  return plural(Math.round(ms / MINUTE), 'minute');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** A text[] literal for a JSON path, sent as a bound value. */
function pgTextArray(parts: string[]): string {
  return `{${parts.map((p) => `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;
}

/** Explicit select aliases, for HAVING and ORDER BY expressions. */
function aliasMap(items: SelectItem[]): Map<string, Expr | null> {
  const m = new Map<string, Expr | null>();
  for (const it of items) {
    if (!it.alias) continue;
    m.set(it.alias, m.has(it.alias) ? null : it.e);
  }
  return m;
}

/** The default metrics cutoff: raw points are kept for 3 days, on 5-minute boundaries. */
export function defaultMetricsCutoff(now: number, rawDays = RAW_METRIC_DAYS): number {
  return Math.ceil((now - rawDays * DAY) / ROLLUP_MS) * ROLLUP_MS;
}

/** Compiles a query. Throws SqlError (with line and column) for queries the dialect rejects. */
export function compileSql(text: string, opts: CompileOptions): CompiledQuery {
  const ast = parseSql(text);
  try {
    return new Compiler(opts).compile(ast);
  } catch (err) {
    if (err instanceof SqlError) throw withPosition(err, text);
    throw err;
  }
}

/** Replaces internal names (t1, q2, c3) in a database error message with the user's names. */
export function humanizeError(message: string, names: Map<string, string>): string {
  return message.replace(/\b[tqc]\d+\b/g, (m) => names.get(m) ?? m);
}

class Compiler implements CallHost<Cx> {
  readonly now: number;
  private readonly env: ConstEnv;
  private readonly cap: number;
  private readonly maxRangeMs: number;
  private readonly metricsCutoff: number;
  private readonly userTables = new Map<string, UserTableInfo>();
  private readonly counters = { t: 0, q: 0, c: 0 };
  private readonly names = new Map<string, string>();
  /** WITH queries visible at the current point, innermost last. */
  private readonly ctes: Array<Map<string, CteInfo>> = [];
  /** FROM scopes of the SELECTs being compiled, innermost last (for error messages). */
  private readonly scopes: ScopeItem[][] = [];
  private readonly tables = new Set<string>();
  private readonly timeRanges: TimeRange[] = [];
  private readonly computed: ComputedRequest[] = [];
  private readonly warnings: string[] = [];
  private tableRefs = 0;
  private work = 0;
  private readonly badParams = new Set<string>();

  constructor(private readonly opts: CompileOptions) {
    this.now = Math.floor(opts.now ?? Date.now());
    const params = new Map<string, string>();
    for (const [k, raw] of Object.entries(opts.params ?? {})) {
      const v = String(raw);
      // such values are refused where they are used (see missing), including inside string literals
      if (v.includes('\u0000') || hasLoneSurrogate(v)) this.badParams.add(k.toLowerCase());
      else params.set(k.toLowerCase(), v);
    }
    this.env = { now: this.now, params };
    const limit = Math.floor(opts.limit ?? DEFAULT_LIMIT);
    this.cap = Number.isFinite(limit) ? Math.min(MAX_LIMIT, Math.max(1, limit)) : DEFAULT_LIMIT;
    this.maxRangeMs = Math.max(1, opts.maxRangeDays ?? DEFAULT_MAX_RANGE_DAYS) * DAY;
    this.metricsCutoff = opts.metricsCutoff ?? defaultMetricsCutoff(this.now);
    for (const t of opts.userTables ?? []) this.userTables.set(`${t.schema}.${t.name}`, t);
  }

  compile(ast: Query): CompiledQuery {
    const r = this.query(ast, this.cap);
    return {
      frag: r.frag,
      columns: r.columns,
      limit: this.cap,
      probe: r.probe,
      tables: [...this.tables],
      timeRanges: this.timeRanges,
      computed: this.computed,
      warnings: [...new Set(this.warnings)],
      names: this.names,
      now: this.now,
    };
  }

  private warn(message: string): void {
    if (this.warnings.length < 50) this.warnings.push(message);
  }

  private newName(prefix: 't' | 'q' | 'c', label: string): string {
    const n = `${prefix}${++this.counters[prefix]}`;
    this.names.set(n, label);
    return n;
  }

  private cx(clause: Clause, scope: ScopeItem[], aliases?: Map<string, Expr | null>): Cx {
    const agg = clause === 'select' || clause === 'having' || clause === 'order';
    const win = clause === 'select' || clause === 'order';
    return { clause, agg, win, inAgg: false, inWin: false, scope, aliases };
  }

  // ---------------------------------------------------------------- queries

  /** A query; `cap` is set for the top-level query only (its LIMIT is capped). */
  private query(qy: Query, cap?: number): Compiled {
    const frame = new Map<string, CteInfo>();
    this.ctes.push(frame);
    try {
      const withs: Frag[] = [];
      for (const c of qy.ctes) {
        const inner = this.query(c.query);
        let columns = inner.columns;
        if (c.columns) {
          if (c.columns.length !== columns.length) fail(`WITH query ${c.name} returns ${plural(columns.length, 'column')} but names ${c.columns.length}`, c.pos);
          const dup = c.columns.find((n, i) => c.columns!.indexOf(n) !== i);
          if (dup) fail(`Column ${dup} is named twice in WITH query ${c.name}`, c.pos);
          columns = columns.map((col, i) => ({ ...col, name: c.columns![i]! }));
        }
        const internal = this.newName('q', c.name);
        withs.push(q`${ident(internal)} AS (${inner.frag})`);
        frame.set(c.name, { internal, columns });
      }
      const body = this.body(qy, cap);
      const frag = withs.length ? q`WITH ${join(withs, ', ')} ${body.frag}` : body.frag;
      return { frag, columns: body.columns, probe: body.probe };
    } finally {
      this.ctes.pop();
    }
  }

  private body(qy: Query, cap?: number): Compiled {
    const only = qy.members.length === 1 ? qy.members[0]! : undefined;
    let text: Frag;
    let columns: OutputColumn[];
    if (only?.k === 'select') {
      const m = this.select(only, qy.orderBy);
      const types = m.outs.map((o) => colType(o.e.t));
      const names = dedupe(m.outs.map((o) => o.name));
      const keys = names.map((n) => this.newName('c', n));
      text = m.assemble(types, keys);
      columns = names.map((name, i) => ({ name, key: keys[i]!, type: types[i]! }));
    } else {
      const members = qy.members.map((m) => (m.k === 'select' ? this.select(m, []) : this.nested(m)));
      const first = members[0]!;
      const n = first.outs.length;
      for (const m of members) {
        if (m.outs.length !== n) fail(`Each part of a UNION ALL must return the same number of columns: the first returns ${n}, this one ${m.outs.length}`, m.pos);
      }
      const types = first.outs.map((_, i) => colType(common(members.map((m) => m.outs[i]!.e), `column ${i + 1} of the UNION ALL`)));
      const names = dedupe(first.outs.map((o) => o.name));
      const keys = names.map((nm) => this.newName('c', nm));
      const parts = members.map((m) => m.assemble(types, keys));
      text = parts.length === 1 ? parts[0]! : join(parts.map((p) => q`(${p})`), ' UNION ALL ');
      if (qy.orderBy.length) text = q`${text} ORDER BY ${join(qy.orderBy.map((o) => this.unionOrder(o, names, keys)), ', ')}`;
      columns = names.map((name, i) => ({ name, key: keys[i]!, type: types[i]! }));
    }
    let probe = false;
    if (cap !== undefined) {
      const n = qy.limit ? this.count(qy.limit, 'LIMIT') : undefined;
      if (n !== undefined && n <= cap) text = q`${text} LIMIT ${typedParam(String(n), 'int8')}`;
      else {
        if (n !== undefined) this.warn(`LIMIT ${n} is above the row cap of ${cap}: showing at most ${cap} rows`);
        text = q`${text} LIMIT ${typedParam(String(cap + 1), 'int8')}`;
        probe = true;
      }
    } else if (qy.limit) {
      text = q`${text} LIMIT ${typedParam(String(this.count(qy.limit, 'LIMIT')), 'int8')}`;
    }
    if (qy.offset) {
      const off = this.count(qy.offset, 'OFFSET');
      if (off > MAX_OFFSET) fail(`OFFSET is limited to ${MAX_OFFSET.toLocaleString('en-US')}`, qy.offset.pos);
      if (off) text = q`${text} OFFSET ${typedParam(String(off), 'int8')}`;
    }
    return { frag: text, columns, probe };
  }

  /** A parenthesized query inside a UNION ALL, read through a derived table. */
  private nested(qy: Query): Member {
    const inner = this.query(qy);
    const internal = this.newName('t', 'subquery');
    const outs: Output[] = inner.columns.map((c) => ({ e: { f: q`${ident(internal)}.${ident(c.key)}`, t: c.type, pos: qy.pos }, name: c.name }));
    return {
      pos: qy.pos,
      outs,
      assemble: (types, keys) => {
        const list = outs.map((o, i) => q`${this.conv(o.e, types[i]!)} AS ${ident(keys[i]!)}`);
        return q`SELECT ${join(list, ', ')} FROM (${inner.frag}) AS ${ident(internal)}`;
      },
    };
  }

  /** ORDER BY of a UNION ALL: output names and positions only. */
  private unionOrder(o: OrderItem, names: string[], keys: string[]): Frag {
    const e = o.e;
    let i = -1;
    if (e.k === 'lit' && typeof e.value === 'number' && Number.isInteger(e.value)) {
      if (e.value < 1 || e.value > names.length) fail(`ORDER BY position ${e.value} is not in the select list (1 to ${names.length})`, e.pos);
      i = e.value - 1;
    } else if (e.k === 'col' && !e.table) {
      i = names.indexOf(e.name);
      if (i < 0) fail(`ORDER BY of a UNION ALL can only use output columns, and ${e.name} is not one${didYouMean(e.name, names)}`, e.pos);
    } else fail('ORDER BY of a UNION ALL can only use output column names or positions: wrap the UNION ALL in a subquery to sort by an expression', e.pos);
    return this.orderFrag(ident(keys[i]!), o);
  }

  private orderFrag(f: Frag, o: OrderItem): Frag {
    return q`${f}${o.desc ? raw(' DESC') : EMPTY}${o.nulls ? raw(o.nulls === 'first' ? ' NULLS FIRST' : ' NULLS LAST') : EMPTY}`;
  }

  /** LIMIT and OFFSET values: constant whole numbers. */
  private count(e: Expr, what: string): number {
    this.checkParams(e);
    const v = evalNumber(e, this.env);
    if (v === undefined) {
      // compile it for a precise error (missing {{params}} inside strings, unknown columns)
      this.expr(e, this.cx('limit', []));
      return fail(`${what} must be a constant whole number`, e.pos);
    }
    if (!Number.isInteger(v) || v < 0) fail(`${what} must be a whole number of 0 or more`, e.pos);
    if (!Number.isSafeInteger(v)) fail(`${what} is too large`, e.pos);
    return v;
  }

  /** Converts an output value to its column type. */
  private conv(e: E, t: ColType): Frag {
    if (e.t === t) return e.f;
    return coerce(e, t, this.now, 'A column of the UNION ALL').f;
  }

  // ---------------------------------------------------------------- SELECT

  private select(core: SelectCore, orderBy: OrderItem[]): Member {
    const scope: ScopeItem[] = [];
    this.scopes.push(scope);
    try {
      return this.selectIn(core, orderBy, scope);
    } finally {
      this.scopes.pop();
    }
  }

  private selectIn(core: SelectCore, orderBy: OrderItem[], scope: ScopeItem[]): Member {
    const hints: HintSource[] = [];
    const joins: Array<{ kind: 'inner' | 'left'; item: ScopeItem; on: Frag }> = [];
    if (core.from) {
      scope.push(this.addFrom(core.from, scope));
      for (const j of core.joins) {
        const item = this.addFrom(j.item, scope);
        scope.push(item);
        const visible = [...scope];
        const on = this.bool(j.on, this.cx('on', visible), 'The JOIN condition');
        joins.push({ kind: j.kind, item, on });
        hints.push({ e: j.on, scope: visible, items: j.kind === 'inner' ? visible : [item] });
      }
    }

    const scx = this.cx('select', scope);
    const outs: Output[] = [];
    for (const it of core.items) {
      if (it.e.k === 'star') {
        const star = it.e;
        if (!scope.length) fail('SELECT * needs a FROM clause', star.pos);
        const items = star.table ? [this.scopeItem(scope, star.table, star.pos)] : scope;
        for (const s of items) {
          for (const [name, c] of s.cols) {
            s.used.add(name);
            outs.push({ e: { f: c.ref, t: c.type, pos: star.pos }, name });
          }
        }
        continue;
      }
      const e = this.expr(it.e, scx);
      outs.push({ e, name: (it.alias ?? defaultName(it.e)).slice(0, 63), shape: shape(it.e) });
    }
    if (outs.length > MAX_COLUMNS) fail(`A query can return at most ${MAX_COLUMNS} columns`, core.pos);

    let where: Frag | undefined;
    if (core.where) {
      where = this.bool(core.where, this.cx('where', scope), 'The WHERE condition');
      hints.push({ e: core.where, scope, items: scope });
    }
    const gcx = this.cx('group', scope);
    const groups = core.groupBy.map((g) => {
      const i = this.outputIndex(g, outs, false, scope, 'GROUP BY');
      return i !== undefined ? raw(String(i + 1)) : this.sortKey(this.expr(g, gcx));
    });
    const aliases = aliasMap(core.items);
    const having = core.having ? this.bool(core.having, this.cx('having', scope, aliases), 'The HAVING condition') : undefined;
    const ocx = this.cx('order', scope, aliases);
    const order = orderBy.map((o) => {
      const i = this.outputIndex(o.e, outs, true, scope, 'ORDER BY');
      return this.orderFrag(i !== undefined ? raw(String(i + 1)) : this.sortKey(this.expr(o.e, ocx)), o);
    });

    // every column reference is known now: settle the time ranges and render the tables
    for (const h of hints) this.applyHints(h);
    for (const s of scope) this.finishRange(s);
    let from = EMPTY;
    if (scope.length) {
      const parts: Frag[] = [scope[0]!.render()];
      for (const j of joins) parts.push(q` ${raw(j.kind === 'left' ? 'LEFT JOIN' : 'JOIN')} ${j.item.render()} ON ${j.on}`);
      from = q` FROM ${join(parts, '')}`;
    }
    return {
      pos: core.pos,
      outs,
      assemble: (types, keys) => {
        const list = outs.map((o, i) => q`${this.conv(o.e, types[i]!)} AS ${ident(keys[i]!)}`);
        return q`SELECT ${core.distinct ? raw('DISTINCT ') : EMPTY}${join(list, ', ')}${from}${where ? q` WHERE ${where}` : EMPTY}${
          groups.length ? q` GROUP BY ${join(groups, ', ')}` : EMPTY
        }${having ? q` HAVING ${having}` : EMPTY}${order.length ? q` ORDER BY ${join(order, ', ')}` : EMPTY}`;
      },
    };
  }

  /**
   * The select-list position a GROUP BY or ORDER BY term refers to: a position number, an output
   * name (for GROUP BY only when no FROM column has that name, as in PostgreSQL) or the same
   * expression as a select item.
   */
  private outputIndex(e: Expr, outs: Output[], namesFirst: boolean, scope: ScopeItem[], what: string): number | undefined {
    if (e.k === 'lit' && typeof e.value === 'number') {
      if (!Number.isInteger(e.value)) return undefined;
      if (e.value < 1 || e.value > outs.length) fail(`${what} position ${e.value} is not in the select list (1 to ${outs.length})`, e.pos);
      return e.value - 1;
    }
    if (e.k === 'col' && !e.table && (namesFirst || !scope.some((s) => s.cols.has(e.name)))) {
      const hits = outs.flatMap((o, i) => (o.name === e.name ? [i] : []));
      if (hits.length > 1 && new Set(hits.map((i) => outs[i]!.shape ?? `*${i}`)).size > 1) fail(`${what} ${e.name} is ambiguous: more than one select item is called ${e.name}`, e.pos);
      if (hits.length) return hits[0];
    }
    const s = shape(e);
    const i = outs.findIndex((o) => o.shape === s);
    return i >= 0 ? i : undefined;
  }

  /** A value usable in GROUP BY, ORDER BY, PARTITION BY and IS NULL. */
  private sortKey(e: E): Frag {
    return e.t === 'unknown' || e.t === 'null' ? toText(e).f : e.f;
  }

  // ---------------------------------------------------------------- FROM

  private addFrom(item: FromItem, scope: ScopeItem[]): ScopeItem {
    if (++this.tableRefs > MAX_TABLE_REFS) fail(`A query can read at most ${MAX_TABLE_REFS} tables`, item.pos);
    const alias = item.k === 'subquery' ? item.alias : (item.alias ?? item.name);
    if (scope.some((s) => s.alias === alias)) fail(`${alias} is used more than once in FROM: give one of them an alias`, item.pos);
    if (item.k === 'subquery') {
      const inner = this.query(item.query);
      const internal = this.newName('t', alias);
      return this.derived(alias, internal, inner.columns, () => q`(${inner.frag}) AS ${ident(internal)}`);
    }
    const cte = item.schema ? undefined : this.findCte(item.name);
    if (cte) {
      const internal = this.newName('t', alias);
      return this.derived(alias, internal, cte.columns, () => q`${ident(cte.internal)} AS ${ident(internal)}`);
    }
    const table = this.resolveTable(item);
    this.tables.add(table.name);
    const internal = this.newName('t', alias);
    const cols = new Map<string, ColRef>(table.columns.map((c) => [c.name, { type: c.type, ref: q`${ident(internal)}.${ident(c.name)}` }]));
    const s: ScopeItem = { alias, internal, cols, table, used: new Set(), render: () => this.renderTable(s) };
    return s;
  }

  private scopeItem(scope: ScopeItem[], alias: string, pos: number): ScopeItem {
    const s = scope.find((x) => x.alias === alias);
    if (s) return s;
    const renamed = scope.find((x) => x.table?.name === alias);
    if (renamed) return fail(`${alias} is called ${renamed.alias} in this query: write ${renamed.alias}.*`, pos);
    return fail(`Unknown table ${alias}${didYouMean(alias, scope.map((x) => x.alias))}`, pos);
  }

  private derived(alias: string, internal: string, columns: OutputColumn[], render: () => Frag): ScopeItem {
    const cols = new Map<string, ColRef>();
    for (const c of columns) if (!cols.has(c.name)) cols.set(c.name, { type: c.type, ref: q`${ident(internal)}.${ident(c.key)}` });
    return { alias, internal, cols, used: new Set(), render };
  }

  private findCte(name: string): CteInfo | undefined {
    for (let i = this.ctes.length - 1; i >= 0; i--) {
      const c = this.ctes[i]!.get(name);
      if (c) return c;
    }
    return undefined;
  }

  private resolveTable(item: TableItem): CatalogTable {
    if (!item.schema) {
      const t = catalogTable(item.name);
      if (t) {
        if (!canSee(this.opts.role, t)) fail(`Only ${t.minRole}s can read ${t.name}`, item.pos);
        return t;
      }
      const qualified = [...this.userTables.keys()].find((k) => k.endsWith(`.${item.name}`));
      if (qualified) fail(`Unknown table ${item.name}: write ${qualified}`, item.pos);
      const known = [...TABLES.filter((x) => canSee(this.opts.role, x)).map((x) => x.name), ...this.ctes.flatMap((m) => [...m.keys()])];
      return fail(`Unknown table ${item.name}${didYouMean(item.name, known)}`, item.pos);
    }
    if (!(USER_SCHEMAS as readonly string[]).includes(item.schema)) {
      return fail(`Unknown schema ${item.schema}: tables are unqualified (logs, spans, …), reference.<name> for uploaded CSV files or views.<name> for materialized views`, item.pos);
    }
    const info = this.userTables.get(`${item.schema}.${item.name}`);
    if (!info) {
      const known = [...this.userTables.values()].filter((t) => t.schema === item.schema).map((t) => t.name);
      const s = suggest(item.name, known);
      return fail(`Unknown table ${item.schema}.${item.name}${s ? ` (did you mean ${item.schema}.${s}?)` : ''}`, item.pos);
    }
    return userTable(info);
  }

  private renderTable(s: ScopeItem): Frag {
    const t = s.table!;
    const range = s.range;
    const lo = range ? typedParam(iso(range.from), 'timestamptz') : raw(`'-infinity'::timestamptz`);
    const hi = range && range.to !== null ? typedParam(iso(range.to), 'timestamptz') : null;
    const args: BuildArgs = {
      list: (overrides) => {
        const cols = t.columns.filter((c) => s.used.has(c.name));
        if (!cols.length) return raw('NULL AS "_"');
        return join(
          cols.map((c) => q`${raw(overrides?.[c.name] ?? c.sql)} AS ${ident(c.name)}`),
          ', ',
        );
      },
      timeCond: (expr) => {
        if (!range) return raw('TRUE');
        return hi ? q`${raw(expr)} >= ${lo} AND ${raw(expr)} < ${hi}` : q`${raw(expr)} >= ${lo}`;
      },
      lo,
      hi,
      viewer: { id: this.opts.userId, role: this.opts.role },
      metricsCutoff: typedParam(iso(this.metricsCutoff), 'timestamptz'),
      computed: s.computed ?? new Param('[]'),
    };
    return q`(${t.build(args)}) AS ${ident(s.internal)}`;
  }

  // ---------------------------------------------------------------- time ranges

  /** Narrows the time range of tables from `time_column <op> constant` conditions. */
  private applyHints(h: HintSource): void {
    for (const c of conjuncts(h.e)) {
      if (c.k === 'between') {
        if (c.not) continue;
        const s = this.timeItem(c.e, h);
        if (s) {
          this.bound(s, '>=', c.lo);
          this.bound(s, '<=', c.hi);
        }
        continue;
      }
      if (c.k !== 'bin') continue;
      const op = FLIP[c.op] ? (c.op as CompareOp) : undefined;
      if (!op) continue;
      const l = this.timeItem(c.l, h);
      if (l) this.bound(l, op, c.r);
      else {
        const r = this.timeItem(c.r, h);
        if (r) this.bound(r, FLIP[op]!, c.l);
      }
    }
  }

  /** The table whose time column `e` is, if the condition filters that table's rows. */
  private timeItem(e: Expr, h: HintSource): ScopeItem | undefined {
    if (e.k !== 'col') return undefined;
    let s: ScopeItem | undefined;
    if (e.table) s = h.scope.find((x) => x.alias === e.table);
    else {
      const hits = h.scope.filter((x) => x.cols.has(e.name));
      if (hits.length === 1) s = hits[0];
    }
    if (!s || !h.items.includes(s) || s.table?.time?.column !== e.name) return undefined;
    return s;
  }

  private bound(s: ScopeItem, op: CompareOp, value: Expr): void {
    const t = evalTime(value, this.env);
    if (!t) return;
    if (op === '>' || op === '>=' || op === '=') s.lo = Math.max(s.lo ?? -Infinity, Math.floor(t.ms - t.slack));
    if (op === '<') s.hi = Math.min(s.hi ?? Infinity, Math.ceil(t.ms + t.slack));
    if (op === '<=' || op === '=') s.hi = Math.min(s.hi ?? Infinity, Math.floor(t.ms + t.slack) + 1);
  }

  /** Decides the time range a table is read over. */
  private finishRange(s: ScopeItem): void {
    const t = s.table;
    if (!t) return;
    const spec = t.time;
    if (!spec) {
      if (t.computed === 'oncall_now') {
        s.computed = new Param('[]');
        this.computed.push({ kind: 'oncall_now', param: s.computed, from: this.now, to: this.now });
      }
      return;
    }
    const now = this.now;
    let from: number;
    let to: number | null;
    let source: TimeRange['source'];
    if (s.lo !== undefined || s.hi !== undefined) {
      source = 'where';
      if (s.lo !== undefined) {
        from = s.lo;
        to = s.hi ?? null;
      } else {
        to = s.hi!;
        from = to - spec.defaultWindowMs;
        this.warn(`${s.alias}.${spec.column} only has an upper bound: reading ${duration(spec.defaultWindowMs)} before it`);
      }
    } else if (this.opts.range) {
      source = 'picker';
      from = this.opts.range.from;
      to = this.opts.range.to;
    } else {
      source = 'default';
      from = now - spec.defaultWindowMs;
      to = spec.defaultForwardMs ? now + spec.defaultForwardMs : null;
      this.warn(`No time range for ${s.alias}: reading the last ${duration(spec.defaultWindowMs)}${spec.defaultForwardMs ? ` and the next ${duration(spec.defaultForwardMs)}` : ''}. Add a condition on ${s.alias}.${spec.column} or pick a time range.`);
    }
    const max = this.maxRangeMs;
    if ((to ?? now) - from > max) {
      if (to === null || to <= now) from = (to ?? now) - max;
      else if (from >= now) to = from + max;
      else {
        from = Math.max(from, now - max);
        if (to - from > max) to = from + max;
      }
      this.warn(`Time ranges are limited to ${duration(max)}: reading ${s.alias} from ${iso(from)}${to !== null ? ` to ${iso(to)}` : ''}`);
    }
    from = Math.min(Math.max(from, MIN_TIME), MAX_TIME);
    if (to !== null) to = Math.min(Math.max(to, MIN_TIME), MAX_TIME);
    s.range = { from, to };
    this.timeRanges.push({ table: t.name, alias: s.alias, from, to, source });
    if (t.computed === 'oncall_shifts') {
      s.computed = new Param('[]');
      this.computed.push({ kind: 'oncall_shifts', param: s.computed, from, to: to ?? Math.max(from, now) + (spec.defaultForwardMs ?? 0) });
    }
  }

  // ---------------------------------------------------------------- expressions

  expr(e: Expr, cx: Cx): E {
    if (++this.work > MAX_WORK) fail('Query is too complex', e.pos);
    switch (e.k) {
      case 'lit':
        return this.literal(e);
      case 'param': {
        const v = this.env.params.get(e.name);
        if (v === undefined) return this.missing(e.name, e.pos);
        return textLiteral(v, e.pos);
      }
      case 'col':
        return this.column(e, cx);
      case 'star':
        return fail(e.table ? `${e.table}.* is only allowed as a select item` : '* is only allowed as a select item and in count(*)', e.pos);
      case 'unary':
        return this.unary(e, cx);
      case 'bin':
        return this.binary(e, cx);
      case 'is': {
        if (e.what === 'null') return { f: q`(${this.sortKey(this.expr(e.e, cx))} IS ${raw(e.not ? 'NOT NULL' : 'NULL')})`, t: 'bool', pos: e.pos };
        const word = `${e.not ? 'NOT ' : ''}${e.what.toUpperCase()}`;
        return { f: q`(${this.bool(e.e, cx, `The value before IS ${word}`)} IS ${raw(word)})`, t: 'bool', pos: e.pos };
      }
      case 'distinctfrom': {
        const l = this.expr(e.l, cx);
        const r = this.expr(e.r, cx);
        const t = this.shared([l, r], 'IS DISTINCT FROM');
        return { f: q`(${this.as(l, t, 'IS DISTINCT FROM')} IS ${raw(e.not ? 'NOT DISTINCT' : 'DISTINCT')} FROM ${this.as(r, t, 'IS DISTINCT FROM')})`, t: 'bool', pos: e.pos };
      }
      case 'in':
        return this.inExpr(e, cx);
      case 'between': {
        const x = this.expr(e.e, cx);
        const lo = this.expr(e.lo, cx);
        const hi = this.expr(e.hi, cx);
        const t = this.shared([x, lo, hi], 'BETWEEN');
        if (t === 'json') fail("JSON values cannot be compared with BETWEEN: compare a value inside them, such as x['key']", e.pos);
        const w = raw(e.not ? 'NOT BETWEEN' : 'BETWEEN');
        return { f: q`(${this.as(x, t, 'BETWEEN')} ${w} ${this.as(lo, t, 'BETWEEN')} AND ${this.as(hi, t, 'BETWEEN')})`, t: 'bool', pos: e.pos };
      }
      case 'like': {
        const word = `${e.not ? 'NOT ' : ''}${e.op.toUpperCase()}`;
        const x = this.textish(this.expr(e.e, cx), `The value before ${word}`);
        const p = this.textish(this.expr(e.pattern, cx), `The pattern of ${word}`);
        return { f: q`(${x} ${raw(word)} ${p})`, t: 'bool', pos: e.pos };
      }
      case 'case':
        return this.caseExpr(e, cx);
      case 'cast':
        return this.cast(e, cx);
      case 'fn':
        return compileCall(this, e, cx);
      case 'extract':
        return datePart(e.field, e.fieldPos, timeValue(this.expr(e.e, cx), this.now, 'The value of EXTRACT', true));
      case 'subscript':
        return this.subscript(this.expr(e.e, cx), e.key, cx, e.pos);
      case 'typed':
        return this.typed(e);
      case 'now':
        if (e.what === 'now') return { f: this.nowFrag(), t: 'timestamp', pos: e.pos };
        return { f: typedParam(iso(Math.floor(this.now / DAY) * DAY), 'timestamptz'), t: 'timestamp', pos: e.pos };
    }
  }

  private missing(name: string, pos: number): never {
    if (this.badParams.has(name)) fail(`The value of {{${name}}} contains a NUL character or invalid Unicode`, pos);
    return fail(`Missing value for {{${name}}}`, pos);
  }

  private literal(e: Extract<Expr, { k: 'lit' }>): E {
    const v = e.value;
    if (v === null) return { f: raw('NULL'), t: 'null', pos: e.pos };
    if (typeof v === 'boolean') return { f: raw(v ? 'TRUE' : 'FALSE'), t: 'bool', pos: e.pos };
    if (typeof v === 'number') return numberLiteral(e.raw ?? String(v), e.pos);
    const s = substParams(v, this.env.params);
    if (s.missing) this.missing(s.missing, e.pos);
    return textLiteral(s.text, e.pos);
  }

  /** A boolean condition. */
  private bool(e: Expr, cx: Cx, what: string): Frag {
    return coerce(this.expr(e, cx), 'bool', this.now, what).f;
  }

  /** The common type of values compared together (text for all-NULL). */
  private shared(es: E[], what: string): T {
    const t = common(es, what);
    return t === 'null' ? 'text' : t;
  }

  private as(x: E, t: T, what: string): Frag {
    return coerce(x, t, this.now, what).f;
  }

  private textish(x: E, what: string): Frag {
    if (x.t === 'text' || x.t === 'jsontext' || x.t === 'unknown' || x.t === 'null' || x.t === 'uuid') return toText(x).f;
    return fail(`${what} must be text, not ${LABEL[x.t]} (use CAST(x AS text))`, x.pos);
  }

  // ---------------------------------------------------------------- columns

  private column(e: ColNode, cx: Cx): E {
    const hit = this.lookup(e, cx.scope);
    if (hit) return hit;
    if (!e.table && cx.aliases?.has(e.name)) {
      const target = cx.aliases.get(e.name);
      if (!target) return fail(`${e.name} is ambiguous: more than one select item is called ${e.name}`, e.pos);
      // a select alias used inside an expression: the aliased expression itself
      return this.expr(target, { ...cx, aliases: undefined });
    }
    return this.unknownColumn(e, cx.scope);
  }

  /** A column of the FROM tables: alias.col, or col when exactly one table has it. */
  private lookup(e: ColNode, scope: ScopeItem[]): E | undefined {
    let s: ScopeItem | undefined;
    if (e.table) {
      s = scope.find((x) => x.alias === e.table);
      if (!s?.cols.has(e.name)) return undefined;
    } else {
      const hits = scope.filter((x) => x.cols.has(e.name));
      if (hits.length > 1) fail(`Column ${e.name} is ambiguous: write ${hits.map((h) => `${h.alias}.${e.name}`).join(' or ')}`, e.pos);
      s = hits[0];
      if (!s) return undefined;
    }
    const c = s.cols.get(e.name)!;
    s.used.add(e.name);
    return { f: c.ref, t: c.type, pos: e.pos };
  }

  private unknownColumn(e: ColNode, scope: ScopeItem[]): never {
    if (e.table) {
      const s = scope.find((x) => x.alias === e.table);
      if (s) return fail(`Column ${e.name} does not exist in ${s.alias}${didYouMean(e.name, s.cols.keys())}`, e.pos);
      const renamed = scope.find((x) => x.table?.name === e.table);
      if (renamed) fail(`${e.table} is called ${renamed.alias} in this query: write ${renamed.alias}.${e.name}`, e.pos);
      const jsonCol = scope.find((x) => x.cols.get(e.table!)?.type === 'json');
      if (jsonCol) fail(`${e.table} is a JSON column: write ${e.table}['${e.name}']`, e.pos);
      this.outerColumn(e);
      return fail(`Unknown table ${e.table}${scope.length ? didYouMean(e.table, scope.map((x) => x.alias)) : ' (this query has no FROM clause)'}`, e.pos);
    }
    this.outerColumn(e);
    const s = suggest(e.name, scope.flatMap((x) => [...x.cols.keys()]));
    if (s) return fail(`Unknown column ${e.name} (did you mean ${s}?)`, e.pos);
    return fail(`Unknown column ${e.name}${scope.length ? '' : ': this query has no FROM clause'} (strings are written in single quotes: '${e.name.slice(0, 40)}')`, e.pos);
  }

  /** Columns of an enclosing query are not visible in subqueries. */
  private outerColumn(e: ColNode): void {
    for (let i = this.scopes.length - 2; i >= 0; i--) {
      const hit = this.scopes[i]!.find((s) => (e.table ? s.alias === e.table : true) && s.cols.has(e.name));
      if (hit) fail(`Subqueries cannot use columns of the enclosing query (${hit.alias}.${e.name}): join the tables, or use a WITH query`, e.pos);
    }
  }

  // ---------------------------------------------------------------- operators

  private unary(e: Extract<Expr, { k: 'unary' }>, cx: Cx): E {
    if (e.op === 'not') return { f: q`(NOT ${this.bool(e.e, cx, 'The value after NOT')})`, t: 'bool', pos: e.pos };
    const x = this.expr(e.e, cx);
    if (x.t === 'interval') return e.op === '-' ? { f: q`(- ${x.f})`, t: 'interval', pos: e.pos } : x;
    const n = coerce(x, 'number', this.now, `The value after unary ${e.op}`);
    return e.op === '-' ? { f: q`(- ${n.f})`, t: 'number', pos: e.pos } : n;
  }

  private binary(e: Extract<Expr, { k: 'bin' }>, cx: Cx): E {
    switch (e.op) {
      case 'and':
      case 'or': {
        const word = e.op.toUpperCase();
        const l = this.bool(e.l, cx, `The left side of ${word}`);
        const r = this.bool(e.r, cx, `The right side of ${word}`);
        return { f: q`(${l} ${raw(word)} ${r})`, t: 'bool', pos: e.pos };
      }
      case '||': {
        const l = toText(this.expr(e.l, cx));
        const r = toText(this.expr(e.r, cx));
        return { f: q`(${l.f} || ${r.f})`, t: 'text', pos: e.pos };
      }
      case '=':
      case '<>':
      case '<':
      case '<=':
      case '>':
      case '>=': {
        const l = this.expr(e.l, cx);
        const r = this.expr(e.r, cx);
        if (l.t === 'null' || r.t === 'null') this.warn(`${e.op} NULL is never true: use IS NULL or IS NOT NULL`);
        const what = `the ${e.op} comparison`;
        const t = this.shared([l, r], what);
        if (t === 'json' && e.op !== '=' && e.op !== '<>') fail(`JSON values can only be compared with = and <>: compare a value inside them, such as x['key']`, e.pos);
        return { f: q`(${this.as(l, t, what)} ${raw(e.op)} ${this.as(r, t, what)})`, t: 'bool', pos: e.pos };
      }
      default:
        return this.arith(e, cx);
    }
  }

  /** The type a literal, NULL or JSON value takes in arithmetic next to `o`. */
  private guessArith(x: E, o: E, op: string, left: boolean): T | undefined {
    if (x.t !== 'unknown' && x.t !== 'null' && x.t !== 'jsontext') return undefined;
    if (op === '*' || op === '/' || op === '%') return 'number';
    const isTime = x.t === 'unknown' && !!parseTimestamp(x.lit ?? '', this.now);
    if (o.t === 'timestamp') {
      if (op === '+') return 'interval';
      if (left) return 'timestamp';
      return isTime ? 'timestamp' : 'interval';
    }
    if (o.t === 'interval') return (op === '+' || left) && isTime ? 'timestamp' : 'interval';
    return 'number';
  }

  private arith(e: Extract<Expr, { k: 'bin' }>, cx: Cx): E {
    const op = e.op;
    const what = `The operands of ${op}`;
    let l = this.expr(e.l, cx);
    let r = this.expr(e.r, cx);
    const lt = this.guessArith(l, r, op, true);
    const rt = this.guessArith(r, l, op, false);
    if (lt) l = coerce(l, lt, this.now, what);
    if (rt) r = coerce(r, rt, this.now, what);
    const pos = e.pos;
    const L = l.t;
    const R = r.t;
    if (L === 'number' && R === 'number') {
      if (op === '/') return { f: q`((${l.f})::float8 / nullif((${r.f})::float8, 0))`, t: 'number', pos };
      if (op === '%') return { f: q`mod((${l.f})::numeric, nullif((${r.f})::numeric, 0))`, t: 'number', pos };
      return { f: q`(${l.f} ${raw(op)} ${r.f})`, t: 'number', pos };
    }
    if (op === '+' || op === '-') {
      if (L === 'timestamp' && R === 'interval') return { f: q`(${l.f} ${raw(op)} ${r.f})`, t: 'timestamp', pos };
      if (L === 'interval' && R === 'timestamp' && op === '+') return { f: q`(${l.f} + ${r.f})`, t: 'timestamp', pos };
      if (L === 'timestamp' && R === 'timestamp' && op === '-') return { f: q`(${l.f} - ${r.f})`, t: 'interval', pos };
      if (L === 'interval' && R === 'interval') return { f: q`(${l.f} ${raw(op)} ${r.f})`, t: 'interval', pos };
    }
    if (L === 'interval' && R === 'number' && op === '*') return { f: q`(${l.f} * (${r.f})::float8)`, t: 'interval', pos };
    if (L === 'interval' && R === 'number' && op === '/') return { f: q`(${l.f} / nullif((${r.f})::float8, 0))`, t: 'interval', pos };
    if (L === 'number' && R === 'interval' && op === '*') return { f: q`((${l.f})::float8 * ${r.f})`, t: 'interval', pos };
    const pair = new Set([L, R]);
    let hint = '';
    if (pair.has('timestamp') && pair.has('number')) hint = " (add an interval such as interval '1 hour', or convert with to_timestamp(seconds) or epoch(ts))";
    else if (pair.has('interval') && pair.has('number')) hint = " (convert seconds with x * interval '1 second', or an interval with epoch(x))";
    else if (pair.has('text')) hint = ' (use || to join text, or CAST(x AS number))';
    else if (L === 'timestamp' && R === 'timestamp') hint = ' (subtract them to get an interval)';
    return fail(`Cannot ${OP_VERB[op] ?? op} ${LABEL[L]} and ${LABEL[R]}${hint}`, pos);
  }

  private inExpr(e: Extract<Expr, { k: 'in' }>, cx: Cx): E {
    const x = this.expr(e.e, cx);
    const word = raw(e.not ? 'NOT IN' : 'IN');
    if (e.sub) {
      const sub = this.query(e.sub);
      if (sub.columns.length !== 1) fail(`The subquery of IN must return one column, not ${sub.columns.length}`, e.sub.pos);
      const col = sub.columns[0]!;
      const t = this.shared([x, { f: EMPTY, t: col.type, pos: e.sub.pos }], 'IN (subquery)');
      let rhs = sub.frag;
      if (colType(t) !== col.type) {
        const inner = this.newName('t', 'subquery');
        const ref: E = { f: q`${ident(inner)}.${ident(col.key)}`, t: col.type, pos: e.sub.pos };
        rhs = q`SELECT ${this.as(ref, t, 'The subquery of IN')} FROM (${sub.frag}) AS ${ident(inner)}`;
      }
      return { f: q`(${this.as(x, t, 'The value before IN')} ${word} (${rhs}))`, t: 'bool', pos: e.pos };
    }
    const list = e.list ?? [];
    if (list.length > MAX_IN_LIST) fail(`IN lists are limited to ${MAX_IN_LIST.toLocaleString('en-US')} values: use a reference table`, e.pos);
    const xs = list.map((v) => this.expr(v, cx));
    const t = this.shared([x, ...xs], 'IN (…)');
    const items = xs.map((v) => this.as(v, t, 'A value of the IN list'));
    return { f: q`(${this.as(x, t, 'The value before IN')} ${word} (${join(items, ', ')}))`, t: 'bool', pos: e.pos };
  }

  private caseExpr(e: Extract<Expr, { k: 'case' }>, cx: Cx): E {
    let head = EMPTY;
    let conds: Frag[];
    if (e.operand) {
      const o = this.expr(e.operand, cx);
      const ws = e.whens.map((w) => this.expr(w.when, cx));
      const t = this.shared([o, ...ws], 'CASE … WHEN');
      head = q` ${this.as(o, t, 'The CASE value')}`;
      conds = ws.map((w) => this.as(w, t, 'A WHEN value'));
    } else conds = e.whens.map((w) => this.bool(w.when, cx, 'A WHEN condition'));
    const results = e.whens.map((w) => this.expr(w.then, cx));
    const other = e.else ? this.expr(e.else, cx) : undefined;
    const t = this.shared(other ? [...results, other] : results, 'the results of CASE');
    const parts = results.map((r, i) => q` WHEN ${conds[i]!} THEN ${this.as(r, t, 'A THEN value')}`);
    return { f: q`(CASE${head}${join(parts, '')}${other ? q` ELSE ${this.as(other, t, 'The ELSE value')}` : EMPTY} END)`, t, pos: e.pos };
  }

  // ---------------------------------------------------------------- conversions

  private cast(e: Extract<Expr, { k: 'cast' }>, cx: Cx): E {
    const x = this.expr(e.e, cx);
    const to = CAST_TYPE[e.type];
    const pos = e.pos;
    const name = e.type === 'boolean' ? 'a boolean' : e.type === 'interval' || e.type === 'integer' ? `an ${e.type}` : e.type === 'json' ? 'JSON' : `a ${e.type}`;
    const cannot = (hint = ''): never => fail(`Cannot convert ${LABEL[x.t]} to ${name}${hint}`, x.pos);
    if (x.t === 'null') return { f: nullOf(to), t: to, pos };
    const scalar = (): Frag => q`(${x.f} #>> '{}')`;
    let f: Frag;
    switch (to) {
      case 'number':
        if (x.t === 'number') f = x.f;
        else if (x.t === 'bool') f = q`((${x.f})::int4)`;
        else if (x.t === 'unknown') f = fromLiteral(x, 'number', this.now).f;
        else if (x.t === 'text' || x.t === 'jsontext') f = safeNumber(x.f);
        else if (x.t === 'json') f = safeNumber(scalar());
        else if (x.t === 'timestamp' || x.t === 'interval') return cannot(` (use epoch(x) for seconds)`);
        else return cannot();
        if (e.type === 'integer') f = q`((${f})::numeric)::int8`;
        return { f, t: 'number', pos };
      case 'text':
        return { ...toText(x), pos };
      case 'bool':
        if (x.t === 'bool') return { ...x, pos };
        if (x.t === 'number') return { f: q`((${x.f}) <> 0)`, t: 'bool', pos };
        if (x.t === 'unknown') return { ...fromLiteral(x, 'bool', this.now), pos };
        if (x.t === 'text' || x.t === 'jsontext') return { f: safeBool(x.f), t: 'bool', pos };
        if (x.t === 'json') return { f: safeBool(scalar()), t: 'bool', pos };
        return cannot();
      case 'timestamp': {
        if (x.t === 'timestamp') f = x.f;
        else if (x.t === 'unknown') f = fromLiteral(x, 'timestamp', this.now).f;
        else if (x.t === 'text' || x.t === 'jsontext') f = safeTimestamp(x.f);
        else if (x.t === 'json') f = safeTimestamp(scalar());
        else if (x.t === 'number') return cannot(' (use to_timestamp(seconds))');
        else return cannot();
        if (e.type === 'date') f = q`date_trunc(${textParam('day')}, ${f})`;
        return { f, t: 'timestamp', pos };
      }
      case 'interval':
        if (x.t === 'interval') return { ...x, pos };
        if (x.t === 'unknown') return { ...fromLiteral(x, 'interval', this.now), pos };
        if (x.t === 'number') return { f: q`((${x.f})::float8 * interval '1 second')`, t: 'interval', pos };
        return cannot(" (write interval '5 minutes', or multiply seconds by interval '1 second')");
      case 'json':
        if (x.t === 'json') return { ...x, pos };
        if (x.t === 'jsontext') return { f: x.json ?? q`to_jsonb(${x.f})`, t: 'json', pos };
        if (x.t === 'unknown') return { ...fromLiteral(x, 'json', this.now), pos };
        if (x.t === 'text') return { f: q`(${x.f})::jsonb`, t: 'json', pos };
        return { f: q`to_jsonb(${x.f})`, t: 'json', pos };
      default:
        return cannot();
    }
  }

  /** json[key]: `->>` for the value as text, `->` kept for chained access and JSON results. */
  subscript(base: E, key: Expr, cx: Cx, pos: number): E {
    let j: Frag;
    if (base.t === 'json') j = base.f;
    else if (base.t === 'jsontext' && base.json) j = base.json;
    else if (base.t === 'null') return { f: nullOf('text'), t: 'jsontext', pos, json: nullOf('json') };
    else if (base.t === 'unknown') j = fromLiteral(base, 'json', this.now).f;
    else return fail(`Only JSON values can be indexed with [ ], not ${LABEL[base.t]}${base.t === 'text' ? ' (use CAST(x AS json)[…])' : ''}`, pos);
    const at = (k: Frag): E => ({ f: q`(${j} ->> ${k})`, t: 'jsontext', pos, json: q`(${j} -> ${k})` });
    if (key.k === 'lit' && typeof key.value === 'number') {
      if (!Number.isInteger(key.value) || Math.abs(key.value) > 2_147_483_647) fail('Array positions are whole numbers', key.pos);
      return at(typedParam(String(key.value), 'int4'));
    }
    const s = this.constString(key);
    if (s !== undefined) {
      if (s.length > 1000) fail('JSON keys are limited to 1,000 characters', key.pos);
      if (!s.includes('.')) return at(textParam(s));
      // a dotted key is either a flat key ('http.status_code', as OpenTelemetry sends them) or a path
      const k = textParam(s);
      const path = typedParam(pgTextArray(s.split('.')), 'text[]');
      return { f: q`coalesce(${j} ->> ${k}, ${j} #>> ${path})`, t: 'jsontext', pos, json: q`coalesce(${j} -> ${k}, ${j} #> ${path})` };
    }
    const kx = this.expr(key, cx);
    if (kx.t === 'number') return at(q`((${kx.f})::int4)`);
    return at(this.textish(kx, 'A JSON key'));
  }

  private typed(e: Extract<Expr, { k: 'typed' }>): E {
    const s = substParams(e.value, this.env.params);
    if (s.missing) this.missing(s.missing, e.pos);
    const lit = textLiteral(s.text, e.pos);
    if (e.type !== 'date') return fromLiteral(lit, e.type, this.now);
    const p = parseTimestamp(s.text, this.now);
    if (!p) return fromLiteral(lit, 'timestamp', this.now);
    return { f: typedParam(iso(Math.floor(p.ms / DAY) * DAY), 'timestamptz'), t: 'timestamp', pos: e.pos };
  }

  nowFrag(): Frag {
    return typedParam(iso(this.now), 'timestamptz');
  }

  // ---------------------------------------------------------------- windows

  windowSpec(w: WindowSpec, cx: Cx): Frag {
    const wcx: Cx = { ...cx, agg: cx.agg && !cx.inAgg, win: false, inWin: true };
    const parts: Frag[] = [];
    if (w.partitionBy.length) parts.push(q`PARTITION BY ${join(w.partitionBy.map((p) => this.sortKey(this.expr(p, wcx))), ', ')}`);
    const f = w.frame;
    const offsetRange = f?.unit === 'range' && (isOffset(f.start) || isOffset(f.end));
    if (offsetRange && w.orderBy.length !== 1) fail('RANGE with an offset needs exactly one ORDER BY expression (or use ROWS)', w.pos);
    if (w.orderBy.length) {
      const items = w.orderBy.map((o) => {
        const x = this.expr(o.e, wcx);
        if (offsetRange && x.t !== 'number') fail(`RANGE with an offset needs a numeric ORDER BY expression, not ${LABEL[x.t]} (or use ROWS)`, o.e.pos);
        return this.orderFrag(offsetRange ? q`(${x.f})::numeric` : this.sortKey(x), o);
      });
      parts.push(q`ORDER BY ${join(items, ', ')}`);
    }
    if (f) {
      const rank = (b: FrameBound): number => ['unbounded_preceding', 'preceding', 'current_row', 'following', 'unbounded_following'].indexOf(b.kind);
      if (f.start.kind === 'unbounded_following') fail('A window frame cannot start at UNBOUNDED FOLLOWING', w.pos);
      if (f.end.kind === 'unbounded_preceding') fail('A window frame cannot end at UNBOUNDED PRECEDING', w.pos);
      if (rank(f.start) > rank(f.end)) fail('The window frame starts after it ends', w.pos);
      parts.push(q`${raw(f.unit === 'rows' ? 'ROWS' : 'RANGE')} BETWEEN ${this.frameBound(f.start, f.unit, w.pos)} AND ${this.frameBound(f.end, f.unit, w.pos)}`);
    }
    return join(parts, ' ');
  }

  private frameBound(b: FrameBound, unit: 'rows' | 'range', pos: number): Frag {
    switch (b.kind) {
      case 'unbounded_preceding':
        return raw('UNBOUNDED PRECEDING');
      case 'unbounded_following':
        return raw('UNBOUNDED FOLLOWING');
      case 'current_row':
        return raw('CURRENT ROW');
      default: {
        if (!Number.isFinite(b.n) || b.n < 0) fail('Window frame offsets must be 0 or more', pos);
        if (unit === 'rows' && (!Number.isSafeInteger(b.n) || b.n > MAX_LIMIT * 100)) fail('ROWS offsets must be whole numbers', pos);
        const v = typedParam(String(b.n), unit === 'rows' ? 'int8' : 'numeric');
        return q`${v} ${raw(b.kind === 'preceding' ? 'PRECEDING' : 'FOLLOWING')}`;
      }
    }
  }

  // ---------------------------------------------------------------- constants

  constString(e: Expr): string | undefined {
    this.checkParams(e);
    return evalString(e, this.env);
  }

  constNumber(e: Expr): number | undefined {
    this.checkParams(e);
    return evalNumber(e, this.env);
  }

  constInterval(e: Expr): ConstInterval | undefined {
    this.checkParams(e);
    return evalInterval(e, this.env);
  }

  /** Values needed while compiling cannot come from {{params}} that have no value. */
  private checkParams(root: Expr): void {
    const stack: unknown[] = [root];
    while (stack.length) {
      const n = stack.pop() as { k?: string; pos?: number; name?: string; value?: unknown } | null;
      if (!n || typeof n !== 'object') continue;
      if (n.k === 'param' && typeof n.name === 'string' && !this.env.params.has(n.name)) this.missing(n.name, n.pos ?? 0);
      if ((n.k === 'lit' || n.k === 'typed') && typeof n.value === 'string') {
        const s = substParams(n.value, this.env.params);
        if (s.missing) this.missing(s.missing, n.pos ?? 0);
      }
      if (n.k === 'query') continue;
      for (const v of Object.values(n)) if (v && typeof v === 'object') stack.push(v);
    }
  }
}

function isOffset(b: FrameBound): boolean {
  return b.kind === 'preceding' || b.kind === 'following';
}
