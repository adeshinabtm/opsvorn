// Metrics API types and helpers shared by the server and the web UI. The query language lives in
// shared/metrics-query.ts.
import type { MetricKind } from './telemetry';

export type { MetricKind };

/** Raw points are pre-aggregated into buckets of this size. */
export const RAW_BUCKET_MS = 10_000;
/** Rollups (kept longer, used for long ranges and old data). */
export const ROLLUP_BUCKET_MS = 300_000;
/** Most points returned per series; the step is widened beyond it. */
export const MAX_POINTS_PER_SERIES = 1500;
/** Series considered per metric query before grouping. */
export const MAX_SCANNED_SERIES = 5000;
export const DEFAULT_MAX_SERIES = 100;
export const MAX_RETURNED_SERIES = 500;

export const METRIC_LIMITS = {
  nameLength: 200,
  tags: 50,
  tagKeyLength: 100,
  tagValueLength: 200,
  /** Raw samples older than this are rejected. */
  maxPastMs: 3_600_000,
  /** Raw samples further in the future than this are rejected. */
  maxFutureMs: 600_000,
} as const;

// ---------------------------------------------------------------- query API

export interface MetricFormula {
  expression: string;
  alias?: string | null;
}

export interface MetricQueryRequest {
  /** A single expression (may combine several metric queries with arithmetic and functions). */
  query?: string;
  /** Named queries (a, b, c…) that formulas can reference. */
  queries?: Record<string, string>;
  formulas?: Array<string | MetricFormula>;
  /** Named queries to evaluate (for formulas) but not return. */
  hidden?: string[];
  /** Epoch milliseconds. */
  from: number;
  to: number;
  /** Requested step (bucket width) in milliseconds; widened when needed. */
  step?: number;
  maxSeries?: number;
}

export interface MetricSeriesStats {
  min: number | null;
  max: number | null;
  avg: number | null;
  last: number | null;
  sum: number | null;
  /** Points with a value. */
  count: number;
}

export type MetricBand = 'upper' | 'lower' | 'forecast';

export interface MetricSeries {
  /** Stable within a response, e.g. "a:host=web-1". */
  id: string;
  /** Query or formula name: "a", "b", "f1"… ("q" for a single inline expression). */
  query: string;
  /** The expression that produced the series. */
  expression: string;
  group: Record<string, string>;
  label: string;
  /** [epoch ms, value | null]; timestamps are bucket starts. */
  points: [number, number | null][];
  unit: string | null;
  /** Set on the extra series produced by anomalies() and forecast(). */
  band?: MetricBand | null;
  stats: MetricSeriesStats;
}

export interface MetricQueryResult {
  from: number;
  to: number;
  /** Resolved step in milliseconds. */
  step: number;
  /** How far apart (ms) counts are reported when that is regular and more than a step: graphs read better at such a step. */
  reportEvery?: number;
  series: MetricSeries[];
  warnings: string[];
  /** Which tables answered the query. */
  resolution: 'raw' | 'rollup' | 'mixed';
  tookMs: number;
}

export interface MetricQueryErrorBody {
  error: string;
  /** Character offset in the failing expression. */
  position?: number;
  /** Which query / formula failed ("a", "f1", "q"). */
  query?: string;
}

// ---------------------------------------------------------------- catalog API

export interface MetricNameSuggestion {
  name: string;
  type: MetricKind;
  unit: string | null;
}

export interface MetricCatalogEntry {
  name: string;
  type: MetricKind;
  unit: string | null;
  description: string | null;
  series: number;
  hosts: number;
  lastSeen: string | null;
  tagKeys: string[];
}

export interface MetricCatalogPage {
  metrics: MetricCatalogEntry[];
  nextCursor: string | null;
}

export interface MetricTagKey {
  key: string;
  /** Distinct values. */
  values: number;
  series: number;
}

export interface MetricTagValue {
  value: string;
  series: number;
}

export interface MetricDetail {
  name: string;
  type: MetricKind;
  unit: string | null;
  description: string | null;
  /** Whether metadata was saved for the metric (by a writer or an admin). */
  hasMetadata: boolean;
  series: number;
  activeSeries: number;
  hosts: number;
  firstSeen: string | null;
  lastSeen: string | null;
  tags: { key: string; distinct: number; values: MetricTagValue[] }[];
  /** Samples per minute over the last 10 minutes. */
  samplesPerMinute: number;
  /** Raw buckets written per minute over the last 10 minutes. */
  pointsPerMinute: number;
}

export interface MetricMetadataPatch {
  type?: MetricKind;
  unit?: string | null;
  description?: string | null;
}

export interface MetricVolume {
  totalSeries: number;
  /** Series seen in the last hour. */
  activeSeries: number;
  metrics: number;
  top: { name: string; type: MetricKind; series: number; activeSeries: number; hosts: number; topTag: { key: string; distinct: number } | null }[];
}

// ---------------------------------------------------------------- units

type UnitFamily = 'bytes' | 'bits' | 'time' | 'percent' | 'fraction' | 'currency' | 'other';

interface UnitInfo {
  family: UnitFamily;
  /** Multiplier to the family's base unit (bytes, bits, milliseconds). */
  scale: number;
  label: string;
}

const UNIT_ALIASES: Record<string, UnitInfo> = {};
function unit(names: string[], family: UnitFamily, scale: number, label: string) {
  for (const n of names) UNIT_ALIASES[n.toLowerCase()] = { family, scale, label };
}
unit(['byte', 'bytes', 'by', 'b'], 'bytes', 1, 'B');
unit(['kibibyte', 'kib', 'kiby', 'kilobyte', 'kb'], 'bytes', 1024, 'KiB');
unit(['mebibyte', 'mib', 'miby', 'megabyte', 'mb'], 'bytes', 1024 ** 2, 'MiB');
unit(['gibibyte', 'gib', 'giby', 'gigabyte', 'gb'], 'bytes', 1024 ** 3, 'GiB');
unit(['tebibyte', 'tib', 'tiby', 'terabyte', 'tb'], 'bytes', 1024 ** 4, 'TiB');
unit(['bit', 'bits'], 'bits', 1, 'bit');
unit(['nanosecond', 'nanoseconds', 'ns'], 'time', 1e-6, 'ns');
unit(['microsecond', 'microseconds', 'us', 'µs'], 'time', 1e-3, 'µs');
unit(['millisecond', 'milliseconds', 'ms'], 'time', 1, 'ms');
unit(['second', 'seconds', 's', 'sec'], 'time', 1000, 's');
unit(['minute', 'minutes', 'min'], 'time', 60_000, 'min');
unit(['hour', 'hours', 'h'], 'time', 3_600_000, 'h');
unit(['day', 'days', 'd'], 'time', 86_400_000, 'd');
unit(['percent', 'percentage', '%'], 'percent', 1, '%');
unit(['fraction', 'ratio'], 'fraction', 1, '%');
unit(['usd', 'dollar', 'dollars', '$'], 'currency', 1, '$');

/** Units offered by the metadata editor. */
export const COMMON_METRIC_UNITS = [
  'byte',
  'kibibyte',
  'mebibyte',
  'gibibyte',
  'bit',
  'nanosecond',
  'microsecond',
  'millisecond',
  'second',
  'minute',
  'hour',
  'percent',
  'fraction',
  'USD',
  'request',
  'error',
  'connection',
  'query',
  'operation',
  'message',
  'event',
  'packet',
  'process',
  'thread',
  'core',
  'byte/second',
  'request/second',
] as const;

function describeUnit(u: string | null | undefined): { info: UnitInfo | null; perSecond: boolean; raw: string } | null {
  if (!u) return null;
  let raw = u.trim();
  if (!raw || raw === '1') return null;
  let perSecond = false;
  const m = /^(.+?)\s*\/\s*(s|sec|second)$/i.exec(raw);
  if (m) {
    perSecond = true;
    raw = m[1]!;
  }
  raw = raw.replace(/^\{(.+)\}$/, '$1');
  return { info: UNIT_ALIASES[raw.toLowerCase()] ?? null, perSecond, raw };
}

/** The family used to pick an axis formatter ("bytes", "time"…); null for plain numbers. */
export function unitFamily(u: string | null | undefined): UnitFamily | null {
  const d = describeUnit(u);
  return d ? (d.info?.family ?? 'other') : null;
}

/** Compact number: 1234 → "1.23k", 0.000123 → "0.000123", 12.5 → "12.5". */
export function compactNumber(v: number, digits = 3): string {
  if (!Number.isFinite(v)) return String(v);
  const abs = Math.abs(v);
  if (abs === 0) return '0';
  const units: Array<[number, string]> = [
    [1e15, 'P'],
    [1e12, 'T'],
    [1e9, 'G'],
    [1e6, 'M'],
    [1e3, 'k'],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size) return `${trimNumber(v / size, digits)}${suffix}`;
  }
  if (abs < 1e-4) return v.toExponential(1);
  return trimNumber(v, digits);
}

function trimNumber(v: number, digits: number): string {
  const abs = Math.abs(v);
  const decimals = abs >= 100 ? Math.max(0, digits - 3) : abs >= 10 ? Math.max(0, digits - 2) : abs >= 1 ? digits - 1 : Math.min(6, digits + Math.ceil(-Math.log10(abs)) - 1);
  return Number(v.toFixed(Math.max(0, decimals))).toString();
}

function formatBytesValue(bytes: number): string {
  const abs = Math.abs(bytes);
  const steps = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let i = 0;
  let v = bytes;
  while (Math.abs(v) >= 1024 && i < steps.length - 1) {
    v /= 1024;
    i++;
  }
  return abs === 0 ? '0 B' : `${trimNumber(v, 3)} ${steps[i]}`;
}

/** Dollars: cents from a cent up ("$0.16", "$12.50"), compact above a thousand ("$1.23k"), significant digits below a cent. */
function formatCurrencyValue(v: number): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs === 0) return '$0';
  if (abs >= 1000) return `${sign}$${compactNumber(abs)}`;
  if (abs >= 0.01) return `${sign}$${abs.toFixed(2)}`;
  return `${sign}$${compactNumber(abs)}`;
}

function formatTimeValue(ms: number): string {
  const abs = Math.abs(ms);
  if (abs === 0) return '0';
  if (abs < 1e-3) return `${trimNumber(ms * 1e6, 3)} ns`;
  if (abs < 1) return `${trimNumber(ms * 1e3, 3)} µs`;
  if (abs < 1000) return `${trimNumber(ms, 3)} ms`;
  if (abs < 60_000) return `${trimNumber(ms / 1000, 3)} s`;
  if (abs < 3_600_000) return `${trimNumber(ms / 60_000, 3)} min`;
  if (abs < 86_400_000) return `${trimNumber(ms / 3_600_000, 3)} h`;
  return `${trimNumber(ms / 86_400_000, 3)} d`;
}

const UNCOUNTED = /^(.{1,3}|.*s|.*hertz|.*ps|celsius|fahrenheit|kelvin|load|garbage collection)$/i;
const SHORT_COUNTED = new Set(['row', 'key', 'job', 'pod', 'hit', 'get', 'set', 'vm']);

/** "query" → "queries"; abbreviations, plurals and units of measurement stay as they are. */
function pluralUnit(word: string): string {
  if (/^(process|miss|class|bus)$/i.test(word)) return `${word}es`;
  if (!/^[a-z][a-z _-]*$/i.test(word) || (UNCOUNTED.test(word) && !SHORT_COUNTED.has(word.toLowerCase()))) return word;
  if (/[^aeiou]y$/i.test(word)) return `${word.slice(0, -1)}ies`;
  return /(x|z|ch|sh)$/i.test(word) ? `${word}es` : `${word}s`;
}

/** Formats a value in a metric's unit: 1536 byte → "1.5 KiB", 0.25 second → "250 ms", 12 request → "12 requests". */
export function formatMetricValue(v: number | null | undefined, u?: string | null): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '—';
  const d = describeUnit(u);
  const suffix = d?.perSecond ? '/s' : '';
  if (!d) return compactNumber(v);
  const info = d.info;
  if (!info) return `${compactNumber(v)} ${Math.abs(v) === 1 ? d.raw : pluralUnit(d.raw)}${suffix}`;
  switch (info.family) {
    case 'bytes':
      return formatBytesValue(v * info.scale) + suffix;
    case 'bits':
      return `${compactNumber(v)} bit${suffix}`;
    case 'time':
      return formatTimeValue(v * info.scale) + suffix;
    case 'percent':
      return `${trimNumber(v, 3)}%`;
    case 'fraction':
      return `${trimNumber(v * 100, 3)}%`;
    case 'currency':
      return formatCurrencyValue(v) + suffix;
    default:
      return `${compactNumber(v)} ${info.label}${suffix}`;
  }
}

/** [smallest magnitude in ms, unit size in ms, label]: minutes and longer only once there are two of them. */
const TIME_SCALES: Array<[number, number, string]> = [
  [2 * 86_400_000, 86_400_000, 'd'],
  [2 * 3_600_000, 3_600_000, 'h'],
  [2 * 60_000, 60_000, 'min'],
  [1000, 1000, 's'],
  [1, 1, 'ms'],
  [1e-3, 1e-3, 'µs'],
  [0, 1e-6, 'ns'],
];

export interface MetricChartScale {
  /** Multiply plotted values by this so axis ticks are round numbers in the display unit. */
  factor: number;
  /** Formats a scaled value compactly, without spaces that a narrow axis could wrap on. */
  format: (v: number) => string;
  /** Unit left out of the formatted values ("requests/s"), to show next to the chart; null when the values carry it. */
  caption: string | null;
}

/**
 * How to plot values of one unit whose largest magnitude is `maxAbs`: bytes and durations are scaled into a
 * single display unit for the whole chart (GiB, s…) so the axis ticks land on round numbers, and word units
 * ("request", "message") are dropped from tick labels and returned as a caption instead.
 */
export function metricChartScale(u: string | null | undefined, maxAbs: number): MetricChartScale {
  const d = describeUnit(u);
  const suffix = d?.perSecond ? '/s' : '';
  const compact = (text: string) => text.replace(/ /g, '\u00a0');
  const info = d?.info;
  const max = Number.isFinite(maxAbs) ? Math.abs(maxAbs) : 0;
  if (info?.family === 'bytes') {
    const steps = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
    let i = 0;
    while (i < steps.length - 1 && max * info.scale >= 1024 ** (i + 1)) i++;
    return { factor: info.scale / 1024 ** i, format: (v) => compact(`${trimNumber(v, 3)} ${steps[i]}${suffix}`), caption: null };
  }
  if (info?.family === 'time') {
    const ms = max * info.scale;
    const [, unitMs, label] = ms > 0 ? TIME_SCALES.find(([least]) => ms >= least)! : [0, info.scale, info.label];
    return { factor: info.scale / unitMs, format: (v) => compact(`${trimNumber(v, 3)} ${label}${suffix}`), caption: null };
  }
  if (info?.family === 'percent') return { factor: 1, format: (v) => `${trimNumber(v, 3)}%`, caption: null };
  if (info?.family === 'fraction') return { factor: 100, format: (v) => `${trimNumber(v, 3)}%`, caption: null };
  if (info?.family === 'currency') return { factor: 1, format: (v) => formatCurrencyValue(v) + suffix, caption: null };
  return { factor: 1, format: (v) => compactNumber(v) + suffix, caption: d ? (info?.label ?? pluralUnit(d.raw)) + suffix : null };
}

/** Short axis label such as "ms", "KiB/s" or "%". */
export function unitLabel(u: string | null | undefined): string | null {
  const d = describeUnit(u);
  if (!d) return null;
  return (d.info?.label ?? d.raw) + (d.perSecond ? '/s' : '');
}
