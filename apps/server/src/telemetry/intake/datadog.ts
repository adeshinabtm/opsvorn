// Datadog-compatible intake: metric series (v1 JSON, v2 JSON and protobuf), distribution points,
// sketches, service check runs and logs (JSON object/array, NDJSON and plain text).
import { HttpError } from '../../lib/util';
import { statusFrom } from '../logs/values';
import type { MetricSampleInput } from '../metrics/store';
import type { LogInput, MetricSample } from '../types';
import { decimalIdToHex, isObject, normalizeSpanId, normalizeTraceId, parseTagList, parseTimestamp, scaleEpoch } from './common';
import { rangesLayout } from './cumulative';
import { falcoAlert } from './falco';
import type { Converted } from './otlp-convert';
import { ProtoReader, WireType } from './protobuf';

const { VARINT, I64, LEN } = WireType;
const MAX_ERRORS = 5;

// The Datadog Agent's DDSketch layout: γ = 1 + 2ε with ε = 1/128, and key k holds the values whose
// log base γ rounds to k − bias, where the bias gives the smallest tracked value (1e-9) key 1.
const SKETCH_LN_GAMMA = Math.log1p(2 / 128);
const SKETCH_BIAS = 1 - Math.floor(Math.log(1e-9) / SKETCH_LN_GAMMA);

/** Value range of a DDSketch key (negative keys mirror positive ones, key 0 is exactly zero). */
function sketchKeyRange(k: number): { lo: number; hi: number } {
  if (k === 0) return { lo: 0, hi: 0 };
  const e = Math.abs(k) - SKETCH_BIAS;
  const lo = Math.exp((e - 0.5) * SKETCH_LN_GAMMA);
  const hi = Math.exp((e + 0.5) * SKETCH_LN_GAMMA);
  return k > 0 ? { lo, hi } : { lo: -hi, hi: -lo };
}

function noteError(out: Converted<unknown>, msg: string): void {
  out.invalid++;
  if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
}

/** Datadog timestamps are epoch seconds; tolerate milliseconds. Missing/zero → now. */
function seconds(raw: unknown, now: number): number {
  const n = typeof raw === 'string' ? Number(raw) : raw;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? scaleEpoch(n) : now;
}

function seriesKind(type: unknown): MetricSample['kind'] {
  if (type === 1 || type === 'count' || type === 'COUNT') return 'count';
  if (type === 2 || type === 'rate' || type === 'RATE') return 'rate';
  return 'gauge';
}

/** Splits "host" resources (and device tags) out of a series' tags. */
function seriesTags(rawTags: unknown, extra: Record<string, string>): { tags: Record<string, string>; host: string | null } {
  const tags = parseTagList(rawTags, {});
  Object.assign(tags, extra);
  let host: string | null = null;
  if (tags.host !== undefined && tags.host !== '') {
    host = tags.host;
    delete tags.host;
  }
  return { tags, host };
}

function seriesList(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (!isObject(body)) throw new HttpError(400, 'Expected a JSON object with "series"');
  if (body.series !== undefined && !Array.isArray(body.series)) throw new HttpError(400, '"series" must be an array');
  return (body.series as unknown[] | undefined) ?? [];
}

/** POST /api/v1/series: {series: [{metric, points: [[ts, value]], type, interval, host, tags, device}]} */
export function parseSeriesV1(body: unknown, now = Date.now()): Converted<MetricSample> {
  const out: Converted<MetricSample> = { records: [], invalid: 0, errors: [] };
  for (const s of seriesList(body)) {
    if (!isObject(s) || typeof s.metric !== 'string' || !s.metric.trim()) {
      noteError(out, 'series without a metric name');
      continue;
    }
    const extra: Record<string, string> = {};
    if (typeof s.device === 'string' && s.device) extra.device = s.device;
    const { tags, host } = seriesTags(s.tags, extra);
    const kind = seriesKind(s.type);
    const h = typeof s.host === 'string' && s.host ? s.host : host;
    for (const p of Array.isArray(s.points) ? s.points : []) {
      const [ts, value] = Array.isArray(p) ? p : [];
      const v = typeof value === 'string' ? Number(value) : value;
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        if (value !== null) noteError(out, `"${s.metric}" has a non-numeric point`);
        continue;
      }
      out.records.push({ name: s.metric.trim(), kind, timestamp: seconds(ts, now), value: v, tags: { ...tags }, host: h });
    }
  }
  return out;
}

function resourcesOf(resources: unknown, tags: Record<string, string>): string | null {
  let host: string | null = null;
  for (const r of Array.isArray(resources) ? resources : []) {
    if (!isObject(r) || typeof r.name !== 'string' || !r.name) continue;
    const type = typeof r.type === 'string' ? r.type : '';
    if (type === 'host') host = r.name;
    else if (type) tags[type] = r.name;
  }
  return host;
}

/** POST /api/v2/series (JSON): {series: [{metric, type, points: [{timestamp, value}], resources, tags, unit}]} */
export function parseSeriesV2Json(body: unknown, now = Date.now()): Converted<MetricSample> {
  const out: Converted<MetricSample> = { records: [], invalid: 0, errors: [] };
  for (const s of seriesList(body)) {
    if (!isObject(s) || typeof s.metric !== 'string' || !s.metric.trim()) {
      noteError(out, 'series without a metric name');
      continue;
    }
    const { tags, host: tagHost } = seriesTags(s.tags, {});
    const host = resourcesOf(s.resources, tags) ?? tagHost;
    const kind = seriesKind(s.type);
    const unit = typeof s.unit === 'string' && s.unit ? s.unit : null;
    for (const p of Array.isArray(s.points) ? s.points : []) {
      const value = isObject(p) ? (typeof p.value === 'string' ? Number(p.value) : p.value) : undefined;
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        noteError(out, `"${s.metric}" has a non-numeric point`);
        continue;
      }
      out.records.push({ name: s.metric.trim(), kind, timestamp: seconds((p as Record<string, unknown>).timestamp, now), value, tags: { ...tags }, host, unit });
    }
  }
  return out;
}

/** POST /api/v2/series (protobuf MetricPayload, as sent by the Datadog Agent). */
export function decodeSeriesV2Proto(buf: Uint8Array, now = Date.now()): Converted<MetricSample> {
  const out: Converted<MetricSample> = { records: [], invalid: 0, errors: [] };
  const r = new ProtoReader(buf);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f !== 1 || w !== LEN) {
      r.skip(w, f);
      continue;
    }
    const s = r.message();
    let metric = '';
    let type = 0;
    let unit = '';
    const tagList: string[] = [];
    const resources: Array<{ type: string; name: string }> = [];
    const points: Array<{ value: number; ts: number }> = [];
    while (!s.done) {
      const [sf, sw] = s.tag();
      if (sf === 1 && sw === LEN) {
        const res = s.message();
        const item = { type: '', name: '' };
        while (!res.done) {
          const [rf, rw] = res.tag();
          if (rf === 1 && rw === LEN) item.type = res.string();
          else if (rf === 2 && rw === LEN) item.name = res.string();
          else res.skip(rw, rf);
        }
        resources.push(item);
      } else if (sf === 2 && sw === LEN) metric = s.string();
      else if (sf === 3 && sw === LEN) tagList.push(s.string());
      else if (sf === 4 && sw === LEN) {
        const p = s.message();
        const point = { value: NaN, ts: 0 };
        while (!p.done) {
          const [pf, pw] = p.tag();
          if (pf === 1 && pw === I64) point.value = p.double();
          else if (pf === 2 && pw === VARINT) point.ts = p.int64();
          else p.skip(pw, pf);
        }
        points.push(point);
      } else if (sf === 5 && sw === VARINT) type = s.int32();
      else if (sf === 6 && sw === LEN) unit = s.string();
      else s.skip(sw, sf);
    }
    if (!metric.trim()) {
      noteError(out, 'series without a metric name');
      continue;
    }
    const { tags, host: tagHost } = seriesTags(tagList, {});
    const host = resourcesOf(resources, tags) ?? tagHost;
    const kind = seriesKind(type);
    for (const p of points) {
      if (!Number.isFinite(p.value)) {
        noteError(out, `"${metric}" has a non-numeric point`);
        continue;
      }
      out.records.push({ name: metric.trim(), kind, timestamp: seconds(p.ts, now), value: p.value, tags: { ...tags }, host, unit: unit || null });
    }
  }
  return out;
}

/** POST /api/beta/sketches (protobuf SketchPayload): each DDSketch becomes a distribution with its bins. */
export function decodeSketches(buf: Uint8Array, now = Date.now()): Converted<MetricSampleInput> {
  const out: Converted<MetricSampleInput> = { records: [], invalid: 0, errors: [] };
  const r = new ProtoReader(buf);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f !== 1 || w !== LEN) {
      r.skip(w, f);
      continue;
    }
    const s = r.message();
    let metric = '';
    let host = '';
    const tagList: string[] = [];
    const sketches: Array<{ ts: number; cnt: number; min: number; max: number; sum: number; keys: number[]; counts: number[] }> = [];
    while (!s.done) {
      const [sf, sw] = s.tag();
      if (sf === 1 && sw === LEN) metric = s.string();
      else if (sf === 2 && sw === LEN) host = s.string();
      else if (sf === 4 && sw === LEN) tagList.push(s.string());
      else if ((sf === 3 || sf === 7) && sw === LEN) {
        // Distribution (3, legacy) and Dogsketch (7) share ts 1, cnt 2, min 3, max 4, avg 5, sum 6;
        // a Dogsketch also carries its bins as keys (7, sint32) and counts (8, uint32).
        const d = s.message();
        const k = { ts: 0, cnt: 0, min: NaN, max: NaN, sum: NaN, keys: [] as number[], counts: [] as number[] };
        const dogsketch = sf === 7;
        while (!d.done) {
          const [df, dw] = d.tag();
          if (df === 1 && dw === VARINT) k.ts = d.int64();
          else if (df === 2 && dw === VARINT) k.cnt = d.int64();
          else if (df === 3 && dw === I64) k.min = d.double();
          else if (df === 4 && dw === I64) k.max = d.double();
          else if (df === 6 && dw === I64) k.sum = d.double();
          else if (dogsketch && (df === 7 || df === 8) && (dw === LEN || dw === VARINT)) {
            const into = df === 7 ? k.keys : k.counts;
            const read = (p: ProtoReader) => (df === 7 ? p.sint32() : p.uint32());
            if (dw === VARINT) into.push(read(d));
            else for (const p = d.message(); !p.done; ) into.push(read(p));
          } else d.skip(dw, df);
        }
        sketches.push(k);
      } else s.skip(sw, sf);
    }
    if (!metric.trim()) {
      noteError(out, 'sketch without a metric name');
      continue;
    }
    const { tags, host: tagHost } = seriesTags(tagList, {});
    for (const k of sketches) {
      if (!(k.cnt > 0) || ![k.min, k.max, k.sum].every(Number.isFinite) || k.min > k.max) {
        noteError(out, `"${metric}" has an invalid sketch`);
        continue;
      }
      // the bins let the store answer percentile queries (p50…p99) like Datadog does
      const histogram = k.keys.length && k.keys.length === k.counts.length ? rangesLayout(k.keys.map((key, i) => ({ ...sketchKeyRange(key), count: k.counts[i]! }))) : null;
      out.records.push({
        name: metric.trim(),
        kind: 'distribution',
        timestamp: seconds(k.ts, now),
        value: k.sum / k.cnt,
        summary: { count: k.cnt, sum: k.sum, min: k.min, max: k.max },
        tags: { ...tags },
        host: host || tagHost,
        ...(histogram ? { histogram } : {}),
      });
    }
  }
  return out;
}

/** POST /api/v1/distribution_points: {series: [{metric, points: [[ts, [v1, v2…]]], tags, host}]} */
export function parseDistributionPoints(body: unknown, now = Date.now()): Converted<MetricSample> {
  const out: Converted<MetricSample> = { records: [], invalid: 0, errors: [] };
  for (const s of seriesList(body)) {
    if (!isObject(s) || typeof s.metric !== 'string' || !s.metric.trim()) {
      noteError(out, 'series without a metric name');
      continue;
    }
    const { tags, host } = seriesTags(s.tags, {});
    const h = typeof s.host === 'string' && s.host ? s.host : host;
    for (const p of Array.isArray(s.points) ? s.points : []) {
      const [ts, values] = Array.isArray(p) ? p : [];
      const vals = (Array.isArray(values) ? values : [values]).map(Number).filter(Number.isFinite);
      if (!vals.length) {
        noteError(out, `"${s.metric}" has a point without values`);
        continue;
      }
      let sum = 0;
      let min = Infinity;
      let max = -Infinity;
      for (const v of vals) {
        sum += v;
        if (v < min) min = v;
        if (v > max) max = v;
      }
      out.records.push({
        name: s.metric.trim(),
        kind: 'distribution',
        timestamp: seconds(ts, now),
        value: sum / vals.length,
        summary: { count: vals.length, sum, min, max },
        tags: { ...tags },
        host: h,
      });
    }
  }
  return out;
}

/** POST /api/v1/check_run: [{check, host_name, status (0 ok … 3 unknown), timestamp, tags}] → gauge "<check>.status". */
export function parseCheckRuns(body: unknown, now = Date.now()): Converted<MetricSample> {
  const out: Converted<MetricSample> = { records: [], invalid: 0, errors: [] };
  const runs = Array.isArray(body) ? body : isObject(body) ? [body] : [];
  for (const c of runs) {
    const status = isObject(c) ? Number(c.status) : NaN;
    if (!isObject(c) || typeof c.check !== 'string' || !c.check.trim() || !Number.isInteger(status) || status < 0 || status > 3) {
      noteError(out, 'check run needs "check" and a status between 0 and 3');
      continue;
    }
    const { tags, host } = seriesTags(c.tags, {});
    const h = typeof c.host_name === 'string' && c.host_name ? c.host_name : host;
    out.records.push({ name: `${c.check.trim()}.status`, kind: 'gauge', timestamp: seconds(c.timestamp, now), value: status, tags, host: h });
  }
  return out;
}

// ---------------------------------------------------------------- logs

const MESSAGE_KEYS = ['message', 'msg', 'log'];
const STATUS_KEYS = ['status', 'level', 'severity', 'loglevel', 'log_level'];
const HOST_KEYS = ['hostname', 'host'];
const TIME_KEYS = ['timestamp', 'date', '@timestamp', '_timestamp', 'Timestamp', 'eventTime', 'published_date', 'time'];
const MAX_LINE = 256 * 1024;

export interface DatadogLogDefaults {
  ddsource?: string;
  ddtags?: string;
  service?: string;
  hostname?: string;
}

function takeString(o: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) {
      delete o[k];
      return v;
    }
    if (typeof v === 'number' || typeof v === 'boolean') {
      delete o[k];
      return String(v);
    }
  }
  return undefined;
}

function parseJsonObject(s: string): Record<string, unknown> | null {
  const t = s.trim();
  if (t.length < 2 || t.length > MAX_LINE || t[0] !== '{' || t[t.length - 1] !== '}') return null;
  try {
    const v = JSON.parse(t) as unknown;
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** One Datadog log event (an object, or a text line) → LogInput. */
export function datadogLog(input: Record<string, unknown> | string, defaults: DatadogLogDefaults, now = Date.now()): LogInput {
  let o: Record<string, unknown> = typeof input === 'string' ? { message: input } : { ...input };
  let message = takeString(o, MESSAGE_KEYS) ?? '';
  // A message that is itself a JSON object is parsed into attributes (like Datadog does).
  const inner = parseJsonObject(message);
  if (inner) {
    o = { ...inner, ...o };
    message = takeString(o, MESSAGE_KEYS) ?? message;
  } else if (message === '' && isObject(input) && input.message !== undefined && typeof input.message !== 'string') {
    message = JSON.stringify(input.message);
  }
  const falco = inner || message === '' ? falcoAlert(o) : null;
  if (falco) {
    o = falco;
    message = takeString(o, MESSAGE_KEYS) ?? '';
  }
  // A field such as `"status": 404` is not a level. It stays with the other attributes.
  const statusKey = STATUS_KEYS.find((k) => statusFrom(o[k], { pino: true }));
  const status = statusKey ? statusFrom(takeString(o, [statusKey]), { pino: true }) : null;
  let host = takeString(o, HOST_KEYS) ?? defaults.hostname;
  let service = takeString(o, ['service']) ?? defaults.service;
  let source = takeString(o, ['ddsource', 'source']) ?? defaults.ddsource;
  const tags = parseTagList(defaults.ddtags ?? '', {});
  const tagString = takeString(o, ['ddtags']);
  if (tagString) parseTagList(tagString, tags);
  if (Array.isArray(o.tags)) {
    parseTagList(o.tags, tags);
    delete o.tags;
  }
  let timestamp: number | null = null;
  for (const k of TIME_KEYS) {
    if (o[k] === undefined) continue;
    timestamp = parseTimestamp(o[k]);
    delete o[k];
    if (timestamp !== null) break;
  }
  const attrEnv = typeof o.env === 'string' && o.env.trim() ? o.env.trim() : undefined;
  if (attrEnv !== undefined) delete o.env;
  const env = tags.env || attrEnv;
  delete tags.env;
  if (tags.service !== undefined) {
    service = service ?? tags.service;
    delete tags.service;
  }
  if (tags.host !== undefined) {
    host = host ?? tags.host;
    delete tags.host;
  }
  if (tags.source !== undefined) {
    source = source ?? tags.source;
    delete tags.source;
  }
  // Trace correlation: Datadog tracers inject dd.trace_id / dd.span_id (decimal); OTel uses hex.
  const dd = isObject(o.dd) ? o.dd : {};
  const traceId = decimalIdToHex(o['dd.trace_id'] ?? dd.trace_id, 32) ?? normalizeTraceId(o.trace_id ?? o.traceId ?? o['trace.id']);
  const spanId = decimalIdToHex(o['dd.span_id'] ?? dd.span_id, 16) ?? normalizeSpanId(o.span_id ?? o.spanId ?? o['span.id']);
  return {
    timestamp: timestamp ?? now,
    status: status ?? 'info',
    message,
    service: service || null,
    host: host || null,
    source: source || null,
    env: env || null,
    attributes: o,
    tags,
    traceId,
    spanId,
  };
}

/**
 * POST /api/v2/logs body: a JSON object or array of objects (application/json), newline-delimited
 * JSON, or plain text with one log per line.
 */
export function parseDatadogLogs(buf: Buffer, mediaType: string, defaults: DatadogLogDefaults, now = Date.now()): Converted<LogInput> {
  const out: Converted<LogInput> = { records: [], invalid: 0, errors: [] };
  let text = buf.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const trimmed = text.trim();
  if (!trimmed) return out;
  const push = (item: unknown) => {
    if (isObject(item)) out.records.push(datadogLog(item, defaults, now));
    else if (typeof item === 'string') out.records.push(datadogLog(item, defaults, now));
    else noteError(out, 'log events must be JSON objects or strings');
  };
  const isText = mediaType.startsWith('text/') && !mediaType.endsWith('json');
  const isNdjson = mediaType.includes('ndjson') || mediaType.includes('jsonlines') || mediaType === 'application/logplex-1';
  if (!isText && !isNdjson && (trimmed[0] === '{' || trimmed[0] === '[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
    if (parsed !== undefined) {
      if (Array.isArray(parsed)) parsed.forEach(push);
      else push(parsed);
      return out;
    }
    // Not a single JSON document: fall through to one event per line (NDJSON).
  } else if (!isText && !isNdjson && mediaType && mediaType !== 'application/octet-stream') {
    if (mediaType.includes('json')) throw new HttpError(400, 'Invalid JSON body');
  }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const obj = !isText ? parseJsonObject(line) : null;
    if (obj) push(obj);
    else if (!isText && mediaType.includes('json') && line.trim()[0] === '{') noteError(out, 'invalid JSON line');
    else push(line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line);
  }
  return out;
}
