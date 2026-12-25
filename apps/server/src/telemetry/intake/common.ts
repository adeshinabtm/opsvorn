// Helpers shared by the intake decoders: attribute values, resource mapping, tags and ids.
import type { LogStatus } from '../types';

export type AttrValue = string | number | boolean | null | AttrValue[] | { [key: string]: AttrValue };
export type Attrs = Record<string, AttrValue>;

/** A tag value from an attribute (objects and arrays as JSON). */
export function stringifyAttr(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const str = (v: unknown): string | undefined => {
  if (v === null || v === undefined) return undefined;
  const s = stringifyAttr(v).trim();
  return s ? s : undefined;
};

/** Resource attributes mapped to Opsvorn's first-class fields; everything else stays in `rest`. */
export interface ResourceInfo {
  service?: string;
  host?: string;
  env?: string;
  version?: string;
  rest: Attrs;
}

const HOST_KEYS = ['host.name', 'host.id', 'k8s.node.name'];
const ENV_KEYS = ['deployment.environment.name', 'deployment.environment'];

export function mapResource(attrs: Attrs): ResourceInfo {
  const rest: Attrs = { ...attrs };
  const take = (keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = str(attrs[k]);
      if (v !== undefined) {
        delete rest[k];
        return v;
      }
    }
    return undefined;
  };
  return {
    service: take(['service.name']),
    host: take(HOST_KEYS),
    env: take(ENV_KEYS),
    version: take(['service.version']),
    rest,
  };
}

/** Adds attributes as string tags. */
export function addTags(into: Record<string, string>, attrs: Record<string, unknown>): Record<string, string> {
  for (const [k, v] of Object.entries(attrs)) if (k) into[k] = stringifyAttr(v);
  return into;
}

/** "k:v" (Datadog/StatsD style) → {k: v}; a valueless "foo" → {foo: ""}. */
export function parseTagList(tags: unknown, into: Record<string, string> = {}): Record<string, string> {
  const list = Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(',') : [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const t = raw.trim();
    if (!t) continue;
    const i = t.indexOf(':');
    if (i < 0) into[t] = '';
    else if (i > 0) into[t.slice(0, i)] = t.slice(i + 1);
  }
  return into;
}

const HEX_RE = /^[0-9a-f]+$/;

function normalizeHexId(raw: unknown, chars: number): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  if (s.startsWith('0x')) s = s.slice(2);
  if (!s || s.length > chars || !HEX_RE.test(s)) return null;
  if (s.length < chars) s = s.padStart(chars, '0');
  if (/^0+$/.test(s)) return null;
  return s;
}

/** 32 lowercase hex characters (16-character ids are left-padded); null for invalid or all-zero ids. */
export function normalizeTraceId(raw: unknown): string | null {
  return normalizeHexId(raw, 32);
}

/** 16 lowercase hex characters; null for invalid or all-zero ids. */
export function normalizeSpanId(raw: unknown): string | null {
  return normalizeHexId(raw, 16);
}

/** Unsigned decimal id (Datadog dd.trace_id / dd.span_id) → hex of the given width. */
export function decimalIdToHex(raw: unknown, chars: 16 | 32): string | null {
  const s = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d{1,39}$/.test(s)) return null;
  const n = BigInt(s);
  if (n === 0n || n >= 1n << BigInt(chars * 4)) return null;
  return n.toString(16).padStart(chars, '0');
}

/** Nanoseconds (bigint) → epoch milliseconds. */
export const nanosToMs = (ns: bigint): number => Number(ns / 1_000_000n);
/** Nanoseconds (bigint) → epoch microseconds. */
export const nanosToUs = (ns: bigint): number => Number(ns / 1_000n);

/** Parses a timestamp given as epoch seconds/ms/µs/ns (number or numeric string) or an ISO date. */
export function parseTimestamp(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? scaleEpoch(raw) : null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return scaleEpoch(Number(s));
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

/** Guesses the unit of an epoch number by magnitude (seconds through nanoseconds). */
export function scaleEpoch(n: number): number {
  if (n >= 1e17) return Math.floor(n / 1e6);
  if (n >= 1e14) return Math.floor(n / 1e3);
  if (n >= 1e11) return Math.floor(n);
  return Math.floor(n * 1000);
}

export function isLogStatus(v: unknown): v is LogStatus {
  return v === 'critical' || v === 'error' || v === 'warn' || v === 'info' || v === 'debug' || v === 'trace';
}

/** Plain-object check for parsed JSON. */
export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Truncates very long strings (e.g. a stray binary log line) to keep records bounded. */
export function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
