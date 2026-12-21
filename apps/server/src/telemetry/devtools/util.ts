import crypto from 'node:crypto';

export type Obj = Record<string, unknown>;

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const obj = (v: unknown): Obj => (isObj(v) ? v : {});
export const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** A trimmed non-empty string (numbers are stringified), clipped to `max` characters. */
export function str(v: unknown, max = 500): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function int(v: unknown): number | null {
  const n = num(v);
  return n === null ? null : Math.trunc(n);
}

export function bool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === 1 || v === '1') return true;
  if (v === 'false' || v === 0 || v === '0') return false;
  return null;
}

/** Nested property lookup: get(o, 'a', 'b') is o.a.b, or undefined. */
export function get(o: unknown, ...path: Array<string | number>): unknown {
  let cur: unknown = o;
  for (const p of path) {
    if (typeof p === 'number') {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[p];
    } else {
      if (!isObj(cur)) return undefined;
      cur = cur[p];
    }
  }
  return cur;
}

/** Epoch ms of an ISO date, epoch seconds or epoch ms (null when absent or invalid). */
export function toMs(v: unknown): number | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    // Seconds until the year 5138, then milliseconds; nanoseconds are scaled down.
    if (v < 1e11) return Math.round(v * 1000);
    if (v < 1e14) return Math.round(v);
    if (v < 1e17) return Math.round(v / 1000);
    return Math.round(v / 1e6);
  }
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return toMs(Number(s));
    // GitLab uses "2024-01-02 03:04:05 UTC" and "2024-01-02 03:04:05 +0100".
    const normalized = s.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?) ?UTC$/, '$1T$2Z').replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?) ?([+-]\d\d):?(\d\d)$/, '$1T$2$3:$4');
    const t = Date.parse(normalized);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export const iso = (ms: number): string => new Date(ms).toISOString();
export const isoOrNull = (d: Date | number | null | undefined): string | null =>
  d === null || d === undefined ? null : typeof d === 'number' ? iso(d) : d.toISOString();
export const msOrNull = (d: Date | null | undefined): number | null => (d ? d.getTime() : null);
export const dateOrNull = (ms: number | null | undefined): Date | null => (ms === null || ms === undefined ? null : new Date(ms));

/** First line of a commit message, clipped. */
export function firstLine(message: unknown, max = 200): string {
  const s = typeof message === 'string' ? message : '';
  const line = s.split(/\r?\n/, 1)[0]!.trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A display name with any e-mail address removed ("Ada <ada@x>" → "Ada"). */
export function authorName(v: unknown): string | null {
  const s = str(v, 200);
  if (!s) return null;
  const cleaned = s.replace(/<[^>]*>/g, '').trim();
  if (cleaned.includes('@') && !cleaned.includes(' ')) return cleaned.split('@')[0] || null;
  return cleaned || null;
}

const globCache = new Map<string, RegExp>();

/** Case-insensitive glob match: `*` matches anything, `?` one character. */
export function globMatch(pattern: string, value: string): boolean {
  let re = globCache.get(pattern);
  if (!re) {
    const body = pattern
      .split('')
      .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
      .join('');
    re = new RegExp(`^${body}$`, 'i');
    if (globCache.size > 1000) globCache.clear();
    globCache.set(pattern, re);
  }
  return re.test(value);
}

const envRuleCache = new Map<string, RegExp | null>();

/** The anchored, case-insensitive regex of an env rule (null when the rule is not a valid regex). */
export function envRuleRegex(match: string): RegExp | null {
  if (envRuleCache.has(match)) return envRuleCache.get(match)!;
  let re: RegExp | null = null;
  try {
    re = new RegExp(`^(?:${match})$`, 'i');
  } catch {
    re = null;
  }
  if (envRuleCache.size > 1000) envRuleCache.clear();
  envRuleCache.set(match, re);
  return re;
}

export function mapEnv(rules: Array<{ match: string; env: string }>, name: string): string | null {
  for (const r of rules) if (envRuleRegex(r.match)?.test(name)) return r.env;
  return null;
}

/** A deterministic hex id from parts (never all zeros, which tracing treats as invalid). */
export function hexId(bytes: number, ...parts: Array<string | number | null | undefined>): string {
  let hex = crypto.createHash('sha256').update(parts.map((p) => String(p ?? '')).join('\u0000')).digest('hex').slice(0, bytes * 2);
  if (/^0+$/.test(hex)) hex = `1${hex.slice(1)}`;
  return hex;
}

/** Linear-interpolated quantile of sorted-or-not values (null when empty). */
export function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export const median = (values: number[]) => quantile(values, 0.5);

export function chunks<T>(list: T[], size = 500): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

export const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export const uniq = <T>(list: T[]): T[] => [...new Set(list)];
