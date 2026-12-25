import { normalizeMetricName } from '../../telemetry/metrics/store';
import { constant, hasVariable, type Matcher, type Node, parsePromQL, RANGE_SECONDS, regexGlobs, type Selector, unmarkVariables, Untranslatable, walk } from './promparse';

export { Untranslatable } from './promparse';

export type Reduce = 'avg' | 'sum' | 'min' | 'max' | 'last';
type Space = 'sum' | 'avg' | 'min' | 'max' | 'count' | `p${number}`;
type Modifier = 'as_rate' | 'as_count' | '';

/** A PromQL expression in Opsvorn's metric language. */
export interface Translated {
  text: string;
  /** The range of its functions in seconds, for a monitor or a single value to look at. */
  window?: number;
  /** How a monitor or a single value combines that range. */
  reduce?: Reduce;
  forecast?: { lookbackSeconds: number; horizonSeconds: number };
}

export interface TranslateOptions {
  /** Tags to group plain selectors by, from the legend or the labels an alert mentions. */
  hints?: string[];
  /** The result is one number, so plain selectors aren't grouped. */
  single?: boolean;
  /** The result is evaluated by a monitor over `window`, which replaces rolling windows. */
  monitor?: boolean;
  /** Opsvorn scrapes the targets itself, so histograms are distributions. */
  scraped?: boolean;
  todos: Set<string>;
}

interface Piece extends Translated {
  /** 1: sum, 2: product, 3: anything that needs no parentheses. */
  prec: 1 | 2 | 3;
  value?: number;
}

export const TIME_REDUCERS: Record<string, Reduce> = {
  avg_over_time: 'avg',
  sum_over_time: 'sum',
  min_over_time: 'min',
  max_over_time: 'max',
  last_over_time: 'last',
};

const unsupported = (message: string) => new Untranslatable(message);

export function numText(v: number): string {
  if (!Number.isFinite(v)) throw unsupported('it uses infinity or NaN as a number');
  const s = String(Number(v.toPrecision(12)));
  return /e/.test(s) ? v.toFixed(15).replace(/\.?0+$/, '') : s;
}

/** Seconds as the shortest duration Opsvorn reads: 300 → 5m. */
export function durationText(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  for (const [unit, size] of [['w', 604_800], ['d', 86_400], ['h', 3600], ['m', 60]] as const) if (s % size === 0) return `${s / size}${unit}`;
  return `${s}s`;
}

/** The name a metric is stored under: the colons of recording rules become "_", for example. */
export function metricName(name: string): string {
  const stored = normalizeMetricName(name);
  if (!stored) throw unsupported(`"${name}" isn't a valid metric name`);
  return stored;
}

export const quoteValue = (v: string) => (/[\s,{}()"'\\]/.test(v) ? `"${v.replace(/(["\\])/g, '\\$1')}"` : v);

/** One label matcher as terms of a tag filter; none when it matches everything. */
export function matcherTerms(m: Matcher, todos: Set<string>): string[] {
  const key = m.label;
  const show = (v: string) => unmarkVariables(quoteValue(v));
  if (m.op === '=') return [m.value === '' ? `!${key}` : `${key}:${show(m.value)}`];
  if (m.op === '!=') return [m.value === '' ? key : `!${key}:${show(m.value)}`];
  const negated = m.op === '!~';
  if (m.value === '.*') {
    if (negated) throw unsupported(`${key}!~".*" matches nothing`);
    return [];
  }
  if (m.value === '.+' || m.value === '') return [negated === (m.value === '') ? key : `!${key}`];
  const converted = regexGlobs(m.value);
  if (!converted) throw unsupported(`the regular expression ${key}${m.op}"${unmarkVariables(m.value)}" can't be written with wildcards`);
  const globs = converted.globs.filter((g) => g !== '');
  const optional = globs.length < converted.globs.length;
  if (converted.approximate) todos.add(`Check the filter on ${key}: "${unmarkVariables(m.value)}" became ${globs.map((g) => unmarkVariables(g)).join(', ')}`);
  if (!globs.length) return [negated ? key : `!${key}`];
  const list = `(${globs.map(show).join(', ')})`;
  if (negated) {
    const term = globs.length > 1 ? `${key} NOT IN ${list}` : `!${key}:${show(globs[0]!)}`;
    return optional ? [key, term] : [term];
  }
  const term = globs.length > 1 ? `${key} IN ${list}` : `${key}:${show(globs[0]!)}`;
  return [optional ? `(${term} OR !${key})` : term];
}

/** Metrics that carry only labels, joined in PromQL to add them to another series. */
const INFO_METRIC = /(_info|_labels|_annotations|_owner|_role|_created|:kube_pod_info:|namespace_workload_pod:.*:relabel)$/;

const isInfo = (node: Node): boolean => {
  if (node.t === 'sel') return INFO_METRIC.test(node.name);
  if (node.t === 'agg') return isInfo(node.arg) || (['max', 'min', 'group', 'avg', 'sum', 'topk'].includes(node.op) && isInfo(node.arg));
  if (node.t === 'call') return node.args.some(isInfo);
  if (node.t === 'bin') return isInfo(node.left) && (constant(node.right) !== null || isInfo(node.right));
  return false;
};

const COMPARISONS = new Set(['>', '>=', '<', '<=', '==', '!=']);
const COUNTER_NAME = /_(total|count|sum|bucket)$/;

class Translator {
  private readonly explicitWindows: boolean;
  constructor(
    root: Node,
    private readonly opts: TranslateOptions,
  ) {
    const windows = new Set<number>();
    walk(root, (n) => {
      if ((n.t === 'sel' || n.t === 'sub') && n.range !== undefined && n.range !== RANGE_SECONDS) windows.add(n.range);
    });
    this.explicitWindows = Boolean(opts.monitor) && windows.size > 1;
  }

  todo(message: string) {
    this.opts.todos.add(message);
  }

  /** `op` is the aggregation around `node`, `by` what to group its selectors by. */
  go(node: Node, op: Space | null, by: string[]): Piece {
    switch (node.t) {
      case 'num':
        return { text: numText(node.v), prec: node.v < 0 ? 1 : 3, value: node.v };
      case 'str':
        throw unsupported('it returns text');
      case 'sel':
        if (node.range !== undefined) throw unsupported('it returns raw samples');
        return this.leaf(node, op, by, COUNTER_NAME.test(node.name) ? 'as_count' : '');
      case 'logs':
        throw unsupported('it is a log query');
      case 'sub': {
        if (node.range !== undefined) throw unsupported('it returns raw samples');
        return this.shift(this.go(node.arg, op, by), node.offset);
      }
      case 'neg':
        return this.scale(this.go(node.arg, op === 'min' ? 'max' : op === 'max' ? 'min' : op, by), -1);
      case 'call':
        return this.call(node, op, by);
      case 'agg':
        return op ? this.nested(node, op, by) : this.aggregation(node, by);
      case 'bin':
        return op ? this.aggregatedBinary(node, op, by) : this.binary(node, by);
    }
  }

  private leaf(sel: Selector, op: Space | null, by: string[], mod: Modifier): Piece {
    if (!sel.name) throw unsupported('it selects metrics by a pattern instead of by name');
    let name = sel.name;
    let space: Space = op ?? (mod ? 'sum' : 'avg');
    let modifier = mod;
    const matchers = [...sel.matchers];
    if (this.opts.scraped) {
      const histogram = /^(.+)_(count|sum|bucket)$/.exec(name);
      if (histogram) {
        name = histogram[1]!;
        if (histogram[2] === 'bucket') throw unsupported('it reads histogram buckets, which Opsvorn stores as a distribution');
        if (space !== 'sum') throw unsupported(`it takes the ${space} of ${sel.name}, which is part of a distribution`);
        space = histogram[2] === 'count' ? 'count' : 'sum';
      } else if (matchers.some((m) => m.label === 'quantile')) name = `${name}.quantile`;
    }
    const filter = matchers.flatMap((m) => matcherTerms(m, this.opts.todos)).join(', ') || '*';
    const group = [...new Set(by)];
    const text = `${space}:${metricName(name)}{${filter}}${group.length ? ` by {${group.join(',')}}` : ''}${modifier ? `.${modifier}()` : ''}`;
    return this.shift({ text, prec: 3 }, sel.offset);
  }

  private shift(piece: Piece, offset: number | undefined): Piece {
    if (!offset) return piece;
    return { ...piece, text: `timeshift(${piece.text}, '${offset > 0 ? '-' : ''}${durationText(Math.abs(offset))}')`, prec: 3 };
  }

  private scale(piece: Piece, factor: number): Piece {
    if (piece.value !== undefined) return { ...piece, value: piece.value * factor, text: numText(piece.value * factor) };
    return { ...piece, text: `${numText(factor)} * ${piece.prec === 1 ? `(${piece.text})` : piece.text}`, prec: 2 };
  }

  private wrapCall(fn: string, piece: Piece, params: string[] = []): Piece {
    return { ...piece, text: `${fn}(${[piece.text, ...params].join(', ')})`, prec: 3, value: undefined };
  }

  /** Applies the range of a function: as a rolling window in a chart, or as what the monitor looks at. */
  private over(piece: Piece, range: number, reduce: Reduce): Piece {
    if (range === RANGE_SECONDS) return { ...piece, reduce };
    if (this.opts.monitor && !this.explicitWindows) return { ...piece, window: range, reduce };
    const fill = reduce === 'last' ? { ...piece, text: `${piece.text}.fill(last, ${Math.max(1, Math.round(range))})`, prec: 3 as const } : this.wrapCall('moving_rollup', piece, [`'${durationText(range)}'`, `'${reduce}'`]);
    return this.opts.monitor ? { ...fill, window: Math.max(range, piece.window ?? 0), reduce: 'last' } : { ...fill, reduce: 'last' };
  }

  private ranged(node: Node | undefined): Selector {
    if (node?.t === 'sel' && node.range !== undefined) return node;
    throw unsupported('it takes the rate of a calculated series');
  }

  private call(node: Extract<Node, { t: 'call' }>, op: Space | null, by: string[]): Piece {
    const { fn, args } = node;
    const arg = args[0];
    const passThrough = () => {
      if (!arg) throw unsupported(`${fn}() isn't supported`);
      return this.go(arg, op, by);
    };
    if (TIME_REDUCERS[fn] || (fn === 'quantile_over_time' && constant(args[0]!) === 0.5)) {
      const source = fn === 'quantile_over_time' ? args[1] : arg;
      const reduce = TIME_REDUCERS[fn];
      if (source?.t === 'sel' && source.range !== undefined) {
        const { range, ...sel } = source;
        const piece = this.leaf(sel, op, by, '');
        if (!reduce) return range === RANGE_SECONDS ? { ...piece, reduce: 'avg' } : this.wrapCall('moving_rollup', piece, [`'${durationText(range!)}'`, "'median'"]);
        return this.over(piece, range!, reduce);
      }
      if (source?.t === 'sub' && source.range !== undefined && reduce) return this.shift(this.over(this.go(source.arg, op, by), source.range, reduce), source.offset);
      throw unsupported(`${fn}() has no range`);
    }
    switch (fn) {
      case 'rate':
      case 'irate': {
        const sel = this.ranged(arg);
        const piece = this.leaf(sel, op, by, 'as_rate');
        if (sel.range === RANGE_SECONDS) return { ...piece, reduce: 'avg' };
        if (!this.opts.monitor) return piece;
        return this.explicitWindows ? this.over(piece, sel.range!, 'avg') : { ...piece, window: sel.range, reduce: 'avg' };
      }
      case 'increase': {
        const sel = this.ranged(arg);
        return this.over(this.leaf(sel, op, by, 'as_count'), sel.range!, 'sum');
      }
      case 'delta': {
        const { range, ...sel } = this.ranged(arg);
        const piece = this.leaf(sel, op, by, '');
        if (range === RANGE_SECONDS) throw unsupported('it compares the start of the range with its end');
        const text = `${piece.text} - timeshift(${piece.text}, '-${durationText(range!)}')`;
        return { text, prec: 1, window: this.opts.monitor ? Math.max(300, range! / 4) : undefined, reduce: 'last' };
      }
      case 'idelta':
        return this.wrapCall('diff', this.leaf({ ...this.ranged(arg), range: undefined }, op, by, ''));
      case 'deriv': {
        const { range, ...sel } = this.ranged(arg);
        return this.over(this.wrapCall('derivative', this.leaf(sel, op, by, '')), range!, 'avg');
      }
      case 'predict_linear': {
        const { range, ...sel } = this.ranged(arg);
        const horizon = args[1] ? constant(args[1]) : null;
        if (horizon === null) throw unsupported('predict_linear() has no fixed horizon');
        const piece = this.leaf(sel, op, by, '');
        if (this.opts.monitor) return { ...piece, forecast: { lookbackSeconds: range!, horizonSeconds: horizon } };
        return this.wrapCall('forecast', piece, ["'linear'"]);
      }
      case 'histogram_quantile':
        return this.quantile(args, op, by);
      case 'abs':
      case 'sqrt':
      case 'log2':
      case 'log10':
        return op ? this.apart(node, op, by) : this.wrapCall(fn, passThrough());
      case 'ln':
        return op ? this.apart(node, op, by) : this.scale(this.wrapCall('log10', passThrough()), Math.LN10);
      case 'clamp_min':
      case 'clamp_max': {
        const limit = args[1] ? constant(args[1]) : null;
        if (limit === null) throw unsupported(`${fn}() has a limit that changes over time`);
        if (op === 'sum') this.todo(`${fn}() limits the total instead of each series`);
        return this.wrapCall(fn, passThrough(), [numText(limit)]);
      }
      case 'clamp': {
        const [lo, hi] = [args[1], args[2]].map((a) => (a ? constant(a) : null));
        if (lo === null || hi === null || lo === undefined || hi === undefined) throw unsupported('clamp() has limits that change over time');
        if (op === 'sum') this.todo('clamp() limits the total instead of each series');
        return this.wrapCall('clamp_max', this.wrapCall('clamp_min', passThrough(), [numText(lo)]), [numText(hi)]);
      }
      case 'ceil':
      case 'floor':
      case 'round':
      case 'sort':
      case 'sort_desc':
      case 'sort_by_label':
      case 'sort_by_label_desc':
      case 'scalar':
      case 'vector':
        return passThrough();
      case 'label_replace':
      case 'label_join':
        this.todo(`${fn}() was left out: series keep their own tags`);
        return passThrough();
      case 'pi':
        return this.go({ t: 'num', v: Math.PI }, null, []);
      case 'time':
        throw unsupported('it uses the current time as a value');
      case 'absent':
      case 'absent_over_time':
        throw unsupported('it shows whether a metric is missing: use a monitor with a no-data alert');
      default:
        throw unsupported(`${fn}() has no equivalent`);
    }
  }

  private quantile(args: Node[], op: Space | null, by: string[]): Piece {
    const q = args[0] ? constant(args[0]) : null;
    let inner = args[1];
    if (q === null || !inner || q < 0 || q > 1) throw unsupported('histogram_quantile() needs a fixed quantile between 0 and 1');
    if (op) return this.apart({ t: 'call', fn: 'histogram_quantile', args }, op, by);
    while (inner.t === 'agg' && inner.arg.t === 'agg') inner = { ...inner, arg: inner.arg.arg };
    const buckets: Selector[] = [];
    walk(inner, (n) => n.t === 'sel' && buckets.push(n));
    const sel = buckets[0];
    if (buckets.length !== 1 || !sel) throw unsupported('histogram_quantile() reads more than one metric');
    const group = inner.t === 'agg' ? (inner.by ?? this.except(inner.arg, inner.without)) : by;
    const tags = group.filter((k) => k !== 'le');
    const whole = sel.range === undefined || sel.range === RANGE_SECONDS;
    const window = whole ? { reduce: 'avg' as const } : this.opts.monitor ? { window: sel.range, reduce: 'avg' as const } : {};
    const matchers = sel.matchers.filter((m) => m.label !== 'le');
    if (this.opts.scraped || !/_bucket$/.test(sel.name)) {
      const p = [50, 75, 90, 95, 99, 99.9].find((x) => Math.abs(x / 100 - q) < 1e-9);
      if (!this.opts.scraped) throw unsupported('it reads a native histogram');
      if (!p) throw unsupported(`Opsvorn has no p${numText(q * 100)} for distributions`);
      return { ...this.leaf({ ...sel, matchers, name: sel.name.replace(/_bucket$/, ''), range: undefined }, `p${p}`, tags, ''), ...window };
    }
    const piece = this.leaf({ ...sel, matchers, range: undefined }, 'sum', ['le', ...tags], 'as_rate');
    return { ...this.wrapCall('histogram_quantile', piece, [numText(q)]), ...window };
  }

  /** Tags for `without (…)`: PromQL keeps every other label, which only the data knows. */
  private except(arg: Node, without: string[] | undefined): string[] {
    if (!without) return [];
    const by = plainTags(arg, this.opts.hints).filter((k) => !without.includes(k));
    this.todo(`Grouped by ${by.join(', ') || 'nothing'}: the query grouped by every label except ${without.join(', ')}`);
    return by;
  }

  private aggregation(node: Extract<Node, { t: 'agg' }>, by: string[]): Piece {
    const { op, arg } = node;
    const group = node.by ?? this.except(arg, node.without);
    if (op === 'topk' || op === 'bottomk' || op === 'approx_topk') {
      const n = node.param ? constant(node.param) : null;
      if (!n || n < 1) throw unsupported(`${op}() needs a fixed number of series`);
      const piece = this.go(arg, null, by);
      return this.wrapCall(op === 'bottomk' ? 'bottom' : 'top', piece, [String(Math.min(100, Math.round(n)))]);
    }
    if (op === 'group') throw unsupported('group() returns 1 for every group');
    if (!['sum', 'avg', 'min', 'max', 'count'].includes(op)) throw unsupported(`${op}() over series has no equivalent`);
    return this.go(arg, op as Space, group);
  }

  private combine(piece: Piece, op: Space, by: string[]): Piece {
    return this.wrapCall('combine', piece, [`'${op}'`, ...(by.length ? [`'${by.join(',')}'`] : [])]);
  }

  /** An aggregation over a calculation that has to be done on each series first. */
  private apart(node: Node, op: Space, by: string[]): Piece {
    const fixed = grouping(node);
    if (fixed) {
      const same = fixed.length === by.length && fixed.every((k) => by.includes(k));
      return same && op !== 'count' ? this.go(node, null, by) : this.combine(this.go(node, null, by), op, by);
    }
    // Plain selectors: which labels tell their series apart is a guess, and a wrong one changes a sum.
    if (op === 'sum' && this.opts.monitor) throw unsupported('it adds up a calculation on each series');
    const tags = [...new Set([...by, ...plainTags(node, undefined)])];
    this.todo(`Calculated for each ${tags.join(', ')}${op === 'sum' ? ' and added up' : ''}: the query did so for every series`);
    return this.combine(this.go(node, null, tags), op, by);
  }

  /** An aggregation of an aggregation: done in one step where that gives the same result. */
  private nested(node: Extract<Node, { t: 'agg' }>, op: Space, by: string[]): Piece {
    if (op === node.op && (op === 'sum' || op === 'min' || op === 'max')) return this.go(node.arg, op, by);
    if (op === 'sum' && node.op === 'count') return this.go(node.arg, 'count', by);
    const ranked = node.op === 'topk' || node.op === 'bottomk';
    const inner = ranked ? (grouping(node) ?? [...new Set([...by, ...plainTags(node.arg, undefined)])]) : (node.by ?? this.except(node.arg, node.without));
    const piece = this.aggregation(ranked ? node : { ...node, by: inner, without: undefined }, inner);
    if (op === 'count' && by.length === 0) return this.wrapCall('count_not_null', piece);
    const same = !ranked && inner.length === by.length && inner.every((k) => by.includes(k));
    return same && op !== 'count' ? piece : this.combine(piece, op, by);
  }

  /** An aggregation over arithmetic: what can be done on the totals instead is, the rest is refused. */
  private aggregatedBinary(node: Extract<Node, { t: 'bin' }>, op: Space, by: string[]): Piece {
    const { left, right } = node;
    const l = constant(left);
    const r = constant(right);
    const flipped = op === 'min' ? 'max' : op === 'max' ? 'min' : op;
    const linear = op === 'sum' || op === 'avg';
    const join = (a: Piece, b: Piece): Piece => this.arithmetic(node.op, a, b);
    const number = (v: number) => this.go({ t: 'num', v }, null, []);
    if (node.op === 'or') return this.binary({ ...node, left: { t: 'agg', op, by, arg: left } }, by);
    if (node.op === 'and' || node.op === 'unless') {
      this.todo(`The condition after "${node.op}" was left out`);
      return this.go(left, op, by);
    }
    if (COMPARISONS.has(node.op)) return this.counted(node, op, by);
    if (op === 'count') return this.go(l === null ? left : right, 'count', by);
    if (node.op === '*' || node.op === '/') {
      if (r !== null) return join(this.go(left, r < 0 ? flipped : op, by), number(r));
      if (l !== null && node.op === '*') return join(number(l), this.go(right, l < 0 ? flipped : op, by));
      if (isInfo(right) || isInfo(left)) return this.go(this.withoutInfo(node), op, by);
      if (node.op === '/' && op === 'avg' && !grouping(node)) {
        this.todo('Divides the totals instead of averaging the ratio of each series');
        return join(this.go(left, 'sum', by), this.go(right, 'sum', by));
      }
    }
    if (node.op === '+' || node.op === '-') {
      if (l === null && r === null && linear) return join(this.go(left, op, by), this.go(right, op, by));
      if (r !== null && op !== 'sum') return join(this.go(left, op, by), number(r));
      if (l !== null && op !== 'sum') return join(number(l), this.go(right, node.op === '-' ? flipped : op, by));
    }
    return this.apart(node, op, by);
  }

  /** sum(x > 0), count(x == 1) and the like: aggregations over the series that meet a condition. */
  private counted(node: Extract<Node, { t: 'bin' }>, op: Space, by: string[]): Piece {
    const n = constant(node.right);
    if (n === null || node.bool) throw unsupported('it compares series and returns 0 or 1');
    const zero = n === 0 && (node.op === '>' || node.op === '!=');
    if (zero && (op === 'sum' || op === 'max')) return this.go(node.left, op, by);
    if (n === 1 && node.op === '==' && (op === 'sum' || op === 'count')) return this.go(node.left, 'sum', by);
    if (op !== 'count') return this.apart(node, op, by);
    // For metrics that are 0 or 1, the sum is the number of ones.
    if (n === 0 && node.op === '==') return this.arithmetic('-', this.go(node.left, 'count', by), this.go(node.left, 'sum', by));
    const each = this.go(node.left, null, grouping(node.left) ?? [...new Set([...by, ...plainTags(node.left, undefined)])]);
    if (zero && !by.length) return this.wrapCall('count_nonzero', each);
    if (node.op === '==' || node.op === '!=') throw unsupported(`it counts the series that ${node.op === '==' ? 'equal' : 'differ from'} ${n}`);
    // cutoff_min keeps the limit itself, so "above zero" is above a very small number.
    const met = this.wrapCall(node.op.startsWith('>') ? 'cutoff_min' : 'cutoff_max', each, [numText(zero ? 1e-6 : n)]);
    return by.length ? this.combine(met, 'count', by) : this.wrapCall('count_not_null', met);
  }

  private withoutInfo(node: Extract<Node, { t: 'bin' }>): Node {
    const info = isInfo(node.right) ? node.right : node.left;
    let name = '';
    walk(info, (n) => {
      if (n.t === 'sel' && !name) name = n.name;
    });
    this.todo(`The labels joined from ${name} are missing: add them as tags where the metric is collected`);
    return info === node.right ? node.left : node.right;
  }

  private binary(node: Extract<Node, { t: 'bin' }>, by: string[]): Piece {
    const { left, right, op } = node;
    if (op === 'or') {
      const fallback = constant(right);
      const piece = this.go(left, null, by);
      if (fallback === 0 || isZero(right)) return this.wrapCall('default_zero', piece);
      this.todo('The alternative after "or" was left out');
      return piece;
    }
    if (op === 'and' || op === 'unless') {
      this.todo(`The condition after "${op}" was left out`);
      return this.go(left, null, by);
    }
    if (COMPARISONS.has(op)) {
      const n = constant(right);
      const flip = constant(left);
      if (node.bool || (n === null && flip === null)) throw unsupported('it compares series and returns 0 or 1');
      const piece = this.go(n === null ? right : left, null, by);
      const value = n ?? flip!;
      if (op === '==' || op === '!=') {
        this.todo(`The filter ${op} ${numText(value)} was left out`);
        return piece;
      }
      const lower = (op === '>' || op === '>=') === (n !== null);
      return this.wrapCall(lower ? 'cutoff_min' : 'cutoff_max', piece, [numText(value)]);
    }
    if (!['+', '-', '*', '/'].includes(op)) throw unsupported(`the operator ${op} has no equivalent`);
    if (left.t === 'call' && left.fn === 'time' && op === '-') return this.age(right, by);
    if (right.t === 'call' && right.fn === 'time' && op === '-') return this.scale(this.age(left, by), -1);
    if (op === '*' && constant(left) === null && constant(right) === null && (isInfo(right) || isInfo(left))) return this.go(this.withoutInfo(node), null, by);
    const fixed = grouping(left) ?? grouping(right);
    const plain = node.on?.length ? [...new Set([...by, ...node.on])] : fixed?.length ? fixed : by;
    const side = (n: Node) => this.go(n, null, node.on?.length && grouping(n === left ? right : left) === undefined && n === right ? node.on : plain);
    return this.arithmetic(op, side(left), side(right));
  }

  private age(node: Node, by: string[]): Piece {
    const piece = this.go(node, null, by);
    return this.wrapCall('age', piece);
  }

  private arithmetic(op: string, a: Piece, b: Piece): Piece {
    const prec = op === '+' || op === '-' ? 1 : 2;
    if (a.value !== undefined && b.value !== undefined) {
      const v = constant({ t: 'bin', op, bool: false, left: { t: 'num', v: a.value }, right: { t: 'num', v: b.value } })!;
      return { text: numText(v), prec: v < 0 ? 1 : 3, value: v };
    }
    const wrap = (p: Piece, min: number) => (p.prec < min ? `(${p.text})` : p.text);
    const series = [a, b].filter((p) => p.value === undefined);
    const windows = series.map((p) => p.window ?? 0);
    const reduces = new Set(series.map((p) => p.reduce).filter(Boolean));
    // A ratio of counts is the ratio of rates, which is averaged rather than added up.
    const ratio = series.length === 2 && prec === 2;
    const reduce = reduces.size === 1 ? [...reduces][0] : reduces.size ? 'avg' : undefined;
    return {
      text: `${wrap(a, prec)} ${op} ${wrap(b, op === '-' || op === '/' ? prec + 1 : prec)}`,
      prec,
      window: Math.max(...windows) || undefined,
      reduce: ratio && reduce === 'sum' ? 'avg' : reduce,
      forecast: series.find((p) => p.forecast)?.forecast,
    };
  }
}

/** `vector(0)`, `0 * x` and the like. */
const isZero = (node: Node): boolean => {
  if (constant(node) === 0) return true;
  return node.t === 'bin' && node.op === '*' && (constant(node.left) === 0 || constant(node.right) === 0);
};

/** What an expression is grouped by when an aggregation says so; undefined for plain selectors and numbers. */
function grouping(node: Node): string[] | undefined {
  switch (node.t) {
    case 'agg':
      return node.op === 'topk' || node.op === 'bottomk' ? grouping(node.arg) : (node.by ?? (node.without ? undefined : []));
    case 'call':
      return node.args.map(grouping).find((g) => g !== undefined)?.filter((k) => k !== 'le');
    case 'neg':
    case 'sub':
      return grouping(node.arg);
    case 'bin':
      return grouping(node.left) ?? grouping(node.right);
    default:
      return undefined;
  }
}

/** Tags that tell the series of plain selectors apart: the ones filtered to several values, else the instance. */
export function plainTags(node: Node, hints: string[] | undefined): string[] {
  if (hints?.length) return hints.filter((k) => k !== '__name__').slice(0, 8);
  const tags: string[] = [];
  let selectors = 0;
  walk(node, (n) => {
    if (n.t !== 'sel') return;
    selectors++;
    for (const m of n.matchers) {
      const several = (m.op === '=~' && m.value !== '.*') || (m.op === '=' && hasVariable(m.value)) || (m.op === '!=' && m.value !== '');
      if (several && m.label !== 'le' && !tags.includes(m.label)) tags.push(m.label);
    }
  });
  return tags.length ? tags.slice(0, 4) : selectors ? ['instance'] : [];
}

export function translateNode(node: Node, opts: TranslateOptions): Translated {
  const by = opts.single ? [] : plainTags(node, opts.hints);
  const { text, window, reduce, forecast, value } = new Translator(node, opts).go(node, null, by);
  if (value !== undefined) throw unsupported('it is a fixed number');
  return { text, window, reduce, forecast };
}

export function translatePromQL(text: string, opts: TranslateOptions): Translated {
  return translateNode(parsePromQL(text), opts);
}

/** The expressions on either side of a top-level `or`, which are shown as separate queries. */
export function alternatives(node: Node): Node[] {
  if (node.t === 'bin' && node.op === 'or' && constant(node.right) === null && !isZero(node.right)) return [...alternatives(node.left), ...alternatives(node.right)];
  return [node];
}

// ---------------------------------------------------------------- alert conditions

export interface Condition {
  query: string;
  comparator: '>' | '>=' | '<' | '<=';
  threshold: number;
  window: number;
  aggregation: Reduce;
  forecast?: Translated['forecast'];
  /** The alert is about the metric being missing. */
  absent?: boolean;
}

const FLIP: Record<string, string> = { '>': '<', '<': '>', '>=': '<=', '<=': '>=', '==': '==', '!=': '!=' };
const MAX_WINDOW = 2 * 86_400;

/** What a monitor has to check for a PromQL alert that must hold for `forSeconds`. */
export function promConditions(node: Node, forSeconds: number, opts: TranslateOptions): Condition[] {
  if (node.t === 'bin' && node.op === 'or') return [...promConditions(node.left, forSeconds, opts), ...promConditions(node.right, forSeconds, opts)];
  if (node.t === 'bin' && (node.op === 'and' || node.op === 'unless')) {
    const main = isCondition(node.left) || !isCondition(node.right) || node.op === 'unless' ? node.left : node.right;
    opts.todos.add(`The alert also required another condition ("${node.op}"): combine two monitors with a composite monitor if it matters`);
    return promConditions(main, forSeconds, opts);
  }
  const missing = absence(node);
  if (missing) {
    const { text } = translateNode(missing.t === 'sel' ? { ...missing, range: undefined } : missing, { ...opts, single: true });
    return [{ query: `count_not_null(${text})`, comparator: '<', threshold: 1, window: Math.max(300, Math.min(forSeconds, MAX_WINDOW)), aggregation: 'last', absent: true }];
  }
  if (node.t !== 'bin' || !COMPARISONS.has(node.op)) throw unsupported('it fires whenever the query returns anything, without comparing it with a threshold');
  if (node.bool) throw unsupported('it compares series and returns 0 or 1');
  let { left, right, op } = { left: node.left, right: node.right, op: node.op };
  if (constant(left) !== null && constant(right) === null) [left, right, op] = [right, left, FLIP[op]!];
  let threshold = constant(right);
  if (threshold === null) {
    left = { t: 'bin', op: '-', bool: false, on: node.on, left, right };
    threshold = 0;
  }
  if (!Number.isFinite(threshold)) throw unsupported('its threshold is infinite');
  const piece = translateNode(left, { ...opts, monitor: true });
  let comparator = op as Condition['comparator'];
  let query = piece.text;
  if (op === '==' || op === '!=') {
    if (threshold !== 0) query = `abs(${query} - ${numText(threshold)})`.replace('- -', '+ ');
    comparator = op === '==' ? '<=' : '>';
    threshold = 0;
  }
  const above = comparator === '>' || comparator === '>=';
  let window = piece.window;
  let aggregation = piece.reduce;
  if (window === undefined) {
    window = forSeconds >= 60 ? forSeconds : 300;
    aggregation = forSeconds >= 60 ? (above ? 'min' : 'max') : 'last';
  } else if (aggregation === 'avg' && forSeconds > window) window = forSeconds;
  if (window > MAX_WINDOW) opts.todos.add(`The alert looked back ${durationText(window)}; monitors look back 2 days at most`);
  return [{ query, comparator, threshold, window: Math.round(Math.min(MAX_WINDOW, Math.max(60, window))), aggregation: aggregation ?? 'avg', forecast: piece.forecast }];
}

const isCondition = (node: Node): boolean => absence(node) !== null || (node.t === 'bin' && (COMPARISONS.has(node.op) || ((node.op === 'and' || node.op === 'or') && isCondition(node.left))));

function absence(node: Node): Node | null {
  if (node.t === 'call' && (node.fn === 'absent' || node.fn === 'absent_over_time') && node.args[0]) return node.args[0];
  if (node.t === 'bin' && node.op === '==' && constant(node.right) === 1) return absence(node.left);
  return null;
}
