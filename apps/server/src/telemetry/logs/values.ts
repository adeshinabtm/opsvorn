// Value parsers used by log normalization and pipeline processors: timestamps in the formats logs
// commonly carry, trace/span ids in hex, UUID or decimal (Datadog) form, and log levels.
import type { LogDateFormat, LogStatus } from '../../shared/logs';
import { normalizeLogStatus } from '../types';

const MIN_MS = Date.UTC(1971, 0, 1);
const MAX_MS = Date.UTC(2200, 0, 1);

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const valid = (ms: number) => (Number.isFinite(ms) && ms >= MIN_MS && ms < MAX_MS ? Math.round(ms) : null);

/** Epoch number → milliseconds, by explicit unit or (auto) by magnitude. */
function fromEpoch(n: number, format: LogDateFormat): number | null {
  if (!Number.isFinite(n)) return null;
  switch (format) {
    case 'epoch_s':
      return valid(n * 1000);
    case 'epoch_ms':
      return valid(n);
    case 'epoch_us':
      return valid(n / 1000);
    case 'epoch_ns':
      return valid(n / 1e6);
    case 'auto': {
      const a = Math.abs(n);
      if (a < 1e11) return valid(n * 1000);
      if (a < 1e14) return valid(n);
      if (a < 1e17) return valid(n / 1000);
      return valid(n / 1e6);
    }
  }
}

function tzOffsetMs(tz: string | undefined): number {
  if (!tz || tz === 'Z' || tz === 'z') return 0;
  const m = /^([+-])(\d{2}):?(\d{2})?$/.exec(tz);
  if (!m) return 0;
  const minutes = Number(m[2]) * 60 + Number(m[3] ?? 0);
  return (m[1] === '-' ? -1 : 1) * minutes * 60_000;
}

const fraction = (f: string | undefined) => (f ? Number(`0.${f}`) * 1000 : 0);

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;
const CLF_RE = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?(?:\s+([+-]\d{4}))?$/;
const SYSLOG_RE = /^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,9}))?$/;
const NUMERIC_RE = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * Parses a log timestamp: epoch numbers (unit from `format`, or guessed from the magnitude),
 * ISO 8601 / RFC 3339 (UTC when no offset is given), access-log dates (02/Jan/2024:10:00:00 +0000),
 * syslog dates without a year (Jan  2 10:00:00, assumed to be within the past year) and anything
 * else Date.parse understands (RFC 2822…). Returns epoch milliseconds or null.
 */
export function parseLogDate(value: unknown, format: LogDateFormat = 'auto', now = Date.now()): number | null {
  if (value instanceof Date) return valid(value.getTime());
  if (typeof value === 'number') return fromEpoch(value, format);
  if (typeof value === 'bigint') return fromEpoch(Number(value), format);
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 64) return null;
  if (NUMERIC_RE.test(s)) return fromEpoch(Number(s), format);
  if (format !== 'auto') return null;

  let m = ISO_RE.exec(s);
  if (m) {
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)) + fraction(m[7]);
    return valid(ms - tzOffsetMs(m[8]));
  }
  m = CLF_RE.exec(s);
  if (m) {
    const month = MONTHS[m[2]!.toLowerCase()];
    if (month === undefined) return null;
    const ms = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) + fraction(m[7]);
    return valid(ms - tzOffsetMs(m[8]));
  }
  m = SYSLOG_RE.exec(s);
  if (m) {
    const month = MONTHS[m[1]!.toLowerCase()];
    if (month === undefined) return null;
    const year = new Date(now).getUTCFullYear();
    const at = (y: number) => Date.UTC(y, month, Number(m![2]), Number(m![3]), Number(m![4]), Number(m![5])) + fraction(m![6]);
    let ms = at(year);
    // No year: a date more than a day ahead belongs to last year (e.g. "Dec 31" read on Jan 1).
    if (ms > now + 86_400_000) ms = at(year - 1);
    return valid(ms);
  }
  const hasZone = /(?:\b(?:GMT|UTC|Z)\b|[+-]\d{2}:?\d{2}\s*$)/i.test(s);
  const parsed = Date.parse(hasZone ? s : `${s} UTC`);
  if (!Number.isNaN(parsed)) return valid(parsed);
  return valid(Date.parse(s));
}

// ------------------------------------------------------------------------------------- ids

const HEX_RE = /^[0-9a-f]+$/;
const DIGITS_RE = /^\d+$/;

function normalizeId(value: unknown, hexLength: number): string | null {
  let hex: string;
  if (typeof value === 'bigint') {
    if (value <= 0n) return null;
    hex = value.toString(16);
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    hex = value.toString(16);
  } else if (typeof value === 'string') {
    const s = value.trim().toLowerCase().replace(/^0x/, '');
    const compact = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s) ? s.replace(/-/g, '') : s;
    if (!compact || !HEX_RE.test(compact)) return null;
    if (compact.length === hexLength) hex = compact;
    // Datadog tracers report ids as unsigned 64-bit decimal numbers.
    else if (DIGITS_RE.test(compact) && compact.length <= 20) {
      const n = BigInt(compact);
      if (n <= 0n || n >= 1n << 64n) return null;
      hex = n.toString(16);
    } else hex = compact;
  } else return null;
  if (hex.length > hexLength) return null;
  const padded = hex.padStart(hexLength, '0');
  return /^0+$/.test(padded) ? null : padded;
}

/** A trace id as 32 lowercase hex characters (64-bit ids are left-padded), or null. */
export const normalizeTraceId = (value: unknown) => normalizeId(value, 32);
/** A span id as 16 lowercase hex characters, or null. */
export const normalizeSpanId = (value: unknown) => normalizeId(value, 16);

// ------------------------------------------------------------------------------------- levels

const PINO_LEVELS: Record<number, LogStatus> = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'critical' };

/**
 * A log status from an attribute value, or null when the value is not a recognizable level.
 * Names use normalizeLogStatus; integers 0–7 are syslog severities and 8–24 OpenTelemetry
 * severity numbers. With `pino`, the pino/bunyan scale (10 trace … 60 fatal) is accepted too.
 */
export function statusFrom(value: unknown, opts: { pino?: boolean } = {}): LogStatus | null {
  let n: number | null = null;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) n = Number(s);
    else {
      const a = normalizeLogStatus(s, 'info');
      return a === normalizeLogStatus(s, 'debug') ? a : null;
    }
  } else return null;
  if (!Number.isInteger(n)) return null;
  if (opts.pino && PINO_LEVELS[n]) return PINO_LEVELS[n]!;
  if (n < 0 || n > 24) return null;
  // normalizeLogStatus reads numeric strings 0–7 as syslog and larger ones as OpenTelemetry.
  return normalizeLogStatus(String(n), 'info');
}
