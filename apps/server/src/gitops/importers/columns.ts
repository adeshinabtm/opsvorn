// The numbers of a widget or monitor while another tool's query is translated: formulas in which queries
// stand as marks, the search text of each query, and what both become in the end.

import type { Measure } from '../../shared/query';
import { Untranslatable } from './promparse';
import { numText, type Reduce } from './promql';
import type { ShownQuery } from './widgets';

export type Compare = '=' | '!=' | '<' | '<=' | '>' | '>=';

export interface ResultColumn {
  name: string;
  queries: ShownQuery[];
  formula?: string;
  unit?: string;
  precision?: number;
  /** The other tool's number is this many times ours, which is in `unit`. */
  scale?: number;
  /** How the buckets of a time chart become one number. */
  reduce?: Reduce;
}

/** `any` of these must be true. */
export type RowCondition = Array<{ column: ResultColumn; op: Compare; value: number }>;

/** What a query of another tool shows: log lines, or numbers for each group. */
export interface QueryResult {
  /** The query returns log lines, not numbers. */
  events?: { query: string; columns: string[] };
  /** The query is about the problems that the other tool found, which are alerts here. */
  alerts?: 'list' | 'count';
  columns: ResultColumn[];
  /** Fields the rows are grouped by. */
  by: string[];
  overTime: boolean;
  /** Seconds in each bucket of a time chart. */
  span?: number;
  /** Seconds the query looks back. */
  window?: number;
  /** All of them must be true. */
  conditions: RowCondition[];
  limit?: number;
  order?: 'desc' | 'asc';
  /** The column that `order` is about; the first one without it. */
  sortedBy?: string;
  todos: string[];
}

// ---------------------------------------------------------------- search text

export interface Out {
  text: string;
  kind: 'term' | 'and' | 'or';
}
export const ALL: Out = { text: '', kind: 'and' };
export const NONE: Out = { text: '-*', kind: 'term' };
export const term = (text: string): Out => ({ text, kind: 'term' });

export function every(items: Out[]): Out {
  if (items.includes(NONE)) return NONE;
  const list = items.filter((o, i) => o.text && items.findIndex((x) => x.text === o.text) === i);
  if (list.length < 2) return list[0] ?? ALL;
  return { text: list.map((o) => (o.kind === 'or' ? `(${o.text})` : o.text)).join(' '), kind: 'and' };
}

export function some(items: Out[]): Out {
  if (items.some((o) => !o.text)) return ALL;
  const list = items.filter((o, i) => o !== NONE && items.findIndex((x) => x.text === o.text) === i);
  if (list.length < 2) return list[0] ?? NONE;
  return { text: list.map((o) => (o.kind === 'and' ? `(${o.text})` : o.text)).join(' OR '), kind: 'or' };
}

export function none(o: Out): Out {
  if (!o.text) return NONE;
  if (o === NONE) return ALL;
  if (o.kind !== 'term') return term(`-(${o.text})`);
  return term(o.text.startsWith('-') ? o.text.slice(1) : `-${o.text}`);
}

export const exists = (field: string) => (field === 'message' ? ALL : term(`${field}:*`));

// ---------------------------------------------------------------- numbers

export interface Query {
  /** A metric; without one, the query is about log lines or `source`. */
  metric?: string;
  source?: 'spans';
  /** What follows a metric's filter and groups, such as `.as_rate()`. */
  suffix?: string;
  /** Functions around a metric's query, the innermost first: `['timeshift', '-3600']`. */
  around?: Array<[string, ...string[]]>;
  filter: Out;
  by: string[];
  /** What the metric is grouped by before those functions, when one of them puts groups together. */
  inner?: string[];
  measure: Measure;
}

export interface Column {
  /** A formula in which queries stand as marks. */
  text: string;
  prec: 1 | 2 | 3;
  value?: number;
  unit?: string;
  precision?: number;
  /** The other tool's number is this many times the formula, which is in `unit`. */
  scale?: number;
  reduce?: Reduce;
  /** Sums of its groups are its value for all of them. */
  additive?: boolean;
  problem?: string;
}

export const REF = /\uE010(\d+)\uE011/g;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
export const broken = (why: string): Column => ({ text: '0', prec: 3, problem: why });
export const constant = (value: number): Column => ({ text: numText(value), prec: value < 0 ? 1 : 3, value });

const calculate = (op: string, a: number, b: number) => (op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : a / b);

/** The number in the other tool's unit. */
export function settled(c: Column): Column {
  if (c.scale === undefined) return c;
  const { scale, unit: _unit, ...rest } = c;
  return scale === 1 ? rest : combine('*', rest, constant(scale));
}

export function combine(op: string, a: Column, b: Column): Column {
  const why = a.problem ?? b.problem;
  if (why) return broken(why);
  if (a.value !== undefined && b.value !== undefined) {
    const value = calculate(op, a.value, b.value);
    return Number.isFinite(value) ? constant(value) : broken('it divides by zero');
  }
  if (a.scale !== undefined || b.scale !== undefined) return withUnits(op, a, b);
  const prec = op === '+' || op === '-' ? 1 : 2;
  const left = a.prec < prec ? `(${a.text})` : a.text;
  const right = b.prec < prec || (b.prec === prec && (op === '-' || op === '/')) ? `(${b.text})` : b.text;
  const additive = prec === 1 ? a.additive && b.additive : op === '*' ? (a.additive && b.value !== undefined) || (b.additive && a.value !== undefined) : a.additive && b.value !== undefined;
  const reduce = a.reduce ?? b.reduce;
  return { text: `${left} ${op} ${right}`, prec, ...(additive ? { additive } : {}), ...(reduce ? { reduce } : {}) };
}

/** Numbers that Opsvorn has in another unit: a factor only changes how both units relate. */
function withUnits(op: string, a: Column, b: Column): Column {
  if (op === '*' || op === '/') {
    if (b.value !== undefined && b.value > 0) return { ...a, scale: calculate(op, a.scale!, b.value) };
    if (op === '*' && a.value !== undefined && a.value > 0) return { ...b, scale: b.scale! * a.value };
  }
  if (a.scale === b.scale && a.unit === b.unit && op !== '*') {
    const { scale, unit, ...left } = a;
    const { scale: _scale, unit: _unit, ...right } = b;
    const out = combine(op, left, right);
    return op === '/' ? out : { ...out, scale, unit };
  }
  return combine(op, settled(a), settled(b));
}

const RATES: Record<number, string> = { 1: 'per_second', 60: 'per_minute', 3600: 'per_hour' };
const LINEAR = ['abs', 'default_zero', ...Object.values(RATES)];

export const call = (fn: string, ...args: Column[]): Column => {
  const why = args.find((a) => a.problem)?.problem;
  if (why) return broken(why);
  if (args.length > 1 || (args[0]!.scale !== undefined && !LINEAR.includes(fn))) args = args.map(settled);
  const { reduce, scale, unit } = args[0]!;
  return { text: `${fn}(${args.map((a) => a.text).join(', ')})`, prec: 3, ...(reduce ? { reduce } : {}), ...(scale !== undefined ? { scale, unit } : {}) };
};

/** How many there were for every so many seconds. */
export function per(c: Column, seconds: number): Column {
  const fn = RATES[seconds];
  return fn ? call(fn, c) : combine('*', call('per_second', c), constant(seconds));
}

/** The queries that the columns of one translation refer to. */
export class QuerySet<Q extends Query = Query> {
  protected readonly queries: Q[] = [];

  protected ask(q: Q): Column {
    const key = JSON.stringify(q);
    let n = this.queries.findIndex((x) => JSON.stringify(x) === key);
    if (n < 0) n = this.queries.push(q) - 1;
    return { text: `\uE010${n}\uE011`, prec: 3, ...(q.measure.agg === 'count' || q.measure.agg === 'sum' ? { additive: true } : {}) };
  }

  /** The query of a column that is nothing but one. */
  protected only(text: string): Q | null {
    const m = /^\uE010(\d+)\uE011$/.exec(text);
    return m ? this.queries[Number(m[1])]! : null;
  }

  /** The same formula with its queries changed. */
  protected change(text: string, change: (q: Q) => Q): string {
    return text.replace(REF, (_m, n: string) => this.ask(change(this.queries[Number(n)]!)).text);
  }

  protected withGroups(text: string, by: string[]): string {
    return this.change(text, (q) => ({ ...q, by }));
  }

  protected shown(name: string, c: Column): ResultColumn {
    const ids: number[] = [];
    const formula = c.text.replace(REF, (_m, n: string) => {
      if (!ids.includes(Number(n))) ids.push(Number(n));
      return LETTERS[ids.indexOf(Number(n))]!;
    });
    if (!ids.length) throw new Untranslatable(`${name} is a fixed number`);
    return {
      name,
      queries: ids.map((n) => this.query(this.queries[n]!)),
      ...(formula === 'a' ? {} : { formula }),
      ...(c.unit ? { unit: c.unit } : {}),
      ...(c.precision !== undefined ? { precision: c.precision } : {}),
      ...(c.scale !== undefined && c.scale !== 1 ? { scale: c.scale } : {}),
      ...(c.reduce ? { reduce: c.reduce } : {}),
    };
  }

  protected query(q: Query): ShownQuery {
    if (q.metric) {
      const by = q.inner ?? q.by;
      const text = `${q.measure.agg}:${q.metric}{${q.filter.text || '*'}}${by.length ? ` by {${by.join(',')}}` : ''}${q.suffix ?? ''}`;
      return { source: 'metrics', query: (q.around ?? []).reduce((inner, [fn, ...more]) => `${fn}(${[inner, ...more].join(', ')})`, text) };
    }
    return { source: q.source ?? 'logs', query: q.filter.text || '*', measure: q.measure, ...(q.by.length ? { groupBy: q.by } : {}) };
  }
}

/** Several results as the columns of one. */
export function together(results: QueryResult[]): QueryResult {
  const [first, ...others] = results;
  if (!first) throw new Untranslatable('it has no query');
  if (!others.length) return first;
  const names = new Map<string, number>();
  const columns = results.flatMap((r) => r.columns).map((c): ResultColumn => {
    const n = (names.get(c.name) ?? 0) + 1;
    names.set(c.name, n);
    return n > 1 ? { ...c, name: `${c.name} (${n})` } : c;
  });
  return { ...first, columns, todos: results.flatMap((r) => r.todos), conditions: results.flatMap((r) => r.conditions) };
}

/** A condition on rows in words, for what has to be done by hand. */
export function conditionText({ column, op, value }: RowCondition[number]): string {
  const names = column.queries.map((q) => `${q.measure ? `${q.measure.agg}${q.measure.field ? `(${q.measure.field})` : ''} of ` : ''}${q.query || '*'}`);
  const text = column.formula ? column.formula.replace(/\b[a-z]\b/g, (x) => (names[x.charCodeAt(0) - 97] ? `[${names[x.charCodeAt(0) - 97]}]` : x)) : names[0]!;
  return `${text} ${op} ${value}`;
}
