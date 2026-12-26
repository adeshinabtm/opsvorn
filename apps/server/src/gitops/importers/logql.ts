import type { Measure, MeasureAgg } from '../../shared/query';
import { formatSearchValue } from '../../shared/search';
import { LOG_STATUSES } from '../../shared/telemetry';
import { normalizeLogStatus } from '../../telemetry/types';
import { constant, hasVariable, type LabelFilter, type LogSelector, type Matcher, type Node, parseLogQL, regexGlobs, type Stage, unmarkVariables, Untranslatable } from './promparse';
import { durationText, numText } from './promql';

const unsupported = (message: string) => new Untranslatable(message);

/** Labels that Opsvorn keeps as fields of a log. */
export const FIELDS: Record<string, string> = {
  service_name: 'service',
  service: 'service',
  app: 'service',
  job: 'service',
  host: 'host',
  hostname: 'host',
  instance: 'host',
  node: 'host',
  level: 'status',
  severity: 'status',
  detected_level: 'status',
  env: 'env',
  environment: 'env',
  source: 'source',
  filename: 'source',
};
/** Of several labels for one field, the first becomes the field and the others stay tags. */
const OFTEN_TAGS = new Set(['app', 'job', 'instance', 'node', 'environment', 'filename']);

export interface LogQuery {
  query: string;
  groupBy?: string[];
  measure: Measure;
  /** The number of groups that topk() keeps. */
  limit?: number;
  order?: 'desc' | 'asc';
}

export interface LogTranslated {
  /** Named a, b… in order. */
  queries: LogQuery[];
  formula?: string;
  window?: number;
  /** The query counted per second; the formula here counts per interval. */
  perSecond?: boolean;
}

export interface LogOptions {
  /** Tags to group by when the query keeps every label. */
  hints?: string[];
  todos: Set<string>;
}

/** A value of a search term; `*` and `?` are wildcards when `glob` is set. */
export function searchValue(value: string, glob: boolean): string {
  if (hasVariable(value)) return unmarkVariables(value).replace(/[\s()"\\]/g, '\\$&');
  if (!glob || !/[*?]/.test(value)) return formatSearchValue(value);
  return value.replace(/[\s()"\\:]/g, '\\$&');
}

/** A text anywhere in a line, also inside a word. */
export const containing = (text: string) => (hasVariable(text) ? phrase(text) : `*${text.replace(/[\s()":*?\\]/g, '\\$&')}*`);

export const either = (terms: string[]) => (terms.length === 1 ? terms[0]! : `(${terms.join(' OR ')})`);

export function statusValue(value: string): string {
  if (hasVariable(value) || /[*?]/.test(value)) return value;
  const status = normalizeLogStatus(value);
  return status === 'info' && !/^(info|notice|information)/i.test(value) && !(LOG_STATUSES as readonly string[]).includes(value) ? value : status;
}

/** `key="value"` as search terms, on a field, a tag or, for fields read from the line, an attribute. */
function labelTerm(m: Matcher, parsed: boolean, todos: Set<string>): string | null {
  const field = FIELDS[m.label];
  const keys = field ? [field, ...(OFTEN_TAGS.has(m.label) && !parsed ? [m.label] : [])] : [parsed ? `@${m.label}` : m.label];
  const negated = m.op === '!=' || m.op === '!~';
  const not = (term: string) => (negated ? `-${term}` : term);
  const exists = (yes: boolean) => (yes ? either(keys.map((k) => `${k}:*`)) : `-${either(keys.map((k) => `${k}:*`))}`);
  if (m.op === '=' || m.op === '!=') {
    if (m.value === '') return exists(negated);
    const value = field === 'status' ? statusValue(m.value) : m.value;
    return not(either(keys.map((k) => `${k}:${searchValue(value, false)}`)));
  }
  if (m.value === '.*') {
    if (negated) throw unsupported(`${m.label}!~".*" matches nothing`);
    return null;
  }
  if (m.value === '.+' || m.value === '') return exists(negated === (m.value === ''));
  const converted = regexGlobs(m.value);
  if (!converted) throw unsupported(`the regular expression ${m.label}${m.op}"${unmarkVariables(m.value)}" can't be written with wildcards`);
  const values = [...new Set(converted.globs.filter(Boolean).map((g) => (field === 'status' ? statusValue(g) : g)))];
  if (converted.approximate) todos.add(`Check the filter on ${m.label}: "${unmarkVariables(m.value)}" became ${values.map(unmarkVariables).join(', ')}`);
  const list = values.length > 1 ? `(${values.map((v) => searchValue(v, true)).join(' OR ')})` : searchValue(values[0] ?? '*', true);
  return not(either(keys.map((k) => `${k}:${list}`)));
}

export const phrase = (text: string) => `"${unmarkVariables(text).replace(/["\\]/g, '\\$&')}"`;

/** The literal parts of a line filter's regular expression: alternatives of words that must all occur. */
export function lineWords(source: string): string[][] | null {
  let text = source.replace(/^\(\?i\)/, '');
  const group = /^\((?:\?:)?([^()]*)\)$/.exec(text);
  if (group) text = group[1]!;
  const alternatives: string[][] = [[]];
  let word = '';
  const end = () => {
    if (word.trim()) alternatives[alternatives.length - 1]!.push(word);
    word = '';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '|') {
      end();
      alternatives.push([]);
    } else if (c === '.' || (c === '\\' && /[sSwWdDbB]/.test(text[i + 1] ?? ''))) {
      if (c === '\\') i++;
      const quantifier = /^([*+?]\??|\{\d+(,\d*)?\})/.exec(text.slice(i + 1));
      if (quantifier) i += quantifier[0].length;
      end();
    } else if (c === '\\') word += text[++i] ?? '';
    else if (c === '^' || c === '$') end();
    else if ('()[]{}*+?'.includes(c)) return null;
    else word += c;
  }
  end();
  return alternatives.some((a) => !a.length) ? [] : alternatives;
}

function lineFilter(stage: Extract<Stage, { s: 'line' }>, todos: Set<string>): string | null {
  const negated = stage.op.startsWith('!');
  const terms: string[] = [];
  for (const value of stage.values) {
    if (stage.op === '|=' || stage.op === '!=') {
      if (value) terms.push(containing(value));
      continue;
    }
    const words = lineWords(value);
    if (!words) throw unsupported(`the regular expression "${unmarkVariables(value)}" can't be written as a search for words`);
    if (words.some((w) => w.length > 1)) todos.add(`Check the search for "${unmarkVariables(value)}": it finds the words in any order`);
    terms.push(...words.map((w) => (w.length > 1 ? `(${w.map(containing).join(' ')})` : containing(w[0]!))));
  }
  if (!terms.length) return null;
  return negated ? `-${either(terms)}` : either(terms);
}

function labelFilter(filter: LabelFilter, parsed: boolean, todos: Set<string>): string | null {
  if (filter.f !== 'cmp') {
    const items = filter.items.map((i) => labelFilter(i, parsed, todos)).filter((x): x is string => Boolean(x));
    if (!items.length) return null;
    return items.length === 1 ? items[0]! : filter.f === 'or' ? either(items) : `(${items.join(' ')})`;
  }
  const { label, op, value, numeric } = filter;
  if (label === '__error__' || label === '__error_details__') return null;
  if (!numeric || op === '=' || op === '==' || op === '!=') {
    return labelTerm({ label, op: (op === '==' ? '=' : op) as Matcher['op'], value }, parsed, todos);
  }
  return `${parsed ? '@' : ''}${label}:${op}${value}`;
}

/** The search for the lines that a LogQL selector and its pipeline keep. */
export function logSearch(node: LogSelector, todos: Set<string>): string {
  const terms: Array<string | null> = node.matchers.map((m) => labelTerm(m, false, todos));
  let parsed = false;
  for (const stage of node.stages) {
    if (stage.s === 'line') terms.push(lineFilter(stage, todos));
    else if (stage.s === 'label') terms.push(labelFilter(stage.filter, parsed, todos));
    else if (stage.s === 'parser') {
      parsed = true;
      if (stage.name === 'logfmt') todos.add('The query reads the fields of logfmt lines: add a key=value processor in Log pipelines so that they become attributes');
      else if (stage.name === 'pattern' || stage.name === 'regexp') todos.add(`The query extracts fields with "${stage.name}": add a parser in Log pipelines so that they become attributes`);
    }
  }
  return terms.filter(Boolean).join(' ');
}

interface Piece {
  text: string;
  prec: 1 | 2 | 3;
  value?: number;
  perSecond?: boolean;
}

const RANGE_MEASURES: Record<string, MeasureAgg> = { sum_over_time: 'sum', avg_over_time: 'avg', min_over_time: 'min', max_over_time: 'max' };
const PERCENTILES = [50, 75, 90, 95, 99] as const;

class LogTranslator {
  readonly queries: LogQuery[] = [];
  window?: number;
  constructor(private readonly opts: LogOptions) {}

  go(node: Node, op: string | null, by: string[]): Piece {
    const n = constant(node);
    if (n !== null) return { text: numText(n), prec: n < 0 ? 1 : 3, value: n };
    if (node.t === 'agg') {
      if (node.op === 'topk' || node.op === 'bottomk') {
        const limit = node.param ? constant(node.param) : null;
        if (op || !limit) throw unsupported(`${node.op}() is used in a calculation`);
        const before = this.queries.length;
        const piece = this.go(node.arg, null, by);
        for (const q of this.queries.slice(before)) Object.assign(q, { limit: Math.min(100, Math.round(limit)), order: node.op === 'topk' ? 'desc' : 'asc' });
        return piece;
      }
      if (node.without) throw unsupported('it groups by every label except some');
      if (op && op !== node.op) throw unsupported(`it takes the ${op} of a ${node.op}`);
      return this.go(node.arg, node.op, op ? by : (node.by ?? []));
    }
    if (node.t === 'call') return this.call(node, op, by);
    if (node.t === 'neg') return this.join('*', { text: '-1', prec: 1, value: -1 }, this.go(node.arg, op, by));
    if (node.t === 'bin') {
      if (op) throw unsupported(`it takes the ${op} of a calculation`);
      if (node.op === 'or') {
        const piece = this.go(node.left, null, by);
        if (constant(node.right) === 0) return { ...piece, text: `default_zero(${piece.text})`, prec: 3 };
        this.opts.todos.add('The alternative after "or" was left out');
        return piece;
      }
      if (['>', '>=', '<', '<=', '==', '!='].includes(node.op) && constant(node.right) !== null) {
        this.opts.todos.add(`The filter ${node.op} ${numText(constant(node.right)!)} was left out`);
        return this.go(node.left, null, by);
      }
      if (!['+', '-', '*', '/'].includes(node.op)) throw unsupported(`the operator ${node.op} has no equivalent for logs`);
      return this.join(node.op, this.go(node.left, null, by), this.go(node.right, null, by));
    }
    throw unsupported('it returns log lines instead of numbers');
  }

  private join(op: string, a: Piece, b: Piece): Piece {
    const prec = op === '+' || op === '-' ? 1 : 2;
    const wrap = (p: Piece, min: number) => (p.prec < min ? `(${p.text})` : p.text);
    // The whole result is per second when only its parts are, or a factor of it is.
    const both = Boolean(a.perSecond && b.perSecond);
    const perSecond = prec === 1 ? both : op === '*' ? !both && Boolean(a.perSecond || b.perSecond) : Boolean(a.perSecond && !b.perSecond);
    if (!perSecond && !(op === '/' && both)) [a, b] = [a, b].map((p) => (p.perSecond ? { text: `per_second(${p.text})`, prec: 3 } : p)) as [Piece, Piece];
    return { text: `${wrap(a, prec)} ${op} ${wrap(b, op === '-' || op === '/' ? prec + 1 : prec)}`, prec, perSecond };
  }

  private add(sel: LogSelector, measure: LogQuery['measure'], by: string[]): string {
    if (sel.offset) throw unsupported('it compares logs with an earlier time');
    const parsed = sel.stages.some((s) => s.s === 'parser');
    const stream = new Set(sel.matchers.map((m) => m.label));
    const groupBy = [...new Set(by.map((k) => FIELDS[k] ?? (parsed && !stream.has(k) ? `@${k}` : k)))];
    if (groupBy.length > 4) this.opts.todos.add('Logs are grouped by 4 fields at most');
    const query: LogQuery = { query: logSearch(sel, this.opts.todos), measure, ...(groupBy.length ? { groupBy: groupBy.slice(0, 4) } : {}) };
    const same = this.queries.findIndex((q) => JSON.stringify(q) === JSON.stringify(query));
    if (same >= 0) return String.fromCharCode(97 + same);
    this.queries.push(query);
    return String.fromCharCode(96 + this.queries.length);
  }

  private call(node: Extract<Node, { t: 'call' }>, op: string | null, by: string[]): Piece {
    const { fn, args } = node;
    if (['sort', 'sort_desc', 'vector', 'label_replace'].includes(fn) && args[0]) return this.go(args[0], op, by);
    const sel = args[args.length - 1];
    if (sel?.t !== 'logs' || sel.range === undefined) throw unsupported(`${fn}() has no equivalent for logs`);
    this.window = Math.max(this.window ?? 0, sel.range);
    const group = node.by ?? (op ? by : (this.opts.hints ?? by));
    const unwrap = sel.stages.find((s) => s.s === 'unwrap');
    const leaf = (measure: LogQuery['measure'], allowed: string[], perSecond = false): Piece => {
      if (op && !allowed.includes(op) && group.length !== 0) throw unsupported(`it takes the ${op} of ${fn}()`);
      if (op && !allowed.includes(op)) throw unsupported(`it takes the ${op} of ${fn}() over streams`);
      return { text: this.add(sel, measure, group), prec: 3, perSecond };
    };
    if (fn === 'count_over_time') return leaf({ agg: 'count' }, ['sum']);
    if (fn === 'rate') return unwrap?.s === 'unwrap' ? leaf({ agg: 'sum', field: `@${unwrap.field}` }, ['sum'], true) : leaf({ agg: 'count' }, ['sum'], true);
    if (unwrap?.s === 'unwrap') {
      const field = `@${unwrap.field}`;
      if (RANGE_MEASURES[fn]) return leaf({ agg: RANGE_MEASURES[fn], field }, [RANGE_MEASURES[fn], ...(fn === 'avg_over_time' ? ['max'] : [])]);
      if (fn === 'quantile_over_time') {
        const q = (constant(args[0]!) ?? 0) * 100;
        const p = PERCENTILES.find((x) => Math.abs(x - q) < 1e-6) ?? PERCENTILES.find((x) => x > q);
        if (!p) throw unsupported(`logs have no p${numText(q)}`);
        if (Math.abs(p - q) > 1e-6) this.opts.todos.add(`The ${numText(q)}th percentile became p${p}`);
        return leaf({ agg: `p${p}`, field }, ['avg', 'max', 'sum']);
      }
    }
    if (fn.startsWith('bytes_')) throw unsupported('it measures the size of log lines');
    throw unsupported(`${fn}() has no equivalent for logs`);
  }
}

export function translateLogNode(node: Node, opts: LogOptions): LogTranslated {
  const t = new LogTranslator(opts);
  const piece = t.go(node, null, []);
  if (!t.queries.length) throw unsupported('it is a fixed number');
  return { queries: t.queries, formula: piece.text === 'a' ? undefined : piece.text, window: t.window, perSecond: piece.perSecond };
}

export function translateLogQL(text: string, opts: LogOptions): LogTranslated {
  return translateLogNode(parseLogQL(text), opts);
}

export interface LogCondition extends LogTranslated {
  comparator: '>' | '>=' | '<' | '<=';
  threshold: number;
  window: number;
}

const FLIP: Record<string, string> = { '>': '<', '<': '>', '>=': '<=', '<=': '>=' };

/** What a monitor has to check for a LogQL alert. */
export function logCondition(node: Node, forSeconds: number, opts: LogOptions): LogCondition {
  if (node.t === 'call' && node.fn === 'absent_over_time' && node.args[0]?.t === 'logs') {
    const sel = node.args[0];
    return { queries: [{ query: logSearch(sel, opts.todos), measure: { agg: 'count' } }], comparator: '<', threshold: 1, window: Math.max(60, sel.range ?? 300, forSeconds) };
  }
  if (node.t !== 'bin' || !['>', '>=', '<', '<=', '==', '!='].includes(node.op)) throw unsupported('it fires whenever the query returns anything, without comparing it with a threshold');
  let { left, right, op } = { left: node.left, right: node.right, op: node.op };
  if (constant(left) !== null) [left, right, op] = [right, left, FLIP[op] ?? op];
  let threshold = constant(right);
  if (threshold === null) throw unsupported('its threshold is another query');
  const out = translateLogNode(left, opts);
  const range = out.window ?? 300;
  let window = Math.max(60, range);
  if (out.formula === undefined && out.queries[0]!.measure.agg === 'count' && !out.perSecond && window !== range) threshold *= window / range;
  if (out.perSecond) threshold *= window;
  if (op === '==') op = threshold === 0 ? '<=' : '>=';
  if (op === '!=') op = '>';
  if (window > 2 * 86_400) {
    opts.todos.add(`The alert looked back ${durationText(window)}; monitors look back 2 days at most`);
    window = 2 * 86_400;
  }
  return { ...out, perSecond: false, comparator: op as LogCondition['comparator'], threshold: Number(threshold.toPrecision(12)), window };
}
