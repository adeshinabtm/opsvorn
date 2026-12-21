// Recursive-descent parser for the Data explorer dialect: a SELECT-only subset of PostgreSQL.
// Anything outside the subset is rejected with the position of the token that is not allowed.
import type { Cte, Expr, FrameBound, FromItem, Join, OrderItem, Query, SelectCore, SelectItem, TypeName, WindowSpec } from './ast';
import { SqlError, tokenize, withPosition, type Token } from './lexer';

/** Words that cannot be used as bare names (quote them to use them as names). */
export const RESERVED = new Set([
  'ALL', 'AND', 'AS', 'ASC', 'BETWEEN', 'BY', 'CASE', 'CAST', 'CROSS', 'DESC', 'DISTINCT', 'ELSE', 'END', 'EXCEPT', 'EXISTS', 'FALSE',
  'FETCH', 'FILTER', 'FOR', 'FROM', 'FULL', 'GROUP', 'HAVING', 'ILIKE', 'IN', 'INNER', 'INTERSECT', 'INTO', 'IS', 'JOIN', 'LATERAL',
  'LEFT', 'LIKE', 'LIMIT', 'NATURAL', 'NOT', 'NULL', 'OFFSET', 'ON', 'OR', 'ORDER', 'OUTER', 'OVER', 'RETURNING', 'RIGHT', 'SELECT',
  'SIMILAR', 'THEN', 'TRUE', 'UNION', 'USING', 'WHEN', 'WHERE', 'WINDOW', 'WITH', 'WITHIN',
]);

/** Statements people may try; they get a clear "only SELECT" message. */
const OTHER_STATEMENTS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'UPSERT', 'DROP', 'CREATE', 'ALTER', 'TRUNCATE', 'GRANT', 'REVOKE', 'COPY', 'SET', 'RESET',
  'SHOW', 'EXPLAIN', 'ANALYZE', 'VACUUM', 'CALL', 'DO', 'BEGIN', 'COMMIT', 'ROLLBACK', 'START', 'SAVEPOINT', 'RELEASE', 'LOCK', 'LISTEN',
  'NOTIFY', 'UNLISTEN', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'DECLARE', 'FETCH', 'MOVE', 'CLOSE', 'DISCARD', 'LOAD', 'REINDEX', 'CLUSTER',
  'CHECKPOINT', 'COMMENT', 'SECURITY', 'REFRESH', 'IMPORT', 'TABLE', 'VALUES',
]);

const TYPE_NAMES: Record<string, TypeName> = {
  INT: 'integer',
  INTEGER: 'integer',
  INT2: 'integer',
  INT4: 'integer',
  INT8: 'integer',
  BIGINT: 'integer',
  SMALLINT: 'integer',
  FLOAT: 'number',
  FLOAT4: 'number',
  FLOAT8: 'number',
  DOUBLE: 'number',
  REAL: 'number',
  NUMERIC: 'number',
  DECIMAL: 'number',
  NUMBER: 'number',
  TEXT: 'text',
  VARCHAR: 'text',
  CHAR: 'text',
  STRING: 'text',
  BOOL: 'boolean',
  BOOLEAN: 'boolean',
  TIMESTAMP: 'timestamp',
  TIMESTAMPTZ: 'timestamp',
  DATETIME: 'timestamp',
  DATE: 'date',
  INTERVAL: 'interval',
  JSON: 'json',
  JSONB: 'json',
};

const MAX_DEPTH = 120;

class Parser {
  private i = 0;
  private depth = 0;
  constructor(private readonly toks: Token[]) {}

  // ---------------------------------------------------------------- token helpers

  private get t(): Token {
    return this.toks[this.i]!;
  }
  private peek(n = 1): Token {
    return this.toks[Math.min(this.i + n, this.toks.length - 1)]!;
  }
  private next(): Token {
    const t = this.t;
    if (t.kind !== 'eof') this.i++;
    return t;
  }
  private isKw(word: string, t: Token = this.t): boolean {
    return t.kind === 'word' && t.upper === word;
  }
  private acceptKw(word: string): boolean {
    if (this.isKw(word)) {
      this.i++;
      return true;
    }
    return false;
  }
  private isOp(op: string, t: Token = this.t): boolean {
    return t.kind === 'op' && t.value === op;
  }
  private acceptOp(op: string): boolean {
    if (this.isOp(op)) {
      this.i++;
      return true;
    }
    return false;
  }
  private describe(t: Token): string {
    switch (t.kind) {
      case 'eof':
        return 'the end of the query';
      case 'string':
        return 'a string';
      case 'number':
        return `'${t.value}'`;
      case 'param':
        return `{{${t.value}}}`;
      case 'qident':
        return `"${t.value}"`;
      case 'word':
        return RESERVED.has(t.upper) ? t.upper : `'${t.value}'`;
      default:
        return `'${t.value}'`;
    }
  }
  fail(message: string, t: Token = this.t): never {
    throw new SqlError(message, t.start);
  }
  private expected(what: string): never {
    this.fail(`Expected ${what} but found ${this.describe(this.t)}`);
  }
  private expectKw(word: string): void {
    if (!this.acceptKw(word)) this.expected(word);
  }
  private expectOp(op: string): void {
    if (!this.acceptOp(op)) this.expected(`'${op}'`);
  }
  private enter(): void {
    if (++this.depth > MAX_DEPTH) this.fail('Query is nested too deeply');
  }
  private leave(): void {
    this.depth--;
  }

  /** A name: a non-reserved word or a "quoted name". */
  private isName(t: Token = this.t): boolean {
    return t.kind === 'qident' || (t.kind === 'word' && !RESERVED.has(t.upper));
  }
  private name(what = 'a name'): { name: string; pos: number } {
    const t = this.t;
    if (!this.isName(t)) {
      if (t.kind === 'word' && RESERVED.has(t.upper)) this.fail(`Expected ${what} but found the keyword ${t.upper} (quote it as "${t.value}" to use it as a name)`);
      this.expected(what);
    }
    this.i++;
    return { name: t.value, pos: t.start };
  }

  // ---------------------------------------------------------------- statements

  statement(): Query {
    const t = this.t;
    if (t.kind === 'eof') this.fail('The query is empty');
    if (t.kind === 'word' && !this.isKw('SELECT') && !this.isKw('WITH')) {
      if (OTHER_STATEMENTS.has(t.upper)) this.fail(`Only SELECT queries are allowed (found ${t.upper})`);
    }
    if (!this.isKw('SELECT') && !this.isKw('WITH') && !this.isOp('(')) this.fail(`Only SELECT queries are allowed (found ${this.describe(t)})`);
    const q = this.query();
    if (this.t.kind !== 'eof') {
      const u = this.t;
      if (this.isKw('FOR')) this.fail('Locking clauses (FOR UPDATE/SHARE) are not supported');
      if (this.isKw('FETCH')) this.fail('FETCH is not supported: use LIMIT');
      if (this.isKw('INTO')) this.fail('SELECT INTO is not supported');
      if (this.isKw('WINDOW')) this.fail('Named windows are not supported: write OVER (...) inline');
      if (this.isKw('UNION') || this.isKw('INTERSECT') || this.isKw('EXCEPT')) this.fail(`${u.upper} cannot follow ORDER BY or LIMIT: wrap the query in parentheses`);
      if (this.isOp(')')) this.fail("Unexpected ')'");
      this.fail(`Unexpected ${this.describe(u)}`);
    }
    return q;
  }

  query(): Query {
    this.enter();
    const pos = this.t.start;
    const ctes: Cte[] = [];
    if (this.acceptKw('WITH')) {
      if (this.isKw('RECURSIVE')) this.fail('WITH RECURSIVE is not supported');
      do {
        const { name, pos: cpos } = this.name('a name for the WITH query');
        let columns: string[] | undefined;
        if (this.acceptOp('(')) {
          columns = [];
          do columns.push(this.name('a column name').name);
          while (this.acceptOp(','));
          this.expectOp(')');
        }
        this.expectKw('AS');
        if (this.isKw('MATERIALIZED') || this.isKw('NOT')) this.fail('MATERIALIZED hints are not supported');
        this.expectOp('(');
        const query = this.query();
        this.expectOp(')');
        if (ctes.some((c) => c.name === name)) throw new SqlError(`WITH query "${name}" is defined twice`, cpos);
        ctes.push({ pos: cpos, name, columns, query });
      } while (this.acceptOp(','));
    }
    const members: Array<SelectCore | Query> = [this.setTerm()];
    while (true) {
      if (this.isKw('UNION')) {
        const u = this.next();
        if (!this.acceptKw('ALL')) this.fail('Only UNION ALL is supported (UNION without ALL removes duplicates: use SELECT DISTINCT over a UNION ALL subquery)', this.isKw('DISTINCT') ? this.t : u);
        members.push(this.setTerm());
        continue;
      }
      if (this.isKw('INTERSECT') || this.isKw('EXCEPT')) this.fail(`${this.t.upper} is not supported`);
      break;
    }
    const q: Query = { k: 'query', pos, ctes, members, orderBy: [] };
    if (this.isKw('ORDER')) {
      this.next();
      this.expectKw('BY');
      q.orderBy = this.orderList();
    }
    for (let round = 0; round < 2; round++) {
      if (!q.limit && this.acceptKw('LIMIT')) {
        if (this.acceptKw('ALL')) continue;
        q.limit = this.expr();
        if (this.acceptOp(',')) this.fail('LIMIT a, b is not supported: use LIMIT b OFFSET a');
      } else if (!q.offset && this.acceptKw('OFFSET')) {
        q.offset = this.expr();
        if (this.isKw('ROW') || this.isKw('ROWS')) this.next();
      }
    }
    this.leave();
    return q;
  }

  private setTerm(): SelectCore | Query {
    if (this.isOp('(')) {
      this.next();
      const q = this.query();
      this.expectOp(')');
      return q;
    }
    if (this.isKw('VALUES')) this.fail('VALUES lists are not supported');
    if (this.isKw('TABLE')) this.fail('TABLE statements are not supported: use SELECT * FROM');
    if (!this.isKw('SELECT')) this.expected('SELECT');
    return this.select();
  }

  private select(): SelectCore {
    const pos = this.t.start;
    this.expectKw('SELECT');
    let distinct = false;
    if (this.acceptKw('DISTINCT')) {
      distinct = true;
      if (this.isKw('ON')) this.fail('DISTINCT ON is not supported');
    } else this.acceptKw('ALL');
    const items: SelectItem[] = [];
    do items.push(this.selectItem());
    while (this.acceptOp(','));
    if (this.isKw('INTO')) this.fail('SELECT INTO is not supported');
    const core: SelectCore = { k: 'select', pos, distinct, items, joins: [], groupBy: [] };
    if (this.acceptKw('FROM')) {
      core.from = this.fromItem();
      while (true) {
        if (this.isOp(',')) this.fail('Comma joins are not supported: use JOIN … ON …');
        const j = this.join();
        if (!j) break;
        core.joins.push(j);
      }
    }
    if (this.acceptKw('WHERE')) core.where = this.expr();
    if (this.isKw('GROUP')) {
      this.next();
      this.expectKw('BY');
      if (this.isKw('ROLLUP') || this.isKw('CUBE') || this.isKw('GROUPING')) this.fail('GROUPING SETS, ROLLUP and CUBE are not supported');
      do core.groupBy.push(this.expr());
      while (this.acceptOp(','));
    }
    if (this.acceptKw('HAVING')) core.having = this.expr();
    if (this.isKw('WINDOW')) this.fail('Named windows are not supported: write OVER (...) inline');
    return core;
  }

  private selectItem(): SelectItem {
    const t = this.t;
    if (this.isOp('*')) {
      this.next();
      return { e: { k: 'star', pos: t.start } };
    }
    if (this.isName(t) && this.isOp('.', this.peek()) && this.isOp('*', this.peek(2))) {
      this.i += 3;
      return { e: { k: 'star', pos: t.start, table: t.value } };
    }
    const e = this.expr();
    if (this.acceptKw('AS')) {
      const a = this.name('a column alias');
      return { e, alias: a.name, aliasPos: a.pos };
    }
    if (this.isName()) {
      const a = this.name();
      return { e, alias: a.name, aliasPos: a.pos };
    }
    return { e };
  }

  private fromItem(): FromItem {
    const t = this.t;
    if (this.isKw('LATERAL')) this.fail('LATERAL is not supported');
    if (this.isOp('(')) {
      this.next();
      if (!this.isKw('SELECT') && !this.isKw('WITH') && !this.isOp('(')) this.fail('Only subqueries can be used in parentheses in FROM');
      const query = this.query();
      this.expectOp(')');
      this.acceptKw('AS');
      if (!this.isName()) this.fail('A subquery in FROM needs an alias, for example (SELECT …) AS t');
      const alias = this.name().name;
      if (this.isOp('(')) this.fail('Column aliases on a subquery are not supported: alias the columns inside it');
      return { k: 'subquery', pos: t.start, query, alias };
    }
    const first = this.name('a table name');
    let schema: string | undefined;
    let name = first.name;
    if (this.acceptOp('.')) {
      schema = first.name;
      name = this.name('a table name').name;
      if (this.isOp('.')) this.fail('Table names have at most two parts, like reference.customers');
    }
    if (this.isOp('(')) this.fail(`Table functions are not supported (${schema ? `${schema}.` : ''}${name})`, this.toks[this.i - 1]);
    let alias: string | undefined;
    if (this.acceptKw('AS')) alias = this.name('a table alias').name;
    else if (this.isName()) alias = this.name().name;
    if (alias && this.isOp('(')) this.fail('Column aliases on a table are not supported');
    if (this.isKw('TABLESAMPLE')) this.fail('TABLESAMPLE is not supported');
    return { k: 'table', pos: first.pos, schema, name, alias };
  }

  private join(): Join | null {
    const t = this.t;
    let kind: 'inner' | 'left';
    if (this.isKw('JOIN')) {
      this.next();
      kind = 'inner';
    } else if (this.isKw('INNER')) {
      this.next();
      this.expectKw('JOIN');
      kind = 'inner';
    } else if (this.isKw('LEFT')) {
      this.next();
      this.acceptKw('OUTER');
      this.expectKw('JOIN');
      kind = 'left';
    } else if (this.isKw('RIGHT') || this.isKw('FULL')) {
      this.fail(`${t.upper} JOIN is not supported: use LEFT JOIN with the tables swapped`);
    } else if (this.isKw('CROSS')) {
      this.fail('CROSS JOIN is not supported: use JOIN … ON …');
    } else if (this.isKw('NATURAL')) {
      this.fail('NATURAL JOIN is not supported: use JOIN … ON …');
    } else return null;
    const item = this.fromItem();
    if (this.isKw('USING')) this.fail('JOIN … USING is not supported: use JOIN … ON …');
    if (!this.acceptKw('ON')) this.expected('ON after the joined table');
    const on = this.expr();
    return { pos: t.start, kind, item, on };
  }

  private orderList(): OrderItem[] {
    const out: OrderItem[] = [];
    do {
      const e = this.expr();
      let desc = false;
      if (this.acceptKw('DESC')) desc = true;
      else this.acceptKw('ASC');
      if (this.isKw('USING')) this.fail('ORDER BY … USING is not supported');
      let nulls: OrderItem['nulls'];
      if (this.isKw('NULLS')) {
        this.next();
        if (this.isKw('FIRST')) nulls = 'first';
        else if (this.isKw('LAST')) nulls = 'last';
        else this.expected('FIRST or LAST');
        this.next();
      }
      out.push({ e, desc, nulls });
    } while (this.acceptOp(','));
    return out;
  }

  // ---------------------------------------------------------------- expressions

  expr(): Expr {
    this.enter();
    const e = this.or();
    this.leave();
    return e;
  }

  private or(): Expr {
    let l = this.and();
    while (this.isKw('OR')) {
      const pos = this.next().start;
      l = { k: 'bin', pos, op: 'or', l, r: this.and() };
    }
    return l;
  }

  private and(): Expr {
    let l = this.not();
    while (this.isKw('AND')) {
      const pos = this.next().start;
      l = { k: 'bin', pos, op: 'and', l, r: this.not() };
    }
    return l;
  }

  private not(): Expr {
    if (this.isKw('NOT')) {
      const pos = this.next().start;
      this.enter();
      const e = this.not();
      this.leave();
      return { k: 'unary', pos, op: 'not', e };
    }
    return this.isExpr();
  }

  private isExpr(): Expr {
    let e = this.comparison();
    while (this.isKw('IS')) {
      const pos = this.next().start;
      const not = this.acceptKw('NOT');
      if (this.acceptKw('NULL')) e = { k: 'is', pos, e, not, what: 'null' };
      else if (this.acceptKw('TRUE')) e = { k: 'is', pos, e, not, what: 'true' };
      else if (this.acceptKw('FALSE')) e = { k: 'is', pos, e, not, what: 'false' };
      else if (this.acceptKw('DISTINCT')) {
        this.expectKw('FROM');
        e = { k: 'distinctfrom', pos, l: e, r: this.comparison(), not };
      } else this.expected('NULL, TRUE, FALSE or DISTINCT FROM after IS');
    }
    return e;
  }

  private comparison(): Expr {
    const l = this.predicate();
    const t = this.t;
    if (t.kind === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(t.value)) {
      this.next();
      if (this.isKw('ANY') || this.isKw('ALL') || this.isKw('SOME')) this.fail(`${this.t.upper} (…) comparisons are not supported: use IN (…)`);
      const r = this.predicate();
      const u = this.t;
      if (u.kind === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(u.value)) this.fail('Comparisons cannot be chained: combine them with AND');
      return { k: 'bin', pos: t.start, op: t.value as '=', l, r };
    }
    return l;
  }

  private predicate(): Expr {
    const e = this.concat();
    let not = false;
    const t = this.t;
    if (this.isKw('NOT') && (this.isKw('IN', this.peek()) || this.isKw('BETWEEN', this.peek()) || this.isKw('LIKE', this.peek()) || this.isKw('ILIKE', this.peek()) || this.isKw('SIMILAR', this.peek()))) {
      this.next();
      not = true;
    }
    if (this.acceptKw('IN')) {
      this.expectOp('(');
      if (this.isKw('SELECT') || this.isKw('WITH')) {
        const sub = this.query();
        this.expectOp(')');
        return { k: 'in', pos: t.start, e, not, sub };
      }
      if (this.isOp(')')) this.fail('IN () needs at least one value');
      const list: Expr[] = [];
      do list.push(this.expr());
      while (this.acceptOp(','));
      this.expectOp(')');
      return { k: 'in', pos: t.start, e, not, list };
    }
    if (this.acceptKw('BETWEEN')) {
      if (this.isKw('SYMMETRIC') || this.isKw('ASYMMETRIC')) this.fail('BETWEEN SYMMETRIC is not supported');
      const lo = this.concat();
      this.expectKw('AND');
      const hi = this.concat();
      return { k: 'between', pos: t.start, e, not, lo, hi };
    }
    if (this.isKw('LIKE') || this.isKw('ILIKE')) {
      const op = this.next().upper === 'LIKE' ? 'like' : 'ilike';
      const pattern = this.concat();
      if (this.isKw('ESCAPE')) this.fail('LIKE … ESCAPE is not supported (the escape character is \\)');
      return { k: 'like', pos: t.start, e, not, op, pattern };
    }
    if (this.isKw('SIMILAR')) this.fail('SIMILAR TO is not supported: use regexp_matches(text, pattern)');
    if (not) this.expected('IN, BETWEEN, LIKE or ILIKE after NOT');
    return e;
  }

  private concat(): Expr {
    let l = this.additive();
    while (this.isOp('||')) {
      const pos = this.next().start;
      l = { k: 'bin', pos, op: '||', l, r: this.additive() };
    }
    return l;
  }

  private additive(): Expr {
    let l = this.multiplicative();
    while (this.isOp('+') || this.isOp('-')) {
      const t = this.next();
      l = { k: 'bin', pos: t.start, op: t.value as '+', l, r: this.multiplicative() };
    }
    return l;
  }

  private multiplicative(): Expr {
    let l = this.unary();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) {
      const t = this.next();
      l = { k: 'bin', pos: t.start, op: t.value as '*', l, r: this.unary() };
    }
    return l;
  }

  private unary(): Expr {
    if (this.isOp('-') || this.isOp('+')) {
      const t = this.next();
      this.enter();
      const e = this.unary();
      this.leave();
      if (t.value === '-' && e.k === 'lit' && typeof e.value === 'number') return { ...e, pos: t.start, value: -e.value, raw: e.raw ? `-${e.raw}` : undefined };
      return { k: 'unary', pos: t.start, op: t.value as '-', e };
    }
    return this.postfix();
  }

  private postfix(): Expr {
    let e = this.primary();
    while (true) {
      if (this.isOp('::')) {
        const pos = this.next().start;
        e = { k: 'cast', pos, e, type: this.typeName() };
        continue;
      }
      if (this.isOp('[')) {
        const pos = this.next().start;
        if (this.isOp(':') || this.isOp(']')) this.fail('Array slices are not supported');
        const key = this.expr();
        this.expectOp(']');
        e = { k: 'subscript', pos, e, key };
        continue;
      }
      break;
    }
    return e;
  }

  private typeName(): TypeName {
    const t = this.t;
    if (t.kind !== 'word') this.expected('a type name');
    this.next();
    let up = t.upper;
    if (up === 'DOUBLE') this.acceptKw('PRECISION');
    if (up === 'CHARACTER') {
      this.acceptKw('VARYING');
      up = 'VARCHAR';
    }
    const type = TYPE_NAMES[up];
    if (!type) this.fail(`Unknown type '${t.value}' (use integer, number, text, boolean, timestamp, interval or json)`, t);
    if ((up === 'TIMESTAMP' || up === 'TIME') && (this.isKw('WITH') || this.isKw('WITHOUT'))) {
      this.next();
      this.expectKw('TIME');
      this.expectKw('ZONE');
    }
    if (this.isOp('(')) {
      // varchar(20), numeric(10, 2): accepted and ignored
      this.next();
      do {
        if (this.t.kind !== 'number') this.expected('a number');
        this.next();
      } while (this.acceptOp(','));
      this.expectOp(')');
    }
    if (this.isOp('[')) this.fail('Array types are not supported');
    return type;
  }

  private primary(): Expr {
    const t = this.t;
    if (t.kind === 'number') {
      this.next();
      const value = Number(t.value);
      if (!Number.isFinite(value)) this.fail(`Number out of range: ${t.value}`, t);
      return { k: 'lit', pos: t.start, value, raw: t.value };
    }
    if (t.kind === 'string') {
      this.next();
      return { k: 'lit', pos: t.start, value: t.value };
    }
    if (t.kind === 'param') {
      this.next();
      return { k: 'param', pos: t.start, name: t.value };
    }
    if (this.isOp('(')) {
      this.next();
      if (this.isKw('SELECT') || this.isKw('WITH')) this.fail('Scalar subqueries are not supported: use a JOIN, or IN (SELECT …)', t);
      const e = this.expr();
      if (this.isOp(',')) this.fail('Row values are not supported');
      this.expectOp(')');
      return e;
    }
    if (this.isOp('*')) this.fail("'*' can only be used as SELECT * or count(*)");
    if (t.kind !== 'word' && t.kind !== 'qident') this.expected('an expression');
    return this.wordExpr();
  }

  private wordExpr(): Expr {
    const t = this.t;
    if (t.kind === 'word') {
      const up = t.upper;
      const next = this.peek();
      if (up === 'NULL') {
        this.next();
        return { k: 'lit', pos: t.start, value: null };
      }
      if (up === 'TRUE' || up === 'FALSE') {
        this.next();
        return { k: 'lit', pos: t.start, value: up === 'TRUE' };
      }
      if (up === 'CASE') return this.caseExpr();
      if (up === 'CAST') {
        this.next();
        this.expectOp('(');
        const e = this.expr();
        this.expectKw('AS');
        const type = this.typeName();
        this.expectOp(')');
        return { k: 'cast', pos: t.start, e, type };
      }
      if (up === 'EXISTS') this.fail('EXISTS is not supported: use IN (SELECT …) or a JOIN');
      if ((up === 'ARRAY' || up === 'ROW') && (this.isOp('[', next) || this.isOp('(', next))) this.fail(`${up} constructors are not supported`);
      if ((up === 'INTERVAL' || up === 'TIMESTAMP' || up === 'TIMESTAMPTZ' || up === 'DATE') && next.kind === 'string') {
        this.next();
        const s = this.next();
        const type = up === 'INTERVAL' ? 'interval' : up === 'DATE' ? 'date' : 'timestamp';
        if (type === 'interval' && this.t.kind === 'word' && ['YEAR', 'MONTH', 'DAY', 'HOUR', 'MINUTE', 'SECOND'].includes(this.t.upper))
          this.fail(`Write the unit inside the string, like INTERVAL '5 ${this.t.value}'`);
        return { k: 'typed', pos: t.start, type, value: s.value };
      }
      if ((up === 'CURRENT_TIMESTAMP' || up === 'LOCALTIMESTAMP') && !this.isOp('.', next)) {
        this.next();
        return { k: 'now', pos: t.start, what: 'now' };
      }
      if (up === 'CURRENT_DATE' && !this.isOp('.', next)) {
        this.next();
        return { k: 'now', pos: t.start, what: 'date' };
      }
      if (['CURRENT_USER', 'SESSION_USER', 'CURRENT_ROLE', 'USER', 'CURRENT_SCHEMA', 'CURRENT_CATALOG', 'CURRENT_TIME', 'LOCALTIME'].includes(up) && !this.isOp('.', next) && !this.isOp('(', next))
        this.fail(`${up} is not supported`);
      if (up === 'EXTRACT' && this.isOp('(', next)) return this.extractExpr();
      if (RESERVED.has(up)) this.fail(`Unexpected keyword ${up}`);
    }
    // name, name.name, name(...)
    const first = this.name();
    if (this.isOp('(')) return this.call(first.name, first.pos);
    if (this.isOp('.')) {
      this.next();
      if (this.isOp('*')) this.fail("'t.*' can only be used in the SELECT list");
      const second = this.name('a column name');
      if (this.isOp('(')) throw new SqlError(`Unknown function ${first.name}.${second.name}: schema-qualified functions are not supported`, first.pos);
      if (this.isOp('.')) this.fail('Column references have at most two parts, like l.service');
      return { k: 'col', pos: first.pos, table: first.name, name: second.name };
    }
    return { k: 'col', pos: first.pos, name: first.name };
  }

  private extractExpr(): Expr {
    const pos = this.next().start;
    this.expectOp('(');
    const f = this.t;
    if (f.kind !== 'word' && f.kind !== 'string') this.expected('a field such as hour or epoch');
    this.next();
    this.expectKw('FROM');
    const e = this.expr();
    this.expectOp(')');
    return { k: 'extract', pos, field: f.value.toLowerCase(), fieldPos: f.start, e };
  }

  private caseExpr(): Expr {
    const pos = this.next().start;
    let operand: Expr | undefined;
    if (!this.isKw('WHEN')) operand = this.expr();
    const whens: Array<{ when: Expr; then: Expr }> = [];
    while (this.acceptKw('WHEN')) {
      const when = this.expr();
      this.expectKw('THEN');
      whens.push({ when, then: this.expr() });
    }
    if (!whens.length) this.expected('WHEN');
    let otherwise: Expr | undefined;
    if (this.acceptKw('ELSE')) otherwise = this.expr();
    this.expectKw('END');
    return { k: 'case', pos, operand, whens, else: otherwise };
  }

  private call(name: string, pos: number): Expr {
    this.expectOp('(');
    const fn: Extract<Expr, { k: 'fn' }> = { k: 'fn', pos, name, args: [], distinct: false, star: false };
    if (this.isOp('*')) {
      this.next();
      fn.star = true;
    } else if (!this.isOp(')')) {
      if (this.acceptKw('DISTINCT')) fn.distinct = true;
      else this.acceptKw('ALL');
      do {
        if (this.isKw('VARIADIC')) this.fail('VARIADIC is not supported');
        fn.args.push(this.expr());
      } while (this.acceptOp(','));
      if (this.isKw('ORDER')) this.fail('ORDER BY inside function calls is not supported');
      if (this.isKw('FROM') || this.isKw('FOR')) this.fail(`Write ${name} with commas, like substr(text, start, length)`);
    }
    this.expectOp(')');
    if (this.isKw('WITHIN')) {
      this.next();
      this.expectKw('GROUP');
      this.expectOp('(');
      this.expectKw('ORDER');
      this.expectKw('BY');
      fn.withinGroup = this.orderList();
      this.expectOp(')');
    }
    if (this.isKw('FILTER')) {
      this.next();
      this.expectOp('(');
      this.expectKw('WHERE');
      fn.filter = this.expr();
      this.expectOp(')');
    }
    if (this.isKw('OVER')) {
      const opos = this.next().start;
      if (!this.isOp('(')) this.fail('Named windows are not supported: write OVER (...) inline');
      this.next();
      fn.over = this.windowSpec(opos);
      this.expectOp(')');
    }
    return fn;
  }

  private windowSpec(pos: number): WindowSpec {
    const spec: WindowSpec = { pos, partitionBy: [], orderBy: [] };
    if (this.isName() && !this.isKw('PARTITION') && !this.isKw('ORDER') && !this.isKw('ROWS') && !this.isKw('RANGE')) this.fail('Named windows are not supported');
    if (this.isKw('PARTITION')) {
      this.next();
      this.expectKw('BY');
      do spec.partitionBy.push(this.expr());
      while (this.acceptOp(','));
    }
    if (this.isKw('ORDER')) {
      this.next();
      this.expectKw('BY');
      spec.orderBy = this.orderList();
    }
    if (this.isKw('ROWS') || this.isKw('RANGE')) {
      const unit = this.next().upper === 'ROWS' ? 'rows' : 'range';
      if (this.acceptKw('BETWEEN')) {
        const start = this.frameBound(unit);
        this.expectKw('AND');
        const end = this.frameBound(unit);
        spec.frame = { unit, start, end };
      } else spec.frame = { unit, start: this.frameBound(unit), end: { kind: 'current_row' } };
      if (this.isKw('EXCLUDE')) this.fail('EXCLUDE in window frames is not supported');
    } else if (this.isKw('GROUPS')) this.fail('GROUPS frames are not supported');
    return spec;
  }

  private frameBound(unit: 'rows' | 'range'): FrameBound {
    if (this.acceptKw('UNBOUNDED')) {
      if (this.acceptKw('PRECEDING')) return { kind: 'unbounded_preceding' };
      if (this.acceptKw('FOLLOWING')) return { kind: 'unbounded_following' };
      this.expected('PRECEDING or FOLLOWING');
    }
    if (this.isKw('CURRENT')) {
      this.next();
      this.expectKw('ROW');
      return { kind: 'current_row' };
    }
    const t = this.t;
    if (t.kind === 'number' && /^\d+$/.test(t.value)) {
      if (unit === 'range') this.fail('RANGE frames only support UNBOUNDED and CURRENT ROW: use ROWS for offsets');
      this.next();
      const n = Number(t.value);
      if (n > 100_000) this.fail('Frame offsets are limited to 100000 rows', t);
      if (this.acceptKw('PRECEDING')) return { kind: 'preceding', n };
      if (this.acceptKw('FOLLOWING')) return { kind: 'following', n };
      this.expected('PRECEDING or FOLLOWING');
    }
    this.expected('UNBOUNDED, CURRENT ROW or a row count');
  }
}

/** Parses one SELECT statement. Throws SqlError (with line and column) when it is not valid. */
export function parseSql(text: string): Query {
  try {
    const tokens = tokenize(text);
    const ast = new Parser(tokens).statement();
    checkTreeDepth(ast);
    return ast;
  } catch (err) {
    if (err instanceof SqlError) throw withPosition(err, text);
    throw err;
  }
}

const MAX_TREE_DEPTH = 400;

/**
 * Long operator chains (`a + b + c …`) parse without recursion but produce deep trees, which
 * the compiler walks recursively: bound the depth of the whole tree, iteratively.
 */
function checkTreeDepth(root: Query): void {
  const stack: Array<[unknown, number]> = [[root, 0]];
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (depth > MAX_TREE_DEPTH) {
      const pos = (node as { pos?: number }).pos;
      throw new SqlError('Query is nested too deeply: split long chains of operators (for example with IN (…) or a WITH query)', typeof pos === 'number' ? pos : 0);
    }
    for (const v of Object.values(node as object)) {
      if (v && typeof v === 'object') stack.push([v, depth + 1]);
    }
  }
}

/** All `{{name}}` parameters used in a query, in order of first use (also inside strings). */
export function queryParams(text: string): string[] {
  const out: string[] = [];
  const re = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
  for (const m of text.matchAll(re)) {
    const name = m[1]!.toLowerCase();
    if (!out.includes(name)) out.push(name);
  }
  return out;
}
