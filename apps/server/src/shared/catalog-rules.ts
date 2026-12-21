// Scorecard rule expressions: a small, safe boolean language evaluated over the facts gathered
// for a catalog entity. Shared so the rule editor validates and previews while you type.
//
//   has(owner) and tier in ["critical", "high"]
//   monitors.paging > 0 or lifecycle == "experimental"
//   apm == null or apm.p95 < 800
//   name matches "payments-*" and not (tags contains "deprecated")
//
// Literals: strings ("…" or '…'), numbers, true, false, null and lists [a, b]. Paths are dotted
// fact names (apm.p95). Operators: == != < <= > >=, and/or/not (also && || !), in, contains,
// startsWith, endsWith and matches (glob with * and ?). The string operators ignore case; == does
// not (use lower()). Functions: has/exists, len/count, lower, upper. Ordering comparisons with a
// missing value are false; == null and != null test for missing values. There are no regular
// expressions and no loops, and input is capped, so evaluation is always cheap.

export const MAX_RULE_LENGTH = 500;
const MAX_DEPTH = 32;
const MAX_LIST = 100;

export type RuleValue = string | number | boolean | null | RuleValue[] | { [k: string]: unknown };

const CMP_OPS = ['==', '!=', '<', '<=', '>', '>=', 'in', 'contains', 'startswith', 'endswith', 'matches'] as const;
type CmpOp = (typeof CMP_OPS)[number];
const FUNCTIONS = ['has', 'exists', 'len', 'count', 'lower', 'upper'] as const;
type Fn = (typeof FUNCTIONS)[number];

export type RuleNode =
  | { t: 'lit'; v: RuleValue }
  | { t: 'path'; parts: string[] }
  | { t: 'list'; items: RuleNode[] }
  | { t: 'not'; e: RuleNode }
  | { t: 'and' | 'or'; a: RuleNode; b: RuleNode }
  | { t: 'cmp'; op: CmpOp; a: RuleNode; b: RuleNode }
  | { t: 'call'; fn: Fn; args: RuleNode[] };

export class RuleSyntaxError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
    this.name = 'RuleSyntaxError';
  }
}

type Tok = { k: 'num'; v: number; pos: number } | { k: 'str'; v: string; pos: number } | { k: 'id'; v: string; pos: number } | { k: 'op'; v: string; pos: number } | { k: 'eof'; pos: number };

const OPS = ['==', '!=', '<=', '>=', '&&', '||', '<', '>', '!', '=', '(', ')', '[', ']', ',', '.', '-'];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c)) {
      const m = /^\d+(?:\.\d+)?/.exec(src.slice(i))!;
      out.push({ k: 'num', v: Number(m[0]), pos: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\' && j + 1 < src.length) {
          const n = src[j + 1];
          s += n === 'n' ? '\n' : n === 't' ? '\t' : n;
          j += 2;
        } else s += src[j++];
      }
      if (j >= src.length) throw new RuleSyntaxError('Unterminated string', i);
      out.push({ k: 'str', v: s, pos: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ k: 'id', v: m[0], pos: i });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new RuleSyntaxError(`Unexpected character "${c}"`, i);
    out.push({ k: 'op', v: op, pos: i });
    i += op.length;
  }
  out.push({ k: 'eof', pos: src.length });
  return out;
}

const KEYWORDS = new Set(['and', 'or', 'not', 'in', 'contains', 'startswith', 'endswith', 'matches', 'true', 'false', 'null']);

class Parser {
  private i = 0;
  private depth = 0;
  constructor(private toks: Tok[]) {}

  private peek(): Tok {
    return this.toks[this.i];
  }
  private next(): Tok {
    return this.toks[this.i++];
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.k === 'op' && t.v === v;
  }
  private isWord(...words: string[]): boolean {
    const t = this.peek();
    return t.k === 'id' && words.includes(t.v.toLowerCase());
  }
  private expectOp(v: string): void {
    const t = this.next();
    if (t.k !== 'op' || t.v !== v) throw new RuleSyntaxError(`Expected "${v}"`, t.pos);
  }
  private enter(pos: number): void {
    if (++this.depth > MAX_DEPTH) throw new RuleSyntaxError('Expression is nested too deeply', pos);
  }

  parse(): RuleNode {
    const e = this.or();
    const t = this.peek();
    if (t.k !== 'eof') throw new RuleSyntaxError(`Unexpected ${describe(t)}`, t.pos);
    return e;
  }

  private or(): RuleNode {
    let a = this.and();
    while (this.isWord('or') || this.isOp('||')) {
      this.next();
      a = { t: 'or', a, b: this.and() };
    }
    return a;
  }

  private and(): RuleNode {
    let a = this.unary();
    while (this.isWord('and') || this.isOp('&&')) {
      this.next();
      a = { t: 'and', a, b: this.unary() };
    }
    return a;
  }

  private unary(): RuleNode {
    if (this.isWord('not') || this.isOp('!')) {
      const t = this.next();
      this.enter(t.pos);
      const e = this.unary();
      this.depth--;
      return { t: 'not', e };
    }
    return this.cmp();
  }

  private cmp(): RuleNode {
    const a = this.primary();
    const t = this.peek();
    let op: CmpOp | null = null;
    if (t.k === 'op' && ['==', '!=', '<', '<=', '>', '>=', '='].includes(t.v)) op = (t.v === '=' ? '==' : t.v) as CmpOp;
    else if (t.k === 'id' && (CMP_OPS as readonly string[]).includes(t.v.toLowerCase())) op = t.v.toLowerCase() as CmpOp;
    if (!op) return a;
    this.next();
    const b = this.primary();
    const n = this.peek();
    if ((n.k === 'op' && ['==', '!=', '<', '<=', '>', '>=', '='].includes(n.v)) || (n.k === 'id' && (CMP_OPS as readonly string[]).includes(n.v.toLowerCase())))
      throw new RuleSyntaxError('Comparisons cannot be chained: combine them with and/or', n.pos);
    return { t: 'cmp', op, a, b };
  }

  private primary(): RuleNode {
    const t = this.next();
    if (t.k === 'num') return { t: 'lit', v: t.v };
    if (t.k === 'str') return { t: 'lit', v: t.v };
    if (t.k === 'op' && t.v === '-') {
      const n = this.next();
      if (n.k !== 'num') throw new RuleSyntaxError('Expected a number after "-"', n.pos);
      return { t: 'lit', v: -n.v };
    }
    if (t.k === 'op' && t.v === '(') {
      this.enter(t.pos);
      const e = this.or();
      this.expectOp(')');
      this.depth--;
      return e;
    }
    if (t.k === 'op' && t.v === '[') {
      this.enter(t.pos);
      const items: RuleNode[] = [];
      if (!this.isOp(']')) {
        do {
          items.push(this.primary());
          if (items.length > MAX_LIST) throw new RuleSyntaxError(`Lists hold at most ${MAX_LIST} items`, t.pos);
        } while (this.isOp(',') && this.next());
      }
      this.expectOp(']');
      this.depth--;
      return { t: 'list', items };
    }
    if (t.k === 'id') {
      const word = t.v.toLowerCase();
      if (word === 'true' || word === 'false') return { t: 'lit', v: word === 'true' };
      if (word === 'null') return { t: 'lit', v: null };
      if (this.isOp('(')) {
        if (!(FUNCTIONS as readonly string[]).includes(word)) throw new RuleSyntaxError(`Unknown function "${t.v}" (use ${FUNCTIONS.join(', ')})`, t.pos);
        this.next();
        this.enter(t.pos);
        const args: RuleNode[] = [];
        if (!this.isOp(')')) {
          do args.push(this.or());
          while (this.isOp(',') && this.next());
        }
        this.expectOp(')');
        this.depth--;
        if (args.length !== 1) throw new RuleSyntaxError(`${word}() takes one argument`, t.pos);
        return { t: 'call', fn: word as Fn, args };
      }
      if (KEYWORDS.has(word)) throw new RuleSyntaxError(`Unexpected "${t.v}"`, t.pos);
      const parts = [t.v];
      while (this.isOp('.')) {
        this.next();
        const p = this.next();
        if (p.k !== 'id') throw new RuleSyntaxError('Expected a field name after "."', p.pos);
        parts.push(p.v);
      }
      return { t: 'path', parts };
    }
    throw new RuleSyntaxError(t.k === 'eof' ? 'Unexpected end of expression' : `Unexpected ${describe(t)}`, t.pos);
  }
}

function describe(t: Tok): string {
  if (t.k === 'eof') return 'end of expression';
  if (t.k === 'str') return `string "${t.v}"`;
  return `"${t.v}"`;
}

/** Parses an expression; throws RuleSyntaxError with the offending position. */
export function parseRule(src: string): RuleNode {
  if (src.length > MAX_RULE_LENGTH) throw new RuleSyntaxError(`Expressions are limited to ${MAX_RULE_LENGTH} characters`, MAX_RULE_LENGTH);
  if (!src.trim()) throw new RuleSyntaxError('Enter an expression', 0);
  return new Parser(tokenize(src)).parse();
}

// ---------------------------------------------------------------- evaluation

function resolvePath(facts: Record<string, unknown>, parts: string[]): RuleValue {
  let cur: unknown = facts;
  for (const p of parts) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return null;
    if (!Object.prototype.hasOwnProperty.call(cur, p)) return null;
    cur = (cur as Record<string, unknown>)[p];
  }
  return cur === undefined ? null : (cur as RuleValue);
}

export function truthy(v: RuleValue): boolean {
  if (v === null || v === false) return false;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string') return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function present(v: RuleValue): boolean {
  if (v === null) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function equal(a: RuleValue, b: RuleValue): boolean {
  if (a === null || b === null) return a === b;
  if (typeof a !== 'object' || typeof b !== 'object') return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Wildcard match (* any run, ? one character), case-insensitive, linear backtracking without regexes. */
export function globMatch(pattern: string, text: string): boolean {
  const p = pattern.toLowerCase();
  const s = text.toLowerCase();
  let i = 0;
  let j = 0;
  let star = -1;
  let mark = 0;
  while (i < s.length) {
    if (j < p.length && (p[j] === '?' || p[j] === s[i])) {
      i++;
      j++;
    } else if (j < p.length && p[j] === '*') {
      star = j++;
      mark = i;
    } else if (star !== -1) {
      j = star + 1;
      i = ++mark;
    } else return false;
  }
  while (j < p.length && p[j] === '*') j++;
  return j === p.length;
}

function stringOp(op: 'contains' | 'startswith' | 'endswith' | 'matches', hay: string, needle: string): boolean {
  const h = hay.toLowerCase();
  const n = needle.toLowerCase();
  if (op === 'contains') return h.includes(n);
  if (op === 'startswith') return h.startsWith(n);
  if (op === 'endswith') return h.endsWith(n);
  return globMatch(needle, hay);
}

function compare(op: CmpOp, a: RuleValue, b: RuleValue): boolean {
  switch (op) {
    case '==':
      return equal(a, b);
    case '!=':
      return !equal(a, b);
    case '<':
    case '<=':
    case '>':
    case '>=': {
      if (!((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string'))) return false;
      return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
    }
    case 'in':
      return compare('contains', b, a);
    case 'contains':
      if (Array.isArray(a)) return a.some((x) => (typeof x === 'string' && typeof b === 'string' ? x.toLowerCase() === b.toLowerCase() : equal(x, b)));
      if (typeof a === 'string' && typeof b === 'string') return stringOp('contains', a, b);
      if (a && typeof a === 'object' && typeof b === 'string') return Object.prototype.hasOwnProperty.call(a, b);
      return false;
    case 'startswith':
    case 'endswith':
    case 'matches':
      if (typeof b !== 'string') return false;
      if (Array.isArray(a)) return a.some((x) => typeof x === 'string' && stringOp(op, x, b));
      return typeof a === 'string' && stringOp(op, a, b);
  }
}

function call(fn: Fn, v: RuleValue): RuleValue {
  switch (fn) {
    case 'has':
    case 'exists':
      return present(v);
    case 'len':
    case 'count':
      if (typeof v === 'string' || Array.isArray(v)) return v.length;
      if (v && typeof v === 'object') return Object.keys(v).length;
      return 0;
    case 'lower':
    case 'upper': {
      const f = (s: RuleValue) => (typeof s === 'string' ? (fn === 'lower' ? s.toLowerCase() : s.toUpperCase()) : s);
      return Array.isArray(v) ? v.map(f) : f(v);
    }
  }
}

function evalNode(n: RuleNode, facts: Record<string, unknown>): RuleValue {
  switch (n.t) {
    case 'lit':
      return n.v;
    case 'path':
      return resolvePath(facts, n.parts);
    case 'list':
      return n.items.map((x) => evalNode(x, facts));
    case 'not':
      return !truthy(evalNode(n.e, facts));
    case 'and':
      return truthy(evalNode(n.a, facts)) && truthy(evalNode(n.b, facts));
    case 'or':
      return truthy(evalNode(n.a, facts)) || truthy(evalNode(n.b, facts));
    case 'cmp':
      return compare(n.op, evalNode(n.a, facts), evalNode(n.b, facts));
    case 'call':
      return call(n.fn, evalNode(n.args[0], facts));
  }
}

/** Dotted paths an expression reads, in order of first use. */
export function rulePaths(node: RuleNode): string[] {
  const out: string[] = [];
  const walk = (n: RuleNode) => {
    if (n.t === 'path') {
      const p = n.parts.join('.');
      if (!out.includes(p)) out.push(p);
    } else if (n.t === 'list') n.items.forEach(walk);
    else if (n.t === 'not') walk(n.e);
    else if (n.t === 'and' || n.t === 'or' || n.t === 'cmp') {
      walk(n.a);
      walk(n.b);
    } else if (n.t === 'call') n.args.forEach(walk);
  };
  walk(node);
  return out;
}

export function formatRuleValue(v: unknown): string {
  if (v === null || v === undefined) return 'none';
  if (typeof v === 'string') return v.trim() ? JSON.stringify(v.length > 60 ? `${v.slice(0, 57)}…` : v) : 'empty';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
  if (Array.isArray(v)) return v.length ? `[${v.slice(0, 5).map(formatRuleValue).join(', ')}${v.length > 5 ? ', …' : ''}]` : 'empty list';
  if (typeof v === 'object') return '{…}';
  return String(v);
}

export interface RuleOutcome {
  outcome: 'pass' | 'fail' | 'error';
  /** Why the rule failed (the values it read) or the syntax error. */
  message: string | null;
}

/** Evaluates a parsed rule (or source text) against facts. Never throws. */
export function evaluateRule(rule: string | RuleNode, facts: Record<string, unknown>): RuleOutcome {
  let node: RuleNode;
  try {
    node = typeof rule === 'string' ? parseRule(rule) : rule;
  } catch (err) {
    return { outcome: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  if (truthy(evalNode(node, facts))) return { outcome: 'pass', message: null };
  const paths = rulePaths(node).slice(0, 4);
  return {
    outcome: 'fail',
    message: paths.length ? paths.map((p) => `${p} is ${formatRuleValue(resolvePath(facts, p.split('.')))}`).join(', ') : 'The expression is false',
  };
}

export interface RuleValidation {
  ok: boolean;
  error: string | null;
  position: number | null;
  /** Paths that are not known facts (they always read as missing). */
  unknownPaths: string[];
}

/** Checks syntax and, when known fact paths are given, flags paths that do not exist. */
export function validateRule(src: string, knownPaths?: readonly string[]): RuleValidation {
  try {
    const node = parseRule(src);
    const known = knownPaths ? new Set(knownPaths) : null;
    const unknownPaths = known ? rulePaths(node).filter((p) => !known.has(p)) : [];
    return { ok: true, error: null, position: null, unknownPaths };
  } catch (err) {
    if (err instanceof RuleSyntaxError) return { ok: false, error: err.message, position: err.position, unknownPaths: [] };
    return { ok: false, error: String(err), position: 0, unknownPaths: [] };
  }
}
