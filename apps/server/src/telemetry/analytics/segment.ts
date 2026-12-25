// The Segment tracking API wire format (https://segment.com/docs/connections/spec/): track, page,
// screen, identify, group and alias messages, sent one by one or in batches by analytics.js,
// analytics-next, analytics-node, the mobile and server libraries. Messages are normalized here
// into what the ingest pipeline stores; anything unknown is ignored rather than rejected.
import { parseUserAgent } from '../rum/ua';

export type MessageType = 'track' | 'page' | 'screen' | 'identify' | 'group' | 'alias';

export interface NormalizedMessage {
  type: MessageType;
  /** Event name: the track event, `$pageview` or `$screen`; null for identify / group / alias. */
  name: string | null;
  userId: string | null;
  anonymousId: string | null;
  /** alias: the id being merged into userId. */
  previousId: string | null;
  groupId: string | null;
  /** identify and group traits. */
  traits: Record<string, unknown> | null;
  properties: Record<string, unknown>;
  context: Record<string, unknown>;
  ts: number;
  messageId: string | null;
  dedupKey: string | null;
  sessionId: string | null;
  page: string | null;
  url: string | null;
  referrer: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  version: string | null;
}

export interface NormalizeOptions {
  receivedAt: number;
  /** Batch-level sentAt (analytics-node puts it on the batch). */
  sentAt?: unknown;
  /** Batch-level context merged under each message's context. */
  context?: Record<string, unknown> | null;
  /** Implied type for single-message endpoints (`/v1/track`, `/t`…). */
  type?: MessageType;
  /** Prefix of the dedup key (source id, or `api`). */
  dedupScope: string;
  /** Request User-Agent and CDN country, used for browser sources when the message has none. */
  requestUserAgent?: string | null;
  requestCountry?: string | null;
  browserSource?: boolean;
}

export const MAX_MESSAGE_BYTES = 32 * 1024;
export const MAX_BATCH_BYTES = 500 * 1024;
const MAX_NAME = 200;
const MAX_ID = 255;
const MAX_FUTURE_MS = 60_000;

const TYPE_ALIASES: Record<string, MessageType> = {
  track: 'track',
  t: 'track',
  page: 'page',
  p: 'page',
  screen: 'screen',
  s: 'screen',
  identify: 'identify',
  i: 'identify',
  group: 'group',
  g: 'group',
  alias: 'alias',
  a: 'alias',
};

export function messageTypeOf(v: unknown): MessageType | null {
  return typeof v === 'string' ? (TYPE_ALIASES[v.toLowerCase()] ?? null) : null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Record<string, unknown> => (isObj(v) ? v : {});

function idOf(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, MAX_ID) : null;
}

function textOf(v: unknown, max = 2000): string | null {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

function timeOf(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e11 ? v : v * 1000;
  if (typeof v !== 'string' || !v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

function pathOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).pathname || '/';
  } catch {
    return null;
  }
}

function countryCode(v: unknown): string | null {
  const s = textOf(v, 64);
  if (!s) return null;
  return /^[a-z]{2}$/i.test(s) ? s.toUpperCase() : s;
}

/** The event time: the client clock corrected by the gap between sentAt and the server's receivedAt. */
export function eventTime(msg: Record<string, unknown>, receivedAt: number, batchSentAt?: unknown): number {
  const t = timeOf(msg.timestamp) ?? timeOf(msg.originalTimestamp);
  const sentAt = timeOf(msg.sentAt) ?? timeOf(batchSentAt);
  let ts = t === null ? receivedAt : sentAt !== null && sentAt >= t ? receivedAt - (sentAt - t) : t;
  if (ts > receivedAt + MAX_FUTURE_MS) ts = receivedAt;
  return Math.round(ts);
}

function sessionOf(msg: Record<string, unknown>, context: Record<string, unknown>, properties: Record<string, unknown>): string | null {
  const integrations = obj(msg.integrations);
  const amplitude = obj(integrations['Actions Amplitude'] ?? integrations.Amplitude);
  return (
    idOf(context.sessionId) ??
    idOf(obj(context.opsvorn).sessionId) ??
    idOf(properties.$session_id) ??
    idOf(amplitude.session_id) ??
    null
  );
}

/** Context kept on the event (the IP and raw user agent are dropped). */
function keptContext(context: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['library', 'locale', 'timezone', 'campaign', 'app', 'screen', 'network', 'referrer']) {
    if (context[key] !== undefined) out[key] = context[key];
  }
  const device = obj(context.device);
  const d: Record<string, unknown> = {};
  for (const key of ['type', 'model', 'manufacturer', 'name']) if (device[key] !== undefined) d[key] = device[key];
  if (Object.keys(d).length) out.device = d;
  const page = obj(context.page);
  if (page.title !== undefined) out.page = { title: page.title };
  return out;
}

export type NormalizeResult = { ok: true; message: NormalizedMessage } | { ok: false; error: string };

/** Normalizes one Segment message; errors describe why it was dropped. */
export function normalizeMessage(raw: unknown, opts: NormalizeOptions): NormalizeResult {
  if (!isObj(raw)) return { ok: false, error: 'message is not an object' };
  const type = messageTypeOf(raw.type) ?? opts.type ?? null;
  if (!type) return { ok: false, error: `unknown message type ${JSON.stringify(raw.type ?? null)}` };

  const context = { ...obj(opts.context), ...obj(raw.context) };
  const properties: Record<string, unknown> = { ...obj(raw.properties) };
  const userId = idOf(raw.userId ?? raw.user_id);
  const anonymousId = idOf(raw.anonymousId ?? raw.anonymous_id);
  if (!userId && !anonymousId) return { ok: false, error: 'userId or anonymousId is required' };

  let name: string | null = null;
  const page = obj(context.page);
  let pagePath: string | null = null;
  let url = textOf(properties.url) ?? textOf(page.url);
  const referrer = textOf(properties.referrer) ?? textOf(page.referrer);
  if (type === 'track') {
    name = textOf(raw.event, MAX_NAME);
    if (!name) return { ok: false, error: 'track messages need an "event"' };
    pagePath = textOf(page.path) ?? pathOf(textOf(page.url));
    url = textOf(page.url);
  } else if (type === 'page') {
    name = '$pageview';
    const pageName = textOf(raw.name, MAX_NAME);
    if (pageName && properties.name === undefined) properties.name = pageName;
    const category = textOf(raw.category, MAX_NAME);
    if (category && properties.category === undefined) properties.category = category;
    pagePath = textOf(properties.path) ?? textOf(page.path) ?? pathOf(url);
    if (pagePath && properties.path === undefined) properties.path = pagePath;
    if (properties.title === undefined && page.title !== undefined) properties.title = page.title;
  } else if (type === 'screen') {
    name = '$screen';
    const screenName = textOf(raw.name, MAX_NAME) ?? textOf(properties.name, MAX_NAME);
    if (screenName && properties.name === undefined) properties.name = screenName;
    pagePath = screenName;
  }

  // UTM parameters from context.campaign become properties (when not already set).
  const campaign = obj(context.campaign);
  for (const [key, prop] of [['source', 'utm_source'], ['medium', 'utm_medium'], ['name', 'utm_campaign'], ['term', 'utm_term'], ['content', 'utm_content']] as const) {
    const v = textOf(campaign[key], 200);
    if (v && properties[prop] === undefined && name) properties[prop] = v;
  }

  const ua = textOf(context.userAgent, 1000) ?? (opts.browserSource ? (opts.requestUserAgent ?? null) : null);
  let browser: string | null = null;
  let os: string | null = textOf(obj(context.os).name, 64);
  let device: string | null = null;
  if (ua) {
    const info = parseUserAgent(ua);
    browser = info.browser;
    os = os ?? info.os;
    device = info.device;
  }
  const ctxDevice = obj(context.device);
  if (!device && ctxDevice.type) {
    const t = String(ctxDevice.type).toLowerCase();
    device = t === 'ios' || t === 'android' || t === 'mobile' ? 'mobile' : t === 'tablet' ? 'tablet' : t;
  }
  const country = countryCode(obj(context.location).country) ?? (ua ? (opts.requestCountry ?? null) : null);
  const version = textOf(obj(context.app).version, 64) ?? textOf(properties.$app_version, 64);

  const traits = type === 'identify' || type === 'group' ? { ...obj(context.traits), ...obj(raw.traits) } : null;
  const messageId = idOf(raw.messageId ?? raw.message_id);
  const groupId = idOf(raw.groupId) ?? idOf(context.groupId);
  const previousId = type === 'alias' ? idOf(raw.previousId ?? raw.previous_id) : null;
  if (type === 'alias' && (!previousId || !userId)) return { ok: false, error: 'alias messages need "previousId" and "userId"' };
  if (type === 'group' && !groupId) return { ok: false, error: 'group messages need a "groupId"' };

  return {
    ok: true,
    message: {
      type,
      name,
      userId,
      anonymousId,
      previousId,
      groupId,
      traits,
      properties,
      context: keptContext(context),
      ts: eventTime(raw, opts.receivedAt, opts.sentAt),
      messageId,
      dedupKey: messageId ? `${opts.dedupScope}:${messageId}` : null,
      sessionId: sessionOf(raw, context, properties),
      page: pagePath ? pagePath.slice(0, 1000) : null,
      url: url ? url.slice(0, 2000) : null,
      referrer: referrer ? referrer.slice(0, 2000) : null,
      browser,
      os,
      device,
      country,
      version,
    },
  };
}

export interface ParsedBatch {
  messages: NormalizedMessage[];
  errors: string[];
  /** Write key found in the body (analytics.js and analytics-next send it there). */
  writeKey: string | null;
}

/**
 * Parses a request body: a batch (`{ batch: [...] }`), an array of messages, or one message
 * (single-message endpoints). Oversized messages are dropped (32 KB each, as with Segment).
 */
export function parseSegmentBody(body: unknown, opts: NormalizeOptions): ParsedBatch {
  const errors: string[] = [];
  let list: unknown[];
  let batchContext: Record<string, unknown> | null = opts.context ?? null;
  let sentAt = opts.sentAt;
  let writeKey: string | null = null;
  if (Array.isArray(body)) list = body;
  else if (isObj(body) && Array.isArray(body.batch)) {
    list = body.batch;
    if (isObj(body.context)) batchContext = { ...obj(batchContext), ...body.context };
    sentAt = body.sentAt ?? sentAt;
    writeKey = idOf(body.writeKey);
  } else if (isObj(body)) {
    list = [body];
  } else return { messages: [], errors: ['body must be a JSON object or array'], writeKey: null };

  const messages: NormalizedMessage[] = [];
  for (const raw of list) {
    if (isObj(raw) && !writeKey) writeKey = idOf(raw.writeKey);
    if (JSON.stringify(raw ?? null).length > MAX_MESSAGE_BYTES) {
      errors.push('message exceeds 32 KB');
      continue;
    }
    const res = normalizeMessage(raw, { ...opts, context: batchContext, sentAt });
    if (res.ok) messages.push(res.message);
    else errors.push(res.error);
  }
  return { messages, errors, writeKey };
}
