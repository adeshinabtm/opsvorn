// Lexer for the Data explorer SQL dialect. Only ASCII words, quoted identifiers, single-quoted
// strings, numbers, {{param}} placeholders and a small set of operators are accepted. Comments are
// dropped. Anything else is rejected here with its exact position, before parsing starts.

export interface SqlPosition {
  /** 0-based character offset into the query text. */
  offset: number;
  /** 1-based line. */
  line: number;
  /** 1-based column. */
  column: number;
}

/** A query the dialect rejects. `offset` points at the offending character. */
export class SqlError extends Error {
  readonly status = 400;
  constructor(
    message: string,
    readonly offset: number,
    public position?: SqlPosition,
  ) {
    super(message);
    this.name = 'SqlError';
  }
}

export function positionAt(text: string, offset: number): SqlPosition {
  const at = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < at; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { offset: at, line, column: at - lineStart + 1 };
}

/** Fills in line and column for an error raised while handling `text`. */
export function withPosition(err: SqlError, text: string): SqlError {
  err.position ??= positionAt(text, err.offset);
  return err;
}

export type TokenKind = 'word' | 'qident' | 'string' | 'number' | 'param' | 'op' | 'eof';

export interface Token {
  kind: TokenKind;
  /** word: lower-cased; qident: exact; string: unescaped; number: digits; param: name; op: the operator. */
  value: string;
  /** word only: upper-cased, for keyword checks. */
  upper: string;
  start: number;
  end: number;
}

export const MAX_QUERY_LENGTH = 100_000;
const MAX_TOKENS = 20_000;
const MAX_IDENT = 63;

const OPS2 = ['<>', '!=', '<=', '>=', '||', '::'];
const OPS1 = new Set(['=', '<', '>', '+', '-', '*', '/', '%', '(', ')', ',', '.', '[', ']']);

const isDigit = (c: number) => c >= 48 && c <= 57;
const isWordStart = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isWordChar = (c: number) => isWordStart(c) || isDigit(c);
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;

function describeChar(ch: string): string {
  const code = ch.codePointAt(0) ?? 0;
  const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  if (code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) return `control character ${hex}`;
  if (/\s/u.test(ch) || /\p{Cf}/u.test(ch)) return `invisible character ${hex}`;
  return code > 127 ? `'${ch}' (${hex})` : `'${ch}'`;
}

/** True when the string holds an unpaired UTF-16 surrogate (it cannot be sent to Postgres). */
export function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (n >= 0xdc00 && n <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

export function tokenize(text: string): Token[] {
  if (text.length > MAX_QUERY_LENGTH) throw new SqlError(`Query is too long (${text.length.toLocaleString('en-US')} characters, the limit is ${MAX_QUERY_LENGTH.toLocaleString('en-US')})`, MAX_QUERY_LENGTH);
  const tokens: Token[] = [];
  const n = text.length;
  let i = 0;
  const push = (kind: TokenKind, value: string, start: number, end: number, upper = '') => {
    if (tokens.length >= MAX_TOKENS) throw new SqlError(`Query is too long (more than ${MAX_TOKENS.toLocaleString('en-US')} tokens)`, start);
    tokens.push({ kind, value, upper, start, end });
  };

  /** Skips whitespace and comments; returns false at the end of the text. */
  const skipTrivia = (): void => {
    while (i < n) {
      const c = text.charCodeAt(i);
      if (isSpace(c)) {
        i++;
        continue;
      }
      if (c === 45 && text.charCodeAt(i + 1) === 45) {
        // -- comment to the end of the line
        while (i < n && text.charCodeAt(i) !== 10) i++;
        continue;
      }
      if (c === 47 && text.charCodeAt(i + 1) === 42) {
        // /* block comment */, nested like Postgres
        const start = i;
        let depth = 0;
        while (i < n) {
          if (text.charCodeAt(i) === 47 && text.charCodeAt(i + 1) === 42) {
            depth++;
            i += 2;
          } else if (text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47) {
            depth--;
            i += 2;
            if (depth === 0) break;
          } else i++;
        }
        if (depth !== 0) throw new SqlError('Unterminated comment', start);
        continue;
      }
      break;
    }
  };

  while (true) {
    skipTrivia();
    if (i >= n) break;
    const start = i;
    const c = text.charCodeAt(i);
    const ch = text[i]!;

    if (c === 0) throw new SqlError('Unexpected NUL character', i);

    if (c === 59) {
      // ';' may only end the query (followed by nothing but whitespace and comments)
      i++;
      skipTrivia();
      if (i < n) throw new SqlError('Only one statement is allowed: remove everything after the semicolon', i);
      break;
    }

    if (isWordStart(c)) {
      while (i < n && isWordChar(text.charCodeAt(i))) i++;
      const raw = text.slice(start, i);
      if (i < n && text.charCodeAt(i) > 127 && /\p{L}|\p{N}/u.test(String.fromCodePoint(text.codePointAt(i)!)))
        throw new SqlError(`Unexpected character ${describeChar(String.fromCodePoint(text.codePointAt(i)!))} in a name: quote names with non-ASCII letters`, i);
      if (raw.length > MAX_IDENT) throw new SqlError(`Name is too long (max ${MAX_IDENT} characters)`, start);
      if (text.charCodeAt(i) === 39 && /^[ebxnu]$/i.test(raw))
        throw new SqlError(`String prefixes like ${raw}'…' are not supported: use plain '…' strings`, start);
      push('word', raw.toLowerCase(), start, i, raw.toUpperCase());
      continue;
    }

    if (isDigit(c) || (c === 46 && isDigit(text.charCodeAt(i + 1)))) {
      while (i < n && isDigit(text.charCodeAt(i))) i++;
      if (text.charCodeAt(i) === 46 && !(text.charCodeAt(i + 1) === 46)) {
        i++;
        while (i < n && isDigit(text.charCodeAt(i))) i++;
      }
      if (text.charCodeAt(i) === 101 || text.charCodeAt(i) === 69) {
        const save = i;
        i++;
        if (text.charCodeAt(i) === 43 || text.charCodeAt(i) === 45) i++;
        if (!isDigit(text.charCodeAt(i))) i = save;
        else while (i < n && isDigit(text.charCodeAt(i))) i++;
      }
      if (i < n && isWordChar(text.charCodeAt(i))) throw new SqlError(`Invalid number '${text.slice(start, i + 1)}'`, start);
      push('number', text.slice(start, i), start, i);
      continue;
    }

    if (c === 39) {
      // 'string' with '' as the escaped quote
      i++;
      let value = '';
      let closed = false;
      while (i < n) {
        const q = text.indexOf("'", i);
        if (q < 0) {
          i = n;
          break;
        }
        value += text.slice(i, q);
        if (text.charCodeAt(q + 1) === 39) {
          value += "'";
          i = q + 2;
          continue;
        }
        i = q + 1;
        closed = true;
        break;
      }
      if (!closed) throw new SqlError('Unterminated string', start);
      if (value.includes('\u0000')) throw new SqlError('Strings cannot contain NUL characters', start);
      if (hasLoneSurrogate(value)) throw new SqlError('String contains invalid Unicode', start);
      push('string', value, start, i);
      continue;
    }

    if (c === 34) {
      // "quoted identifier" with "" as the escaped quote
      i++;
      let value = '';
      let closed = false;
      while (i < n) {
        const q = text.indexOf('"', i);
        if (q < 0) {
          i = n;
          break;
        }
        value += text.slice(i, q);
        if (text.charCodeAt(q + 1) === 34) {
          value += '"';
          i = q + 2;
          continue;
        }
        i = q + 1;
        closed = true;
        break;
      }
      if (!closed) throw new SqlError('Unterminated quoted name', start);
      if (value === '') throw new SqlError('Quoted names cannot be empty', start);
      if (value.length > MAX_IDENT) throw new SqlError(`Name is too long (max ${MAX_IDENT} characters)`, start);
      if (value.includes('\u0000') || hasLoneSurrogate(value)) throw new SqlError('Quoted name contains invalid characters', start);
      push('qident', value, start, i);
      continue;
    }

    if (c === 123) {
      // {{param}}
      if (text.charCodeAt(i + 1) !== 123) throw new SqlError(`Unexpected character '{': parameters are written {{name}}`, i);
      const close = text.indexOf('}}', i + 2);
      const inner = close < 0 ? '' : text.slice(i + 2, close).trim();
      if (close < 0 || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(inner)) throw new SqlError('Invalid parameter: write {{name}} with letters, digits and underscores', i);
      i = close + 2;
      push('param', inner.toLowerCase(), start, i);
      continue;
    }

    if (c === 36) {
      if (isDigit(text.charCodeAt(i + 1))) throw new SqlError('Positional parameters like $1 are not supported: use {{name}}', i);
      throw new SqlError('Dollar-quoted strings are not supported', i);
    }

    const two = text.slice(i, i + 2);
    if (OPS2.includes(two)) {
      i += 2;
      push('op', two === '!=' ? '<>' : two, start, i);
      continue;
    }
    if (OPS1.has(ch)) {
      i++;
      push('op', ch, start, i);
      continue;
    }
    if (ch === '~') throw new SqlError("Regular expression operators are not supported: use regexp_matches(text, 'pattern')", i);
    if (ch === '`') throw new SqlError('Backticks are not supported: quote names with "double quotes"', i);
    if (ch === '?') throw new SqlError("Unexpected character '?': parameters are written {{name}}", i);
    const cp = String.fromCodePoint(text.codePointAt(i)!);
    throw new SqlError(`Unexpected character ${describeChar(cp)}`, i);
  }
  tokens.push({ kind: 'eof', value: '', upper: '', start: n, end: n });
  return tokens;
}
