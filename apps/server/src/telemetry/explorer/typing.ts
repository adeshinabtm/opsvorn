// Types of compiled expressions and the conversions between them. Values have the catalog's column
// types plus three transient ones:
// - jsontext: text read out of JSON (attributes['http.status_code']); it converts to the type it is
//   compared or combined with, and is NULL (not an error) when the text does not fit that type;
// - unknown: a string literal or {{param}}, typed by its context ('2024-01-01' next to a timestamp);
// - null: a bare NULL.
import { SQL_NUMBER_PATTERN } from '../../shared/search';
import type { ColType } from './catalog';
import { Frag, q, raw, textParam } from './frag';
import { SqlError } from './lexer';
import { intervalText, parseInterval, parseTimestamp } from './timeparse';

export type T = ColType | 'jsontext' | 'null' | 'unknown';

/** A compiled expression. */
export interface E {
  f: Frag;
  t: T;
  pos: number;
  /** unknown: the literal text. */
  lit?: string;
  /** jsontext from a subscript: the same value as JSON (`->` rather than `->>`), for chained access. */
  json?: Frag;
}

export type Clause = 'select' | 'where' | 'on' | 'group' | 'having' | 'order' | 'limit';

/** What an expression may contain where it is being compiled. */
export interface CxBase {
  clause: Clause;
  /** Aggregate calls are allowed. */
  agg: boolean;
  /** Window function calls are allowed. */
  win: boolean;
  /** Inside the arguments of an aggregate call. */
  inAgg: boolean;
  /** Inside the arguments or OVER clause of a window function call. */
  inWin: boolean;
}

export const CLAUSE_NAME: Record<Clause, string> = {
  select: 'SELECT',
  where: 'WHERE',
  on: 'JOIN conditions',
  group: 'GROUP BY',
  having: 'HAVING',
  order: 'ORDER BY',
  limit: 'LIMIT',
};

export const PG_TYPE: Record<ColType, string> = {
  number: 'numeric',
  text: 'text',
  bool: 'boolean',
  timestamp: 'timestamptz',
  interval: 'interval',
  json: 'jsonb',
  uuid: 'uuid',
};

export const LABEL: Record<T, string> = {
  number: 'number',
  text: 'text',
  bool: 'boolean',
  timestamp: 'timestamp',
  interval: 'interval',
  json: 'JSON',
  uuid: 'UUID',
  jsontext: 'JSON value',
  null: 'NULL',
  unknown: 'text',
};

const WITH_ARTICLE: Record<T, string> = {
  number: 'a number',
  text: 'text',
  bool: 'a boolean',
  timestamp: 'a timestamp',
  interval: 'an interval',
  json: 'JSON',
  uuid: 'a UUID',
  jsontext: 'a JSON value',
  null: 'NULL',
  unknown: 'text',
};

/** Result column type of a value type. */
export function colType(t: T): ColType {
  return t === 'jsontext' || t === 'null' || t === 'unknown' ? 'text' : t;
}

export function fail(message: string, pos: number): never {
  throw new SqlError(message, pos);
}

export function quoted(s: string): string {
  return `'${s.length > 40 ? `${s.slice(0, 40)}…` : s}'`;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const NUMBER_RE = new RegExp(SQL_NUMBER_PATTERN);
const TRUE_WORDS = ['true', 't', 'yes', 'y', 'on', '1'];
const FALSE_WORDS = ['false', 'f', 'no', 'n', 'off', '0'];
const TRUE_LIST = raw(`('true', 't', 'yes', 'y', 'on', '1')`);
const FALSE_LIST = raw(`('false', 'f', 'no', 'n', 'off', '0')`);
const ISO_TIMESTAMP_PATTERN = '^\\s*\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}(:\\d{2}(\\.\\d{1,6})?)?)?\\s*(Z|UTC|[+-]\\d{2}(:?\\d{2})?)?\\s*$';

/** A bound value cast to a type: `(($n::text)::type)`. */
export function typedParam(value: string, pgType: string): Frag {
  return q`(${textParam(value)}::${raw(pgType)})`;
}

export function nullOf(t: T): Frag {
  return raw(`NULL::${PG_TYPE[colType(t)]}`);
}

/** Text to number, NULL when the text is not a number. */
export function safeNumber(f: Frag): Frag {
  return q`(CASE WHEN ${f} ~ ${textParam(SQL_NUMBER_PATTERN)} THEN (${f})::numeric END)`;
}

/** Text to boolean, NULL when the text is not a boolean word. */
export function safeBool(f: Frag): Frag {
  return q`(CASE WHEN lower(btrim(${f})) IN ${TRUE_LIST} THEN TRUE WHEN lower(btrim(${f})) IN ${FALSE_LIST} THEN FALSE END)`;
}

/** Text to timestamp, NULL when the text is not an ISO-8601 timestamp. */
export function safeTimestamp(f: Frag): Frag {
  return q`(CASE WHEN ${f} ~ ${textParam(ISO_TIMESTAMP_PATTERN)} THEN (${f})::timestamptz END)`;
}

/** A string literal or {{param}} value. */
export function textLiteral(value: string, pos: number): E {
  return { f: textParam(value), t: 'unknown', pos, lit: value };
}

/** A number literal from its source text (already validated by the lexer). */
export function numberLiteral(text: string, pos: number): E {
  const n = Number(text);
  const pg = /^-?\d+$/.test(text) && Number.isSafeInteger(n) ? 'int8' : 'numeric';
  return { f: typedParam(text, pg), t: 'number', pos };
}

/** Gives a string literal or {{param}} its type from context, validating the text. */
export function fromLiteral(e: E, to: T, now: number): E {
  const s = e.lit ?? '';
  const pos = e.pos;
  switch (to) {
    case 'text':
    case 'jsontext':
    case 'unknown':
    case 'null':
      return { f: e.f, t: 'text', pos };
    case 'number':
      if (!NUMBER_RE.test(s)) fail(`${quoted(s)} is not a number`, pos);
      return { f: q`(${e.f})::numeric`, t: 'number', pos };
    case 'bool': {
      const w = s.trim().toLowerCase();
      if (TRUE_WORDS.includes(w)) return { f: raw('TRUE'), t: 'bool', pos };
      if (FALSE_WORDS.includes(w)) return { f: raw('FALSE'), t: 'bool', pos };
      return fail(`${quoted(s)} is not a boolean: use true or false`, pos);
    }
    case 'timestamp': {
      const p = parseTimestamp(s, now);
      if (!p) fail(`${quoted(s)} is not a timestamp: use 'YYYY-MM-DD HH:MM:SS' (UTC unless it ends with an offset such as +02:00), 'now' or 'today'`, pos);
      return { f: typedParam(p.iso, 'timestamptz'), t: 'timestamp', pos };
    }
    case 'interval': {
      const iv = parseInterval(s);
      if (!iv) fail(`${quoted(s)} is not an interval: use something like '5 minutes', '2 hours' or '1 day'`, pos);
      return { f: typedParam(intervalText(iv), 'interval'), t: 'interval', pos };
    }
    case 'uuid':
      if (!UUID_RE.test(s.trim())) fail(`${quoted(s)} is not a UUID`, pos);
      return { f: q`(${e.f})::uuid`, t: 'uuid', pos };
    case 'json':
      try {
        JSON.parse(s);
      } catch {
        fail(`${quoted(s)} is not valid JSON`, pos);
      }
      return { f: q`(${e.f})::jsonb`, t: 'json', pos };
  }
}

/** Converts an expression to a type where the dialect allows it implicitly; fails otherwise. */
export function coerce(e: E, to: T, now: number, what?: string): E {
  if (e.t === to || to === 'unknown' || to === 'null') return e;
  if (e.t === 'null') return { f: nullOf(to), t: to, pos: e.pos };
  if (e.t === 'unknown') return fromLiteral(e, to, now);
  if (e.t === 'jsontext') {
    switch (to) {
      case 'text':
        return { f: e.f, t: 'text', pos: e.pos };
      case 'number':
        return { f: safeNumber(e.f), t: 'number', pos: e.pos };
      case 'bool':
        return { f: safeBool(e.f), t: 'bool', pos: e.pos };
      case 'timestamp':
        return { f: safeTimestamp(e.f), t: 'timestamp', pos: e.pos };
      case 'json':
        if (e.json) return { f: e.json, t: 'json', pos: e.pos };
        break;
      default:
        break;
    }
  }
  if (e.t === 'uuid' && (to === 'text' || to === 'jsontext')) return { f: q`(${e.f})::text`, t: 'text', pos: e.pos };
  if (e.t === 'text' && to === 'jsontext') return e;
  return fail(what ? `${what} must be ${WITH_ARTICLE[to]}, not ${WITH_ARTICLE[e.t]}` : `Expected ${WITH_ARTICLE[to]} but found ${WITH_ARTICLE[e.t]}`, e.pos);
}

/** Any value as text (an explicit conversion: numbers, timestamps and JSON print as text). */
export function toText(e: E): E {
  switch (e.t) {
    case 'text':
      return e;
    case 'jsontext':
    case 'unknown':
      return { f: e.f, t: 'text', pos: e.pos };
    case 'null':
      return { f: nullOf('text'), t: 'text', pos: e.pos };
    default:
      return { f: q`(${e.f})::text`, t: 'text', pos: e.pos };
  }
}

function merge(a: T, b: T): T | undefined {
  if (a === b) return a;
  if (a === 'jsontext') return b === 'interval' ? undefined : b === 'uuid' ? 'text' : b;
  if (b === 'jsontext') return merge(b, a);
  if ((a === 'uuid' && b === 'text') || (a === 'text' && b === 'uuid')) return 'text';
  return undefined;
}

/**
 * The type that values compared or combined together share. Literals and NULLs take the type of the
 * other values; text and JSON values convert to numbers, booleans or timestamps next to them.
 */
export function common(es: Array<Pick<E, 't' | 'pos' | 'lit'>>, what: string): T {
  let cur: T | undefined;
  for (const e of es) {
    if (e.t === 'null' || e.t === 'unknown') continue;
    if (!cur) {
      cur = e.t;
      continue;
    }
    const m = merge(cur, e.t);
    if (!m) fail(`Type mismatch in ${what}: ${LABEL[cur]} and ${LABEL[e.t]}${hint(cur, e.t)}`, e.pos);
    cur = m;
  }
  if (!cur) return es.some((e) => e.t === 'unknown') ? 'text' : 'null';
  if (cur === 'uuid' && es.some((e) => e.t === 'unknown' && !UUID_RE.test((e.lit ?? '').trim()))) return 'text';
  return cur;
}

function hint(a: T, b: T): string {
  const pair = new Set([a, b]);
  if (pair.has('timestamp') && pair.has('number')) return ' (use to_timestamp(seconds) or epoch(ts) to convert)';
  if (pair.has('interval') && pair.has('number')) return " (use x * interval '1 second' or epoch(interval) to convert)";
  if (pair.has('text')) return ' (use CAST(x AS type) to convert)';
  return '';
}

function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 99;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** The closest known name to a misspelled one, for "did you mean" hints. */
export function suggest(name: string, candidates: Iterable<string>): string | undefined {
  const needle = name.toLowerCase();
  let best: string | undefined;
  let bestD = Infinity;
  for (const c of candidates) {
    const d = distance(needle, c.toLowerCase());
    if (d < bestD) {
      bestD = d;
      best = c;
    }
  }
  return best !== undefined && bestD <= Math.max(1, Math.min(3, Math.floor(needle.length / 3))) ? best : undefined;
}

/** `: did you mean x?` or nothing. */
export function didYouMean(name: string, candidates: Iterable<string>): string {
  const s = suggest(name, candidates);
  return s ? ` (did you mean ${s}?)` : '';
}
