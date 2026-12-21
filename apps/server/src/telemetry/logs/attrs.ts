// Attribute helpers for log processing: path reads and writes over flat ("http.method") or nested
// ({http: {method}}) attribute objects, and the sanitize + size cap applied at intake and before
// storage (Postgres rejects NUL characters and lone UTF-16 surrogates in text and jsonb).
import { getAttribute } from '../../shared/search';

export type Attrs = Record<string, unknown>;

const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

export function isPlainObject(v: unknown): v is Attrs {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Attribute paths may be written with or without a leading "@". */
export const attrPath = (path: string) => (path.startsWith('@') ? path.slice(1) : path);

export function getPath(attrs: Attrs, path: string): unknown {
  return getAttribute(attrs, attrPath(path));
}

/**
 * Sets `a.b.c`, creating nested objects as needed. An existing flat "a.b.c" key is updated in
 * place, and when a parent holds a scalar the value is stored under a flat key instead.
 */
export function setPath(attrs: Attrs, path: string, value: unknown): boolean {
  const p = attrPath(path);
  if (!p || p === '__proto__') return false;
  if (hasOwn(attrs, p)) {
    attrs[p] = value;
    return true;
  }
  const parts = p.split('.');
  if (parts.some((s) => s === '' || s === '__proto__')) {
    if (parts.includes('__proto__')) return false;
    attrs[p] = value;
    return true;
  }
  let obj = attrs;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i]!;
    const next = hasOwn(obj, key) ? obj[key] : undefined;
    if (next === undefined || next === null) {
      const created: Attrs = {};
      obj[key] = created;
      obj = created;
    } else if (isPlainObject(next)) {
      obj = next;
    } else {
      obj[parts.slice(i).join('.')] = value;
      return true;
    }
  }
  obj[parts[parts.length - 1]!] = value;
  return true;
}

/** Removes a path (flat, nested or mixed); empty parent objects are removed too. */
export function deletePath(attrs: Attrs, path: string): boolean {
  const p = attrPath(path);
  if (hasOwn(attrs, p)) {
    delete attrs[p];
    return true;
  }
  for (let i = p.indexOf('.'); i >= 0; i = p.indexOf('.', i + 1)) {
    const head = p.slice(0, i);
    const child = hasOwn(attrs, head) ? attrs[head] : undefined;
    if (isPlainObject(child) && deletePath(child, p.slice(i + 1))) {
      if (Object.keys(child).length === 0) delete attrs[head];
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------------------------------- strings

const SUSPECT = /[\u0000\uD800-\uDFFF]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Removes NUL characters and replaces lone surrogates (both rejected by Postgres). */
export function cleanString(s: string): string {
  if (!SUSPECT.test(s)) return s;
  return s.replace(/\u0000/g, '').replace(LONE_SURROGATE, '\uFFFD');
}

/** Cuts a string to at most `max` UTF-16 units without splitting a surrogate pair. */
export function truncateString(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return s.slice(0, end);
}

/** Trimmed, cleaned, length-capped string, or null when empty or not a scalar. */
export function cleanName(v: unknown, max = 255): string | null {
  if (v === null || v === undefined) return null;
  let s: string;
  if (typeof v === 'string') s = v;
  else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') s = String(v);
  else return null;
  s = cleanString(truncateString(s.trim(), max)).trim();
  return s ? s : null;
}

/** A scalar (or JSON for objects) as a string. */
export function stringify(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString();
  try {
    return JSON.stringify(v) ?? '';
  } catch {
    return String(v);
  }
}

// ------------------------------------------------------------------------------------- size cap

const MAX_DEPTH = 16;
const MAX_ARRAY = 1000;
const MAX_STRING = 16 * 1024;
const MAX_KEY = 256;

/**
 * Deep-copies attributes into plain JSON: strings cleaned (and cut at 16 KB), non-finite numbers
 * to null, bigints to strings, dates to ISO strings; nesting beyond 16 levels, arrays beyond 1000
 * items and values that no longer fit in `maxSize` characters of JSON are dropped (smaller keys
 * that still fit are kept). `truncated` reports any loss.
 */
export function capAttributes(input: unknown, maxSize: number): { value: Attrs; truncated: boolean } {
  let budget = maxSize;
  let truncated = false;
  const DROP = Symbol('drop');

  const take = (size: number): boolean => {
    if (budget - size < 0) {
      truncated = true;
      return false;
    }
    budget -= size;
    return true;
  };

  const walk = (v: unknown, depth: number): unknown => {
    switch (typeof v) {
      case 'string': {
        let s = v;
        if (s.length > MAX_STRING) {
          s = truncateString(s, MAX_STRING);
          truncated = true;
        }
        s = cleanString(s);
        return take(s.length + 2) ? s : DROP;
      }
      case 'number':
        return take(8) ? (Number.isFinite(v) ? v : null) : DROP;
      case 'boolean':
        return take(5) ? v : DROP;
      case 'bigint':
        return take(22) ? String(v) : DROP;
      case 'undefined':
      case 'function':
      case 'symbol':
        return DROP;
      default:
        break;
    }
    if (v === null) return take(4) ? null : DROP;
    if (v instanceof Date) return take(26) ? (Number.isNaN(v.getTime()) ? null : v.toISOString()) : DROP;
    if (ArrayBuffer.isView(v)) return take(24) ? `[binary ${v.byteLength} bytes]` : DROP;
    if (depth >= MAX_DEPTH) {
      truncated = true;
      return DROP;
    }
    if (!take(2)) return DROP;
    if (Array.isArray(v) || v instanceof Set) {
      const arr: unknown[] = Array.isArray(v) ? v : [...v];
      const out: unknown[] = [];
      for (let i = 0; i < arr.length; i++) {
        if (i >= MAX_ARRAY) {
          truncated = true;
          break;
        }
        const item = walk(arr[i], depth + 1);
        if (item === DROP) {
          if (budget <= 0) break;
          continue;
        }
        budget -= 1;
        out.push(item);
      }
      return out;
    }
    const entries: Array<readonly [string, unknown]> =
      v instanceof Map ? [...v.entries()].map(([k, x]) => [String(k), x] as const) : Object.entries(v as Attrs);
    const out: Attrs = {};
    for (const [rawKey, child] of entries) {
      const key = cleanString(truncateString(rawKey, MAX_KEY));
      if (key === '__proto__') continue;
      if (!take(key.length + 4)) continue;
      const value = walk(child, depth + 1);
      if (value === DROP) {
        budget += key.length + 4;
        continue;
      }
      out[key] = value;
    }
    return out;
  };

  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value: {}, truncated: false };
  const value = walk(input, 0);
  return { value: value === DROP ? {} : (value as Attrs), truncated };
}

/** Tags as a clean string map (at most `maxTags` keys). */
export function cleanTags(input: unknown, maxTags: number): { value: Record<string, string>; truncated: boolean } {
  const out: Record<string, string> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { value: out, truncated: false };
  let n = 0;
  let truncated = false;
  for (const [rawKey, raw] of Object.entries(input as Attrs)) {
    const key = cleanName(rawKey, 200);
    if (!key || key === '__proto__') continue;
    if (n >= maxTags) {
      truncated = true;
      break;
    }
    const value = raw === null || raw === undefined ? '' : cleanString(truncateString(stringify(raw), 1000));
    out[key] = value;
    n++;
  }
  return { value: out, truncated };
}
