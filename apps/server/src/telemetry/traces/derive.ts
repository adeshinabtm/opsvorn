// Span normalization and derivations: validation and size limits, Datadog-style resources, HTTP
// status, peer services (inferred downstream dependencies), error inference and SQL obfuscation.
// Everything here is pure so it can be unit-tested without a database.
import { SYNTHETICS_SERVICE } from '../../shared/apm';
import { SPAN_KINDS, type SpanKind, type SpanStatus } from '../../shared/telemetry';
import type { SpanEventInput, SpanInput, SpanLinkInput } from '../types';

export const SPAN_LIMITS = {
  maxEvents: 128,
  maxLinks: 128,
  maxAttributeKeys: 256,
  maxStringLength: 4096,
  /** Stack traces and SQL statements may be longer than ordinary attribute values. */
  maxLongStringLength: 32_768,
  maxAttributeBytes: 64 * 1024,
  maxDepth: 6,
  maxArrayItems: 128,
  maxNameLength: 300,
  maxResourceLength: 500,
  maxServiceLength: 100,
  maxTagLength: 200,
  maxStatusMessageLength: 2000,
  /** Spans may start at most this far in the future (clock skew). */
  maxFutureUs: 24 * 3600 * 1e6,
  maxDurationUs: 30 * 24 * 3600 * 1e6,
} as const;

export const TRUNCATION_MARKER = '…[truncated]';

/** Service name of the client spans recorded for Opsvorn's own synthetic checks. */
export { SYNTHETICS_SERVICE };
const MIN_START_US = Date.UTC(2000, 0, 1) * 1000;
const LONG_KEYS = new Set(['exception.stacktrace', 'error.stack', 'db.statement', 'db.query.text', 'opsvorn.exception.frames']);

export type PeerType = 'db' | 'cache' | 'queue' | 'http' | 'rpc' | 'service';

export interface ErrorInfo {
  type: string;
  message: string;
  stack: string | null;
  /** True when the info comes from an exception event or error attributes (not just a status). */
  hasException: boolean;
}

export interface NormalizedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  name: string;
  resource: string;
  kind: SpanKind;
  startUs: number;
  durationUs: number;
  durationMs: number;
  status: SpanStatus;
  statusMessage: string | null;
  env: string | null;
  host: string | null;
  version: string | null;
  httpStatus: number | null;
  peerService: string | null;
  peerType: PeerType | null;
  attributes: Record<string, unknown>;
  resourceAttributes: Record<string, unknown>;
  events: Array<{ timeUs: number; name: string; attributes: Record<string, unknown> }>;
  links: Array<{ traceId: string; spanId: string; attributes: Record<string, unknown> }>;
  error: ErrorInfo | null;
  /** web | rpc | queue | custom — what this span says about its service (entry spans only). */
  serviceType: 'web' | 'rpc' | 'queue' | 'custom' | null;
  language: string | null;
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const ZERO32 = '0'.repeat(32);
const ZERO16 = '0'.repeat(16);

export const isTraceId = (v: unknown): v is string => typeof v === 'string' && HEX32.test(v) && v !== ZERO32;
export const isSpanId = (v: unknown): v is string => typeof v === 'string' && HEX16.test(v) && v !== ZERO16;

// ------------------------------------------------------------------------------------------ helpers

export function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return value.slice(0, Math.max(0, max - TRUNCATION_MARKER.length)) + TRUNCATION_MARKER;
}

function cleanTag(v: unknown, max: number = SPAN_LIMITS.maxTagLength): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? truncate(s, max) : null;
}

interface SanitizeState {
  truncated: boolean;
}

function sanitizeValue(v: unknown, key: string, depth: number, state: SanitizeState): unknown {
  if (v === null || v === undefined) return null;
  switch (typeof v) {
    case 'string': {
      const max = LONG_KEYS.has(key) ? SPAN_LIMITS.maxLongStringLength : SPAN_LIMITS.maxStringLength;
      if (v.length > max) state.truncated = true;
      return truncate(v, max);
    }
    case 'number':
      return Number.isFinite(v) ? v : String(v);
    case 'boolean':
      return v;
    case 'bigint':
      return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
    case 'object': {
      if (depth >= SPAN_LIMITS.maxDepth) {
        state.truncated = true;
        return '[object]';
      }
      if (Array.isArray(v)) {
        if (v.length > SPAN_LIMITS.maxArrayItems) state.truncated = true;
        return v.slice(0, SPAN_LIMITS.maxArrayItems).map((x) => sanitizeValue(x, key, depth + 1, state));
      }
      if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
      return sanitizeObject(v as Record<string, unknown>, depth + 1, state);
    }
    default:
      return null;
  }
}

function sanitizeObject(obj: Record<string, unknown>, depth: number, state: SanitizeState): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [rawKey, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (n >= SPAN_LIMITS.maxAttributeKeys) {
      state.truncated = true;
      break;
    }
    const key = truncate(rawKey, 256);
    out[key] = sanitizeValue(value, key, depth, state);
    n++;
  }
  return out;
}

/** Copies an attribute map within the size limits; oversized maps keep their smallest values. */
export function sanitizeAttributes(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const state: SanitizeState = { truncated: false };
  let out = sanitizeObject(input as Record<string, unknown>, 0, state);
  let size = JSON.stringify(out).length;
  if (size > SPAN_LIMITS.maxAttributeBytes) {
    // Drop the largest values until the map fits, keeping every key visible.
    const entries = Object.entries(out)
      .map(([k, v]) => ({ k, v, size: JSON.stringify(v)?.length ?? 4 }))
      .sort((a, b) => b.size - a.size);
    for (const e of entries) {
      if (size <= SPAN_LIMITS.maxAttributeBytes) break;
      const replacement = typeof e.v === 'string' ? truncate(e.v, 256) : '[dropped: too large]';
      size -= e.size - JSON.stringify(replacement).length;
      out = { ...out, [e.k]: replacement };
    }
    state.truncated = true;
  }
  if (state.truncated) out['_opsvorn.truncated'] = true;
  return out;
}

/** Attribute lookup that accepts flat dotted keys and nested objects. */
export function attr(attrs: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(attrs, key)) {
      const v = attrs[key];
      if (v !== null && v !== undefined && v !== '') return v;
    }
    if (key.includes('.')) {
      let cur: unknown = attrs;
      for (const part of key.split('.')) {
        if (!cur || typeof cur !== 'object') {
          cur = undefined;
          break;
        }
        cur = (cur as Record<string, unknown>)[part];
      }
      if (cur !== null && cur !== undefined && cur !== '' && typeof cur !== 'object') return cur;
    }
  }
  return undefined;
}

function str(attrs: Record<string, unknown>, ...keys: string[]): string | null {
  const v = attr(attrs, ...keys);
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function int(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN;
  return Number.isInteger(n) ? n : null;
}

// ------------------------------------------------------------------------------------------ paths

const UUID_SEG = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const HEX_SEG = /^(0x)?[0-9a-f]{8,}$/i;
const NUM_SEG = /^[-+]?\d+([.,]\d+)?$/;

/** True for URL path segments that look like identifiers (numbers, UUIDs, hashes, tokens). */
export function isIdSegment(seg: string): boolean {
  if (!seg) return false;
  if (NUM_SEG.test(seg) || UUID_SEG.test(seg)) return true;
  if (HEX_SEG.test(seg) && /\d/.test(seg)) return true;
  const digits = (seg.match(/\d/g) ?? []).length;
  // Opaque tokens: long, or prefixed ids such as "ch_3NqA9xYz" / "usr-8f2k1" containing digits.
  if (digits > 0 && seg.length >= 16) return true;
  if (digits >= 2 && /^[a-z]{1,8}[_-][A-Za-z0-9]{6,}$/i.test(seg)) return true;
  // Short prefixed ids: "ord_123", "order-42".
  if (digits >= 2 && /^[a-z]{1,12}[_-]\d[A-Za-z0-9]*$/i.test(seg)) return true;
  if (/^[A-Za-z0-9+/_-]{20,}={0,2}$/.test(seg) && digits > 0) return true;
  return false;
}

/** Strips query and fragment and replaces id-like segments with "?" ("/users/42/orders" → "/users/?/orders"). */
export function normalizePath(raw: string): string {
  let p = raw.trim();
  const q = p.search(/[?#]/);
  if (q >= 0) p = p.slice(0, q);
  if (!p.startsWith('/')) p = `/${p}`;
  const segs = p.split('/').filter((s, i, all) => s !== '' || i === all.length - 1);
  const out = segs.slice(0, 12).map((s) => {
    let seg = s;
    try {
      seg = decodeURIComponent(s);
    } catch {
      // keep raw
    }
    return isIdSegment(seg) ? '?' : truncate(s, 64);
  });
  const joined = `/${out.join('/')}`.replace(/\/+$/, '') || '/';
  return truncate(joined, 200);
}

interface ParsedUrl {
  host: string | null;
  path: string | null;
}

function parseUrl(raw: string | null): ParsedUrl {
  if (!raw) return { host: null, path: null };
  try {
    const u = new URL(raw);
    return { host: u.host || null, path: u.pathname || '/' };
  } catch {
    if (raw.startsWith('/')) return { host: null, path: raw };
    return { host: null, path: null };
  }
}

// ------------------------------------------------------------------------------------------ SQL

/**
 * Replaces literals in a SQL statement with "?" (strings, numbers, hex/blob literals, dollar-quoted
 * strings) and collapses lists such as IN (?, ?, ?) and multi-row VALUES. Identifiers, keywords and
 * bind placeholders ($1, :name, ?) are kept.
 */
export function obfuscateSql(statement: string): string {
  let s = statement;
  // Dollar-quoted strings ($$…$$ or $tag$…$tag$).
  s = s.replace(/\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$/g, '?');
  // Single-quoted strings with '' or \' escapes, optionally prefixed (E'…', N'…', X'…', B'…').
  s = s.replace(/\b[EeNnXxBbUu]&?'(?:[^'\\]|''|\\.)*'/g, '?');
  s = s.replace(/'(?:[^'\\]|''|\\.)*'/g, '?');
  // Hex literals and numbers that are not part of identifiers or placeholders.
  s = s.replace(/(?<![\w$:@.])0x[0-9a-f]+\b/gi, '?');
  s = s.replace(/(?<![\w$:@.?])[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?(?![\w.])/gi, '?');
  // Collapse lists: IN (?, ?, ?) → IN (?), VALUES (?, ?), (?, ?) → VALUES (?, ?)
  s = s.replace(/\bIN\s*\(\s*(?:\?|\$\d+)(?:\s*,\s*(?:\?|\$\d+))*\s*\)/gi, 'IN (?)');
  s = s.replace(/(\(\s*\?(?:\s*,\s*\?)*\s*\))(?:\s*,\s*\(\s*\?(?:\s*,\s*\?)*\s*\))+/g, '$1');
  s = s.replace(/\s+/g, ' ').trim();
  return truncate(s, SPAN_LIMITS.maxLongStringLength);
}

const SQL_OPS = /^(SELECT|INSERT|UPDATE|DELETE|UPSERT|MERGE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|BEGIN|COMMIT|ROLLBACK|SET|SHOW|CALL|EXEC|EXECUTE|WITH|COPY|VACUUM|ANALYZE|EXPLAIN|GRANT|REVOKE|LOCK)\b/i;

function cleanIdent(s: string): string {
  return s.replace(/["`[\]]/g, '').replace(/;$/, '');
}

/** Main operation and table of a SQL statement ("SELECT users"). */
export function sqlSummary(statement: string): { op: string | null; table: string | null } {
  const s = statement.trim().replace(/^\(+/, '');
  const m = SQL_OPS.exec(s);
  if (!m) return { op: null, table: null };
  let op = m[1]!.toUpperCase();
  let body = s;
  if (op === 'WITH') {
    const main = /\)\s*(SELECT|INSERT|UPDATE|DELETE|MERGE)\b([\s\S]*)$/i.exec(s);
    if (main) {
      op = main[1]!.toUpperCase();
      body = `${main[1]}${main[2]}`;
    }
  }
  const ident = '((?:[\\w$]+|"[^"]+"|`[^`]+`|\\[[^\\]]+\\])(?:\\.(?:[\\w$]+|"[^"]+"|`[^`]+`|\\[[^\\]]+\\]))*)';
  let table: string | null = null;
  const pick = (re: RegExp) => {
    const t = re.exec(body);
    if (t && !table) table = cleanIdent(t[1]!);
  };
  if (op === 'SELECT' || op === 'DELETE') pick(new RegExp(`\\bFROM\\s+${ident}`, 'i'));
  else if (op === 'INSERT' || op === 'REPLACE' || op === 'UPSERT') pick(new RegExp(`\\bINTO\\s+${ident}`, 'i'));
  else if (op === 'UPDATE') pick(new RegExp(`^UPDATE\\s+(?:ONLY\\s+)?${ident}`, 'i'));
  else if (op === 'MERGE') pick(new RegExp(`\\bINTO\\s+${ident}`, 'i'));
  else if (op === 'TRUNCATE') pick(new RegExp(`^TRUNCATE\\s+(?:TABLE\\s+)?${ident}`, 'i'));
  else if (op === 'CREATE' || op === 'ALTER' || op === 'DROP') {
    const t = /^(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|VIEW|SCHEMA|SEQUENCE|FUNCTION|TYPE|EXTENSION)\b/i.exec(body);
    if (t) op = `${op} ${t[1]!.toUpperCase()}`;
  }
  if (table && /^(select|lateral|unnest)$/i.test(table)) table = null;
  return { op, table };
}

/** Redis-style commands: keep the command and key, hide the values ("SET user:42 ?"). */
export function obfuscateCommand(statement: string): string {
  const parts = statement.trim().split(/\s+/);
  if (parts.length <= 2) return truncate(statement.trim(), 500);
  return truncate([parts[0], parts[1], ...parts.slice(2).map(() => '?')].join(' '), 500);
}

// ------------------------------------------------------------------------------------------ derivations

const CACHE_SYSTEMS = new Set(['redis', 'memcached', 'valkey', 'keydb', 'dragonfly', 'hazelcast', 'ignite', 'couchbase-cache']);
const COMMAND_SYSTEMS = new Set(['redis', 'memcached', 'valkey', 'keydb', 'dragonfly']);

export function httpStatusOf(attrs: Record<string, unknown>): number | null {
  const n = int(attr(attrs, 'http.status_code', 'http.response.status_code'));
  return n !== null && n >= 100 && n <= 599 ? n : null;
}

function httpMethodOf(attrs: Record<string, unknown>): string | null {
  const m = str(attrs, 'http.method', 'http.request.method');
  if (!m) return null;
  const up = m.toUpperCase();
  return /^[A-Z]{3,12}$/.test(up) ? (up === '_OTHER' ? 'HTTP' : up) : 'HTTP';
}

export function dbSystemOf(attrs: Record<string, unknown>): string | null {
  const s = str(attrs, 'db.system', 'db.system.name', 'db.type');
  return s ? s.toLowerCase() : null;
}

function messagingSystemOf(attrs: Record<string, unknown>): string | null {
  const s = str(attrs, 'messaging.system');
  return s ? s.toLowerCase() : null;
}

function destinationOf(attrs: Record<string, unknown>): string | null {
  return str(attrs, 'messaging.destination.name', 'messaging.destination', 'messaging.kafka.topic', 'messaging.rabbitmq.routing_key');
}

/**
 * Drops a query string some frameworks leave on http.route. Regex routes (Django re_path, e.g.
 * ^articles/(?P<year>[0-9]{4})/$) use "?" themselves and are kept whole.
 */
function routeTemplate(route: string): string {
  if (/^\^|\$$|\(\?|\\/.test(route)) return route;
  const q = route.indexOf('?');
  return q < 0 ? route : route.slice(0, q);
}

/** Derives a Datadog-style resource name for a span (see docs/telemetry/apm.md). */
export function deriveResource(span: { kind: SpanKind; name: string; attributes: Record<string, unknown> }): string {
  const a = span.attributes;
  const fallback = span.name;
  const db = dbSystemOf(a);
  if (db) {
    const statement = str(a, 'db.statement', 'db.query.text');
    if (COMMAND_SYSTEMS.has(db)) {
      const cmd = str(a, 'db.operation', 'db.operation.name') ?? statement?.split(/\s+/)[0] ?? null;
      return cmd ? cmd.toUpperCase() : fallback;
    }
    const summary = statement ? sqlSummary(statement) : { op: null, table: null };
    const op = str(a, 'db.operation', 'db.operation.name') ?? summary.op;
    const table = str(a, 'db.sql.table', 'db.collection.name', 'db.mongodb.collection', 'db.cassandra.table') ?? summary.table;
    const parts = [op && (statement ? op.toUpperCase() : op), table].filter(Boolean);
    return parts.length ? parts.join(' ') : fallback;
  }
  const messaging = messagingSystemOf(a);
  if (messaging || span.kind === 'producer' || span.kind === 'consumer') {
    const dest = destinationOf(a);
    if (dest) {
      const op = str(a, 'messaging.operation', 'messaging.operation.type', 'messaging.operation.name') ?? (span.kind === 'producer' ? 'publish' : span.kind === 'consumer' ? 'process' : null);
      return op ? `${op} ${dest}` : dest;
    }
  }
  const rpcService = str(a, 'rpc.service');
  const rpcMethod = str(a, 'rpc.method');
  if (rpcService && rpcMethod) return `${rpcService}/${rpcMethod}`;
  const gqlType = str(a, 'graphql.operation.type');
  if (gqlType) {
    const gqlName = str(a, 'graphql.operation.name');
    return gqlName ? `${gqlType} ${gqlName}` : gqlType;
  }
  const method = httpMethodOf(a);
  if (method) {
    if (span.kind === 'client') {
      const url = parseUrl(str(a, 'url.full', 'http.url'));
      const host = str(a, 'server.address', 'net.peer.name', 'http.host') ?? url.host;
      const path = url.path ?? str(a, 'url.path', 'http.target');
      const hostPart = host ? host.replace(/:(80|443)$/, '') : '';
      if (hostPart || path) return `${method} ${hostPart}${path ? normalizePath(path) : ''}`.trim();
      return method;
    }
    const route = str(a, 'http.route');
    if (route) return `${method} ${routeTemplate(route)}`;
    const target = str(a, 'url.path', 'http.target') ?? parseUrl(str(a, 'url.full', 'http.url')).path;
    if (target) return `${method} ${normalizePath(target)}`;
    return method;
  }
  return fallback;
}

/** The downstream dependency a client/producer span calls, with its type. */
export function derivePeer(span: { kind: SpanKind; attributes: Record<string, unknown> }): { peer: string; type: PeerType } | null {
  if (span.kind !== 'client' && span.kind !== 'producer') return null;
  const a = span.attributes;
  const db = dbSystemOf(a);
  const messaging = messagingSystemOf(a);
  const type: PeerType = db
    ? CACHE_SYSTEMS.has(db)
      ? 'cache'
      : 'db'
    : messaging || span.kind === 'producer'
      ? 'queue'
      : str(a, 'rpc.system', 'rpc.service')
        ? 'rpc'
        : 'http';
  const explicit = str(a, 'peer.service');
  if (explicit) return { peer: truncate(explicit, SPAN_LIMITS.maxServiceLength), type };
  if (db) {
    const name = str(a, 'db.name', 'db.namespace');
    const peer = name && !/^\d+$/.test(name) ? `${db}:${name}` : db;
    return { peer: truncate(peer, SPAN_LIMITS.maxServiceLength), type };
  }
  if (messaging) {
    const dest = destinationOf(a);
    return { peer: truncate(dest ? `${messaging}:${dest}` : messaging, SPAN_LIMITS.maxServiceLength), type };
  }
  const rpc = str(a, 'rpc.service');
  if (rpc) return { peer: truncate(rpc, SPAN_LIMITS.maxServiceLength), type };
  const host = str(a, 'server.address', 'net.peer.name', 'http.host') ?? parseUrl(str(a, 'url.full', 'http.url')).host;
  if (host) return { peer: truncate(host.replace(/:(80|443)$/, '').toLowerCase(), SPAN_LIMITS.maxServiceLength), type };
  return null;
}

/** Exception details from the latest exception event or Datadog-style error attributes. */
export function exceptionOf(span: { attributes: Record<string, unknown>; events: Array<{ name: string; attributes: Record<string, unknown> }> }): {
  type: string | null;
  message: string | null;
  stack: string | null;
} | null {
  for (let i = span.events.length - 1; i >= 0; i--) {
    const e = span.events[i]!;
    if (e.name !== 'exception') continue;
    const type = str(e.attributes, 'exception.type');
    const message = str(e.attributes, 'exception.message');
    const stack = str(e.attributes, 'exception.stacktrace');
    if (type || message || stack) return { type, message, stack };
  }
  const a = span.attributes;
  const type = str(a, 'exception.type', 'error.type', 'error.kind');
  const message = str(a, 'exception.message', 'error.message', 'error.msg');
  const stack = str(a, 'exception.stacktrace', 'error.stack');
  if (type || stack || (message && attr(a, 'error.message', 'exception.message') !== undefined)) return { type, message, stack };
  return null;
}

function languageOf(resourceAttributes: Record<string, unknown>): string | null {
  const v = str(resourceAttributes, 'telemetry.sdk.language', 'process.runtime.name', 'language');
  return v ? truncate(v.toLowerCase(), 40) : null;
}

export type NormalizeResult = { ok: true; span: NormalizedSpan } | { ok: false; error: string };

/** Validates a span, applies the size limits and derives resource, peer, HTTP status and errors. */
export function normalizeSpan(input: SpanInput, nowMs = Date.now()): NormalizeResult {
  if (!input || typeof input !== 'object') return { ok: false, error: 'span is not an object' };
  const traceId = typeof input.traceId === 'string' ? input.traceId.toLowerCase() : '';
  const spanId = typeof input.spanId === 'string' ? input.spanId.toLowerCase() : '';
  if (!isTraceId(traceId)) return { ok: false, error: `invalid trace id "${String(input.traceId).slice(0, 40)}"` };
  if (!isSpanId(spanId)) return { ok: false, error: `invalid span id "${String(input.spanId).slice(0, 40)}"` };
  const parentRaw = typeof input.parentSpanId === 'string' ? input.parentSpanId.toLowerCase() : null;
  const parentSpanId = parentRaw && isSpanId(parentRaw) && parentRaw !== spanId ? parentRaw : null;
  const startUs = Number(input.startUs);
  if (!Number.isFinite(startUs) || startUs < MIN_START_US) return { ok: false, error: `span ${spanId}: start time is missing or not in epoch microseconds` };
  if (startUs > nowMs * 1000 + SPAN_LIMITS.maxFutureUs) return { ok: false, error: `span ${spanId}: start time is too far in the future` };
  let durationUs = Number(input.durationUs);
  if (!Number.isFinite(durationUs)) return { ok: false, error: `span ${spanId}: invalid duration` };
  if (durationUs < 0) durationUs = 0;
  if (durationUs > SPAN_LIMITS.maxDurationUs) return { ok: false, error: `span ${spanId}: duration exceeds 30 days` };
  const startInt = Math.round(startUs);
  const durInt = Math.round(durationUs * 1000) / 1000;

  const kind: SpanKind = (SPAN_KINDS as readonly string[]).includes(input.kind) ? input.kind : 'internal';
  const service = cleanTag(input.service, SPAN_LIMITS.maxServiceLength) ?? 'unknown_service';
  const name = cleanTag(input.name, SPAN_LIMITS.maxNameLength) ?? 'span';
  const attributes = sanitizeAttributes(input.attributes);
  const resourceAttributes = sanitizeAttributes(input.resourceAttributes);

  const rawEvents = Array.isArray(input.events) ? input.events : [];
  const events = rawEvents
    .filter((e): e is SpanEventInput => Boolean(e) && typeof e === 'object')
    .slice(0, SPAN_LIMITS.maxEvents)
    .map((e) => ({
      timeUs: Number.isFinite(Number(e.timeUs)) ? Math.round(Number(e.timeUs)) : startInt,
      name: cleanTag(e.name, SPAN_LIMITS.maxNameLength) ?? 'event',
      attributes: sanitizeAttributes(e.attributes),
    }))
    .sort((a, b) => a.timeUs - b.timeUs);
  if (rawEvents.length > SPAN_LIMITS.maxEvents) attributes['_opsvorn.dropped_events'] = rawEvents.length - SPAN_LIMITS.maxEvents;
  const rawLinks = Array.isArray(input.links) ? input.links : [];
  const links = rawLinks
    .filter((l): l is SpanLinkInput => Boolean(l) && typeof l === 'object')
    .map((l) => ({ traceId: String(l.traceId ?? '').toLowerCase(), spanId: String(l.spanId ?? '').toLowerCase(), attributes: sanitizeAttributes(l.attributes) }))
    .filter((l) => isTraceId(l.traceId) && isSpanId(l.spanId))
    .slice(0, SPAN_LIMITS.maxLinks);
  if (rawLinks.length > SPAN_LIMITS.maxLinks) attributes['_opsvorn.dropped_links'] = rawLinks.length - SPAN_LIMITS.maxLinks;

  // Obfuscate statements before anything is stored.
  const db = dbSystemOf(attributes);
  for (const key of ['db.statement', 'db.query.text']) {
    const v = attributes[key];
    if (typeof v === 'string' && v) attributes[key] = db && COMMAND_SYSTEMS.has(db) ? obfuscateCommand(v) : obfuscateSql(v);
  }

  const httpStatus = httpStatusOf(attributes);
  const explicitResource = cleanTag(input.resource, SPAN_LIMITS.maxResourceLength);
  const resource = explicitResource ?? (truncate(deriveResource({ kind, name, attributes }), SPAN_LIMITS.maxResourceLength) || name);
  const peer = derivePeer({ kind, attributes });

  let status: SpanStatus = input.status === 'error' || input.status === 'ok' ? input.status : 'unset';
  let statusMessage = cleanTag(input.statusMessage, SPAN_LIMITS.maxStatusMessageLength);
  const exc = exceptionOf({ attributes, events });
  if (exc && (exc.type || exc.stack || events.some((e) => e.name === 'exception'))) status = 'error';
  if (kind === 'server' && httpStatus !== null && httpStatus >= 500) status = 'error';
  if (status === 'error' && !statusMessage) {
    statusMessage = exc?.message ? truncate(exc.message, SPAN_LIMITS.maxStatusMessageLength) : httpStatus && httpStatus >= 400 ? `HTTP ${httpStatus}` : null;
  }
  let error: ErrorInfo | null = null;
  if (status === 'error') {
    const type = exc?.type ?? (httpStatus && httpStatus >= 400 ? `HTTP ${httpStatus}` : 'Error');
    const message = exc?.message ?? statusMessage ?? '';
    error = { type: truncate(type, 200), message: truncate(message, 2000), stack: exc?.stack ?? null, hasException: Boolean(exc && (exc.type || exc.stack)) };
    if (attributes['error.type'] === undefined) attributes['error.type'] = error.type;
    if (attributes['error.message'] === undefined && error.message) attributes['error.message'] = error.message;
  }

  let serviceType: NormalizedSpan['serviceType'] = null;
  if (kind === 'server') serviceType = str(attributes, 'rpc.system') && !httpMethodOf(attributes) ? 'rpc' : httpMethodOf(attributes) || httpStatus ? 'web' : 'custom';
  else if (kind === 'consumer') serviceType = 'queue';
  else if (!parentSpanId) serviceType = 'custom';

  return {
    ok: true,
    span: {
      traceId,
      spanId,
      parentSpanId,
      service,
      name,
      resource,
      kind,
      startUs: startInt,
      durationUs: durInt,
      durationMs: durInt / 1000,
      status,
      statusMessage,
      env: cleanTag(input.env),
      host: cleanTag(input.host),
      version: cleanTag(input.version),
      httpStatus,
      peerService: peer?.peer ?? null,
      peerType: peer?.type ?? null,
      attributes,
      resourceAttributes,
      events,
      links,
      error,
      serviceType,
      language: languageOf(resourceAttributes),
    },
  };
}
