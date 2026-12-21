// Function calls of the dialect. Every function is implemented here explicitly: the SQL text a call
// compiles to is written in this file, and user values reach it only as compiled expressions or
// bound parameters (units, patterns, formats and percentiles included).
import type { Expr, WindowSpec } from './ast';
import { truncUnit, type ConstInterval } from './consteval';
import { EMPTY, Frag, join, q, raw, textParam } from './frag';
import { functionNames, lookupFunction, percentileOf, type FunctionDoc } from './functions';
import { DAY, parseInterval, parseTimestamp } from './timeparse';
import { CLAUSE_NAME, coerce, common, didYouMean, fail, LABEL, NUMBER_RE, safeNumber, toText, typedParam, type CxBase, type E, type T } from './typing';

export type FnNode = Extract<Expr, { k: 'fn' }>;

/** What the compiler provides to compile calls. */
export interface CallHost<C extends CxBase> {
  readonly now: number;
  expr(e: Expr, cx: C): E;
  /** PARTITION BY / ORDER BY / frame of an OVER clause written in context `cx`. */
  windowSpec(w: WindowSpec, cx: C): Frag;
  constString(e: Expr): string | undefined;
  constNumber(e: Expr): number | undefined;
  constInterval(e: Expr): ConstInterval | undefined;
  /** The query's now() instant. */
  nowFrag(): Frag;
  /** json[key] for json_extract. */
  subscript(base: E, key: Expr, cx: C, pos: number): E;
}

const MAX_PATTERN = 1000;
const MAX_FORMAT = 100;
const MAX_PAD = 10_000;

/** Fields of date_part and EXTRACT. */
const PART_FIELDS: Record<string, string> = {
  microsecond: 'microseconds',
  microseconds: 'microseconds',
  millisecond: 'milliseconds',
  milliseconds: 'milliseconds',
  second: 'second',
  seconds: 'second',
  minute: 'minute',
  minutes: 'minute',
  hour: 'hour',
  hours: 'hour',
  day: 'day',
  days: 'day',
  dow: 'dow',
  dayofweek: 'dow',
  isodow: 'isodow',
  doy: 'doy',
  dayofyear: 'doy',
  week: 'week',
  weeks: 'week',
  month: 'month',
  months: 'month',
  quarter: 'quarter',
  quarters: 'quarter',
  year: 'year',
  years: 'year',
  isoyear: 'isoyear',
  decade: 'decade',
  century: 'century',
  millennium: 'millennium',
  epoch: 'epoch',
};

/** Seconds in the fixed-length units of date_diff. */
const DIFF_SECONDS: Record<string, string> = {
  milliseconds: '0.001',
  second: '1',
  minute: '60',
  hour: '3600',
  day: '86400',
  week: '604800',
};

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function arity(doc: FunctionDoc): string {
  if (doc.min === doc.max) return plural(doc.min, 'argument');
  if (doc.max >= 100) return `at least ${plural(doc.min, 'argument')}`;
  return `${doc.min} to ${doc.max} arguments`;
}

function unknownFunction(e: FnNode): never {
  return fail(`Unknown function ${e.name}${didYouMean(e.name, functionNames())}`, e.pos);
}

function checkShape(doc: FunctionDoc, e: FnNode): void {
  const name = e.name;
  if (e.star && !doc.star) fail(`${name}(*) is not supported: pass a value`, e.pos);
  if (e.distinct && !doc.distinct) fail(`DISTINCT is not supported in ${name}`, e.pos);
  if (e.distinct && e.over) fail('DISTINCT is not supported in window functions', e.pos);
  if (e.filter && doc.kind !== 'aggregate') fail(`FILTER is only allowed with aggregate functions, and ${name} is not one`, e.filter.pos);
  if (doc.withinGroup && !e.withinGroup) fail(`${name} needs WITHIN GROUP (ORDER BY …)`, e.pos);
  if (!doc.withinGroup && e.withinGroup) fail(`WITHIN GROUP is only allowed with percentile_cont, percentile_disc and mode`, e.pos);
  if (e.withinGroup && e.withinGroup.length !== 1) fail('WITHIN GROUP takes exactly one ORDER BY expression', e.withinGroup[1]?.e.pos ?? e.pos);
  if (e.over && doc.kind === 'scalar') fail(`${name} is not an aggregate or window function, so it cannot have OVER`, e.over.pos);
  if (e.over && doc.noWindow) fail(`${name} cannot be used as a window function`, e.over.pos);
  if (doc.kind === 'window' && !e.over) fail(`${name} is a window function and needs OVER (…)`, e.pos);
  const n = e.star ? 1 : e.args.length;
  if (n < doc.min || n > doc.max) fail(`${name} takes ${arity(doc)}, not ${n}`, e.pos);
}

/** Drops what only makes sense for the original value (the JSON variant), and types bare literals as text. */
function plain(x: E): E {
  if (x.t === 'unknown' || x.t === 'null') return toText(x);
  if (x.json) return { f: x.f, t: x.t, pos: x.pos };
  return x;
}

function paren(f: Frag): Frag {
  return q`(${f})`;
}

/** Compiles a function call (scalar, aggregate or window). */
export function compileCall<C extends CxBase>(h: CallHost<C>, e: FnNode, cx: C): E {
  const doc = lookupFunction(e.name);
  if (!doc) return unknownFunction(e);
  checkShape(doc, e);
  const aggregate = doc.kind === 'aggregate' && !e.over;
  const windowed = doc.kind === 'window' || !!e.over;
  if (aggregate) {
    if (cx.inAgg) fail('Aggregate function calls cannot be nested', e.pos);
    if (!cx.agg) fail(cx.clause === 'where' ? 'Aggregate functions are not allowed in WHERE: use HAVING' : `Aggregate functions are not allowed in ${CLAUSE_NAME[cx.clause]}`, e.pos);
  }
  if (windowed) {
    if (cx.inAgg) fail('Aggregate function calls cannot contain window functions', e.pos);
    if (cx.inWin) fail('Window function calls cannot be nested', e.pos);
    if (!cx.win) fail(`Window functions are not allowed in ${CLAUSE_NAME[cx.clause]}`, e.pos);
  }
  const acx: C = aggregate ? { ...cx, agg: false, inAgg: true, win: false } : windowed ? { ...cx, win: false, inWin: true } : cx;
  return new CallCompiler(h, e, doc, cx, acx).compile();
}

class CallCompiler<C extends CxBase> {
  constructor(
    private readonly h: CallHost<C>,
    private readonly e: FnNode,
    private readonly doc: FunctionDoc,
    /** Context of the call itself (for OVER). */
    private readonly cx: C,
    /** Context of the arguments. */
    private readonly acx: C,
  ) {}

  private get name(): string {
    return this.e.name;
  }

  private what(i: number): string {
    return this.e.args.length === 1 ? `The argument of ${this.name}` : `Argument ${i + 1} of ${this.name}`;
  }

  private arg(i: number): E {
    return this.h.expr(this.e.args[i]!, this.acx);
  }

  private as(x: E, t: T, what: string): E {
    return coerce(x, t, this.h.now, what);
  }

  private num(i: number): Frag {
    return this.as(this.arg(i), 'number', this.what(i)).f;
  }

  private float(i: number): Frag {
    return q`(${this.num(i)})::float8`;
  }

  private int(i: number): Frag {
    return q`(${this.num(i)})::int4`;
  }

  private text(i: number): Frag {
    return toText(this.arg(i)).f;
  }

  private bool(i: number): Frag {
    return this.as(this.arg(i), 'bool', this.what(i)).f;
  }

  private json(i: number): Frag {
    return this.as(this.arg(i), 'json', this.what(i)).f;
  }

  /** A number or an interval (sum, avg, percentiles). */
  private numeric(i: number): E {
    const x = this.arg(i);
    if (x.t === 'interval') return x;
    if (x.t === 'unknown' && !NUMBER_RE.test(x.lit ?? '') && parseInterval(x.lit ?? '')) return this.as(x, 'interval', this.what(i));
    return this.as(x, 'number', this.what(i));
  }

  /** A timestamp, or also an interval when `interval` is set. */
  private time(i: number, interval: boolean): E {
    return timeValue(this.arg(i), this.h.now, this.what(i), interval);
  }

  /** A value of any type that can be sorted (min, max, first, last). */
  private sortable(i: number): E {
    const x = plain(this.arg(i));
    if (x.t === 'uuid' || x.t === 'jsontext') return toText(x);
    return x;
  }

  private constText(i: number, what: string): { value: string; pos: number } {
    const a = this.e.args[i]!;
    const value = this.h.constString(a);
    if (value === undefined) fail(`${what} must be a constant string`, a.pos);
    return { value, pos: a.pos };
  }

  private unit(i: number, allowed: (u: string) => string | undefined, list: string): string {
    const { value, pos } = this.constText(i, `The unit of ${this.name}`);
    const u = allowed(value);
    if (!u) fail(`Unknown unit '${value.slice(0, 40)}' for ${this.name}: use ${list}`, pos);
    return u;
  }

  private pattern(i: number): Frag {
    const { value, pos } = this.constText(i, `The pattern of ${this.name}`);
    if (value.length > MAX_PATTERN) fail(`Regular expressions are limited to ${MAX_PATTERN} characters`, pos);
    if (/\\[1-9]/.test(value)) fail('Back-references (\\1 … \\9) are not supported in patterns', pos);
    return textParam(value);
  }

  private flags(i: number, allowed: RegExp, list: string): string {
    if (i >= this.e.args.length) return '';
    const { value, pos } = this.constText(i, `The flags of ${this.name}`);
    if (!allowed.test(value)) fail(`Unknown flags '${value.slice(0, 20)}' for ${this.name}: use ${list}`, pos);
    return value;
  }

  private percentile(pe: Expr, allowPercent: boolean): Frag {
    const v = this.h.constNumber(pe);
    if (v === undefined) fail(`The percentile must be a constant such as 0.95${allowPercent ? ' or 95' : ''}`, pe.pos);
    const p = allowPercent && v > 1 && v <= 100 ? v / 100 : v;
    if (!(p >= 0 && p <= 1)) fail(`Percentiles are between 0 and 1${allowPercent ? ' (or 0 and 100)' : ''}`, pe.pos);
    return typedParam(String(p), 'float8');
  }

  private result(f: Frag, t: T): E {
    return { f, t, pos: this.e.pos };
  }

  /** An aggregate call with the user's FILTER (and any implied one) and OVER. */
  private aggregate(core: Frag, t: T, opts: { filter?: Frag; post?: (f: Frag) => Frag } = {}): E {
    const filters: Frag[] = [];
    if (opts.filter) filters.push(paren(opts.filter));
    if (this.e.filter) {
      const fcx: C = { ...this.cx, agg: false, inAgg: true, win: false };
      filters.push(paren(coerce(this.h.expr(this.e.filter, fcx), 'bool', this.h.now, 'FILTER (WHERE …)').f));
    }
    let f = core;
    if (filters.length) f = q`${f} FILTER (WHERE ${join(filters, ' AND ')})`;
    if (this.e.over) f = q`${f} OVER (${this.h.windowSpec(this.e.over, this.cx)})`;
    if (opts.post) f = opts.post(f);
    return this.result(f, t);
  }

  private window(core: Frag, t: T): E {
    return this.result(q`${core} OVER (${this.h.windowSpec(this.e.over!, this.cx)})`, t);
  }

  /** Arguments that must share one type (coalesce, greatest, CASE-like functions). */
  private same(xs: E[], what: string): { fs: Frag[]; t: T } {
    let t = common(xs, what);
    if (t === 'null') t = 'text';
    const fs = xs.map((x) => (x.t === t && !x.json ? x.f : coerce(x, t, this.h.now, what).f));
    return { fs, t };
  }

  compile(): E {
    const e = this.e;
    const d = e.distinct ? raw('DISTINCT ') : EMPTY;
    switch (this.doc.name) {
      // ------------------------------------------------------------ aggregates
      case 'count':
        if (e.star) return this.aggregate(raw('count(*)'), 'number');
        return this.aggregate(q`count(${d}${plain(this.arg(0)).f})`, 'number');
      case 'count_distinct':
        return this.aggregate(q`count(DISTINCT ${plain(this.arg(0)).f})`, 'number');
      case 'sum': {
        const x = this.numeric(0);
        return this.aggregate(q`sum(${d}${x.f})`, x.t);
      }
      case 'avg': {
        const x = this.numeric(0);
        return this.aggregate(q`avg(${d}${x.f})`, x.t);
      }
      case 'min':
      case 'max': {
        const x = this.sortable(0);
        if (x.t === 'bool') fail(`${this.name} does not work on booleans: use bool_and or bool_or`, x.pos);
        if (x.t === 'json') fail(`${this.name} does not work on JSON values: compare a field such as json['key']`, x.pos);
        return this.aggregate(this.doc.name === 'min' ? q`min(${x.f})` : q`max(${x.f})`, x.t);
      }
      case 'count_if':
        return this.aggregate(raw('count(*)'), 'number', { filter: this.bool(0) });
      case 'sum_if': {
        const x = this.numeric(0);
        return this.aggregate(q`sum(${x.f})`, x.t, { filter: this.bool(1) });
      }
      case 'avg_if': {
        const x = this.numeric(0);
        return this.aggregate(q`avg(${x.f})`, x.t, { filter: this.bool(1) });
      }
      case 'stddev':
        return this.aggregate(q`stddev_samp(${this.num(0)})`, 'number');
      case 'stddev_pop':
        return this.aggregate(q`stddev_pop(${this.num(0)})`, 'number');
      case 'variance':
        return this.aggregate(q`var_samp(${this.num(0)})`, 'number');
      case 'var_pop':
        return this.aggregate(q`var_pop(${this.num(0)})`, 'number');
      case 'string_agg':
        return this.aggregate(q`string_agg(${d}${this.text(0)}, ${this.text(1)})`, 'text');
      case 'bool_and':
        return this.aggregate(q`bool_and(${this.bool(0)})`, 'bool');
      case 'bool_or':
        return this.aggregate(q`bool_or(${this.bool(0)})`, 'bool');
      case 'first':
      case 'last': {
        const x = plain(this.arg(0));
        const by = this.sortable(1);
        const dir = raw(this.doc.name === 'first' ? 'ASC' : 'DESC');
        return this.aggregate(q`array_agg(${x.f} ORDER BY ${by.f} ${dir} NULLS LAST)`, x.t, { post: (f) => q`(${f})[1]` });
      }
      case 'array_agg':
        return this.aggregate(q`jsonb_agg(${d}${plain(this.arg(0)).f})`, 'json');

      // ------------------------------------------------------------ percentiles
      case 'percentile':
      case 'median':
      case 'p95': {
        const p =
          this.doc.name === 'percentile' ? this.percentile(e.args[1]!, true) : this.doc.name === 'median' ? typedParam('0.5', 'float8') : typedParam(String(percentileOf(e.name)), 'float8');
        const x = this.numeric(0);
        const by = x.t === 'interval' ? x.f : q`(${x.f})::float8`;
        return this.aggregate(q`percentile_cont(${p}) WITHIN GROUP (ORDER BY ${by})`, x.t);
      }
      case 'percentile_cont':
      case 'percentile_disc':
      case 'mode': {
        const item = e.withinGroup![0]!;
        const dir = raw(item.desc ? ' DESC' : '');
        if (this.doc.name === 'mode') {
          const x = this.sortable0(item.e);
          return this.aggregate(q`mode() WITHIN GROUP (ORDER BY ${x.f}${dir})`, x.t);
        }
        const p = this.percentile(e.args[0]!, false);
        if (this.doc.name === 'percentile_disc') {
          const x = this.sortable0(item.e);
          return this.aggregate(q`percentile_disc(${p}) WITHIN GROUP (ORDER BY ${x.f}${dir})`, x.t);
        }
        let x = this.h.expr(item.e, this.acx);
        if (x.t !== 'interval') x = { f: q`(${coerce(x, 'number', this.h.now, 'The ORDER BY value of percentile_cont').f})::float8`, t: 'number', pos: x.pos };
        return this.aggregate(q`percentile_cont(${p}) WITHIN GROUP (ORDER BY ${x.f}${dir})`, x.t);
      }

      // ------------------------------------------------------------ window functions
      case 'row_number':
        return this.window(raw('row_number()'), 'number');
      case 'rank':
        return this.window(raw('rank()'), 'number');
      case 'dense_rank':
        return this.window(raw('dense_rank()'), 'number');
      case 'percent_rank':
        return this.window(raw('percent_rank()'), 'number');
      case 'cume_dist':
        return this.window(raw('cume_dist()'), 'number');
      case 'ntile':
        return this.window(q`ntile(${this.int(0)})`, 'number');
      case 'lag':
      case 'lead': {
        const xs = [this.arg(0)];
        if (e.args.length > 2) xs.push(this.arg(2));
        const { fs, t } = this.same(xs, this.name);
        const offset = e.args.length > 1 ? this.int(1) : raw('1');
        const args = join([fs[0]!, offset, ...(fs.length > 1 ? [fs[1]!] : [])], ', ');
        return this.window(this.doc.name === 'lag' ? q`lag(${args})` : q`lead(${args})`, t);
      }
      case 'first_value': {
        const x = plain(this.arg(0));
        return this.window(q`first_value(${x.f})`, x.t);
      }
      case 'last_value': {
        const x = plain(this.arg(0));
        return this.window(q`last_value(${x.f})`, x.t);
      }
      case 'nth_value': {
        const x = plain(this.arg(0));
        return this.window(q`nth_value(${x.f}, ${this.int(1)})`, x.t);
      }

      // ------------------------------------------------------------ conditional
      case 'coalesce':
      case 'greatest':
      case 'least': {
        const { fs, t } = this.same(
          e.args.map((_, i) => this.arg(i)),
          this.name,
        );
        if (t === 'json' && this.doc.name !== 'coalesce') fail(`${this.name} does not work on JSON values`, e.pos);
        const list = join(fs, ', ');
        const f = this.doc.name === 'coalesce' ? q`coalesce(${list})` : this.doc.name === 'greatest' ? q`greatest(${list})` : q`least(${list})`;
        return this.result(f, t);
      }
      case 'nullif': {
        const { fs, t } = this.same([this.arg(0), this.arg(1)], 'nullif');
        return this.result(q`nullif(${fs[0]!}, ${fs[1]!})`, t);
      }
      case 'if': {
        const cond = this.bool(0);
        const { fs, t } = this.same(
          e.args.slice(1).map((_, i) => this.arg(i + 1)),
          'if',
        );
        return this.result(q`(CASE WHEN ${cond} THEN ${fs[0]!}${fs.length > 1 ? q` ELSE ${fs[1]!}` : EMPTY} END)`, t);
      }

      // ------------------------------------------------------------ math
      case 'abs':
        return this.result(q`abs(${this.num(0)})`, 'number');
      case 'ceil':
        return this.result(q`ceil(${this.num(0)})`, 'number');
      case 'floor':
        return this.result(q`floor(${this.num(0)})`, 'number');
      case 'sign':
        return this.result(q`sign(${this.num(0)})`, 'number');
      case 'sqrt': {
        const v = this.float(0);
        return this.result(q`(CASE WHEN ${v} >= 0 THEN sqrt(${v}) END)`, 'number');
      }
      case 'cbrt':
        return this.result(q`cbrt(${this.float(0)})`, 'number');
      case 'exp': {
        const v = this.float(0);
        return this.result(q`(CASE WHEN ${v} > 709 THEN NULL WHEN ${v} < -708 THEN 0 ELSE exp(${v}) END)`, 'number');
      }
      case 'ln': {
        const v = this.float(0);
        return this.result(q`(CASE WHEN ${v} > 0 THEN ln(${v}) END)`, 'number');
      }
      case 'log10':
      case 'log': {
        if (e.args.length === 2) {
          const b = q`(${this.num(0)})::numeric`;
          const x = q`(${this.num(1)})::numeric`;
          return this.result(q`(CASE WHEN ${b} > 0 AND ${b} <> 1 AND ${x} > 0 THEN log(${b}, ${x}) END)`, 'number');
        }
        const v = this.float(0);
        return this.result(q`(CASE WHEN ${v} > 0 THEN log(${v}) END)`, 'number');
      }
      case 'power': {
        const x = this.float(0);
        const y = this.float(1);
        return this.result(q`(CASE WHEN (${x} = 0 AND ${y} < 0) OR (${x} < 0 AND ${y} <> trunc(${y})) THEN NULL ELSE power(${x}, ${y}) END)`, 'number');
      }
      case 'pi':
        return this.result(raw('pi()'), 'number');
      case 'round':
        return this.result(e.args.length > 1 ? q`round((${this.num(0)})::numeric, ${this.int(1)})` : q`round((${this.num(0)})::numeric)`, 'number');
      case 'trunc':
        return this.result(e.args.length > 1 ? q`trunc((${this.num(0)})::numeric, ${this.int(1)})` : q`trunc((${this.num(0)})::numeric)`, 'number');
      case 'mod':
        return this.result(q`mod((${this.num(0)})::numeric, nullif((${this.num(1)})::numeric, 0))`, 'number');
      case 'div':
        return this.result(q`div((${this.num(0)})::numeric, nullif((${this.num(1)})::numeric, 0))`, 'number');

      // ------------------------------------------------------------ text
      case 'lower':
        return this.result(q`lower(${this.text(0)})`, 'text');
      case 'upper':
        return this.result(q`upper(${this.text(0)})`, 'text');
      case 'length':
        return this.result(q`length(${this.text(0)})`, 'number');
      case 'trim':
        return this.result(e.args.length > 1 ? q`btrim(${this.text(0)}, ${this.text(1)})` : q`btrim(${this.text(0)})`, 'text');
      case 'ltrim':
        return this.result(e.args.length > 1 ? q`ltrim(${this.text(0)}, ${this.text(1)})` : q`ltrim(${this.text(0)})`, 'text');
      case 'rtrim':
        return this.result(e.args.length > 1 ? q`rtrim(${this.text(0)}, ${this.text(1)})` : q`rtrim(${this.text(0)})`, 'text');
      case 'substr':
        return this.result(e.args.length > 2 ? q`substr(${this.text(0)}, ${this.int(1)}, greatest(${this.int(2)}, 0))` : q`substr(${this.text(0)}, ${this.int(1)})`, 'text');
      case 'replace':
        return this.result(q`replace(${this.text(0)}, ${this.text(1)}, ${this.text(2)})`, 'text');
      case 'concat':
        return this.result(
          q`concat(${join(
            e.args.map((_, i) => this.text(i)),
            ', ',
          )})`,
          'text',
        );
      case 'concat_ws':
        return this.result(
          q`concat_ws(${join(
            e.args.map((_, i) => this.text(i)),
            ', ',
          )})`,
          'text',
        );
      case 'left':
        return this.result(q`left(${this.text(0)}, ${this.int(1)})`, 'text');
      case 'right':
        return this.result(q`right(${this.text(0)}, ${this.int(1)})`, 'text');
      case 'lpad':
      case 'rpad': {
        const s = this.text(0);
        const n = q`least(${this.int(1)}, ${raw(String(MAX_PAD))})`;
        const fill = e.args.length > 2 ? q`, ${this.text(2)}` : EMPTY;
        return this.result(this.doc.name === 'lpad' ? q`lpad(${s}, ${n}${fill})` : q`rpad(${s}, ${n}${fill})`, 'text');
      }
      case 'split_part': {
        const n = this.int(2);
        return this.result(q`(CASE WHEN ${n} <> 0 THEN split_part(${this.text(0)}, ${this.text(1)}, ${n}) END)`, 'text');
      }
      case 'strpos':
        return this.result(q`strpos(${this.text(0)}, ${this.text(1)})`, 'number');
      case 'starts_with':
        return this.result(q`starts_with(${this.text(0)}, ${this.text(1)})`, 'bool');
      case 'ends_with': {
        const s = this.text(0);
        const suffix = this.text(1);
        return this.result(q`(right(${s}, length(${suffix})) = ${suffix})`, 'bool');
      }
      case 'contains':
        return this.result(q`(strpos(${this.text(0)}, ${this.text(1)}) > 0)`, 'bool');
      case 'md5':
        return this.result(q`md5(${this.text(0)})`, 'text');
      case 'reverse':
        return this.result(q`reverse(${this.text(0)})`, 'text');
      case 'initcap':
        return this.result(q`initcap(${this.text(0)})`, 'text');
      case 'to_char': {
        let x = this.arg(0);
        if (x.t === 'unknown') x = this.time(0, true);
        else if (x.t === 'jsontext') x = this.as(x, 'number', this.what(0));
        if (x.t !== 'timestamp' && x.t !== 'interval' && x.t !== 'number') fail(`The first argument of to_char must be a timestamp, interval or number, not ${LABEL[x.t]}`, x.pos);
        const { value, pos } = this.constText(1, 'The format of to_char');
        if (value.length > MAX_FORMAT) fail(`Formats are limited to ${MAX_FORMAT} characters`, pos);
        const v = x.t === 'number' ? q`(${x.f})::numeric` : x.f;
        return this.result(q`to_char(${v}, ${textParam(value)})`, 'text');
      }

      // ------------------------------------------------------------ regular expressions
      case 'regexp_like': {
        const s = this.text(0);
        const p = this.pattern(1);
        const flags = this.flags(2, /^[ic]*$/, "'i' (ignore case)");
        return this.result(flags.includes('i') ? q`(${s} ~* ${p})` : q`(${s} ~ ${p})`, 'bool');
      }
      case 'regexp_extract': {
        const s = this.text(0);
        const p = this.pattern(1);
        let group = 1;
        if (e.args.length > 2) {
          const g = this.h.constNumber(e.args[2]!);
          if (g === undefined || !Number.isInteger(g) || g < 1 || g > 99) fail('The group of regexp_extract must be a constant from 1 to 99', e.args[2]!.pos);
          group = g;
        }
        return this.result(q`(regexp_match(${s}, ${p}))[${typedParam(String(group), 'int4')}]`, 'text');
      }
      case 'regexp_replace': {
        const s = this.text(0);
        const p = this.pattern(1);
        const r = this.text(2);
        const flags = this.flags(3, /^[gic]*$/, "'g' (every match) and 'i' (ignore case)");
        return this.result(flags ? q`regexp_replace(${s}, ${p}, ${r}, ${textParam(flags)})` : q`regexp_replace(${s}, ${p}, ${r})`, 'text');
      }

      // ------------------------------------------------------------ time
      case 'now':
        return this.result(this.h.nowFrag(), 'timestamp');
      case 'date_trunc': {
        const unit = this.unit(0, truncUnit, 'second, minute, hour, day, week, month, quarter or year');
        const x = this.time(1, true);
        if (x.t === 'interval' && unit === 'week') fail('date_trunc cannot truncate intervals to weeks', e.pos);
        return this.result(q`date_trunc(${textParam(unit)}, ${x.f})`, x.t);
      }
      case 'time_bucket':
      case 'bucket': {
        const [ivArg, tsArg] = this.doc.name === 'time_bucket' ? [0, 1] : [1, 0];
        const ive = e.args[ivArg]!;
        const c = this.h.constInterval(ive);
        if (!c) fail(`The bucket size must be a constant interval such as '5 minutes'`, ive.pos);
        if (c.iv.months) fail(`Buckets of months or years have no fixed length: use date_trunc('month', ts)`, ive.pos);
        const ms = c.iv.days * DAY + c.iv.ms;
        if (!(ms >= 1)) fail('The bucket size must be at least 1 millisecond', ive.pos);
        const ts = this.time(tsArg, false);
        const size = typedParam(String(ms / 1000), 'numeric');
        return this.result(q`to_timestamp(floor(extract(epoch FROM ${ts.f}) / ${size}) * ${size})`, 'timestamp');
      }
      case 'date_part': {
        const { value, pos } = this.constText(0, 'The field of date_part');
        return datePart(value, pos, this.time(1, true));
      }
      case 'date_diff': {
        const unit = this.unit(0, (u) => {
          const t = truncUnit(u);
          return t && t !== 'microseconds' ? t : undefined;
        }, 'millisecond, second, minute, hour, day, week, month, quarter or year');
        const a = this.time(1, false).f;
        const b = this.time(2, false).f;
        const secs = DIFF_SECONDS[unit];
        if (secs) return this.result(q`trunc(extract(epoch FROM (${b} - ${a})) / ${typedParam(secs, 'numeric')})`, 'number');
        const months = q`(extract(year FROM age(${b}, ${a})) * 12 + extract(month FROM age(${b}, ${a})))`;
        if (unit === 'month') return this.result(months, 'number');
        if (unit === 'quarter') return this.result(q`trunc(${months} / 3)`, 'number');
        return this.result(q`extract(year FROM age(${b}, ${a}))`, 'number');
      }
      case 'to_timestamp':
        return this.result(q`to_timestamp(${this.float(0)})`, 'timestamp');
      case 'epoch':
        return this.result(q`extract(epoch FROM ${this.time(0, true).f})`, 'number');
      case 'date':
        return this.result(q`date_trunc('day', ${this.time(0, false).f})`, 'timestamp');

      // ------------------------------------------------------------ JSON
      case 'json_extract': {
        const base = this.as(this.arg(0), 'json', this.what(0));
        return this.h.subscript(base, e.args[1]!, this.acx, e.pos);
      }
      case 'json_typeof':
        return this.result(q`jsonb_typeof(${this.json(0)})`, 'text');
      case 'json_array_length': {
        const j = this.json(0);
        return this.result(q`(CASE WHEN jsonb_typeof(${j}) = 'array' THEN jsonb_array_length(${j}) END)`, 'number');
      }
      case 'json_has':
        return this.result(q`jsonb_exists(${this.json(0)}, ${this.text(1)})`, 'bool');
      case 'json_contains':
        return this.result(q`(${this.json(0)} @> ${this.json(1)})`, 'bool');
      case 'to_json': {
        const x = this.arg(0);
        if (x.t === 'json') return x;
        if (x.json) return this.result(x.json, 'json');
        return this.result(q`to_jsonb(${plain(x).f})`, 'json');
      }

      // ------------------------------------------------------------ conversion
      case 'to_number': {
        const x = this.arg(0);
        if (x.t === 'number') return x;
        if (x.t === 'bool') return this.result(q`(CASE WHEN ${x.f} THEN 1 WHEN NOT ${x.f} THEN 0 END)`, 'number');
        if (x.t === 'unknown') return this.as(x, 'number', this.what(0));
        if (x.t === 'timestamp' || x.t === 'interval') fail(`to_number does not convert ${LABEL[x.t]}s: use epoch(x)`, x.pos);
        return this.result(safeNumber(toText(x).f), 'number');
      }
      case 'to_text':
        return toText(this.arg(0));
      default:
        return unknownFunction(e);
    }
  }

  private sortable0(x: Expr): E {
    const v = plain(this.h.expr(x, this.acx));
    return v.t === 'jsontext' ? toText(v) : v;
  }
}

/** A timestamp (or also an interval): strings read as timestamps first, JSON values convert. */
export function timeValue(x: E, now: number, what: string, interval: boolean): E {
  if (x.t === 'timestamp' || (interval && x.t === 'interval')) return x;
  if (x.t === 'unknown' && interval && !parseTimestamp(x.lit ?? '', now) && parseInterval(x.lit ?? '')) return coerce(x, 'interval', now, what);
  if (!['unknown', 'jsontext', 'null'].includes(x.t)) fail(`${what} must be a timestamp${interval ? ' or an interval' : ''}, not ${LABEL[x.t]}`, x.pos);
  return coerce(x, 'timestamp', now, what);
}

/** date_part(field, x) and EXTRACT(field FROM x). */
export function datePart(field: string, fieldPos: number, x: E): E {
  const f = PART_FIELDS[field.trim().toLowerCase()];
  if (!f) fail(`Unknown field '${field.slice(0, 40)}': use epoch, year, quarter, month, week, day, dow, doy, hour, minute, second or millisecond`, fieldPos);
  if (x.t === 'interval' && ['dow', 'isodow', 'doy', 'week', 'isoyear'].includes(f)) fail(`Intervals have no ${f} field`, fieldPos);
  return { f: q`date_part(${textParam(f)}, ${x.f})`, t: 'number', pos: x.pos };
}
