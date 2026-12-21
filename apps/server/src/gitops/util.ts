import crypto from 'node:crypto';
import type { DiffEntry } from './types';

export type PathSeg = string | number;

/** JSON with sorted object keys, so equal values always serialize identically. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? 'null';
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export const hashValue = (value: unknown) => crypto.createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 16);

export const deepEqual = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b);

export const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);

export function clone<T>(v: T): T {
  return v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T);
}

const IDENT_RE = /^[A-Za-z_$][\w$-]*$/;

export function pathToString(path: PathSeg[]): string {
  let out = '';
  for (const seg of path) {
    if (typeof seg === 'number') out += `[${seg}]`;
    else if (IDENT_RE.test(seg)) out += out ? `.${seg}` : seg;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

export function getPath(obj: unknown, path: PathSeg[]): unknown {
  let cur: unknown = obj;
  for (const seg of path) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[seg as string];
  }
  return cur;
}

export function setPath(obj: Record<string, unknown>, path: PathSeg[], value: unknown): void {
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i] as string;
    if (!cur[seg] || typeof cur[seg] !== 'object') cur[seg] = typeof path[i + 1] === 'number' ? [] : {};
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[path[path.length - 1] as string] = value;
}

/** Parses a `pathToString` result back into segments. */
export function parsePath(str: string): PathSeg[] {
  const out: PathSeg[] = [];
  const re = /(?:^|\.)([A-Za-z_$][\w$-]*)|\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]/y;
  let i = 0;
  while (i < str.length) {
    re.lastIndex = i;
    const m = re.exec(str);
    if (!m) return [str];
    if (m[1] !== undefined) out.push(m[1]);
    else if (m[2] !== undefined) out.push(Number(m[2]));
    else out.push(JSON.parse(m[3]!) as string);
    i = re.lastIndex;
  }
  return out;
}

export function pick(obj: Record<string, unknown>, keys: Iterable<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

export interface PathDiff {
  segs: PathSeg[];
  entry: DiffEntry;
}

const isScalarList = (xs: unknown[]) => xs.every((x) => x === null || typeof x !== 'object');

/** Structural diff of two JSON values with path segments; arrays compare by index. */
export function diffPaths(before: unknown, after: unknown, path: PathSeg[] = [], out: PathDiff[] = []): PathDiff[] {
  if (deepEqual(before, after)) return out;
  const push = (segs: PathSeg[], op: DiffEntry['op'], b: unknown, a: unknown) => {
    const entry: DiffEntry = { path: pathToString(segs) || '(root)', op };
    if (b !== undefined) entry.before = b;
    if (a !== undefined) entry.after = a;
    out.push({ segs, entry });
  };
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const k of keys) {
      const b = before[k];
      const a = after[k];
      if (b === undefined && a !== undefined) push([...path, k], 'add', undefined, a);
      else if (a === undefined && b !== undefined) push([...path, k], 'remove', b, undefined);
      else diffPaths(b, a, [...path, k], out);
    }
    return out;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length && after.length) {
    // Lists of scalars read best as a single replacement.
    if (isScalarList(before) && isScalarList(after)) {
      push(path, 'replace', before, after);
      return out;
    }
    const n = Math.max(before.length, after.length);
    for (let i = 0; i < n; i++) {
      if (i >= before.length) push([...path, i], 'add', undefined, after[i]);
      else if (i >= after.length) push([...path, i], 'remove', before[i], undefined);
      else diffPaths(before[i], after[i], [...path, i], out);
    }
    return out;
  }
  push(path, before === undefined ? 'add' : after === undefined ? 'remove' : 'replace', before, after);
  return out;
}

/** Structural diff of two JSON values; arrays compare by index. */
export const diffValues = (before: unknown, after: unknown): DiffEntry[] => diffPaths(before, after).map((d) => d.entry);

/** Removes undefined values (recursively) so documents serialize cleanly. */
export function compact<T>(value: T): T {
  if (Array.isArray(value)) return value.map(compact) as T;
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) if (v !== undefined) out[k] = compact(v);
    return out as T;
  }
  return value;
}

export function slugify(value: string, max = 63): string {
  const s = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return s || 'resource';
}

/** Makes `base` unique within `taken` by appending -2, -3… (and records it). */
export function uniqueName(base: string, taken: Set<string>): string {
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base.slice(0, 58)}-${i}`;
  taken.add(name);
  return name;
}

/**
 * Orders items so that dependencies come first. Cycles are broken in input order
 * (the API rejects real cycles when they matter).
 */
export function topoSort<T>(items: T[], key: (t: T) => string, deps: (t: T) => string[]): T[] {
  const byKey = new Map(items.map((t) => [key(t), t]));
  const state = new Map<string, 1 | 2>();
  const out: T[] = [];
  const visit = (t: T) => {
    const k = key(t);
    if (state.get(k)) return;
    state.set(k, 1);
    for (const d of deps(t)) {
      const dep = byKey.get(d);
      if (dep && !state.get(d)) visit(dep);
    }
    state.set(k, 2);
    out.push(t);
  };
  items.forEach(visit);
  return out;
}

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
