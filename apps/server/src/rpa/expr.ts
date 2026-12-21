// Evaluates RPA expressions (parsed by shared/rpa-expr) against a bot's variables. Pure and bounded:
// no access to prototypes, globals or the host; every node and function call counts towards a budget,
// and regular expressions run in a sandboxed worker with a timeout.
import { createHash, randomUUID } from 'node:crypto';
import { JSONPath } from 'jsonpath-plus';
import { DateTime } from 'luxon';
import { BLOCKED_PROPS, EXPR_LIMITS, ExprError, parseExpression, parseTemplate, type ExprNode } from '../shared/rpa-expr';
import { regex } from './regex-sandbox';
import { totp } from './secrets';

export interface EvalEnv {
  /** Current time in ms (injectable for tests). */
  now(): number;
  /** Called with every secret value an expression reads (vault fields, TOTP codes) so it can be masked. */
  onSecret?(value: string): void;
}

export const defaultEnv: EvalEnv = { now: () => Date.now() };

export interface VaultEntryData {
  type: string;
  fields: Record<string, string>;
}

/** The `vault` variable: entries resolve lazily, and reading one that is not available is an error. */
export class VaultScope {
  readonly #entries: Map<string, VaultEntryData>;
  readonly #env: EvalEnv;
  readonly #used = new Set<string>();
  constructor(entries: Record<string, VaultEntryData>, env: EvalEnv) {
    this.#entries = new Map(Object.entries(entries));
    this.#env = env;
  }
  get(name: string, pos: number): VaultEntryScope {
    const entry = this.#entries.get(name);
    if (!entry) throw new ExprError(`Vault entry "${name}" does not exist or this bot may not use it`, pos);
    this.#used.add(name);
    return new VaultEntryScope(name, entry, this.#env);
  }
  get used(): string[] {
    return [...this.#used];
  }
  toJSON(): string {
    return '[vault]';
  }
}

export class VaultEntryScope {
  readonly #name: string;
  readonly #entry: VaultEntryData;
  readonly #env: EvalEnv;
  constructor(name: string, entry: VaultEntryData, env: EvalEnv) {
    this.#name = name;
    this.#entry = entry;
    this.#env = env;
  }
  get(field: string, pos: number): string {
    const totpSecret = this.#entry.type === 'totp' ? this.#entry.fields.secret : this.#entry.fields.totp;
    if (field === 'code' && totpSecret) {
      const code = totp(totpSecret, this.#env.now());
      this.#env.onSecret?.(code);
      return code;
    }
    const value = this.#entry.fields[field];
    if (value === undefined) {
      const known = [...Object.keys(this.#entry.fields), ...(totpSecret ? ['code'] : [])];
      throw new ExprError(`Vault entry "${this.#name}" has no field "${field}" (it has ${known.join(', ')})`, pos);
    }
    this.#env.onSecret?.(value);
    return value;
  }
  toJSON(): string {
    return `[vault entry ${this.#name}]`;
  }
}

export type Scope = Record<string, unknown>;

// ------------------------------------------------------------------ conversions

export function isDateLike(v: unknown): boolean {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v);
}

/** Parses numbers written by humans: "$1,234.50", "1.234,50 €", "(12.00)", "15%". NaN when not a number. */
export function parseHumanNumber(text: string): number {
  let s = text.trim();
  if (!s) return Number.NaN;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[\s\u00a0\u202f']/g, '').replace(/[^\d.,+\-eE]/g, '');
  if (/^[+-]/.test(s)) {
    if (s[0] === '-') negative = !negative;
    s = s.slice(1);
  }
  if (!s || !/\d/.test(s)) return Number.NaN;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    const commas = s.split(',').length - 1;
    const decimals = s.length - lastComma - 1;
    s = commas === 1 && decimals !== 3 ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if ((s.match(/\./g) ?? []).length > 1) {
    s = s.replace(/\./g, '');
  }
  if (!/^\d*\.?\d+(e[+-]?\d+)?$|^\d+\.?$/i.test(s)) return Number.NaN;
  const n = Number(s);
  return negative ? -n : n;
}

export function toText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (v instanceof VaultScope || v instanceof VaultEntryScope) return String(v.toJSON());
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return String(v);
  }
}

export function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  return Boolean(v);
}

function typeOf(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'list';
  if (typeof v === 'string') return 'text';
  if (typeof v === 'number' || typeof v === 'boolean') return typeof v;
  return 'object';
}

function num(v: unknown, pos: number, what = 'value'): number {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new ExprError(`The ${what} is not a finite number`, pos);
    return v;
  }
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const n = parseHumanNumber(v);
    if (!Number.isNaN(n)) return n;
  }
  throw new ExprError(`Cannot use ${describe(v)} as a number`, pos);
}

function describe(v: unknown): string {
  if (typeof v === 'string') return `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"`;
  return typeOf(v) === 'list' ? 'a list' : typeOf(v) === 'object' ? 'an object' : String(v);
}

function list(v: unknown, pos: number, fn: string): unknown[] {
  if (Array.isArray(v)) return v;
  if (v === null || v === undefined) return [];
  throw new ExprError(`${fn}() expects a list, not ${describe(v)}`, pos);
}

function text(v: unknown): string {
  return toText(v);
}

function obj(v: unknown, pos: number, fn: string): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (v === null || v === undefined) return {};
  throw new ExprError(`${fn}() expects an object, not ${describe(v)}`, pos);
}

function checkString(s: string, pos: number): string {
  if (s.length > EXPR_LIMITS.maxStringLength) throw new ExprError(`Text is longer than ${EXPR_LIMITS.maxStringLength} characters`, pos);
  return s;
}

function checkList<T>(l: T[], pos: number): T[] {
  if (l.length > EXPR_LIMITS.maxListLength) throw new ExprError(`Lists are limited to ${EXPR_LIMITS.maxListLength} items`, pos);
  return l;
}

function stable(v: unknown): string {
  if (v === null || v === undefined || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
    .join(',')}}`;
}

export function looseEquals(a: unknown, b: unknown): boolean {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a === 'number' && typeof b === 'string') return b.trim() !== '' && Number(b) === a;
  if (typeof b === 'number' && typeof a === 'string') return a.trim() !== '' && Number(a) === b;
  if (typeof a === 'object' || typeof b === 'object') return stable(a) === stable(b);
  return false;
}

function compare(a: unknown, b: unknown, pos: number): number {
  if (a === null || a === undefined || b === null || b === undefined) return Number.NaN;
  if (typeof a === 'number' || typeof b === 'number' || typeof a === 'boolean' || typeof b === 'boolean') {
    const x = num(a, pos);
    const y = num(b, pos);
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    if (isDateLike(a) && isDateLike(b)) {
      const x = toDate(a, pos).toMillis();
      const y = toDate(b, pos).toMillis();
      return x < y ? -1 : x > y ? 1 : 0;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  }
  throw new ExprError(`Cannot compare ${describe(a)} with ${describe(b)}`, pos);
}

// ------------------------------------------------------------------ dates

function zone(tz: unknown, pos: number): string {
  const z = tz === undefined || tz === null || tz === '' ? 'UTC' : String(tz);
  if (!DateTime.local().setZone(z).isValid) throw new ExprError(`Unknown timezone "${z}"`, pos);
  return z;
}

export function toDate(v: unknown, pos: number): DateTime {
  let dt: DateTime;
  if (typeof v === 'number') dt = DateTime.fromMillis(v, { zone: 'utc' });
  else if (v instanceof Date) dt = DateTime.fromJSDate(v, { zone: 'utc' });
  else if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    dt = DateTime.fromISO(s, { zone: 'utc', setZone: true });
    if (!dt.isValid) dt = DateTime.fromSQL(s, { zone: 'utc' });
    if (!dt.isValid) dt = DateTime.fromRFC2822(s, { zone: 'utc' });
    if (!dt.isValid && /^\d{10,13}$/.test(s)) dt = DateTime.fromMillis(s.length === 10 ? Number(s) * 1000 : Number(s), { zone: 'utc' });
  } else throw new ExprError(`Expected a date, not ${describe(v)}`, pos);
  if (!dt.isValid) throw new ExprError(`${describe(v)} is not a date`, pos);
  return dt;
}

const iso = (dt: DateTime): string => dt.toUTC().toISO({ suppressMilliseconds: true })!;

// ------------------------------------------------------------------ functions

type Fn = (args: unknown[], pos: number, env: EvalEnv, count: (n: number) => void) => unknown;

function pick(item: unknown, field: unknown): unknown {
  if (field === undefined || field === null || field === '') return item;
  return getPath(item, String(field));
}

export function getPath(value: unknown, path: string): unknown {
  let cur = value;
  for (const part of path.split('.').filter(Boolean)) {
    if (BLOCKED_PROPS.has(part)) return null;
    if (cur === null || cur === undefined) return null;
    if (Array.isArray(cur)) cur = /^\d+$/.test(part) ? cur[Number(part)] : null;
    else if (typeof cur === 'object') cur = Object.hasOwn(cur, part) ? (cur as Record<string, unknown>)[part] : null;
    else return null;
  }
  return cur ?? null;
}

const FUNCS: Record<string, Fn> = {
  upper: ([s]) => text(s).toUpperCase(),
  lower: ([s]) => text(s).toLowerCase(),
  trim: ([s]) => text(s).trim(),
  capitalize: ([s]) => {
    const t = text(s);
    return t.charAt(0).toUpperCase() + t.slice(1);
  },
  len: ([v]) => (Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : text(v).length),
  substr: ([s, start, length], pos) => {
    const t = text(s);
    const a = num(start, pos);
    return length === undefined ? t.slice(a) : t.slice(a, a + num(length, pos));
  },
  slice: ([v, start, end], pos) => {
    const a = num(start, pos);
    const b = end === undefined || end === null ? undefined : num(end, pos);
    return Array.isArray(v) ? v.slice(a, b) : text(v).slice(a, b);
  },
  replace: ([s, find, by], pos) => checkString(text(s).split(text(find)).join(text(by)), pos),
  replaceRegex: ([s, pattern, by, flags], pos) => checkString(regex.replace(text(pattern), text(flags ?? ''), text(s), text(by)), pos),
  split: ([s, sep], pos) => checkList(text(s).split(text(sep)), pos),
  join: ([l, sep], pos) => checkString(list(l, pos, 'join').map(text).join(sep === undefined ? ', ' : text(sep)), pos),
  contains: ([hay, needle]) => (Array.isArray(hay) ? hay.some((x) => looseEquals(x, needle)) : text(hay).includes(text(needle))),
  startsWith: ([s, p]) => text(s).startsWith(text(p)),
  endsWith: ([s, p]) => text(s).endsWith(text(p)),
  padStart: ([s, n, c], pos) => text(s).padStart(Math.min(num(n, pos), 10_000), c === undefined ? ' ' : text(c)),
  padEnd: ([s, n, c], pos) => text(s).padEnd(Math.min(num(n, pos), 10_000), c === undefined ? ' ' : text(c)),
  matches: ([s, p, flags]) => regex.test(text(p), text(flags ?? ''), text(s)),
  regexGet: ([s, p, group, flags]) => regex.get(text(p), text(flags ?? ''), text(s), (group ?? null) as number | string | null),
  regexAll: ([s, p, group, flags]) => regex.all(text(p), text(flags ?? ''), text(s), (group ?? null) as number | string | null),
  string: ([v]) => text(v),
  urlEncode: ([s]) => encodeURIComponent(text(s)),
  urlDecode: ([s], pos) => {
    try {
      return decodeURIComponent(text(s));
    } catch {
      throw new ExprError('urlDecode(): malformed percent-encoding', pos);
    }
  },
  base64: ([s]) => Buffer.from(text(s), 'utf8').toString('base64'),
  unbase64: ([s]) => Buffer.from(text(s), 'base64').toString('utf8'),
  number: ([v], pos) => {
    if (v === null || v === undefined || (typeof v === 'string' && !v.trim())) return null;
    return num(v, pos);
  },
  int: ([v], pos) => (v === null || v === undefined || v === '' ? null : Math.trunc(num(v, pos))),
  round: ([v, d], pos) => {
    const digits = d === undefined ? 0 : Math.max(0, Math.min(10, num(d, pos)));
    const f = 10 ** digits;
    return Math.round((num(v, pos) + Number.EPSILON) * f) / f;
  },
  floor: ([v], pos) => Math.floor(num(v, pos)),
  ceil: ([v], pos) => Math.ceil(num(v, pos)),
  abs: ([v], pos) => Math.abs(num(v, pos)),
  min: (args, pos) => {
    const xs = (args.length === 1 && Array.isArray(args[0]) ? args[0] : args).map((x) => num(x, pos));
    return xs.length ? Math.min(...xs) : null;
  },
  max: (args, pos) => {
    const xs = (args.length === 1 && Array.isArray(args[0]) ? args[0] : args).map((x) => num(x, pos));
    return xs.length ? Math.max(...xs) : null;
  },
  sum: ([l, field], pos, _env, count) => {
    const xs = list(l, pos, 'sum');
    count(xs.length);
    return xs.reduce<number>((acc, x) => acc + num(pick(x, field), pos), 0);
  },
  avg: ([l, field], pos, _env, count) => {
    const xs = list(l, pos, 'avg');
    count(xs.length);
    return xs.length ? xs.reduce<number>((acc, x) => acc + num(pick(x, field), pos), 0) / xs.length : null;
  },
  toFixed: ([v, d], pos) => num(v, pos).toFixed(Math.max(0, Math.min(10, num(d, pos)))),
  formatNumber: ([v, d], pos) => {
    const digits = d === undefined ? undefined : Math.max(0, Math.min(10, num(d, pos)));
    return num(v, pos).toLocaleString('en-US', digits === undefined ? { maximumFractionDigits: 10 } : { minimumFractionDigits: digits, maximumFractionDigits: digits });
  },
  random: ([a, b], pos) => {
    const lo = Math.ceil(num(a, pos));
    const hi = Math.floor(num(b, pos));
    return lo + Math.floor(Math.random() * (hi - lo + 1));
  },
  count: ([l], pos) => list(l, pos, 'count').length,
  first: ([l], pos) => list(l, pos, 'first')[0] ?? null,
  last: ([l], pos) => list(l, pos, 'last').at(-1) ?? null,
  at: ([l, i], pos) => list(l, pos, 'at').at(num(i, pos)) ?? null,
  pluck: ([l, field], pos, _env, count) => {
    const xs = list(l, pos, 'pluck');
    count(xs.length);
    return xs.map((x) => pick(x, field));
  },
  where: ([l, field, value], pos, _env, count) => {
    const xs = list(l, pos, 'where');
    count(xs.length);
    return xs.filter((x) => looseEquals(pick(x, field), value));
  },
  whereNot: ([l, field, value], pos, _env, count) => {
    const xs = list(l, pos, 'whereNot');
    count(xs.length);
    return xs.filter((x) => !looseEquals(pick(x, field), value));
  },
  sortBy: ([l, field, dir], pos, _env, count) => {
    const xs = [...list(l, pos, 'sortBy')];
    count(xs.length * Math.max(1, Math.ceil(Math.log2(xs.length + 1))));
    const sign = text(dir ?? 'asc').toLowerCase() === 'desc' ? -1 : 1;
    return xs.sort((a, b) => {
      const x = pick(a, field);
      const y = pick(b, field);
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      const c = compare(x, y, pos);
      return Number.isNaN(c) ? 0 : c * sign;
    });
  },
  unique: ([l], pos, _env, count) => {
    const xs = list(l, pos, 'unique');
    count(xs.length);
    const seen = new Set<string>();
    return xs.filter((x) => {
      const k = stable(x);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  },
  reverse: ([l], pos) => [...list(l, pos, 'reverse')].reverse(),
  range: ([a, b, s], pos, _env, count) => {
    const start = num(a, pos);
    const end = num(b, pos);
    const step = s === undefined ? 1 : num(s, pos);
    if (step === 0) throw new ExprError('range(): step cannot be 0', pos);
    const n = Math.max(0, Math.ceil((end - start) / step));
    if (n > EXPR_LIMITS.maxListLength) throw new ExprError(`range() is limited to ${EXPR_LIMITS.maxListLength} numbers`, pos);
    count(n);
    return Array.from({ length: n }, (_, i) => start + i * step);
  },
  flatten: ([l], pos, _env, count) => {
    const xs = list(l, pos, 'flatten');
    count(xs.length);
    return checkList(xs.flatMap((x) => (Array.isArray(x) ? x : [x])), pos);
  },
  compact: ([l], pos) => list(l, pos, 'compact').filter((x) => x !== null && x !== undefined && x !== '' && x !== false),
  indexOf: ([hay, needle]) => (Array.isArray(hay) ? hay.findIndex((x) => looseEquals(x, needle)) : text(hay).indexOf(text(needle))),
  difference: ([a, b], pos, _env, count) => {
    const xs = list(a, pos, 'difference');
    const ys = new Set(list(b, pos, 'difference').map(stable));
    count(xs.length + ys.size);
    return xs.filter((x) => !ys.has(stable(x)));
  },
  intersect: ([a, b], pos, _env, count) => {
    const xs = list(a, pos, 'intersect');
    const ys = new Set(list(b, pos, 'intersect').map(stable));
    count(xs.length + ys.size);
    return xs.filter((x) => ys.has(stable(x)));
  },
  keys: ([o], pos) => Object.keys(obj(o, pos, 'keys')),
  values: ([o], pos) => Object.values(obj(o, pos, 'values')),
  merge: (args, pos) => {
    const out: Record<string, unknown> = {};
    for (const a of args) for (const [k, v] of Object.entries(obj(a, pos, 'merge'))) if (!BLOCKED_PROPS.has(k)) out[k] = v;
    return out;
  },
  append: ([l, item], pos) => checkList([...list(l, pos, 'append'), item], pos),
  now: (_a, _pos, env) => iso(DateTime.fromMillis(env.now(), { zone: 'utc' })),
  today: ([tz], pos, env) => DateTime.fromMillis(env.now(), { zone: zone(tz, pos) }).toFormat('yyyy-LL-dd'),
  date: ([v], pos) => iso(toDate(v, pos)),
  parseDate: ([s, format, tz], pos) => {
    const dt = DateTime.fromFormat(text(s).trim(), text(format), { zone: zone(tz, pos) });
    if (!dt.isValid) throw new ExprError(`parseDate(): "${text(s)}" does not match the format "${text(format)}"`, pos);
    return iso(dt);
  },
  formatDate: ([d, format, tz], pos) => toDate(d, pos).setZone(zone(tz, pos)).toFormat(text(format)),
  addDays: ([d, n], pos) => iso(toDate(d, pos).plus({ days: num(n, pos) })),
  addHours: ([d, n], pos) => iso(toDate(d, pos).plus({ hours: num(n, pos) })),
  addMinutes: ([d, n], pos) => iso(toDate(d, pos).plus({ minutes: num(n, pos) })),
  addMonths: ([d, n], pos) => iso(toDate(d, pos).plus({ months: num(n, pos) })),
  diffDays: ([a, b], pos) => toDate(a, pos).diff(toDate(b, pos), 'days').days,
  diffMinutes: ([a, b], pos) => toDate(a, pos).diff(toDate(b, pos), 'minutes').minutes,
  startOfDay: ([d, tz], pos) => iso(toDate(d, pos).setZone(zone(tz, pos)).startOf('day')),
  startOfMonth: ([d, tz], pos) => iso(toDate(d, pos).setZone(zone(tz, pos)).startOf('month')),
  endOfMonth: ([d, tz], pos) => iso(toDate(d, pos).setZone(zone(tz, pos)).endOf('month')),
  weekday: ([d, tz], pos) => toDate(d, pos).setZone(zone(tz, pos)).weekday,
  toMillis: ([d], pos) => toDate(d, pos).toMillis(),
  json: ([s], pos) => {
    if (typeof s !== 'string') return s ?? null;
    try {
      return JSON.parse(s) as unknown;
    } catch (err) {
      throw new ExprError(`json(): ${(err as Error).message}`, pos);
    }
  },
  toJson: ([v], pos) => checkString(JSON.stringify(v ?? null), pos),
  jsonPath: ([v, path], pos, _env, count) => runJsonPath(v, text(path), pos, count),
  get: ([o, path, fallback]) => {
    const v = getPath(o, text(path));
    return v === null || v === undefined ? (fallback ?? null) : v;
  },
  default: ([v, fallback]) => (v === null || v === undefined || v === '' ? fallback : v),
  coalesce: (args) => args.find((v) => v !== null && v !== undefined && v !== '') ?? null,
  isEmpty: ([v]) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0),
  type: ([v]) => typeOf(v),
  bool: ([v]) => (typeof v === 'string' ? !['', 'false', '0', 'no', 'off'].includes(v.trim().toLowerCase()) : truthy(v)),
  uuid: () => randomUUID(),
  sha256: ([s]) => createHash('sha256').update(text(s)).digest('hex'),
  totp: ([s], pos, env) => {
    try {
      const code = totp(text(s), env.now());
      env.onSecret?.(code);
      return code;
    } catch (err) {
      throw new ExprError(`totp(): ${(err as Error).message}`, pos);
    }
  },
};

export function runJsonPath(value: unknown, path: string, pos = 0, count: (n: number) => void = () => {}): unknown[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        throw new ExprError('jsonPath(): the input is text, not JSON', pos);
      }
    } else return [];
  }
  if (path.length > 1000) throw new ExprError('jsonPath(): the path is too long', pos);
  try {
    const out = JSONPath({ path: path.trim().startsWith('$') ? path : `$.${path}`, json: value as object, wrap: true, eval: 'safe' }) as unknown[];
    count(out.length);
    return checkList(out, pos);
  } catch (err) {
    if (err instanceof ExprError) throw err;
    throw new ExprError(`jsonPath(): ${(err as Error).message}`, pos);
  }
}

// ------------------------------------------------------------------ evaluation

export function evaluate(node: ExprNode, scope: Scope, env: EvalEnv = defaultEnv): unknown {
  let ops = 0;
  const count = (n: number) => {
    ops += n;
    if (ops > EXPR_LIMITS.maxOps) throw new ExprError('The expression does too much work', node.pos);
  };
  const ev = (n: ExprNode): unknown => {
    count(1);
    switch (n.k) {
      case 'lit':
        return n.v;
      case 'id':
        return Object.hasOwn(scope, n.name) ? (scope[n.name] ?? null) : null;
      case 'mem':
        return member(ev(n.obj), n.prop, n.pos);
      case 'idx': {
        const o = ev(n.obj);
        const i = ev(n.index);
        if (typeof i === 'number') {
          if (Array.isArray(o)) return o[i] ?? null;
          if (typeof o === 'string') return o[i] ?? null;
          return member(o, String(i), n.pos);
        }
        return member(o, text(i), n.pos);
      }
      case 'call': {
        if (n.fn === 'if') return truthy(ev(n.args[0]!)) ? ev(n.args[1]!) : ev(n.args[2]!);
        const fn = FUNCS[n.fn];
        if (!fn) throw new ExprError(`Unknown function ${n.fn}()`, n.pos);
        const args = n.args.map(ev);
        try {
          const out = fn(args, n.pos, env, count);
          if (typeof out === 'string') checkString(out, n.pos);
          return out;
        } catch (err) {
          if (err instanceof ExprError) throw err;
          throw new ExprError(`${n.fn}(): ${(err as Error).message}`, n.pos);
        }
      }
      case 'un': {
        const x = ev(n.x);
        if (n.op === '!') return !truthy(x);
        return n.op === '-' ? -num(x, n.pos) : num(x, n.pos);
      }
      case 'bin':
        return binary(n.op, n.a, n.b, n.pos);
      case 'cond':
        return truthy(ev(n.c)) ? ev(n.a) : ev(n.b);
      case 'arr':
        return checkList(n.items.map(ev), n.pos);
      case 'obj': {
        const out: Record<string, unknown> = {};
        for (const [k, v] of n.entries) {
          if (BLOCKED_PROPS.has(k)) throw new ExprError(`"${k}" cannot be used as a key`, n.pos);
          out[k] = ev(v);
        }
        return out;
      }
    }
  };
  const binary = (op: string, an: ExprNode, bn: ExprNode, pos: number): unknown => {
    if (op === '&&') {
      const a = ev(an);
      return truthy(a) ? ev(bn) : a;
    }
    if (op === '||') {
      const a = ev(an);
      return truthy(a) ? a : ev(bn);
    }
    if (op === '??') {
      const a = ev(an);
      return a === null || a === undefined ? ev(bn) : a;
    }
    const a = ev(an);
    const b = ev(bn);
    switch (op) {
      case '+': {
        if (Array.isArray(a) && Array.isArray(b)) return checkList([...a, ...b], pos);
        const numeric = (v: unknown) => typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined;
        if (numeric(a) && numeric(b)) return num(a, pos) + num(b, pos);
        return checkString(text(a) + text(b), pos);
      }
      case '-':
        return num(a, pos) - num(b, pos);
      case '*':
        return num(a, pos) * num(b, pos);
      case '/': {
        const d = num(b, pos);
        if (d === 0) throw new ExprError('Division by zero', pos);
        return num(a, pos) / d;
      }
      case '%': {
        const d = num(b, pos);
        if (d === 0) throw new ExprError('Division by zero', pos);
        return num(a, pos) % d;
      }
      case '==':
        return looseEquals(a, b);
      case '!=':
        return !looseEquals(a, b);
      case '<':
        return compare(a, b, pos) < 0;
      case '<=':
        return compare(a, b, pos) <= 0;
      case '>':
        return compare(a, b, pos) > 0;
      case '>=':
        return compare(a, b, pos) >= 0;
      default:
        throw new ExprError(`Unknown operator ${op}`, pos);
    }
  };
  return ev(node);
}

function member(o: unknown, prop: string, pos: number): unknown {
  if (BLOCKED_PROPS.has(prop)) throw new ExprError(`"${prop}" cannot be accessed`, pos);
  if (o instanceof VaultScope) return o.get(prop, pos);
  if (o instanceof VaultEntryScope) return o.get(prop, pos);
  if (o === null || o === undefined) return null;
  if (typeof o === 'string') return prop === 'length' ? o.length : null;
  if (Array.isArray(o)) {
    if (prop === 'length') return o.length;
    return /^\d+$/.test(prop) ? (o[Number(prop)] ?? null) : null;
  }
  if (typeof o === 'object') return Object.hasOwn(o, prop) ? ((o as Record<string, unknown>)[prop] ?? null) : null;
  return null;
}

/** Evaluates expression text. */
export function evalExpression(src: string, scope: Scope, env: EvalEnv = defaultEnv): unknown {
  return evaluate(parseExpression(src), scope, env);
}

/**
 * Renders text with {{ placeholders }}. A field that is exactly one placeholder keeps the value's
 * type (a list stays a list); otherwise values are converted to text.
 */
export function renderTemplate(src: string, scope: Scope, env: EvalEnv = defaultEnv): unknown {
  if (!src.includes('{{')) return src;
  const parts = parseTemplate(src);
  const only = parts[0];
  if (parts.length === 1 && only && 'expr' in only) return evaluate(only.expr, scope, env);
  let out = '';
  for (const part of parts) {
    out += 'text' in part ? part.text : text(evaluate(part.expr, scope, env));
    if (out.length > EXPR_LIMITS.maxStringLength) throw new ExprError(`Text is longer than ${EXPR_LIMITS.maxStringLength} characters`, 0);
  }
  return out;
}

export function renderText(src: unknown, scope: Scope, env: EvalEnv = defaultEnv): string {
  if (src === undefined || src === null) return '';
  return text(typeof src === 'string' ? renderTemplate(src, scope, env) : src);
}

/** A readable error for an expression failure inside a field. */
export function exprMessage(err: unknown, field?: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  return field ? `${field}: ${msg}` : msg;
}
