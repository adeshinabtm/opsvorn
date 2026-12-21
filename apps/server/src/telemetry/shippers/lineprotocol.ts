// InfluxDB line protocol: `measurement[,tag=v...] field=v[,field=v...] [timestamp]`, with the
// escaping rules of InfluxDB 1.x/2.x. Numeric fields become gauges named
// `<measurement>.<field>` (`<measurement>` for a field called "value"), booleans 0/1; string
// fields are not stored (counted). Lines that do not parse are reported InfluxDB-style.
import type { MetricSampleInput } from '../metrics/store';

export type Precision = 'ns' | 'us' | 'ms' | 's' | 'm' | 'h';

/** Accepted precision names (v2: ns, us, ms, s; v1: n, u, ms, s, m, h). */
const PRECISIONS: Record<string, Precision> = { n: 'ns', ns: 'ns', u: 'us', us: 'us', 'µ': 'us', ms: 'ms', s: 's', m: 'm', h: 'h' };
/** Multiplier from a timestamp in the precision to epoch ms. */
const TO_MS: Record<Precision, number> = { ns: 1e-6, us: 1e-3, ms: 1, s: 1e3, m: 6e4, h: 3.6e6 };

export function parsePrecision(raw: unknown, v2: boolean): Precision | null {
  if (raw === undefined || raw === null || raw === '') return 'ns';
  if (typeof raw !== 'string') return null;
  const p = PRECISIONS[raw];
  if (!p || (v2 && (p === 'm' || p === 'h'))) return null;
  return p;
}

export interface LineProtocolOptions {
  precision?: Precision;
  /** Timestamp (ms) for points without one. */
  now?: number;
  /** Tags added to every point (e.g. db/bucket). */
  tags?: Record<string, string>;
}

export interface LineProtocolResult {
  samples: MetricSampleInput[];
  /** Lines that did not parse. */
  invalid: number;
  /** InfluxDB-style reasons: `unable to parse '<line>': <reason>`. */
  errors: string[];
  /** Lines parsed (good and bad, comments and blank lines excluded). */
  lines: number;
  /** String fields that were dropped. */
  stringFields: number;
}

const MAX_ERRORS = 10;
const MAX_LINE_IN_ERROR = 200;

const BS = 92; // \
const SP = 32;
const COMMA = 44;
const EQ = 61;
const QUOTE = 34;
const NL = 10;
const CR = 13;
const TAB = 9;
const HASH = 35;

class LineError extends Error {
  /** Where parsing stopped (the rest of the line is skipped from here). */
  at = 0;
}

const FLOAT_RE = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const INT_RE = /^[-+]?\d+$/;
const UINT_RE = /^\d+$/;
const INT64_MAX = 9223372036854775807n;
const UINT64_MAX = 18446744073709551615n;
const BOOLS: Record<string, number> = { t: 1, T: 1, true: 1, True: 1, TRUE: 1, f: 0, F: 0, false: 0, False: 0, FALSE: 0 };

/**
 * Reads a name until an unescaped stop character. Like InfluxDB, a backslash always shields the
 * next character from scanning, but only `\,`, `\ ` (and `\=` in keys and tag values) are
 * unescaped; any other backslash pair is kept as written.
 */
function readName(s: string, i: number, end: number, stopEq: boolean, escapeEq: boolean): [string, number] {
  let out = '';
  let from = i;
  while (i < end) {
    const c = s.charCodeAt(i);
    if (c === BS && i + 1 < end) {
      const n = s.charCodeAt(i + 1);
      if (n === NL || n === CR) {
        i++;
        continue;
      }
      if (n === COMMA || n === SP || (escapeEq && n === EQ)) {
        out += s.slice(from, i) + s[i + 1];
        from = i + 2;
      }
      i += 2;
      continue;
    }
    if (c === COMMA || c === SP || c === TAB || c === NL || (stopEq && c === EQ)) break;
    i++;
  }
  return [out + s.slice(from, i), i];
}

/** Integer timestamp text in `precision` to epoch ms (floored), without float rounding for ns/us. */
function timestampMs(raw: string, precision: Precision): number {
  const neg = raw.charCodeAt(0) === 45;
  const digits = neg ? raw.slice(1) : raw;
  const drop = precision === 'ns' ? 6 : precision === 'us' ? 3 : 0;
  if (!drop) return Number(raw) * TO_MS[precision];
  const whole = digits.length > drop ? Number(digits.slice(0, digits.length - drop)) : 0;
  if (!neg) return whole;
  const rest = digits.length > drop ? digits.slice(digits.length - drop) : digits;
  return -whole - (/[1-9]/.test(rest) ? 1 : 0);
}

function lineEnd(s: string, i: number): number {
  const n = s.indexOf('\n', i);
  return n < 0 ? s.length : n;
}

function quoteLine(s: string, start: number): string {
  let e = lineEnd(s, start);
  if (e > start && s.charCodeAt(e - 1) === CR) e--;
  const text = s.slice(start, e);
  return text.length > MAX_LINE_IN_ERROR ? `${text.slice(0, MAX_LINE_IN_ERROR)}…` : text;
}

/** Parses a body of line protocol (any line endings, comments allowed). */
export function parseLineProtocol(body: string, opts: LineProtocolOptions = {}): LineProtocolResult {
  const precision = opts.precision ?? 'ns';
  const now = opts.now ?? Date.now();
  const extra = opts.tags ?? {};
  const out: LineProtocolResult = { samples: [], invalid: 0, errors: [], lines: 0, stringFields: 0 };
  const len = body.length;
  let i = 0;
  while (i < len) {
    // Skip blank space between lines.
    const c = body.charCodeAt(i);
    if (c === NL || c === CR || c === SP || c === TAB) {
      i++;
      continue;
    }
    if (c === HASH) {
      i = lineEnd(body, i) + 1;
      continue;
    }
    const start = i;
    out.lines++;
    try {
      i = parsePoint(body, i, len, precision, now, extra, out);
    } catch (err) {
      out.invalid++;
      if (out.errors.length < MAX_ERRORS) out.errors.push(`unable to parse '${quoteLine(body, start)}': ${(err as Error).message}`);
      i = lineEnd(body, err instanceof LineError ? err.at : i) + 1;
    }
  }
  return out;
}

/** Parses one point starting at `i`; returns the index of the end of its line. */
function parsePoint(
  s: string,
  i: number,
  len: number,
  precision: Precision,
  now: number,
  extra: Record<string, string>,
  out: LineProtocolResult,
): number {
  const fail: (reason: string) => never = (reason) => {
    const e = new LineError(reason);
    e.at = i;
    throw e;
  };
  const blank = (c: number) => c === SP || c === TAB;
  // Measurement: `,` and space are escapable.
  const [measurement, mEnd] = readName(s, i, len, false, false);
  i = mEnd;
  if (!measurement) fail('missing measurement');
  const tags: Record<string, string> = { ...extra };
  while (i < len && s.charCodeAt(i) === COMMA) {
    i++;
    const [key, kEnd] = readName(s, i, len, true, true);
    i = kEnd;
    if (!key) fail('missing tag key');
    if (s.charCodeAt(i) !== EQ) fail('missing tag value');
    i++;
    const [value, vEnd] = readName(s, i, len, true, true);
    i = vEnd;
    if (!value) fail('missing tag value');
    if (i < len && s.charCodeAt(i) === EQ) fail('invalid tag format');
    tags[key] = value;
  }
  if (i >= len || !blank(s.charCodeAt(i))) fail('missing fields');
  while (i < len && blank(s.charCodeAt(i))) i++;
  if (i >= len || s.charCodeAt(i) === NL || s.charCodeAt(i) === CR) fail('missing fields');
  const fields = new Map<string, number>();
  let strings = 0;
  for (;;) {
    const [key, kEnd] = readName(s, i, len, true, true);
    i = kEnd;
    if (!key) fail('missing field key');
    if (s.charCodeAt(i) !== EQ) fail('invalid field format');
    i++;
    if (i >= len) fail('missing field value');
    if (s.charCodeAt(i) === QUOTE) {
      // A string: `\"` and `\\` are escapes, and it may span lines.
      i++;
      let closed = false;
      while (i < len) {
        const d = s.charCodeAt(i);
        if (d === BS && i + 1 < len) {
          i += 2;
          continue;
        }
        i++;
        if (d === QUOTE) {
          closed = true;
          break;
        }
      }
      if (!closed) fail('unbalanced quotes');
      fields.delete(key);
      strings++;
    } else {
      let j = i;
      while (j < len) {
        const d = s.charCodeAt(j);
        if (d === COMMA || d === SP || d === TAB || d === NL || d === CR) break;
        j++;
      }
      if (j === i) fail('missing field value');
      const v = fieldValue(s.slice(i, j));
      if (typeof v === 'string') fail(v);
      fields.delete(key);
      fields.set(key, v);
      i = j;
    }
    if (i < len && s.charCodeAt(i) === COMMA) {
      i++;
      continue;
    }
    break;
  }
  let timestamp = now;
  if (i < len && blank(s.charCodeAt(i))) {
    while (i < len && blank(s.charCodeAt(i))) i++;
    let j = i;
    while (j < len) {
      const d = s.charCodeAt(j);
      if (d === SP || d === TAB || d === NL || d === CR) break;
      j++;
    }
    if (j > i) {
      const raw = s.slice(i, j);
      const ms = INT_RE.test(raw) && raw.charCodeAt(0) !== 43 && raw.length <= 20 ? timestampMs(raw, precision) : NaN;
      if (!Number.isFinite(ms)) fail('bad timestamp');
      timestamp = Math.floor(ms);
      i = j;
    }
  }
  while (i < len && (blank(s.charCodeAt(i)) || s.charCodeAt(i) === CR)) i++;
  if (i < len && s.charCodeAt(i) !== NL) fail('bad timestamp');
  out.stringFields += strings;
  const host = tags.host || undefined;
  for (const [key, value] of fields) {
    const sample: MetricSampleInput = { name: key === 'value' ? measurement : `${measurement}.${key}`, kind: 'gauge', timestamp, value, tags };
    if (host) sample.host = host;
    out.samples.push(sample);
  }
  return i;
}

/** A numeric field value (integers `i`, unsigned `u`, floats, booleans as 0/1), or why it is invalid. */
function fieldValue(raw: string): number | string {
  const first = raw.charCodeAt(0);
  if (first === 116 || first === 84 || first === 102 || first === 70) return BOOLS[raw] ?? 'invalid boolean';
  const last = raw.charCodeAt(raw.length - 1);
  if (last === 105 /* i */ || last === 117 /* u */) {
    const digits = raw.slice(0, -1);
    if (!(last === 105 ? INT_RE : UINT_RE).test(digits) || digits.charCodeAt(0) === 43) return 'invalid number';
    if (digits.length < 19) return Number(digits);
    // Long values are compared exactly: doubles cannot tell 2^63 - 1 from 2^63.
    const big = BigInt(digits);
    if (last === 105 ? big > INT64_MAX || big < -INT64_MAX - 1n : big > UINT64_MAX) return 'value out of range';
    return Number(big);
  }
  if (first === 43 || !FLOAT_RE.test(raw)) return 'invalid number';
  const v = Number(raw);
  return Number.isFinite(v) ? v : 'invalid number';
}
