// Reads DQL, the query language of Dynatrace: commands separated by "|", each with its arguments.

import { Untranslatable } from './promparse';

export type Expr =
  | { kind: 'number'; value: number }
  | { kind: 'text'; value: string }
  | { kind: 'truth'; value: boolean }
  | { kind: 'nothing' }
  | { kind: 'time'; seconds: number }
  | { kind: 'variable'; name: string }
  | { kind: 'field'; name: string }
  | { kind: 'call'; name: string; args: Argument[] }
  | { kind: 'list'; items: Argument[] }
  | { kind: 'each'; of: Expr }
  | { kind: 'part'; of: Expr; index: Expr }
  | { kind: 'not'; of: Expr }
  | { kind: 'negative'; of: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'query'; commands: Command[] };

export interface Argument {
  /** `name = value` gives a field its name, `name: value` is an option of the command or function. */
  name?: string;
  option?: boolean;
  value: Expr;
  order?: 'asc' | 'desc';
}

export interface Command {
  name: string;
  args: Argument[];
}

interface Token {
  type: 'name' | 'text' | 'number' | 'time' | 'variable' | 'op' | 'end';
  text: string;
  value: number;
  quoted?: boolean;
}

const SECONDS: Record<string, number> = {
  ns: 1e-9, us: 1e-6, ms: 1e-3, s: 1, m: 60, min: 60, h: 3600, d: 86_400, w: 604_800, M: 2_592_000, q: 7_776_000, y: 31_536_000,
};

const MAX_LENGTH = 20_000;
const MAX_DEPTH = 60;
const MAX_OPERATORS = 600;

function tokens(text: string): Token[] {
  if (text.length > MAX_LENGTH) throw new Untranslatable('its query is too long');
  const out: Token[] = [];
  const rest = /(\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("""[\s\S]*?""")|("(?:[^"\\]|\\[\s\S])*")|((?:[A-Za-z_]\w*|`(?:[^`\\]|\\[\s\S])*`)(?:\.(?:\w+|`(?:[^`\\]|\\[\s\S])*`))*)|(\$[A-Za-z_]\w*)(?::(?:noquote|backtick|triplequote)\b)?|(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)([A-Za-z]*)|(==|!=|<=|>=|[|,:=<>+\-*/%(){}[\]~@.])/gy;
  let end = 0;
  for (let m = rest.exec(text); m; m = rest.exec(text)) {
    end = rest.lastIndex;
    if (m[1]) continue;
    if (m[2]) out.push({ type: 'text', text: m[2].slice(3, -3), value: 0 });
    else if (m[3]) out.push({ type: 'text', text: m[3].slice(1, -1).replace(/\\([\s\S])/g, (_, c: string) => ({ n: '\n', t: '\t', r: '\r' })[c] ?? c), value: 0 });
    else if (m[4]) out.push({ type: 'name', text: m[4].replace(/`((?:[^`\\]|\\[\s\S])*)`/g, (_, n: string) => n.replace(/\\([\s\S])/g, '$1')), value: 0, quoted: m[4].includes('`') });
    else if (m[5]) out.push({ type: 'variable', text: m[5].slice(1), value: 0 });
    else if (m[6]) {
      const unit = m[7] ? SECONDS[m[7]] : undefined;
      if (m[7] && unit === undefined) throw new Untranslatable(`its query has "${`${m[6]}${m[7]}`.slice(0, 40)}", which is neither a number nor a time`);
      out.push({ type: unit === undefined ? 'number' : 'time', text: m[6], value: Number(m[6]) * (unit ?? 1) });
    } else out.push({ type: 'op', text: m[8]!, value: 0 });
  }
  if (end < text.length) throw new Untranslatable(`its query can't be read from "${text.slice(end, end + 20).replace(/\s+/g, ' ')}" on`);
  out.push({ type: 'end', text: '', value: 0 });
  return out;
}

const POWER: Record<string, number> = { or: 1, xor: 2, and: 3, '==': 5, '!=': 5, '<': 5, '<=': 5, '>': 5, '>=': 5, in: 5, '~': 5, '+': 6, '-': 6, '*': 7, '/': 7, '%': 7 };

class Parser {
  private at = 0;
  private depth = 0;
  private operators = 0;

  constructor(private readonly list: Token[]) {}

  private get here(): Token {
    return this.list[this.at]!;
  }

  private is(op: string): boolean {
    return this.here.type === 'op' && this.here.text === op;
  }

  private eat(op: string): boolean {
    if (!this.is(op)) return false;
    this.at++;
    return true;
  }

  private need(op: string): void {
    if (!this.eat(op)) throw this.unexpected(op);
  }

  private unexpected(wanted?: string): Untranslatable {
    const found = this.here.type === 'end' ? 'ends too early' : `has "${this.here.text.slice(0, 40)}"`;
    return new Untranslatable(`its query ${found}${wanted ? ` where "${wanted}" should be` : ' in a place where it makes no sense'}`);
  }

  query(nested = false): Command[] {
    const out: Command[] = [];
    while (this.eat('|')) continue;
    do {
      const t = this.here;
      if (t.type !== 'name') throw this.unexpected();
      this.at++;
      const done = () => this.is('|') || this.is(']') || this.here.type === 'end';
      out.push({ name: t.text.toLowerCase(), args: this.args(done) });
    } while (this.eat('|'));
    if (!nested && this.here.type !== 'end') throw this.unexpected();
    return out;
  }

  private args(done: () => boolean): Argument[] {
    const out: Argument[] = [];
    while (!done()) {
      if (this.eat(',')) continue;
      const a = this.argument();
      // `count(), alias:n` is an old way to write `n = count()`.
      const before = out[out.length - 1];
      const name = a.option && a.name === 'alias' ? fieldName(a.value) : undefined;
      if (name !== undefined && before && !before.option) before.name = name;
      else out.push(a);
      if (!done() && !this.is(',')) throw this.unexpected(',');
    }
    return out;
  }

  private argument(): Argument {
    const next = this.list[this.at + 1];
    if (this.here.type === 'name' && next?.type === 'op' && (next.text === '=' || next.text === ':')) {
      const name = this.here.text;
      this.at += 2;
      return { name, ...(next.text === ':' ? { option: true } : {}), ...this.ordered() };
    }
    return this.ordered();
  }

  private ordered(): { value: Expr; order?: 'asc' | 'desc' } {
    const value = this.expression(0);
    const word = this.here.type === 'name' && !this.here.quoted ? this.here.text.toLowerCase() : '';
    if (word !== 'asc' && word !== 'desc') return { value };
    this.at++;
    return { value, order: word };
  }

  private operator(): string | null {
    const t = this.here;
    const op = t.type === 'op' ? t.text : t.type === 'name' && !t.quoted ? t.text.toLowerCase() : '';
    return Object.hasOwn(POWER, op) ? op : null;
  }

  private expression(over: number): Expr {
    if (++this.depth > MAX_DEPTH) throw new Untranslatable('its query is nested too deeply');
    let left = this.unary();
    for (let op = this.operator(); op && POWER[op]! > over; op = this.operator()) {
      if (++this.operators > MAX_OPERATORS) throw new Untranslatable('its query is too long');
      this.at++;
      left = { kind: 'binary', op, left, right: this.expression(POWER[op]!) };
    }
    this.depth--;
    return left;
  }

  private unary(): Expr {
    if (this.here.type === 'name' && !this.here.quoted && this.here.text.toLowerCase() === 'not') {
      this.at++;
      return { kind: 'not', of: this.expression(4) };
    }
    if (this.eat('-')) return { kind: 'negative', of: this.expression(8) };
    let e = this.primary();
    while (this.eat('[')) {
      if (this.eat(']')) e = { kind: 'each', of: e };
      else {
        e = { kind: 'part', of: e, index: this.expression(0) };
        this.need(']');
      }
    }
    return e;
  }

  private primary(): Expr {
    const t = this.here;
    this.at++;
    switch (t.type) {
      case 'number':
        return { kind: 'number', value: t.value };
      case 'time':
        return { kind: 'time', seconds: t.value };
      case 'text':
        return { kind: 'text', value: t.text };
      case 'variable':
        return { kind: 'variable', name: t.text };
      case 'name': {
        if (!t.quoted && /^(?:true|false)$/i.test(t.text)) return { kind: 'truth', value: t.text.toLowerCase() === 'true' };
        if (!t.quoted && t.text.toLowerCase() === 'null') return { kind: 'nothing' };
        if (t.quoted || !this.eat('(')) return { kind: 'field', name: t.text };
        const args = this.args(() => this.is(')'));
        this.need(')');
        return { kind: 'call', name: t.text.toLowerCase(), args };
      }
      case 'op': {
        if (t.text === '(') {
          const items = this.args(() => this.is(')'));
          this.need(')');
          return items.length === 1 && !items[0]!.name && !items[0]!.order ? items[0]!.value : { kind: 'list', items };
        }
        if (t.text === '{') {
          const items = this.args(() => this.is('}'));
          this.need('}');
          return { kind: 'list', items };
        }
        if (t.text === '[') {
          if (++this.depth > MAX_DEPTH) throw new Untranslatable('its query is nested too deeply');
          const commands = this.query(true);
          this.need(']');
          this.depth--;
          return { kind: 'query', commands };
        }
      }
    }
    this.at--;
    throw this.unexpected();
  }
}

/** The name that a field, or a list of one field, stands for. */
export function fieldName(e: Expr): string | undefined {
  if (e.kind === 'field') return e.name;
  if (e.kind === 'text') return e.value;
  return e.kind === 'list' && e.items.length === 1 ? fieldName(e.items[0]!.value) : undefined;
}

export const parseDql = (text: string): Command[] => new Parser(tokens(text)).query();

/** How DQL names a field that got no name: the expression itself. */
export function written(e: Expr): string {
  const args = (list: Argument[]) => list.map((a) => `${a.name ? `${a.name}${a.option ? ':' : '='}` : ''}${written(a.value)}`).join(', ');
  switch (e.kind) {
    case 'number':
    case 'truth':
      return String(e.value);
    case 'text':
      return JSON.stringify(e.value);
    case 'nothing':
      return 'null';
    case 'time':
      return `${e.seconds}s`;
    case 'variable':
      return `$${e.name}`;
    case 'field':
      return e.name;
    case 'call':
      return `${e.name}(${args(e.args)})`;
    case 'list':
      return `{${args(e.items)}}`;
    case 'each':
      return `${written(e.of)}[]`;
    case 'part':
      return `${written(e.of)}[${written(e.index)}]`;
    case 'not':
      return `not ${written(e.of)}`;
    case 'negative':
      return `-${written(e.of)}`;
    case 'binary':
      return `${written(e.left)} ${e.op} ${written(e.right)}`;
    case 'query':
      return '[…]';
  }
}

/** The parts of `a and b and c`, or of a chain with another operator. */
export function chain(e: Expr, op: string): Expr[] {
  const out: Expr[] = [];
  let rest = e;
  while (rest.kind === 'binary' && rest.op === op) {
    out.unshift(rest.right);
    rest = rest.left;
  }
  out.unshift(rest);
  return out.flatMap((x, i) => (i && x.kind === 'binary' && x.op === op ? chain(x, op) : [x]));
}
