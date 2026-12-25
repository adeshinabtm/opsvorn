// App expressions: the language of app definitions (component properties, query and action
// inputs, event handlers). It is a compatible superset of the workflows language
// (shared/workflow-expr.ts): every workflows expression means the same here, plus
//
//   { title: alert.title, sev }                              object literals (with shorthand keys)
//   context.alert?.title                                     optional chaining (reads are null-safe anyway)
//   rows.filter(r => r.status == 'firing').map(r => r.id)    lambdas, only as arguments of list helpers
//   query1.data.length.formatNumber()                        method calls: x.fn(a) is fn(x, a)
//
// Safety: a hand-written tokenizer, parser and interpreter (no eval, no Function, no calls into
// host methods), own data properties only (no __proto__, constructor or prototype), no assignment
// and no loops or recursion, and every evaluation runs inside a Budget that caps steps, time,
// text and list sizes and total allocation. Regular expressions use a linear-time matcher. The same
// code runs in the browser (editor preview, component properties) and on the server (action inputs).

import { compileRegex, RegexError, regexTest } from './appbuilder-regex';
import { getProp, truthy } from './workflow-expr';

export { getProp, truthy };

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
  | { t: 'arr'; items: ExprNode[] }
  | { t: 'obj'; entries: Array<[string, ExprNode]> }
  | { t: 'fn'; params: string[]; body: ExprNode };

type LambdaNode = Extract<ExprNode, { t: 'fn' }>;

export const EXPR_LIMITS = { length: 4000, template: 100_000, depth: 48, regexInput: 100_000 };

/** Keys that are never readable or writable, whatever the object. */
export const BLOCKED_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);

// ------------------------------------------------------------------ tokens

interface Token {
  k: 'num' | 'str' | 'id' | 'op' | 'end';
  v: string;
  pos: number;
  /** Source word of `and`, `or`, `not` and `in` (they can still be property names after a dot). */
  w?: string;
}

const OPS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '=>', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '.', ',', '(', ')', '[', ']', '{', '}', '|', '~'];
const WORD_OPS = new Map([
  ['and', '&&'],
  ['or', '||'],
  ['not', '!'],
  ['in', 'in'],
]);

function tokenize(src: string): Token[] {
  if (src.length > EXPR_LIMITS.length) throw new ExprError(`Expression is longer than ${EXPR_LIMITS.length} characters`);
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const prev = out[out.length - 1];
    const afterValue = prev && (prev.k === 'id' || prev.k === 'num' || prev.k === 'str' || (prev.k === 'op' && (prev.v === ')' || prev.v === ']' || prev.v === '}')));
    if (/[0-9]/.test(c) || (c === '.' && !afterValue && /[0-9]/.test(src[i + 1] ?? ''))) {
      // After a dot only an index is possible (`items.0.name`), never a decimal.
      const afterDot = prev?.k === 'op' && (prev.v === '.' || prev.v === '?.');
      const m = (afterDot ? /^\d+/ : /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/).exec(src.slice(i, i + 400))!;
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
      const word = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 400))![0];
      const op = WORD_OPS.get(word);
      out.push(op ? { k: 'op', v: op, pos: i, w: word } : { k: 'id', v: word, pos: i });
      i += word.length;
      continue;
    }
    let op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExprError(`Unexpected character "${c}"`, i);
    // `a ?.5 : 1` is a ternary with a decimal, as in JavaScript.
    if (op === '?.' && /[0-9]/.test(src[i + 2] ?? '')) op = '?';
    out.push({ k: 'op', v: op === '===' ? '==' : op === '!==' ? '!=' : op, pos: i });
    i += op.length;
  }
  out.push({ k: 'end', v: '', pos: src.length });
  return out;
}

// ------------------------------------------------------------------ parser

const LAMBDA_ONLY = 'x => … can only be passed to list functions such as map and filter';
const BINARY: string[][] = [['??'], ['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>=', 'in'], ['~'], ['+', '-'], ['*', '/', '%']];
const RESERVED = new Set(['true', 'false', 'null']);

class Parser {
  private i = 0;
  private depth = 0;
  constructor(private toks: Token[]) {}

  private peek(offset = 0): Token {
    return this.toks[Math.min(this.i + offset, this.toks.length - 1)]!;
  }
  private next(): Token {
    return this.toks[this.i++]!;
  }
  private isOp(v: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.k === 'op' && t.v === v;
  }
  private expect(v: string): void {
    const t = this.next();
    if (t.k !== 'op' || t.v !== v) throw new ExprError(t.k === 'end' ? `Expected "${v}" at the end` : `Expected "${v}" but found "${t.v}"`, t.pos);
  }
  private nest<T>(f: () => T): T {
    if (++this.depth > EXPR_LIMITS.depth) throw new ExprError(`Expression is nested more than ${EXPR_LIMITS.depth} levels deep`, this.peek().pos);
    try {
      return f();
    } finally {
      this.depth--;
    }
  }

  parse(): ExprNode {
    if (this.peek().k === 'end') throw new ExprError('Empty expression', 0);
    const node = this.pipe();
    const t = this.peek();
    if (t.k !== 'end') throw new ExprError(t.k === 'op' && t.v === '=>' ? LAMBDA_ONLY : `Unexpected "${t.v}"`, t.pos);
    return node;
  }

  /** Lowest precedence: `value | fn(args)` applies to everything on its left. */
  private pipe(): ExprNode {
    return this.nest(() => {
      let node = this.ternary();
      while (this.isOp('|')) {
        this.next();
        const name = this.next();
        if (name.k !== 'id') throw new ExprError('Expected a filter name after "|"', name.pos);
        if (!FUNCTIONS.has(name.v)) throw new ExprError(`Unknown filter "${name.v}"`, name.pos);
        const args = this.isOp('(') ? this.args(name.v, 1) : [];
        node = { t: 'call', name: name.v, args: [node, ...args] };
      }
      return node;
    });
  }

  private ternary(): ExprNode {
    const test = this.binary(0);
    if (!this.isOp('?')) return test;
    this.next();
    const yes = this.nest(() => this.ternary());
    this.expect(':');
    const no = this.nest(() => this.ternary());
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
    if (this.isOp('!') || this.isOp('-')) {
      const op = this.next().v as '!' | '-';
      return { t: 'un', op, arg: this.nest(() => this.unary()) };
    }
    return this.postfix();
  }

  private postfix(): ExprNode {
    let node = this.primary();
    for (;;) {
      if (this.isOp('.') || this.isOp('?.')) {
        const dot = this.next();
        if (dot.v === '?.' && this.isOp('[')) {
          node = { t: 'member', obj: node, key: this.index() };
          continue;
        }
        const name = this.next();
        const key = name.k === 'id' || name.k === 'num' ? name.v : name.w;
        if (key === undefined) throw new ExprError(`Expected a property name after "${dot.v}"`, name.pos);
        if (name.k === 'id' && this.isOp('(')) {
          // Method syntax: `x.fn(a)` is `fn(x, a)`. Only functions from the library can be called.
          if (!FUNCTIONS.has(key)) throw new ExprError(`Unknown function "${key}"`, name.pos);
          node = { t: 'call', name: key, args: [node, ...this.args(key, 1)] };
          continue;
        }
        node = { t: 'member', obj: node, key: { t: 'lit', v: key } };
      } else if (this.isOp('[')) node = { t: 'member', obj: node, key: this.index() };
      else return node;
    }
  }

  private index(): ExprNode {
    this.expect('[');
    const key = this.pipe();
    this.expect(']');
    return key;
  }

  /** Whether the tokens ahead start a lambda: `x =>`, `() =>` or `(a, b) =>`. */
  private lambdaAhead(): boolean {
    if (this.peek().k === 'id' && this.isOp('=>', 1)) return true;
    if (!this.isOp('(')) return false;
    let j = 1;
    if (this.isOp(')', j)) return this.isOp('=>', j + 1);
    for (;;) {
      if (this.peek(j).k !== 'id') return false;
      j++;
      if (this.isOp(',', j)) {
        j++;
        continue;
      }
      return this.isOp(')', j) && this.isOp('=>', j + 1);
    }
  }

  /** A lambda argument: only the second argument of a list function (`map(list, x => …)`). */
  private lambda(fn: string, index: number): LambdaNode {
    const start = this.peek();
    if (!LAMBDA_FUNCTIONS.has(fn)) throw new ExprError(`"${fn}" does not take a function; x => … works with ${[...LAMBDA_FUNCTIONS].join(', ')}`, start.pos);
    if (index !== 1) throw new ExprError(`The function (x => …) must be the list's first argument to ${fn}: list.${fn}(x => …)`, start.pos);
    const params: string[] = [];
    if (this.peek().k === 'id') params.push(this.next().v);
    else {
      this.expect('(');
      while (!this.isOp(')')) {
        params.push(this.next().v);
        if (this.isOp(',')) this.next();
      }
      this.expect(')');
    }
    for (const p of params) if (RESERVED.has(p) || BLOCKED_KEYS.has(p)) throw new ExprError(`"${p}" cannot be a parameter name`, start.pos);
    this.expect('=>');
    return { t: 'fn', params, body: this.pipe() };
  }

  /** Call arguments; `offset` is 1 when the first argument is implicit (`x.fn(…)` and `x | fn(…)`). */
  private args(fn: string, offset: number): ExprNode[] {
    this.expect('(');
    const args: ExprNode[] = [];
    if (!this.isOp(')')) {
      do args.push(this.lambdaAhead() ? this.lambda(fn, offset + args.length) : this.pipe());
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
        if (!FUNCTIONS.has(t.v)) throw new ExprError(`Unknown function "${t.v}"`, t.pos);
        return { t: 'call', name: t.v, args: this.args(t.v, 0) };
      }
      if (this.isOp('=>')) throw new ExprError(LAMBDA_ONLY, t.pos);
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
        do {
          if (this.isOp(']')) break;
          items.push(this.pipe());
        } while (this.isOp(',') && this.next());
      }
      this.expect(']');
      return { t: 'arr', items };
    }
    if (t.k === 'op' && t.v === '{') return this.object();
    throw new ExprError(t.k === 'end' ? 'Unexpected end of expression' : `Unexpected "${t.v}"`, t.pos);
  }

  private object(): ExprNode {
    const entries: Array<[string, ExprNode]> = [];
    if (!this.isOp('}')) {
      do {
        if (this.isOp('}')) break;
        const k = this.next();
        const key = k.k === 'id' || k.k === 'str' || k.k === 'num' ? k.v : k.k === 'op' ? k.w : undefined;
        if (key === undefined) throw new ExprError('Expected a property name', k.pos);
        if (BLOCKED_KEYS.has(key)) throw new ExprError(`"${key}" cannot be used as a property name`, k.pos);
        if (this.isOp(':')) {
          this.next();
          entries.push([key, this.pipe()]);
        } else if (k.k === 'id' && !RESERVED.has(key)) entries.push([key, { t: 'id', name: key }]);
        else throw new ExprError(`Expected ":" after "${key}"`, this.peek().pos);
      } while (this.isOp(',') && this.next());
    }
    this.expect('}');
    return { t: 'obj', entries };
  }
}

/** A parse cache bounded by entries and by the total length of what it holds. */
class ParseCache<T> {
  private readonly map = new Map<string, T>();
  private chars = 0;
  constructor(
    private readonly maxEntries: number,
    private readonly maxChars: number,
  ) {}
  get(src: string): T | undefined {
    return this.map.get(src);
  }
  set(src: string, value: T): void {
    if (src.length > this.maxChars / 50) return;
    if (this.map.size >= this.maxEntries || this.chars + src.length > this.maxChars) {
      this.map.clear();
      this.chars = 0;
    }
    this.map.set(src, value);
    this.chars += src.length;
  }
}

const cache = new ParseCache<ExprNode>(2000, 400_000);

export function parseExpression(src: string): ExprNode {
  const hit = cache.get(src);
  if (hit) return hit;
  const node = new Parser(tokenize(src)).parse();
  cache.set(src, node);
  return node;
}

// ------------------------------------------------------------------ budget

export interface ExprLimits {
  /** Interpreter steps (nodes evaluated, plus list items and regex work done by functions). */
  maxSteps?: number;
  timeoutMs?: number;
  /** Longest text one value may be, in characters. */
  maxText?: number;
  /** Longest list one value may be. */
  maxItems?: number;
  /** Characters and list items created in total. */
  maxAlloc?: number;
}

export const DEFAULT_EXPR_LIMITS: Required<ExprLimits> = { maxSteps: 250_000, timeoutMs: 250, maxText: 1_000_000, maxItems: 100_000, maxAlloc: 20_000_000 };

const fmtInt = (n: number) => formatNumber(n, 0);

/** The work one evaluation (or a set of evaluations sharing it) may do. */
export class Budget {
  readonly limits: Required<ExprLimits>;
  steps = 0;
  allocated = 0;
  private readonly deadline: number;
  private nextClock = 256;

  constructor(limits: ExprLimits = {}) {
    this.limits = { ...DEFAULT_EXPR_LIMITS, ...limits };
    this.deadline = Date.now() + this.limits.timeoutMs;
  }

  tick(n = 1): void {
    this.steps += n;
    if (this.steps > this.limits.maxSteps) throw new ExprError(`Expression does too much work (more than ${fmtInt(this.limits.maxSteps)} steps)`);
    if (this.steps >= this.nextClock) {
      this.nextClock = this.steps + 256;
      if (Date.now() > this.deadline) throw new ExprError(`Expression took longer than ${fmtInt(this.limits.timeoutMs)} ms`);
    }
  }

  /** Refuses a text or list before building it when it would be too long. */
  guard(size: number, kind: 'text' | 'list'): void {
    const max = kind === 'text' ? this.limits.maxText : this.limits.maxItems;
    if (!(size <= max)) throw new ExprError(kind === 'text' ? `Text would be longer than ${fmtInt(max)} characters` : `List would be longer than ${fmtInt(max)} items`);
  }

  /** Accounts for a value that was built. */
  charge(v: unknown): unknown {
    const size = typeof v === 'string' ? v.length : Array.isArray(v) ? v.length : 0;
    if (!size) return v;
    this.guard(size, typeof v === 'string' ? 'text' : 'list');
    this.allocated += size;
    if (this.allocated > this.limits.maxAlloc) throw new ExprError(`Expression builds too much data (more than ${fmtInt(this.limits.maxAlloc)} characters and items)`);
    this.tick(1 + (size >> 6));
    return v;
  }
}

// ------------------------------------------------------------------ evaluation

export type Scope = Record<string, unknown>;

interface Env {
  root: Scope;
  locals: Map<string, unknown> | null;
}

/** A lambda passed to a list function. It never escapes: only those functions can call it. */
class Lambda {
  constructor(
    readonly node: LambdaNode,
    readonly env: Env,
  ) {}
}

let active: Budget | null = null;
const budget = (): Budget => active ?? new Budget();

/**
 * JSON text like JSON.stringify (same output for plain data), but every node is charged to the
 * budget and the text is capped, so deep or shared structures (`[x, x]` nested many times) can't
 * blow up. Only own enumerable properties are read; no toJSON or other host method is called
 * (Dates are written as ISO text).
 */
function toJson(v: unknown, indent = 0): string {
  const b = budget();
  const max = b.limits.maxText;
  const parts: string[] = [];
  let size = 0;
  const emit = (s: string): void => {
    size += s.length;
    if (size > max) throw new ExprError(`Text would be longer than ${fmtInt(max)} characters`);
    parts.push(s);
  };
  const absent = (x: unknown) => x === undefined || typeof x === 'function' || typeof x === 'symbol';
  const write = (x: unknown, depth: number): void => {
    b.tick();
    if (depth > 100) throw new ExprError('Value is nested too deeply to turn into text');
    if (x === null || absent(x)) return emit('null');
    if (typeof x === 'string') return emit(JSON.stringify(x));
    if (typeof x === 'number') return emit(Number.isFinite(x) ? String(x) : 'null');
    if (typeof x === 'boolean' || typeof x === 'bigint') return emit(String(x));
    if (x instanceof Date) return emit(Number.isNaN(x.getTime()) ? 'null' : JSON.stringify(x.toISOString()));
    const inner = indent ? `\n${' '.repeat(indent * (depth + 1))}` : '';
    const outer = indent ? `\n${' '.repeat(indent * depth)}` : '';
    if (Array.isArray(x)) {
      if (!x.length) return emit('[]');
      emit('[');
      for (let i = 0; i < x.length; i++) {
        emit(i ? `,${inner}` : inner);
        write(absent(x[i]) ? null : x[i], depth + 1);
      }
      return emit(`${outer}]`);
    }
    const obj = x as Record<string, unknown>;
    let first = true;
    emit('{');
    for (const k of Object.keys(obj)) {
      if (absent(obj[k])) continue;
      emit(`${first ? '' : ','}${inner}${JSON.stringify(k)}${indent ? ': ' : ':'}`);
      first = false;
      write(obj[k], depth + 1);
    }
    emit(first ? '}' : `${outer}}`);
  };
  write(v, 0);
  return parts.join('');
}

/**
 * Text of a value, as the workflows language writes it: '' for null, strings as they are, numbers
 * and booleans as text, lists and objects as compact JSON (bounded, see toJson).
 */
export function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return toJson(v);
}

/** Charges a scan over text that doesn't build anything (one step per 256 characters). */
const scan = (s: string): string => {
  if (s.length > 255) budget().tick(s.length >> 8);
  return s;
};

const isNumeric = (v: unknown): boolean => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
const num = (v: unknown): number => (v === null || v === undefined || v === '' ? 0 : Number(v));
const finite = (n: number): number | null => (Number.isFinite(n) ? n : null);

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if ((typeof a === 'number' || typeof b === 'number') && isNumeric(a) && isNumeric(b)) return Number(a) === Number(b);
  if (typeof a === 'boolean' || typeof b === 'boolean') return String(a) === String(b);
  if (a && b && typeof a === 'object' && typeof b === 'object') return stringify(a) === stringify(b);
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
  if (typeof container === 'string') return item !== null && item !== undefined && scan(container).includes(stringify(item));
  if (Array.isArray(container)) {
    budget().tick(container.length);
    return container.some((x) => looseEqual(x, item));
  }
  if (container && typeof container === 'object') return typeof item === 'string' && Object.prototype.hasOwnProperty.call(container, item);
  return false;
}

function concatText(a: unknown, b: unknown): string {
  const x = stringify(a);
  const y = stringify(b);
  budget().guard(x.length + y.length, 'text');
  return budget().charge(x + y) as string;
}

function arith(op: string, a: unknown, b: unknown): unknown {
  if (op === '+') {
    if (Array.isArray(a) && Array.isArray(b)) {
      budget().guard(a.length + b.length, 'list');
      return budget().charge([...a, ...b]);
    }
    if (typeof a === 'string' || typeof b === 'string') {
      if (isNumeric(a) && isNumeric(b) && typeof a !== typeof b) return finite(Number(a) + Number(b));
      return concatText(a, b);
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

const lookup = (env: Env, name: string): unknown => (env.locals?.has(name) ? env.locals.get(name) : getProp(env.root, name));

function ev(node: ExprNode, env: Env): unknown {
  const b = budget();
  b.tick();
  switch (node.t) {
    case 'lit':
      return node.v;
    case 'id':
      return lookup(env, node.name);
    case 'member':
      return getProp(ev(node.obj, env), ev(node.key, env));
    case 'un': {
      const v = ev(node.arg, env);
      return node.op === '!' ? !truthy(v) : finite(-num(v));
    }
    case 'cond':
      return truthy(ev(node.test, env)) ? ev(node.yes, env) : ev(node.no, env);
    case 'arr':
      return b.charge(node.items.map((n) => ev(n, env)));
    case 'obj': {
      const out: Record<string, unknown> = {};
      for (const [k, n] of node.entries) out[k] = ev(n, env);
      return out;
    }
    case 'fn':
      throw new ExprError(LAMBDA_ONLY);
    case 'call': {
      const fn = FUNCTIONS.get(node.name);
      if (!fn) throw new ExprError(`Unknown function "${node.name}"`);
      const args = node.args.map((a) => (a.t === 'fn' ? new Lambda(a, env) : ev(a, env)));
      return b.charge(fn(...args));
    }
    case 'bin': {
      if (node.op === '&&') {
        const l = ev(node.l, env);
        return truthy(l) ? ev(node.r, env) : l;
      }
      if (node.op === '||') {
        const l = ev(node.l, env);
        return truthy(l) ? l : ev(node.r, env);
      }
      if (node.op === '??') {
        const l = ev(node.l, env);
        return l === null || l === undefined ? ev(node.r, env) : l;
      }
      const l = ev(node.l, env);
      const r = ev(node.r, env);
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
          return concatText(l, r);
        default:
          return arith(node.op, l, r);
      }
    }
  }
}

function callLambda(f: Lambda, args: unknown[]): unknown {
  const locals = new Map(f.env.locals ?? []);
  f.node.params.forEach((p, i) => locals.set(p, args[i]));
  return ev(f.node.body, { root: f.env.root, locals });
}

/**
 * Evaluates a parsed expression. Every failure, including exhausted budgets and host errors such
 * as a stack overflow, is reported as an ExprError.
 */
export function evaluate(node: ExprNode, scope: Scope, within: Budget = new Budget()): unknown {
  const prev = active;
  active = within;
  try {
    return ev(node, { root: scope, locals: null });
  } catch (err) {
    if (err instanceof ExprError) throw err;
    if (err instanceof RangeError) throw new ExprError('Expression is too complex to evaluate');
    throw new ExprError(`Expression failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    active = prev;
  }
}

export function evalExpression(src: string, scope: Scope, within?: Budget): unknown {
  return evaluate(parseExpression(src), scope, within);
}

// ------------------------------------------------------------------ function library

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : typeof v === 'object' ? Object.values(v) : [v]);
/** A list for a function that walks it, charging one step per item. */
const walk = (v: unknown): unknown[] => {
  const xs = list(v);
  budget().tick(xs.length);
  return xs;
};
const nums = (v: unknown): number[] => walk(v).filter(isNumeric).map(Number);
const intOf = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Math.trunc(num(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const round = (v: unknown, digits: unknown = 0): number | null => {
  if (!isNumeric(v)) return null;
  const f = 10 ** Math.min(10, Math.max(0, Math.trunc(num(digits))));
  return Math.round(Number(v) * f) / f;
};
const minOf = (xs: number[]) => (xs.length ? xs.reduce((a, b) => (b < a ? b : a)) : null);
const maxOf = (xs: number[]) => (xs.length ? xs.reduce((a, b) => (b > a ? b : a)) : null);
const getPath = (v: unknown, path: unknown): unknown =>
  stringify(path)
    .slice(0, 1000)
    .split('.')
    .reduce<unknown>((o, k) => getProp(o, k), v);

function formatSeconds(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const parts = [d && `${d}d`, h && `${h}h`, m && `${m}m`, s < 3600 && s % 60 && `${s % 60}s`].filter(Boolean);
  return parts.join(' ') || '0s';
}

/** "12,345.68": the same output in every browser and on the server (no locale data). */
export function formatNumber(v: unknown, digits: unknown = 0): string {
  if (!isNumeric(v)) return '';
  const n = Number(v);
  const fixed = Math.abs(n).toFixed(intOf(digits, 0, 10, 0));
  if (/e/.test(fixed)) return String(n);
  const [int, frac] = fixed.split('.') as [string, string | undefined];
  let grouped = '';
  for (let i = 0; i < int.length; i++) grouped += (i > 0 && (int.length - i) % 3 === 0 ? ',' : '') + int[i];
  const negative = n < 0 && Number(fixed) !== 0;
  return `${negative ? '-' : ''}${grouped}${frac ? `.${frac}` : ''}`;
}

function scaled(v: unknown, digits: unknown, base: number, units: string[]): string {
  if (!isNumeric(v)) return '';
  let n = Number(v);
  let u = 0;
  while (Math.abs(n) >= base && u < units.length - 1) {
    n /= base;
    u++;
  }
  const d = u === 0 ? 0 : intOf(digits, 0, 6, 1);
  const text = formatNumber(round(n, d), d);
  return `${text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text}${units[u]}`;
}

function formatMs(v: unknown): string {
  if (!isNumeric(v)) return '';
  const ms = Number(v);
  if (Math.abs(ms) < 1000) return `${Math.round(ms)}ms`;
  if (Math.abs(ms) < 60_000) return `${round(ms / 1000, 1)}s`;
  return formatSeconds(ms / 1000);
}

const DURATION_UNITS = new Map([
  ['ms', 0.001],
  ['s', 1],
  ['m', 60],
  ['h', 3600],
  ['d', 86400],
  ['w', 604800],
]);

/** Seconds in "90s", "15m", "1h 30m", "-2d" or a plain number of seconds; null when invalid. */
export function parseDuration(v: unknown): number | null {
  if (isNumeric(v)) return Number(v);
  let s = stringify(v).trim().toLowerCase().slice(0, 100);
  const sign = s.startsWith('-') ? -1 : 1;
  if (sign < 0) s = s.slice(1);
  let total = 0;
  let i = 0;
  let parts = 0;
  const skipSpaces = () => {
    while (s[i] === ' ') i++;
  };
  skipSpaces();
  while (i < s.length) {
    const start = i;
    while (i < s.length && ((s[i]! >= '0' && s[i]! <= '9') || s[i] === '.')) i++;
    const n = Number(s.slice(start, i));
    if (start === i || !Number.isFinite(n)) return null;
    skipSpaces();
    const unit = s.startsWith('ms', i) ? 'ms' : (s[i] ?? '');
    const seconds = DURATION_UNITS.get(unit);
    if (seconds === undefined) return null;
    i += unit.length;
    total += n * seconds;
    parts++;
    skipSpaces();
  }
  return parts ? sign * total : null;
}

const toDate = (v: unknown): Date | null => {
  const d = v === undefined || v === null || v === '' ? new Date() : new Date(isNumeric(v) ? Number(v) : stringify(v));
  return Number.isNaN(d.getTime()) ? null : d;
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Formats a date with YYYY, MM, DD, HH, mm, ss, SSS, MMM, ddd, h, A and [literal] tokens. */
export function formatDate(v: unknown, fmt: unknown = 'YYYY-MM-DD HH:mm', tz: unknown = 'UTC'): string {
  const d = toDate(v);
  if (!d) return '';
  const local = stringify(tz).toLowerCase() === 'local';
  const Y = local ? d.getFullYear() : d.getUTCFullYear();
  const M = local ? d.getMonth() : d.getUTCMonth();
  const D = local ? d.getDate() : d.getUTCDate();
  const W = local ? d.getDay() : d.getUTCDay();
  const H = local ? d.getHours() : d.getUTCHours();
  const mi = local ? d.getMinutes() : d.getUTCMinutes();
  const s = local ? d.getSeconds() : d.getUTCSeconds();
  const ms = local ? d.getMilliseconds() : d.getUTCMilliseconds();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const offset = local ? -d.getTimezoneOffset() : 0;
  const zone = offset === 0 ? 'Z' : `${offset > 0 ? '+' : '-'}${p(Math.floor(Math.abs(offset) / 60))}:${p(Math.abs(offset) % 60)}`;
  const h12 = H % 12 || 12;
  const tokens: Record<string, string> = {
    YYYY: String(Y),
    YY: p(Y % 100),
    MMMM: MONTHS[M]!,
    MMM: MONTHS[M]!.slice(0, 3),
    MM: p(M + 1),
    M: String(M + 1),
    DD: p(D),
    D: String(D),
    dddd: DAYS[W]!,
    ddd: DAYS[W]!.slice(0, 3),
    HH: p(H),
    H: String(H),
    hh: p(h12),
    h: String(h12),
    mm: p(mi),
    m: String(mi),
    ss: p(s),
    s: String(s),
    SSS: p(ms, 3),
    A: H < 12 ? 'AM' : 'PM',
    a: H < 12 ? 'am' : 'pm',
    Z: zone,
  };
  return stringify(fmt)
    .slice(0, 200)
    .replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|m|ss|s|SSS|A|a|Z/g, (tok: string, literal: string | undefined) => literal ?? tokens[tok] ?? tok);
}

function regexMatch(v: unknown, pattern: unknown, flags: unknown): boolean {
  const src = stringify(pattern).slice(0, 500);
  let program;
  try {
    program = compileRegex(src, flags === undefined || flags === null ? '' : stringify(flags));
  } catch (err) {
    throw new ExprError(`Invalid pattern ${src}${err instanceof RegexError ? `: ${err.message}` : ''}`);
  }
  const b = budget();
  return regexTest(program, stringify(v).slice(0, EXPR_LIMITS.regexInput), (work) => b.tick(Math.ceil(work / 8)));
}

/** Reads a list item with a lambda, a key path ("a.b") or, without either, the item itself. */
function selector(f: unknown): (x: unknown, i: number) => unknown {
  if (f instanceof Lambda) return (x, i) => callLambda(f, [x, i]);
  if (f === undefined || f === null) return (x) => x;
  const path = stringify(f);
  return (x) => getPath(x, path);
}

/** A predicate: a lambda, a key path that must be truthy, or a key path equal to `value`. */
function predicate(f: unknown, value: unknown): (x: unknown, i: number) => boolean {
  if (f instanceof Lambda) return (x, i) => truthy(callLambda(f, [x, i]));
  if (f === undefined || f === null) return (x) => truthy(x);
  const path = stringify(f);
  return value === undefined ? (x) => truthy(getPath(x, path)) : (x) => looseEqual(getPath(x, path), value);
}

const groupKey = (k: unknown): string => {
  const s = typeof k === 'string' ? k : stringify(k);
  return BLOCKED_KEYS.has(s) ? `_${s}` : s;
};

function safeAssign(target: Record<string, unknown>, source: unknown): void {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  const keys = Object.keys(source);
  budget().tick(keys.length);
  for (const k of keys) if (!BLOCKED_KEYS.has(k)) target[k] = (source as Record<string, unknown>)[k];
}

function textOccurrences(s: string, part: string): number {
  if (part === '') return Math.max(0, s.length - 1);
  scan(s);
  let n = 0;
  for (let i = s.indexOf(part); i >= 0; i = s.indexOf(part, i + part.length)) n++;
  budget().tick(n);
  return n;
}

type Fn = (...args: unknown[]) => unknown;

const LIBRARY: Record<string, Fn> = {
  // workflows-compatible functions (same names, arguments and results)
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
  replace: (v, from, to = '') => {
    const s = stringify(v);
    const f = stringify(from);
    const t = stringify(to);
    budget().guard(s.length + textOccurrences(s, f) * (t.length - f.length), 'text');
    return s.split(f).join(t);
  },
  split: (v, sep = ',') => {
    const s = stringify(v);
    const p = stringify(sep);
    budget().guard(p === '' ? s.length : textOccurrences(s, p) + 1, 'list');
    return s.split(p);
  },
  join: (v, sep = ', ') => {
    const glue = stringify(sep);
    const parts: string[] = [];
    let total = 0;
    for (const x of walk(v)) {
      const s = stringify(x);
      total += s.length + glue.length;
      budget().guard(total - glue.length, 'text');
      parts.push(s);
    }
    return parts.join(glue);
  },
  length: (v) => (typeof v === 'string' || Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : 0),
  len: (v) => LIBRARY.length!(v),
  contains: (v, item) => contains(v, item),
  startsWith: (v, p) => stringify(v).startsWith(stringify(p)),
  endsWith: (v, p) => stringify(v).endsWith(stringify(p)),
  matches: (v, pattern, flags) => regexMatch(v, pattern, flags),
  json: (v) => toJson(v),
  pretty: (v) => toJson(v, 2),
  fromJson: (v) => {
    try {
      return JSON.parse(scan(stringify(v)));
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
  min: (...a) => minOf(a.length === 1 ? nums(a[0]) : a.filter(isNumeric).map(Number)),
  max: (...a) => maxOf(a.length === 1 ? nums(a[0]) : a.filter(isNumeric).map(Number)),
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
    return typeof v === 'string' ? v.slice(s, e) : walk(v).slice(s, e);
  },
  reverse: (v) => (typeof v === 'string' ? [...v].reverse().join('') : [...walk(v)].reverse()),
  sort: (v, key) => {
    const b = budget();
    return [...walk(v)].sort((a, c) => {
      b.tick();
      const x = key === undefined ? a : getProp(a, key);
      const y = key === undefined ? c : getProp(c, key);
      return compare('<', x, y) ? -1 : compare('>', x, y) ? 1 : 0;
    });
  },
  unique: (v) => {
    const seen = new Set<string>();
    return walk(v).filter((x) => {
      const k = x === undefined ? 'undefined' : toJson(x);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  },
  compact: (v) => walk(v).filter((x) => x !== null && x !== undefined && x !== ''),
  pluck: (v, key) => walk(v).map((x) => getProp(x, key)),
  where: (v, key, value) => walk(v).filter((x) => (value === undefined ? truthy(getProp(x, key)) : looseEqual(getProp(x, key), value))),
  count: (v, key, value) => (key === undefined ? list(v).length : walk(v).filter(key instanceof Lambda ? predicate(key, undefined) : (x) => (value === undefined ? truthy(getProp(x, key)) : looseEqual(getProp(x, key), value))).length),
  keys: (v) => (v && typeof v === 'object' && !Array.isArray(v) ? walk(Object.keys(v)) : []),
  values: (v) => (v && typeof v === 'object' ? walk(Object.values(v)) : []),
  get: (v, path) => getPath(v, path),
  urlencode: (v) => encodeURIComponent(stringify(v)),
  now: () => new Date().toISOString(),
  date: (v) => toDate(v)?.toISOString() ?? null,
  timestamp: (v) => toDate(v)?.getTime() ?? null,
  ago: (v) => {
    const t = new Date(isNumeric(v) ? Number(v) : stringify(v)).getTime();
    return Number.isNaN(t) ? '' : `${formatSeconds((Date.now() - t) / 1000)} ago`;
  },
  duration: (v) => (isNumeric(v) ? formatSeconds(Number(v)) : ''),
  if: (c, a, b = null) => (truthy(c) ? a : b),

  // text
  includes: (v, item) => contains(v, item),
  indexOf: (v, item) => {
    if (typeof v === 'string') return scan(v).indexOf(stringify(item));
    return walk(v).findIndex((x) => looseEqual(x, item));
  },
  padStart: (v, n, fill = ' ') => {
    const width = intOf(n, 0, Number.MAX_SAFE_INTEGER, 0);
    budget().guard(width, 'text');
    return stringify(v).padStart(width, stringify(fill) || ' ');
  },
  padEnd: (v, n, fill = ' ') => {
    const width = intOf(n, 0, Number.MAX_SAFE_INTEGER, 0);
    budget().guard(width, 'text');
    return stringify(v).padEnd(width, stringify(fill) || ' ');
  },
  repeat: (v, n) => {
    const s = stringify(v);
    const times = intOf(n, 0, Number.MAX_SAFE_INTEGER, 0);
    budget().guard(s.length * times, 'text');
    return s.repeat(times);
  },
  lines: (v) => {
    const s = stringify(v);
    budget().guard(textOccurrences(s, '\n') + 1, 'list');
    return s.split(/\r?\n/);
  },
  urldecode: (v) => {
    try {
      return decodeURIComponent(stringify(v));
    } catch {
      return stringify(v);
    }
  },

  // numbers
  formatNumber: (v, digits = 0) => formatNumber(v, digits),
  compactNumber: (v, digits = 1) => scaled(v, digits, 1000, ['', 'K', 'M', 'B', 'T']),
  formatBytes: (v, digits = 1) => scaled(v, digits, 1024, [' B', ' KB', ' MB', ' GB', ' TB', ' PB']),
  formatDuration: (v, unit = 'ms') => (isNumeric(v) ? formatMs(Number(v) * (DURATION_UNITS.get(stringify(unit)) ?? 0.001) * 1000) : ''),
  toFixed: (v, digits = 0) => (isNumeric(v) ? Number(v).toFixed(intOf(digits, 0, 20, 0)) : ''),
  clamp: (v, lo, hi) => (isNumeric(v) ? Math.min(isNumeric(hi) ? Number(hi) : Infinity, Math.max(isNumeric(lo) ? Number(lo) : -Infinity, Number(v))) : null),
  pow: (a, b) => (isNumeric(a) && isNumeric(b) ? finite(Number(a) ** Number(b)) : null),
  sqrt: (v) => (isNumeric(v) && Number(v) >= 0 ? Math.sqrt(Number(v)) : null),
  log: (v, base) => (isNumeric(v) && Number(v) > 0 ? finite(isNumeric(base) ? Math.log(Number(v)) / Math.log(Number(base)) : Math.log(Number(v))) : null),
  median: (v) => LIBRARY.percentile!(v, 50),
  percentile: (v, p = 50) => {
    const xs = nums(v).sort((a, b) => a - b);
    if (!xs.length) return null;
    const rank = (Math.min(100, Math.max(0, num(p))) / 100) * (xs.length - 1);
    const lo = Math.floor(rank);
    return xs[lo]! + (xs[Math.min(lo + 1, xs.length - 1)]! - xs[lo]!) * (rank - lo);
  },

  // lists (f is a lambda such as `x => x.ms`, a key path such as 'service.name', or omitted)
  map: (v, f) => {
    const get = selector(f);
    return walk(v).map((x, i) => get(x, i));
  },
  filter: (v, f, value) => {
    const test = predicate(f, value);
    return walk(v).filter((x, i) => test(x, i));
  },
  find: (v, f, value) => {
    const test = predicate(f, value);
    return walk(v).find((x, i) => test(x, i)) ?? null;
  },
  findIndex: (v, f, value) => {
    const test = predicate(f, value);
    return walk(v).findIndex((x, i) => test(x, i));
  },
  some: (v, f, value) => {
    const test = predicate(f, value);
    return walk(v).some((x, i) => test(x, i));
  },
  every: (v, f, value) => {
    const test = predicate(f, value);
    return walk(v).every((x, i) => test(x, i));
  },
  sortBy: (v, f, order = 'asc') => {
    const get = selector(f);
    const b = budget();
    const keyed = walk(v).map((x, i) => [get(x, i), x] as const);
    const dir = stringify(order).toLowerCase() === 'desc' ? -1 : 1;
    return keyed
      .sort(([x], [y]) => {
        b.tick();
        return (compare('<', x, y) ? -1 : compare('>', x, y) ? 1 : 0) * dir;
      })
      .map(([, x]) => x);
  },
  groupBy: (v, f) => {
    const get = selector(f);
    const out: Record<string, unknown[]> = {};
    walk(v).forEach((x, i) => {
      const k = groupKey(get(x, i));
      (Object.prototype.hasOwnProperty.call(out, k) ? out[k]! : (out[k] = [])).push(x);
    });
    return out;
  },
  countBy: (v, f) => {
    const get = selector(f);
    const out: Record<string, number> = {};
    walk(v).forEach((x, i) => {
      const k = groupKey(get(x, i));
      out[k] = (Object.prototype.hasOwnProperty.call(out, k) ? out[k]! : 0) + 1;
    });
    return out;
  },
  sumBy: (v, f) => {
    const get = selector(f);
    return walk(v).reduce<number>((acc, x, i) => {
      const n = get(x, i);
      return isNumeric(n) ? acc + Number(n) : acc;
    }, 0);
  },
  uniqueBy: (v, f) => {
    const get = selector(f);
    const seen = new Set<string>();
    return walk(v).filter((x, i) => {
      const key = get(x, i);
      const k = key === undefined ? 'undefined' : toJson(key);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  },
  flatten: (v) => {
    const out: unknown[] = [];
    const b = budget();
    for (const x of walk(v)) {
      if (Array.isArray(x)) {
        b.guard(out.length + x.length, 'list');
        b.tick(x.length);
        out.push(...x.slice(0, b.limits.maxItems));
      } else out.push(x);
    }
    return out;
  },
  take: (v, n = 1) => walk(v).slice(0, Math.max(0, Math.trunc(num(n)))),
  drop: (v, n = 1) => walk(v).slice(Math.max(0, Math.trunc(num(n)))),
  concat: (...lists) => {
    const parts = lists.map(list);
    budget().guard(
      parts.reduce((a, p) => a + p.length, 0),
      'list',
    );
    const out: unknown[] = [];
    for (const p of parts) for (const x of p) out.push(x);
    return out;
  },
  range: (start, end, step = 1) => {
    let [a, z] = end === undefined || end === null ? [0, num(start)] : [num(start), num(end)];
    const s = num(step) || 1;
    if (![a, z, s].every(Number.isFinite)) return [];
    a = Math.trunc(a);
    z = Math.trunc(z);
    const count = Math.max(0, Math.ceil((z - a) / s));
    budget().guard(count, 'list');
    return Array.from({ length: count }, (_, i) => a + i * s);
  },
  chunk: (v, size = 1) => {
    const xs = walk(v);
    const n = intOf(size, 1, xs.length || 1, 1);
    const out: unknown[][] = [];
    for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
    return out;
  },
  isEmpty: (v) => v === null || v === undefined || v === '' || (Array.isArray(v) ? v.length === 0 : typeof v === 'object' ? Object.keys(v).length === 0 : false),

  // objects
  entries: (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [];
    const all = Object.entries(v);
    budget().tick(all.length);
    return all.map(([key, value]) => ({ key, value }));
  },
  fromEntries: (v) => {
    const out: Record<string, unknown> = {};
    for (const e of walk(v)) {
      const [k, val] = Array.isArray(e) ? [e[0], e[1]] : [getProp(e, 'key'), getProp(e, 'value')];
      const key = stringify(k);
      if (!BLOCKED_KEYS.has(key)) out[key] = val;
    }
    return out;
  },
  merge: (...objs) => {
    const out: Record<string, unknown> = {};
    for (const o of objs) safeAssign(out, o);
    return out;
  },
  pick: (v, ...keys) => {
    const out: Record<string, unknown> = {};
    for (const k of keys.flatMap(walk).map(stringify)) if (!BLOCKED_KEYS.has(k) && v && typeof v === 'object' && Object.prototype.hasOwnProperty.call(v, k)) out[k] = (v as Record<string, unknown>)[k];
    return out;
  },
  omit: (v, ...keys) => {
    const drop = new Set(keys.flatMap(walk).map(stringify));
    const out: Record<string, unknown> = {};
    safeAssign(out, v);
    for (const k of drop) delete out[k];
    return out;
  },
  has: (v, key) => v !== null && typeof v === 'object' && !BLOCKED_KEYS.has(stringify(key)) && Object.prototype.hasOwnProperty.call(v, stringify(key)),
  typeOf: (v) => (v === null || v === undefined ? 'null' : Array.isArray(v) ? 'list' : typeof v === 'object' ? 'object' : typeof v),
  coalesce: (...a) => a.find((x) => x !== null && x !== undefined && x !== '') ?? null,

  // dates (UTC unless tz is 'local')
  formatDate: (v, fmt, tz) => formatDate(v, fmt ?? undefined, tz ?? undefined),
  dateAdd: (v, amount) => {
    const d = toDate(v);
    const secs = parseDuration(amount);
    return d && secs !== null ? new Date(d.getTime() + secs * 1000).toISOString() : null;
  },
  parseDuration: (v) => parseDuration(v),
};

const FUNCTIONS = new Map<string, Fn>(Object.entries(LIBRARY));

/** Functions that accept a lambda (`x => …`) as an argument. */
export const LAMBDA_FUNCTIONS: ReadonlySet<string> = new Set(['map', 'filter', 'find', 'findIndex', 'some', 'every', 'sortBy', 'groupBy', 'countBy', 'sumBy', 'uniqueBy', 'count']);

export const FUNCTION_NAMES: readonly string[] = [...FUNCTIONS.keys()].sort();

export interface FunctionDoc {
  group: 'Text' | 'Numbers' | 'Lists' | 'Objects' | 'Dates' | 'Logic';
  signature: string;
  description: string;
}

/** Reference for the editor: every library function, grouped. */
export const FUNCTION_DOCS: FunctionDoc[] = [
  { group: 'Text', signature: 'upper / lower / trim / capitalize', description: 'Change text' },
  { group: 'Text', signature: 'truncate(n) / padStart(n, fill) / padEnd(n, fill) / repeat(n)', description: 'Shape text' },
  { group: 'Text', signature: 'replace(from, to) / split(sep) / join(sep) / lines', description: 'Text and list conversion' },
  { group: 'Text', signature: 'contains(x) / includes(x) / indexOf(x) / startsWith / endsWith', description: 'Text tests (x in y works too)' },
  { group: 'Text', signature: "matches(regex, flags?)", description: 'Regular expression test (linear time; no backreferences or lookarounds)' },
  { group: 'Text', signature: 'json / pretty / fromJson / urlencode / urldecode', description: 'Encoding' },
  { group: 'Numbers', signature: 'number / int / round(digits) / floor / ceil / abs / toFixed(digits)', description: 'Convert and round' },
  { group: 'Numbers', signature: 'formatNumber(digits) / compactNumber / formatBytes / percent(digits)', description: '12,345.6 · 12.3K · 1.5 MB · 12.5%' },
  { group: 'Numbers', signature: "formatDuration(unit = 'ms') / duration(seconds)", description: '350ms · 1.2s · 3m 20s' },
  { group: 'Numbers', signature: 'min / max / sum / avg / median / percentile(p)', description: 'Aggregate a list of numbers' },
  { group: 'Numbers', signature: 'clamp(lo, hi) / pow(b) / sqrt / log(base?)', description: 'Math' },
  { group: 'Lists', signature: 'map(f) / filter(f) / find(f) / findIndex(f) / some(f) / every(f)', description: 'f is a lambda (r => r.ms > 500) or a key path (\'service.name\')' },
  { group: 'Lists', signature: "sortBy(f, 'desc') / groupBy(f) / countBy(f) / sumBy(f) / uniqueBy(f)", description: 'Sort, group and count by a lambda or key path' },
  { group: 'Lists', signature: 'first / last / slice(a, b) / take(n) / drop(n) / reverse / sort(key?) / unique / compact', description: 'Pick and reorder' },
  { group: 'Lists', signature: 'pluck(key) / where(key, value?) / count(key?, value?) / length', description: 'workflows-style list helpers' },
  { group: 'Lists', signature: 'concat(a, b) / flatten / chunk(n) / range(a, b, step)', description: 'Build lists' },
  { group: 'Objects', signature: 'keys / values / entries / fromEntries / get(path) / has(key)', description: 'Read objects' },
  { group: 'Objects', signature: 'merge(a, b) / pick(keys) / omit(keys)', description: 'Build objects' },
  { group: 'Dates', signature: "now() / date(v) / timestamp(v) / ago(v) / dateAdd(v, '-15m')", description: 'Dates are ISO text; timestamps are milliseconds' },
  { group: 'Dates', signature: "formatDate(v, 'YYYY-MM-DD HH:mm', 'local'?) / parseDuration('1h 30m')", description: 'Format dates (UTC unless local) and durations' },
  { group: 'Logic', signature: "default(v, fallback) / coalesce(a, b, …) / if(cond, a, b) / cond ? a : b / a ?? b", description: 'Choose a value' },
  { group: 'Logic', signature: 'isEmpty / typeOf / bool / string', description: 'Inspect values' },
];

// ------------------------------------------------------------------ templates

export type TemplatePart = string | { expr: string; node: ExprNode; pos: number };

/** Finds the `}}` that closes an expression, skipping quoted strings and object-literal braces. */
function closeIndex(src: string, from: number): number {
  let quote: string | null = null;
  let depth = 0;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{') depth++;
    else if (c === '}') {
      if (depth > 0) depth--;
      else if (src[i + 1] === '}') return i;
    }
  }
  return -1;
}

const templateCache = new ParseCache<TemplatePart[]>(2000, 1_000_000);

export function parseTemplate(src: string): TemplatePart[] {
  const hit = templateCache.get(src);
  if (hit) return hit;
  if (src.length > EXPR_LIMITS.template) throw new ExprError(`Template is longer than ${EXPR_LIMITS.template} characters`);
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
      if (err instanceof ExprError) throw new ExprError(`${err.message} in {{ ${expr.length > 60 ? `${expr.slice(0, 60)}…` : expr} }}`, open);
      throw err;
    }
    i = close + 2;
  }
  templateCache.set(src, parts);
  return parts;
}

export const hasTemplate = (v: unknown): boolean => typeof v === 'string' && v.includes('{{');

/**
 * Renders a template. A string that is exactly one `{{ expr }}` keeps the value's type (a number,
 * a list, an object); anything else renders to text.
 */
export function renderTemplate(src: string, scope: Scope, within: Budget = new Budget()): unknown {
  if (!src.includes('{{')) return src;
  const parts = parseTemplate(src);
  if (parts.length === 1 && typeof parts[0] !== 'string') return evaluate(parts[0]!.node, scope, within);
  let out = '';
  for (const p of parts) {
    out += typeof p === 'string' ? p : stringify(evaluate(p.node, scope, within));
    within.guard(out.length, 'text');
  }
  return out;
}

export function renderText(src: string, scope: Scope, within?: Budget): string {
  return stringify(renderTemplate(src, scope, within));
}

/** Renders every string inside a JSON-like value. Rendered values are never rendered again. */
export function renderDeep(value: unknown, scope: Scope, within: Budget = new Budget(), depth = 0): unknown {
  if (depth > 20) return value;
  if (typeof value === 'string') return renderTemplate(value, scope, within);
  if (Array.isArray(value)) return value.map((v) => renderDeep(v, scope, within, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (!BLOCKED_KEYS.has(k)) out[k] = renderDeep(v, scope, within, depth + 1);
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

/** Dotted paths an expression reads, e.g. "query1.data" (computed keys end the path; lambda parameters are skipped). */
export function expressionRefs(node: ExprNode, out: string[] = [], bound: ReadonlySet<string> = new Set()): string[] {
  const path = (n: ExprNode): string | null => {
    if (n.t === 'id') return bound.has(n.name) ? null : n.name;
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
    for (let n: ExprNode = node; n.t === 'member'; n = n.obj) if (n.key.t !== 'lit') expressionRefs(n.key, out, bound);
    return out;
  }
  switch (node.t) {
    case 'member':
      expressionRefs(node.obj, out, bound);
      expressionRefs(node.key, out, bound);
      break;
    case 'un':
      expressionRefs(node.arg, out, bound);
      break;
    case 'bin':
      expressionRefs(node.l, out, bound);
      expressionRefs(node.r, out, bound);
      break;
    case 'cond':
      expressionRefs(node.test, out, bound);
      expressionRefs(node.yes, out, bound);
      expressionRefs(node.no, out, bound);
      break;
    case 'call':
    case 'arr':
      for (const n of node.t === 'call' ? node.args : node.items) expressionRefs(n, out, bound);
      break;
    case 'obj':
      for (const [, n] of node.entries) expressionRefs(n, out, bound);
      break;
    case 'fn':
      expressionRefs(node.body, out, new Set([...bound, ...node.params]));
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

/** Every template error inside a JSON-like value, with its JSON path. */
export function templateErrors(value: unknown, path = '', out: Array<{ path: string; error: string }> = [], depth = 0): Array<{ path: string; error: string }> {
  if (depth > 20) return out;
  if (typeof value === 'string') {
    const error = value.includes('{{') ? templateError(value) : null;
    if (error) out.push({ path, error });
  } else if (Array.isArray(value)) value.forEach((v, i) => templateErrors(v, `${path}[${i}]`, out, depth + 1));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) templateErrors(v, path ? `${path}.${k}` : k, out, depth + 1);
  return out;
}

// ------------------------------------------------------------------ engine interface

/**
 * The seam app definitions are evaluated through. `appExpressions` is the built-in engine; another
 * engine (for example one adapting the workflows language) only has to implement this.
 */
export interface ExpressionEngine {
  readonly id: string;
  /** Null when the template parses, otherwise the error. */
  check(template: string): string | null;
  render(template: string, scope: Scope, within?: Budget): unknown;
  renderDeep(value: unknown, scope: Scope, within?: Budget): unknown;
  /** Top-level names and dotted paths a value's templates read. */
  refs(value: unknown): string[];
  budget(limits?: ExprLimits): Budget;
}

export const appExpressions: ExpressionEngine = {
  id: 'opsvorn-app',
  check: templateError,
  render: (template, scope, within) => renderTemplate(template, scope, within),
  renderDeep: (value, scope, within) => renderDeep(value, scope, within),
  refs: (value) => [...new Set(templateRefs(value))],
  budget: (limits) => new Budget(limits),
};
