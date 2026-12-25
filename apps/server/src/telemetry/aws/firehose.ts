// The Amazon Data Firehose HTTP endpoint protocol: POST {"requestId","timestamp","records":[{"data":
// base64}]} → 200 {"requestId","timestamp"} (any other status makes Firehose retry, then back up the
// records to S3). One endpoint takes every kind of record a delivery stream can carry: CloudWatch
// metric streams (JSON or OpenTelemetry), CloudWatch Logs subscriptions (gzipped, or decompressed
// by Firehose), CloudTrail and EventBridge events, and plain text lines.
import { gunzipSync } from 'node:zlib';
import type { Ctx } from '../../engine/context';
import { errorMessage, HttpError } from '../../lib/util';
import { parseArn } from '../../shared/aws';
import { isObject, parseTagList } from '../intake/common';
import { type AwsBatch, type AwsStage, batchError, batchSeen, newBatch, storeBatch } from './batch';
import { cloudTrailRecord, isCloudTrailRecord } from './cloudtrail';
import { decodeEventBridge, isEventBridgeEvent } from './events';
import { flowLogRecord, looksLikeFlowLog, parseFlowLogFormat } from './flowlogs';
import type { LambdaTrackers } from './lambda';
import { type AwsLogDefaults, decodeCwlPayload, messageLog, type ResourceTagLookup } from './logs';
import { datumToSamples } from './metrics';
import { decodeOtelMetricRecord, isJsonMetricRecord, jsonMetricDatum, looksLikeOtelStream, type StreamDecode } from './metric-streams';
import { awsState } from './state';

/** Largest record accepted after gunzip (a CloudWatch Logs payload is at most ~1 MB compressed). */
export const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const ALL_STAGES: AwsStage[] = ['changes', 'metrics', 'logs'];
const MAX_EXTRA_TAGS = 20;

export type HeaderBag = Record<string, string | string[] | undefined>;

const header = (h: HeaderBag, name: string): string | null => {
  const v = h[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s && s.trim() ? s.trim() : null;
};

/** Record types a delivery stream can force with the opsvorn_type common attribute. */
export type FirehoseRecordType = 'metrics' | 'cloudwatch_logs' | 'cloudtrail' | 'events' | 'logs' | 'flowlogs';

const TYPE_ALIASES: Record<string, FirehoseRecordType> = {
  metrics: 'metrics',
  metric_stream: 'metrics',
  metric_streams: 'metrics',
  cloudwatch_metrics: 'metrics',
  cloudwatch_logs: 'cloudwatch_logs',
  cwlogs: 'cloudwatch_logs',
  cloudtrail: 'cloudtrail',
  events: 'events',
  eventbridge: 'events',
  logs: 'logs',
  text: 'logs',
  flowlogs: 'flowlogs',
  flow_logs: 'flowlogs',
  vpc_flow_logs: 'flowlogs',
};

/** Common attributes with a meaning. */
const RESERVED: Record<string, keyof AwsLogDefaults | 'tags' | 'type'> = {
  opsvorn_type: 'type',
  opsvorn_service: 'service',
  service: 'service',
  opsvorn_env: 'env',
  env: 'env',
  opsvorn_source: 'source',
  source: 'source',
  opsvorn_region: 'region',
  region: 'region',
  opsvorn_account: 'account',
  opsvorn_flowlog_format: 'flowlogFormat',
  opsvorn_tags: 'tags',
  tags: 'tags',
};

export interface FirehoseDefaults extends AwsLogDefaults {
  tags: Record<string, string>;
  deliveryStream: string | null;
  /** Record type forced by opsvorn_type (auto-detected when null). */
  type: FirehoseRecordType | null;
}

/**
 * Defaults for every record of a delivery: region and account from the delivery stream ARN, and
 * the stream's common attributes ({"commonAttributes":{"opsvorn_service":"checkout","team":"pay"}}):
 * opsvorn_service, opsvorn_env, opsvorn_source, opsvorn_region, opsvorn_flowlog_format and opsvorn_tags
 * ("k:v,k2:v2") are reserved; other attributes become tags.
 */
export function firehoseDefaults(headers: HeaderBag): FirehoseDefaults {
  const d: FirehoseDefaults = { tags: {}, deliveryStream: null, type: null };
  const arn = parseArn(header(headers, 'x-amz-firehose-source-arn') ?? '');
  if (arn && arn.service === 'firehose') {
    if (arn.region) d.region = arn.region;
    if (/^\d{12}$/.test(arn.account)) d.account = arn.account;
    d.deliveryStream = arn.resource.replace(/^deliverystream\//, '') || null;
  }
  const raw = header(headers, 'x-amz-firehose-common-attributes');
  let attrs: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isObject(parsed)) attrs = isObject(parsed.commonAttributes) ? parsed.commonAttributes : parsed;
    } catch {
      // Unparseable attributes are ignored rather than failing the delivery.
    }
  }
  let extra = 0;
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v !== 'string' || !v.trim()) continue;
    const key = k.trim().toLowerCase();
    const value = v.trim();
    const target = RESERVED[key];
    if (target === 'tags') parseTagList(value, d.tags);
    else if (target === 'type') d.type = TYPE_ALIASES[value.toLowerCase().replace(/[-\s]/g, '_')] ?? null;
    else if (target === 'account') {
      if (/^\d{12}$/.test(value)) d.account = value;
    } else if (target) (d as unknown as Record<string, string>)[target] = value;
    else if (/^[a-z][a-z0-9_.-]{0,63}$/.test(key) && extra++ < MAX_EXTRA_TAGS) d.tags[key] = value.slice(0, 200);
  }
  return d;
}

// ---------------------------------------------------------------- record decoding

/**
 * Splits whitespace- or newline-separated JSON objects ("{…}{…}", NDJSON). Returns null when the
 * text is not entirely made of JSON objects.
 */
export function splitJsonObjects(text: string): Array<Record<string, unknown>> | null {
  const out: Array<Record<string, unknown>> = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) {
      if (depth === 0) return null;
      inString = true;
    } else if (c === 0x7b || c === 0x5b) {
      if (depth === 0) {
        if (c === 0x5b) return null;
        start = i;
      }
      depth++;
    } else if (c === 0x7d || c === 0x5d) {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) {
        try {
          const v = JSON.parse(text.slice(start, i + 1)) as unknown;
          if (!isObject(v)) return null;
          out.push(v);
        } catch {
          return null;
        }
      }
    } else if (depth === 0 && c !== 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09) {
      return null;
    }
  }
  return depth === 0 && !inString ? out : null;
}

interface Decoder {
  d: FirehoseDefaults;
  b: AwsBatch;
  lambda: LambdaTrackers;
  /** Tags of the AWS resource a metric or log group is about (loaded by the account poller). */
  resourceTags?: ResourceTagLookup;
}

function addDatums(dec: Decoder, out: StreamDecode): void {
  const { b, d } = dec;
  for (const datum of out.data) {
    datum.account ??= d.account ?? null;
    datum.region ??= d.region ?? null;
    const rt = dec.resourceTags?.(datum.account, datum.region, datum.dimensions);
    for (const s of datumToSamples(datum, rt ? { ...rt, ...d.tags } : d.tags)) b.metrics.push(s);
    b.streams.add(`${datum.account ?? '*'}|${datum.region ?? '*'}|${datum.namespace}`);
    batchSeen(b, datum.account, 'metrics', 1, { region: datum.region, namespace: datum.namespace, at: datum.timestamp });
  }
  if (out.invalid) for (const e of out.errors.length ? out.errors : ['invalid metric stream record']) batchError(b, e, Math.max(1, Math.round(out.invalid / Math.max(1, out.errors.length))));
}

function objectType(o: Record<string, unknown>): FirehoseRecordType | null {
  if (isJsonMetricRecord(o)) return 'metrics';
  if (typeof o.messageType === 'string') return 'cloudwatch_logs';
  if (Array.isArray(o.Records) || isCloudTrailRecord(o)) return 'cloudtrail';
  if (isEventBridgeEvent(o)) return 'events';
  return null;
}

/** One JSON object from a record. */
function decodeObject(dec: Decoder, o: Record<string, unknown>, fallbackTs: number): void {
  const { b, d } = dec;
  const forced = d.type;
  if (forced && forced !== 'logs' && forced !== 'flowlogs') {
    const actual = objectType(o);
    // EventBridge also carries CloudTrail records ("AWS API Call via CloudTrail").
    if (actual !== forced && !(forced === 'events' && actual === 'cloudtrail')) {
      batchError(b, `a record is not a ${forced.replace('_', ' ')} record (opsvorn_type=${forced})`);
      return;
    }
  }
  if (forced === 'logs' || forced === 'flowlogs') {
    textLine(dec, JSON.stringify(o), fallbackTs);
  } else if (isJsonMetricRecord(o)) {
    const datum = jsonMetricDatum(o);
    if (typeof datum === 'string') batchError(b, `metric stream record: ${datum}`);
    else addDatums(dec, { data: [datum], invalid: 0, errors: [] });
  } else if (typeof o.messageType === 'string') {
    decodeCwlPayload(o, d, b, dec.lambda, dec.resourceTags);
  } else if (Array.isArray(o.Records)) {
    for (const r of o.Records) {
      if (isObject(r) && isCloudTrailRecord(r)) cloudTrail(dec, r, fallbackTs);
      else batchError(b, 'Records[] entry is not a CloudTrail record');
    }
  } else if (isCloudTrailRecord(o)) {
    cloudTrail(dec, o, fallbackTs);
  } else if (isEventBridgeEvent(o)) {
    decodeEventBridge(o, d, b);
  } else {
    textLine(dec, JSON.stringify(o), fallbackTs);
  }
}

function cloudTrail(dec: Decoder, rec: Record<string, unknown>, fallbackTs: number): void {
  const r = cloudTrailRecord(rec, dec.d, fallbackTs);
  dec.b.logs.push(r.log);
  const account = typeof r.log.tags.aws_account === 'string' ? r.log.tags.aws_account : dec.d.account;
  batchSeen(dec.b, account, 'logs', 1, { region: r.log.tags.region });
  if (r.change) {
    dec.b.changes.push(r.change);
    batchSeen(dec.b, account, 'events', 1, { region: r.log.tags.region });
  }
}

/** One line of text (Firehose message extraction delivers bare log messages). */
function textLine(dec: Decoder, line: string, ts: number): void {
  const { b, d } = dec;
  if (!line.trim()) return;
  const tags: Record<string, string> = { ...d.tags };
  if (d.region) tags.region = d.region;
  if (d.account) tags.aws_account = d.account;
  const flowFields = parseFlowLogFormat(d.flowlogFormat);
  if (flowFields || d.type === 'flowlogs' || (d.type !== 'logs' && looksLikeFlowLog(line))) {
    const rec = flowLogRecord(line, ts, flowFields ?? undefined);
    if (rec) {
      rec.tags = { ...tags, ...rec.tags };
      if (d.service) rec.service = d.service;
      if (d.env) rec.env = d.env;
      b.logs.push(rec);
      batchSeen(b, rec.tags.aws_account ?? d.account, 'logs', 1, { region: d.region });
      return;
    }
  }
  const { log } = messageLog(line, ts, {
    service: d.service ?? dec.d.deliveryStream ?? null,
    source: d.source ?? 'firehose',
    env: d.env ?? null,
    tags,
    attributes: dec.d.deliveryStream ? { aws: { firehose: { deliveryStream: dec.d.deliveryStream } } } : {},
    fixed: { service: !!d.service, env: !!d.env },
  });
  b.logs.push(log);
  batchSeen(b, d.account, 'logs', 1, { region: d.region });
}

function decodeText(dec: Decoder, text: string, ts: number): void {
  const t = text.trim();
  if (!t) return;
  if (t[0] === '{') {
    const objects = splitJsonObjects(t);
    if (objects) {
      for (const o of objects) decodeObject(dec, o, ts);
      return;
    }
  }
  for (const line of t.split(/\r?\n/)) {
    const l = line.trim();
    if (!l) continue;
    if (l[0] === '{') {
      try {
        const o = JSON.parse(l) as unknown;
        if (isObject(o)) {
          decodeObject(dec, o, ts);
          continue;
        }
      } catch {
        // Not JSON after all: keep the line as text.
      }
    }
    textLine(dec, l, ts);
  }
}

/** Mostly printable UTF-8 (used to tell text that happens to look like protobuf from protobuf). */
function isText(buf: Buffer): boolean {
  const n = Math.min(buf.length, 512);
  let bad = 0;
  for (let i = 0; i < n; i++) {
    const c = buf[i]!;
    if (c < 0x09 || (c > 0x0d && c < 0x20) || c === 0x7f) bad++;
  }
  return bad === 0;
}

/** Decodes one Firehose record into the batch. */
export function decodeFirehoseRecord(dec: Decoder, raw: Buffer, ts: number): void {
  if (!raw.length) return;
  if (raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    let text: string;
    try {
      text = gunzipSync(raw, { maxOutputLength: MAX_RECORD_BYTES }).toString('utf8');
    } catch (err) {
      const code = (err as { code?: string }).code;
      batchError(dec.b, code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError ? 'a record decompresses to more than 16 MB' : 'a record is not valid gzip');
      return;
    }
    decodeText(dec, text, ts);
    return;
  }
  const type = dec.d.type;
  if (type === 'metrics' ? raw[0] !== 0x7b : !type && looksLikeOtelStream(raw)) {
    const out: StreamDecode = { data: [], invalid: 0, errors: [] };
    decodeOtelMetricRecord(raw, out);
    if (out.data.length || type === 'metrics' || !isText(raw)) {
      addDatums(dec, out);
      return;
    }
  }
  if (type === 'logs' || type === 'flowlogs') {
    for (const line of raw.toString('utf8').split(/\r?\n/)) textLine(dec, line.trim(), ts);
    return;
  }
  decodeText(dec, raw.toString('utf8'), ts);
}

// ---------------------------------------------------------------- request handling

export interface FirehoseResponse {
  status: number;
  body: { requestId: string; timestamp: number; errorMessage?: string };
}

/** Parses a Firehose request body; throws HttpError(400) when it is not one. */
export function parseFirehoseBody(buf: Buffer): { requestId: string | null; timestamp: number | null; records: unknown[] } {
  let body: unknown;
  try {
    body = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body is not JSON: expected a Data Firehose HTTP endpoint request ({"requestId","timestamp","records":[{"data":"<base64>"}]})');
  }
  if (!isObject(body) || !Array.isArray(body.records)) {
    throw new HttpError(400, 'Expected a Data Firehose HTTP endpoint request ({"requestId","timestamp","records":[{"data":"<base64>"}]})');
  }
  return {
    requestId: typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : null,
    timestamp: typeof body.timestamp === 'number' && Number.isFinite(body.timestamp) ? body.timestamp : null,
    records: body.records,
  };
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Handles one Firehose delivery. A request id that was already answered with 200 is acknowledged
 * without storing again; a retry after a partial failure skips the stages that were stored.
 * Store failures answer 503 (Firehose retries); undecodable records are counted and skipped.
 */
export async function handleFirehose(ctx: Ctx, headers: HeaderBag, buf: Buffer): Promise<FirehoseResponse> {
  const state = awsState(ctx);
  const now = Date.now();
  state.firehose.requests++;
  state.firehose.lastRequestAt = now;
  const parsed = parseFirehoseBody(buf);
  const requestId = header(headers, 'x-amz-firehose-request-id') ?? parsed.requestId ?? '';
  const done = requestId ? (state.firehoseRequests.get(requestId) ?? new Set<AwsStage>()) : new Set<AwsStage>();
  if (ALL_STAGES.every((s) => done.has(s))) return { status: 200, body: { requestId, timestamp: Date.now() } };

  const d = firehoseDefaults(headers);
  const dec: Decoder = { d, b: newBatch(), lambda: state.lambda, resourceTags: (account, region, dims) => state.resourceTags(account, region, dims, now) };
  const ts = parsed.timestamp ?? now;
  let bytes = 0;
  for (const rec of parsed.records) {
    const data = isObject(rec) ? rec.data : undefined;
    if (typeof data !== 'string' || !BASE64_RE.test(data)) {
      batchError(dec.b, 'a record has no base64 "data"');
      continue;
    }
    const raw = Buffer.from(data, 'base64');
    bytes += raw.length;
    decodeFirehoseRecord(dec, raw, ts);
  }
  try {
    await storeBatch(ctx, dec.b, bytes, done);
  } catch (err) {
    if (requestId && done.size) state.firehoseRequests.set(requestId, done);
    const message = err instanceof HttpError ? err.message : errorMessage(err);
    state.firehose.lastError = message;
    if (err instanceof HttpError) return { status: err.statusCode, body: { requestId, timestamp: Date.now(), errorMessage: message } };
    throw err;
  }
  if (requestId) state.firehoseRequests.set(requestId, new Set(ALL_STAGES));
  if (dec.b.errors.length) state.firehose.lastError = `${dec.b.invalid} record(s) skipped: ${dec.b.errors[0]}`;
  return { status: 200, body: { requestId, timestamp: Date.now() } };
}

export interface EventsResult {
  accepted: number;
  changes: number;
  invalid: number;
  errors: string[];
}

/**
 * Handles events posted by an EventBridge API destination (one event per request, or an array),
 * CloudTrail records and {"Records":[…]} files.
 */
export async function handleEvents(ctx: Ctx, headers: HeaderBag, buf: Buffer): Promise<EventsResult> {
  let body: unknown;
  try {
    body = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body is not JSON: expected an EventBridge event');
  }
  const items = Array.isArray(body) ? body : isObject(body) && Array.isArray(body.events) ? body.events : [body];
  const d = firehoseDefaults(headers);
  const state = awsState(ctx);
  const dec: Decoder = { d, b: newBatch(), lambda: state.lambda };
  const now = Date.now();
  for (const item of items) {
    if (!isObject(item)) {
      batchError(dec.b, 'an event is not a JSON object');
      continue;
    }
    if (!isEventBridgeEvent(item) && !isCloudTrailRecord(item) && !Array.isArray(item.Records)) {
      batchError(dec.b, 'not an EventBridge event (expected "detail-type", "source" and "detail")');
      continue;
    }
    decodeObject(dec, item, now);
  }
  const result = await storeBatch(ctx, dec.b, buf.length);
  return { accepted: result.logs?.accepted ?? 0, changes: result.changes, invalid: dec.b.invalid, errors: dec.b.errors };
}
