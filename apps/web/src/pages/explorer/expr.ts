// Computed columns: a small expression language evaluated per result row in the browser. It is
// parsed into closures by hand (no eval), and only reads values of the current row.
//
//   error_pct = round(100 * errors / total, 2)
//   label     = if(errors > 10, 'hot', 'ok') || ' ' || upper(service)
//
// Columns are referenced by name, or as [column name] when the name is not a plain identifier.

export type Value = number | string | boolean | null;
type Fn = (row: readonly unknown[]) => Value;

export class ExprError extends Error {
  constructor(
    message: string,
    public offset: number,
  ) {
    super(message);
    this.name = 'ExprError';
  }
}

interface Tok {
  k: 'num' | 'str' | 'ident' | 'col' | 'op' | 'eof';
  v: string;
  at: number;
}

const MAX_LENGTH = 2000;
const MAX_DEPTH = 64;

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const at = i;
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i))!;
      out.push({ k: 'num', v: m[0], at });
      i += m[0].length;
    } else if (c === "'" || c === '"') {
      let s = '';
      i++;
      for (;;) {
        if (i >= src.length) throw new ExprError('Unterminated string', at);
        if (src[i] === c) {
          if (src[i + 1] === c) {
            s += c;
            i += 2;
            continue;
          }
          i++;
          break;
        }
        s += src[i];
        i++;
      }
      out.push({ k: 'str', v: s, at });
    } else if (c === '[') {
      const close = src.indexOf(']', i + 1);
      if (close < 0) throw new ExprError('Missing ] after a column name', at);
      out.push({ k: 'col', v: src.slice(i + 1, close), at });
      i = close + 1;
    } else if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ k: 'ident', v: m[0], at });
      i += m[0].length;
    } else {
      const two = src.slice(i, i + 2);
      if (['<=', '>=', '<>', '!=', '==', '||', '&&'].includes(two)) {
        out.push({ k: 'op', v: two, at });
        i += 2;
      } else if ('+-*/%()<>=,!'.includes(c)) {
        out.push({ k: 'op', v: c, at });
        i++;
      } else throw new ExprError(`Unexpected character ${JSON.stringify(c)}`, at);
    }
  }
  out.push({ k: 'eof', v: '', at: src.length });
  return out;
}

function num(v: Value): number | null {
  if (v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function text(v: Value): string | null {
  if (v === null) return null;
  return typeof v === 'string' ? v : String(v);
}

function truthy(v: Value): boolean {
  if (v === null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  return v !== '' && v.toLowerCase() !== 'false';
}

function time(v: Value): Date | null {
  if (v === null || typeof v === 'boolean') return null;
  const d = new Date(typeof v === 'number' ? v : String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

function cell(v: unknown): Value {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
  return JSON.stringify(v);
}

const finite = (n: number): Value => (Number.isFinite(n) ? n : null);

const num1 = (f: (n: number) => number) => (args: Value[]) => {
  const n = num(args[0]!);
  return n === null ? null : finite(f(n));
};

const FUNCTIONS: Record<string, { min: number; max: number; call: (args: Value[]) => Value }> = {
  abs: { min: 1, max: 1, call: num1(Math.abs) },
  ceil: { min: 1, max: 1, call: num1(Math.ceil) },
  floor: { min: 1, max: 1, call: num1(Math.floor) },
  sqrt: { min: 1, max: 1, call: num1(Math.sqrt) },
  ln: { min: 1, max: 1, call: num1(Math.log) },
  log10: { min: 1, max: 1, call: num1(Math.log10) },
  exp: { min: 1, max: 1, call: num1(Math.exp) },
  round: {
    min: 1,
    max: 2,
    call: (a) => {
      const n = num(a[0]!);
      const d = a.length > 1 ? num(a[1]!) : 0;
      if (n === null || d === null) return null;
      const f = 10 ** Math.max(0, Math.min(10, Math.trunc(d)));
      return finite(Math.round(n * f) / f);
    },
  },
  pow: {
    min: 2,
    max: 2,
    call: (a) => {
      const x = num(a[0]!);
      const y = num(a[1]!);
      return x === null || y === null ? null : finite(x ** y);
    },
  },
  min: { min: 1, max: 32, call: (a) => pick(a, (x, y) => x < y) },
  max: { min: 1, max: 32, call: (a) => pick(a, (x, y) => x > y) },
  coalesce: { min: 1, max: 32, call: (a) => a.find((v) => v !== null && v !== '') ?? null },
  if: { min: 2, max: 3, call: (a) => (truthy(a[0]!) ? a[1]! : (a[2] ?? null)) },
  concat: { min: 1, max: 32, call: (a) => a.map((v) => text(v) ?? '').join('') },
  lower: { min: 1, max: 1, call: (a) => text(a[0]!)?.toLowerCase() ?? null },
  upper: { min: 1, max: 1, call: (a) => text(a[0]!)?.toUpperCase() ?? null },
  trim: { min: 1, max: 1, call: (a) => text(a[0]!)?.trim() ?? null },
  length: { min: 1, max: 1, call: (a) => text(a[0]!)?.length ?? null },
  substr: {
    min: 2,
    max: 3,
    call: (a) => {
      const s = text(a[0]!);
      const start = num(a[1]!);
      const len = a.length > 2 ? num(a[2]!) : null;
      if (s === null || start === null) return null;
      const from = Math.max(0, Math.trunc(start) - 1);
      return len === null ? s.slice(from) : s.slice(from, from + Math.max(0, Math.trunc(len)));
    },
  },
  contains: { min: 2, max: 2, call: (a) => (text(a[0]!) === null || text(a[1]!) === null ? null : text(a[0]!)!.includes(text(a[1]!)!)) },
  number: { min: 1, max: 1, call: (a) => num(a[0]!) },
  text: { min: 1, max: 1, call: (a) => text(a[0]!) },
  year: { min: 1, max: 1, call: (a) => time(a[0]!)?.getUTCFullYear() ?? null },
  month: { min: 1, max: 1, call: (a) => (time(a[0]!) ? time(a[0]!)!.getUTCMonth() + 1 : null) },
  day: { min: 1, max: 1, call: (a) => time(a[0]!)?.getUTCDate() ?? null },
  hour: { min: 1, max: 1, call: (a) => time(a[0]!)?.getUTCHours() ?? null },
  minute: { min: 1, max: 1, call: (a) => time(a[0]!)?.getUTCMinutes() ?? null },
  weekday: { min: 1, max: 1, call: (a) => time(a[0]!)?.getUTCDay() ?? null },
  epoch_ms: { min: 1, max: 1, call: (a) => time(a[0]!)?.getTime() ?? null },
};
FUNCTIONS.len = FUNCTIONS.length!;
FUNCTIONS.log = FUNCTIONS.ln!;
FUNCTIONS.iif = FUNCTIONS.if!;

export const EXPR_FUNCTIONS = Object.keys(FUNCTIONS).sort();

function pick(a: Value[], better: (x: number, y: number) => boolean): Value {
  let best: number | null = null;
  for (const v of a) {
    const n = num(v);
    if (n !== null && (best === null || better(n, best))) best = n;
  }
  return best;
}

function compare(op: string, l: Value, r: Value): Value {
  if (l === null || r === null) return null;
  const ln = num(l);
  const rn = num(r);
  const both = typeof l !== 'string' || typeof r !== 'string' ? ln !== null && rn !== null : false;
  const a: number | string = both ? ln! : String(l);
  const b: number | string = both ? rn! : String(r);
  switch (op) {
    case '=':
    case '==':
      return a === b;
    case '!=':
    case '<>':
      return a !== b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
    case '>':
      return a > b;
    default:
      return a >= b;
  }
}

function arith(op: string, l: Value, r: Value): Value {
  const a = num(l);
  const b = num(r);
  if (a === null || b === null) return null;
  switch (op) {
    case '+':
      return finite(a + b);
    case '-':
      return finite(a - b);
    case '*':
      return finite(a * b);
    case '/':
      return b === 0 ? null : finite(a / b);
    default:
      return b === 0 ? null : finite(a % b);
  }
}

/** Compiles an expression against the result columns; throws ExprError with the offset of the problem. */
export function compileExpr(src: string, columns: readonly string[]): Fn {
  if (src.length > MAX_LENGTH) throw new ExprError(`Expressions are limited to ${MAX_LENGTH} characters`, MAX_LENGTH);
  if (!src.trim()) throw new ExprError('Enter an expression', 0);
  const toks = lex(src);
  let p = 0;
  let depth = 0;
  const peek = () => toks[p]!;
  const isOp = (...ops: string[]) => peek().k === 'op' && ops.includes(peek().v);
  const isWord = (w: string) => peek().k === 'ident' && peek().v.toLowerCase() === w;
  const expect = (op: string) => {
    if (!isOp(op)) throw new ExprError(`Expected ${op}`, peek().at);
    p++;
  };
  const columnIndex = (name: string, at: number): number => {
    let i = columns.indexOf(name);
    if (i < 0) i = columns.findIndex((c) => c.toLowerCase() === name.toLowerCase());
    if (i < 0) throw new ExprError(`Unknown column ${name}`, at);
    return i;
  };
  const enter = () => {
    if (++depth > MAX_DEPTH) throw new ExprError('The expression is nested too deeply', peek().at);
  };

  function orExpr(): Fn {
    enter();
    let l = andExpr();
    while (isWord('or')) {
      p++;
      const a = l;
      const b = andExpr();
      l = (row) => truthy(a(row)) || truthy(b(row));
    }
    depth--;
    return l;
  }
  function andExpr(): Fn {
    let l = notExpr();
    while (isWord('and') || isOp('&&')) {
      p++;
      const a = l;
      const b = notExpr();
      l = (row) => truthy(a(row)) && truthy(b(row));
    }
    return l;
  }
  function notExpr(): Fn {
    if (isWord('not') || isOp('!')) {
      p++;
      enter();
      const a = notExpr();
      depth--;
      return (row) => {
        const v = a(row);
        return v === null ? null : !truthy(v);
      };
    }
    return cmpExpr();
  }
  function cmpExpr(): Fn {
    const l = addExpr();
    if (isOp('=', '==', '!=', '<>', '<', '<=', '>', '>=')) {
      const op = peek().v;
      p++;
      const r = addExpr();
      return (row) => compare(op, l(row), r(row));
    }
    return l;
  }
  function addExpr(): Fn {
    let l = mulExpr();
    while (isOp('+', '-', '||')) {
      const op = peek().v;
      p++;
      const a = l;
      const b = mulExpr();
      l =
        op === '||'
          ? (row) => {
              const x = a(row);
              const y = b(row);
              return x === null || y === null ? null : `${text(x)}${text(y)}`;
            }
          : (row) => arith(op, a(row), b(row));
    }
    return l;
  }
  function mulExpr(): Fn {
    let l = unary();
    while (isOp('*', '/', '%')) {
      const op = peek().v;
      p++;
      const a = l;
      const b = unary();
      l = (row) => arith(op, a(row), b(row));
    }
    return l;
  }
  function unary(): Fn {
    if (isOp('-', '+')) {
      const neg = peek().v === '-';
      p++;
      enter();
      const a = unary();
      depth--;
      return neg ? (row) => arith('-', 0, a(row)) : (row) => num(a(row));
    }
    return primary();
  }
  function primary(): Fn {
    const t = peek();
    if (t.k === 'num') {
      p++;
      const n = Number(t.v);
      return () => n;
    }
    if (t.k === 'str') {
      p++;
      return () => t.v;
    }
    if (t.k === 'col') {
      p++;
      const i = columnIndex(t.v, t.at);
      return (row) => cell(row[i]);
    }
    if (t.k === 'op' && t.v === '(') {
      p++;
      enter();
      const e = orExpr();
      depth--;
      expect(')');
      return e;
    }
    if (t.k === 'ident') {
      p++;
      const w = t.v.toLowerCase();
      if (isOp('(')) {
        const fn = FUNCTIONS[w];
        if (!fn || !Object.hasOwn(FUNCTIONS, w)) throw new ExprError(`Unknown function ${t.v}`, t.at);
        p++;
        const args: Fn[] = [];
        if (!isOp(')')) {
          for (;;) {
            enter();
            args.push(orExpr());
            depth--;
            if (isOp(',')) {
              p++;
              continue;
            }
            break;
          }
        }
        expect(')');
        if (args.length < fn.min || args.length > fn.max) {
          const want = fn.min === fn.max ? `${fn.min}` : `${fn.min} to ${fn.max}`;
          throw new ExprError(`${w}() takes ${want} argument${fn.max === 1 ? '' : 's'}`, t.at);
        }
        if (w === 'if' || w === 'iif') {
          const [c, a, b] = args;
          return (row) => (truthy(c!(row)) ? a!(row) : b ? b(row) : null);
        }
        return (row) => fn.call(args.map((a) => a(row)));
      }
      if (w === 'true') return () => true;
      if (w === 'false') return () => false;
      if (w === 'null') return () => null;
      const i = columnIndex(t.v, t.at);
      return (row) => cell(row[i]);
    }
    throw new ExprError(t.k === 'eof' ? 'The expression ends too early' : `Unexpected ${t.v}`, t.at);
  }

  const fn = orExpr();
  if (peek().k !== 'eof') throw new ExprError(`Unexpected ${peek().v || 'text'}`, peek().at);
  return fn;
}

export interface ComputedColumn {
  name: string;
  expr: string;
}

/**
 * Appends computed columns to a result. Each expression can use the columns before it; a broken
 * expression yields an error for that column and nulls in its cells.
 */
export function applyComputed(
  columns: Array<{ name: string; type: string }>,
  rows: unknown[][],
  computed: ComputedColumn[],
): { columns: Array<{ name: string; type: string }>; rows: unknown[][]; errors: Record<string, string> } {
  if (!computed.length) return { columns, rows, errors: {} };
  const outCols = [...columns];
  const fns: Array<Fn | null> = [];
  const errors: Record<string, string> = {};
  for (const c of computed) {
    const name = c.name.trim() || `expr_${outCols.length + 1}`;
    try {
      fns.push(compileExpr(c.expr, outCols.map((o) => o.name)));
    } catch (err) {
      errors[name] = err instanceof Error ? err.message : String(err);
      fns.push(null);
    }
    outCols.push({ name, type: 'computed' });
  }
  const outRows = rows.map((r) => {
    const row = [...r];
    for (const fn of fns) {
      let v: Value = null;
      if (fn) {
        try {
          v = fn(row);
        } catch {
          v = null;
        }
      }
      row.push(v);
    }
    return row;
  });
  // infer the type of each computed column from its values
  for (let i = columns.length; i < outCols.length; i++) {
    const vals = outRows.map((r) => r[i]).filter((v) => v !== null && v !== undefined);
    const type = !vals.length ? 'text' : vals.every((v) => typeof v === 'number') ? 'number' : vals.every((v) => typeof v === 'boolean') ? 'bool' : 'text';
    outCols[i] = { name: outCols[i]!.name, type };
  }
  return { columns: outCols, rows: outRows, errors };
}
