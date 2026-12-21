// Lightweight, approximate SQL scanning for the editor: syntax highlighting, {{param}} detection
// and autocomplete context. The server's lexer is authoritative; nothing here builds queries.

export type TokenKind = 'keyword' | 'function' | 'string' | 'number' | 'comment' | 'param' | 'ident' | 'quoted' | 'operator' | 'punct' | 'space' | 'other';

export interface Token {
  kind: TokenKind;
  start: number;
  end: number;
}

/** Keywords highlighted even before the schema (and its keyword list) has loaded. */
export const BASE_KEYWORDS = [
  'select', 'from', 'where', 'group', 'by', 'order', 'having', 'limit', 'offset', 'join', 'left', 'right', 'full', 'inner', 'outer', 'cross',
  'on', 'using', 'as', 'and', 'or', 'not', 'in', 'is', 'null', 'like', 'ilike', 'between', 'case', 'when', 'then', 'else', 'end', 'distinct',
  'with', 'union', 'all', 'intersect', 'except', 'asc', 'desc', 'nulls', 'first', 'last', 'true', 'false', 'interval', 'over', 'partition',
  'rows', 'range', 'preceding', 'following', 'current', 'row', 'unbounded', 'filter', 'cast', 'exists', 'any', 'timestamp', 'date',
];

const IDENT_START = /[A-Za-z_]/;
const IDENT = /[A-Za-z0-9_$]/;

export function tokenize(text: string, keywords: ReadonlySet<string>, functions: ReadonlySet<string>): Token[] {
  const out: Token[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i]!;
    const start = i;
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      while (i < n && /\s/.test(text[i]!)) i++;
      out.push({ kind: 'space', start, end: i });
    } else if (c === '-' && text[i + 1] === '-') {
      while (i < n && text[i] !== '\n') i++;
      out.push({ kind: 'comment', start, end: i });
    } else if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close < 0 ? n : close + 2;
      out.push({ kind: 'comment', start, end: i });
    } else if (c === '{' && text[i + 1] === '{') {
      const close = text.indexOf('}}', i + 2);
      i = close < 0 ? n : close + 2;
      out.push({ kind: 'param', start, end: i });
    } else if (c === "'") {
      i++;
      while (i < n) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") i += 2;
          else {
            i++;
            break;
          }
        } else i++;
      }
      out.push({ kind: 'string', start, end: i });
    } else if (c === '"') {
      i++;
      while (i < n) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') i += 2;
          else {
            i++;
            break;
          }
        } else i++;
      }
      out.push({ kind: 'quoted', start, end: i });
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      while (i < n && /[0-9._eE]/.test(text[i]!)) {
        if ((text[i] === 'e' || text[i] === 'E') && /[+-]/.test(text[i + 1] ?? '')) i++;
        i++;
      }
      out.push({ kind: 'number', start, end: i });
    } else if (IDENT_START.test(c)) {
      while (i < n && IDENT.test(text[i]!)) i++;
      const word = text.slice(start, i).toLowerCase();
      let j = i;
      while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
      const kind: TokenKind = text[j] === '(' && functions.has(word) ? 'function' : keywords.has(word) ? 'keyword' : 'ident';
      out.push({ kind, start, end: i });
    } else if ('()[],;.'.includes(c)) {
      i++;
      out.push({ kind: 'punct', start, end: i });
    } else if ('<>=!+-*/%|:'.includes(c)) {
      while (i < n && '<>=!|:'.includes(text[i]!) && i - start < 2) i++;
      if (i === start) i++;
      out.push({ kind: 'operator', start, end: i });
    } else {
      i++;
      out.push({ kind: 'other', start, end: i });
    }
  }
  return out;
}

/** {{name}} placeholders in order of first use (strings and comments included: the server expands those too). */
export function detectParams(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) seen.add(m[1]!);
  return [...seen];
}

export interface CompletionContext {
  /** Text being completed (after the last dot for qualified names). */
  prefix: string;
  /** Start offset of `prefix` in the text. */
  from: number;
  /** Table alias or name before the dot, when completing `alias.col`. */
  qualifier: string | null;
  /** The previous keyword, used to rank tables after FROM / JOIN. */
  after: string | null;
}

/** What is being typed at `pos`, or null inside strings and comments. */
export function completionContext(text: string, pos: number, tokens: Token[]): CompletionContext | null {
  for (const t of tokens) {
    if (t.start < pos && pos <= t.end && (t.kind === 'string' || t.kind === 'comment' || t.kind === 'quoted' || t.kind === 'param')) {
      // a closed string ending exactly at the caret is not "inside"
      if (t.kind === 'comment' || pos < t.end || !closed(text, t)) return null;
    }
  }
  const before = text.slice(0, pos);
  const m = /([A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)?$/.exec(before);
  const qualifier = m?.[1] ? m[1].slice(0, -1) : null;
  const prefix = m?.[2] ?? '';
  const from = pos - prefix.length;
  let after: string | null = null;
  const words = before.slice(0, from - (qualifier ? qualifier.length + 1 : 0)).match(/[A-Za-z_]+/g);
  if (words?.length) after = words[words.length - 1]!.toLowerCase();
  return { prefix, from, qualifier, after };
}

function closed(text: string, t: Token): boolean {
  const q = text[t.start];
  return t.end - t.start >= 2 && text[t.end - 1] === q;
}

/** Table references in the query: alias (or table name) -> table name, e.g. `FROM logs l` gives l -> logs. */
export function tableAliases(text: string, tables: string[]): Map<string, string> {
  const known = new Map(tables.map((t) => [t.toLowerCase(), t]));
  const out = new Map<string, string>();
  const re = /\b(?:from|join)\s+([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?)(?:\s+(?:as\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
  const stop = new Set(['where', 'join', 'left', 'right', 'inner', 'full', 'cross', 'on', 'group', 'order', 'limit', 'having', 'union', 'using', 'outer', 'offset', 'window', 'except', 'intersect']);
  for (const m of text.matchAll(re)) {
    const table = known.get(m[1]!.toLowerCase());
    if (!table) continue;
    out.set(table.toLowerCase(), table);
    const short = table.includes('.') ? table.split('.')[1]! : null;
    if (short) out.set(short.toLowerCase(), table);
    const alias = m[2]?.toLowerCase();
    if (alias && !stop.has(alias)) out.set(alias, table);
  }
  // CTE names resolve to nothing we know; their columns are not suggested
  return out;
}

/** The statement's line and column (1-based) for an offset. */
export function lineCol(text: string, offset: number): { line: number; column: number } {
  const before = text.slice(0, offset);
  const line = before.split('\n').length;
  return { line, column: offset - before.lastIndexOf('\n') };
}

/** The extent of the token at `offset`, used to underline a reported error. */
export function errorSpan(text: string, offset: number, tokens: Token[]): { start: number; end: number } {
  const at = Math.max(0, Math.min(offset, text.length));
  const tok = tokens.find((t) => t.start <= at && at < t.end && t.kind !== 'space');
  if (tok) return { start: tok.start, end: Math.min(tok.end, tok.start + 200) };
  // past the end or on whitespace: underline the previous token
  const prev = [...tokens].reverse().find((t) => t.end <= at && t.kind !== 'space');
  if (prev) return { start: prev.start, end: prev.end };
  return { start: at, end: Math.min(text.length, at + 1) };
}

/** Formats a query: upper-case keywords and a new line before the main clauses. */
export function formatSql(text: string, keywords: ReadonlySet<string>, functions: ReadonlySet<string>): string {
  const tokens = tokenize(text, keywords, functions);
  const clauses = new Set(['select', 'from', 'where', 'group', 'order', 'having', 'limit', 'offset', 'union', 'except', 'intersect', 'window']);
  const joins = new Set(['join', 'left', 'right', 'inner', 'full', 'cross']);
  let out = '';
  let depth = 0;
  let prevWord = '';
  for (const t of tokens) {
    const raw = text.slice(t.start, t.end);
    if (t.kind === 'space') {
      out += raw.includes('\n') ? '\n' : ' ';
      continue;
    }
    if (t.kind === 'punct') {
      if (raw === '(') depth++;
      if (raw === ')') depth = Math.max(0, depth - 1);
    }
    if (t.kind === 'keyword') {
      const w = raw.toLowerCase();
      const breakBefore = depth === 0 && (clauses.has(w) || (joins.has(w) && !joins.has(prevWord))) && out.trim() !== '';
      if (breakBefore) out = `${out.replace(/[ \t]+$/, '').replace(/\n*$/, '')}\n`;
      out += raw.toUpperCase();
      prevWord = w;
      continue;
    }
    if (t.kind === 'ident' || t.kind === 'function') prevWord = raw.toLowerCase();
    out += raw;
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
