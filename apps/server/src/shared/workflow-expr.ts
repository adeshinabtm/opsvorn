// The small expression language of workflows: `{{ … }}` templates in step inputs, and the
// conditions of triggers, if, switch and for-each steps. It reads data only (no calls into host
// objects, no assignment, no loops), so viewer-provided input can never execute code.
//
//   trigger.alert.severity == 'critical' and steps.errors.output.value > 5
//   steps.logs.output.logs | pluck('message') | join('\n')
//   upper(trigger.service.name) ~ '-' ~ trigger.alert.id      (~ concatenates strings)

export class ExprError extends Error {
  constructor(
    message: string,
    readonly pos = -1,
  ) {
    super(message);
    this.name = 'ExprError';
  }
}

export type ExprNode =
  | { t: 'lit'; v: unknown }
  | { t: 'id'; name: string }
  | { t: 'member'; obj: ExprNode; key: ExprNode }
  | { t: 'un'; op: '!' | '-'; arg: ExprNode }
  | { t: 'bin'; op: string; l: ExprNode; r: ExprNode }
  | { t: 'cond'; test: ExprNode; yes: ExprNode; no: ExprNode }
  | { t: 'call'; name: string; args: ExprNode[] }
  | { t: 'arr'; items: ExprNode[] };

interface Token {
  k: 'num' | 'str' | 'id' | 'op' | 'end';
  v: string;
  pos: number;
  /** Source word of `and`, `or`, `not` and `in` (they can still be property names after a dot). */
  w?: string;
}

const OPS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '.', ',', '(', ')', '[', ']', '|', '~'];
const WORD_OPS: Record<string, string> = { and: '&&', or: '||', not: '!', in: 'in' };
const MAX_EXPR_LENGTH = 4000;

function tokenize(src: string): Token[] {
  if (src.length > MAX_EXPR_LENGTH) throw new ExprError(`Expression is longer than ${MAX_EXPR_LENGTH} characters`);
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const prev = out[out.length - 1];
    const afterValue = prev && (prev.k === 'id' || prev.k === 'num' || prev.k === 'str' || (prev.k === 'op' && (prev.v === ')' || prev.v === ']')));
    if (/[0-9]/.test(c) || (c === '.' && !afterValue && /[0-9]/.test(src[i + 1] ?? ''))) {
      // After a dot only an index is possible (`items.0.name`), never a decimal.
      const re = prev?.k === 'op' && prev.v === '.' ? /^\d+/ : /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/;
      const m = re.exec(src.slice(i))!;
      out.push({ k: 'num', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      for (; j < src.length && src[j] !== c; j++) {
        if (src[j] === '\\' && j + 1 < src.length) {
          const e = src[++j]!;
          s += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e;
        } else s += src[j];
      }
      if (j >= src.length) throw new ExprError('Unterminated string', i);
      out.push({ k: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i))!;
      const word = m[0];
      if (WORD_OPS[word]) out.push({ k: 'op', v: WORD_OPS[word]!, pos: i, w: word });
      else out.push({ k: 'id', v: word, pos: i });
      i += word.length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExprError(`Unexpected character "${c}"`, i);
    out.push({ k: 'op', v: op === '===' ? '==' : op === '!==' ? '!=' : op, pos: i });
    i += op.length;
  }
  out.push({ k: 'end', v: '', pos: src.length });
  return out;
}

const BINARY: Array<string[]> = [['??'], ['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>=', 'in'], ['~'], ['+', '-'], ['*', '/', '%']];

class Parser {
  private i = 0;
  constructor(private toks: Token[]) {}

  private peek(): Token {
    return this.toks[this.i]!;
  }
  private next(): Token {
    return this.toks[this.i++]!;
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.k === 'op' && t.v === v;
  }
  private expect(v: string): void {
    const t = this.next();
    if (t.k !== 'op' || t.v !== v) throw new ExprError(t.k === 'end' ? `Expected "${v}" at the end` : `Expected "${v}" but found "${t.v}"`, t.pos);
  }

  parse(): ExprNode {
    if (this.peek().k === 'end') throw new ExprError('Empty expression', 0);
    const node = this.pipe();
    const t = this.peek();
    if (t.k !== 'end') throw new ExprError(`Unexpected "${t.v}"`, t.pos);
    return node;
  }

  /** Lowest precedence: `value | filter(args)` applies to everything on its left. */
  private pipe(): ExprNode {
    let node = this.ternary();
    while (this.isOp('|')) {
      this.next();
      const name = this.next();
      if (name.k !== 'id') throw new ExprError('Expected a filter name after "|"', name.pos);
      if (!FILTERS[name.v]) throw new ExprError(`Unknown filter "${name.v}"`, name.pos);
      const args = this.isOp('(') ? this.args() : [];
      node = { t: 'call', name: name.v, args: [node, ...args] };
    }
    return node;
  }

  private ternary(): ExprNode {
    const test = this.binary(0);
    if (!this.isOp('?')) return test;
    this.next();
    const yes = this.ternary();
    this.expect(':');
    const no = this.ternary();
    return { t: 'cond', test, yes, no };
  }

  private binary(level: number): ExprNode {
    if (level >= BINARY.length) return this.unary();
    let l = this.binary(level + 1);
    for (;;) {
      const t = this.peek();
      if (t.k !== 'op' || !BINARY[level]!.includes(t.v)) return l;
      this.next();
      const r = this.binary(level + 1);
      l = { t: 'bin', op: t.v, l, r };
    }
  }

  private unary(): ExprNode {
    if (this.isOp('!')) {
      this.next();
      return { t: 'un', op: '!', arg: this.unary() };
    }
    if (this.isOp('-')) {
      this.next();
      return { t: 'un', op: '-', arg: this.unary() };
    }
    return this.postfix();
  }

  private postfix(): ExprNode {
    let node = this.primary();
    for (;;) {
      if (this.isOp('.')) {
        this.next();
        const name = this.next();
        const key = name.k === 'id' || name.k === 'num' ? name.v : name.w;
        if (key === undefined) throw new ExprError('Expected a property name after "."', name.pos);
        node = { t: 'member', obj: node, key: { t: 'lit', v: key } };
      } else if (this.isOp('[')) {
        this.next();
        const key = this.pipe();
        this.expect(']');
        node = { t: 'member', obj: node, key };
      } else return node;
    }
  }

  private args(): ExprNode[] {
    this.expect('(');
    const args: ExprNode[] = [];
    if (!this.isOp(')')) {
      do args.push(this.pipe());
      while (this.isOp(',') && this.next());
    }
    this.expect(')');
    return args;
  }

  private primary(): ExprNode {
    const t = this.next();
    if (t.k === 'num') return { t: 'lit', v: Number(t.v) };
    if (t.k === 'str') return { t: 'lit', v: t.v };
    if (t.k === 'id') {
      if (t.v === 'true') return { t: 'lit', v: true };
      if (t.v === 'false') return { t: 'lit', v: false };
      if (t.v === 'null') return { t: 'lit', v: null };
      if (this.isOp('(')) {
        if (!FILTERS[t.v]) throw new ExprError(`Unknown function "${t.v}"`, t.pos);
        return { t: 'call', name: t.v, args: this.args() };
      }
      return { t: 'id', name: t.v };
    }
    if (t.k === 'op' && t.v === '(') {
      const node = this.pipe();
      this.expect(')');
      return node;
    }
    if (t.k === 'op' && t.v === '[') {
      const items: ExprNode[] = [];
      if (!this.isOp(']')) {
        do items.push(this.pipe());
        while (this.isOp(',') && this.next());
      }
      this.expect(']');
      return { t: 'arr', items };
    }
    throw new ExprError(t.k === 'end' ? 'Unexpected end of expression' : `Unexpected "${t.v}"`, t.pos);
  }
}

const cache = new Map<string, ExprNode>();

export function parseExpression(src: string): ExprNode {
  const hit = cache.get(src);
  if (hit) return hit;
  const node = new Parser(tokenize(src)).parse();
  if (cache.size > 2000) cache.clear();
  cache.set(src, node);
  return node;
}

// ------------------------------------------------------------------ evaluation

const BLOCKED_KEYS = new Set(['__proto__', 'prototype', 'constructor', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);

/** Own data properties only: nothing inherited from prototypes is reachable. */
export function getProp(obj: unknown, key: unknown): unknown {
  if (obj === null || obj === undefined) return undefined;
  if (typeof key !== 'string' && typeof key !== 'number') return undefined;
  const k = String(key);
  if (BLOCKED_KEYS.has(k)) return undefined;
  if (typeof obj === 'string') {
    if (k === 'length') return obj.length;
    const n = Number(k);
    return Number.isInteger(n) ? obj.at(n) : undefined;
  }
  if (Array.isArray(obj)) {
    if (k === 'length') return obj.length;
    const n = Number(k);
    return Number.isInteger(n) ? obj.at(n) : undefined;
  }
  if (typeof obj !== 'object') return undefined;
  return Object.prototype.hasOwnProperty.call(obj, k) ? (obj as Record<string, unknown>)[k] : undefined;
}

/** Empty strings, lists and objects are false, like in most template languages. */
export function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v) && !(typeof v === 'number' && Number.isNaN(v));
}

const isNumeric = (v: unknown): boolean => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if ((typeof a === 'number' || typeof b === 'number') && isNumeric(a) && isNumeric(b)) return Number(a) === Number(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return String(a) === String(b);
  if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

function compare(op: string, a: unknown, b: unknown): boolean {
  let x: number | string;
  let y: number | string;
  if (isNumeric(a) && isNumeric(b)) {
    x = Number(a);
    y = Number(b);
  } else if (typeof a === 'string' && typeof b === 'string') {
    x = a;
    y = b;
  } else return false;
  return op === '<' ? x < y : op === '<=' ? x <= y : op === '>' ? x > y : x >= y;
}

function contains(container: unknown, item: unknown): boolean {
  if (typeof container === 'string') return item !== null && item !== undefined && container.includes(stringify(item));
  if (Array.isArray(container)) return container.some((x) => looseEqual(x, item));
  if (container && typeof container === 'object') return typeof item === 'string' && Object.prototype.hasOwnProperty.call(container, item);
  return false;
}

const num = (v: unknown): number => (v === null || v === undefined || v === '' ? 0 : Number(v));
const finite = (n: number): number | null => (Number.isFinite(n) ? n : null);

function arith(op: string, a: unknown, b: unknown): unknown {
  if (op === '+') {
    if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
    if (typeof a === 'string' || typeof b === 'string') {
      if (isNumeric(a) && isNumeric(b) && typeof a !== typeof b) return finite(Number(a) + Number(b));
      return stringify(a) + stringify(b);
    }
    return finite(num(a) + num(b));
  }
  const x = num(a);
  const y = num(b);
  if (op === '-') return finite(x - y);
  if (op === '*') return finite(x * y);
  if (op === '/') return y === 0 ? null : finite(x / y);
  return y === 0 ? null : finite(x % y);
}

export type Scope = Record<string, unknown>;

export function evaluate(node: ExprNode, scope: Scope): unknown {
  switch (node.t) {
    case 'lit':
      return node.v;
    case 'id':
      return getProp(scope, node.name);
    case 'member':
      return getProp(evaluate(node.obj, scope), evaluate(node.key, scope));
    case 'un': {
      const v = evaluate(node.arg, scope);
      return node.op === '!' ? !truthy(v) : finite(-num(v));
    }
    case 'cond':
      return truthy(evaluate(node.test, scope)) ? evaluate(node.yes, scope) : evaluate(node.no, scope);
    case 'arr':
      return node.items.map((n) => evaluate(n, scope));
    case 'call': {
      const fn = FILTERS[node.name];
      if (!fn) throw new ExprError(`Unknown function "${node.name}"`);
      return fn(...node.args.map((a) => evaluate(a, scope)));
    }
    case 'bin': {
      if (node.op === '&&') {
        const l = evaluate(node.l, scope);
        return truthy(l) ? evaluate(node.r, scope) : l;
      }
      if (node.op === '||') {
        const l = evaluate(node.l, scope);
        return truthy(l) ? l : evaluate(node.r, scope);
      }
      if (node.op === '??') {
        const l = evaluate(node.l, scope);
        return l === null || l === undefined ? evaluate(node.r, scope) : l;
      }
      const l = evaluate(node.l, scope);
      const r = evaluate(node.r, scope);
      switch (node.op) {
        case '==':
          return looseEqual(l, r);
        case '!=':
          return !looseEqual(l, r);
        case '<':
        case '<=':
        case '>':
        case '>=':
          return compare(node.op, l, r);
        case 'in':
          return contains(r, l);
        case '~':
          return stringify(l) + stringify(r);
        default:
          return arith(node.op, l, r);
      }
    }
  }
}

export function evalExpression(src: string, scope: Scope): unknown {
  return evaluate(parseExpression(src), scope);
}

// ------------------------------------------------------------------ functions / filters

/** Text form of a value inside a template: objects become JSON, null and undefined become "". */
export function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : typeof v === 'object' ? Object.values(v) : [v]);
const nums = (v: unknown): number[] => list(v).filter(isNumeric).map(Number);
const round = (v: unknown, digits: unknown = 0): number | null => {
  if (!isNumeric(v)) return null;
  const f = 10 ** Math.min(10, Math.max(0, Math.trunc(num(digits))));
  return Math.round(Number(v) * f) / f;
};

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [d && `${d}d`, h && `${h}h`, m && `${m}m`, s < 3600 && s % 60 && `${s % 60}s`].filter(Boolean);
  return parts.join(' ') || '0s';
}

export const FILTERS: Record<string, (...args: unknown[]) => unknown> = {
  default: (v, d) => (v === null || v === undefined || v === '' ? d : v),
  upper: (v) => stringify(v).toUpperCase(),
  lower: (v) => stringify(v).toLowerCase(),
  trim: (v) => stringify(v).trim(),
  capitalize: (v) => {
    const s = stringify(v);
    return s.charAt(0).toUpperCase() + s.slice(1);
  },
  truncate: (v, n = 80) => {
    const s = stringify(v);
    const max = Math.max(1, Math.trunc(num(n)));
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  },
  replace: (v, from, to = '') => stringify(v).split(stringify(from)).join(stringify(to)),
  split: (v, sep = ',') => stringify(v).split(stringify(sep)),
  join: (v, sep = ', ') => list(v).map(stringify).join(stringify(sep)),
  length: (v) => (typeof v === 'string' || Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0),
  len: (v) => FILTERS.length!(v),
  contains: (v, item) => contains(v, item),
  startsWith: (v, p) => stringify(v).startsWith(stringify(p)),
  endsWith: (v, p) => stringify(v).endsWith(stringify(p)),
  matches: (v, pattern) => {
    try {
      return new RegExp(stringify(pattern).slice(0, 500)).test(stringify(v).slice(0, 100_000));
    } catch {
      throw new ExprError(`Invalid pattern ${stringify(pattern)}`);
    }
  },
  json: (v) => (v === undefined ? 'null' : JSON.stringify(v)),
  pretty: (v) => (v === undefined ? 'null' : JSON.stringify(v, null, 2)),
  fromJson: (v) => {
    try {
      return JSON.parse(stringify(v));
    } catch {
      return null;
    }
  },
  number: (v) => (isNumeric(v) ? Number(v) : null),
  string: (v) => stringify(v),
  bool: (v) => truthy(v),
  int: (v) => (isNumeric(v) ? Math.trunc(Number(v)) : null),
  round,
  floor: (v) => (isNumeric(v) ? Math.floor(Number(v)) : null),
  ceil: (v) => (isNumeric(v) ? Math.ceil(Number(v)) : null),
  abs: (v) => (isNumeric(v) ? Math.abs(Number(v)) : null),
  percent: (v, digits = 1) => (isNumeric(v) ? `${round(Number(v) * 100, digits)}%` : ''),
  min: (...a) => {
    const xs = a.length === 1 ? nums(a[0]) : a.filter(isNumeric).map(Number);
    return xs.length ? Math.min(...xs) : null;
  },
  max: (...a) => {
    const xs = a.length === 1 ? nums(a[0]) : a.filter(isNumeric).map(Number);
    return xs.length ? Math.max(...xs) : null;
  },
  sum: (v) => nums(v).reduce((a, b) => a + b, 0),
  avg: (v) => {
    const xs = nums(v);
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  },
  first: (v) => (typeof v === 'string' ? v.charAt(0) : list(v)[0]),
  last: (v) => (typeof v === 'string' ? v.slice(-1) : list(v).at(-1)),
  slice: (v, start = 0, end) => {
    const s = Math.trunc(num(start));
    const e = end === undefined || end === null ? undefined : Math.trunc(num(end));
    return typeof v === 'string' ? v.slice(s, e) : list(v).slice(s, e);
  },
  reverse: (v) => (typeof v === 'string' ? [...v].reverse().join('') : [...list(v)].reverse()),
  sort: (v, key) =>
    [...list(v)].sort((a, b) => {
      const x = key === undefined ? a : getProp(a, key);
      const y = key === undefined ? b : getProp(b, key);
      return compare('<', x, y) ? -1 : compare('>', x, y) ? 1 : 0;
    }),
  unique: (v) => {
    const seen = new Set<string>();
    return list(v).filter((x) => {
      const k = JSON.stringify(x) ?? 'undefined';
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  },
  compact: (v) => list(v).filter((x) => x !== null && x !== undefined && x !== ''),
  pluck: (v, key) => list(v).map((x) => getProp(x, key)),
  where: (v, key, value) => list(v).filter((x) => (value === undefined ? truthy(getProp(x, key)) : looseEqual(getProp(x, key), value))),
  count: (v, key, value) => (key === undefined ? list(v).length : (FILTERS.where!(v, key, value) as unknown[]).length),
  keys: (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : []),
  values: (v) => (v && typeof v === 'object' ? Object.values(v) : []),
  get: (v, path) => stringify(path).split('.').reduce<unknown>((o, k) => getProp(o, k), v),
  urlencode: (v) => encodeURIComponent(stringify(v)),
  now: () => new Date().toISOString(),
  date: (v) => {
    const d = v === undefined || v === null || v === '' ? new Date() : new Date(isNumeric(v) ? Number(v) : stringify(v));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  },
  timestamp: (v) => {
    const d = v === undefined || v === null || v === '' ? new Date() : new Date(isNumeric(v) ? Number(v) : stringify(v));
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  },
  ago: (v) => {
    const t = new Date(isNumeric(v) ? Number(v) : stringify(v)).getTime();
    return Number.isNaN(t) ? '' : `${formatDuration((Date.now() - t) / 1000)} ago`;
  },
  duration: (v) => (isNumeric(v) ? formatDuration(Number(v)) : ''),
  if: (c, a, b = null) => (truthy(c) ? a : b),
};

/** Function names with a one-line description, for the editor's reference panel. */
export const FILTER_DOCS: Array<[string, string]> = [
  ['default(v, fallback)', 'fallback when v is null or empty'],
  ['upper / lower / trim / capitalize', 'change text'],
  ['truncate(n)', 'shorten text to n characters'],
  ['replace(from, to) / split(sep) / join(sep)', 'text and list conversion'],
  ['length / count(key?, value?)', 'size of a list, text or object'],
  ['contains(x) / x in list', 'membership test'],
  ['startsWith / endsWith / matches(regex)', 'text tests'],
  ['json / pretty / fromJson', 'JSON encoding'],
  ['number / int / round(digits) / floor / ceil / abs / percent', 'numbers'],
  ['min / max / sum / avg', 'aggregate a list of numbers'],
  ['first / last / slice(a, b) / reverse / sort(key?) / unique / compact', 'lists'],
  ['pluck(key) / where(key, value?)', 'map or filter a list of objects'],
  ['keys / values / get(path)', 'objects'],
  ['now() / date(v) / timestamp(v) / ago(v) / duration(seconds)', 'time'],
  ['if(cond, a, b)', 'inline choice (or cond ? a : b)'],
];

// ------------------------------------------------------------------ templates

export type TemplatePart = string | { expr: string; node: ExprNode; pos: number };

/** Finds the `}}` that closes an expression, skipping quoted strings. */
function closeIndex(src: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '}' && src[i + 1] === '}') return i;
  }
  return -1;
}

export function parseTemplate(src: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{{', i);
    if (open < 0) {
      parts.push(src.slice(i));
      break;
    }
    if (open > i) parts.push(src.slice(i, open));
    const close = closeIndex(src, open + 2);
    if (close < 0) throw new ExprError('"{{" is never closed with "}}"', open);
    const expr = src.slice(open + 2, close).trim();
    try {
      parts.push({ expr, node: parseExpression(expr), pos: open });
    } catch (err) {
      if (err instanceof ExprError) throw new ExprError(`${err.message} in {{ ${expr} }}`, open);
      throw err;
    }
    i = close + 2;
  }
  return parts;
}

export const hasTemplate = (v: unknown): boolean => typeof v === 'string' && v.includes('{{');

/**
 * Renders a template. A string that is exactly one `{{ expr }}` keeps the value's type (a number,
 * a list, an object); anything else renders to text.
 */
export function renderTemplate(src: string, scope: Scope): unknown {
  if (!src.includes('{{')) return src;
  const parts = parseTemplate(src);
  if (parts.length === 1 && typeof parts[0] !== 'string') return evaluate(parts[0]!.node, scope);
  return parts.map((p) => (typeof p === 'string' ? p : stringify(evaluate(p.node, scope)))).join('');
}

export function renderText(src: string, scope: Scope): string {
  return stringify(renderTemplate(src, scope));
}

/** Renders every string inside a JSON-like value. Rendered values are never rendered again. */
export function renderDeep(value: unknown, scope: Scope, depth = 0): unknown {
  if (depth > 20) return value;
  if (typeof value === 'string') return renderTemplate(value, scope);
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, scope, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = renderDeep(v, scope, depth + 1);
    return out;
  }
  return value;
}

/** Error message for an invalid template or expression, or null when it parses. */
export function templateError(src: string): string | null {
  try {
    parseTemplate(src);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export function expressionError(src: string): string | null {
  try {
    parseExpression(src);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Dotted paths an expression reads, e.g. "steps.query.output.value" (computed keys end the path). */
export function expressionRefs(node: ExprNode, out: string[] = []): string[] {
  const path = (n: ExprNode): string | null => {
    if (n.t === 'id') return n.name;
    if (n.t === 'member') {
      const base = path(n.obj);
      if (base === null) return null;
      return n.key.t === 'lit' && (typeof n.key.v === 'string' || typeof n.key.v === 'number') ? `${base}.${n.key.v}` : base;
    }
    return null;
  };
  const p = path(node);
  if (p !== null) {
    out.push(p);
    if (node.t === 'member') {
      // Computed keys (`a[b.c]`) read their key expression too.
      let n: ExprNode = node;
      while (n.t === 'member') {
        if (n.key.t !== 'lit') expressionRefs(n.key, out);
        n = n.obj;
      }
    }
    return out;
  }
  switch (node.t) {
    case 'member':
      expressionRefs(node.obj, out);
      expressionRefs(node.key, out);
      break;
    case 'un':
      expressionRefs(node.arg, out);
      break;
    case 'bin':
      expressionRefs(node.l, out);
      expressionRefs(node.r, out);
      break;
    case 'cond':
      expressionRefs(node.test, out);
      expressionRefs(node.yes, out);
      expressionRefs(node.no, out);
      break;
    case 'call':
    case 'arr':
      for (const n of node.t === 'call' ? node.args : node.items) expressionRefs(n, out);
      break;
  }
  return out;
}

/** Paths read by every `{{ … }}` inside a JSON-like value (invalid templates are skipped). */
export function templateRefs(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 20) return out;
  if (typeof value === 'string') {
    if (!value.includes('{{')) return out;
    try {
      for (const p of parseTemplate(value)) if (typeof p !== 'string') expressionRefs(p.node, out);
    } catch {
      // reported by validation
    }
  } else if (Array.isArray(value)) for (const v of value) templateRefs(v, out, depth + 1);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) templateRefs(v, out, depth + 1);
  return out;
}
