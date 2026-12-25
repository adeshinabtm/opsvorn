/** Parses PromQL and LogQL, which share their operators, aggregations and selectors. */

/** An expression that has no equivalent in Opsvorn, with the reason. */
export class Untranslatable extends Error {}

export interface Matcher {
  label: string;
  op: '=' | '!=' | '=~' | '!~';
  value: string;
}

/** A step of a LogQL pipeline. */
export type Stage =
  | { s: 'line'; op: '|=' | '!=' | '|~' | '!~'; values: string[] }
  | { s: 'label'; filter: LabelFilter }
  | { s: 'unwrap'; field: string; convert?: string }
  | { s: 'parser' | 'format'; name: string };

export type LabelFilter =
  | { f: 'and' | 'or'; items: LabelFilter[] }
  | { f: 'cmp'; label: string; op: string; value: string; numeric: boolean };

interface Timed {
  /** Seconds; RANGE_SECONDS for the range of the dashboard. */
  range?: number;
  /** Seconds back in time. */
  offset?: number;
}

export type Node =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | ({ t: 'sel'; name: string; matchers: Matcher[] } & Timed)
  | ({ t: 'logs'; matchers: Matcher[]; stages: Stage[] } & Timed)
  | ({ t: 'sub'; arg: Node } & Timed)
  | { t: 'call'; fn: string; args: Node[]; by?: string[] }
  | { t: 'agg'; op: string; by?: string[]; without?: string[]; param?: Node; arg: Node }
  | { t: 'bin'; op: string; bool: boolean; on?: string[]; left: Node; right: Node }
  | { t: 'neg'; arg: Node };

export type Selector = Extract<Node, { t: 'sel' }>;
export type LogSelector = Extract<Node, { t: 'logs' }>;

/** Stands for "the whole time range of the dashboard" ($__range). */
export const RANGE_SECONDS = 5475 * 86_400;

const AGGREGATORS = new Set([
  'sum', 'avg', 'min', 'max', 'count', 'topk', 'bottomk', 'quantile', 'stddev', 'stdvar', 'group', 'count_values', 'limitk', 'limit_ratio', 'approx_topk',
]);
const UNIT: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400, w: 604_800, y: 31_536_000 };

/** "1h30m" → 5400. */
export function promDuration(text: string): number | null {
  if (!/^(\d+(ms|[smhdwy]))+$/.test(text)) return null;
  let total = 0;
  for (const [, n, u] of text.matchAll(/(\d+)(ms|[smhdwy])/g)) total += Number(n) * UNIT[u!]!;
  return total;
}

type TokenType = 'dur' | 'num' | 'id' | 'str' | 'op' | 'end';
interface Token {
  type: TokenType;
  text: string;
}

const TOKEN =
  /(?<skip>\s+|#[^\n]*)|(?<dur>(?:\d+(?:ms|[smhdwy]))+)(?![\w.])|(?<num>0x[0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|(?<id>(?:[A-Za-z_]|:(?=[A-Za-z_]))[\w:]*)|(?<str>"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`[^`]*`)|(?<op>\|=|\|~|!~|!=|=~|==|>=|<=|[-+*/%^()[\]{},=<>|:@!])/y;

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (!m) throw new Untranslatable(`the query has an unexpected "${text.slice(at, at + 12)}"`);
    const g = m.groups!;
    if (g.skip !== undefined) continue;
    const type = (['dur', 'num', 'id', 'str', 'op'] as const).find((k) => g[k] !== undefined)!;
    out.push({ type, text: m[0] });
  }
  out.push({ type: 'end', text: '' });
  return out;
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r' };
function unquote(text: string): string {
  const inner = text.slice(1, -1);
  return text[0] === '`' ? inner : inner.replace(/\\([\s\S])/g, (_all, c: string) => ESCAPES[c] ?? c);
}

const PRECEDENCE: Record<string, number> = {
  or: 1, and: 2, unless: 2, '==': 3, '!=': 3, '<=': 3, '<': 3, '>=': 3, '>': 3, '+': 4, '-': 4, '*': 5, '/': 5, '%': 5, atan2: 5, '^': 6,
};

class Parser {
  private pos = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly logs: boolean,
  ) {}

  parse(): Node {
    const node = this.expr(1);
    if (this.peek().type !== 'end') throw this.unexpected();
    return node;
  }

  private peek(ahead = 0): Token {
    return this.tokens[Math.min(this.pos + ahead, this.tokens.length - 1)]!;
  }
  private unexpected(): Untranslatable {
    const t = this.peek();
    return new Untranslatable(t.type === 'end' ? 'the query ends too early' : `the query has an unexpected "${t.text.slice(0, 30)}"`);
  }
  private is(text: string, ahead = 0): boolean {
    const t = this.peek(ahead);
    return (t.type === 'op' || t.type === 'id') && t.text.toLowerCase() === text;
  }
  private accept(text: string): boolean {
    if (!this.is(text)) return false;
    this.pos++;
    return true;
  }
  private expect(text: string) {
    if (!this.accept(text)) throw this.unexpected();
  }
  private take(type: TokenType): string {
    const t = this.peek();
    if (t.type !== type) throw this.unexpected();
    this.pos++;
    return t.text;
  }

  private expr(min: number): Node {
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      const op = t.text.toLowerCase();
      const prec = t.type === 'op' || t.type === 'id' ? PRECEDENCE[op] : undefined;
      if (prec === undefined || prec < min) return left;
      this.pos++;
      let bool = false;
      let on: string[] | undefined;
      if (this.accept('bool')) bool = true;
      if (this.is('on') || this.is('ignoring')) {
        const only = this.accept('on') || (this.pos++, false);
        const labels = this.labels();
        if (only) on = labels;
      }
      if (this.is('group_left') || this.is('group_right')) {
        this.pos++;
        if (this.is('(')) this.labels();
      }
      const right = this.expr(op === '^' ? prec : prec + 1);
      left = { t: 'bin', op, bool, on, left, right };
    }
  }

  private unary(): Node {
    if (this.accept('+')) return this.unary();
    if (this.accept('-')) {
      const arg = this.expr(PRECEDENCE['^']!);
      return arg.t === 'num' ? { t: 'num', v: -arg.v } : { t: 'neg', arg };
    }
    return this.postfix(this.primary());
  }

  private postfix(node: Node): Node {
    let out = node;
    for (;;) {
      if (this.is('[')) {
        this.pos++;
        const range = this.duration();
        if (this.accept(':')) {
          if (!this.is(']')) this.duration();
          out = { t: 'sub', arg: out, range };
        } else if (out.t === 'sel' || out.t === 'logs') out = { ...out, range };
        else throw this.unexpected();
        this.expect(']');
        if (out.t === 'logs') out = { ...out, stages: [...out.stages, ...this.pipeline()] };
      } else if (this.is('offset')) {
        this.pos++;
        const sign = this.accept('-') ? -1 : 1;
        const offset = sign * this.duration();
        out = out.t === 'sel' || out.t === 'logs' || out.t === 'sub' ? { ...out, offset } : { t: 'sub', arg: out, offset };
      } else if (this.is('@')) {
        throw new Untranslatable('the @ modifier reads the metric at a fixed time');
      } else return out;
    }
  }

  private duration(): number {
    const t = this.peek();
    const v = t.type === 'dur' ? promDuration(t.text) : t.type === 'num' ? Number(t.text) : null;
    if (v === null) throw this.unexpected();
    this.pos++;
    return v;
  }

  private primary(): Node {
    const t = this.peek();
    if (t.type === 'num') {
      this.pos++;
      return { t: 'num', v: Number(t.text) };
    }
    if (t.type === 'dur') {
      this.pos++;
      return { t: 'num', v: promDuration(t.text)! };
    }
    if (t.type === 'str') {
      this.pos++;
      return { t: 'str', v: unquote(t.text) };
    }
    if (this.accept('(')) {
      const inner = this.expr(1);
      this.expect(')');
      return inner;
    }
    if (this.is('{')) return this.selector('');
    if (t.type !== 'id') throw this.unexpected();
    const lower = t.text.toLowerCase();
    if ((lower === 'inf' || lower === 'nan') && !this.is('(', 1) && !this.is('{', 1)) {
      this.pos++;
      return { t: 'num', v: lower === 'inf' ? Infinity : NaN };
    }
    this.pos++;
    if (AGGREGATORS.has(lower) && (this.is('(') || this.is('by') || this.is('without'))) return this.aggregation(lower);
    if (this.is('(')) return this.call(t.text);
    return this.selector(t.text);
  }

  private aggregation(op: string): Node {
    let grouping = this.grouping();
    this.expect('(');
    const args = [this.expr(1)];
    while (this.accept(',')) if (!this.is(')')) args.push(this.expr(1));
    this.expect(')');
    grouping = { ...grouping, ...this.grouping() };
    const arg = args[args.length - 1]!;
    return { t: 'agg', op, ...grouping, param: args.length > 1 ? args[0] : undefined, arg };
  }

  private grouping(): { by?: string[]; without?: string[] } {
    if (this.accept('by')) return { by: this.labels() };
    if (this.accept('without')) return { without: this.labels() };
    return {};
  }

  private labels(): string[] {
    this.expect('(');
    const out: string[] = [];
    while (!this.accept(')')) {
      const t = this.peek();
      if (t.type !== 'id' && t.type !== 'str') throw this.unexpected();
      this.pos++;
      out.push(t.type === 'str' ? unquote(t.text) : t.text);
      if (!this.is(')')) this.expect(',');
    }
    return out;
  }

  private call(fn: string): Node {
    this.expect('(');
    const args: Node[] = [];
    while (!this.accept(')')) {
      args.push(this.expr(1));
      if (!this.is(')')) this.expect(',');
    }
    const by = this.is('by') ? this.grouping().by : undefined;
    return { t: 'call', fn: fn.toLowerCase(), args, by };
  }

  private selector(name: string): Node {
    const matchers: Matcher[] = [];
    let metric = name;
    if (this.accept('{')) {
      while (!this.accept('}')) {
        const t = this.peek();
        if (t.type !== 'id' && t.type !== 'str') throw this.unexpected();
        this.pos++;
        const label = t.type === 'str' ? unquote(t.text) : t.text;
        if (t.type === 'str' && (this.is(',') || this.is('}'))) metric = label;
        else {
          const op = this.take('op');
          if (op !== '=' && op !== '!=' && op !== '=~' && op !== '!~') throw this.unexpected();
          const value = unquote(this.take('str'));
          if (label === '__name__' && op === '=') metric = value;
          else matchers.push({ label, op, value });
        }
        if (!this.is('}')) this.expect(',');
      }
    }
    if (this.logs && !metric) return { t: 'logs', matchers, stages: this.pipeline() };
    return { t: 'sel', name: metric, matchers };
  }

  // ---------------------------------------------------------------- LogQL

  private pipeline(): Stage[] {
    const out: Stage[] = [];
    for (;;) {
      const t = this.peek();
      const next = this.peek(1).type;
      if (t.type === 'op' && (t.text === '|=' || t.text === '|~' || t.text === '!~' || (t.text === '!=' && (next === 'str' || next === 'id')))) {
        this.pos++;
        const values = [this.lineValue()];
        while (this.accept('or')) values.push(this.lineValue());
        out.push({ s: 'line', op: t.text as '|=', values });
      } else if (this.accept('|')) out.push(this.stage());
      else return out;
    }
  }

  private lineValue(): string {
    if (this.peek().type === 'id') throw new Untranslatable(`the line filter ${this.peek().text}() isn't supported`);
    return unquote(this.take('str'));
  }

  private stage(): Stage {
    const t = this.peek();
    if (t.type !== 'id' && !this.is('(')) throw this.unexpected();
    const next = this.peek(1);
    const comparison = next.type === 'op' && ['=', '!=', '=~', '!~', '==', '>', '>=', '<', '<='].includes(next.text);
    if (this.is('(') || comparison) return { s: 'label', filter: this.labelOr() };
    this.pos++;
    const name = t.text;
    if (name === 'unwrap') {
      const id = this.take('id');
      if (!this.accept('(')) return { s: 'unwrap', field: id };
      const field = this.take('id');
      this.expect(')');
      return { s: 'unwrap', field, convert: id };
    }
    // Everything else either parses fields, which Opsvorn does on arrival, or rewrites the line.
    const parser = ['json', 'logfmt', 'unpack', 'pattern', 'regexp', 'decolorize'].includes(name);
    while (!this.is('|') && !this.is('[') && !this.is(')') && !this.is('|=') && !this.is('|~') && !this.is('!~') && this.peek().type !== 'end') {
      if (name === 'json' || name === 'logfmt' || name === 'label_format' || name === 'drop' || name === 'keep' || name === 'line_format' || name === 'pattern' || name === 'regexp') this.pos++;
      else if (this.is('-')) this.pos++;
      else break;
    }
    return { s: parser ? 'parser' : 'format', name };
  }

  private labelOr(): LabelFilter {
    const items = [this.labelAnd()];
    while (this.accept('or')) items.push(this.labelAnd());
    return items.length === 1 ? items[0]! : { f: 'or', items };
  }

  private labelAnd(): LabelFilter {
    const items = [this.labelTerm()];
    while (this.accept('and') || this.accept(',') || this.is('(') || (this.peek().type === 'id' && !this.is('or') && this.peek(1).type === 'op')) items.push(this.labelTerm());
    return items.length === 1 ? items[0]! : { f: 'and', items };
  }

  private labelTerm(): LabelFilter {
    if (this.accept('(')) {
      const inner = this.labelOr();
      this.expect(')');
      return inner;
    }
    const label = this.take('id');
    const op = this.take('op');
    const t = this.peek();
    if (t.type === 'str') {
      this.pos++;
      return { f: 'cmp', label, op, value: unquote(t.text), numeric: false };
    }
    const sign = this.accept('-') ? '-' : '';
    const v = this.peek();
    if (v.type !== 'num' && v.type !== 'dur') throw this.unexpected();
    this.pos++;
    if (v.type === 'dur') return { f: 'cmp', label, op, value: String(promDuration(v.text)), numeric: true };
    return { f: 'cmp', label, op, value: sign + v.text, numeric: true };
  }
}

export function parsePromQL(text: string): Node {
  return new Parser(tokenize(text), false).parse();
}

export function parseLogQL(text: string): Node {
  return new Parser(tokenize(text), true).parse();
}

/** Calls `visit` for a node and everything below it. */
export function walk(node: Node, visit: (n: Node) => void) {
  visit(node);
  if (node.t === 'call') node.args.forEach((a) => walk(a, visit));
  else if (node.t === 'agg') walk(node.arg, visit);
  else if (node.t === 'bin') {
    walk(node.left, visit);
    walk(node.right, visit);
  } else if (node.t === 'neg' || node.t === 'sub') walk(node.arg, visit);
}

/** The value of an expression made of numbers only. */
export function constant(node: Node): number | null {
  if (node.t === 'num') return node.v;
  if (node.t === 'neg') {
    const v = constant(node.arg);
    return v === null ? null : -v;
  }
  if (node.t === 'call' && (node.fn === 'vector' || node.fn === 'scalar') && node.args.length === 1) return constant(node.args[0]!);
  if (node.t !== 'bin') return null;
  const l = constant(node.left);
  const r = constant(node.right);
  if (l === null || r === null) return null;
  switch (node.op) {
    case '+':
      return l + r;
    case '-':
      return l - r;
    case '*':
      return l * r;
    case '/':
      return l / r;
    case '%':
      return l % r;
    case '^':
      return l ** r;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- regular expressions

/** Stands for a dashboard variable inside a value while it is converted. */
const VARIABLE_MARK = /\uE000(\w+)\uE001/g;
export const markVariable = (name: string) => `\uE000${name}\uE001`;
export const unmarkVariables = (text: string) => text.replace(VARIABLE_MARK, '$$$1');
export const hasVariable = (text: string) => text.includes('\uE000');

const MAX_ALTERNATIVES = 60;

/** The globs that match what an anchored regular expression matches, or null when globs can't express it. */
export function regexGlobs(source: string): { globs: string[]; approximate: boolean } | null {
  let i = 0;
  let approximate = false;
  const product = (a: string[], b: string[]) => a.flatMap((x) => b.map((y) => x + y));

  const alternatives = (): string[] | null => {
    const out: string[] = [];
    for (;;) {
      const s = sequence();
      if (!s) return null;
      out.push(...s);
      if (source[i] !== '|') return out.length <= MAX_ALTERNATIVES ? out : null;
      i++;
    }
  };

  const atom = (): string[] | null | undefined => {
    const c = source[i]!;
    if (c === '\uE000') {
      const end = source.indexOf('\uE001', i) + 1;
      const mark = source.slice(i, end);
      i = end;
      return [mark];
    }
    i++;
    if (c === '(') {
      if (source.startsWith('?:', i)) i += 2;
      else if (source.startsWith('?i)', i)) {
        i += 3;
        approximate = true;
        return undefined;
      } else if (source[i] === '?') return null;
      const inner = alternatives();
      if (!inner || source[i] !== ')') return null;
      i++;
      return inner;
    }
    if (c === '[') {
      const end = source.indexOf(']', i + 1);
      if (end < 0) return null;
      const set = source.slice(i, end);
      i = end + 1;
      const listed = set.replace(/([0-9])-([0-9])|([a-z])-([a-z])|([A-Z])-([A-Z])/g, (range, ...ends: Array<string | undefined>) => {
        const [from, to] = ends.slice(0, 6).filter((c) => c !== undefined).map((c) => c!.charCodeAt(0)) as [number, number];
        return to >= from && to - from < 5 ? String.fromCharCode(...Array.from({ length: to - from + 1 }, (_, n) => from + n)) : range;
      });
      if (/^[A-Za-z0-9_.]{1,8}$/.test(listed)) return [...listed];
      approximate = true;
      return ['?'];
    }
    if (c === '.') return ['?'];
    if (c === '^' || c === '$') return undefined;
    if (c === '\\') {
      const n = source[i++];
      if (n === undefined) return null;
      if (/[dwsDWS]/.test(n)) {
        approximate = true;
        return ['?'];
      }
      if (/[bBAzZ]/.test(n)) return undefined;
      return /[A-Za-z0-9]/.test(n) ? null : [n];
    }
    return '*+?{'.includes(c) ? null : [c];
  };

  const sequence = (): string[] | null => {
    let acc = [''];
    while (i < source.length && source[i] !== '|' && source[i] !== ')') {
      const dot = source[i] === '.';
      let a = atom();
      if (a === null) return null;
      if (a === undefined) continue;
      const q = source[i];
      if (q === '*' || q === '+') {
        i++;
        if (source[i] === '?') i++;
        if (!dot) approximate = true;
        a = ['*'];
      } else if (q === '?') {
        i++;
        a = ['', ...a];
      } else if (q === '{') {
        const m = /^\{(\d+)(,(\d*))?\}/.exec(source.slice(i));
        if (!m) return null;
        i += m[0].length;
        if (m[2] === undefined && Number(m[1]) <= 10 && a.length === 1) a = [a[0]!.repeat(Number(m[1]))];
        else {
          approximate = true;
          a = ['*'];
        }
      }
      acc = product(acc, a);
      if (acc.length > MAX_ALTERNATIVES) return null;
    }
    return acc;
  };

  const out = alternatives();
  if (!out || i < source.length) return null;
  return { globs: [...new Set(out.map((g) => g.replace(/\*{2,}/g, '*')))], approximate };
}
