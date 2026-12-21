// Datadog-style search syntax shared by log search, span search, live tail and log pipelines.
//
//   service:checkout status:error            implicit AND
//   @http.status_code:>=500                  attribute comparison (>, >=, <, <=)
//   @duration:[100 TO 250]  host:web-*      ranges ([ ] inclusive, { } exclusive, * open) and globs
//   "connection reset" -env:dev             phrases and exclusion (- or NOT)
//   service:(web OR api) AND NOT host:db-1   value groups, AND / OR / NOT, parentheses
//   env:*                                    field exists
//
// Field names starting with "@" are attributes; other names are reserved fields (service, host…)
// or tags. The parser is pure so the web UI can use it too; the server compiles the tree to SQL
// (telemetry/search/sql.ts) and both sides can compile it to an in-memory matcher.

export type CompareOp = '>' | '>=' | '<' | '<=';

export type SearchNode =
  | { type: 'all' }
  | { type: 'and'; children: SearchNode[] }
  | { type: 'or'; children: SearchNode[] }
  | { type: 'not'; child: SearchNode }
  /** Free text. When `wildcard` is set, `value` is a glob (see globToRegExp); otherwise a literal. */
  | { type: 'text'; value: string; phrase: boolean; wildcard: boolean }
  /** field:value. When `wildcard` is set, `value` is a glob; otherwise a literal. */
  | { type: 'term'; field: string; value: string; wildcard: boolean }
  | { type: 'compare'; field: string; op: CompareOp; value: string }
  /** field:[from TO to]; a null bound is open. */
  | { type: 'range'; field: string; from: string | null; to: string | null; fromInclusive: boolean; toInclusive: boolean }
  | { type: 'exists'; field: string };

export class SearchSyntaxError extends Error {
  constructor(
    message: string,
    /** Character offset of the problem in the query. */
    readonly position: number,
  ) {
    super(message);
    this.name = 'SearchSyntaxError';
  }
}

export const MAX_SEARCH_LENGTH = 4000;
const MAX_NODES = 400;
const MAX_DEPTH = 40;
const FIELD_START = /[A-Za-z_@]/;
const FIELD_CHAR = /[\w.\-/@]/;
const WS = /\s/;

/** Parses a search query. An empty query matches everything. Throws SearchSyntaxError. */
export function parseSearch(query: string): SearchNode {
  if (query.length > MAX_SEARCH_LENGTH) throw new SearchSyntaxError(`Query is too long (max ${MAX_SEARCH_LENGTH} characters)`, MAX_SEARCH_LENGTH);
  return new Parser(query).parse();
}

/** Like parseSearch, but returns the error instead of throwing. */
export function tryParseSearch(query: string): { node: SearchNode; error: null } | { node: null; error: SearchSyntaxError } {
  try {
    return { node: parseSearch(query), error: null };
  } catch (err) {
    if (err instanceof SearchSyntaxError) return { node: null, error: err };
    throw err;
  }
}

class Parser {
  private pos = 0;
  private nodes = 0;
  private depth = 0;
  /** Inside `field:( … )`, bare values apply to this field. */
  private groupField: string | null = null;

  constructor(private readonly src: string) {}

  parse(): SearchNode {
    this.skipWs();
    if (this.atEnd()) return { type: 'all' };
    const node = this.parseOr();
    this.skipWs();
    if (!this.atEnd()) throw this.error(this.src[this.pos] === ')' ? 'Unbalanced ")"' : 'Unexpected input');
    return node;
  }

  private parseOr(): SearchNode {
    const children = [this.parseAnd()];
    while (this.acceptKeyword('OR')) children.push(this.parseAnd());
    return combine('or', children);
  }

  private parseAnd(): SearchNode {
    const children = [this.parseUnary()];
    for (;;) {
      this.skipWs();
      if (this.atEnd() || this.src[this.pos] === ')' || this.peekKeyword('OR')) break;
      this.acceptKeyword('AND');
      children.push(this.parseUnary());
    }
    return combine('and', children);
  }

  private parseUnary(): SearchNode {
    this.skipWs();
    if (this.atEnd()) throw this.error('Expected a search term');
    if (this.acceptKeyword('NOT')) return this.make({ type: 'not', child: this.nested(() => this.parseUnary()) });
    if (this.src[this.pos] === '-' && this.pos + 1 < this.src.length && !WS.test(this.src[this.pos + 1]!)) {
      this.pos++;
      return this.make({ type: 'not', child: this.nested(() => this.parseUnary()) });
    }
    return this.parsePrimary();
  }

  private parsePrimary(): SearchNode {
    const c = this.src[this.pos];
    if (c === '(') {
      this.pos++;
      const inner = this.nested(() => this.parseOr());
      this.expect(')');
      return inner;
    }
    if (c === ')') throw this.error('Unbalanced ")"');
    if (this.groupField !== null) return this.parseValue(this.groupField);
    if (c === '"') {
      const start = this.pos;
      const value = this.readQuoted();
      if (!value) throw this.error('Empty phrase', start);
      return this.make({ type: 'text', value, phrase: true, wildcard: false });
    }
    const field = this.tryReadField();
    if (field !== null) return this.parseValue(field);
    const start = this.pos;
    const word = this.readBare(BARE_END);
    if (!word.raw) throw this.error('Expected a search term', start);
    if (word.raw === '*') return this.make({ type: 'all' });
    return this.make({ type: 'text', value: word.value, phrase: false, wildcard: word.wildcard });
  }

  /** The value after `field:` (or a bare value inside a `field:( … )` group). */
  private parseValue(field: string): SearchNode {
    const start = this.pos;
    const c = this.src[this.pos];
    if (c === undefined || WS.test(c) || c === ')') throw this.error(`Expected a value for "${field}"`, start);
    if (c === '(') {
      this.pos++;
      const outer = this.groupField;
      this.groupField = field;
      try {
        const node = this.nested(() => this.parseOr());
        this.expect(')');
        return node;
      } finally {
        this.groupField = outer;
      }
    }
    if (c === '[' || c === '{') return this.parseRange(field);
    if (c === '>' || c === '<') {
      const op = (this.src.startsWith('=', this.pos + 1) ? `${c}=` : c) as CompareOp;
      this.pos += op.length;
      const valueStart = this.pos;
      const value = this.src[this.pos] === '"' ? this.readQuoted() : this.readBare(BARE_END).value;
      if (!value) throw this.error(`Expected a value after "${op}"`, valueStart);
      return this.make({ type: 'compare', field, op, value });
    }
    if (c === '"') return this.make({ type: 'term', field, value: this.readQuoted(), wildcard: false });
    const word = this.readBare(BARE_END);
    if (word.raw === '*') return this.make({ type: 'exists', field });
    return this.make({ type: 'term', field, value: word.value, wildcard: word.wildcard });
  }

  private parseRange(field: string): SearchNode {
    const fromInclusive = this.src[this.pos] === '[';
    this.pos++;
    this.skipWs();
    const from = this.readBound();
    this.skipWs();
    if (!this.acceptKeyword('TO', true)) throw this.error('Expected "TO" in range');
    this.skipWs();
    const to = this.readBound();
    this.skipWs();
    const close = this.src[this.pos];
    if (close !== ']' && close !== '}') throw this.error('Expected "]" or "}" to close the range');
    this.pos++;
    return this.make({ type: 'range', field, from, to, fromInclusive, toInclusive: close === ']' });
  }

  private readBound(): string | null {
    const start = this.pos;
    if (this.src[this.pos] === '"') return this.readQuoted();
    const word = this.readBare(RANGE_END);
    if (!word.raw) throw this.error('Expected a range bound', start);
    if (word.raw === '*') return null;
    return word.wildcard ? word.raw : word.value;
  }

  /** Reads `name:` when the next token is a field expression; otherwise leaves the position unchanged. */
  private tryReadField(): string | null {
    const start = this.pos;
    if (!FIELD_START.test(this.src[start] ?? '')) return null;
    let end = start + 1;
    while (end < this.src.length && FIELD_CHAR.test(this.src[end]!)) end++;
    if (this.src[end] !== ':') return null;
    const name = this.src.slice(start, end);
    // "https://host/path" is text, not the field "https".
    if (name === '@' || this.src.startsWith('//', end + 1)) return null;
    this.pos = end + 1;
    return name;
  }

  private readQuoted(): string {
    const start = this.pos;
    this.pos++;
    let out = '';
    while (this.pos < this.src.length) {
      const c = this.src[this.pos]!;
      if (c === '\\' && this.pos + 1 < this.src.length) {
        out += this.src[this.pos + 1];
        this.pos += 2;
        continue;
      }
      if (c === '"') {
        this.pos++;
        return out;
      }
      out += c;
      this.pos++;
    }
    throw this.error('Unterminated quote', start);
  }

  /**
   * Reads an unquoted word. `value` is the literal (escapes removed), or a glob with literal
   * specials escaped when the word contains unescaped `*` or `?`.
   */
  private readBare(end: RegExp): { raw: string; value: string; wildcard: boolean } {
    const start = this.pos;
    let literal = '';
    let glob = '';
    let wildcard = false;
    while (this.pos < this.src.length) {
      const c = this.src[this.pos]!;
      if (c === '\\' && this.pos + 1 < this.src.length) {
        const next = this.src[this.pos + 1]!;
        literal += next;
        glob += GLOB_SPECIAL.test(next) ? `\\${next}` : next;
        this.pos += 2;
        continue;
      }
      if (end.test(c)) break;
      if (c === '*' || c === '?') wildcard = true;
      literal += c;
      glob += c === '\\' ? '\\\\' : c;
      this.pos++;
    }
    const raw = this.src.slice(start, this.pos);
    return { raw, value: wildcard ? glob : literal, wildcard };
  }

  private skipWs(): void {
    while (this.pos < this.src.length && WS.test(this.src[this.pos]!)) this.pos++;
  }

  private atEnd(): boolean {
    return this.pos >= this.src.length;
  }

  private peekKeyword(word: string, anyCase = false): boolean {
    this.skipWs();
    const candidate = this.src.slice(this.pos, this.pos + word.length);
    if ((anyCase ? candidate.toUpperCase() : candidate) !== word) return false;
    const after = this.src[this.pos + word.length];
    return after === undefined || WS.test(after) || after === '(' || after === '"';
  }

  private acceptKeyword(word: string, anyCase = false): boolean {
    if (!this.peekKeyword(word, anyCase)) return false;
    this.pos += word.length;
    return true;
  }

  private expect(char: string): void {
    this.skipWs();
    if (this.src[this.pos] !== char) throw this.error(`Expected "${char}"`);
    this.pos++;
  }

  private nested<T>(fn: () => T): T {
    if (++this.depth > MAX_DEPTH) throw this.error('Query is nested too deeply');
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  private make<T extends SearchNode>(node: T): T {
    if (++this.nodes > MAX_NODES) throw this.error(`Query has too many terms (max ${MAX_NODES})`);
    return node;
  }

  private error(message: string, position = this.pos): SearchSyntaxError {
    return new SearchSyntaxError(message, position);
  }
}

const BARE_END = /[\s()]/;
const RANGE_END = /[\s\]}]/;
const GLOB_SPECIAL = /[*?\\]/;

/** Builds an AND/OR node, flattening nested nodes of the same kind and folding match-all terms. */
function combine(type: 'and' | 'or', input: SearchNode[]): SearchNode {
  const children: SearchNode[] = [];
  for (const child of input) {
    if (child.type === type) children.push(...child.children);
    else if (child.type === 'all') {
      if (type === 'or') return child;
    } else children.push(child);
  }
  if (children.length === 0) return { type: 'all' };
  if (children.length === 1) return children[0]!;
  return { type, children };
}

/** Combines several queries (e.g. the search bar plus facet filters) with AND. */
export function andSearch(...nodes: SearchNode[]): SearchNode {
  return combine('and', nodes);
}

// ---------------------------------------------------------------------------------------------
// Formatting

const KEYWORDS = new Set(['AND', 'OR', 'NOT', 'TO']);

function quote(value: string): string {
  return `"${value.replace(/["\\]/g, '\\$&')}"`;
}

/** Formats a literal value, quoting it when it would not survive re-parsing as a single bare word. */
export function formatSearchValue(value: string): string {
  if (!value || KEYWORDS.has(value) || /[\s()"\\*?[\]{}<>]/.test(value) || /^[-]/.test(value) || /^[A-Za-z_@][\w.\-/@]*:/.test(value)) return quote(value);
  return value;
}

/** Formats a field term (`service:web`), escaping the value as needed. */
export function formatSearchTerm(field: string, value: string): string {
  return `${field}:${formatSearchValue(value)}`;
}

/** Escapes a glob so it re-parses as one bare word. */
const formatGlob = (glob: string) => glob.replace(/[\s()":]/g, '\\$&').replace(/^-/, '\\-');

/** Escapes free text so it re-parses as one bare (non-phrase) word. */
const formatBareText = (value: string) => (KEYWORDS.has(value) ? `\\${value}` : value.replace(/[\s()":*?\\]/g, '\\$&').replace(/^-/, '\\-'));

/** Serializes a search tree back to query syntax (parseSearch(formatSearch(n)) is equivalent to n). */
export function formatSearch(node: SearchNode): string {
  switch (node.type) {
    case 'all':
      return '*';
    case 'and':
      return node.children.map((c) => (c.type === 'or' ? `(${formatSearch(c)})` : formatSearch(c))).join(' ');
    case 'or':
      return node.children.map((c) => (c.type === 'and' ? `(${formatSearch(c)})` : formatSearch(c))).join(' OR ');
    case 'not':
      return node.child.type === 'and' || node.child.type === 'or' ? `-(${formatSearch(node.child)})` : `-${formatSearch(node.child)}`;
    case 'text':
      if (node.wildcard) return formatGlob(node.value);
      return node.phrase ? quote(node.value) : formatBareText(node.value);
    case 'term':
      return `${node.field}:${node.wildcard ? formatGlob(node.value) : formatSearchValue(node.value)}`;
    case 'compare':
      return `${node.field}:${node.op}${/[\s()"]/.test(node.value) ? quote(node.value) : node.value}`;
    case 'range': {
      const bound = (v: string | null) => (v === null ? '*' : /[\s\]}"]/.test(v) || v === '*' || KEYWORDS.has(v) ? quote(v) : v);
      return `${node.field}:${node.fromInclusive ? '[' : '{'}${bound(node.from)} TO ${bound(node.to)}${node.toInclusive ? ']' : '}'}`;
    }
    case 'exists':
      return `${node.field}:*`;
  }
}

/** Every field referenced by a query (e.g. to decide which columns a query needs). */
export function searchFields(node: SearchNode, out = new Set<string>()): Set<string> {
  switch (node.type) {
    case 'and':
    case 'or':
      for (const c of node.children) searchFields(c, out);
      break;
    case 'not':
      searchFields(node.child, out);
      break;
    case 'term':
    case 'compare':
    case 'range':
    case 'exists':
      out.add(node.field);
      break;
    default:
      break;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Value helpers shared by the SQL compiler and the in-memory matcher

const NUMBER_RE = /^\s*[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?\s*$/;
/** Postgres regex equivalent of NUMBER_RE (used before casting text to a number). */
export const SQL_NUMBER_PATTERN = '^\\s*[-+]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][-+]?[0-9]+)?\\s*$';

export function parseNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !NUMBER_RE.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

const DURATION_UNITS: Record<string, number> = { ns: 1e-6, us: 1e-3, µs: 1e-3, ms: 1, s: 1000, m: 60_000, min: 60_000, h: 3_600_000 };

/** Parses "250ms", "1.5s", "2m", "500us" or a bare number (milliseconds) into milliseconds. */
export function parseDurationMs(value: string): number | null {
  const m = /^\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+))\s*(ns|us|µs|ms|s|m|min|h)?\s*$/i.exec(value);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]?.toLowerCase();
  return unit ? n * DURATION_UNITS[unit]! : n;
}

/** Converts a glob value (from a wildcard node) to a SQL LIKE pattern using `\` as the escape. */
export function globToLike(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '\\' && i + 1 < glob.length) {
      const next = glob[++i]!;
      out += next === '%' || next === '_' || next === '\\' ? `\\${next}` : next;
    } else if (c === '*') out += '%';
    else if (c === '?') out += '_';
    else if (c === '%' || c === '_' || c === '\\') out += `\\${c}`;
    else out += c;
  }
  return out;
}

/** Escapes a literal for use inside a LIKE pattern. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');

/** Converts a glob value to a case-insensitive RegExp; anchored unless `substring` is set. */
export function globToRegExp(glob: string, substring = false): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '\\' && i + 1 < glob.length) out += escapeRegExp(glob[++i]!);
    else if (c === '*') out += '[\\s\\S]*';
    else if (c === '?') out += '[\\s\\S]';
    else out += escapeRegExp(c);
  }
  return new RegExp(substring ? out : `^${out}$`, 'i');
}

/** Word/phrase matcher approximating Postgres full-text search with the "simple" configuration. */
export function textRegExp(value: string): RegExp | null {
  const words = value.match(/[\p{L}\p{N}]+/gu);
  if (!words) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.map(escapeRegExp).join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'iu');
}

// ---------------------------------------------------------------------------------------------
// In-memory matching (live tail, log pipelines, tests)

export interface SearchMatchSchema<R> {
  /**
   * Value of a field for a record: reserved fields ("service"), tags ("team") and attributes
   * ("@http.method"; see getAttribute). Undefined or null when absent; arrays match any element.
   */
  get(record: R, field: string): unknown;
  /** The text searched by free-text terms (e.g. the log message). */
  text(record: R): string;
  /** Fields holding durations in milliseconds, whose query values accept units ("1.5s"). */
  durationFields?: ReadonlySet<string>;
  /** Fields stored lowercase; query values are lowercased before comparing. */
  lowercaseFields?: ReadonlySet<string>;
}

/** Looks up `a.b.c` in attributes stored flat ({"a.b.c": 1}) or nested ({a: {b: {c: 1}}}), or a mix. */
export function getAttribute(attrs: unknown, path: string): unknown {
  if (!attrs || typeof attrs !== 'object') return undefined;
  const obj = attrs as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, path)) return obj[path];
  const dot = path.indexOf('.');
  if (dot < 0) return undefined;
  // Try every split point so {"http": {"status_code": 1}} and {"http.request": {"method": "GET"}} both resolve.
  for (let i = dot; i >= 0; i = path.indexOf('.', i + 1)) {
    const head = path.slice(0, i);
    if (Object.prototype.hasOwnProperty.call(obj, head)) {
      const found = getAttribute(obj[head], path.slice(i + 1));
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function scalarString(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (v instanceof Date) return v.toISOString();
  return null;
}

/** Compiles a search tree to a predicate over in-memory records. */
export function compileSearchMatcher<R>(node: SearchNode, schema: SearchMatchSchema<R>): (record: R) => boolean {
  const values = (record: R, field: string): unknown[] => {
    const v = schema.get(record, field);
    if (v === undefined || v === null) return [];
    return Array.isArray(v) ? v.filter((x) => x !== undefined && x !== null) : [v];
  };
  const isDuration = (field: string) => schema.durationFields?.has(field) ?? false;
  const queryNumber = (field: string, value: string) => (isDuration(field) ? parseDurationMs(value) : parseNumber(value));
  const compareValues = (field: string, actual: unknown, op: CompareOp, expected: string): boolean => {
    if (actual instanceof Date) {
      const want = parseNumber(expected) ?? Date.parse(expected);
      return !Number.isNaN(want) && cmp(actual.getTime(), op, want);
    }
    const want = queryNumber(field, expected);
    const have = parseNumber(actual);
    if (want !== null && have !== null) return cmp(have, op, want);
    const s = scalarString(actual);
    if (s === null) return false;
    return cmp(s, op, expected);
  };

  const build = (n: SearchNode): ((record: R) => boolean) => {
    switch (n.type) {
      case 'all':
        return () => true;
      case 'and': {
        const parts = n.children.map(build);
        return (r) => parts.every((p) => p(r));
      }
      case 'or': {
        const parts = n.children.map(build);
        return (r) => parts.some((p) => p(r));
      }
      case 'not': {
        const inner = build(n.child);
        return (r) => !inner(r);
      }
      case 'text': {
        if (n.wildcard) {
          const re = globToRegExp(n.value, true);
          return (r) => re.test(schema.text(r));
        }
        const re = textRegExp(n.value);
        const needle = n.value.toLowerCase();
        return re ? (r) => re.test(schema.text(r)) : (r) => schema.text(r).toLowerCase().includes(needle);
      }
      case 'term': {
        const field = n.field;
        const lower = schema.lowercaseFields?.has(field) ?? false;
        if (n.wildcard) {
          const re = globToRegExp(n.value);
          return (r) => values(r, field).some((v) => {
            const s = scalarString(v);
            return s !== null && re.test(s);
          });
        }
        const want = lower ? n.value.toLowerCase() : n.value;
        const wantNum = queryNumber(field, n.value);
        return (r) => values(r, field).some((v) => {
          if (wantNum !== null) {
            const have = v instanceof Date ? v.getTime() : parseNumber(v);
            if (have !== null && have === wantNum) return true;
          }
          return scalarString(v) === want;
        });
      }
      case 'compare': {
        const { field, op, value } = n;
        return (r) => values(r, field).some((v) => compareValues(field, v, op, value));
      }
      case 'range': {
        const { field, from, to, fromInclusive, toInclusive } = n;
        return (r) =>
          values(r, field).some(
            (v) =>
              (from === null || compareValues(field, v, fromInclusive ? '>=' : '>', from)) &&
              (to === null || compareValues(field, v, toInclusive ? '<=' : '<', to)),
          );
      }
      case 'exists': {
        const field = n.field;
        return (r) => values(r, field).length > 0;
      }
    }
  };
  return build(node);
}

function cmp<T extends number | string>(a: T, op: CompareOp, b: T): boolean {
  switch (op) {
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case '<':
      return a < b;
    case '<=':
      return a <= b;
  }
}
