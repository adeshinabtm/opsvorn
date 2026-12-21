// Constant evaluation of expressions the compiler needs to know before the query runs: LIMIT and
// percentile arguments, date_trunc units, regular expressions and, above all, the instants in time
// conditions (`ts >= now() - interval '1 hour'`), which become the bounded range of time-series
// tables. Evaluation mirrors how the compiled SQL evaluates the same expression (in UTC), and
// returns undefined for anything it does not model, so callers fall back to a default.
import type { Expr } from './ast';
import { addInterval, DAY, parseInterval, parseTimestamp, truncate, type IntervalValue } from './timeparse';
import { NUMBER_RE } from './typing';

export interface ConstEnv {
  now: number;
  /** {{name}} values by lower-case name. */
  params: Map<string, string>;
}

const PARAM_IN_TEXT = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;

/** Replaces {{name}} inside a string literal. `missing` names the first parameter without a value. */
export function substParams(s: string, params: Map<string, string>): { text: string; missing?: string } {
  let missing: string | undefined;
  const text = s.replace(PARAM_IN_TEXT, (m, name: string) => {
    const v = params.get(name.toLowerCase());
    if (v === undefined) {
      missing ??= name.toLowerCase();
      return m;
    }
    return v;
  });
  return { text, missing };
}

/** A string literal (after {{param}} substitution) or a {{param}} value. */
export function constString(e: Expr, env: ConstEnv): string | undefined {
  if (e.k === 'lit' && typeof e.value === 'string') {
    const r = substParams(e.value, env.params);
    return r.missing ? undefined : r.text;
  }
  if (e.k === 'param') return env.params.get(e.name);
  return undefined;
}

function roundHalfAway(n: number): number {
  return Math.sign(n) * Math.round(Math.abs(n));
}

/** A numeric constant: number literals, numeric strings and {{params}}, arithmetic and casts. */
export function evalNumber(e: Expr, env: ConstEnv): number | undefined {
  switch (e.k) {
    case 'lit':
      if (typeof e.value === 'number') return e.value;
      if (typeof e.value === 'string') {
        const s = constString(e, env);
        return s !== undefined && NUMBER_RE.test(s) ? Number(s) : undefined;
      }
      return undefined;
    case 'param': {
      const s = env.params.get(e.name);
      return s !== undefined && NUMBER_RE.test(s) ? Number(s) : undefined;
    }
    case 'unary': {
      if (e.op === 'not') return undefined;
      const v = evalNumber(e.e, env);
      return v === undefined ? undefined : e.op === '-' ? -v : v;
    }
    case 'bin': {
      if (!['+', '-', '*', '/'].includes(e.op)) return undefined;
      const l = evalNumber(e.l, env);
      const r = evalNumber(e.r, env);
      if (l === undefined || r === undefined) return undefined;
      const v = e.op === '+' ? l + r : e.op === '-' ? l - r : e.op === '*' ? l * r : r === 0 ? undefined : l / r;
      return v !== undefined && Number.isFinite(v) ? v : undefined;
    }
    case 'cast': {
      if (e.type !== 'number' && e.type !== 'integer') return undefined;
      const v = evalNumber(e.e, env);
      if (v === undefined) return undefined;
      return e.type === 'integer' ? roundHalfAway(v) : v;
    }
    default:
      return undefined;
  }
}

export interface ConstInterval {
  iv: IntervalValue;
  /** Fractional months were spread over days (30 days a month): the value is approximate. */
  approx: boolean;
}

function scale(iv: IntervalValue, factor: number): ConstInterval {
  // interval * number spills fractional months into days and fractional days into time, like
  // PostgreSQL's interval_mul
  const monthsF = iv.months * factor;
  const months = Math.trunc(monthsF);
  const monthDays = (monthsF - months) * 30;
  const daysF = iv.days * factor;
  let days = Math.trunc(daysF);
  const dayRemainder = daysF - days + (monthDays - Math.trunc(monthDays));
  days += Math.trunc(monthDays);
  const ms = iv.ms * factor + dayRemainder * DAY;
  return { iv: { months, days, ms }, approx: monthsF !== months || daysF !== Math.trunc(daysF) };
}

function finiteInterval(c: ConstInterval): ConstInterval | undefined {
  const { months, days, ms } = c.iv;
  return Number.isFinite(months) && Number.isFinite(days) && Number.isFinite(ms) ? c : undefined;
}

/** An interval constant: INTERVAL '…', strings and {{params}} in an interval context, arithmetic. */
export function evalInterval(e: Expr, env: ConstEnv): ConstInterval | undefined {
  switch (e.k) {
    case 'typed': {
      if (e.type !== 'interval') return undefined;
      const s = substParams(e.value, env.params);
      if (s.missing) return undefined;
      const iv = parseInterval(s.text);
      return iv ? { iv, approx: false } : undefined;
    }
    case 'lit':
    case 'param': {
      const s = constString(e, env);
      const iv = s === undefined ? null : parseInterval(s);
      return iv ? { iv, approx: false } : undefined;
    }
    case 'cast': {
      if (e.type !== 'interval') return undefined;
      const inner = e.e;
      if (isBareText(inner) || inner.k === 'typed') return evalInterval(inner, env);
      const n = evalNumber(inner, env);
      return n === undefined ? undefined : finiteInterval({ iv: { months: 0, days: 0, ms: n * 1000 }, approx: false });
    }
    case 'unary': {
      if (e.op === 'not') return undefined;
      const v = evalInterval(e.e, env);
      if (!v || e.op === '+') return v;
      return { iv: { months: -v.iv.months, days: -v.iv.days, ms: -v.iv.ms }, approx: v.approx };
    }
    case 'bin': {
      if (e.op === '+' || e.op === '-') {
        const l = evalInterval(e.l, env);
        const r = evalInterval(e.r, env);
        if (!l || !r) return undefined;
        const s = e.op === '+' ? 1 : -1;
        return { iv: { months: l.iv.months + s * r.iv.months, days: l.iv.days + s * r.iv.days, ms: l.iv.ms + s * r.iv.ms }, approx: l.approx || r.approx };
      }
      if (e.op === '*') {
        const li = intervalOperand(e.l, env);
        const ri = intervalOperand(e.r, env);
        if (li && !ri) {
          const n = evalNumber(e.r, env);
          return n === undefined ? undefined : withApprox(finiteInterval(scale(li.iv, n)), li.approx);
        }
        if (ri && !li) {
          const n = evalNumber(e.l, env);
          return n === undefined ? undefined : withApprox(finiteInterval(scale(ri.iv, n)), ri.approx);
        }
        return undefined;
      }
      if (e.op === '/') {
        const li = intervalOperand(e.l, env);
        const n = evalNumber(e.r, env);
        if (!li || n === undefined || n === 0) return undefined;
        return withApprox(finiteInterval(scale(li.iv, 1 / n)), true);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** An operand that is an interval by itself (not a bare string, which could be a number). */
function intervalOperand(e: Expr, env: ConstEnv): ConstInterval | undefined {
  if ((e.k === 'lit' && typeof e.value === 'string') || e.k === 'param') return undefined;
  return evalInterval(e, env);
}

function withApprox(c: ConstInterval | undefined, approx: boolean): ConstInterval | undefined {
  return c && { iv: c.iv, approx: c.approx || approx };
}

export interface ConstTime {
  /** Epoch milliseconds. */
  ms: number;
  /** How far the database's value may be from `ms`, in milliseconds (0 when exact). */
  slack: number;
}

const MONTH_SLACK = 3 * DAY;

export const TRUNC_ALIASES: Record<string, string> = {
  microsecond: 'microseconds',
  microseconds: 'microseconds',
  millisecond: 'milliseconds',
  milliseconds: 'milliseconds',
  second: 'second',
  seconds: 'second',
  minute: 'minute',
  minutes: 'minute',
  hour: 'hour',
  hours: 'hour',
  day: 'day',
  days: 'day',
  week: 'week',
  weeks: 'week',
  month: 'month',
  months: 'month',
  quarter: 'quarter',
  quarters: 'quarter',
  year: 'year',
  years: 'year',
};

/** The date_trunc unit a constant names (plurals accepted), or undefined. */
export function truncUnit(text: string): string | undefined {
  return TRUNC_ALIASES[text.trim().toLowerCase()];
}

function parsedTime(s: string | undefined, env: ConstEnv): ConstTime | undefined {
  if (s === undefined) return undefined;
  const p = parseTimestamp(s, env.now);
  if (!p) return undefined;
  // sub-millisecond digits are kept in the bound value but not in `ms`
  const frac = /\.(\d{4,6})/.exec(p.iso)?.[1];
  return { ms: p.ms, slack: frac && /[1-9]/.test(frac.slice(3)) ? 1 : 0 };
}

function timeOf(ms: number, slack: number): ConstTime | undefined {
  return Number.isFinite(ms) ? { ms, slack } : undefined;
}

function shifted(t: ConstTime, c: ConstInterval, sign: number): ConstTime | undefined {
  const ms = addInterval(t.ms, c.iv, sign);
  const slack = t.slack + (c.iv.months || c.approx ? MONTH_SLACK : Number.isInteger(c.iv.ms) ? 0 : 1);
  return timeOf(ms, slack);
}

/** A timestamp constant: now(), timestamp literals and {{params}}, ± intervals, date_trunc. */
export function evalTime(e: Expr, env: ConstEnv): ConstTime | undefined {
  switch (e.k) {
    case 'now':
      return { ms: e.what === 'date' ? Math.floor(env.now / DAY) * DAY : env.now, slack: 0 };
    case 'typed': {
      if (e.type === 'interval') return undefined;
      const s = substParams(e.value, env.params);
      if (s.missing) return undefined;
      const t = parsedTime(s.text, env);
      if (!t || e.type === 'timestamp') return t;
      return { ms: Math.floor(t.ms / DAY) * DAY, slack: 0 };
    }
    case 'lit':
    case 'param':
      return parsedTime(constString(e, env), env);
    case 'cast': {
      if (e.type !== 'timestamp' && e.type !== 'date') return undefined;
      let t: ConstTime | undefined;
      const inner = e.e;
      if ((inner.k === 'lit' && typeof inner.value === 'string') || inner.k === 'param') t = parsedTime(constString(inner, env), env);
      else if (inner.k === 'lit' && typeof inner.value === 'number') t = timeOf(inner.value * 1000, 0);
      else {
        t = evalTime(inner, env);
        if (!t) {
          const n = evalNumber(inner, env);
          t = n === undefined ? undefined : timeOf(n * 1000, Number.isInteger(n * 1000) ? 0 : 1);
        }
      }
      if (!t || e.type === 'timestamp') return t;
      return { ms: Math.floor(t.ms / DAY) * DAY, slack: t.slack ? DAY : 0 };
    }
    case 'fn': {
      if (e.over || e.filter || e.distinct || e.star || e.withinGroup) return undefined;
      switch (e.name) {
        case 'now':
          return e.args.length === 0 ? { ms: env.now, slack: 0 } : undefined;
        case 'to_timestamp': {
          if (e.args.length !== 1) return undefined;
          const n = evalNumber(e.args[0]!, env);
          return n === undefined ? undefined : timeOf(n * 1000, Number.isInteger(n * 1000) ? 0 : 1);
        }
        case 'date': {
          if (e.args.length !== 1) return undefined;
          const t = evalTime(e.args[0]!, env);
          return t && { ms: Math.floor(t.ms / DAY) * DAY, slack: t.slack ? DAY : 0 };
        }
        case 'date_trunc': {
          if (e.args.length !== 2) return undefined;
          const u = constString(e.args[0]!, env);
          const unit = u === undefined ? undefined : truncUnit(u);
          const t = evalTime(e.args[1]!, env);
          if (!unit || !t) return undefined;
          const ms = truncate(t.ms, unit);
          if (ms === undefined) return undefined;
          // a value near a boundary may truncate to the previous or next unit
          return { ms, slack: t.slack ? (unit === 'month' || unit === 'quarter' || unit === 'year' ? 366 * DAY : 8 * DAY) : 0 };
        }
        default:
          return undefined;
      }
    }
    case 'bin': {
      // a string next to an interval is a timestamp when it reads as one (as in the compiler)
      if (isBareText(e.l) && isBareText(e.r)) return undefined;
      if (e.op === '+') {
        for (const [a, b] of [
          [e.l, e.r],
          [e.r, e.l],
        ] as const) {
          const t = evalTime(a, env);
          if (!t) continue;
          const iv = evalInterval(b, env);
          return iv ? shifted(t, iv, 1) : undefined;
        }
        return undefined;
      }
      if (e.op === '-') {
        const lt = evalTime(e.l, env);
        if (!lt) return undefined;
        // text on the right that reads as a timestamp makes this ts - ts, an interval
        if (isBareText(e.r) && parsedTime(constString(e.r, env), env)) return undefined;
        const r = evalInterval(e.r, env);
        return r ? shifted(lt, r, -1) : undefined;
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

/** A string literal or {{param}}: its type comes from the other operand. */
export function isBareText(e: Expr): boolean {
  return (e.k === 'lit' && typeof e.value === 'string') || e.k === 'param';
}
