// The metric query language shared by the server evaluator, the explorer UI and query monitors.
//
//   avg:system.cpu.user{env:prod, !host:db-*} by {host}.rollup(max, 60)
//   sum:http.server.requests{service IN (web, api)}.as_rate()
//   top(avg:system.load.1{*} by {host}, 5, 'max')
//   (a / b) * 100                      (formulas over named queries)
//
// parseMetricExpression() turns text into an AST (errors carry a character position);
// formatMetricExpr() prints an AST back in canonical form. builderFromExpr()/exprFromBuilder()
// convert between the AST and the flat state edited by the explorer's query builder.

export const BASIC_AGGREGATORS = ['avg', 'sum', 'min', 'max', 'count'] as const;
export type BasicAggregator = (typeof BASIC_AGGREGATORS)[number];
/** Space aggregator: avg/sum/min/max/count, or a percentile such as "p99" or "p99.9" (distributions). */
export type SpaceAggregator = BasicAggregator | `p${number}`;
export const PERCENTILE_AGGREGATORS = ['p50', 'p75', 'p90', 'p95', 'p99'] as const;

export const TIME_AGGREGATORS = ['avg', 'sum', 'min', 'max', 'count', 'last'] as const;
export type TimeAggregator = (typeof TIME_AGGREGATORS)[number];

export const FILL_MODES = ['null', 'zero', 'last', 'linear'] as const;
export type FillMode = (typeof FILL_MODES)[number];

export const RANK_REDUCERS = ['mean', 'max', 'min', 'last', 'area', 'norm'] as const;
export type RankReducer = (typeof RANK_REDUCERS)[number];

export const MAX_EXPRESSION_LENGTH = 4000;
const MAX_DEPTH = 32;
const MAX_NODES = 300;
/** Longest rollup / fill window or time shift accepted, in seconds (400 days). */
export const MAX_WINDOW_SECONDS = 400 * 86_400;

/**
 * Tag filter inside `{…}`. A `tag` value may contain `*` / `?` globs; a null value means "has the
 * tag key" (also how valueless tags are matched).
 */
export type TagFilter =
  | { type: 'and'; items: TagFilter[] }
  | { type: 'or'; items: TagFilter[] }
  | { type: 'not'; item: TagFilter }
  | { type: 'tag'; key: string; value: string | null }
  | { type: 'in'; key: string; values: string[] };

export interface MetricQueryNode {
  type: 'query';
  /** null when omitted: the evaluator picks avg (sum for counts). */
  aggregator: SpaceAggregator | null;
  metric: string;
  /** null matches every series (`{*}`). */
  filter: TagFilter | null;
  by: string[];
  rollup: { method: TimeAggregator; seconds: number | null } | null;
  as: 'count' | 'rate' | null;
  fill: { mode: FillMode; limit: number | null } | null;
  start: number;
  end: number;
}

export type FunctionParamValue = number | string;

export type MetricExpr =
  | MetricQueryNode
  | { type: 'number'; value: number; start: number; end: number }
  | { type: 'ref'; name: string; start: number; end: number }
  | { type: 'neg'; arg: MetricExpr; start: number; end: number }
  | { type: 'binary'; op: '+' | '-' | '*' | '/'; left: MetricExpr; right: MetricExpr; start: number; end: number }
  | { type: 'call'; name: string; arg: MetricExpr; params: FunctionParamValue[]; start: number; end: number };

// ---------------------------------------------------------------- functions

export type MetricFunctionCategory = 'arithmetic' | 'rate' | 'exclusion' | 'interpolation' | 'smoothing' | 'rank' | 'timeshift' | 'algorithms' | 'count';

export interface MetricFunctionParam {
  name: string;
  /** duration: seconds, written as a number or a string such as '-1d', '30m', '1h'; tags: tag keys in one string, separated by commas. */
  type: 'number' | 'integer' | 'enum' | 'duration' | 'tags';
  options?: readonly string[];
  default?: FunctionParamValue;
  optional?: boolean;
  min?: number;
  max?: number;
}

export interface MetricFunctionDef {
  name: string;
  category: MetricFunctionCategory;
  description: string;
  params: readonly MetricFunctionParam[];
}

const N_PARAM: MetricFunctionParam = { name: 'n', type: 'integer', default: 10, optional: true, min: 1, max: 100 };
const BY_PARAM: MetricFunctionParam = { name: 'by', type: 'enum', options: RANK_REDUCERS, default: 'mean', optional: true };

function def(name: string, category: MetricFunctionCategory, description: string, params: MetricFunctionParam[] = []): MetricFunctionDef {
  return { name, category, description, params };
}

const FUNCTION_LIST: MetricFunctionDef[] = [
  def('abs', 'arithmetic', 'Absolute value.'),
  def('log2', 'arithmetic', 'Base-2 logarithm (no value for zero or negative points).'),
  def('log10', 'arithmetic', 'Base-10 logarithm (no value for zero or negative points).'),
  def('sqrt', 'arithmetic', 'Square root (no value for negative points).'),
  def('cumsum', 'arithmetic', 'Running total over the time range.'),
  def('integral', 'arithmetic', 'Running total of value × interval seconds (area under the curve).'),
  def('diff', 'rate', 'Difference from the previous point.'),
  def('monotonic_diff', 'rate', 'Like diff(), but a counter reset counts as the new value instead of a negative delta.'),
  def('derivative', 'rate', 'Change per second between consecutive points.'),
  def('per_second', 'rate', 'Value per second of the interval (turns counts per interval into a rate).'),
  def('per_minute', 'rate', 'Value per minute of the interval.'),
  def('per_hour', 'rate', 'Value per hour of the interval.'),
  def('clamp_min', 'exclusion', 'Raise points below a minimum to that minimum.', [{ name: 'min', type: 'number' }]),
  def('clamp_max', 'exclusion', 'Lower points above a maximum to that maximum.', [{ name: 'max', type: 'number' }]),
  def('cutoff_min', 'exclusion', 'Remove points below a threshold.', [{ name: 'threshold', type: 'number' }]),
  def('cutoff_max', 'exclusion', 'Remove points above a threshold.', [{ name: 'threshold', type: 'number' }]),
  def('default_zero', 'interpolation', 'Replace missing points with 0.'),
  def('moving_rollup', 'smoothing', 'Rolling aggregate over a trailing time window.', [
    { name: 'window', type: 'duration', min: 1, max: MAX_WINDOW_SECONDS },
    { name: 'aggregator', type: 'enum', options: ['avg', 'sum', 'min', 'max', 'count', 'median'], default: 'avg', optional: true },
  ]),
  ...[3, 5, 10, 20].map((n) => def(`ewma_${n}`, 'smoothing', `Exponentially weighted moving average with a span of ${n} points.`)),
  ...[3, 5, 7, 9].map((n) => def(`median_${n}`, 'smoothing', `Rolling median over ${n} points.`)),
  def('top', 'rank', 'Keep the N series ranking highest by a reducer over the time range.', [
    N_PARAM,
    BY_PARAM,
    { name: 'order', type: 'enum', options: ['desc', 'asc'], default: 'desc', optional: true },
  ]),
  def('bottom', 'rank', 'Keep the N series ranking lowest by a reducer over the time range.', [N_PARAM, BY_PARAM]),
  ...[5, 10, 15, 20].map((n) => def(`top${n}`, 'rank', `Keep the ${n} highest-ranked series.`, [BY_PARAM])),
  ...[5, 10, 15, 20].map((n) => def(`bottom${n}`, 'rank', `Keep the ${n} lowest-ranked series.`, [BY_PARAM])),
  def('timeshift', 'timeshift', "Show the series as it was at another time, e.g. timeshift(q, '-1d').", [
    { name: 'offset', type: 'duration', min: -MAX_WINDOW_SECONDS, max: MAX_WINDOW_SECONDS },
  ]),
  def('hour_before', 'timeshift', 'The series one hour earlier.'),
  def('day_before', 'timeshift', 'The series one day earlier.'),
  def('week_before', 'timeshift', 'The series one week earlier.'),
  def('month_before', 'timeshift', 'The series four weeks (28 days) earlier.'),
  def('anomalies', 'algorithms', 'Adds an expected band: a rolling mean ± bounds × the rolling standard deviation.', [
    { name: 'algorithm', type: 'enum', options: ['basic'], default: 'basic', optional: true },
    { name: 'bounds', type: 'number', default: 2, optional: true, min: 0.1, max: 10 },
  ]),
  def('forecast', 'algorithms', 'Projects the recent trend (a least-squares line over the newest third of the range) past its end, with a ± deviations band.', [
    { name: 'algorithm', type: 'enum', options: ['linear'], default: 'linear', optional: true },
    { name: 'deviations', type: 'number', default: 1, optional: true, min: 0, max: 10 },
  ]),
  def('outliers', 'algorithms', 'Keeps only series that stray from the rest of the group (median absolute deviation).', [
    { name: 'algorithm', type: 'enum', options: ['mad'], default: 'mad', optional: true },
    { name: 'tolerance', type: 'number', default: 3, optional: true, min: 0.1, max: 100 },
    { name: 'pct', type: 'number', default: 20, optional: true, min: 0, max: 100 },
  ]),
  def('histogram_quantile', 'algorithms', 'A quantile from the buckets of a Prometheus histogram, grouped by le, e.g. histogram_quantile(q, 0.95).', [
    { name: 'quantile', type: 'number', min: 0, max: 1 },
  ]),
  def('age', 'algorithms', 'Seconds since the Unix time that the metric reports, such as the time of the last backup. Negative for times to come.'),
  def('count_nonzero', 'count', 'Number of series with a non-zero value at each point.'),
  def('count_not_null', 'count', 'Number of series with a value at each point.'),
  def('combine', 'count', "Combines the series of an expression, into one per tag value when tags are given, e.g. combine(q, 'max', 'service').", [
    { name: 'method', type: 'enum', options: ['sum', 'avg', 'min', 'max', 'count', 'median'] },
    { name: 'tags', type: 'tags', default: '', optional: true },
  ]),
];

export const METRIC_FUNCTIONS: Readonly<Record<string, MetricFunctionDef>> = Object.fromEntries(FUNCTION_LIST.map((f) => [f.name, f]));

/** Parameter values with defaults filled in, in declaration order. */
export function functionParams(name: string, params: readonly FunctionParamValue[]): FunctionParamValue[] {
  const fn = METRIC_FUNCTIONS[name];
  if (!fn) return [...params];
  return fn.params.map((p, i) => params[i] ?? p.default ?? (p.type === 'enum' ? (p.options?.[0] ?? '') : 0));
}

// ---------------------------------------------------------------- errors

export class MetricQueryError extends Error {
  constructor(
    message: string,
    /** Character offset of the problem in the expression. */
    readonly position: number,
  ) {
    super(message);
    this.name = 'MetricQueryError';
  }
}

export type ParseResult = { ok: true; expr: MetricExpr } | { ok: false; error: string; position: number };

export interface ParseOptions {
  /** Names of queries that a formula may reference, e.g. ["a", "b"]. */
  refs?: readonly string[];
  /**
   * Formula mode: a bare word without dots, a filter or an aggregator (such as `c`) must be one of
   * `refs` instead of being read as a metric name. Metric queries stay usable (`avg:up`, `up{*}`).
   */
  formula?: boolean;
}

/** Parses a metric expression. Throws MetricQueryError. */
export function parseMetricExpression(text: string, opts: ParseOptions = {}): MetricExpr {
  if (text.length > MAX_EXPRESSION_LENGTH) throw new MetricQueryError(`Expression is too long (max ${MAX_EXPRESSION_LENGTH} characters)`, MAX_EXPRESSION_LENGTH);
  return new Parser(text, new Set(opts.refs ?? []), opts.formula ?? false).parseExpression();
}

/** Like parseMetricExpression, but returns `{ ok: false, error, position }` instead of throwing. */
export function tryParseMetricExpression(text: string, opts: ParseOptions = {}): ParseResult {
  try {
    return { ok: true, expr: parseMetricExpression(text, opts) };
  } catch (err) {
    if (err instanceof MetricQueryError) return { ok: false, error: err.message, position: err.position };
    throw err;
  }
}

/** Parses the inside of a `{…}` tag filter (e.g. "env:prod, !host:db-*"); null means every series. */
export function parseTagFilter(text: string): TagFilter | null {
  if (text.length > MAX_EXPRESSION_LENGTH) throw new MetricQueryError('Filter is too long', MAX_EXPRESSION_LENGTH);
  return new Parser(text, new Set(), false).parseStandaloneFilter();
}

export function tryParseTagFilter(text: string): { ok: true; filter: TagFilter | null } | { ok: false; error: string; position: number } {
  try {
    return { ok: true, filter: parseTagFilter(text) };
  } catch (err) {
    if (err instanceof MetricQueryError) return { ok: false, error: err.message, position: err.position };
    throw err;
  }
}

export function isPercentileAggregator(agg: string | null | undefined): agg is `p${number}` {
  return !!agg && /^p(100|\d{1,2}(\.\d{1,3})?)$/.test(agg);
}

/** The quantile (0–1) of a percentile aggregator such as "p99.9". */
export function percentileOf(agg: string): number {
  return Number(agg.slice(1)) / 100;
}

export function isSpaceAggregator(word: string): word is SpaceAggregator {
  return (BASIC_AGGREGATORS as readonly string[]).includes(word) || isPercentileAggregator(word);
}

/** Parses durations such as "90", "-1d", "30m", "1h", "1w" (seconds when unitless). Returns seconds. */
export function parseDurationSeconds(text: string): number | null {
  const m = /^\s*([+-]?)(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|d|w|mo)?\s*$/i.exec(text);
  if (!m) return null;
  const unit = (m[3] ?? 's').toLowerCase();
  const mult = { s: 1, sec: 1, m: 60, min: 60, h: 3600, d: 86_400, w: 604_800, mo: 28 * 86_400 }[unit] ?? 1;
  const v = Number(m[2]) * mult * (m[1] === '-' ? -1 : 1);
  return Number.isFinite(v) ? Math.round(v) : null;
}

/** Formats seconds compactly: 86400 → "1d", -3600 → "-1h", 90 → "90s". */
export function formatDurationSeconds(seconds: number): string {
  const sign = seconds < 0 ? '-' : '';
  const s = Math.abs(seconds);
  for (const [unit, size] of [
    ['w', 604_800],
    ['d', 86_400],
    ['h', 3600],
    ['m', 60],
  ] as const) {
    if (s >= size && s % size === 0) return `${sign}${s / size}${unit}`;
  }
  return `${sign}${s}s`;
}

// ---------------------------------------------------------------- parser

const WORD_START = /[A-Za-z_]/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const TAG_KEY_CHAR = /[A-Za-z0-9_.\-/@]/;
const BARE_VALUE_CHAR = /[^\s,{}()"'\\]/;
const WS = /\s/;
const MODIFIERS = new Set(['rollup', 'as_count', 'as_rate', 'fill']);

class Parser {
  private pos = 0;
  private depth = 0;
  private nodes = 0;

  constructor(
    private readonly src: string,
    private readonly refs: Set<string>,
    private readonly formula: boolean,
  ) {}

  parseExpression(): MetricExpr {
    this.ws();
    if (this.pos >= this.src.length) throw this.err('Expected a metric query, e.g. avg:system.cpu.user{*}');
    const expr = this.additive();
    this.ws();
    if (this.pos < this.src.length) throw this.err(`Unexpected "${this.src[this.pos]}"`);
    return expr;
  }

  parseStandaloneFilter(): TagFilter | null {
    this.ws();
    if (this.pos >= this.src.length) return null;
    const f = this.filterOr();
    this.ws();
    if (this.pos < this.src.length) throw this.err(`Unexpected "${this.src[this.pos]}" in tag filter`);
    return simplifyFilter(f);
  }

  // -------------------------------------------------------------- expressions

  private additive(): MetricExpr {
    let left = this.multiplicative();
    for (;;) {
      this.ws();
      const c = this.src[this.pos];
      if (c !== '+' && c !== '-') return left;
      this.pos++;
      const right = this.multiplicative();
      left = this.node({ type: 'binary', op: c, left, right, start: left.start, end: right.end });
    }
  }

  private multiplicative(): MetricExpr {
    let left = this.unary();
    for (;;) {
      this.ws();
      const c = this.src[this.pos];
      if (c !== '*' && c !== '/') return left;
      this.pos++;
      const right = this.unary();
      left = this.node({ type: 'binary', op: c, left, right, start: left.start, end: right.end });
    }
  }

  private unary(): MetricExpr {
    this.ws();
    const start = this.pos;
    const c = this.src[this.pos];
    if (c === '-' || c === '+') {
      this.pos++;
      this.enter();
      const arg = this.unary();
      this.leave();
      if (c === '+') return arg;
      if (arg.type === 'number') return { ...arg, value: -arg.value, start };
      return this.node({ type: 'neg', arg, start, end: arg.end });
    }
    return this.primary();
  }

  private primary(): MetricExpr {
    this.ws();
    const start = this.pos;
    const c = this.src[this.pos];
    if (c === undefined) throw this.err('Unexpected end of expression');
    if (c === '(') {
      this.pos++;
      this.enter();
      const inner = this.additive();
      this.ws();
      this.expect(')', 'Expected ")"');
      this.leave();
      return inner;
    }
    if (/[0-9.]/.test(c)) {
      const value = this.number();
      return this.node({ type: 'number', value, start, end: this.pos });
    }
    if (WORD_START.test(c)) return this.identifierLed();
    if (c === ')') throw this.err('Unexpected ")"');
    throw this.err(`Unexpected "${c}"`);
  }

  private identifierLed(): MetricExpr {
    const start = this.pos;
    let word = this.word();
    const decimal = /^\.\d{1,3}:/.exec(this.src.slice(this.pos));
    if (decimal && /^p\d{1,2}$/.test(word)) {
      // percentile with decimals, e.g. p99.9:
      word += decimal[0].slice(0, -1);
      this.pos += decimal[0].length - 1;
    }
    const next = this.src[this.pos];
    if (next === ':') {
      if (!isSpaceAggregator(word)) {
        throw this.err(`Unknown aggregator "${word}" (use avg, sum, min, max, count or a percentile such as p95)`, start);
      }
      this.pos++;
      return this.metricQuery(start, word);
    }
    const afterWord = this.pos;
    this.ws();
    if (this.src[this.pos] === '(') {
      if (METRIC_FUNCTIONS[word]) return this.call(start, word);
      throw this.err(`Unknown function "${word}"`, start);
    }
    this.pos = afterWord;
    if (this.refs.has(word) && next !== '.' && next !== '{') return this.node({ type: 'ref', name: word, start, end: this.pos });
    if (this.formula && next !== '.' && this.src[this.pos] !== '{' && this.src.slice(this.pos).trimStart()[0] !== '{') {
      const known = [...this.refs];
      throw this.err(`Unknown query "${word}"${known.length ? ` (this formula can use ${known.join(', ')})` : ''}`, start);
    }
    this.pos = start;
    return this.metricQuery(start, null);
  }

  private metricQuery(start: number, aggregator: SpaceAggregator | null): MetricQueryNode {
    const nameStart = this.pos;
    if (!/[A-Za-z]/.test(this.src[this.pos] ?? '')) throw this.err('Expected a metric name (it must start with a letter)');
    let name = this.word();
    while (this.src[this.pos] === '.' && WORD_CHAR.test(this.src[this.pos + 1] ?? '')) {
      let j = this.pos + 1;
      while (j < this.src.length && WORD_CHAR.test(this.src[j]!)) j++;
      let k = j;
      while (k < this.src.length && WS.test(this.src[k]!)) k++;
      if (this.src[k] === '(') break; // a modifier such as .as_count()
      name += this.src.slice(this.pos, j);
      this.pos = j;
    }
    if (name.length > 200) throw this.err('Metric name is too long (max 200 characters)', nameStart);
    const q: MetricQueryNode = { type: 'query', aggregator, metric: name, filter: null, by: [], rollup: null, as: null, fill: null, start, end: this.pos };
    this.node(q);
    const save = this.pos;
    this.ws();
    if (this.src[this.pos] === '{') q.filter = this.filterBlock();
    else this.pos = save;
    this.modifiers(q);
    const beforeBy = this.pos;
    this.ws();
    if (this.keyword('by')) {
      const byPos = this.pos;
      this.pos += 2;
      this.ws();
      if (this.src[this.pos] !== '{') throw this.err('Expected "{" after "by", e.g. by {host}');
      q.by = this.groupBlock(byPos);
      this.modifiers(q);
    } else {
      this.pos = beforeBy;
    }
    q.end = this.pos;
    return q;
  }

  private modifiers(q: MetricQueryNode) {
    while (this.src[this.pos] === '.' && WORD_START.test(this.src[this.pos + 1] ?? '')) {
      const mStart = this.pos;
      this.pos++;
      const word = this.word();
      if (!MODIFIERS.has(word)) throw this.err(`Unknown modifier ".${word}()" (use .rollup(), .as_count(), .as_rate() or .fill())`, mStart);
      this.ws();
      this.expect('(', `Expected "(" after .${word}`);
      this.ws();
      if (word === 'as_count' || word === 'as_rate') {
        if (q.as) throw this.err('Use only one of .as_count() and .as_rate()', mStart);
        q.as = word === 'as_count' ? 'count' : 'rate';
      } else if (word === 'rollup') {
        if (q.rollup) throw this.err('Duplicate .rollup()', mStart);
        const mPos = this.pos;
        const method = this.enumWord();
        if (!(TIME_AGGREGATORS as readonly string[]).includes(method)) {
          throw this.err(`Unknown rollup method "${method}" (use ${TIME_AGGREGATORS.join(', ')})`, mPos);
        }
        let seconds: number | null = null;
        this.ws();
        if (this.src[this.pos] === ',') {
          this.pos++;
          this.ws();
          seconds = this.durationParam(1, MAX_WINDOW_SECONDS, 'Rollup interval');
        }
        q.rollup = { method: method as TimeAggregator, seconds };
      } else {
        if (q.fill) throw this.err('Duplicate .fill()', mStart);
        const mPos = this.pos;
        let mode = this.enumWord();
        if (mode === 'none') mode = 'null';
        if (!(FILL_MODES as readonly string[]).includes(mode)) throw this.err(`Unknown fill mode "${mode}" (use null, zero, last or linear)`, mPos);
        let limit: number | null = null;
        this.ws();
        if (this.src[this.pos] === ',') {
          this.pos++;
          this.ws();
          limit = this.durationParam(1, MAX_WINDOW_SECONDS, 'Fill limit');
        }
        q.fill = { mode: mode as FillMode, limit };
      }
      this.ws();
      this.expect(')', 'Expected ")"');
    }
  }

  private call(start: number, name: string): MetricExpr {
    const fn = METRIC_FUNCTIONS[name]!;
    this.pos++; // (
    this.enter();
    this.ws();
    if (this.src[this.pos] === ')') throw this.err(`${name}() expects a metric query as its first argument`);
    const arg = this.additive();
    const params: FunctionParamValue[] = [];
    for (;;) {
      this.ws();
      if (this.src[this.pos] === ')') {
        this.pos++;
        break;
      }
      if (this.src[this.pos] !== ',') throw this.err(this.pos >= this.src.length ? `Expected ")" to close ${name}(` : 'Expected "," or ")"');
      this.pos++;
      this.ws();
      const spec = fn.params[params.length];
      if (!spec) {
        throw this.err(fn.params.length ? `${name}() takes at most ${fn.params.length + 1} arguments` : `${name}() takes a single argument`);
      }
      params.push(this.param(spec, name));
    }
    const required = fn.params.filter((p) => !p.optional).length;
    if (params.length < required) {
      const missing = fn.params[params.length]!;
      throw this.err(`${name}() is missing its "${missing.name}" argument`, start);
    }
    this.leave();
    return this.node({ type: 'call', name, arg, params, start, end: this.pos });
  }

  private param(spec: MetricFunctionParam, fnName: string): FunctionParamValue {
    const at = this.pos;
    if (spec.type === 'enum') {
      const v = this.enumWord();
      const lower = v.toLowerCase();
      const options = spec.options ?? [];
      const match = options.find((o) => o === lower) ?? (lower === 'l2norm' && options.includes('norm') ? 'norm' : lower === 'sum' && options.includes('area') ? 'area' : undefined);
      if (!match) throw this.err(`${fnName}(): "${v}" is not a valid ${spec.name} (use ${options.join(', ')})`, at);
      return match;
    }
    if (spec.type === 'tags') {
      if (this.src[at] !== '"' && this.src[at] !== "'") throw this.err(`${fnName}() expects ${spec.name} in quotes, such as 'service,env'`, at);
      const tags = [...new Set(this.quoted().split(',').map((t) => t.trim()).filter(Boolean))];
      const bad = tags.find((t) => [...t].some((c) => !TAG_KEY_CHAR.test(c)));
      if (bad) throw this.err(`${fnName}(): "${bad}" is not a tag`, at);
      return tags.join(',');
    }
    if (spec.type === 'duration') return this.durationParam(spec.min ?? -MAX_WINDOW_SECONDS, spec.max ?? MAX_WINDOW_SECONDS, `${fnName}() ${spec.name}`);
    let sign = 1;
    if (this.src[this.pos] === '-' || this.src[this.pos] === '+') {
      if (this.src[this.pos] === '-') sign = -1;
      this.pos++;
      this.ws();
    }
    if (!/[0-9.]/.test(this.src[this.pos] ?? '')) throw this.err(`${fnName}() expects a number for "${spec.name}"`, at);
    const v = sign * this.number();
    if (spec.type === 'integer' && !Number.isInteger(v)) throw this.err(`${fnName}() expects a whole number for "${spec.name}"`, at);
    if ((spec.min !== undefined && v < spec.min) || (spec.max !== undefined && v > spec.max)) {
      throw this.err(`${fnName}(): "${spec.name}" must be between ${spec.min ?? '-∞'} and ${spec.max ?? '∞'}`, at);
    }
    return v;
  }

  /** A duration written as a number of seconds, a bare token such as -1d, or a quoted string. */
  private durationParam(min: number, max: number, what: string): number {
    const at = this.pos;
    let text: string;
    const c = this.src[this.pos];
    if (c === '"' || c === "'") text = this.quoted();
    else {
      const m = /^[+-]?\s*\d+(?:\.\d+)?[A-Za-z]*/.exec(this.src.slice(this.pos));
      if (!m) throw this.err(`${what}: expected a duration such as 60, '5m' or '-1d'`, at);
      text = m[0].replace(/\s+/g, '');
      this.pos += m[0].length;
    }
    const seconds = parseDurationSeconds(text);
    if (seconds === null) throw this.err(`${what}: "${text}" is not a duration (try 60, '5m', '1h' or '-1d')`, at);
    if (seconds < min || seconds > max) throw this.err(`${what} must be between ${formatDurationSeconds(min)} and ${formatDurationSeconds(max)}`, at);
    return seconds;
  }

  // -------------------------------------------------------------- tag filters

  private filterBlock(): TagFilter | null {
    const open = this.pos;
    this.pos++; // {
    this.ws();
    if (this.src[this.pos] === '}') {
      this.pos++;
      return null;
    }
    const f = this.filterOr();
    this.ws();
    if (this.src[this.pos] !== '}') {
      throw this.err(this.pos >= this.src.length ? `Expected "}" to close the tag filter opened at character ${open}` : `Unexpected "${this.src[this.pos]}" in tag filter`);
    }
    this.pos++;
    return simplifyFilter(f);
  }

  private filterOr(): TagFilter {
    const items = [this.filterAnd()];
    for (;;) {
      this.ws();
      if (!this.keyword('OR')) break;
      this.pos += 2;
      items.push(this.filterAnd());
    }
    return items.length === 1 ? items[0]! : this.filterNode({ type: 'or', items });
  }

  private filterAnd(): TagFilter {
    const items = [this.filterUnary()];
    for (;;) {
      const before = this.pos;
      this.ws();
      const c = this.src[this.pos];
      if (c === ',') {
        this.pos++;
      } else if (this.keyword('AND')) {
        this.pos += 3;
      } else if (this.pos > before && c !== undefined && c !== '}' && c !== ')' && !this.keyword('OR')) {
        // whitespace between terms is an implicit AND: {env:prod host:web-1}
      } else break;
      items.push(this.filterUnary());
    }
    return items.length === 1 ? items[0]! : this.filterNode({ type: 'and', items });
  }

  private filterUnary(): TagFilter {
    this.ws();
    const c = this.src[this.pos];
    if (c === undefined || c === '}') throw this.err('Expected a tag filter such as env:prod');
    if (c === '!' || c === '-') {
      this.pos++;
      this.enter();
      const item = this.filterUnary();
      this.leave();
      return this.filterNode({ type: 'not', item });
    }
    if (this.keyword('NOT')) {
      this.pos += 3;
      this.enter();
      const item = this.filterUnary();
      this.leave();
      return this.filterNode({ type: 'not', item });
    }
    if (c === '(') {
      this.pos++;
      this.enter();
      const inner = this.filterOr();
      this.ws();
      this.expect(')', 'Expected ")" in tag filter');
      this.leave();
      return inner;
    }
    if (c === '*' && !TAG_KEY_CHAR.test(this.src[this.pos + 1] ?? '') && this.src[this.pos + 1] !== ':') {
      this.pos++;
      return { type: 'and', items: [] };
    }
    return this.filterTerm();
  }

  private filterTerm(): TagFilter {
    const start = this.pos;
    let key = '';
    while (this.pos < this.src.length && TAG_KEY_CHAR.test(this.src[this.pos]!)) key += this.src[this.pos++];
    if (!key) throw this.err(`Unexpected "${this.src[this.pos]}" in tag filter`);
    if (key.length > 200) throw this.err('Tag key is too long', start);
    if (this.src[this.pos] === ':') {
      this.pos++;
      const value = this.tagValue();
      return this.filterNode({ type: 'tag', key, value });
    }
    const save = this.pos;
    this.ws();
    if (this.keyword('IN')) {
      this.pos += 2;
      return this.filterNode({ type: 'in', key, values: this.valueList() });
    }
    if (this.keyword('NOT')) {
      const notPos = this.pos;
      this.pos += 3;
      this.ws();
      if (!this.keyword('IN')) throw this.err('Expected "IN" after "NOT", e.g. env NOT IN (dev, test)', notPos);
      this.pos += 2;
      return this.filterNode({ type: 'not', item: { type: 'in', key, values: this.valueList() } });
    }
    this.pos = save;
    return this.filterNode({ type: 'tag', key, value: null });
  }

  private tagValue(): string {
    const c = this.src[this.pos];
    if (c === '"' || c === "'") return this.quoted();
    let v = '';
    while (this.pos < this.src.length && BARE_VALUE_CHAR.test(this.src[this.pos]!)) v += this.src[this.pos++];
    if (!v) throw this.err('Expected a tag value after ":"');
    if (v.length > 500) throw this.err('Tag value is too long');
    return v;
  }

  private valueList(): string[] {
    this.ws();
    this.expect('(', 'Expected "(" with a list of values, e.g. (prod, staging)');
    const values: string[] = [];
    for (;;) {
      this.ws();
      values.push(this.tagValue());
      if (values.length > 100) throw this.err('Too many values in the list (max 100)');
      this.ws();
      if (this.src[this.pos] === ',') {
        this.pos++;
        continue;
      }
      this.expect(')', 'Expected "," or ")" in the value list');
      return values;
    }
  }

  private groupBlock(byPos: number): string[] {
    this.pos++; // {
    const keys: string[] = [];
    for (;;) {
      this.ws();
      const at = this.pos;
      let key = '';
      while (this.pos < this.src.length && TAG_KEY_CHAR.test(this.src[this.pos]!)) key += this.src[this.pos++];
      if (!key) throw this.err(keys.length ? 'Expected a tag key' : 'Expected at least one tag key to group by, e.g. by {host}', keys.length ? at : byPos);
      if (!keys.includes(key)) keys.push(key);
      if (keys.length > 10) throw this.err('Too many group-by keys (max 10)', at);
      this.ws();
      if (this.src[this.pos] === ',') {
        this.pos++;
        continue;
      }
      this.expect('}', 'Expected "," or "}" in the group-by list');
      return keys;
    }
  }

  // -------------------------------------------------------------- lexing helpers

  private ws() {
    while (this.pos < this.src.length && WS.test(this.src[this.pos]!)) this.pos++;
  }

  private word(): string {
    const start = this.pos;
    while (this.pos < this.src.length && WORD_CHAR.test(this.src[this.pos]!)) this.pos++;
    return this.src.slice(start, this.pos);
  }

  /** A bare word or a quoted string (function enum arguments such as 'mean'). */
  private enumWord(): string {
    const c = this.src[this.pos];
    if (c === '"' || c === "'") return this.quoted();
    const w = this.word();
    if (!w) throw this.err(c === undefined ? 'Unexpected end of expression' : `Unexpected "${c}"`);
    return w;
  }

  private quoted(): string {
    const quote = this.src[this.pos]!;
    const start = this.pos;
    this.pos++;
    let out = '';
    while (this.pos < this.src.length) {
      const c = this.src[this.pos]!;
      if (c === '\\' && this.pos + 1 < this.src.length) {
        out += this.src[this.pos + 1];
        this.pos += 2;
        continue;
      }
      if (c === quote) {
        this.pos++;
        return out;
      }
      out += c;
      this.pos++;
    }
    throw this.err('Unterminated string', start);
  }

  private number(): number {
    const m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(this.src.slice(this.pos));
    if (!m) throw this.err('Expected a number');
    const after = this.src[this.pos + m[0].length];
    if (after !== undefined && WORD_START.test(after)) throw this.err('Invalid number', this.pos);
    this.pos += m[0].length;
    const v = Number(m[0]);
    if (!Number.isFinite(v)) throw this.err('Number out of range', this.pos - m[0].length);
    return v;
  }

  /** True when `word` starts at the current position and ends at a word boundary. */
  private keyword(word: string): boolean {
    if (this.src.slice(this.pos, this.pos + word.length).toLowerCase() !== word.toLowerCase()) return false;
    const after = this.src[this.pos + word.length];
    return after === undefined || (after !== ':' && !TAG_KEY_CHAR.test(after));
  }

  private expect(ch: string, message: string) {
    if (this.src[this.pos] !== ch) throw this.err(message);
    this.pos++;
  }

  private enter() {
    if (++this.depth > MAX_DEPTH) throw this.err('Expression is nested too deeply');
  }

  private leave() {
    this.depth--;
  }

  private node<T extends MetricExpr>(n: T): T {
    if (++this.nodes > MAX_NODES) throw this.err('Expression is too complex');
    return n;
  }

  private filterNode<T extends TagFilter>(n: T): T {
    if (++this.nodes > MAX_NODES) throw this.err('Tag filter is too complex');
    return n;
  }

  private err(message: string, position = this.pos): MetricQueryError {
    return new MetricQueryError(message, Math.max(0, Math.min(position, this.src.length)));
  }
}

/** Flattens nested and/or, drops `*` (an empty and) and returns null for "match everything". */
function simplifyFilter(f: TagFilter): TagFilter | null {
  const walk = (n: TagFilter): TagFilter | 'all' => {
    switch (n.type) {
      case 'and': {
        const items: TagFilter[] = [];
        for (const it of n.items) {
          const s = walk(it);
          if (s === 'all') continue;
          if (s.type === 'and') items.push(...s.items);
          else items.push(s);
        }
        if (!items.length) return 'all';
        return items.length === 1 ? items[0]! : { type: 'and', items };
      }
      case 'or': {
        const items: TagFilter[] = [];
        for (const it of n.items) {
          const s = walk(it);
          if (s === 'all') return 'all';
          if (s.type === 'or') items.push(...s.items);
          else items.push(s);
        }
        return items.length === 1 ? items[0]! : { type: 'or', items };
      }
      case 'not': {
        const s = walk(n.item);
        if (s === 'all') throw new MetricQueryError('"!*" matches nothing', 0);
        if (s.type === 'not') return s.item;
        return { type: 'not', item: s };
      }
      default:
        return n;
    }
  };
  const out = walk(f);
  return out === 'all' ? null : out;
}

// ---------------------------------------------------------------- formatting

const PRECEDENCE = { '+': 1, '-': 1, '*': 2, '/': 2 } as const;

/** Prints an expression in canonical form (parses back to an equivalent AST). */
export function formatMetricExpr(e: MetricExpr): string {
  return fmt(e, 0, false);
}

function fmt(e: MetricExpr, parentPrec: number, rightSide: boolean): string {
  switch (e.type) {
    case 'number':
      return formatNumberLiteral(e.value);
    case 'ref':
      return e.name;
    case 'query':
      return formatMetricQuery(e);
    case 'neg': {
      const inner = fmt(e.arg, 3, false);
      return `-${inner}`;
    }
    case 'binary': {
      const p = PRECEDENCE[e.op];
      const s = `${fmt(e.left, p, false)} ${e.op} ${fmt(e.right, p, true)}`;
      return p < parentPrec || (rightSide && p === parentPrec) ? `(${s})` : s;
    }
    case 'call': {
      const params = e.params.map((v, i) => formatParam(e.name, i, v));
      return `${e.name}(${[fmt(e.arg, 0, false), ...params].join(', ')})`;
    }
  }
}

function formatNumberLiteral(v: number): string {
  if (Number.isInteger(v) || Math.abs(v) >= 1e-6) return String(v);
  return v.toExponential();
}

function formatParam(fnName: string, index: number, v: FunctionParamValue): string {
  const spec = METRIC_FUNCTIONS[fnName]?.params[index];
  if (spec?.type === 'duration' && typeof v === 'number') return `'${formatDurationSeconds(v)}'`;
  if (typeof v === 'number') return formatNumberLiteral(v);
  return `'${v.replace(/['\\]/g, '\\$&')}'`;
}

/** Prints a single metric query, e.g. `avg:system.cpu.user{env:prod} by {host}.rollup(max, 60)`. */
export function formatMetricQuery(q: Omit<MetricQueryNode, 'type' | 'start' | 'end'>): string {
  let s = `${q.aggregator ? `${q.aggregator}:` : ''}${q.metric}{${q.filter ? formatTagFilter(q.filter) : '*'}}`;
  if (q.by.length) s += ` by {${q.by.join(',')}}`;
  if (q.as) s += `.as_${q.as}()`;
  if (q.rollup) s += `.rollup(${q.rollup.method}${q.rollup.seconds ? `, ${q.rollup.seconds}` : ''})`;
  if (q.fill) s += `.fill(${q.fill.mode}${q.fill.limit ? `, ${q.fill.limit}` : ''})`;
  return s;
}

/** Prints the inside of a `{…}` tag filter. */
export function formatTagFilter(f: TagFilter | null, parent: 'and' | 'or' | 'not' | null = null): string {
  if (!f) return '*';
  switch (f.type) {
    case 'tag':
      return f.value === null ? f.key : `${f.key}:${formatTagValue(f.value)}`;
    case 'in':
      return `${f.key} IN (${f.values.map(formatTagValue).join(', ')})`;
    case 'not':
      if (f.item.type === 'tag') return `!${formatTagFilter(f.item, 'not')}`;
      if (f.item.type === 'in') return `${f.item.key} NOT IN (${f.item.values.map(formatTagValue).join(', ')})`;
      return `!(${formatTagFilter(f.item, null)})`;
    case 'and': {
      const s = f.items.map((i) => formatTagFilter(i, 'and')).join(', ');
      return parent === 'not' ? `(${s})` : s;
    }
    case 'or': {
      const s = f.items.map((i) => formatTagFilter(i, 'or')).join(' OR ');
      return parent === 'and' || parent === 'not' ? `(${s})` : s;
    }
  }
}

export function formatTagValue(v: string): string {
  return /^[^\s,{}()"'\\]+$/.test(v) ? v : `"${v.replace(/["\\]/g, '\\$&')}"`;
}

// ---------------------------------------------------------------- AST helpers

/** Every metric query in an expression, in order of appearance. */
export function metricQueries(e: MetricExpr): MetricQueryNode[] {
  const out: MetricQueryNode[] = [];
  const walk = (n: MetricExpr) => {
    if (n.type === 'query') out.push(n);
    else if (n.type === 'neg') walk(n.arg);
    else if (n.type === 'binary') {
      walk(n.left);
      walk(n.right);
    } else if (n.type === 'call') walk(n.arg);
  };
  walk(e);
  return out;
}

/** Names of the queries a formula references. */
export function expressionRefs(e: MetricExpr): string[] {
  const out = new Set<string>();
  const walk = (n: MetricExpr) => {
    if (n.type === 'ref') out.add(n.name);
    else if (n.type === 'neg') walk(n.arg);
    else if (n.type === 'binary') {
      walk(n.left);
      walk(n.right);
    } else if (n.type === 'call') walk(n.arg);
  };
  walk(e);
  return [...out];
}

// ---------------------------------------------------------------- builder state

export interface BuilderFunction {
  name: string;
  params: FunctionParamValue[];
}

/** The flat state edited by the explorer's query builder. */
export interface QueryBuilderState {
  /** null: the type default (sum for counts, avg otherwise). */
  aggregator: SpaceAggregator | null;
  metric: string;
  /** Simple filter terms ANDed together, e.g. "env:prod", "!host:db-*", "service IN (a, b)". */
  filters: string[];
  by: string[];
  as: 'count' | 'rate' | null;
  rollup: { method: TimeAggregator; seconds: number | null } | null;
  fill: { mode: FillMode; limit: number | null } | null;
  /** Applied innermost first. */
  functions: BuilderFunction[];
}

export function emptyBuilder(metric = ''): QueryBuilderState {
  return { aggregator: null, metric, filters: [], by: [], as: null, rollup: null, fill: null, functions: [] };
}

/** The space aggregation used when a query omits it. */
export function defaultAggregator(kind: string | null | undefined): BasicAggregator {
  return kind === 'count' ? 'sum' : 'avg';
}

/** Splits a filter into simple ANDed terms, or returns null when it uses OR / grouping. */
export function filterTerms(f: TagFilter | null): TagFilter[] | null {
  if (!f) return [];
  const simple = (t: TagFilter) => t.type === 'tag' || t.type === 'in' || (t.type === 'not' && (t.item.type === 'tag' || t.item.type === 'in'));
  if (f.type === 'and') return f.items.every(simple) ? f.items : null;
  return simple(f) ? [f] : null;
}

/**
 * The builder state for an expression made of a single metric query wrapped in functions, or null
 * when the expression needs the code editor (arithmetic, OR filters…).
 */
export function builderFromExpr(e: MetricExpr): QueryBuilderState | null {
  const functions: BuilderFunction[] = [];
  let n = e;
  while (n.type === 'call') {
    functions.unshift({ name: n.name, params: [...n.params] });
    n = n.arg;
  }
  if (n.type !== 'query') return null;
  const terms = filterTerms(n.filter);
  if (!terms) return null;
  return {
    aggregator: n.aggregator,
    metric: n.metric,
    filters: terms.map((t) => formatTagFilter(t)),
    by: [...n.by],
    as: n.as,
    rollup: n.rollup ? { ...n.rollup } : null,
    fill: n.fill ? { ...n.fill } : null,
    functions,
  };
}

/** Prints builder state as an expression. Invalid filter terms are skipped. */
export function builderToText(s: QueryBuilderState): string {
  const terms: TagFilter[] = [];
  for (const text of s.filters) {
    const r = tryParseTagFilter(text);
    if (r.ok && r.filter) terms.push(r.filter);
  }
  const filter: TagFilter | null = terms.length === 0 ? null : terms.length === 1 ? terms[0]! : { type: 'and', items: terms };
  let text = formatMetricQuery({ aggregator: s.aggregator, metric: s.metric || 'metric.name', filter, by: s.by, as: s.as, rollup: s.rollup, fill: s.fill });
  for (const fn of s.functions) {
    const params = fn.params.map((v, i) => formatParam(fn.name, i, v));
    text = `${fn.name}(${[text, ...params].join(', ')})`;
  }
  return text;
}
