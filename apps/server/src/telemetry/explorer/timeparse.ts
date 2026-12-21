// Strict parsing of timestamp and interval literals. The compiler never sends a user's time text to
// the database: literals are parsed here and re-emitted in a normalized form, so the bounds that the
// compiler derives for time ranges match what the database evaluates.

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export interface ParsedTimestamp {
  /** Epoch milliseconds (sub-millisecond digits truncated). */
  ms: number;
  /** Normalized ISO-8601 text with every fractional digit kept, sent to the database. */
  iso: string;
}

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?\s*(Z|UTC|[+-]\d{2}(?::?\d{2})?)?$/i;

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * Parses `YYYY-MM-DD[ HH:MM[:SS[.ffffff]]][Z|UTC|±HH[:MM]]` (UTC when there is no zone) and the words
 * now, today, yesterday and tomorrow (relative to `now`, in UTC).
 */
export function parseTimestamp(text: string, now: number): ParsedTimestamp | null {
  const s = text.trim();
  const word = s.toLowerCase();
  if (word === 'now') return { ms: now, iso: isoOf(now) };
  if (word === 'today' || word === 'yesterday' || word === 'tomorrow') {
    const day = Math.floor(now / DAY) * DAY + (word === 'yesterday' ? -DAY : word === 'tomorrow' ? DAY : 0);
    return { ms: day, iso: isoOf(day) };
  }
  const m = TS_RE.exec(s);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, se] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  const frac = m[7] ?? '';
  if (y < 1900 || y > 9999 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo) || h > 23 || mi > 59 || se > 59) return null;
  let offsetMin = 0;
  const zone = m[8];
  if (zone && zone.toUpperCase() !== 'Z' && zone.toUpperCase() !== 'UTC') {
    const z = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone)!;
    const zh = Number(z[2]);
    const zm = Number(z[3] ?? 0);
    if (zh > 15 || zm > 59) return null;
    offsetMin = (z[1] === '-' ? -1 : 1) * (zh * 60 + zm);
  }
  const base = new Date(0);
  base.setUTCFullYear(y, mo - 1, d);
  base.setUTCHours(h, mi, se, Number((frac + '000').slice(0, 3)));
  const ms = base.getTime() - offsetMin * MINUTE;
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  const iso = `${pad(y, 4)}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:${pad(se)}${frac ? `.${frac}` : ''}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return { ms, iso };
}

export interface IntervalValue {
  months: number;
  days: number;
  ms: number;
}

const UNITS: Array<[RegExp, keyof IntervalValue, number]> = [
  [/^(us|usecs?|microseconds?)$/, 'ms', 0.001],
  [/^(ms|msecs?|milliseconds?)$/, 'ms', 1],
  [/^(s|secs?|seconds?)$/, 'ms', SECOND],
  [/^(m|mins?|minutes?)$/, 'ms', MINUTE],
  [/^(h|hrs?|hours?)$/, 'ms', HOUR],
  [/^(d|days?)$/, 'days', 1],
  [/^(w|weeks?)$/, 'days', 7],
  [/^(mons?|months?)$/, 'months', 1],
  [/^(y|yrs?|years?)$/, 'months', 12],
];

const MAX_INTERVAL_YEARS = 1000;

/**
 * Parses intervals such as `5 minutes`, `1h30m`, `2 days 03:00:00`, `-1 week` or `3 hours ago`.
 * Fractional months and days spill into days and time the way PostgreSQL does it.
 */
export function parseInterval(text: string): IntervalValue | null {
  let s = text.trim().toLowerCase();
  if (!s || s.length > 200) return null;
  let negate = false;
  if (s.endsWith(' ago')) {
    negate = true;
    s = s.slice(0, -4).trim();
  }
  const out: IntervalValue = { months: 0, days: 0, ms: 0 };
  let any = false;
  const re = /\s*(?:([+-]?\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?|([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*([a-z]+))\s*,?/y;
  let i = 0;
  while (i < s.length) {
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m) return null;
    i = re.lastIndex;
    any = true;
    if (m[1] !== undefined) {
      const sign = m[1].startsWith('-') ? -1 : 1;
      const h = Math.abs(Number(m[1]));
      const mi = Number(m[2]);
      const sec = Number(m[3] ?? 0) + Number(`0.${m[4] ?? '0'}`);
      if (mi > 59 || sec >= 60) return null;
      out.ms += sign * (h * HOUR + mi * MINUTE + sec * SECOND);
      continue;
    }
    const n = Number(m[5]);
    const unit = UNITS.find(([u]) => u.test(m[6]!));
    if (!unit || !Number.isFinite(n)) return null;
    const [, field, scale] = unit;
    const v = n * scale;
    if (field === 'months') {
      const whole = Math.trunc(v);
      out.months += whole;
      out.days += (v - whole) * 30;
    } else if (field === 'days') out.days += v;
    else out.ms += v;
  }
  if (!any) return null;
  const wholeDays = Math.trunc(out.days);
  out.ms += (out.days - wholeDays) * DAY;
  out.days = wholeDays;
  out.ms = Math.round(out.ms * 1000) / 1000;
  if (negate) {
    out.months = -out.months;
    out.days = -out.days;
    out.ms = -out.ms;
  }
  if (Math.abs(out.months) > MAX_INTERVAL_YEARS * 12 || Math.abs(out.days) > MAX_INTERVAL_YEARS * 366 || Math.abs(out.ms) > MAX_INTERVAL_YEARS * 366 * DAY) return null;
  return out;
}

/** PostgreSQL input text for an interval, e.g. `0 mons 1 days 3600 seconds`. */
export function intervalText(iv: IntervalValue): string {
  const secs = (iv.ms / 1000).toFixed(6).replace(/\.?0+$/, '');
  return `${iv.months} mons ${iv.days} days ${secs === '-0' ? '0' : secs} seconds`;
}

/** Approximate length in milliseconds (a month counts as 30 days). */
export function intervalMs(iv: IntervalValue): number {
  return iv.months * 30 * DAY + iv.days * DAY + iv.ms;
}

/** Adds an interval to an instant the way PostgreSQL does in UTC (months first, then days, then time). */
export function addInterval(ms: number, iv: IntervalValue, sign = 1): number {
  const d = new Date(ms);
  if (iv.months) d.setUTCMonth(d.getUTCMonth() + sign * iv.months);
  return d.getTime() + sign * (iv.days * DAY + iv.ms);
}

export const TRUNC_UNITS = ['microseconds', 'milliseconds', 'second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year', 'decade', 'century', 'millennium'] as const;

/** date_trunc in UTC; undefined for units this evaluator does not model. */
export function truncate(ms: number, unit: string): number | undefined {
  const d = new Date(ms);
  switch (unit) {
    case 'microseconds':
    case 'milliseconds':
      return ms;
    case 'second':
      return Math.floor(ms / SECOND) * SECOND;
    case 'minute':
      return Math.floor(ms / MINUTE) * MINUTE;
    case 'hour':
      return Math.floor(ms / HOUR) * HOUR;
    case 'day':
      return Math.floor(ms / DAY) * DAY;
    case 'week': {
      const day = Math.floor(ms / DAY) * DAY;
      const dow = (new Date(day).getUTCDay() + 6) % 7;
      return day - dow * DAY;
    }
    case 'month':
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
    case 'quarter':
      return Date.UTC(d.getUTCFullYear(), Math.floor(d.getUTCMonth() / 3) * 3, 1);
    case 'year':
      return Date.UTC(d.getUTCFullYear(), 0, 1);
    default:
      return undefined;
  }
}
