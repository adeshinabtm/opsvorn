// A tiny arithmetic language for the arithmetic processor:
//   (@http.response_time - @http.queue_time) / 1000      round(@bytes / 1024, 1)      max(@a, 0)
// Supports + - * / %, unary minus, parentheses, numbers and attribute references (with or without
// a leading @), and the functions abs, ceil, floor, round(x[, digits]), sqrt, min and max.

export class ExpressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExpressionError';
  }
}

type Node =
  | { k: 'num'; v: number }
  | { k: 'ref'; path: string }
  | { k: 'neg'; a: Node }
  | { k: 'bin'; op: '+' | '-' | '*' | '/' | '%'; a: Node; b: Node }
  | { k: 'call'; fn: string; args: Node[] };

type Token = { t: 'num'; v: number; at: number } | { t: 'id'; v: string; at: number } | { t: 'op'; v: string; at: number };

const FUNCTIONS: Record<string, { min: number; max: number; fn: (...a: number[]) => number }> = {
  abs: { min: 1, max: 1, fn: Math.abs },
  ceil: { min: 1, max: 1, fn: Math.ceil },
  floor: { min: 1, max: 1, fn: Math.floor },
  sqrt: { min: 1, max: 1, fn: Math.sqrt },
  round: {
    min: 1,
    max: 2,
    fn: (x, digits = 0) => {
      const f = 10 ** Math.max(0, Math.min(10, Math.trunc(digits)));
      return Math.round(x * f) / f;
    },
  },
  min: { min: 1, max: 16, fn: Math.min },
  max: { min: 1, max: 16, fn: Math.max },
};

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const num = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      out.push({ t: 'num', v: Number(num[0]), at: i });
      i += num[0].length;
      continue;
    }
    const id = /^@?[A-Za-z_][\w.]*/.exec(src.slice(i));
    if (id) {
      out.push({ t: 'id', v: id[0], at: i });
      i += id[0].length;
      continue;
    }
    if ('+-*/%(),'.includes(c)) {
      out.push({ t: 'op', v: c, at: i });
      i++;
      continue;
    }
    throw new ExpressionError(`Unexpected "${c}" at position ${i + 1}`);
  }
  return out;
}

function parse(src: string): Node {
  if (src.length > 1000) throw new ExpressionError('Expression is too long');
  const tokens = tokenize(src);
  let pos = 0;
  let depth = 0;
  const peek = () => tokens[pos];
  const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new ExpressionError(`Expected "${v}"${peek() ? ` at position ${peek()!.at + 1}` : ' at the end'}`);
    pos++;
  };

  const expr = (): Node => {
    if (++depth > 64) throw new ExpressionError('Expression is nested too deeply');
    let a = term();
    while (isOp('+') || isOp('-')) {
      const op = (tokens[pos++] as { v: '+' | '-' }).v;
      a = { k: 'bin', op, a, b: term() };
    }
    depth--;
    return a;
  };
  const term = (): Node => {
    let a = unary();
    while (isOp('*') || isOp('/') || isOp('%')) {
      const op = (tokens[pos++] as { v: '*' | '/' | '%' }).v;
      a = { k: 'bin', op, a, b: unary() };
    }
    return a;
  };
  const unary = (): Node => {
    if (isOp('-')) {
      pos++;
      return { k: 'neg', a: unary() };
    }
    if (isOp('+')) {
      pos++;
      return unary();
    }
    return primary();
  };
  const primary = (): Node => {
    const tok = peek();
    if (!tok) throw new ExpressionError('Unexpected end of expression');
    if (tok.t === 'num') {
      pos++;
      return { k: 'num', v: tok.v };
    }
    if (tok.t === 'id') {
      pos++;
      if (isOp('(')) {
        const name = tok.v.toLowerCase();
        const def = FUNCTIONS[name];
        if (!def || tok.v.startsWith('@')) throw new ExpressionError(`Unknown function "${tok.v}"`);
        pos++;
        const args: Node[] = [];
        if (!isOp(')')) {
          args.push(expr());
          while (isOp(',')) {
            pos++;
            args.push(expr());
          }
        }
        expect(')');
        if (args.length < def.min || args.length > def.max) throw new ExpressionError(`${name}() takes ${def.min === def.max ? def.min : `${def.min}–${def.max}`} argument${def.max === 1 ? '' : 's'}`);
        return { k: 'call', fn: name, args };
      }
      const path = tok.v.startsWith('@') ? tok.v.slice(1) : tok.v;
      if (!path || path.endsWith('.')) throw new ExpressionError(`Invalid attribute "${tok.v}"`);
      return { k: 'ref', path };
    }
    if (tok.v === '(') {
      pos++;
      const inner = expr();
      expect(')');
      return inner;
    }
    throw new ExpressionError(`Unexpected "${tok.v}" at position ${tok.at + 1}`);
  };

  if (tokens.length === 0) throw new ExpressionError('Expression is empty');
  const root = expr();
  if (pos < tokens.length) throw new ExpressionError(`Unexpected "${tokens[pos]!.v}" at position ${tokens[pos]!.at + 1}`);
  return root;
}

export interface CompiledExpression {
  /** Attribute paths referenced by the expression. */
  references: string[];
  /** Null when a reference is missing (and no default is given) or the result is not finite. */
  evaluate(resolve: (path: string) => number | null, missing?: number | null): number | null;
}

/** Compiles an expression; throws ExpressionError on syntax errors. */
export function compileExpression(src: string): CompiledExpression {
  const root = parse(src);
  const references = new Set<string>();
  const collect = (n: Node) => {
    if (n.k === 'ref') references.add(n.path);
    else if (n.k === 'neg') collect(n.a);
    else if (n.k === 'bin') {
      collect(n.a);
      collect(n.b);
    } else if (n.k === 'call') n.args.forEach(collect);
  };
  collect(root);

  return {
    references: [...references],
    evaluate(resolve, missing = null) {
      const MISSING = Symbol('missing');
      const ev = (n: Node): number => {
        switch (n.k) {
          case 'num':
            return n.v;
          case 'ref': {
            const v = resolve(n.path);
            if (v !== null) return v;
            if (missing === null) throw MISSING;
            return missing;
          }
          case 'neg':
            return -ev(n.a);
          case 'bin': {
            const a = ev(n.a);
            const b = ev(n.b);
            switch (n.op) {
              case '+':
                return a + b;
              case '-':
                return a - b;
              case '*':
                return a * b;
              case '/':
                return a / b;
              case '%':
                return a % b;
            }
            break;
          }
          case 'call':
            return FUNCTIONS[n.fn]!.fn(...n.args.map(ev));
        }
        return Number.NaN;
      };
      try {
        const v = ev(root);
        return Number.isFinite(v) ? v : null;
      } catch (err) {
        if (err === MISSING) return null;
        throw err;
      }
    },
  };
}
