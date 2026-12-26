// New Relic's query language (NRQL): one SELECT with clauses that can stand in any order.

import { Untranslatable } from './promparse';

export type NrqlExpr =
  | { t: 'field'; name: string }
  | { t: 'text'; value: string }
  | { t: 'regex'; value: string }
  | { t: 'number'; value: number }
  | { t: 'truth'; value: boolean }
  | { t: 'nothing' }
  | { t: 'all' }
  | { t: 'time'; seconds: number }
  | { t: 'variable'; name: string }
  | { t: 'call'; name: string; args: NrqlArg[] }
  /** Operators in lower case: `or`, `and`, `like`, `not in`, `>=`, `+` and so on. */
  | { t: 'bin'; op: string; left: NrqlExpr; right: NrqlExpr }
  | { t: 'not'; of: NrqlExpr }
  | { t: 'neg'; of: NrqlExpr }
  | { t: 'is'; of: NrqlExpr; what: 'null' | 'true' | 'false' | 'nan'; not: boolean }
  | { t: 'list'; items: NrqlExpr[] }
  /** A condition as an argument: `filter(count(*), WHERE status = 500)`. */
  | { t: 'where'; of: NrqlExpr; as?: string }
  | { t: 'query'; query: NrqlQuery };

export interface NrqlArg {
  name?: string;
  value: NrqlExpr;
}

export interface NrqlQuery {
  select: Array<{ value: NrqlExpr; as?: string }>;
  from: Array<string | NrqlQuery | { variable: string }>;
  where?: NrqlExpr;
  facet: Array<{ value: NrqlExpr; as?: string }>;
  /** Seconds, or 0 when New Relic chooses the interval. */
  timeseries?: number;
  /** Seconds before now; null for a date or a day. */
  since?: number | null;
  until?: number | null;
  /** COMPARE WITH so many seconds before. */
  compare?: number | null;
  limit?: number | 'max';
  order?: { value: NrqlExpr; desc: boolean };
  /** Values that WITH defines, by name. */
  defined: Map<string, NrqlExpr>;
  joined?: boolean;
}

type Token = { k: 'name' | 'quoted' | 'text' | 'regex' | 'number' | 'variable' | 'op' | 'end'; v: string; at: number };

const TOKEN = /\s+|--[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(\{\{\s*[\w.-]+\s*\}\})|([rR]'(?:[^'\\]|\\[\s\S])*'|[rR]"(?:[^"\\]|\\[\s\S])*")|('(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*")|`([^`]*)`|(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w])|\.\d+)|([A-Za-z_$@][\w$]*(?:\.[\w$]+|::?[A-Za-z_][\w$]*)*)|(<=|>=|!=|<>|==|[-+*/%=<>(),{}:;[\]!]|\.(?=[`%]))/y;

const UNITS: Record<string, number> = { millisecond: 0.001, second: 1, minute: 60, hour: 3600, day: 86_400, week: 604_800, month: 2_592_000, quarter: 7_776_000, year: 31_536_000 };
const CLAUSES = new Set(['SELECT', 'FROM', 'WHERE', 'FACET', 'TIMESERIES', 'SINCE', 'UNTIL', 'COMPARE', 'LIMIT', 'OFFSET', 'ORDER', 'SLIDE', 'WITH', 'EXTRAPOLATE', 'JOIN', 'INNER', 'LEFT', 'RAW', 'PREDICT']);

function tokens(text: string): Token[] {
  const out: Token[] = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < text.length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(text);
    if (!m) throw unreadable(text, at);
    const [, variable, regex, quoted, back, number, name, op] = m;
    const last = out.at(-1);
    // `k8s`.`podName` and aws.lambda.% are one name.
    if (last?.k === 'op' && last.v === '.' && (back !== undefined || op === '%')) {
      out.pop();
      const start = out.pop();
      if (!start) throw unreadable(text, at);
      out.push({ k: 'quoted', v: `${start.v}.${back ?? '*'}`, at: start.at });
      continue;
    }
    if (variable !== undefined) out.push({ k: 'variable', v: variable.slice(2, -2).trim(), at });
    else if (regex !== undefined) out.push({ k: 'regex', v: regex.slice(2, -1).replace(/\\(['"])/g, '$1'), at });
    else if (quoted !== undefined) out.push({ k: 'text', v: quoted.slice(1, -1).replace(/\\(['"\\])/g, '$1'), at });
    else if (back !== undefined) out.push({ k: 'quoted', v: back, at });
    else if (number !== undefined) out.push({ k: 'number', v: number, at });
    else if (name !== undefined) out.push({ k: 'name', v: name, at });
    else if (op !== undefined) out.push({ k: 'op', v: op, at });
  }
  out.push({ k: 'end', v: '', at: text.length });
  return out;
}

function unreadable(text: string, at: number): Untranslatable {
  const near = text.slice(at).replace(/\s+/g, ' ').trim().slice(0, 40);
  return new Untranslatable(near ? `it can't be read from "${near}" on` : 'it ends too early');
}

class Parser {
  private i = 0;
  private readonly tokens: Token[];

  constructor(private readonly text: string) {
    this.tokens = tokens(text);
  }

  parse(): NrqlQuery {
    const query = this.query();
    while (this.op(';'));
    if (this.peek().k !== 'end') throw this.fail();
    return query;
  }

  private peek(ahead = 0): Token {
    return this.tokens[Math.min(this.i + ahead, this.tokens.length - 1)]!;
  }

  private fail(): Untranslatable {
    return unreadable(this.text, this.peek().at);
  }

  /** The next word in upper case, or '' when it isn't one. */
  private word(ahead = 0): string {
    const t = this.peek(ahead);
    return t.k === 'name' ? t.v.toUpperCase() : '';
  }

  private take(word: string): boolean {
    if (this.word() !== word) return false;
    this.i++;
    return true;
  }

  private op(v: string): boolean {
    const t = this.peek();
    if (t.k !== 'op' || t.v !== v) return false;
    this.i++;
    return true;
  }

  private expect(v: string): void {
    if (!this.op(v)) throw this.fail();
  }

  private atClause(): boolean {
    return CLAUSES.has(this.word()) && !(this.peek(1).k === 'op' && this.peek(1).v === '(' && this.word() !== 'FROM' && this.word() !== 'SELECT' && this.word() !== 'WHERE');
  }

  private query(): NrqlQuery {
    const q: NrqlQuery = { select: [], from: [], facet: [], defined: new Map() };
    let clauses = 0;
    while (CLAUSES.has(this.word())) {
      clauses++;
      const clause = this.word();
      this.i++;
      if (clause === 'SELECT') {
        q.select.push(...this.labelled());
      } else if (clause === 'FROM') {
        do q.from.push(this.source(q));
        while (this.op(','));
      } else if (clause === 'WHERE') {
        const where = this.expr();
        q.where = q.where ? { t: 'bin', op: 'and', left: q.where, right: where } : where;
      } else if (clause === 'FACET') {
        q.facet.push(...this.labelled());
      } else if (clause === 'TIMESERIES') {
        q.timeseries = this.interval();
      } else if (clause === 'SLIDE') {
        this.take('BY');
        this.interval();
      } else if (clause === 'SINCE') {
        q.since = this.moment();
      } else if (clause === 'UNTIL') {
        q.until = this.moment();
      } else if (clause === 'COMPARE') {
        this.take('WITH');
        q.compare = this.moment();
      } else if (clause === 'LIMIT' || clause === 'OFFSET') {
        const t = this.peek();
        const max = this.take('MAX');
        if (!max) this.i++;
        if (clause === 'LIMIT' && (max || t.k === 'number')) q.limit = max ? 'max' : Number(t.v);
        else if (!max && t.k !== 'number' && t.k !== 'variable') throw this.fail();
      } else if (clause === 'ORDER') {
        this.take('BY');
        const value = this.expr();
        const asc = this.take('ASC');
        if (!asc) this.take('DESC');
        q.order ??= { value, desc: !asc };
        while (this.op(',')) {
          this.expr();
          if (!this.take('ASC')) this.take('DESC');
        }
      } else if (clause === 'WITH') {
        this.with(q);
      } else if (clause === 'JOIN' || clause === 'INNER' || clause === 'LEFT') {
        this.take('OUTER');
        this.take('JOIN');
        q.joined = true;
        if (this.op('(')) {
          this.query();
          this.expect(')');
        } else this.i++;
        if (this.take('AS')) this.i++;
        if (this.take('ON')) this.expr();
      } else if (clause === 'PREDICT') {
        while (this.peek().k !== 'end' && !this.atClause()) this.i++;
      }
    }
    if (!clauses) throw this.fail();
    return q;
  }

  private with(q: NrqlQuery): void {
    if (this.take('TIMEZONE') || this.take('METRIC_FORMAT')) {
      this.i++;
      return;
    }
    do {
      const value = this.expr();
      if (!this.take('AS')) throw this.fail();
      if (this.op('(')) {
        let n = 0;
        do q.defined.set(this.label(), { t: 'call', name: 'part', args: [{ value }, { value: { t: 'number', value: n++ } }] });
        while (this.op(','));
        this.expect(')');
      } else q.defined.set(this.label(), value);
    } while (this.op(','));
  }

  private source(q: NrqlQuery): NrqlQuery['from'][number] {
    if (this.op('(')) {
      const query = this.query();
      this.expect(')');
      return query;
    }
    const t = this.peek();
    if (t.k === 'variable') {
      this.i++;
      return { variable: t.v };
    }
    if (t.k !== 'name' && t.k !== 'quoted' && t.k !== 'text') throw this.fail();
    this.i++;
    if (this.op('(')) {
      while (this.peek().k !== 'end' && !this.op(')')) this.i++;
      q.joined = true;
    }
    return t.v;
  }

  private label(): string {
    const t = this.peek();
    if (!['name', 'quoted', 'text', 'variable', 'number'].includes(t.k)) throw this.fail();
    this.i++;
    return t.k === 'variable' ? `{{${t.v}}}` : t.v;
  }

  private labelled(): Array<{ value: NrqlExpr; as?: string }> {
    const out: Array<{ value: NrqlExpr; as?: string }> = [];
    do {
      const value = this.expr();
      const as = this.take('AS') || this.peek().k === 'text' ? this.label() : undefined;
      out.push({ value, ...(as !== undefined ? { as } : {}) });
    } while (this.op(','));
    return out;
  }

  private unit(ahead = 0): number | null {
    return UNITS[this.word(ahead).toLowerCase().replace(/s$/, '')] ?? null;
  }

  /** `5 minutes`, `AUTO`, `MAX`, a variable or nothing. */
  private interval(): number {
    if (this.take('AUTO') || this.take('MAX')) return 0;
    if (this.peek().k === 'variable') {
      this.i++;
      return 0;
    }
    if (this.peek().k !== 'number') return 0;
    const n = Number(this.peek().v);
    this.i++;
    const unit = this.unit();
    if (unit) this.i++;
    return n * (unit ?? 1);
  }

  private moment(): number | null {
    const t = this.peek();
    const unit = this.unit(1);
    if (t.k === 'number' && unit) {
      this.i += 2;
      this.take('AGO');
      return Number(t.v) * unit;
    }
    if (this.take('NOW')) return 0;
    while (this.peek().k !== 'end' && !this.atClause() && !(this.peek().k === 'op' && this.peek().v === ')')) this.i++;
    return null;
  }

  // ---------------------------------------------------------------- expressions

  private expr(): NrqlExpr {
    let left = this.and();
    while (this.take('OR')) left = { t: 'bin', op: 'or', left, right: this.and() };
    return left;
  }

  private and(): NrqlExpr {
    let left = this.negated();
    while (this.take('AND')) left = { t: 'bin', op: 'and', left, right: this.negated() };
    return left;
  }

  private negated(): NrqlExpr {
    if (this.word() === 'NOT' || (this.peek().k === 'op' && this.peek().v === '!')) {
      this.i++;
      return { t: 'not', of: this.negated() };
    }
    return this.comparison();
  }

  private comparison(): NrqlExpr {
    let left = this.sum();
    for (;;) {
      const t = this.peek();
      if (t.k === 'op' && ['=', '==', '!=', '<>', '<', '<=', '>', '>='].includes(t.v)) {
        this.i++;
        left = { t: 'bin', op: t.v === '==' ? '=' : t.v === '<>' ? '!=' : t.v, left, right: this.sum() };
        continue;
      }
      if (this.word() === 'IS') {
        this.i++;
        const not = this.take('NOT');
        const what = this.word().toLowerCase();
        if (what !== 'null' && what !== 'true' && what !== 'false' && what !== 'nan') throw this.fail();
        this.i++;
        left = { t: 'is', of: left, what, not };
        continue;
      }
      const not = this.word() === 'NOT';
      const word = this.word(not ? 1 : 0);
      if (word !== 'LIKE' && word !== 'RLIKE' && word !== 'IN') return left;
      this.i += not ? 2 : 1;
      const op = `${not ? 'not ' : ''}${word.toLowerCase()}`;
      left = { t: 'bin', op, left, right: word === 'IN' ? this.members() : this.sum() };
    }
  }

  private members(): NrqlExpr {
    if (!this.op('(')) return this.primary();
    if (this.word() === 'SELECT' || this.word() === 'FROM') {
      const query = this.query();
      this.expect(')');
      return { t: 'query', query };
    }
    const items: NrqlExpr[] = [];
    if (!this.op(')')) {
      do items.push(this.expr());
      while (this.op(',') && !(this.peek().k === 'op' && this.peek().v === ')'));
      this.expect(')');
    }
    return { t: 'list', items };
  }

  private sum(): NrqlExpr {
    let left = this.product();
    for (;;) {
      const op = this.op('+') ? '+' : this.op('-') ? '-' : null;
      if (!op) return left;
      left = { t: 'bin', op, left, right: this.product() };
    }
  }

  private product(): NrqlExpr {
    let left = this.unary();
    for (;;) {
      const op = this.op('*') ? '*' : this.op('/') ? '/' : this.op('%') ? '%' : null;
      if (!op) return left;
      left = { t: 'bin', op, left, right: this.unary() };
    }
  }

  private unary(): NrqlExpr {
    if (this.op('-')) return { t: 'neg', of: this.unary() };
    this.op('+');
    return this.primary();
  }

  private primary(): NrqlExpr {
    const t = this.peek();
    this.i++;
    if (t.k === 'text') return { t: 'text', value: t.v };
    if (t.k === 'regex') return { t: 'regex', value: t.v };
    if (t.k === 'variable') return { t: 'variable', name: t.v };
    if (t.k === 'quoted') return this.op('(') ? { t: 'call', name: t.v.toLowerCase(), args: this.args() } : this.part(t.v);
    if (t.k === 'number') {
      const unit = this.unit();
      if (!unit) return { t: 'number', value: Number(t.v) };
      this.i++;
      this.take('AGO');
      return { t: 'time', seconds: Number(t.v) * unit };
    }
    if (t.k === 'op' && t.v === '*') return { t: 'all' };
    if (t.k === 'op' && t.v === '(') {
      if (this.word() === 'SELECT' || this.word() === 'FROM') {
        const query = this.query();
        this.expect(')');
        return { t: 'query', query };
      }
      const inner = this.expr();
      if (this.take('AS')) this.label();
      if (this.peek().k === 'op' && this.peek().v === ',') {
        const items = [inner];
        while (this.op(',')) items.push(this.expr());
        this.expect(')');
        return { t: 'list', items };
      }
      this.expect(')');
      return inner;
    }
    if (t.k === 'op' && t.v === '{') {
      const items: NrqlExpr[] = [];
      if (!this.op('}')) {
        do items.push(this.expr());
        while (this.op(','));
        this.expect('}');
      }
      return { t: 'list', items };
    }
    if (t.k !== 'name') {
      this.i--;
      throw this.fail();
    }
    if (this.op('(')) return { t: 'call', name: t.v.toLowerCase(), args: this.args() };
    const upper = t.v.toUpperCase();
    if (upper === 'TRUE' || upper === 'FALSE') return { t: 'truth', value: upper === 'TRUE' };
    if (upper === 'NULL') return { t: 'nothing' };
    if (CLAUSES.has(upper)) {
      this.i--;
      throw this.fail();
    }
    return this.part(t.v);
  }

  /** A field, or one part of a metric: `requests[count]`. */
  private part(name: string): NrqlExpr {
    if (!this.op('[')) return { t: 'field', name };
    const part = this.label();
    this.expect(']');
    return { t: 'call', name: 'getfield', args: [{ value: { t: 'field', name } }, { value: { t: 'field', name: part } }] };
  }

  private args(): NrqlArg[] {
    const out: NrqlArg[] = [];
    if (this.op(')')) return out;
    do {
      if (this.take('WHERE')) {
        const of = this.expr();
        const as = this.take('AS') ? this.label() : undefined;
        out.push({ value: { t: 'where', of, ...(as !== undefined ? { as } : {}) } });
        continue;
      }
      const t = this.peek();
      const after = this.peek(1);
      if (t.k === 'name' && after.k === 'op' && after.v === ':') {
        this.i += 2;
        out.push({ name: t.v.toLowerCase(), value: this.expr() });
        continue;
      }
      const value = this.word() === 'SELECT' || this.word() === 'FROM' ? ({ t: 'query', query: this.query() } as const) : this.expr();
      const as = this.take('AS') ? this.label() : undefined;
      out.push({ value: as !== undefined ? { t: 'where', of: value, as } : value });
    } while (this.op(','));
    this.expect(')');
    return out;
  }
}

export function parseNrql(text: string): NrqlQuery {
  return new Parser(text).parse();
}
