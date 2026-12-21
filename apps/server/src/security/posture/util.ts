// Small helpers shared by the scan pipeline: stable hashing, config diffs and batching.
import { createHash } from 'node:crypto';
import type { PostureDiffEntry } from '../../shared/posture';

/** JSON with object keys sorted, so equal configs hash equally whatever the collection order. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Path-level differences between two configurations (`ingress[1].source`, `tags.env`). Arrays of
 * objects with the same length are compared element by element; other arrays as whole values.
 */
export function diffConfig(before: unknown, after: unknown, limit = 200): PostureDiffEntry[] {
  const out: PostureDiffEntry[] = [];
  const walk = (a: unknown, b: unknown, path: string) => {
    if (out.length >= limit) return;
    if (isPlain(a) && isPlain(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
      for (const k of keys) walk(a[k], b[k], path ? `${path}.${k}` : k);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every(isPlain) && b.every(isPlain)) {
      a.forEach((item, i) => walk(item, b[i], `${path}[${i}]`));
      return;
    }
    if (stableStringify(a) === stableStringify(b)) return;
    if (a === undefined) out.push({ path, op: 'add', after: b });
    else if (b === undefined) out.push({ path, op: 'remove', before: a });
    else out.push({ path, op: 'change', before: a, after: b });
  };
  walk(before ?? {}, after ?? {}, '');
  return out;
}

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export const round1 = (n: number): number => Math.round(n * 10) / 10;

/** The UTC day (YYYY-MM-DD) of a timestamp. */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
