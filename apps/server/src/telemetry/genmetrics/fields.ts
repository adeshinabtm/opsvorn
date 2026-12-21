// Field access for generated metrics: in-memory search schemas, group-by readers and measure values
// for logs, spans and RUM events. Live taps and the preview / backfill scans read events through the
// same functions so all three count alike.
import {
  type GenMetricMeasure,
  type GenMetricRumEvent,
  type GenMetricRumVital,
  type GenMetricSource,
  GENMETRIC_LIMITS,
  GENMETRIC_MISSING,
  GENMETRIC_RUM_EVENTS,
  GENMETRIC_RUM_VITALS,
  genMetricTagKey,
} from '../../shared/genmetrics';
import { compileSearchMatcher, getAttribute, parseNumber, searchFields, type SearchMatchSchema, type SearchNode, tryParseSearch } from '../../shared/search';
import type { WorkingLog } from '../logs/processors';
import { LOG_SEARCH_MATCH } from '../logs/search';
import type { NormalizedSpan } from '../traces/derive';

/** A definition that cannot be compiled (bad query, unknown field…). The message is shown to the user. */
export class GenMetricConfigError extends Error {}

// ---------------------------------------------------------------- records

/** The span fields generated metrics read (NormalizedSpan live, rebuilt from the spans table in scans). */
export type SpanLike = Pick<
  NormalizedSpan,
  | 'traceId'
  | 'spanId'
  | 'parentSpanId'
  | 'service'
  | 'name'
  | 'resource'
  | 'kind'
  | 'startUs'
  | 'durationMs'
  | 'status'
  | 'env'
  | 'host'
  | 'version'
  | 'httpStatus'
  | 'peerService'
  | 'attributes'
  | 'resourceAttributes'
>;

/** A span as delivered by the ingest tap (no copy is made on the hot path). */
export interface SpanItem {
  span: SpanLike;
  isEntry: boolean;
}

export type RumVitals = Partial<Record<GenMetricRumVital, number | null>>;

/** A RUM event (or a session at its first sighting) with the fields of its rum_events row. */
export interface RumRecord {
  type: GenMetricRumEvent;
  /** Event time in epoch ms (a view's start). */
  t: number;
  appId: string;
  appName: string | null;
  service: string | null;
  env: string | null;
  version: string | null;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  synthetic: boolean;
  sessionId: string;
  viewId: string | null;
  kind: string | null;
  name: string | null;
  route: string | null;
  viewUrl: string | null;
  url: string | null;
  host: string | null;
  path: string | null;
  status: number | null;
  durationMs: number | null;
  frustration: string[] | null;
  attributes: Record<string, unknown>;
  vitals: RumVitals;
}

// ---------------------------------------------------------------- logs

/** Log fields unknown when the tap sees a log (computed later, at storage). */
const LOG_UNAVAILABLE = new Set(['fingerprint']);
const LOG_NOT_GROUPABLE = new Set(['timestamp', 'fingerprint', 'message']);

const LOG_FIELDS: Record<string, (l: WorkingLog) => unknown> = {
  status: (l) => l.status,
  service: (l) => l.service,
  host: (l) => l.host,
  source: (l) => l.source,
  env: (l) => l.env,
  message: (l) => l.message,
  trace_id: (l) => l.traceId,
  span_id: (l) => l.spanId,
};

/**
 * Reads a log field the way log search does: "@a.b" (attribute, flat or nested), a reserved field,
 * "tags.team" or "team" (tag); a bare name that is not a tag falls back to the attribute.
 */
export function readLog(l: WorkingLog, field: string): unknown {
  if (field.startsWith('@')) return getAttribute(l.attributes, field.slice(1));
  const known = LOG_FIELDS[field];
  if (known) return known(l);
  if (field.startsWith('tags.')) return l.tags[field.slice(5)];
  return l.tags[field] ?? getAttribute(l.attributes, field);
}

// ---------------------------------------------------------------- spans

const spanResource = (s: SpanItem) => s.span.resource;
const spanName = (s: SpanItem) => s.span.name;
const spanDuration = (s: SpanItem) => s.span.durationMs;
const spanPeer = (s: SpanItem) => s.span.peerService;
const spanHttp = (s: SpanItem) => s.span.httpStatus;

/** Mirrors SPAN_SEARCH_SQL (traces/search.ts) so the same query means the same in trace search. */
const SPAN_FIELDS: Record<string, (s: SpanItem) => unknown> = {
  service: (s) => s.span.service,
  env: (s) => s.span.env,
  host: (s) => s.span.host,
  version: (s) => s.span.version,
  status: (s) => s.span.status,
  kind: (s) => s.span.kind,
  resource: spanResource,
  resource_name: spanResource,
  name: spanName,
  operation_name: spanName,
  trace_id: (s) => s.span.traceId,
  span_id: (s) => s.span.spanId,
  parent_id: (s) => s.span.parentSpanId,
  peer_service: spanPeer,
  'peer.service': spanPeer,
  '@peer.service': spanPeer,
  entry: (s) => s.isEntry,
  top_level: (s) => s.isEntry,
  root: (s) => !s.span.parentSpanId,
  duration: spanDuration,
  '@duration': spanDuration,
  'http.status_code': spanHttp,
  '@http.status_code': spanHttp,
  '@http.response.status_code': spanHttp,
  timestamp: (s) => new Date(s.span.startUs / 1000),
};

const SPAN_UNAVAILABLE = new Set(['error_fingerprint', 'error.fingerprint', '@error.fingerprint']);
const SPAN_NOT_GROUPABLE = new Set(['timestamp']);

export function readSpan(s: SpanItem, field: string): unknown {
  const known = SPAN_FIELDS[field];
  if (known) return known(s);
  const path = field.startsWith('@') ? field.slice(1) : field;
  const v = getAttribute(s.span.attributes, path);
  return v !== undefined ? v : getAttribute(s.span.resourceAttributes, path);
}

const SPAN_MATCH: SearchMatchSchema<SpanItem> = {
  get: readSpan,
  text: (s) => `${s.span.resource} ${s.span.name}`,
  durationFields: new Set(['duration', '@duration']),
  lowercaseFields: new Set(['status', 'kind', 'trace_id', 'span_id', 'parent_id']),
};

// ---------------------------------------------------------------- RUM

const rumVital = (key: GenMetricRumVital) => (r: RumRecord) => r.vitals[key] ?? null;
const rumRoute = (r: RumRecord) => r.route;
const rumViewUrl = (r: RumRecord) => r.viewUrl;
const rumStatus = (r: RumRecord) => r.status;
const rumDuration = (r: RumRecord) => r.durationMs;

const RUM_FIELDS: Record<string, (r: RumRecord) => unknown> = {
  app: (r) => (r.appName ? [r.appId, r.appName] : r.appId),
  app_id: (r) => r.appId,
  app_name: (r) => r.appName,
  application: (r) => r.appName,
  service: (r) => r.service,
  env: (r) => r.env,
  version: (r) => r.version,
  browser: (r) => r.browser,
  os: (r) => r.os,
  device: (r) => r.device,
  country: (r) => r.country,
  synthetic: (r) => r.synthetic,
  session_id: (r) => r.sessionId,
  type: (r) => r.type,
  view_id: (r) => r.viewId,
  kind: (r) => r.kind,
  name: (r) => r.name,
  view: rumRoute,
  'view.name': rumRoute,
  '@view.name': rumRoute,
  route: rumRoute,
  'view.url': rumViewUrl,
  '@view.url': rumViewUrl,
  url: (r) => r.url,
  host: (r) => r.host,
  path: (r) => r.path,
  status: rumStatus,
  'http.status_code': rumStatus,
  '@http.status_code': rumStatus,
  duration: rumDuration,
  '@duration': rumDuration,
  frustration: (r) => r.frustration,
  lcp: rumVital('lcp'),
  inp: rumVital('inp'),
  cls: rumVital('cls'),
  fcp: rumVital('fcp'),
  ttfb: rumVital('ttfb'),
  loading_time: rumVital('loading_time'),
};

/** Fields known when a session is first seen; a sessions metric may only filter and group on these. */
const RUM_SESSION_FIELDS = new Set(['app', 'app_id', 'app_name', 'application', 'service', 'env', 'version', 'browser', 'os', 'device', 'country', 'synthetic', 'session_id', 'type']);
const RUM_NOT_GROUPABLE = new Set<string>();

export function readRum(r: RumRecord, field: string): unknown {
  const known = RUM_FIELDS[field];
  if (known) return known(r);
  return getAttribute(r.attributes, field.startsWith('@') ? field.slice(1) : field);
}

/** Group-by reader: a filter on `app` matches the id or the name, a group is named after the app. */
export function readRumGroup(r: RumRecord, field: string): unknown {
  return field === 'app' ? (r.appName ?? r.appId) : readRum(r, field);
}

const RUM_MATCH: SearchMatchSchema<RumRecord> = {
  get: readRum,
  text: (r) => `${r.name ?? ''} ${r.url ?? r.viewUrl ?? ''}`,
  durationFields: new Set(['duration', '@duration', 'lcp', 'inp', 'fcp', 'ttfb', 'loading_time']),
  lowercaseFields: new Set(['type']),
};

/** The RUM events a vital is reported on. */
export const RUM_DISTRIBUTION_FIELDS: Record<GenMetricRumEvent, readonly string[]> = {
  session: [],
  view: GENMETRIC_RUM_VITALS,
  action: ['duration'],
  error: [],
  resource: ['duration'],
  long_task: ['duration'],
};

// ---------------------------------------------------------------- compile

export interface DefinitionShape {
  source: GenMetricSource;
  query: string;
  measure: GenMetricMeasure;
  groupBy: string[];
}

export interface CompiledShape {
  source: GenMetricSource;
  kind: 'count' | 'distribution';
  node: SearchNode;
  groupBy: string[];
  tagKeys: string[];
  /** Distribution value field (normalized). */
  field: string | null;
  percentiles: boolean;
  entryOnly: boolean;
  errorsOnly: boolean;
  rumEvent: GenMetricRumEvent | null;
  includeSynthetic: boolean;
  log: { match: ((l: WorkingLog) => boolean) | null; value: ((l: WorkingLog) => number | null) | null } | null;
  span: { match: ((s: SpanItem) => boolean) | null; value: ((s: SpanItem) => number | null) | null } | null;
  rum: { match: ((r: RumRecord) => boolean) | null; value: ((r: RumRecord) => number | null) | null; vital: GenMetricRumVital | null } | null;
}

const isVital = (f: string): f is GenMetricRumVital => (GENMETRIC_RUM_VITALS as readonly string[]).includes(f);

function numeric(v: unknown): number | null {
  if (Array.isArray(v)) return v.length ? numeric(v[0]) : null;
  return parseNumber(v);
}

/** Validates a definition and compiles its matcher and readers. Throws GenMetricConfigError with a readable message. */
export function compileShape(def: DefinitionShape): CompiledShape {
  const source = def.source;
  const q = (def.query ?? '').trim();
  if (q.length > GENMETRIC_LIMITS.maxQueryLength) throw new GenMetricConfigError(`The filter query is longer than ${GENMETRIC_LIMITS.maxQueryLength} characters`);
  const parsed = q ? tryParseSearch(q) : ({ node: { type: 'all' }, error: null } as const);
  if (parsed.error) throw new GenMetricConfigError(`Invalid filter query at character ${parsed.error.position + 1}: ${parsed.error.message}`);
  const node = parsed.node as SearchNode;
  const m = def.measure ?? { type: 'count' };
  const type = m.type;
  if (type !== 'count' && type !== 'errors' && type !== 'distribution') throw new GenMetricConfigError(`Unknown measure "${String(type)}"`);
  if (type === 'errors' && source !== 'spans') throw new GenMetricConfigError('The error count measure applies to spans; filter on status:error for logs, or count RUM errors');

  const groupBy = (def.groupBy ?? []).map((g) => String(g).trim()).filter(Boolean);
  if (groupBy.length > GENMETRIC_LIMITS.maxGroupBy) throw new GenMetricConfigError(`Group by at most ${GENMETRIC_LIMITS.maxGroupBy} fields`);
  const tagKeys = groupBy.map(genMetricTagKey);
  const seen = new Set<string>();
  for (const [i, key] of tagKeys.entries()) {
    if (seen.has(key)) throw new GenMetricConfigError(`"${groupBy[i]}" is grouped twice (tag "${key}")`);
    seen.add(key);
    if (groupBy[i]!.length > 100) throw new GenMetricConfigError(`Group-by field "${groupBy[i]!.slice(0, 40)}…" is too long`);
  }

  const fields = searchFields(node);
  const unavailable = source === 'logs' ? LOG_UNAVAILABLE : source === 'spans' ? SPAN_UNAVAILABLE : new Set<string>();
  const notGroupable = source === 'logs' ? LOG_NOT_GROUPABLE : source === 'spans' ? SPAN_NOT_GROUPABLE : RUM_NOT_GROUPABLE;
  for (const f of fields) {
    if (unavailable.has(f)) throw new GenMetricConfigError(`"${f}" is computed after ingestion and cannot be used in a generated metric filter`);
  }
  for (const g of groupBy) {
    if (unavailable.has(g) || notGroupable.has(g)) throw new GenMetricConfigError(`Cannot group by "${g}"`);
  }

  let field: string | null = null;
  const percentiles = m.percentiles !== false;
  const entryOnly = source === 'spans' && !!m.entryOnly;
  const errorsOnly = type === 'errors';
  let rumEvent: GenMetricRumEvent | null = null;
  const includeSynthetic = source === 'rum' && !!m.includeSynthetic;
  if (type === 'distribution') {
    field = String(m.field ?? '').trim();
    if (!field) throw new GenMetricConfigError('Choose the numeric field to measure (for example @duration)');
  }

  const out: CompiledShape = {
    source,
    kind: type === 'distribution' ? 'distribution' : 'count',
    node,
    groupBy,
    tagKeys,
    field,
    percentiles,
    entryOnly,
    errorsOnly,
    rumEvent,
    includeSynthetic,
    log: null,
    span: null,
    rum: null,
  };

  const matchOf = <R>(schema: SearchMatchSchema<R>) => (node.type === 'all' ? null : compileSearchMatcher(node, schema));
  if (source === 'logs') {
    const f = field;
    out.log = { match: matchOf(LOG_SEARCH_MATCH as unknown as SearchMatchSchema<WorkingLog>), value: f ? (l) => numeric(readLog(l, f)) : null };
  } else if (source === 'spans') {
    const f = field;
    out.span = { match: matchOf(SPAN_MATCH), value: f ? (s) => numeric(readSpan(s, f)) : null };
  } else if (source === 'rum') {
    rumEvent = (m.rumEvent ?? 'view') as GenMetricRumEvent;
    if (!(GENMETRIC_RUM_EVENTS as readonly string[]).includes(rumEvent)) throw new GenMetricConfigError(`Unknown RUM event type "${String(m.rumEvent)}"`);
    out.rumEvent = rumEvent;
    if (rumEvent === 'view') {
      // A view is counted when first seen; its vitals and time spent arrive later.
      const late = (f: string) => isVital(f) || f === 'duration' || f === '@duration';
      for (const f of groupBy) if (late(f)) throw new GenMetricConfigError(`Cannot group views by "${f}"; measure it as a distribution instead`);
      const measured = type === 'distribution' ? String(m.field ?? '').trim() : null;
      for (const f of fields) {
        if (late(f) && f !== measured) {
          throw new GenMetricConfigError(
            `Views are counted when first seen, before "${f}" is known: filter on "${f}" only in a distribution of ${f}`,
          );
        }
      }
    }
    if (rumEvent === 'session') {
      if (type === 'distribution') throw new GenMetricConfigError('Sessions can only be counted');
      for (const f of [...fields, ...groupBy]) {
        if (!RUM_SESSION_FIELDS.has(f)) throw new GenMetricConfigError(`"${f}" is not known when a session starts; a sessions metric filters and groups on app, service, env, version, browser, os, device, country or synthetic`);
      }
    }
    let vital: GenMetricRumVital | null = null;
    if (field) {
      const allowed = RUM_DISTRIBUTION_FIELDS[rumEvent];
      const isAttr = field.startsWith('@') && field !== '@duration';
      if (!allowed.includes(field) && !(isAttr && rumEvent !== 'view')) {
        throw new GenMetricConfigError(
          allowed.length
            ? `${rumEvent === 'view' ? 'Views' : 'This event type'} can measure ${allowed.join(', ')}`
            : `RUM ${rumEvent} events have no numeric field to measure`,
        );
      }
      if (isVital(field)) vital = field;
      field = field === '@duration' ? 'duration' : field;
      out.field = field;
    }
    const f = field;
    out.rum = {
      match: matchOf(RUM_MATCH),
      value: f ? (vital ? (r) => r.vitals[vital!] ?? null : (r) => numeric(readRum(r, f))) : null,
      vital,
    };
  } else {
    throw new GenMetricConfigError(`Unknown source "${String(source)}"`);
  }
  return out;
}

/** Normalizes one group value the way the metric store keeps tag values. */
export function groupValue(v: unknown): string {
  if (v === undefined || v === null) return GENMETRIC_MISSING;
  if (Array.isArray(v)) {
    const parts = v.filter((x) => x !== undefined && x !== null).map((x) => groupValue(x));
    return parts.length ? parts.join(',').slice(0, 200) : GENMETRIC_MISSING;
  }
  const s = (typeof v === 'object' ? JSON.stringify(v) : String(v)).trim().slice(0, 200);
  return s || GENMETRIC_MISSING;
}

