// Dynatrace metric selectors: `builtin:host.cpu.usage:splitBy("dt.entity.host"):avg`, and formulas of them.

import { type FormulaNode, type MeasureAgg, parseFormula } from '../../shared/query';
import { ALL, call, type Column, combine, constant, every, none, per, type Out, type Query, type QueryResult, QuerySet, some, term } from './columns';
import { dimensionTag, hasDimension, isBuiltin, metricSource, plainKey, type Source, spanField } from './dynatrace-names';
import { unitOf } from './grafana';
import { searchValue } from './logql';
import { unmarkVariables, Untranslatable } from './promparse';
import { durationText, quoteValue } from './promql';

const LIMITS = { length: 20_000, depth: 60, parts: 400 };

// ---------------------------------------------------------------- parsing

/** An argument: `eq("host.name", "web-1")` or a word, quoted or not. */
export type Arg = { call: string; args: Arg[] } | { text: string };

type Node =
  | { kind: 'number'; value: number }
  | { kind: 'metric'; key: string }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'apply'; to: Node; name: string; args: Arg[] };

const PREFIX = '(?:(?:builtin|ext|calc|func|dsfm|custom|jmx|pmi|statsd|python)\\s*:\\s*)?';
const PART = '"(?:[^"~]|~[^])+"';
const KEY = new RegExp(`${PREFIX}(?:${PART}|[A-Za-z_]\\w*(?:-\\w+)*)(?:\\s*\\.\\s*(?:${PART}|\\w+(?:-\\w+)*))*`, 'y');
const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/y;
const NAME = /[A-Za-z]\w*/y;

class Parser {
  private at = 0;
  private depth = 0;
  private parts = 0;

  constructor(private readonly text: string) {
    if (text.length > LIMITS.length) throw new Untranslatable('it is too long');
  }

  parse(): Node {
    const node = this.sum();
    this.space();
    if (this.at < this.text.length) throw this.unexpected();
    return node;
  }

  args(): Arg[] {
    const out: Arg[] = [];
    this.space();
    while (this.at < this.text.length) {
      out.push(this.arg());
      this.space();
      if (this.at < this.text.length && !this.eat(',')) throw this.unexpected();
      this.space();
    }
    return out;
  }

  private unexpected(): Untranslatable {
    const rest = this.text.slice(this.at, this.at + 30).trim();
    return new Untranslatable(rest ? `"${rest}" can't be read` : 'it ends too early');
  }

  private space(): void {
    while (/\s/.test(this.text[this.at] ?? '')) this.at++;
  }

  private eat(c: string): boolean {
    this.space();
    if (this.text[this.at] !== c) return false;
    this.at++;
    return true;
  }

  private match(re: RegExp): string | null {
    this.space();
    re.lastIndex = this.at;
    const m = re.exec(this.text);
    if (!m) return null;
    this.at += m[0].length;
    return m[0];
  }

  private nested<T>(read: () => T): T {
    if (++this.depth > LIMITS.depth) throw new Untranslatable('it is nested too deeply');
    const out = read();
    this.depth--;
    return out;
  }

  private count<T>(x: T): T {
    if (++this.parts > LIMITS.parts) throw new Untranslatable('it has too many parts');
    return x;
  }

  private sum(): Node {
    let left = this.product();
    for (;;) {
      const op = this.eat('+') ? '+' : this.eat('-') ? '-' : null;
      if (!op) return left;
      left = this.count({ kind: 'binary', op, left, right: this.product() });
    }
  }

  private product(): Node {
    let left = this.unary();
    for (;;) {
      const op = this.eat('*') ? '*' : this.eat('/') ? '/' : null;
      if (!op) return left;
      left = this.count({ kind: 'binary', op, left, right: this.unary() });
    }
  }

  private unary(): Node {
    if (this.eat('-')) return this.nested(() => ({ kind: 'binary', op: '-', left: { kind: 'number', value: 0 }, right: this.unary() }));
    let node = this.primary();
    while (this.eat(':')) {
      const name = this.match(NAME);
      if (!name) throw this.unexpected();
      node = this.count({ kind: 'apply', to: node, name: name.toLowerCase(), args: this.eat('(') ? this.list() : [] });
    }
    return node;
  }

  private primary(): Node {
    if (this.eat('(')) {
      const node = this.nested(() => this.sum());
      if (!this.eat(')')) throw this.unexpected();
      return node;
    }
    const number = this.match(NUMBER);
    if (number) return { kind: 'number', value: Number(number) };
    const key = this.match(KEY);
    if (!key) throw this.unexpected();
    return this.count({ kind: 'metric', key: key.replace(/\s*([.:])\s*/g, '$1').replace(/"((?:[^"~]|~[^])+)"/g, (_m, t: string) => t.replace(/~([^])/g, '$1')) });
  }

  /** Arguments up to the closing parenthesis, which was opened already. */
  private list(): Arg[] {
    const out: Arg[] = [];
    if (this.eat(')')) return out;
    for (;;) {
      out.push(this.nested(() => this.arg()));
      if (this.eat(')')) return out;
      if (!this.eat(',')) throw this.unexpected();
    }
  }

  private arg(): Arg {
    this.count(null);
    const quoted = this.match(/"(?:[^"~]|~[^])*"/y);
    if (quoted) return { text: quoted.slice(1, -1).replace(/~([^])/g, '$1') };
    const word = (this.match(/[^",()]+/y) ?? '').trim();
    if (word && this.eat('(')) return { call: word.toLowerCase(), args: this.list() };
    if (!word && this.text[this.at] !== ',' && this.text[this.at] !== ')') throw this.unexpected();
    return { text: word };
  }
}

/** The selectors in what a tile of the data explorer keeps: `resolution=null&(a:splitBy()),(b:splitBy())`. */
export function selectorList(text: string): string[] {
  const body = text.replace(/^\s*resolution=[^&]*&/, '');
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quoted) {
      if (c === '~') i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) {
      out.push(body.slice(from, i));
      from = i + 1;
    }
  }
  out.push(body.slice(from));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Text in a selector. */
export const selectorText = (value: string) => `"${value.replace(/[~"]/g, '~$&')}"`;

// ---------------------------------------------------------------- units

const SIZES: Record<string, [string, number]> = {
  nanosecond: ['nanosecond', 1e-9], microsecond: ['microsecond', 1e-6], millisecond: ['millisecond', 1e-3], second: ['second', 1], minute: ['minute', 60], hour: ['hour', 3600], day: ['day', 86_400],
  byte: ['byte', 1], kilobyte: ['kilobyte', 1e3], kibibyte: ['kibibyte', 1024], megabyte: ['megabyte', 1e6], mebibyte: ['mebibyte', 1024 ** 2], gigabyte: ['gigabyte', 1e9], gibibyte: ['gibibyte', 1024 ** 3], terabyte: ['terabyte', 1e12], tebibyte: ['tebibyte', 1024 ** 4],
  bit: ['bit', 1], kilobit: ['kilobit', 1e3], megabit: ['megabit', 1e6], gigabit: ['gigabit', 1e9],
};
const OTHERS: Record<string, string> = { percent: 'percent', ratio: 'fraction', bytepersecond: 'byte/second', bitpersecond: 'bit/second', persecond: '/second', perminute: '/minute' };

/** Opsvorn's name of a unit that Dynatrace writes as `MicroSecond`. */
export function dynatraceUnit(raw: string | undefined): string | undefined {
  const name = (raw ?? '').trim().toLowerCase().replace(/[\s_-]/g, '');
  if (!name || ['none', 'auto', 'count', 'unspecified', 'notapplicable', 'number'].includes(name)) return undefined;
  return SIZES[name]?.[0] ?? OTHERS[name] ?? unitOf(raw);
}

/** How many of the second unit are in one of the first. */
export function unitFactor(from: string, to: string): number | null {
  const [a, b] = [from, to].map((u) => SIZES[u.trim().toLowerCase()]);
  if (!a || !b) return null;
  return a[1] / b[1];
}

// ---------------------------------------------------------------- translation

export interface Ask extends Query {
  /** Tags as Opsvorn's own agent names them, not as they were sent. */
  own?: boolean;
  /** Nothing said yet what the metric is split by. */
  open?: boolean;
  /** Nothing said yet how it is aggregated. */
  auto?: boolean;
  /** The number is what is left of the whole, so that its highest is the lowest here. */
  rest?: boolean;
  always?: boolean;
  counts?: boolean;
}

interface Series {
  column: Column;
  order?: 'asc' | 'desc';
  limit?: number;
}

export interface SelectorOptions {
  /** Tags or attributes a query can be grouped by. */
  maxGroups?: number;
  /** What the column is called. */
  name?: string;
}

const AGGREGATIONS: Record<string, MeasureAgg> = { avg: 'avg', min: 'min', max: 'max', sum: 'sum', count: 'count', median: 'p50' };
const REDUCERS: Record<string, Column['reduce']> = { avg: 'avg', min: 'min', max: 'max', sum: 'sum', last: 'last', lastreal: 'last' };
const PERCENTILES: MeasureAgg[] = ['p50', 'p75', 'p90', 'p95', 'p99'];
/** The only metric of Opsvorn's own with percentiles that Dynatrace also has. */
const TIMES = 'synthetics.check.duration';
const MIRROR: Partial<Record<MeasureAgg, MeasureAgg>> = { min: 'max', max: 'min' };
/** Transformations that only change what a list or a legend looks like. */
const PLAIN = new Set(['names', 'parents', 'smooth', 'setunit']);
const ENTITY_ID = /^[A-Z][A-Z_]*-[\dA-F]{16}$/;

const word = (a: Arg | undefined) => (a && 'text' in a ? a.text : '');

export function selectorSeconds(text: string): number | null {
  const m = /^([+-]?)(\d+(?:\.\d+)?)(s|m|h|d|w|M|q|y)?$/.exec(text.trim());
  if (!m) return null;
  const size = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800, M: 2_592_000, q: 7_776_000, y: 31_536_000 }[m[3] ?? 'm']!;
  return Number(m[2]) * size * (m[1] === '-' ? -1 : 1);
}

export const percentile = (n: number): MeasureAgg => PERCENTILES.reduce((best, p) => (Math.abs(Number(p.slice(1)) - n) < Math.abs(Number(best.slice(1)) - n) ? p : best));

/** `service.errors.total.rate` as "Service errors total rate". */
export function metricTitle(key: string): string {
  const words = plainKey(key)
    .replace(/^(?:calc|func):|^dt\./, '')
    .replace(/By(?:[A-Z]\w*)$/, '')
    .split('.')
    .slice(-3)
    .join(' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_\s]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}

const PHASES = ['pending', 'running', 'succeeded', 'failed', 'unknown'];

/** Pods in one phase: other tools have a dimension for it, Opsvorn a number from 1 to 5 as the value of each pod. */
export function phases<Q extends Query>(q: Q): Q {
  if (q.metric !== 'k8s.pod.phase') return q;
  const [found, name] = /(?:^|(?<= ))pod_phase:"?(\w+)"?(?= |$)/.exec(q.filter.kind === 'or' ? '' : q.filter.text) ?? [];
  const phase = PHASES.indexOf(name?.toLowerCase() ?? '') + 1;
  const text = found ? q.filter.text.replace(found, '').replace(/ {2,}/g, ' ').trim() : q.filter.text;
  if ((found && !phase) || /pod_phase/.test(text) || q.by.includes('pod_phase')) throw new Untranslatable('it looks at the phase of pods in a way that Opsvorn has no query for');
  if (!phase) return q;
  const by = [...new Set([...q.by, 'k8s.namespace.name', 'k8s.pod.name'])];
  return {
    ...q,
    filter: { ...q.filter, text },
    measure: { agg: 'max' },
    inner: by,
    around: [['cutoff_min', `${phase}`], ['cutoff_max', `${phase}`], ['combine', "'count'", `'${q.by.join(',')}'`], ...(q.around ?? [])],
  };
}

/** The power to which a formula grows with its counts: 1 for a sum of them, 0 for a ratio or a rate, null when it has none. */
export function degree(n: FormulaNode): number | null {
  if (n.kind === 'num') return 0;
  if (n.kind === 'ref') return 1;
  if (n.kind === 'neg') return degree(n.arg);
  if (n.kind === 'call') {
    const parts = n.args.map(degree);
    if (n.fn.startsWith('per_')) return parts[0] === null ? null : parts[0]! - 1;
    return ['abs', 'default_zero', 'min', 'max'].includes(n.fn) && parts.every((p) => p === parts[0]) ? parts[0]! : null;
  }
  const [a, b] = [degree(n.left), degree(n.right)];
  if (a === null || b === null) return null;
  return n.op === '*' ? a + b : n.op === '/' ? a - b : a === b ? a : null;
}

/** Queries for Dynatrace's metrics: the parts that selectors and DQL have in common. */
export class MetricSet extends QuerySet<Ask> {
  readonly todos = new Set<string>();

  /** What Opsvorn has for a metric key, split and aggregated as Dynatrace does when nothing is said. */
  metric(key: string): Column {
    const { source, known } = metricSource(key);
    return this.source(source, isBuiltin(key), known);
  }

  private source(s: Source, own: boolean, known: boolean): Column {
    const agg = s.agg ?? s.as;
    const q: Ask = {
      ...(s.spans ? { source: 'spans' as const } : { metric: s.metric! }),
      filter: s.spans ? term(s.spans) : s.only ? term(s.only) : ALL,
      by: s.splits.map((d) => (s.spans ? spanField(d) : dimensionTag(d, own, s.metric))),
      measure: { agg: s.counts && agg === 'avg' ? 'sum' : agg, ...(s.field ? { field: s.field } : {}) },
      own,
      open: !known || undefined,
      auto: true,
      ...(s.rest ? { rest: true } : {}),
      ...(s.always ? { always: true } : {}),
      ...(s.counts ? { counts: true, suffix: '.as_count()' } : {}),
      ...(s.rising ? { counts: true, around: [['monotonic_diff']] } : {}),
    };
    if (s.spans && q.filter.text.includes(' ')) q.filter = { ...q.filter, kind: 'and' };
    let column = this.ask(q);
    if (s.minus) column = combine('-', column, this.ask({ ...q, metric: s.minus }));
    if (s.over) column = combine('/', column, this.ask({ ...q, metric: s.over }));
    if (s.of) column = combine('*', combine('/', column, this.ask({ ...q, filter: term(s.of) })), constant(100));
    if (s.rest) column = combine('-', constant(s.unit === 'fraction' ? 1 : 100), column);
    return { ...column, ...(s.unit ? { unit: s.unit } : {}), ...(s.scale !== undefined || s.unit ? { scale: s.scale ?? 1 } : {}) };
  }

  /** Keeps what a column is made of and changes its queries. */
  protected edit(c: Column, change: (q: Ask) => Ask): Column {
    return c.problem ? c : { ...c, text: this.change(c.text, change) };
  }

  aggregate(c: Column, agg: MeasureAgg): Column {
    const single = this.only(c.text);
    if (single?.source === 'spans' && agg === 'count' && single.measure.agg !== 'count') return this.ask({ ...single, measure: { agg }, auto: undefined });
    return this.edit(c, (q) => {
      if (q.always || (q.source === 'spans' && (q.measure.agg === 'count' || q.measure.agg === 'error_rate'))) return { ...q, auto: undefined };
      let wanted = agg;
      if (q.own && q.metric && q.metric !== TIMES && /^p\d/.test(agg)) {
        wanted = agg === 'p50' ? 'avg' : 'max';
        this.todos.add(`Dynatrace showed percentile ${agg.slice(1)} of ${q.metric}; Opsvorn has percentiles only for metrics that are sent as distributions, so this is the ${wanted === 'avg' ? 'average' : 'highest value'}`);
      }
      if (q.rest) wanted = MIRROR[wanted] ?? wanted;
      // Dynatrace only adds counters up, so a metric with another aggregation isn't one, whatever its name says.
      const gauge = q.counts && !q.own && ['avg', 'min', 'max'].includes(agg);
      return { ...q, auto: undefined, ...(gauge ? { counts: undefined, suffix: undefined } : {}), measure: { ...q.measure, agg: wanted } };
    });
  }

  split(c: Column, dimensions: string[]): Column {
    return this.edit(c, (q) => {
      const known = dimensions.filter((d) => {
        const fine = !this.lacks(q, d);
        if (!fine) this.todos.add(`Dynatrace split ${q.metric} by "${d}", which it doesn't have in Opsvorn`);
        return fine;
      });
      return { ...q, open: undefined, by: [...new Set(known.map((d) => this.tag(q, d)))] };
    });
  }

  /** Whether Opsvorn's own metric has nothing like a dimension of Dynatrace's. */
  private lacks(q: Ask, dimension: string): boolean {
    return !!q.own && !!q.metric && !hasDimension(dimension, q.metric);
  }

  protected tag(q: Ask, dimension: string): string {
    return q.source === 'spans' ? spanField(dimension) : dimensionTag(dimension, !!q.own, q.metric);
  }

  /** Per second, minute or another number of seconds. */
  rate(c: Column, seconds: number): Column {
    let counted = false;
    const out = this.edit(c, (q) => {
      if (!q.metric) {
        counted = true;
        return q;
      }
      const [first, ...others] = q.around ?? [];
      return first?.[0] === 'monotonic_diff' ? { ...q, around: [first, ['per_second'], ...others] } : { ...q, suffix: '.as_rate()' };
    });
    if (counted) return per(out, seconds);
    return seconds === 1 ? out : combine('*', out, constant(seconds));
  }

  /** Puts a function around every metric query. */
  wrap(c: Column, what: string, fn: string, ...args: string[]): Column {
    return this.edit(c, (q) => {
      if (!q.metric) throw new Untranslatable(`${what}, which Opsvorn can only do with metrics`);
      return { ...q, around: [...(q.around ?? []), [fn, ...args]] };
    });
  }

  where(c: Column, condition: (q: Ask) => Out): Column {
    return this.edit(c, (q) => ({ ...q, filter: every([q.filter, condition(q)]) }));
  }

  /** A dimension that has a value; `how` says which part of it is given. */
  protected value(q: Ask, dimension: string, how: 'is' | 'starts' | 'ends' | 'has' | 'any', value = ''): Out {
    if (this.lacks(q, dimension)) throw new Untranslatable(`it is filtered by "${dimension}", which ${q.metric} doesn't have in Opsvorn`);
    const field = this.tag(q, dimension);
    if (/[\0-\x1f\x7f]/.test(value)) throw new Untranslatable('it looks for a value with control characters');
    if (how === 'any' || (how !== 'is' && !value)) return term(`${field}:*`);
    if (/^dt\.entity\./.test(dimension) && ENTITY_ID.test(value)) {
      this.todos.add(`Dynatrace's own ids mean nothing in Opsvorn: choose ${field} by name instead of ${value}`);
      return ALL;
    }
    if (how === 'is') return term(`${field}:${!q.metric ? searchValue(value, false) : value === '' ? '""' : unmarkVariables(quoteValue(value))}`);
    const before = how === 'starts' ? '' : '*';
    const after = how === 'ends' ? '' : '*';
    if (!q.metric) return term(`${field}:${searchValue(`${before}${value}${after}`, true)}`);
    return term(`${field}:${`${before}${value.replace(/[\s,{}()"'\\]+/g, '*')}${after}`.replace(/\*{2,}/g, '*')}`);
  }

  protected answer(series: Series, name: string, maxGroups: number): QueryResult {
    const column = this.edit(series.column, phases);
    if (column.problem) throw new Untranslatable(column.problem);
    const column_ = this.shown(name, column);
    const used = [...column.text.matchAll(/\uE010(\d+)\uE011/g)].map((m) => this.queries[Number(m[1])]!);
    for (const q of used) {
      if (q.open && q.metric) this.todos.add(`Dynatrace showed a line for each combination of the dimensions of ${q.metric}; add the tags you want to group by`);
    }
    const by = [...new Set(used.flatMap((q) => q.by))];
    if (by.length > maxGroups) throw new Untranslatable(`it is split by ${by.length} dimensions, and Opsvorn groups by ${maxGroups} at most`);
    // What has happened is added up over a time range, everything else is averaged.
    const adds = used.length > 0 && used.every((q) => q.counts && q.measure.agg === 'sum') && (!column_.formula || degree(parseFormula(column_.formula)) === 1);
    if (adds && !column_.reduce) column_.reduce = 'sum';
    return { columns: [column_], by, overTime: true, conditions: [], ...(series.order ? { order: series.order } : {}), ...(series.limit ? { limit: series.limit } : {}), todos: [...this.todos] };
  }
}

class Selector extends MetricSet {
  constructor(private readonly opts: SelectorOptions) {
    super();
  }

  run(text: string): QueryResult {
    const node = new Parser(text).parse();
    return this.answer(this.series(node), this.opts.name ?? this.title(node), this.opts.maxGroups ?? 10);
  }

  private title(node: Node): string {
    const keys: string[] = [];
    const visit = (n: Node): void => {
      if (n.kind === 'metric') keys.push(n.key);
      else if (n.kind === 'apply') visit(n.to);
      else if (n.kind === 'binary') {
        visit(n.left);
        visit(n.right);
      }
    };
    visit(node);
    const titles = [...new Set(keys.map(metricTitle))];
    return titles.length ? titles.slice(0, 2).join(' / ').slice(0, 100) : 'Value';
  }

  private series(node: Node): Series {
    switch (node.kind) {
      case 'number':
        return { column: constant(node.value) };
      case 'metric':
        return { column: this.metric(node.key) };
      case 'binary': {
        const left = this.series(node.left);
        const right = this.series(node.right);
        return { column: combine(node.op, left.column, right.column), order: left.order ?? right.order, limit: left.limit ?? right.limit };
      }
      case 'apply':
        return this.apply(this.series(node.to), node.name, node.args);
    }
  }

  private apply(s: Series, name: string, args: Arg[]): Series {
    const c = s.column;
    const with_ = (column: Column): Series => ({ ...s, column });
    if (c.value !== undefined) return s;
    if (AGGREGATIONS[name]) return with_(this.aggregate(c, AGGREGATIONS[name]!));
    switch (name) {
      case 'auto':
      case 'value':
        return s;
      case 'percentile': {
        const n = Number(word(args[0]));
        if (!(n >= 0 && n <= 100)) throw new Untranslatable('its percentile is no number from 0 to 100');
        const agg = percentile(n);
        if (Number(agg.slice(1)) !== n) this.todos.add(`Dynatrace showed percentile ${n}, Opsvorn ${agg.slice(1)}`);
        return with_(this.aggregate(c, agg));
      }
      case 'splitby':
        return with_(this.split(c, args.map(word).filter(Boolean)));
      case 'merge': {
        const gone = args.map(word);
        return with_(this.edit(c, (q) => ({ ...q, by: q.by.filter((b) => !gone.some((d) => this.tag(q, d) === b)) })));
      }
      case 'filter':
        return with_(this.where(c, (q) => every(args.map((a) => this.condition(q, a)))));
      case 'sort':
        return { ...s, ...this.sorting(args) };
      case 'limit': {
        const n = Math.round(Number(word(args[0])));
        return n >= 1 ? { ...s, limit: Math.min(n, s.limit ?? n) } : s;
      }
      case 'last':
      case 'lastreal':
      case 'fold': {
        const reduce = REDUCERS[name === 'fold' ? word(args[0]).toLowerCase() : name];
        return reduce ? with_({ ...c, reduce }) : s;
      }
      case 'default': {
        if (Number(word(args[0])) === 0) return with_(call('default_zero', c));
        this.todos.add(`Dynatrace filled gaps with ${word(args[0])}`);
        return s;
      }
      case 'rate':
        return with_(this.rate(c, Math.abs(selectorSeconds(word(args[0]) || '1m') ?? 60)));
      case 'delta':
        return with_(this.wrap(c, 'it shows how much a value changed', 'monotonic_diff'));
      case 'timeshift': {
        const seconds = selectorSeconds(word(args[0]));
        if (seconds === null || seconds > 0) throw new Untranslatable("it is moved by a time that Opsvorn can't move by");
        return seconds ? with_(this.wrap(c, 'it compares with an earlier time', 'timeshift', `'${-seconds % 60 ? seconds : `-${durationText(-seconds)}`}'`)) : s;
      }
      case 'rollup': {
        const agg = word(args[0]).toLowerCase();
        const seconds = selectorSeconds(word(args[1]));
        const method = agg === 'auto' || agg === 'value' || !agg ? 'avg' : agg;
        if (!seconds || !['avg', 'sum', 'min', 'max', 'count', 'median'].includes(method)) throw new Untranslatable("its moving window isn't one that Opsvorn has");
        return with_(this.wrap(c, 'it looks at a moving window', 'moving_rollup', `'${durationText(seconds)}'`, `'${method}'`));
      }
      case 'setunit':
        return c.scale === undefined && word(args[0]) ? with_({ ...c, unit: dynatraceUnit(word(args[0])) ?? c.unit }) : s;
      case 'tounit': {
        const factor = unitFactor(word(args[0]), word(args[1]));
        if (factor === null) return s;
        const out = combine('*', c, constant(factor));
        return with_(out.scale === undefined ? { ...out, unit: dynatraceUnit(word(args[1])) } : out);
      }
      default:
        if (PLAIN.has(name)) return s;
        throw new Untranslatable(`Opsvorn has nothing like :${name}`);
    }
  }

  private sorting(args: Arg[]): Pick<Series, 'order'> {
    const by = args.find((a) => 'call' in a && a.call === 'value');
    if (!by || !('call' in by)) return {};
    return { order: by.args.some((a) => /^asc/i.test(word(a))) ? 'asc' : 'desc' };
  }

  private condition(q: Ask, a: Arg): Out {
    if (!('call' in a)) {
      if (!a.text) return ALL;
      throw new Untranslatable(`its filter "${a.text.slice(0, 40)}" can't be read`);
    }
    const dimension = word(a.args[0]);
    const values = a.args.slice(1).map(word);
    switch (a.call) {
      case 'and':
        return every(a.args.map((x) => this.condition(q, x)));
      case 'or':
        return some(a.args.map((x) => this.condition(q, x)));
      case 'not': {
        const inner = a.args.map((x) => this.condition(q, x)).filter((o) => o.text);
        return inner.length ? none(every(inner)) : ALL;
      }
      case 'eq':
        return this.value(q, dimension, 'is', values[0]);
      case 'ne': {
        const is = this.value(q, dimension, 'is', values[0]);
        return is.text ? none(is) : ALL;
      }
      case 'prefix':
      case 'startswith':
        return this.value(q, dimension, 'starts', values[0]);
      case 'suffix':
      case 'endswith':
        return this.value(q, dimension, 'ends', values[0]);
      case 'contains':
        return this.value(q, dimension, 'has', values[0]);
      case 'existskey':
        return this.value(q, dimension, 'any');
      case 'in':
        return some(
          a.args.slice(1).map((x) => {
            if (!('call' in x)) return this.value(q, dimension, 'is', x.text);
            if (x.call !== 'entityselector') throw new Untranslatable(`its filter uses ${x.call}()`);
            return this.entities(q, dimension, word(x.args[0]));
          }),
        );
      case 'series':
        this.todos.add('Dynatrace left out series by their value; Opsvorn shows all of them');
        return ALL;
      default:
        throw new Untranslatable(`its filter uses ${a.call}()`);
    }
  }

  /** `type(SERVICE),entityName("checkout"),tag("env:prod")`: the things that a dimension may stand for. */
  private entities(q: Ask, dimension: string, selector: string): Out {
    return every(new Parser(selector).args().map((a) => this.entity(q, dimension, a)));
  }

  private entity(q: Ask, dimension: string, a: Arg): Out {
    if (!('call' in a)) return ALL;
    const values = a.args.map(word);
    const any = (how: 'is' | 'starts' | 'has') => some(values.map((v) => this.value(q, dimension, how, v)));
    switch (a.call) {
      case 'type':
        return ALL;
      case 'entityname':
      case 'entityname.contains':
        return any('has');
      case 'entityname.equals':
      case 'entityname.in':
        return any('is');
      case 'entityname.startswith':
        return any('starts');
      case 'tag':
        return some(values.map((v) => this.tagged(q, v)));
      case 'not': {
        const inner = a.args.map((x) => this.entity(q, dimension, x)).filter((o) => o.text);
        return inner.length ? none(every(inner)) : ALL;
      }
      default:
        this.todos.add(`Dynatrace also chose ${this.tag(q, dimension)} by ${a.call.replace(/^(?:to|from)relationships.*/, 'its relationships')}${values.some(Boolean) ? ` (${values.filter(Boolean).join(', ').slice(0, 80)})` : ''}, which Opsvorn doesn't know: narrow it down with a tag`);
        return ALL;
    }
  }

  /** `[AWS]env:prod` or `env:prod`; a tag without a value has to be there. */
  private tagged(q: Ask, raw: string): Out {
    const text = raw.replace(/^\[[^\]]*\]/, '').trim();
    const [, key, value] = /^((?:[^:\\]|\\.)+)(?::(.*))?$/s.exec(text) ?? [];
    if (!key) return ALL;
    const name = key.replace(/\\(.)/g, '$1').trim().replace(/[\s,{}()"']+/g, '_');
    const field = q.source === 'spans' ? (['env', 'version'].includes(name) ? name : `@${name}`) : name;
    if (!value) return term(`${field}:*`);
    return term(`${field}:${q.source === 'spans' ? searchValue(value, false) : quoteValue(value)}`);
  }
}

/** Turns a metric selector into a query of Opsvorn, or throws {@link Untranslatable}. */
export function translateSelector(text: string, opts: SelectorOptions = {}): QueryResult {
  return new Selector(opts).run(text);
}

