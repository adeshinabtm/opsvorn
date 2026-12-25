// Reading Datadog's queries: function calls, durations, and searches over logs, spans and events.
import { tryParseMetricExpression } from '../../shared/metrics-query';
import type { MeasureAgg } from '../../shared/query';
import type { ShownQuery } from './widgets';

const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86_400, w: 604_800, mo: 2_592_000 };

/** Datadog's aggregations of logs, spans and events. */
export const AGGREGATIONS: Record<string, MeasureAgg> = {
  count: 'count',
  cardinality: 'cardinality',
  sum: 'sum',
  avg: 'avg',
  min: 'min',
  max: 'max',
  median: 'p50',
  pc75: 'p75',
  pc90: 'p90',
  pc95: 'p95',
  pc98: 'p99',
  pc99: 'p99',
};

export class Unsupported extends Error {}

/** "5m", "last_5m", "next_1w", "1h" → seconds. */
export function duration(text: string): number | null {
  const m = /^(?:last_|next_|current_)?(\d+)(mo|[smhdw])$/.exec(text.trim().replace(/^['"]|['"]$/g, ''));
  return m ? Number(m[1]) * UNIT_SECONDS[m[2]!]! : null;
}

/** Splits on `sep` outside parentheses, braces, brackets and quotes. */
export function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      cur += ch;
      if (ch === '\\') cur += text[++i] ?? '';
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if ('({['.includes(ch)) depth++;
    else if (')}]'.includes(ch)) depth--;
    if (depth === 0 && text.startsWith(sep, i)) {
      out.push(cur);
      cur = '';
      i += sep.length - 1;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** `name(args)` when the whole text is one call, or null. */
export function call(text: string): { name: string; args: string[] } | null {
  const t = text.trim();
  const m = /^([A-Za-z_][\w-]*)\s*\(/.exec(t);
  if (!m || !t.endsWith(')')) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = m[0].length - 1; i < t.length; i++) {
    const ch = t[i]!;
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') {
      depth--;
      if (depth === 0 && i !== t.length - 1) return null;
    }
  }
  const inner = t.slice(m[0].length, -1);
  return { name: m[1]!, args: inner.trim() ? splitTop(inner, ',').map((a) => a.trim()) : [] };
}

export const unquote = (s: string | undefined) => {
  const t = (s ?? '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    try {
      return t.startsWith('"') ? (JSON.parse(t) as string) : t.slice(1, -1);
    } catch {
      return t.slice(1, -1);
    }
  }
  return t;
};

/** Rewrites every call in a metric expression, innermost first. `rewrite` returns null to keep a call as it is. */
export function rewriteCalls(text: string, rewrite: (name: string, args: string[]) => string | null): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '{' || ch === '"' || ch === "'") {
      const end = text.indexOf(ch === '{' ? '}' : ch, i + 1);
      const stop = end < 0 ? text.length : end + 1;
      out += text.slice(i, stop);
      i = stop;
      continue;
    }
    const m = /^[A-Za-z_]\w*(?=\()/.exec(text.slice(i));
    if (!m || /[\w.:]/.test(text[i - 1] ?? '')) {
      out += ch;
      i++;
      continue;
    }
    let depth = 0;
    let end = i + m[0].length;
    for (let quote = ''; end < text.length; end++) {
      const c = text[end]!;
      if (quote) quote = c === quote ? '' : quote;
      else if (c === '"' || c === "'") quote = c;
      else if ('({['.includes(c)) depth++;
      else if (')}]'.includes(c) && --depth === 0) break;
    }
    const inner = text.slice(i + m[0].length + 1, end);
    const args = splitTop(inner, ',').map((a) => rewriteCalls(a.trim(), rewrite));
    out += rewrite(m[0], args) ?? `${m[0]}(${args.join(', ')})`;
    i = end + 1;
  }
  return out;
}

const SMOOTHING = new Set(['autosmooth', 'robust_trend', 'trend_line', 'piecewise_constant']);
const CALENDAR: Record<string, number> = { hourly: 3600, daily: 86_400, weekly: 604_800, monthly: 2_592_000 };

/** Datadog's metric queries are close to Opsvorn's: only a few functions differ. */
export function metricQuery(text: string, todos: { add(todo: string): unknown }): string {
  const counted = text.trim().replace(/\bcount\(\s*v\s*:\s*v\s*>=?\s*0\s*\):/g, 'count:');
  if (/\bcount\(\s*v\s*:/.test(counted)) throw new Unsupported('it counts the values over a limit');
  const query = rewriteCalls(counted, (name, args) => {
    if (name === 'exclude_null' || name === 'round') return args[0] ?? '';
    if (name === 'calendar_shift') return `timeshift(${args[0]}, ${args[1]})`;
    if (name === 'rate') return `per_second(${args[0]})`;
    if (name === 'throughput') return /\.as_(?:rate|count)\(\)|\)$/.test(args[0] ?? '') ? `per_second(${args[0]})` : `${args[0]}.as_rate()`;
    if (name === 'forecast' && unquote(args[1]) === 'seasonal') {
      todos.add('Seasonal forecasts became linear ones');
      return `forecast(${[args[0], "'linear'", ...args.slice(2)].join(', ')})`;
    }
    if (name === 'outliers' && args[1] && unquote(args[1]).toLowerCase() !== 'mad') {
      todos.add(`Outliers were found with ${unquote(args[1])}, and are found by their distance from the median (MAD) now`);
      return `outliers(${[args[0], "'mad'", ...args.slice(2, 3)].join(', ')})`;
    }
    if (SMOOTHING.has(name)) {
      todos.add(`${name}() was left out: the graph shows the values themselves`);
      return args[0] ?? '';
    }
    return null;
  })
    .replace(/\.weighted\(\)/g, '')
    .replace(/\.rollup\(\s*(\d+)\s*\)/g, (_all, seconds: string, at: number, whole: string) => `.rollup(${/\.as_(?:count|rate)\(\)[^{}]*$/.test(whole.slice(0, at)) ? 'sum' : 'avg'}, ${seconds})`)
    .replace(/\.fill\(\s*(\d+)\s*\)/g, (_all, n: string) => (Number(n) ? `.fill(linear, ${n})` : '.fill(zero)'))
    .replace(/(?<=[{,(\s])([!-]?)([\w.@/-]+):(?=[,})\s])/g, (_all, not: string, key: string) => `${not ? '' : '!'}${key}:*`)
    .replace(/\bby\s*\{([^}]*)\}/g, (all, keys: string) => {
      const names = keys.split(',').map((k) => k.trim());
      if (names.length <= 10) return all;
      todos.add(`${names.length} groups became 10, the most a metric query has`);
      return `by {${names.slice(0, 10).join(',')}}`;
    })
    .replace(/\.rollup\(\s*(\w+)\s*,\s*['"]?(hourly|daily|weekly|monthly)['"]?[^)]*\)/g, (_all, agg: string, every: string) => `.rollup(${agg}, ${CALENDAR[every]})`);
  const parsed = tryParseMetricExpression(query);
  if (!parsed.ok) throw new Unsupported(`its metric query could not be converted (${parsed.error})`);
  return query;
}

/** Datadog measures spans in nanoseconds, Opsvorn in milliseconds. */
export const NANOSECONDS = 1e-6;
const milliseconds = (ns: string) => String(Number((Number(ns) * NANOSECONDS).toPrecision(9)));

/** Removes a term and the AND beside it. */
const without = (query: string, term: string) => query.replace(new RegExp(`(?:\\s*\\bAND\\s+)?(?<![\\w@.:-])${term}(?![\\w.])(?:\\s+AND\\b)?`, 'g'), ' ').trim();

export function spanSearch(query: string): string {
  return without(query, '@_(?:top_level|trace_root):1')
    .replace(/@duration:([<>]=?)?(\d+(?:\.\d+)?)(?![\w.])/g, (_all, op: string | undefined, n: string) => `@duration:${op ?? ''}${milliseconds(n)}`)
    .replace(/@duration:\[\s*(\d+(?:\.\d+)?)\s+TO\s+(\d+(?:\.\d+)?)\s*\]/gi, (_all, lo: string, hi: string) => `@duration:[${milliseconds(lo)} TO ${milliseconds(hi)}]`);
}

const EVENT_FIELDS: Record<string, string> = { sources: 'source', hosts: 'host', status: 'alert_type' };

/** Event searches as they are, and the older `sources:a,b tags:c,d priority:all` in today's words. */
export function eventSearch(query: string): string {
  return without(query, 'priority:all').replace(/"[^"]*"|(-?)([\w.@/-]+):("[^"]*"|\([^)]*\)|[^\s()]+)/g, (all, not: string, key: string | undefined, value: string) => {
    if (!key) return all;
    const values = /^["(]/.test(value) ? [value] : value.split(',').filter(Boolean);
    if (key === 'tags') return value.replace(/^"|"$/g, '').split(',').filter((t) => t.trim()).map((t) => `${not}${t.trim()}`).join(' ');
    return `${not}${EVENT_FIELDS[key] ?? key}:${values.length > 1 ? `(${values.join(' OR ')})` : values[0]}`;
  });
}

const LATENCY = /^p(50|75|90|95|99)$/;

/** The filter of a metric query as a search: `env:prod,!host:a,zone IN (b, c)` → `env:prod -host:a zone:(b OR c)`. */
export const filterSearch = (filter: string): string =>
  splitTop(filter, ',')
    .map((term) =>
      term
        .trim()
        .replace(/([!-]?)([\w.@/-]+)\s+(NOT\s+)?IN\s*\(([^)]*)\)/gi, (_all, not: string, key: string, negated: string | undefined, values: string) =>
          `${not || negated ? '-' : ''}${key}:(${values.split(',').map((v) => v.trim()).join(' OR ')})`)
        .replace(/(^|[\s(])!(?=\S)/g, '$1-'),
    )
    .filter((term) => term && term !== '*')
    .join(' ');

/**
 * Datadog keeps statistics of traces as metrics named `trace.<operation>.hits`, `.errors` and so on.
 * Opsvorn counts the spans themselves. Returns null when a query isn't about such a metric.
 */
export function traceMetric(text: string, todos: { add(todo: string): unknown }): (ShownQuery & { scale?: number }) | null {
  const m = /^\s*(\w+(?:\.\d+)?):trace\.([\w.-]+)\{([^}]*)\}(?:\s*by\s*\{([^}]*)\})?((?:\.\w+\([^)]*\))*)\s*$/.exec(text);
  if (!m) return null;
  const [, agg, name, filter, by, functions] = m as unknown as [string, string, string, string, string | undefined, string | undefined];
  const suffix = /\.(hits|errors|duration|apdex)(\.by_[\w.]+)?$/.exec(name);
  const operation = suffix ? name.slice(0, suffix.index) : name;
  const search = [`operation_name:${operation}`, filterSearch(filter)].filter(Boolean).join(' ');
  const groupBy = by?.split(',').map((t) => t.trim()).filter(Boolean).slice(0, 4);
  const base = { source: 'spans' as const, ...(groupBy?.length ? { groupBy } : {}) };
  todos.add('Trace metrics became counts of the spans themselves: check the operation names');
  if (suffix && functions?.includes('.as_rate(')) todos.add('Request rates per second became numbers of requests in each interval');
  if (suffix?.[1] === 'hits') return { ...base, query: search };
  if (suffix?.[1] === 'errors') return { ...base, query: `${search} status:error` };
  if (!suffix && LATENCY.test(agg)) return { ...base, query: search, measure: { agg: agg as MeasureAgg, field: '@duration' }, scale: 1000 };
  if ((!suffix || suffix[1] === 'duration') && ['avg', 'min', 'max'].includes(agg)) return { ...base, query: search, measure: { agg: agg as MeasureAgg, field: '@duration' }, scale: 1000 };
  throw new Unsupported(`the trace metric trace.${name} has no equivalent`);
}

export const usesTraceMetrics = (text: string) => /:trace\.[\w.-]+\{/.test(text);

/** The queries of a metric expression, and the expression with each of them replaced by a name: a, b and so on. */
export function splitExpression(text: string): { queries: string[]; formula: string } {
  const queries: string[] = [];
  const formula = text.replace(/\w+(?:\.\d+)?:[\w.-]+\{[^}]*\}(?:\s*by\s*\{[^}]*\})?(?:\.\w+\([^)]*\))*/g, (q) => {
    let i = queries.indexOf(q);
    if (i < 0) i = queries.push(q) - 1;
    return String.fromCharCode(97 + i);
  });
  return { queries, formula: formula.trim() };
}
