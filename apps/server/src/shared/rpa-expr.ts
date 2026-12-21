// The RPA expression language: a small, side-effect free language for values in bot steps
// (`total > 100 && inputs.region == 'eu'`, `formatDate(addDays(now(), -1), 'yyyy-LL-dd')`) and
// `{{ … }}` placeholders in text fields. This module only tokenizes and parses, so the web designer
// can validate expressions inline; evaluation lives on the server (rpa/expr.ts). Shared with the web.

export type ExprNode =
  | { k: 'lit'; v: string | number | boolean | null; pos: number }
  | { k: 'id'; name: string; pos: number }
  | { k: 'mem'; obj: ExprNode; prop: string; pos: number }
  | { k: 'idx'; obj: ExprNode; index: ExprNode; pos: number }
  | { k: 'call'; fn: string; args: ExprNode[]; pos: number }
  | { k: 'un'; op: '!' | '-' | '+'; x: ExprNode; pos: number }
  | { k: 'bin'; op: BinaryOp; a: ExprNode; b: ExprNode; pos: number }
  | { k: 'cond'; c: ExprNode; a: ExprNode; b: ExprNode; pos: number }
  | { k: 'arr'; items: ExprNode[]; pos: number }
  | { k: 'obj'; entries: Array<[string, ExprNode]>; pos: number };

export type BinaryOp = '+' | '-' | '*' | '/' | '%' | '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||' | '??';

export class ExprError extends Error {
  constructor(
    message: string,
    public pos: number,
  ) {
    super(message);
    this.name = 'ExprError';
  }
}

/** Limits that keep parsing and evaluation cheap whatever a bot author writes. */
export const EXPR_LIMITS = {
  maxSourceLength: 10_000,
  maxDepth: 64,
  maxStringLength: 1_000_000,
  maxListLength: 100_000,
  /** Nodes evaluated per expression (loops over lists count each element visited by a function). */
  maxOps: 1_000_000,
};

export interface ExprFunctionDef {
  name: string;
  /** Signature shown in the designer and the docs. */
  sig: string;
  description: string;
  min: number;
  max: number;
  group: 'text' | 'number' | 'list' | 'date' | 'data' | 'other';
}

const f = (group: ExprFunctionDef['group'], name: string, sig: string, min: number, max: number, description: string): ExprFunctionDef => ({ group, name, sig, min, max, description });

/** Every function the evaluator provides. Calls to anything else are rejected when parsing. */
export const EXPR_FUNCTIONS: ExprFunctionDef[] = [
  f('text', 'upper', 'upper(text)', 1, 1, 'Upper-cases text.'),
  f('text', 'lower', 'lower(text)', 1, 1, 'Lower-cases text.'),
  f('text', 'trim', 'trim(text)', 1, 1, 'Removes surrounding whitespace.'),
  f('text', 'capitalize', 'capitalize(text)', 1, 1, 'Upper-cases the first letter.'),
  f('text', 'len', 'len(text | list | object)', 1, 1, 'Length of text or a list, or the number of keys of an object.'),
  f('text', 'substr', 'substr(text, start, length?)', 2, 3, 'Part of the text from start (0-based).'),
  f('text', 'slice', 'slice(text | list, start, end?)', 2, 3, 'Part of text or a list; negative positions count from the end.'),
  f('text', 'replace', 'replace(text, find, with)', 3, 3, 'Replaces every occurrence of find (plain text).'),
  f('text', 'replaceRegex', 'replaceRegex(text, pattern, with, flags?)', 3, 4, 'Replaces regular expression matches ($1 refers to groups).'),
  f('text', 'split', 'split(text, separator)', 2, 2, 'Splits text into a list.'),
  f('text', 'join', 'join(list, separator?)', 1, 2, 'Joins a list into text (default separator ", ").'),
  f('text', 'contains', 'contains(text | list, value)', 2, 2, 'Whether text contains a substring, or a list contains a value.'),
  f('text', 'startsWith', 'startsWith(text, prefix)', 2, 2, 'Whether text starts with prefix.'),
  f('text', 'endsWith', 'endsWith(text, suffix)', 2, 2, 'Whether text ends with suffix.'),
  f('text', 'padStart', 'padStart(text, length, char?)', 2, 3, 'Pads text on the left (default with spaces).'),
  f('text', 'padEnd', 'padEnd(text, length, char?)', 2, 3, 'Pads text on the right.'),
  f('text', 'matches', 'matches(text, pattern, flags?)', 2, 3, 'Whether a regular expression matches.'),
  f('text', 'regexGet', 'regexGet(text, pattern, group?, flags?)', 2, 4, 'The first match of a regular expression (or one of its groups).'),
  f('text', 'regexAll', 'regexAll(text, pattern, group?, flags?)', 2, 4, 'Every match of a regular expression (or one of its groups).'),
  f('text', 'string', 'string(value)', 1, 1, 'Converts a value to text (objects and lists become JSON).'),
  f('text', 'urlEncode', 'urlEncode(text)', 1, 1, 'Percent-encodes text for a URL.'),
  f('text', 'urlDecode', 'urlDecode(text)', 1, 1, 'Decodes percent-encoded text.'),
  f('text', 'base64', 'base64(text)', 1, 1, 'Base64-encodes text (UTF-8).'),
  f('text', 'unbase64', 'unbase64(text)', 1, 1, 'Decodes base64 into text (UTF-8).'),
  f('number', 'number', 'number(value)', 1, 1, 'Parses a number; ignores currency symbols, spaces and thousands separators ("$1,234.50" → 1234.5).'),
  f('number', 'int', 'int(value)', 1, 1, 'Parses a whole number (truncates).'),
  f('number', 'round', 'round(number, digits?)', 1, 2, 'Rounds to a number of decimal places (default 0).'),
  f('number', 'floor', 'floor(number)', 1, 1, 'Rounds down.'),
  f('number', 'ceil', 'ceil(number)', 1, 1, 'Rounds up.'),
  f('number', 'abs', 'abs(number)', 1, 1, 'Absolute value.'),
  f('number', 'min', 'min(a, b, … | list)', 1, 50, 'The smallest number.'),
  f('number', 'max', 'max(a, b, … | list)', 1, 50, 'The largest number.'),
  f('number', 'sum', 'sum(list, field?)', 1, 2, 'Sum of a list of numbers, or of one field of a list of objects.'),
  f('number', 'avg', 'avg(list, field?)', 1, 2, 'Average of a list of numbers, or of one field of a list of objects.'),
  f('number', 'toFixed', 'toFixed(number, digits)', 2, 2, 'Formats a number with a fixed number of decimals ("12.50").'),
  f('number', 'formatNumber', 'formatNumber(number, digits?)', 1, 2, 'Formats a number with thousands separators ("1,234.5").'),
  f('number', 'random', 'random(min, max)', 2, 2, 'A random whole number between min and max (inclusive).'),
  f('list', 'count', 'count(list)', 1, 1, 'Number of items in a list.'),
  f('list', 'first', 'first(list)', 1, 1, 'The first item (null when empty).'),
  f('list', 'last', 'last(list)', 1, 1, 'The last item (null when empty).'),
  f('list', 'at', 'at(list, index)', 2, 2, 'The item at a position; negative positions count from the end.'),
  f('list', 'pluck', 'pluck(list, field)', 2, 2, 'One field of every object in a list.'),
  f('list', 'where', 'where(list, field, value)', 3, 3, 'Objects whose field equals value.'),
  f('list', 'whereNot', 'whereNot(list, field, value)', 3, 3, 'Objects whose field does not equal value.'),
  f('list', 'sortBy', "sortBy(list, field?, 'asc' | 'desc')", 1, 3, 'Sorts a list (of objects by a field).'),
  f('list', 'unique', 'unique(list)', 1, 1, 'Removes duplicate values.'),
  f('list', 'reverse', 'reverse(list)', 1, 1, 'Reverses a list.'),
  f('list', 'range', 'range(start, end, step?)', 2, 3, 'Numbers from start up to (not including) end.'),
  f('list', 'flatten', 'flatten(list)', 1, 1, 'Flattens one level of nested lists.'),
  f('list', 'compact', 'compact(list)', 1, 1, 'Removes null, empty and false values.'),
  f('list', 'indexOf', 'indexOf(text | list, value)', 2, 2, 'Position of value (-1 when absent).'),
  f('list', 'difference', 'difference(a, b)', 2, 2, 'Items of list a that are not in list b.'),
  f('list', 'intersect', 'intersect(a, b)', 2, 2, 'Items in both lists.'),
  f('list', 'keys', 'keys(object)', 1, 1, 'The keys of an object.'),
  f('list', 'values', 'values(object)', 1, 1, 'The values of an object.'),
  f('list', 'merge', 'merge(a, b, …)', 1, 20, 'Merges objects (later keys win).'),
  f('list', 'append', 'append(list, item)', 2, 2, 'A copy of the list with item added at the end.'),
  f('date', 'now', 'now()', 0, 0, 'The current time (ISO 8601, UTC).'),
  f('date', 'today', 'today(timezone?)', 0, 1, "Today's date (yyyy-MM-dd) in a timezone (default UTC)."),
  f('date', 'date', 'date(value)', 1, 1, 'Parses a date (ISO text, epoch milliseconds) into ISO 8601.'),
  f('date', 'parseDate', 'parseDate(text, format, timezone?)', 2, 3, "Parses text in a format such as 'dd/LL/yyyy'."),
  f('date', 'formatDate', 'formatDate(date, format, timezone?)', 2, 3, "Formats a date, e.g. formatDate(now(), 'yyyy-LL-dd HH:mm', 'Europe/London')."),
  f('date', 'addDays', 'addDays(date, days)', 2, 2, 'Adds (or subtracts) days.'),
  f('date', 'addHours', 'addHours(date, hours)', 2, 2, 'Adds (or subtracts) hours.'),
  f('date', 'addMinutes', 'addMinutes(date, minutes)', 2, 2, 'Adds (or subtracts) minutes.'),
  f('date', 'addMonths', 'addMonths(date, months)', 2, 2, 'Adds (or subtracts) calendar months.'),
  f('date', 'diffDays', 'diffDays(a, b)', 2, 2, 'Days from b to a (a − b), with decimals.'),
  f('date', 'diffMinutes', 'diffMinutes(a, b)', 2, 2, 'Minutes from b to a (a − b).'),
  f('date', 'startOfDay', 'startOfDay(date, timezone?)', 1, 2, 'Midnight at the start of the day.'),
  f('date', 'startOfMonth', 'startOfMonth(date, timezone?)', 1, 2, 'The first moment of the month.'),
  f('date', 'endOfMonth', 'endOfMonth(date, timezone?)', 1, 2, 'The last moment of the month.'),
  f('date', 'weekday', 'weekday(date, timezone?)', 1, 2, 'Day of the week, 1 (Monday) to 7 (Sunday).'),
  f('date', 'toMillis', 'toMillis(date)', 1, 1, 'Epoch milliseconds.'),
  f('data', 'json', 'json(text)', 1, 1, 'Parses JSON text.'),
  f('data', 'toJson', 'toJson(value)', 1, 1, 'Serializes a value as JSON text.'),
  f('data', 'jsonPath', 'jsonPath(value, path)', 2, 2, "Values matching a JSONPath expression, e.g. jsonPath(resp.body, '$.items[*].id')."),
  f('data', 'get', 'get(object, path, default?)', 2, 3, "A nested value by dotted path, e.g. get(row, 'address.city')."),
  f('other', 'default', 'default(value, fallback)', 2, 2, 'fallback when value is null or empty text.'),
  f('other', 'coalesce', 'coalesce(a, b, …)', 1, 20, 'The first value that is not null or empty.'),
  f('other', 'if', 'if(condition, then, else)', 3, 3, 'then when condition is truthy, otherwise else.'),
  f('other', 'isEmpty', 'isEmpty(value)', 1, 1, 'Whether a value is null, empty text, an empty list or an empty object.'),
  f('other', 'type', 'type(value)', 1, 1, "'text', 'number', 'boolean', 'list', 'object' or 'null'."),
  f('other', 'bool', 'bool(value)', 1, 1, "Converts to true/false ('false', '0', '' and 'no' are false)."),
  f('other', 'uuid', 'uuid()', 0, 0, 'A random UUID.'),
  f('other', 'sha256', 'sha256(text)', 1, 1, 'SHA-256 digest (hex).'),
  f('other', 'totp', 'totp(secret)', 1, 1, 'The current 6-digit TOTP code for a base32 secret (RFC 6238).'),
];

export const EXPR_FUNCTION_MAP = new Map(EXPR_FUNCTIONS.map((fn) => [fn.name, fn]));

/** Words that cannot be used as variable names. */
export const RESERVED_NAMES = new Set(['true', 'false', 'null', 'and', 'or', 'not', '__proto__', 'constructor', 'prototype']);
export const BLOCKED_PROPS = new Set(['__proto__', 'constructor', 'prototype', '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__']);

type Tok =
  | { t: 'num'; v: number; pos: number }
  | { t: 'str'; v: string; pos: number }
  | { t: 'id'; v: string; pos: number }
  | { t: 'op'; v: string; pos: number }
  | { t: 'eof'; pos: number };

const OPS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '??', '<', '>', '+', '-', '*', '/', '%', '!', '?', ':', '(', ')', '[', ']', '{', '}', ',', '.'];

function tokenize(src: string, offset: number): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      i++;
      continue;
    }
    const pos = offset + i;
    if ((c >= '0' && c <= '9') || (c === '.' && src[i + 1] !== undefined && src[i + 1]! >= '0' && src[i + 1]! <= '9')) {
      const m = /^(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new ExprError('Invalid number', pos);
      out.push({ t: 'num', v: Number(m[0]), pos });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let s = '';
      for (;;) {
        if (j >= src.length) throw new ExprError('Unterminated text (missing closing quote)', pos);
        const d = src[j]!;
        if (d === c) break;
        if (d === '\\') {
          const e = src[j + 1];
          if (e === undefined) throw new ExprError('Unterminated text (missing closing quote)', pos);
          if (e === 'n') s += '\n';
          else if (e === 't') s += '\t';
          else if (e === 'r') s += '\r';
          else if (e === 'u') {
            const hex = src.slice(j + 2, j + 6);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new ExprError('Invalid \\u escape', offset + j);
            s += String.fromCharCode(parseInt(hex, 16));
            j += 4;
          } else s += e;
          j += 2;
          continue;
        }
        s += d;
        j++;
      }
      out.push({ t: 'str', v: s, pos });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i))!;
      out.push({ t: 'id', v: m[0], pos });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExprError(`Unexpected character "${c}"`, pos);
    out.push({ t: 'op', v: op === '===' ? '==' : op === '!==' ? '!=' : op, pos });
    i += op.length;
  }
  out.push({ t: 'eof', pos: offset + src.length });
  return out;
}

class Parser {
  private i = 0;
  private depth = 0;
  constructor(private toks: Tok[]) {}

  private peek(): Tok {
    return this.toks[this.i]!;
  }
  private next(): Tok {
    return this.toks[this.i++]!;
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.t === 'op' && t.v === v;
  }
  private isWord(v: string): boolean {
    const t = this.peek();
    return t.t === 'id' && t.v === v;
  }
  private expect(v: string): void {
    const t = this.next();
    if (t.t !== 'op' || t.v !== v) throw new ExprError(`Expected "${v}" but found ${describe(t)}`, t.pos);
  }

  parseAll(): ExprNode {
    if (this.peek().t === 'eof') throw new ExprError('Expression is empty', this.peek().pos);
    const node = this.ternary();
    const t = this.peek();
    if (t.t !== 'eof') throw new ExprError(`Unexpected ${describe(t)}`, t.pos);
    return node;
  }

  private nest<T>(fn: () => T): T {
    if (++this.depth > EXPR_LIMITS.maxDepth) throw new ExprError('Expression is nested too deeply', this.peek().pos);
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  private ternary(): ExprNode {
    return this.nest(() => {
      const c = this.nullish();
      if (!this.isOp('?')) return c;
      const pos = this.next().pos;
      const a = this.ternary();
      this.expect(':');
      const b = this.ternary();
      return { k: 'cond', c, a, b, pos };
    });
  }

  private nullish(): ExprNode {
    let a = this.or();
    while (this.isOp('??')) {
      const pos = this.next().pos;
      a = { k: 'bin', op: '??', a, b: this.or(), pos };
    }
    return a;
  }

  private or(): ExprNode {
    let a = this.and();
    while (this.isOp('||') || this.isWord('or')) {
      const pos = this.next().pos;
      a = { k: 'bin', op: '||', a, b: this.and(), pos };
    }
    return a;
  }

  private and(): ExprNode {
    let a = this.equality();
    while (this.isOp('&&') || this.isWord('and')) {
      const pos = this.next().pos;
      a = { k: 'bin', op: '&&', a, b: this.equality(), pos };
    }
    return a;
  }

  private equality(): ExprNode {
    let a = this.comparison();
    while (this.isOp('==') || this.isOp('!=')) {
      const t = this.next() as { v: BinaryOp; pos: number };
      a = { k: 'bin', op: t.v, a, b: this.comparison(), pos: t.pos };
    }
    return a;
  }

  private comparison(): ExprNode {
    let a = this.additive();
    while (this.isOp('<') || this.isOp('<=') || this.isOp('>') || this.isOp('>=')) {
      const t = this.next() as { v: BinaryOp; pos: number };
      a = { k: 'bin', op: t.v, a, b: this.additive(), pos: t.pos };
    }
    return a;
  }

  private additive(): ExprNode {
    let a = this.multiplicative();
    while (this.isOp('+') || this.isOp('-')) {
      const t = this.next() as { v: BinaryOp; pos: number };
      a = { k: 'bin', op: t.v, a, b: this.multiplicative(), pos: t.pos };
    }
    return a;
  }

  private multiplicative(): ExprNode {
    let a = this.unary();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
      const t = this.next() as { v: BinaryOp; pos: number };
      a = { k: 'bin', op: t.v, a, b: this.unary(), pos: t.pos };
    }
    return a;
  }

  private unary(): ExprNode {
    return this.nest(() => {
      if (this.isOp('!') || this.isWord('not')) {
        const pos = this.next().pos;
        return { k: 'un', op: '!', x: this.unary(), pos };
      }
      if (this.isOp('-') || this.isOp('+')) {
        const t = this.next() as { v: '-' | '+'; pos: number };
        return { k: 'un', op: t.v, x: this.unary(), pos: t.pos };
      }
      return this.postfix();
    });
  }

  private postfix(): ExprNode {
    let node = this.primary();
    for (;;) {
      if (this.isOp('.')) {
        this.next();
        const t = this.next();
        if (t.t !== 'id') throw new ExprError(`Expected a property name after "." but found ${describe(t)}`, t.pos);
        if (BLOCKED_PROPS.has(t.v)) throw new ExprError(`"${t.v}" cannot be accessed`, t.pos);
        if (this.isOp('(')) {
          // Method-call sugar: list.join(', ') is join(list, ', ').
          const args = this.args();
          node = this.call(t.v, [node, ...args], t.pos);
        } else node = { k: 'mem', obj: node, prop: t.v, pos: t.pos };
        continue;
      }
      if (this.isOp('[')) {
        const pos = this.next().pos;
        const index = this.ternary();
        this.expect(']');
        if (index.k === 'lit' && typeof index.v === 'string' && BLOCKED_PROPS.has(index.v)) throw new ExprError(`"${index.v}" cannot be accessed`, pos);
        node = { k: 'idx', obj: node, index, pos };
        continue;
      }
      return node;
    }
  }

  private args(): ExprNode[] {
    this.expect('(');
    const args: ExprNode[] = [];
    if (!this.isOp(')')) {
      for (;;) {
        args.push(this.ternary());
        if (this.isOp(',')) {
          this.next();
          continue;
        }
        break;
      }
    }
    this.expect(')');
    return args;
  }

  private call(name: string, args: ExprNode[], pos: number): ExprNode {
    const def = EXPR_FUNCTION_MAP.get(name);
    if (!def) throw new ExprError(`Unknown function "${name}"`, pos);
    if (args.length < def.min || args.length > def.max) {
      const want = def.min === def.max ? `${def.min}` : def.max >= 20 ? `at least ${def.min}` : `${def.min} to ${def.max}`;
      throw new ExprError(`${name}() takes ${want} argument${def.max === 1 && def.min === 1 ? '' : 's'}: ${def.sig}`, pos);
    }
    return { k: 'call', fn: name, args, pos };
  }

  private primary(): ExprNode {
    const t = this.next();
    switch (t.t) {
      case 'num':
        return { k: 'lit', v: t.v, pos: t.pos };
      case 'str':
        return { k: 'lit', v: t.v, pos: t.pos };
      case 'id': {
        if (t.v === 'true' || t.v === 'false') return { k: 'lit', v: t.v === 'true', pos: t.pos };
        if (t.v === 'null') return { k: 'lit', v: null, pos: t.pos };
        if (RESERVED_NAMES.has(t.v)) throw new ExprError(`Unexpected "${t.v}"`, t.pos);
        if (this.isOp('(')) return this.call(t.v, this.args(), t.pos);
        return { k: 'id', name: t.v, pos: t.pos };
      }
      case 'op': {
        if (t.v === '(') {
          const inner = this.ternary();
          this.expect(')');
          return inner;
        }
        if (t.v === '[') {
          const items: ExprNode[] = [];
          if (!this.isOp(']')) {
            for (;;) {
              items.push(this.ternary());
              if (this.isOp(',')) {
                this.next();
                if (this.isOp(']')) break;
                continue;
              }
              break;
            }
          }
          this.expect(']');
          return { k: 'arr', items, pos: t.pos };
        }
        if (t.v === '{') {
          const entries: Array<[string, ExprNode]> = [];
          if (!this.isOp('}')) {
            for (;;) {
              const key = this.next();
              if (key.t !== 'id' && key.t !== 'str') throw new ExprError(`Expected a key but found ${describe(key)}`, key.pos);
              if (BLOCKED_PROPS.has(key.v)) throw new ExprError(`"${key.v}" cannot be used as a key`, key.pos);
              this.expect(':');
              entries.push([key.v, this.ternary()]);
              if (this.isOp(',')) {
                this.next();
                if (this.isOp('}')) break;
                continue;
              }
              break;
            }
          }
          this.expect('}');
          return { k: 'obj', entries, pos: t.pos };
        }
        throw new ExprError(`Unexpected ${describe(t)}`, t.pos);
      }
      case 'eof':
        throw new ExprError('Unexpected end of expression', t.pos);
    }
  }
}

function describe(t: Tok): string {
  switch (t.t) {
    case 'eof':
      return 'the end of the expression';
    case 'num':
      return `number ${t.v}`;
    case 'str':
      return 'text';
    case 'id':
      return `"${t.v}"`;
    case 'op':
      return `"${t.v}"`;
  }
}

const cache = new Map<string, ExprNode>();

/** Parses an expression. Throws ExprError (with a position) on syntax errors and unknown functions. */
export function parseExpression(src: string, offset = 0): ExprNode {
  if (src.length > EXPR_LIMITS.maxSourceLength) throw new ExprError(`Expression is longer than ${EXPR_LIMITS.maxSourceLength} characters`, offset);
  const key = offset === 0 ? src : '';
  if (key) {
    const hit = cache.get(key);
    if (hit) return hit;
  }
  const node = new Parser(tokenize(src, offset)).parseAll();
  if (key) {
    if (cache.size > 2000) cache.clear();
    cache.set(key, node);
  }
  return node;
}

export type TemplatePart = { text: string } | { expr: ExprNode; src: string };

/** Splits text with `{{ expression }}` placeholders. A lone `{{` without `}}` is plain text. */
export function parseTemplate(src: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf('{{', i);
    if (open < 0) break;
    const close = src.indexOf('}}', open + 2);
    if (close < 0) break;
    if (open > i) parts.push({ text: src.slice(i, open) });
    const inner = src.slice(open + 2, close);
    const lead = inner.length - inner.trimStart().length;
    const exprSrc = inner.trim();
    if (!exprSrc) throw new ExprError('Empty {{ }} placeholder', open);
    parts.push({ expr: parseExpression(exprSrc, open + 2 + lead), src: exprSrc });
    i = close + 2;
  }
  if (i < src.length) parts.push({ text: src.slice(i) });
  return parts;
}

export function hasPlaceholders(src: string): boolean {
  return /\{\{[\s\S]*?\}\}/.test(src);
}

/** Validates an expression, returning a message (with the position) or null. */
export function expressionError(src: string): string | null {
  try {
    parseExpression(src);
    return null;
  } catch (err) {
    return err instanceof ExprError ? `${err.message} (at ${err.pos + 1})` : String(err);
  }
}

/** Validates the placeholders of a text field, returning a message or null. */
export function templateError(src: string): string | null {
  try {
    parseTemplate(src);
    return null;
  } catch (err) {
    return err instanceof ExprError ? `${err.message} (at ${err.pos + 1})` : String(err);
  }
}

/**
 * The dotted paths an expression reads from the scope, such as "inputs.region" or "vault.portal.password".
 * Computed index access stops a path (vault[inputs.name] yields "vault").
 */
export function referencedPaths(node: ExprNode, out: Set<string> = new Set()): Set<string> {
  const pathOf = (n: ExprNode): string | null => {
    if (n.k === 'id') return n.name;
    if (n.k === 'mem') {
      const base = pathOf(n.obj);
      return base === null ? null : `${base}.${n.prop}`;
    }
    if (n.k === 'idx' && n.index.k === 'lit' && typeof n.index.v === 'string') {
      const base = pathOf(n.obj);
      return base === null ? null : `${base}.${n.index.v}`;
    }
    return null;
  };
  const visit = (n: ExprNode): void => {
    const p = n.k === 'id' || n.k === 'mem' || n.k === 'idx' ? pathOf(n) : null;
    if (p !== null) {
      out.add(p);
      if (n.k === 'idx') visit(n.index);
      return;
    }
    switch (n.k) {
      case 'mem':
        visit(n.obj);
        break;
      case 'idx':
        visit(n.obj);
        visit(n.index);
        break;
      case 'call':
        n.args.forEach(visit);
        break;
      case 'un':
        visit(n.x);
        break;
      case 'bin':
        visit(n.a);
        visit(n.b);
        break;
      case 'cond':
        visit(n.c);
        visit(n.a);
        visit(n.b);
        break;
      case 'arr':
        n.items.forEach(visit);
        break;
      case 'obj':
        n.entries.forEach(([, v]) => visit(v));
        break;
      default:
        break;
    }
  };
  visit(node);
  return out;
}

/** referencedPaths for every placeholder of a text field (ignores syntax errors). */
export function templatePaths(src: string, out: Set<string> = new Set()): Set<string> {
  try {
    for (const part of parseTemplate(src)) if ('expr' in part) referencedPaths(part.expr, out);
  } catch {
    /* reported by validation */
  }
  return out;
}

export function expressionPaths(src: string, out: Set<string> = new Set()): Set<string> {
  try {
    referencedPaths(parseExpression(src), out);
  } catch {
    /* reported by validation */
  }
  return out;
}
