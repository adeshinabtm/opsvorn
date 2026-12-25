// Pub/Sub push requests: the JSON wrapper ({message: {data (base64), attributes, messageId,
// publishTime}, subscription}, with snake_case twins) or an unwrapped ("no wrapper")
// subscription's raw data, its metadata in x-goog-pubsub-* headers and its attributes as plain
// headers when write-metadata is on.
import { parseTimestamp } from '../intake/common';
import type { HeaderBag } from '../intake/keys';
import { noteError, num, type Obj, objectOf, str } from '../azure/util';
import { addEntry, countKind, type GcpBatch, newGcpBatch } from './logentry';

export interface PubSubMessage {
  /** Decoded data as UTF-8 text; null when the message has none (Cloud Deploy notifications). */
  data: string | null;
  attributes: Record<string, string>;
  messageId: string | null;
  publishTime: number | null;
  orderingKey: string | null;
  subscription: string | null;
  deliveryAttempt: number | null;
}

export interface PushBody {
  messages: PubSubMessage[];
  /** True for the JSON wrapper, false for an unwrapped subscription. */
  wrapped: boolean;
  invalid: number;
  errors: string[];
}

/** Most records one push request may carry (a message is usually one entry). */
export const MAX_GCP_RECORDS = 20_000;

const first = (v: string | string[] | undefined): string | null => {
  const s = Array.isArray(v) ? v[0] : v;
  return s?.trim() ? s.trim() : null;
};

/** Headers that are HTTP plumbing, never message attributes of an unwrapped push. */
const NOT_ATTRIBUTES = new Set([
  'host',
  'content-type',
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'user-agent',
  'authorization',
  'accept',
  'accept-encoding',
  'accept-language',
  'connection',
  'keep-alive',
  'cookie',
  'forwarded',
  'via',
  'from',
  'te',
  'expect',
  'upgrade',
  'priority',
  'pragma',
  'cache-control',
  'origin',
  'referer',
  'traceparent',
  'tracestate',
  'x-cloud-trace-context',
  'x-real-ip',
  'x-request-id',
  'cdn-loop',
  'dd-api-key',
  'x-opsvorn-key',
  'x-api-key',
  'api-key',
]);
const NOT_ATTRIBUTE_PREFIXES = ['x-forwarded-', 'x-goog-', 'x-envoy-', 'cf-', 'x-amzn-', 'sec-'];

function headerAttributes(headers: HeaderBag): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const k = name.toLowerCase();
    if (NOT_ATTRIBUTES.has(k) || NOT_ATTRIBUTE_PREFIXES.some((p) => k.startsWith(p))) continue;
    const v = first(value);
    if (v !== null) out[k] = v;
  }
  return out;
}

/** Case-insensitive attribute lookup (unwrapped pushes deliver attributes as lower-cased headers). */
export function messageAttr(m: PubSubMessage, name: string): string | null {
  const exact = m.attributes[name];
  if (exact !== undefined) return exact.trim() || null;
  const lc = name.toLowerCase();
  for (const [k, v] of Object.entries(m.attributes)) if (k.toLowerCase() === lc) return v.trim() || null;
  return null;
}

const BASE64_RE = /^[A-Za-z0-9+/_\-\s]*={0,2}\s*$/;

function decodeData(v: unknown): { ok: true; data: string | null } | { ok: false } {
  if (v === undefined || v === null || v === '') return { ok: true, data: null };
  if (typeof v !== 'string' || !BASE64_RE.test(v)) return { ok: false };
  return { ok: true, data: Buffer.from(v, 'base64').toString('utf8') };
}

/** Is this parsed JSON a push wrapper? */
function isWrapper(o: Obj | null): o is Obj {
  if (!o) return false;
  const m = objectOf(o.message);
  if (!m) return false;
  return typeof o.subscription === 'string' || 'data' in m || 'attributes' in m || 'messageId' in m || 'message_id' in m;
}

function fromWrapper(o: Obj, out: PushBody): void {
  const m = objectOf(o.message)!;
  const decoded = decodeData(m.data);
  if (!decoded.ok) {
    out.invalid++;
    noteError(out.errors, 'message.data is not base64');
    return;
  }
  const attributes: Record<string, string> = {};
  for (const [k, v] of Object.entries(objectOf(m.attributes) ?? {})) {
    const s = str(v);
    if (s !== null) attributes[k] = s;
  }
  out.messages.push({
    data: decoded.data,
    attributes,
    messageId: str(m.messageId) ?? str(m.message_id),
    publishTime: parseTimestamp(m.publishTime ?? m.publish_time),
    orderingKey: str(m.orderingKey) ?? str(m.ordering_key),
    subscription: str(o.subscription),
    deliveryAttempt: num(o.deliveryAttempt ?? o.delivery_attempt),
  });
}

/**
 * Splits a push request into messages. `text` is the decoded body; `json` its parsed value when
 * it is JSON (undefined otherwise).
 */
export function parsePush(text: string, json: unknown, headers: HeaderBag): PushBody {
  const out: PushBody = { messages: [], wrapped: false, invalid: 0, errors: [] };
  const o = objectOf(json);
  if (isWrapper(o)) {
    out.wrapped = true;
    fromWrapper(o, out);
    return out;
  }
  if (Array.isArray(json) && json.length > 0 && json.every((x) => isWrapper(objectOf(x)))) {
    out.wrapped = true;
    for (const x of json.slice(0, MAX_GCP_RECORDS)) fromWrapper(x as Obj, out);
    if (json.length > MAX_GCP_RECORDS) {
      out.invalid += json.length - MAX_GCP_RECORDS;
      noteError(out.errors, `More than ${MAX_GCP_RECORDS} messages in one request`);
    }
    return out;
  }
  const metadata = first(headers['x-goog-pubsub-message-id']) !== null || first(headers['x-goog-pubsub-subscription-name']) !== null;
  out.messages.push({
    data: text.length ? text : null,
    attributes: metadata ? headerAttributes(headers) : {},
    messageId: first(headers['x-goog-pubsub-message-id']),
    publishTime: parseTimestamp(first(headers['x-goog-pubsub-publish-time'])),
    orderingKey: first(headers['x-goog-pubsub-ordering-key']),
    subscription: first(headers['x-goog-pubsub-subscription-name']),
    deliveryAttempt: null,
  });
  return out;
}

/** Parses message data as JSON: one value, or NDJSON lines; null for plain text. */
export function dataValues(data: string): unknown[] | null {
  const t = data.trim();
  if (!t || (t[0] !== '{' && t[0] !== '[')) return null;
  try {
    const v: unknown = JSON.parse(t);
    return [v];
  } catch {
    if (!t.includes('\n')) return null;
  }
  const values: unknown[] = [];
  for (const line of t.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    try {
      values.push(JSON.parse(l));
    } catch {
      return null;
    }
  }
  return values;
}

/** Entries of a parsed value: a LogEntry, an array of them, or {entries: [...]} (entries.write). */
export function entriesOf(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  const o = objectOf(v);
  if (o && Array.isArray(o.entries) && !('logName' in o && 'resource' in o && 'insertId' in o)) return o.entries;
  return [v];
}

/** Text data that is not JSON: one log per message. */
export function textLog(batch: GcpBatch, m: PubSubMessage, text: string, now: number): void {
  batch.logs.records.push({
    timestamp: m.publishTime ?? now,
    status: 'info',
    message: text.replace(/\s+$/, '').slice(0, 32_000),
    source: 'gcp',
    attributes: { gcp: { pubsub: { messageId: m.messageId, subscription: m.subscription, attributes: m.attributes } } },
    tags: {},
  });
  countKind(batch, 'pubsub');
}

/** `POST /gcp/logs`: Log Router sink messages (one LogEntry each) → logs and audit changes. */
export function gcpLogsBatch(push: PushBody, now = Date.now()): GcpBatch {
  const batch = newGcpBatch();
  batch.logs.invalid += push.invalid;
  batch.logs.errors.push(...push.errors);
  for (const m of push.messages) {
    if (batch.logs.records.length + batch.logs.invalid >= MAX_GCP_RECORDS) {
      batch.logs.invalid++;
      noteError(batch.logs.errors, `More than ${MAX_GCP_RECORDS} records in one request`);
      continue;
    }
    if (m.data === null) {
      batch.logs.invalid++;
      noteError(batch.logs.errors, 'Message without data');
      continue;
    }
    const values = dataValues(m.data);
    if (!values) {
      textLog(batch, m, m.data, now);
      continue;
    }
    const fallbackTime = m.publishTime ?? parseTimestamp(m.attributes['logging.googleapis.com/timestamp']);
    for (const v of values) {
      const entries = entriesOf(v);
      const room = Math.max(0, MAX_GCP_RECORDS - batch.logs.records.length - batch.logs.invalid);
      if (entries.length > room) {
        batch.logs.invalid += entries.length - room;
        noteError(batch.logs.errors, `More than ${MAX_GCP_RECORDS} records in one request`);
      }
      for (const entry of entries.slice(0, room)) addEntry(batch, entry, { now, fallbackTime });
    }
  }
  return batch;
}
