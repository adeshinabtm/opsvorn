// Small helpers of data observability: stable hashes and ids, JSON capping, error fingerprints,
// integration inference and robust statistics for the anomaly bands.
import { createHash } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { DATA_INTEGRATIONS } from '../../shared/dataobs';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** JSON with sorted object keys, so equal events hash equally whatever their key order. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

/** Trace id of a run tree: every run below the same root shares it. */
export const traceIdFor = (rootRunId: string) => sha256(`dataobs-trace:${rootRunId}`).slice(0, 32);
export const spanIdFor = (runId: string) => sha256(`dataobs-span:${runId}`).slice(0, 16);

/** A deterministic UUID (v5-shaped) derived from a string, for runs without their own id (dbt nodes). */
export function uuidFrom(s: string): string {
  const h = sha256(s);
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

export function clip(s: string | null | undefined, max: number): string {
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Caps a JSON object at roughly `maxBytes` by dropping its largest members (marked in `_truncated`). */
export function capJson(value: Record<string, unknown>, maxBytes: number): Record<string, unknown> {
  let size = JSON.stringify(value).length;
  if (size <= maxBytes) return value;
  const entries = Object.entries(value)
    .map(([k, v]) => [k, v, JSON.stringify(v)?.length ?? 0] as const)
    .sort((a, b) => b[2] - a[2]);
  const out: Record<string, unknown> = { ...value };
  const dropped: string[] = [];
  for (const [k, , len] of entries) {
    if (size <= maxBytes) break;
    delete out[k];
    dropped.push(k);
    size -= len;
  }
  out._truncated = dropped;
  return out;
}

/**
 * Groups error messages that differ only in volatile parts (numbers, ids, quoted values, paths),
 * so "Task failed: row 1234" and "Task failed: row 99" land in the same failure group.
 */
export function errorFingerprint(message: string): string {
  const firstLine = message.split('\n').find((l) => l.trim()) ?? message;
  const normalized = firstLine
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
    .replace(/\b[0-9a-f]{12,}\b/g, '<hex>')
    .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '<str>')
    .replace(/(\/[\w.-]+){2,}/g, '<path>')
    .replace(/\d+(\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  return sha256(normalized).slice(0, 16);
}

const PRODUCER_HINTS: Array<[RegExp, string]> = [
  [/airflow/i, 'airflow'],
  [/dbt/i, 'dbt'],
  [/spark|databricks/i, 'spark'],
  [/dagster/i, 'dagster'],
  [/flink/i, 'flink'],
  [/trino|presto/i, 'trino'],
  [/great[_-]?expectations/i, 'great_expectations'],
];

/** Integration of an event: the jobType facet when present, else a hint in the producer URL. */
export function inferIntegration(producer: string, jobTypeIntegration?: string | null): string {
  const declared = (jobTypeIntegration ?? '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_');
  if (declared) return declared === 'great_expectation' ? 'great_expectations' : declared;
  for (const [re, name] of PRODUCER_HINTS) if (re.test(producer)) return name;
  return 'custom';
}

export const isKnownIntegration = (s: string) => (DATA_INTEGRATIONS as readonly string[]).includes(s);

/** Service name used for the spans, logs and metrics of a namespace's jobs. */
export function serviceFor(namespace: string, integration: string): string {
  const ns = namespace.trim();
  if (!ns || ns === 'default' || ns.includes('://')) return integration || 'data-jobs';
  return ns.replace(/[^A-Za-z0-9_.\-/]+/g, '-').slice(0, 100) || integration;
}

// ------------------------------------------------------------------------------------------ cron

const PRESETS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

/** A five-field cron expression from a cron or preset (`@daily`); null when it is neither. */
export function normalizeCron(expr: unknown): string | null {
  if (typeof expr !== 'string') return null;
  const s = expr.trim();
  if (!s) return null;
  const preset = PRESETS[s.toLowerCase()];
  if (preset) return preset;
  const parts = s.split(/\s+/);
  if (parts.length !== 5) return null;
  try {
    CronExpressionParser.parse(s);
    return s;
  } catch {
    return null;
  }
}

/** The latest cron tick at or before `at` (schedules are UTC unless a timezone is given, as in Airflow). */
export function prevCronTick(cron: string, at: Date, tz?: string | null): Date | null {
  try {
    const it = CronExpressionParser.parse(cron, { currentDate: new Date(at.getTime() + 1), tz: tz || 'UTC' });
    return it.prev().toDate();
  } catch {
    return null;
  }
}

export function nextCronTick(cron: string, at: Date, tz?: string | null): Date | null {
  try {
    const it = CronExpressionParser.parse(cron, { currentDate: at, tz: tz || 'UTC' });
    return it.next().toDate();
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------ statistics

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

export interface Band {
  median: number;
  lower: number;
  upper: number;
}

/**
 * A robust band: median ± k · 1.4826 · MAD (the MAD scaled to a standard deviation), widened to at
 * least `relFloor` of the median (and `absFloor`) so perfectly regular histories don't page on noise.
 */
export function robustBand(values: number[], k: number, relFloor = 0.1, absFloor = 0): Band | null {
  const m = median(values);
  if (m === null) return null;
  const mad = median(values.map((v) => Math.abs(v - m))) ?? 0;
  const half = Math.max(k * 1.4826 * mad, Math.abs(m) * relFloor, absFloor);
  return { median: m, lower: m - half, upper: m + half };
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '–';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  const m = s / 60;
  if (m < 60) return `${Math.floor(m)} min ${Math.round(s % 60)} s`;
  const h = m / 60;
  if (h < 48) return `${Math.floor(h)} h ${Math.round(m % 60)} min`;
  return `${(h / 24).toFixed(1)} d`;
}

export function fmtCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '–';
  return Math.round(n).toLocaleString('en-US');
}

/** Parses a date-ish value (ISO string, epoch ms or seconds); null when invalid. */
export function toDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v : null;
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v);
  if (typeof v !== 'string' || !v.trim()) return null;
  const d = new Date(v.trim());
  return Number.isFinite(d.getTime()) ? d : null;
}

export const asRecord = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const asString = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

export function asNumber(v: unknown): number | null {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}
