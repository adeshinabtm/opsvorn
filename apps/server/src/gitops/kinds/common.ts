import { IANAZone } from 'luxon';
import { z } from 'zod';
import type { KindContext } from '../registry';
import type { PathSeg } from '../util';

/** The mask Opsvorn's API shows instead of stored secrets; sending it back keeps the stored value. */
export const MASK = '••••••••';

export const zDisplay = z.string().trim().min(1).max(200);
export const zRef = z.string().trim().min(1).max(300);
export const zIso = z.iso.datetime({ offset: true });
export const zTz = z.string().refine((tz) => IANAZone.isValidZone(tz), 'Unknown time zone');

export const ids = (k: KindContext, kind: string, refs: string[] | undefined) => (refs ?? []).map((r) => k.refs.idOf(kind, r));
export const names = (k: KindContext, kind: string, list: string[] | null | undefined) => (list ?? []).map((id) => k.refs.nameOf(kind, id));
export const refId = (k: KindContext, kind: string, ref: string | null | undefined) => (ref ? k.refs.idOf(kind, ref) : null);
export const refName = (k: KindContext, kind: string, id: string | null | undefined) => (id ? k.refs.nameOf(kind, id) : null);

export const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

/** Shallow copy without the listed keys and without undefined values. */
export function omit<T extends Record<string, unknown>>(o: T, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([k, v]) => !keys.includes(k) && v !== undefined));
}

/** Paths of secret-like header values in a headers map. */
export const SECRET_HEADER = /authorization|cookie|token|secret|key|password/i;
export function headerSecretPaths(headers: unknown, base: PathSeg[]): PathSeg[][] {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return [];
  return Object.keys(headers)
    .filter((h) => SECRET_HEADER.test(h))
    .map((h) => [...base, h]);
}

export async function memo<T>(k: KindContext, key: string, fn: () => Promise<T>): Promise<T> {
  if (k.cache.has(key)) return k.cache.get(key) as T;
  const v = await fn();
  k.cache.set(key, v);
  return v;
}
