// Helpers shared by the platform drain handlers: request input/output, secret checks, log records.
import crypto from 'node:crypto';
import { HttpError } from '../../../lib/util';
import type { DrainPlatform } from '../../../shared/drains';
import type { ChangeEventInput } from '../../intake/changes';
import { isObject } from '../../intake/common';
import type { MetricSampleInput } from '../../metrics/store';
import type { LogInput, LogStatus } from '../../types';
import type { ResolvedDrain } from './store';

export type Headers = Record<string, string | string[] | undefined>;

export interface DrainInput {
  drain: ResolvedDrain;
  /** Last URL segment (logs, webhook, a Cloudflare dataset…), null when absent. */
  kind: string | null;
  headers: Headers;
  query: Record<string, string | undefined>;
  /** Body as received (signatures are computed over it). */
  raw: Buffer;
  /** Body with its Content-Encoding removed. */
  body: Buffer;
  now: number;
}

export interface DrainOutput {
  logs: LogInput[];
  metrics: MetricSampleInput[];
  changes: ChangeEventInput[];
  /** Records that could not be read. */
  invalid: number;
  errors: string[];
  /** Overrides the response body (e.g. Cloudflare's validation upload). */
  note?: string;
  /** Applies state changes (dedup memory) once the records are stored, so a retried delivery is read again in full. */
  commit?: () => void;
}

export function emptyOutput(): DrainOutput {
  return { logs: [], metrics: [], changes: [], invalid: 0, errors: [] };
}

export function addError(out: DrainOutput, message: string): void {
  if (out.errors.length < 5 && !out.errors.includes(message)) out.errors.push(message);
}

/** A refused delivery (bad signature, wrong Authorization, unreadable payload). */
export class DrainError extends HttpError {
  constructor(
    status: number,
    message: string,
    readonly code: string,
  ) {
    super(status, message);
  }
}

export function header(headers: Headers, name: string): string | null {
  const v = headers[name.toLowerCase()];
  const s = Array.isArray(v) ? v[0] : v;
  return s?.trim() || null;
}

/** Constant-time string comparison (also for strings of different lengths). */
export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

export function hmac(algorithm: 'sha1' | 'sha256', secret: string, data: Buffer | string): Buffer {
  return crypto.createHmac(algorithm, secret).update(data).digest();
}

/** Compares a hex signature (optionally prefixed, e.g. "sha1=") in constant time. */
export function hexSignatureMatches(expected: Buffer, provided: string | null): boolean {
  if (!provided) return false;
  const hex = provided.replace(/^sha(1|256)=/i, '').trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(hex) || hex.length !== expected.length * 2) return false;
  return crypto.timingSafeEqual(Buffer.from(hex, 'hex'), expected);
}

/**
 * Checks the drain's optional `authorization` secret: the header must equal it, or be
 * `Bearer <secret>`, or Basic credentials whose password (or `user:password`) equals it.
 */
export function checkAuthorization(drain: ResolvedDrain, headers: Headers): void {
  const secret = drain.secrets.authorization;
  if (!secret) return;
  const got = header(headers, 'authorization');
  if (!got) throw new DrainError(401, 'This drain requires an Authorization header', 'unauthorized');
  const candidates = [got];
  const m = /^(\w+)\s+(.+)$/.exec(got);
  if (m) {
    const scheme = m[1]!.toLowerCase();
    if (scheme === 'bearer' || scheme === 'token') candidates.push(m[2]!);
    if (scheme === 'basic') {
      const decoded = Buffer.from(m[2]!, 'base64').toString('utf8');
      candidates.push(decoded);
      const c = decoded.indexOf(':');
      if (c >= 0) candidates.push(decoded.slice(c + 1));
    }
  }
  let ok = false;
  for (const c of candidates) if (safeEqual(c, secret)) ok = true;
  if (!ok) throw new DrainError(401, 'The Authorization header does not match the one configured for this drain', 'unauthorized');
}

/** Service for records of a drain: the configured one, else the platform's, else the drain name. */
export function drainService(drain: ResolvedDrain, platformService?: string | null): string {
  return drain.config.service || platformService || drain.name;
}

export function drainEnv(drain: ResolvedDrain, platformEnv?: string | null): string | null {
  return drain.config.env || platformEnv || null;
}

/** Base tags for derived metrics: service, env and the drain's extra tags. */
export function metricTags(drain: ResolvedDrain, service: string, env: string | null): Record<string, string> {
  return { ...drain.config.tags, service, ...(env ? { env } : {}) };
}

export function newLog(
  drain: ResolvedDrain,
  source: DrainPlatform,
  fields: { timestamp: number; message: string; status: LogStatus; service: string; env?: string | null; host?: string | null },
): LogInput {
  return {
    timestamp: fields.timestamp,
    status: fields.status,
    message: fields.message,
    service: fields.service,
    env: fields.env ?? null,
    host: fields.host ?? null,
    source,
    attributes: {},
    tags: { ...drain.config.tags },
  };
}

/** Records of a JSON array, a single object or NDJSON (bad lines are counted). */
export function parseJsonRecords(text: string): { records: Record<string, unknown>[]; invalid: number; error: string | null } {
  const t = text.replace(/^\uFEFF/, '').trim();
  if (!t) return { records: [], invalid: 0, error: null };
  if (t[0] === '[' || t[0] === '{') {
    try {
      const v = JSON.parse(t) as unknown;
      if (Array.isArray(v)) {
        const records = v.filter(isObject);
        return { records, invalid: v.length - records.length, error: records.length < v.length ? 'array items must be objects' : null };
      }
      if (isObject(v)) return { records: [v], invalid: 0, error: null };
    } catch {
      // fall through to NDJSON
    }
  }
  const records: Record<string, unknown>[] = [];
  let invalid = 0;
  let error: string | null = null;
  for (const line of t.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    try {
      const v = JSON.parse(l) as unknown;
      if (isObject(v)) records.push(v);
      else {
        invalid++;
        error ??= 'each line must be a JSON object';
      }
    } catch (err) {
      invalid++;
      error ??= `invalid JSON line: ${(err as Error).message}`;
    }
  }
  return { records, invalid, error };
}

/** Parses `key=value key2="quoted value"` pairs (Heroku router and l2met lines). */
export function parseLogfmt(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z0-9_.#\-]+)=("(?:[^"\\]|\\.)*"|\S*)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    let v = m[2]!;
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1).replace(/\\(.)/g, '$1');
    if (m[1] !== '__proto__') out[m[1]!] = v;
  }
  return out;
}

/** Milliseconds from "18ms", "1.5s", "250" (plain numbers are taken as ms). */
export function durationMs(v: string | null | undefined): number | null {
  if (!v) return null;
  const m = /^(-?\d+(?:\.\d+)?)(ms|s|us|µs|ns)?$/.exec(v.trim());
  if (!m) return null;
  const n = Number(m[1]);
  switch (m[2]) {
    case 's':
      return n * 1000;
    case 'us':
    case 'µs':
      return n / 1000;
    case 'ns':
      return n / 1e6;
    default:
      return n;
  }
}

/** Epoch ms from RFC 3339 strings, epoch seconds/ms/µs/ns numbers or numeric strings. */
export function anyTime(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    if (v >= 1e17) return Math.floor(v / 1e6);
    if (v >= 1e14) return Math.floor(v / 1e3);
    if (v >= 1e11) return Math.floor(v);
    return Math.floor(v * 1000);
  }
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    if (/^\d+(\.\d+)?$/.test(s)) return anyTime(Number(s));
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}
