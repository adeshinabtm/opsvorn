// Normalization of error events from every source into one shape, plus the Sentry event and
// envelope formats (so Sentry SDKs can report to Opsvorn unchanged).
import { createHash, randomUUID } from 'node:crypto';
import { isLibrary, normalizeFile, normalizeFn, parseStack as parseServerStack } from '../traces/errors';
import { parseStack as parseBrowserStack } from '../rum/fingerprint';
import { ERROR_SOURCES, type Breadcrumb, type ChainedException, type ErrorEventInput, type ErrorFrame, type ErrorFrameInput, type ErrorLevel, type ErrorSourceKind, type ErrorUser, type NormalizedErrorEvent } from './types';
import { DAY, MINUTE, clampStr, isObj, normalizeRelease, toEpochMs } from './util';

export const LIMITS = {
  frames: 100,
  causes: 5,
  breadcrumbs: 100,
  tags: 50,
  message: 4000,
  contextBytes: 16_000,
  /** Events older than this are rejected (retention). */
  maxAgeMs: 30 * DAY,
  /** Clock skew tolerated for events from the future. */
  maxFutureMs: 5 * MINUTE,
};

export class InvalidEvent extends Error {}

const LEVELS: Record<string, ErrorLevel> = {
  fatal: 'fatal',
  critical: 'fatal',
  crit: 'fatal',
  emergency: 'fatal',
  emerg: 'fatal',
  alert: 'fatal',
  panic: 'fatal',
  error: 'error',
  err: 'error',
  exception: 'error',
  warning: 'warning',
  warn: 'warning',
  info: 'info',
  information: 'info',
  notice: 'info',
  debug: 'info',
  log: 'info',
  trace: 'info',
};

export const normalizeLevel = (v: unknown): ErrorLevel => LEVELS[String(v ?? '').toLowerCase()] ?? 'error';

const ID_RE = /^[\w.:@-]{1,64}$/;

function frameOf(f: ErrorFrameInput): ErrorFrame | null {
  if (!isObj(f)) return null;
  const fn = clampStr(f.function, 300);
  const file = clampStr(f.file, 500);
  const module = clampStr(f.module, 300);
  if (!fn && !file && !module) return null;
  const line = Number.isFinite(Number(f.line)) && f.line !== null && f.line !== undefined ? Math.max(0, Math.round(Number(f.line))) : null;
  const column = Number.isFinite(Number(f.column)) && f.column !== null && f.column !== undefined ? Math.max(0, Math.round(Number(f.column))) : null;
  // Java-style frames: the module (class) is part of the function name, like in parsed stacks.
  const qualified = fn && module && !file?.includes('/') && !fn.includes(module) && /^[\w$.]+$/.test(module) && module.includes('.') ? `${module}.${fn}` : fn;
  const nfn = normalizeFn(qualified);
  const nfile = normalizeFile(file ?? module);
  const raw = [fn, file, module].filter(Boolean).join(' ');
  const frame: ErrorFrame = {
    function: fn,
    module,
    file,
    line,
    column,
    inApp: typeof f.inApp === 'boolean' ? f.inApp : !isLibrary(raw, file ?? module, qualified),
    normalized: [nfn, nfile].filter(Boolean).join(' @ ') || raw.replace(/\d+/g, '#'),
  };
  const ctxLine = clampStr(f.contextLine, 500);
  if (ctxLine) frame.contextLine = ctxLine;
  if (Array.isArray(f.preContext)) frame.preContext = f.preContext.slice(-5).map((l) => String(l ?? '').slice(0, 500));
  if (Array.isArray(f.postContext)) frame.postContext = f.postContext.slice(0, 5).map((l) => String(l ?? '').slice(0, 500));
  return frame;
}

/** Frames of a raw stack trace (server languages, then browser formats), innermost first. */
export function framesFromStack(stack: string | null | undefined): ErrorFrame[] {
  if (!stack) return [];
  const server = parseServerStack(stack);
  if (server.length) {
    return server.slice(0, LIMITS.frames).map((f) => {
      const m = /:(\d+):(\d+)\)?$/.exec(f.raw);
      return { function: f.fn, module: null, file: f.file, line: f.line, column: m ? Number(m[2]) : null, inApp: f.inApp, normalized: f.normalized };
    });
  }
  return parseBrowserStack(stack, LIMITS.frames).map((f) => {
    const raw = `${f.fn ?? ''}@${f.file ?? ''}`;
    const nfn = normalizeFn(f.fn);
    const nfile = normalizeFile(f.file);
    return { function: f.fn, module: null, file: f.file, line: f.line, column: f.col, inApp: !isLibrary(raw, f.file, f.fn), normalized: [nfn, nfile].filter(Boolean).join(' @ ') || raw };
  });
}

/** "TypeError: boom" -> type and message from the first line of a stack trace. */
function headOfStack(stack: string | null): { type: string | null; message: string | null } {
  const first = (stack ?? '').split('\n', 1)[0]?.trim() ?? '';
  const m = /^([A-Za-z_$][\w$.]*(?:Error|Exception|Panic|Fault|Interrupt|Exit|Warning)|Error|panic):\s*(.*)$/.exec(first);
  if (m) return { type: m[1]!, message: m[2] ?? '' };
  // Custom error classes ("CardDeclined: ...") count as the header when "at ..." frames follow.
  const loose = /^([A-Za-z_$][\w$.]{0,150}):\s*(.*)$/.exec(first);
  return loose && /\n\s+at\s/.test(stack ?? '') ? { type: loose[1]!, message: loose[2] ?? '' } : { type: null, message: null };
}

function stringRecord(v: unknown, max = LIMITS.tags): Record<string, string> {
  const out: Record<string, string> = {};
  const entries: Array<[unknown, unknown]> = Array.isArray(v) ? v.filter((p) => Array.isArray(p) && p.length === 2).map((p) => [p[0], p[1]] as [unknown, unknown]) : isObj(v) ? Object.entries(v) : [];
  for (const [k, val] of entries) {
    if (Object.keys(out).length >= max) break;
    const key = clampStr(k, 100);
    if (!key || val === undefined || val === null || typeof val === 'object') continue;
    const s = clampStr(val, 300);
    if (s !== null) out[key] = s;
  }
  return out;
}

function boundedJson(v: unknown, maxBytes: number): Record<string, unknown> {
  if (!isObj(v)) return {};
  try {
    const s = JSON.stringify(v);
    if (s.length <= maxBytes) return JSON.parse(s) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    let used = 2;
    for (const [k, val] of Object.entries(v)) {
      const part = JSON.stringify(val);
      if (part === undefined || used + k.length + part.length + 4 > maxBytes) continue;
      out[k] = JSON.parse(part);
      used += k.length + part.length + 4;
    }
    return out;
  } catch {
    return {};
  }
}

function breadcrumbsOf(v: unknown): Breadcrumb[] {
  const list = Array.isArray(v) ? v : isObj(v) && Array.isArray(v.values) ? v.values : [];
  return list
    .slice(-LIMITS.breadcrumbs)
    .filter(isObj)
    .map((b) => {
      const crumb: Breadcrumb = {};
      if (b.timestamp !== undefined || b.ts !== undefined) crumb.ts = new Date(toEpochMs(b.timestamp ?? b.ts, Date.now())).toISOString();
      for (const k of ['type', 'category', 'level'] as const) {
        const s = clampStr(b[k], 100);
        if (s) crumb[k] = s;
      }
      const msg = clampStr(b.message, 1000);
      if (msg) crumb.message = msg;
      if (isObj(b.data)) crumb.data = boundedJson(b.data, 2000);
      return crumb;
    });
}

function userOf(v: unknown): ErrorUser | null {
  if (!isObj(v)) return null;
  const u: ErrorUser = {};
  const id = clampStr(v.id, 200);
  const email = clampStr(v.email, 200);
  const username = clampStr(v.username ?? v.name, 200);
  const ip = clampStr(v.ip ?? v.ip_address, 64);
  if (id) u.id = id;
  if (email) u.email = email;
  if (username) u.username = username;
  if (ip && ip !== '{{auto}}') u.ip = ip;
  return Object.keys(u).length ? u : null;
}

/** Identity used to count affected users: the user id, else e-mail, username, a hashed IP or the session. */
export function userKeyOf(user: ErrorUser | null, sessionId: string | null): string | null {
  if (user?.id) return `id:${user.id}`;
  if (user?.email) return `email:${user.email.toLowerCase()}`;
  if (user?.username) return `name:${user.username}`;
  if (user?.ip) return `ip:${createHash('sha256').update(user.ip).digest('hex').slice(0, 16)}`;
  if (sessionId) return `session:${sessionId}`;
  return null;
}

const SAFE_HEADERS = new Set(['user-agent', 'referer', 'content-type', 'accept', 'accept-language', 'host', 'x-request-id']);

function requestOf(v: unknown): NormalizedErrorEvent['request'] {
  if (!isObj(v)) return null;
  const method = clampStr(v.method, 16)?.toUpperCase();
  const url = clampStr(v.url, 2000)?.replace(/([?&](?:token|key|password|secret|auth|sig|signature|access_token)=)[^&#]*/gi, '$1[redacted]');
  const headers: Record<string, string> = {};
  const raw = Array.isArray(v.headers) ? Object.fromEntries(v.headers.filter((p) => Array.isArray(p) && p.length === 2)) : isObj(v.headers) ? v.headers : {};
  for (const [k, val] of Object.entries(raw)) {
    if (SAFE_HEADERS.has(k.toLowerCase()) && (typeof val === 'string' || typeof val === 'number')) headers[k.toLowerCase()] = String(val).slice(0, 500);
  }
  if (!method && !url) return null;
  return { ...(method ? { method } : {}), ...(url ? { url } : {}), ...(Object.keys(headers).length ? { headers } : {}) };
}

export interface NormalizeDefaults {
  source?: ErrorSourceKind;
  service?: string | null;
  env?: string | null;
  release?: string | null;
  platform?: string | null;
  now?: number;
}

/** Validates and normalizes one event; throws InvalidEvent with a readable reason. */
export function normalizeEvent(input: ErrorEventInput, d: NormalizeDefaults = {}): NormalizedErrorEvent {
  if (!isObj(input)) throw new InvalidEvent('event must be an object');
  const now = d.now ?? Date.now();
  const ts = toEpochMs(input.ts, now);
  if (ts < now - LIMITS.maxAgeMs) throw new InvalidEvent('event is older than the 30-day retention');
  const stack = typeof input.stack === 'string' ? input.stack.slice(0, 64_000) : null;
  const head = headOfStack(stack);
  const errorType = clampStr(input.errorType ?? input.type, 200) ?? head.type ?? 'Error';
  const message = clampStr(input.message, LIMITS.message) ?? head.message ?? '';
  const service = clampStr(input.service, 200) ?? clampStr(d.service, 200);
  if (!service) throw new InvalidEvent('service is required');
  const source = (ERROR_SOURCES as readonly string[]).includes(String(input.source)) ? (input.source as ErrorSourceKind) : (d.source ?? 'sdk');
  const frames = (Array.isArray(input.frames) && input.frames.length ? input.frames.slice(0, LIMITS.frames).map(frameOf).filter((f): f is ErrorFrame => !!f) : framesFromStack(stack)).slice(0, LIMITS.frames);
  const causes: ChainedException[] = (Array.isArray(input.causes) ? input.causes : []).slice(0, LIMITS.causes).filter(isObj).map((c) => {
    const cstack = typeof c.stack === 'string' ? c.stack.slice(0, 64_000) : null;
    return {
      type: clampStr(c.type, 200) ?? headOfStack(cstack).type ?? 'Error',
      message: clampStr(c.message, 2000) ?? headOfStack(cstack).message ?? '',
      frames: (Array.isArray(c.frames) && c.frames.length ? c.frames.slice(0, 50).map(frameOf).filter((f): f is ErrorFrame => !!f) : framesFromStack(cstack)).slice(0, 50),
    };
  });
  const user = userOf(input.user);
  const sessionId = clampStr(input.sessionId, 128);
  const eventId = clampStr(input.eventId, 64);
  const traceId = clampStr(input.traceId, 64)?.toLowerCase().replace(/-/g, '') ?? null;
  const spanId = clampStr(input.spanId, 32)?.toLowerCase() ?? null;
  const fingerprint = Array.isArray(input.fingerprint) ? input.fingerprint.map((p) => clampStr(p, 300)).filter((p): p is string => !!p).slice(0, 10) : null;
  const weight = Number(input.weight);
  return {
    eventId: eventId && ID_RE.test(eventId) ? eventId.toLowerCase() : randomUUID().replace(/-/g, ''),
    ts: Math.min(ts, now + LIMITS.maxFutureMs),
    source,
    service,
    env: clampStr(input.env, 100) ?? clampStr(d.env, 100) ?? '',
    release: normalizeRelease(input.release ?? input.version) ?? normalizeRelease(d.release),
    platform: clampStr(input.platform, 50)?.toLowerCase() ?? clampStr(d.platform, 50) ?? null,
    level: normalizeLevel(input.level),
    errorType,
    message,
    frames,
    causes,
    handled: typeof input.handled === 'boolean' ? input.handled : null,
    user,
    userKey: userKeyOf(user, sessionId),
    sessionId,
    traceId: traceId && /^[0-9a-f]{16,32}$/.test(traceId) ? traceId.padStart(32, '0') : null,
    spanId: spanId && /^[0-9a-f]{16}$/.test(spanId) ? spanId : null,
    url: clampStr(input.url, 2000),
    resource: clampStr(input.resource, 500),
    tags: stringRecord(input.tags),
    context: boundedJson(input.context, LIMITS.contextBytes),
    breadcrumbs: breadcrumbsOf(input.breadcrumbs),
    request: requestOf(input.request),
    clientFingerprint: fingerprint && fingerprint.length ? fingerprint : null,
    sourceRef: clampStr(input.sourceRef, 300),
    weight: Number.isFinite(weight) && weight >= 1 ? Math.min(10_000, Math.floor(weight)) : 1,
    groupKey: clampStr(input.groupKey, 100),
    culprit: clampStr(input.culprit, 300),
  };
}

// ---------------------------------------------------------------- Sentry events

export interface SentryProjectDefaults {
  service: string;
  env: string | null;
  platform: string | null;
}

function sentryFrames(v: unknown): ErrorFrameInput[] {
  const frames = isObj(v) && Array.isArray(v.frames) ? v.frames : [];
  // Sentry sends frames oldest first (the crashing frame last); Opsvorn keeps innermost first.
  return frames
    .filter(isObj)
    .slice(-LIMITS.frames)
    .reverse()
    .map((f) => ({
      function: clampStr(f.function, 300),
      module: clampStr(f.module ?? f.package, 300),
      file: clampStr(f.filename ?? f.abs_path, 500),
      line: typeof f.lineno === 'number' ? f.lineno : null,
      column: typeof f.colno === 'number' ? f.colno : null,
      inApp: typeof f.in_app === 'boolean' ? f.in_app : null,
      contextLine: clampStr(f.context_line, 500),
      preContext: Array.isArray(f.pre_context) ? f.pre_context.map(String) : null,
      postContext: Array.isArray(f.post_context) ? f.post_context.map(String) : null,
    }));
}

function sentryMessage(ev: Record<string, unknown>): string | null {
  const m = ev.message ?? ev.logentry;
  if (typeof m === 'string') return m;
  if (isObj(m)) return clampStr(m.formatted ?? m.message, LIMITS.message);
  return null;
}

/** Maps a Sentry event payload (store endpoint or envelope "event" item) to an error event. */
export function sentryEventToInput(ev: Record<string, unknown>, project: SentryProjectDefaults): ErrorEventInput {
  const exceptions = isObj(ev.exception) && Array.isArray(ev.exception.values) ? ev.exception.values.filter(isObj) : Array.isArray(ev.exception) ? ev.exception.filter(isObj) : [];
  // The last exception is the one that was raised; earlier ones are its causes (oldest first).
  const main = exceptions[exceptions.length - 1];
  const causes = exceptions.slice(0, -1).reverse();
  const threads = isObj(ev.threads) && Array.isArray(ev.threads.values) ? ev.threads.values.filter(isObj) : [];
  const thread = threads.find((t) => t.crashed === true) ?? threads.find((t) => t.current === true) ?? threads[0];
  const stacktrace = main?.stacktrace ?? ev.stacktrace ?? thread?.stacktrace;
  const tags = stringRecord(ev.tags, 100);
  const contexts = isObj(ev.contexts) ? ev.contexts : {};
  const trace = isObj(contexts.trace) ? contexts.trace : {};
  const os = isObj(contexts.os) ? contexts.os : null;
  const browser = isObj(contexts.browser) ? contexts.browser : null;
  const device = isObj(contexts.device) ? contexts.device : null;
  const runtime = isObj(contexts.runtime) ? contexts.runtime : null;
  const derived: Record<string, string> = {};
  const name = (c: Record<string, unknown> | null) => (c ? [clampStr(c.name, 100), clampStr(c.version, 50)].filter(Boolean).join(' ') : '');
  if (browser && name(browser)) derived.browser = clampStr(browser.name, 100) ?? '';
  if (os && name(os)) derived.os = clampStr(os.name, 100) ?? '';
  if (device && clampStr(device.model ?? device.family, 100)) derived.device = clampStr(device.model ?? device.family, 100)!;
  if (runtime && name(runtime)) derived.runtime = name(runtime);
  const serverName = clampStr(ev.server_name, 200);
  if (serverName) derived.host = serverName;
  const logger = clampStr(ev.logger, 200);
  if (logger) derived.logger = logger;
  const transaction = clampStr(ev.transaction, 500);
  if (transaction) derived.transaction = transaction;
  const sdk = isObj(ev.sdk) ? [clampStr(ev.sdk.name, 100), clampStr(ev.sdk.version, 50)].filter(Boolean).join('/') : '';
  if (sdk) derived.sdk = sdk;
  const mechanism = main && isObj(main.mechanism) ? main.mechanism : null;
  const request = isObj(ev.request) ? ev.request : null;
  const user = isObj(ev.user) ? ev.user : null;
  const msg = sentryMessage(ev);
  const mainType = main ? clampStr(main.type, 200) : null;
  const mainValue = main ? clampStr(main.value, LIMITS.message) : null;
  const context: Record<string, unknown> = {};
  if (isObj(ev.extra) && Object.keys(ev.extra).length) context.extra = ev.extra;
  for (const [k, v] of Object.entries(contexts)) if (k !== 'trace' && isObj(v)) context[k] = v;
  if (main && isObj(main.mechanism)) context.mechanism = main.mechanism;
  return {
    eventId: clampStr(ev.event_id, 64),
    ts: (ev.timestamp as number | string | undefined) ?? null,
    source: 'sdk',
    service: tags.service ?? tags['service.name'] ?? project.service,
    env: clampStr(ev.environment, 100) ?? project.env,
    release: clampStr(ev.release, 200),
    platform: clampStr(ev.platform, 50) ?? project.platform,
    level: clampStr(ev.level, 20) ?? (main ? 'error' : 'info'),
    errorType: mainType ?? (main ? 'Error' : 'Message'),
    message: mainValue ?? msg ?? '',
    frames: sentryFrames(stacktrace),
    causes: causes.map((c) => ({ type: clampStr(c.type, 200), message: clampStr(c.value, 2000), frames: sentryFrames(c.stacktrace) })),
    handled: mechanism && typeof mechanism.handled === 'boolean' ? mechanism.handled : null,
    user: user ? { id: clampStr(user.id, 200) ?? undefined, email: clampStr(user.email, 200) ?? undefined, username: clampStr(user.username, 200) ?? undefined, ip: clampStr(user.ip_address, 64) ?? undefined } : null,
    sessionId: null,
    traceId: clampStr(trace.trace_id, 64),
    spanId: clampStr(trace.span_id, 32),
    url: request ? clampStr(request.url, 2000) : null,
    resource: transaction,
    tags: { ...derived, ...tags },
    context,
    breadcrumbs: ev.breadcrumbs as Breadcrumb[] | null,
    request: request ? { method: clampStr(request.method, 16), url: clampStr(request.url, 2000), headers: isObj(request.headers) ? request.headers : null } : null,
    fingerprint: Array.isArray(ev.fingerprint) ? ev.fingerprint.map((p) => String(p)) : null,
    culprit: clampStr(ev.culprit, 300),
  };
}

// ---------------------------------------------------------------- Sentry envelopes

export interface EnvelopeItem {
  type: string;
  headers: Record<string, unknown>;
  payload: Buffer;
}

export interface Envelope {
  headers: Record<string, unknown>;
  items: EnvelopeItem[];
}

function readLine(buf: Buffer, pos: number): { line: Buffer; next: number } {
  const nl = buf.indexOf(0x0a, pos);
  if (nl < 0) return { line: buf.subarray(pos), next: buf.length };
  return { line: buf.subarray(pos, nl), next: nl + 1 };
}

function parseHeader(line: Buffer, what: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(line.toString('utf8') || '{}');
  } catch {
    throw new InvalidEvent(`invalid envelope ${what} header`);
  }
  if (!isObj(v)) throw new InvalidEvent(`invalid envelope ${what} header`);
  return v;
}

/** Parses a Sentry envelope: a header line, then items of a header line and a payload (sized by `length` or ending at a newline). */
export function parseEnvelope(buf: Buffer, maxItems = 100): Envelope {
  let pos = 0;
  const first = readLine(buf, pos);
  const headers = parseHeader(first.line, 'envelope');
  pos = first.next;
  const items: EnvelopeItem[] = [];
  while (pos < buf.length && items.length < maxItems) {
    const h = readLine(buf, pos);
    pos = h.next;
    if (!h.line.toString('utf8').trim()) continue;
    const itemHeaders = parseHeader(h.line, 'item');
    const length = typeof itemHeaders.length === 'number' && itemHeaders.length >= 0 ? itemHeaders.length : null;
    let payload: Buffer;
    if (length !== null) {
      if (pos + length > buf.length) throw new InvalidEvent('envelope item is truncated');
      payload = buf.subarray(pos, pos + length);
      pos += length;
      if (buf[pos] === 0x0a) pos++;
    } else {
      const p = readLine(buf, pos);
      payload = p.line;
      pos = p.next;
    }
    items.push({ type: String(itemHeaders.type ?? ''), headers: itemHeaders, payload });
  }
  return { headers, items };
}

export function jsonPayload(item: EnvelopeItem): Record<string, unknown> | null {
  try {
    const v = JSON.parse(item.payload.toString('utf8'));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}
