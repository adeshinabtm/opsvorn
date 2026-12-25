// Loki push API (POST /loki/api/v1/push): JSON streams and snappy-compressed protobuf PushRequest
// (Promtail, Grafana Alloy, Fluent Bit, the Docker driver…), normalized to LogInput. Stream labels
// map to Opsvorn's first-class fields (service, host, status, env, source); the rest become tags.
// Structured metadata becomes attributes, and JSON lines are parsed into attributes like the
// Datadog intake does.
import { type LogInput, normalizeLogStatus } from '../types';
import { clip, isObject, normalizeSpanId, normalizeTraceId, parseTimestamp } from './common';
import type { Converted } from './otlp-convert';
import { ProtoError, ProtoReader, WireType } from './protobuf';

const { VARINT, LEN } = WireType;
const MAX_ERRORS = 5;
const MAX_LINE = 256 * 1024;
const MAX_JSON_LINE = 64 * 1024;

export interface LokiEntry {
  /** Epoch milliseconds, or null when the timestamp is missing or invalid. */
  timestamp: number | null;
  line: string;
  metadata: Record<string, string>;
}

export interface LokiStream {
  /** Parsed labels, or an error message for an unparsable label string. */
  labels: Record<string, string> | string;
  entries: LokiEntry[];
}

export interface LokiPush {
  streams: LokiStream[];
  invalid: number;
  errors: string[];
}

function note(out: { invalid: number; errors: string[] }, msg: string, n = 1): void {
  out.invalid += n;
  if (out.errors.length < MAX_ERRORS && !out.errors.includes(msg)) out.errors.push(msg);
}

// ---------------------------------------------------------------- label strings

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', '"': '"', "'": "'", '`': '`' };

/** Reads a Go-quoted ("…" with escapes) or raw (`…`) string starting at s[i]; returns [value, next index]. */
function readQuoted(s: string, i: number): [string, number] {
  const q = s[i];
  if (q === '`') {
    const end = s.indexOf('`', i + 1);
    if (end < 0) throw new Error('unterminated raw string');
    return [s.slice(i + 1, end), end + 1];
  }
  if (q !== '"') throw new Error(`expected a quoted value at position ${i}`);
  let out = '';
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j]!;
    if (c === '"') return [out, j + 1];
    if (c !== '\\') {
      out += c;
      continue;
    }
    const e = s[++j];
    if (e === undefined) break;
    if (ESCAPES[e] !== undefined) out += ESCAPES[e];
    else if (e === 'x' || e === 'u' || e === 'U') {
      const len = e === 'x' ? 2 : e === 'u' ? 4 : 8;
      const hex = s.slice(j + 1, j + 1 + len);
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw new Error(`invalid \\${e} escape`);
      const cp = parseInt(hex, 16);
      out += e === 'x' ? String.fromCharCode(cp) : String.fromCodePoint(Math.min(cp, 0x10ffff));
      j += len;
    } else if (e >= '0' && e <= '7') {
      const oct = s.slice(j, j + 3);
      if (!/^[0-7]{3}$/.test(oct)) throw new Error('invalid octal escape');
      out += String.fromCharCode(parseInt(oct, 8));
      j += 2;
    } else out += e;
  }
  throw new Error('unterminated quoted value');
}

/** Parses a stream selector with equality matchers only, e.g. `{app="api", level="error"}`. */
export function parseLabelString(raw: string): Record<string, string> {
  const s = raw.trim();
  if (s[0] !== '{' || s[s.length - 1] !== '}') throw new Error('labels must be enclosed in {}');
  const labels: Record<string, string> = {};
  let i = 1;
  const end = s.length - 1;
  const skipWs = () => {
    while (i < end && /\s/.test(s[i]!)) i++;
  };
  for (;;) {
    skipWs();
    if (i >= end) break;
    const start = i;
    while (i < end && /[A-Za-z0-9_.:\-/]/.test(s[i]!)) i++;
    const name = s.slice(start, i);
    if (!name) throw new Error(`expected a label name at position ${i}`);
    skipWs();
    if (s[i] !== '=' || s[i + 1] === '~') throw new Error(`expected "=" after label "${name}"`);
    i++;
    skipWs();
    const [value, next] = readQuoted(s, i);
    labels[name] = value;
    i = next;
    skipWs();
    if (i >= end) break;
    if (s[i] !== ',') throw new Error(`expected "," at position ${i}`);
    i++;
  }
  return labels;
}

// ---------------------------------------------------------------- JSON

function lineTimestamp(raw: unknown): number | null {
  if (typeof raw === 'string' && /^\d{19}$/.test(raw.trim())) return Number(BigInt(raw.trim()) / 1_000_000n);
  return parseTimestamp(raw);
}

function stringMap(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    if (!k || x === null || x === undefined) continue;
    out[k] = typeof x === 'string' ? x : typeof x === 'object' ? JSON.stringify(x) : String(x);
  }
  return out;
}

/**
 * `{"streams":[{"stream":{labels},"values":[["<ns>","<line>",{metadata}?]]}]}`, plus the legacy
 * `{"streams":[{"labels":"{…}","entries":[{"ts":"<RFC 3339>","line":"…"}]}]}` form.
 */
export function parseLokiJson(json: unknown): LokiPush {
  const out: LokiPush = { streams: [], invalid: 0, errors: [] };
  if (!isObject(json) || !Array.isArray(json.streams)) {
    note(out, 'expected {"streams":[…]}');
    return out;
  }
  for (const st of json.streams) {
    if (!isObject(st)) {
      note(out, 'streams must be JSON objects');
      continue;
    }
    let labels: LokiStream['labels'];
    if (isObject(st.stream)) labels = stringMap(st.stream);
    else if (typeof st.labels === 'string') {
      try {
        labels = parseLabelString(st.labels);
      } catch (err) {
        labels = `invalid labels ${clip(st.labels, 100)}: ${(err as Error).message}`;
      }
    } else labels = {};
    const entries: LokiEntry[] = [];
    if (Array.isArray(st.values)) {
      for (const v of st.values) {
        if (!Array.isArray(v) || typeof v[1] !== 'string') {
          note(out, 'values must be ["<unix ns>", "<line>"] arrays');
          continue;
        }
        entries.push({ timestamp: lineTimestamp(v[0]), line: v[1], metadata: stringMap(v[2]) });
      }
    } else if (Array.isArray(st.entries)) {
      for (const e of st.entries) {
        if (!isObject(e) || typeof e.line !== 'string') {
          note(out, 'entries must be {"ts", "line"} objects');
          continue;
        }
        entries.push({ timestamp: lineTimestamp(e.ts ?? e.timestamp), line: e.line, metadata: stringMap(e.structuredMetadata) });
      }
    }
    out.streams.push({ labels, entries });
  }
  return out;
}

// ---------------------------------------------------------------- protobuf (logproto.PushRequest)

function decodePair(r: ProtoReader): [string, string] {
  let name = '';
  let value = '';
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) name = r.string();
    else if (f === 2 && w === LEN) value = r.string();
    else r.skip(w, f);
  }
  return [name, value];
}

function decodeEntry(r: ProtoReader): LokiEntry {
  const e: LokiEntry = { timestamp: null, line: '', metadata: {} };
  while (!r.done) {
    const [f, w] = r.tag();
    if (f === 1 && w === LEN) {
      // google.protobuf.Timestamp: seconds = 1, nanos = 2.
      const t = r.message();
      let seconds = 0;
      let nanos = 0;
      while (!t.done) {
        const [tf, tw] = t.tag();
        if (tf === 1 && tw === VARINT) seconds = t.int64();
        else if (tf === 2 && tw === VARINT) nanos = t.int32();
        else t.skip(tw, tf);
      }
      e.timestamp = seconds > 0 ? seconds * 1000 + Math.floor(nanos / 1e6) : null;
    } else if (f === 2 && w === LEN) e.line = r.string();
    else if (f === 3 && w === LEN) {
      const [name, value] = decodePair(r.message());
      if (name) e.metadata[name] = value;
    } else r.skip(w, f);
  }
  return e;
}

/** PushRequest: streams = 1 (labels = 1 as a selector string, entries = 2). The body must already be decompressed. */
export function decodeLokiProto(buf: Buffer): LokiPush {
  const out: LokiPush = { streams: [], invalid: 0, errors: [] };
  const r = new ProtoReader(buf);
  while (!r.done) {
    const [f, w] = r.tag();
    if (f !== 1) {
      r.skip(w, f);
      continue;
    }
    if (w !== LEN) throw new ProtoError(`unexpected wire type ${w} for streams`);
    const s = r.message();
    let rawLabels = '';
    const entries: LokiEntry[] = [];
    while (!s.done) {
      const [sf, sw] = s.tag();
      if (sf === 1 && sw === LEN) rawLabels = s.string();
      else if (sf === 2 && sw === LEN) entries.push(decodeEntry(s.message()));
      else s.skip(sw, sf);
    }
    let labels: LokiStream['labels'];
    try {
      labels = rawLabels.trim() ? parseLabelString(rawLabels) : {};
    } catch (err) {
      labels = `invalid labels ${clip(rawLabels, 100)}: ${(err as Error).message}`;
    }
    out.streams.push({ labels, entries });
  }
  return out;
}

// ---------------------------------------------------------------- conversion

const SERVICE_LABELS = ['service_name', 'service', 'app', 'job'];
const HOST_LABELS = ['host', 'hostname', 'instance', 'node'];
const LEVEL_LABELS = ['level', 'severity', 'detected_level'];
const ENV_LABELS = ['env', 'environment'];
const SOURCE_LABELS = ['source', 'filename'];
const LEVEL_FIELDS = ['level', 'lvl', 'severity', 'loglevel', 'log.level'];
/** Numeric levels of pino/bunyan JSON logs. */
const NUMERIC_LEVELS: Record<string, string> = { '10': 'trace', '20': 'debug', '30': 'info', '40': 'warn', '50': 'error', '60': 'fatal' };
const TRACE_KEYS = ['trace_id', 'traceID', 'traceId', 'trace.id'];
const SPAN_KEYS = ['span_id', 'spanID', 'spanId', 'span.id'];

/** Removes and returns the first non-empty label among `keys` (Loki's placeholder "unknown_service" doesn't count). */
function takeLabel(tags: Record<string, string>, keys: string[]): string | null {
  for (const k of keys) {
    const v = tags[k]?.trim();
    if (!v) continue;
    if (k === 'service_name' && v === 'unknown_service') {
      delete tags[k];
      continue;
    }
    delete tags[k];
    return v;
  }
  return null;
}

const LOGFMT_LEVEL = /(?:^|\s)(?:level|lvl|severity)=("?)([A-Za-z]+)\1(?=\s|$)/;
const BRACKET_LEVEL = /\[(trace|debug|info|notice|warn|warning|error|err|crit|critical|alert|emerg|fatal)\]/i;
const UPPER_LEVEL = /\b(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|CRIT|CRITICAL|FATAL|PANIC|EMERG|ALERT)\b/;

/** A level guessed from the line: a logfmt level=… pair, a [level] tag or an upper-case level word near the start. */
export function detectLevel(line: string): string | undefined {
  const head = line.slice(0, 200);
  return LOGFMT_LEVEL.exec(head)?.[2] ?? BRACKET_LEVEL.exec(head)?.[1] ?? UPPER_LEVEL.exec(head)?.[1];
}

function firstString(o: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

function jsonLine(line: string): Record<string, unknown> | null {
  const t = line.trim();
  if (t.length < 2 || t.length > MAX_JSON_LINE || t[0] !== '{' || t[t.length - 1] !== '}') return null;
  try {
    const v = JSON.parse(t) as unknown;
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

export function convertLoki(push: LokiPush): Converted<LogInput> {
  const out: Converted<LogInput> = { records: [], invalid: push.invalid, errors: [...push.errors] };
  for (const st of push.streams) {
    if (typeof st.labels === 'string') {
      if (st.entries.length) note(out, st.labels, st.entries.length);
      continue;
    }
    const tags = { ...st.labels };
    const service = takeLabel(tags, SERVICE_LABELS);
    const host = takeLabel(tags, HOST_LABELS);
    const levelLabel = takeLabel(tags, LEVEL_LABELS);
    const env = takeLabel(tags, ENV_LABELS);
    const source = takeLabel(tags, SOURCE_LABELS);
    for (const e of st.entries) {
      if (e.timestamp === null || !Number.isFinite(e.timestamp)) {
        note(out, 'entry has a missing or invalid timestamp');
        continue;
      }
      const attributes: Record<string, unknown> = {};
      let message = e.line;
      let level = levelLabel ?? firstString(e.metadata, ['level', 'detected_level', 'severity']);
      const fields = jsonLine(e.line);
      if (fields) {
        const key = typeof fields.message === 'string' ? 'message' : typeof fields.msg === 'string' ? 'msg' : null;
        if (key) {
          message = fields[key] as string;
          delete fields[key];
        }
        if (level === undefined) {
          const raw = firstString(fields, LEVEL_FIELDS);
          level = raw === undefined ? undefined : (NUMERIC_LEVELS[raw] ?? raw);
        }
        Object.assign(attributes, fields);
      } else level ??= detectLevel(e.line);
      Object.assign(attributes, e.metadata);
      const traceId = normalizeTraceId(firstString(attributes, TRACE_KEYS));
      const spanId = normalizeSpanId(firstString(attributes, SPAN_KEYS));
      out.records.push({
        timestamp: e.timestamp,
        status: normalizeLogStatus(level),
        message: message.length > MAX_LINE ? clip(message, MAX_LINE) : message,
        service,
        host,
        source,
        env,
        attributes,
        tags: { ...tags },
        traceId,
        spanId,
      });
    }
  }
  return out;
}
