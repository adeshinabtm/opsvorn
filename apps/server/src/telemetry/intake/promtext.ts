// Prometheus text exposition format (version 0.0.4) and the OpenMetrics 1.0 text format, plus the
// conversion of a parsed exposition into Opsvorn metric samples (used by scraping).
//
//   # HELP http_requests_total Requests served.
//   # TYPE http_requests_total counter
//   http_requests_total{method="get",code="200"} 1027 1395066363000
//
// Also accepted: UTF-8 metric and label names in quotes (`{"my.metric","my.label"="v"} 1`),
// NaN/±Inf values, and OpenMetrics extras (`# UNIT`, `# EOF`, `_created` series, exemplars).
import type { MetricSample } from '../types';
import { type CumulativeTracker, explicitSnapshot, summarizeHistogram } from './cumulative';

export type PromType = 'counter' | 'gauge' | 'histogram' | 'gaugehistogram' | 'summary' | 'info' | 'stateset' | 'untyped' | 'unknown';

const TYPES = new Set<PromType>(['counter', 'gauge', 'histogram', 'gaugehistogram', 'summary', 'info', 'stateset', 'untyped', 'unknown']);

export interface PromFamily {
  name: string;
  type: PromType;
  help: string | null;
  unit: string | null;
}

export interface PromSample {
  /** Full sample name, e.g. `http_request_duration_seconds_bucket`. */
  name: string;
  labels: Record<string, string>;
  value: number;
  /** Explicit sample timestamp (epoch ms), when the exposition has one. */
  timestampMs: number | null;
}

export interface PromParse {
  families: Map<string, PromFamily>;
  samples: PromSample[];
  /** First few problems, as "line N: message". */
  errors: string[];
  /** Lines that could not be parsed. */
  errorCount: number;
}

export interface PromParseOptions {
  /** OpenMetrics: timestamps are in seconds and exemplars may follow the value. */
  openMetrics?: boolean;
  /** Parsing stops with an error after this many samples. */
  maxSamples?: number;
}

const MAX_ERRORS = 5;

export class SampleLimitError extends Error {
  constructor(limit: number) {
    super(`The exposition has more than ${limit.toLocaleString('en-US')} samples`);
  }
}

/** True for an OpenMetrics content type. */
export function isOpenMetrics(contentType: string | null | undefined): boolean {
  return Boolean(contentType && /application\/openmetrics-text/i.test(contentType));
}

const FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** A Go-style float: decimal, NaN or ±Inf (case-insensitive). */
export function parsePromFloat(s: string): number | null {
  if (FLOAT_RE.test(s)) return Number(s);
  switch (s.toLowerCase()) {
    case 'nan':
      return NaN;
    case 'inf':
    case '+inf':
    case 'infinity':
    case '+infinity':
      return Infinity;
    case '-inf':
    case '-infinity':
      return -Infinity;
    default:
      return null;
  }
}

const isSpace = (c: string | undefined) => c === ' ' || c === '\t';
const isNameStart = (c: string) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === ':';
const isNameChar = (c: string) => isNameStart(c) || (c >= '0' && c <= '9');

class LineError extends Error {}

/** Reads a double-quoted string starting at `i` (the opening quote); returns the value and the index after it. */
function readQuoted(line: string, i: number): [string, number] {
  let out = '';
  for (let j = i + 1; j < line.length; j++) {
    const c = line[j]!;
    if (c === '"') return [out, j + 1];
    if (c === '\\') {
      const n = line[++j];
      if (n === 'n') out += '\n';
      else if (n === '\\' || n === '"') out += n;
      else out += `\\${n ?? ''}`;
    } else out += c;
  }
  throw new LineError('unterminated quoted string');
}

function readName(line: string, i: number, labelName = false): [string, number] {
  let j = i;
  while (j < line.length && (labelName ? isNameChar(line[j]!) && line[j] !== ':' : isNameChar(line[j]!))) j++;
  if (j === i || !isNameStart(line[i]!) || (labelName && line[i] === ':')) throw new LineError(labelName ? 'invalid label name' : 'invalid metric name');
  return [line.slice(i, j), j];
}

const skipSpaces = (line: string, i: number) => {
  while (isSpace(line[i])) i++;
  return i;
};

function parseSampleLine(line: string, openMetrics: boolean): PromSample {
  let i = skipSpaces(line, 0);
  let name = '';
  const labels: Record<string, string> = {};
  if (line[i] !== '{') [name, i] = readName(line, i);
  const afterName = skipSpaces(line, i);
  const hasLabels = line[afterName] === '{';
  if (hasLabels) {
    i = afterName + 1;
    let first = true;
    for (;;) {
      i = skipSpaces(line, i);
      if (line[i] === '}') {
        i++;
        break;
      }
      let key: string;
      let quotedKey = false;
      if (line[i] === '"') {
        [key, i] = readQuoted(line, i);
        quotedKey = true;
      } else [key, i] = readName(line, i, true);
      i = skipSpaces(line, i);
      if (line[i] === '=') {
        i = skipSpaces(line, i + 1);
        if (line[i] !== '"') throw new LineError(`label "${key}" has an unquoted value`);
        let value: string;
        [value, i] = readQuoted(line, i);
        if (Object.hasOwn(labels, key)) throw new LineError(`duplicate label "${key}"`);
        labels[key] = value;
      } else if (quotedKey && first && !name) {
        // A quoted metric name inside the braces (UTF-8 names).
        name = key;
      } else throw new LineError(`expected "=" after label "${key}"`);
      first = false;
      i = skipSpaces(line, i);
      if (line[i] === ',') {
        i++;
        continue;
      }
      if (line[i] === '}') {
        i++;
        break;
      }
      throw new LineError('expected "," or "}" in the label set');
    }
  }
  if (!name) throw new LineError('missing metric name');
  if (!hasLabels && !isSpace(line[i])) throw new LineError('invalid metric name');
  i = skipSpaces(line, i);
  if (i >= line.length) throw new LineError('missing value');
  let end = i;
  while (end < line.length && !isSpace(line[end])) end++;
  const value = parsePromFloat(line.slice(i, end));
  if (value === null) throw new LineError(`invalid value "${line.slice(i, end).slice(0, 40)}"`);
  i = skipSpaces(line, end);
  let timestampMs: number | null = null;
  if (i < line.length && line[i] !== '#') {
    end = i;
    while (end < line.length && !isSpace(line[end])) end++;
    const raw = line.slice(i, end);
    if (openMetrics) {
      const sec = parsePromFloat(raw);
      if (sec === null || !Number.isFinite(sec)) throw new LineError(`invalid timestamp "${raw.slice(0, 40)}"`);
      timestampMs = Math.round(sec * 1000);
    } else {
      if (!/^-?\d+$/.test(raw)) throw new LineError(`invalid timestamp "${raw.slice(0, 40)}"`);
      timestampMs = Number(raw);
    }
    i = skipSpaces(line, end);
  }
  // Anything left must be an exemplar (`# {trace_id="…"} 0.5`), which is ignored.
  if (i < line.length && line[i] !== '#') throw new LineError('unexpected text after the sample');
  return { name, labels, value, timestampMs };
}

/** `# HELP name text` / `# TYPE name type` / `# UNIT name unit`; returns [name, rest]. */
function splitMetaLine(rest: string): [string, string] {
  let i = skipSpaces(rest, 0);
  let name: string;
  if (rest[i] === '"') [name, i] = readQuoted(rest, i);
  else [name, i] = readName(rest, i);
  if (i < rest.length && !isSpace(rest[i])) throw new LineError('invalid metric name');
  return [name, rest.slice(skipSpaces(rest, i))];
}

const unescapeHelp = (s: string) => s.replace(/\\(\\|n)/g, (_m, c: string) => (c === 'n' ? '\n' : '\\'));

export function parsePromText(text: string, opts: PromParseOptions = {}): PromParse {
  const families = new Map<string, PromFamily>();
  const samples: PromSample[] = [];
  const errors: string[] = [];
  let errorCount = 0;
  const family = (name: string) => {
    let f = families.get(name);
    if (!f) {
      f = { name, type: 'untyped', help: null, unit: null };
      families.set(name, f);
    }
    return f;
  };
  let start = 0;
  let lineNo = 0;
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    let line = text.slice(start, end);
    start = end + 1;
    lineNo++;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    try {
      const first = skipSpaces(line, 0);
      if (first >= line.length) continue;
      if (line[first] === '#') {
        const m = /^#[ \t]*(HELP|TYPE|UNIT|EOF)(?:[ \t]+|$)(.*)$/.exec(line.slice(first));
        if (!m) continue;
        if (m[1] === 'EOF') break;
        const [name, rest] = splitMetaLine(m[2]!);
        if (m[1] === 'HELP') family(name).help = unescapeHelp(rest);
        else if (m[1] === 'UNIT') family(name).unit = rest.trim() || null;
        else {
          const t = rest.trim().toLowerCase() as PromType;
          if (!TYPES.has(t)) throw new LineError(`unknown metric type "${rest.trim().slice(0, 40)}"`);
          family(name).type = t;
        }
        continue;
      }
      samples.push(parseSampleLine(line, Boolean(opts.openMetrics)));
      if (opts.maxSamples && samples.length > opts.maxSamples) throw new SampleLimitError(opts.maxSamples);
    } catch (err) {
      if (!(err instanceof LineError)) throw err;
      errorCount++;
      if (errors.length < MAX_ERRORS) errors.push(`line ${lineNo}: ${err.message}`);
    }
    if (end === text.length) break;
  }
  return { families, samples, errors, errorCount };
}

// ---------------------------------------------------------------- families

const SUFFIXES: Partial<Record<PromType, string[]>> = {
  counter: ['_total', '_created'],
  histogram: ['_bucket', '_count', '_sum', '_created'],
  gaugehistogram: ['_bucket', '_gcount', '_gsum'],
  summary: ['_count', '_sum', '_created'],
  info: ['_info'],
};

/** The family a sample belongs to and the suffix it carries ('' for the family's own name). */
export function familyOf(sampleName: string, families: Map<string, PromFamily>): { family: PromFamily | null; suffix: string } {
  const exact = families.get(sampleName);
  if (exact && exact.type !== 'untyped') return { family: exact, suffix: '' };
  const us = sampleName.lastIndexOf('_');
  if (us > 0) {
    const suffix = sampleName.slice(us);
    const base = families.get(sampleName.slice(0, us));
    if (base && SUFFIXES[base.type]?.includes(suffix)) return { family: base, suffix };
  }
  return { family: exact ?? null, suffix: '' };
}

/** Distinct metric families among the samples. */
export function countFamilies(parse: PromParse): number {
  const seen = new Set<string>();
  for (const s of parse.samples) seen.add(familyOf(s.name, parse.families).family?.name ?? s.name);
  return seen.size;
}

// ---------------------------------------------------------------- conversion

export interface PromConvertOptions {
  tracker: CumulativeTracker;
  /** Prefix of cumulative-state keys, unique per target (e.g. "scrape|<id>|"). */
  seriesPrefix: string;
  /** Time used for samples without a timestamp. */
  now: number;
  /** Prepended to every metric name (e.g. "myapp." or "myapp_"). */
  metricPrefix?: string | null;
  /** Labels added to every series (e.g. job/instance); exposed labels of the same name become `exported_<name>`. */
  targetLabels?: Record<string, string>;
  /** Tags added to every series, overriding exposed labels. */
  tags?: Record<string, string>;
  host?: string | null;
}

export interface PromConverted {
  records: MetricSample[];
  invalid: number;
  errors: string[];
}

const labelsKey = (labels: Record<string, string>) =>
  Object.keys(labels)
    .sort()
    .map((k) => `${k}\u0001${labels[k]}`)
    .join('\u0002');

function without(labels: Record<string, string>, key: string): Record<string, string> {
  if (!Object.hasOwn(labels, key)) return labels;
  const out = { ...labels };
  delete out[key];
  return out;
}

/** Joins a configured prefix and a metric name ("app" + "up" → "app.up"; "app_" + "up" → "app_up"). */
export function prefixMetric(prefix: string | null | undefined, name: string): string {
  if (!prefix) return name;
  return /[._:]$/.test(prefix) ? prefix + name : `${prefix}.${name}`;
}

type Push = (
  kind: MetricSample['kind'],
  name: string,
  ts: number,
  value: number,
  labels: Record<string, string>,
  family: PromFamily | null,
  summary?: MetricSample['summary'],
) => void;

interface HistogramGroup {
  family: PromFamily;
  name: string;
  labels: Record<string, string>;
  buckets: Array<[number, number]>;
  count: number | null;
  sum: number | null;
  ts: number;
  createdMs: number;
}

interface SummaryGroup {
  family: PromFamily;
  name: string;
  labels: Record<string, string>;
  quantiles: Array<[number, number]>;
  count: number | null;
  sum: number | null;
  ts: number;
  createdMs: number;
}

/**
 * Converts parsed samples: counters become deltas (`count`) through the tracker, histograms and
 * summaries become `distribution` summaries (plus `<name>.quantile` gauges tagged `quantile:<q>`),
 * everything else is a gauge. Non-finite values are skipped.
 */
export function convertPromSamples(parse: PromParse, o: PromConvertOptions): PromConverted {
  const out: PromConverted = { records: [], invalid: 0, errors: [] };
  const host = o.host ?? null;
  const note = (msg: string) => {
    out.invalid++;
    if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
  };
  const tagsOf = (labels: Record<string, string>): Record<string, string> => {
    const tags: Record<string, string> = { ...labels };
    for (const [k, v] of Object.entries(o.targetLabels ?? {})) {
      if (Object.hasOwn(tags, k)) tags[`exported_${k}`] = tags[k]!;
      tags[k] = v;
    }
    return Object.assign(tags, o.tags ?? {});
  };
  const push: Push = (kind, name, ts, value, labels, family, summary) => {
    const rec: MetricSample = { name: prefixMetric(o.metricPrefix, name), kind, timestamp: ts, value, tags: tagsOf(labels), host };
    if (summary) rec.summary = summary;
    if (family?.unit) rec.unit = family.unit;
    if (family?.help) rec.description = family.help.slice(0, 500);
    out.records.push(rec);
  };
  const stateKey = (name: string, labels: Record<string, string>) => `${o.seriesPrefix}${name}|${labelsKey(labels)}`;

  // OpenMetrics `<family>_created` series give the start time of counters, histograms and summaries.
  const created = new Map<string, number>();
  for (const s of parse.samples) {
    const { family, suffix } = familyOf(s.name, parse.families);
    if (family && suffix === '_created' && Number.isFinite(s.value)) created.set(`${family.name}|${labelsKey(s.labels)}`, s.value * 1000);
  }
  const createdOf = (familyName: string, labels: Record<string, string>) => created.get(`${familyName}|${labelsKey(labels)}`) ?? 0;

  const histograms = new Map<string, HistogramGroup>();
  const summaries = new Map<string, SummaryGroup>();

  for (const s of parse.samples) {
    const { family, suffix } = familyOf(s.name, parse.families);
    const type = family?.type ?? 'untyped';
    const ts = s.timestampMs ?? o.now;
    if (suffix === '_created') continue;
    switch (type) {
      case 'counter': {
        if (!Number.isFinite(s.value) || s.value < 0) {
          if (!Number.isNaN(s.value)) note(`counter "${s.name}" has an invalid value`);
          continue;
        }
        const delta = o.tracker.counter(stateKey(s.name, s.labels), s.value, ts, createdOf(family!.name, s.labels));
        if (delta !== null) push('count', s.name, ts, delta, s.labels, family);
        continue;
      }
      case 'histogram': {
        const labels = suffix === '_bucket' ? without(s.labels, 'le') : s.labels;
        const key = `${family!.name}|${labelsKey(labels)}`;
        let g = histograms.get(key);
        if (!g) {
          g = { family: family!, name: family!.name, labels, buckets: [], count: null, sum: null, ts, createdMs: createdOf(family!.name, labels) };
          histograms.set(key, g);
        }
        if (suffix === '_bucket') {
          const le = parsePromFloat(s.labels.le ?? '');
          if (le === null || Number.isNaN(le)) note(`histogram "${family!.name}" has a bucket without a valid "le" label`);
          else g.buckets.push([le, s.value]);
        } else if (suffix === '_count') g.count = s.value;
        else if (suffix === '_sum') g.sum = s.value;
        continue;
      }
      case 'summary': {
        const labels = suffix === '' ? without(s.labels, 'quantile') : s.labels;
        const key = `${family!.name}|${labelsKey(labels)}`;
        let g = summaries.get(key);
        if (!g) {
          g = { family: family!, name: family!.name, labels, quantiles: [], count: null, sum: null, ts, createdMs: createdOf(family!.name, labels) };
          summaries.set(key, g);
        }
        if (suffix === '') {
          const q = parsePromFloat(s.labels.quantile ?? '');
          if (q === null || !Number.isFinite(q)) note(`summary "${family!.name}" has a sample without a valid "quantile" label`);
          else g.quantiles.push([q, s.value]);
        } else if (suffix === '_count') g.count = s.value;
        else if (suffix === '_sum') g.sum = s.value;
        continue;
      }
      default:
        // Gauges, untyped and unknown samples, info/stateset series and gauge histogram parts.
        if (Number.isFinite(s.value)) push('gauge', s.name, ts, s.value, s.labels, family);
        else if (!Number.isNaN(s.value)) note(`"${s.name}" has an infinite value`);
    }
  }

  for (const g of histograms.values()) convertHistogram(g, o, stateKey, push, note);
  for (const g of summaries.values()) {
    for (const [q, v] of g.quantiles) if (Number.isFinite(v)) push('gauge', `${g.name}.quantile`, g.ts, v, { ...g.labels, quantile: String(q) }, g.family);
    if (g.count === null || !Number.isFinite(g.count) || g.count < 0) continue;
    const sum = g.sum !== null && Number.isFinite(g.sum) ? g.sum : 0;
    const dCount = o.tracker.counter(`${stateKey(g.name, g.labels)}|count`, g.count, g.ts, g.createdMs);
    const dSum = o.tracker.counter(`${stateKey(g.name, g.labels)}|sum`, sum, g.ts, g.createdMs);
    if (dCount === null || dSum === null || dCount <= 0) continue;
    const mean = dSum / dCount;
    const q0 = g.quantiles.find(([q]) => q === 0)?.[1];
    const q1 = g.quantiles.find(([q]) => q === 1)?.[1];
    const min = q0 !== undefined && Number.isFinite(q0) ? Math.min(q0, mean) : mean;
    const max = q1 !== undefined && Number.isFinite(q1) ? Math.max(q1, mean) : mean;
    push('distribution', g.name, g.ts, mean, g.labels, g.family, { count: dCount, sum: dSum, min, max });
  }
  return out;
}

function convertHistogram(
  g: HistogramGroup,
  o: PromConvertOptions,
  stateKey: (name: string, labels: Record<string, string>) => string,
  push: Push,
  note: (msg: string) => void,
): void {
  const buckets = g.buckets.sort((a, b) => a[0] - b[0]);
  const inf = buckets.length && buckets.at(-1)![0] === Infinity ? buckets.pop()![1] : null;
  const total = g.count ?? inf;
  if (total === null || !Number.isFinite(total) || total < 0) {
    if (buckets.length || g.sum !== null) note(`histogram "${g.name}" has no count`);
    return;
  }
  const bounds: number[] = [];
  const counts: number[] = [];
  let prev = 0;
  for (const [le, cum] of buckets) {
    if (!Number.isFinite(cum) || cum < prev) {
      note(`histogram "${g.name}" has decreasing bucket counts`);
      return;
    }
    if (bounds.length && bounds.at(-1) === le) continue;
    bounds.push(le);
    counts.push(cum - prev);
    prev = cum;
  }
  counts.push(Math.max(0, total - prev));
  const snap = explicitSnapshot({ count: total, sum: g.sum !== null && Number.isFinite(g.sum) ? g.sum : null, min: null, max: null, bounds, counts });
  const delta = o.tracker.histogram(stateKey(g.name, g.labels), snap, g.ts, g.createdMs);
  const summary = delta && summarizeHistogram(delta);
  if (summary) push('distribution', g.name, g.ts, summary.sum / summary.count, g.labels, g.family, summary);
}
