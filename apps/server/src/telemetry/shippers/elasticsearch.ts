// Elasticsearch-compatible intake: the bulk API (index/create/update/delete), single documents,
// and the cluster/template endpoints that shippers call at startup. Documents become logs, mapped
// from ECS (and common non-ECS) fields.
import { randomBytes } from 'node:crypto';
import { clip, isObject, parseTagList } from '../intake/common';
import type { LogInput } from '../types';
import { extractLogFields, pathGet, pathTake, str } from './common';

export const ES_TAGLINE = 'You Know, for Search';
const DEFAULT_VERSION = '8.17.0';
const VERSIONS: Record<string, string> = { '7': '7.17.25', '8': DEFAULT_VERSION, '9': '9.1.0' };
const MESSAGE_KEYS = ['message', 'msg', 'log', 'event.original', 'short_message'];
const MAX_TAGS = 40;
const MAX_ERRORS = 5;

/**
 * The version reported to a client: Beats only talk to a cluster at least as new as themselves,
 * so they get their own version; clients that ask for API compatibility get that major.
 */
export function esVersion(headers: Record<string, string | string[] | undefined>, configured?: string): string {
  if (configured && /^\d+\.\d+\.\d+$/.test(configured)) return configured;
  const ua = String(headers['user-agent'] ?? '');
  const beat = /^Elastic-[A-Za-z]*beat\/(\d+\.\d+\.\d+)/i.exec(ua) ?? /^Elastic-Agent\/(\d+\.\d+\.\d+)/i.exec(ua);
  if (beat && Number(beat[1]!.split('.')[0]) >= 7) return beat[1]!;
  const compat = /compatible-with=(\d+)/.exec(String(headers.accept ?? '') + String(headers['content-type'] ?? ''));
  if (compat && VERSIONS[compat[1]!]) return VERSIONS[compat[1]!]!;
  return DEFAULT_VERSION;
}

/** The compatibility media type to answer with, when the client asked for one. */
export function esContentType(headers: Record<string, string | string[] | undefined>): string {
  const m = /application\/vnd\.elasticsearch\+json;\s*compatible-with=(\d+)/.exec(String(headers.accept ?? ''));
  return m ? `application/vnd.elasticsearch+json;compatible-with=${m[1]}` : 'application/json; charset=UTF-8';
}

export function esInfo(version: string): Record<string, unknown> {
  const major = Number(version.split('.')[0]);
  return {
    name: 'opsvorn',
    cluster_name: 'opsvorn',
    cluster_uuid: 'opsvorn-elasticsearch-intake',
    version: {
      number: version,
      build_flavor: 'default',
      build_type: 'opsvorn',
      build_hash: '0000000000000000000000000000000000000000',
      build_date: '2025-01-01T00:00:00.000Z',
      build_snapshot: false,
      lucene_version: major >= 9 ? '10.2.0' : major === 8 ? '9.12.0' : '8.11.3',
      minimum_wire_compatibility_version: major >= 9 ? '8.18.0' : major === 8 ? '7.17.0' : '6.8.0',
      minimum_index_compatibility_version: major >= 9 ? '8.0.0' : major === 8 ? '7.0.0' : '6.0.0-beta1',
    },
    tagline: ES_TAGLINE,
  };
}

export interface EsErrorBody {
  error: { root_cause: Array<{ type: string; reason: string }>; type: string; reason: string };
  status: number;
}

export function esError(status: number, type: string, reason: string): EsErrorBody {
  return { error: { root_cause: [{ type, reason }], type, reason }, status };
}

/** A 20-character id like the ones Elasticsearch generates. */
export function esId(): string {
  return randomBytes(15).toString('base64url');
}

/** `filebeat-8.17.0-2026.01.02` → `filebeat`, `logs-nginx.access-default` → `nginx.access`. */
export function indexSource(index: string): string {
  let s = index.trim().toLowerCase();
  const backing = /^\.ds-(.+)-\d{4}\.\d{2}\.\d{2}-\d{6}$/.exec(s);
  if (backing) s = backing[1]!;
  const ds = /^(?:logs|metrics|traces|synthetics)-(.+)-([^-]+)$/.exec(s);
  if (ds) s = ds[1]!;
  s = s
    .replace(/-\d{4}[.-]\d{2}[.-]\d{2}.*$/, '')
    .replace(/-\d{4}\.\d{2}$/, '')
    .replace(/-\d+\.\d+\.\d+.*$/, '')
    .replace(/-\d{6}$/, '');
  return s.slice(0, 100) || 'elasticsearch';
}

function flattenInto(tags: Record<string, string>, prefix: string, v: unknown, depth = 0): void {
  if (Object.keys(tags).length >= MAX_TAGS || depth > 4) return;
  if (isObject(v)) {
    for (const [k, child] of Object.entries(v)) flattenInto(tags, `${prefix}.${k}`, child, depth + 1);
    return;
  }
  const s = Array.isArray(v) ? v.map((x) => str(x, 200)).filter(Boolean).join(',') : str(v, 200);
  if (s && prefix !== '__proto__') tags[prefix] = s;
}

/** One document as a log; `index` is its target index (or data stream). */
export function esDocToLog(doc: Record<string, unknown>, index: string, now = Date.now()): LogInput {
  const dataset = str(pathGet(doc, 'event.dataset'), 100) ?? str(pathGet(doc, 'data_stream.dataset'), 100);
  const tags: Record<string, string> = { index };
  const labels = pathTake(doc, 'labels');
  if (isObject(labels)) for (const [k, v] of Object.entries(labels)) flattenInto(tags, k, v);
  const docTags = doc.tags;
  if (Array.isArray(docTags) || typeof docTags === 'string') {
    delete doc.tags;
    parseTagList(docTags, tags);
  }
  for (const k of ['kubernetes', 'container']) {
    const v = doc[k];
    if (isObject(v)) flattenInto(tags, k, v);
  }
  delete doc['@version'];
  const f = extractLogFields(doc, MESSAGE_KEYS);
  const log: LogInput = {
    timestamp: f.timestamp ?? now,
    status: f.status ?? 'info',
    message: f.message ?? clip(JSON.stringify(doc), 2000),
    source: dataset ?? indexSource(index),
    attributes: f.rest,
    tags,
  };
  if (f.service) log.service = f.service;
  if (f.env) log.env = f.env;
  if (f.version) log.tags.version = f.version;
  if (f.host) log.host = f.host;
  if (f.traceId) log.traceId = f.traceId;
  if (f.spanId) log.spanId = f.spanId;
  return log;
}

export type BulkAction = 'index' | 'create' | 'update' | 'delete';

export interface BulkItem {
  action: BulkAction;
  index: string;
  id: string;
  /** Index into `logs` for actions that store a document. */
  log: number | null;
  status: number;
  result?: 'created' | 'updated' | 'not_found' | 'noop';
  error?: { type: string; reason: string };
}

export interface BulkParse {
  items: BulkItem[];
  logs: LogInput[];
  errors: string[];
  /** A request-level error (the whole request is rejected with 400). */
  failure: { type: string; reason: string } | null;
}

const ACTIONS = new Set<string>(['index', 'create', 'update', 'delete']);

/** Parses an NDJSON bulk body. `defaultIndex` comes from `/<index>/_bulk`. */
export function parseBulk(text: string, defaultIndex: string | null, now = Date.now()): BulkParse {
  const out: BulkParse = { items: [], logs: [], errors: [], failure: null };
  const lines = text.split('\n');
  let n = 0;
  const next = (): { line: string; no: number } | null => {
    while (n < lines.length) {
      const raw = lines[n++]!;
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.trim()) return { line, no: n };
    }
    return null;
  };
  for (let a = next(); a; a = next()) {
    let meta: unknown;
    try {
      meta = JSON.parse(a.line);
    } catch {
      out.failure = { type: 'x_content_parse_exception', reason: `[${a.no}:1] Malformed action/metadata line [${a.no}], expected START_OBJECT` };
      return out;
    }
    const keys = isObject(meta) ? Object.keys(meta) : [];
    const action = keys[0];
    if (!isObject(meta) || keys.length !== 1 || !action || !ACTIONS.has(action)) {
      out.failure = {
        type: 'illegal_argument_exception',
        reason: `Malformed action/metadata line [${a.no}], expected field [create], [delete], [index] or [update] but found [${clip(String(action ?? ''), 50)}]`,
      };
      return out;
    }
    const params = isObject(meta[action]) ? (meta[action] as Record<string, unknown>) : {};
    const index = str(params._index, 255) ?? defaultIndex;
    if (!index) {
      out.failure = { type: 'action_request_validation_exception', reason: `Validation Failed: 1: index is missing for the action on line [${a.no}];` };
      return out;
    }
    const id = str(params._id, 512) ?? esId();
    const item: BulkItem = { action: action as BulkAction, index, id, log: null, status: 201 };
    out.items.push(item);
    if (action === 'delete') {
      item.status = 404;
      item.result = 'not_found';
      continue;
    }
    const src = next();
    if (!src) {
      out.failure = { type: 'illegal_argument_exception', reason: `The bulk request must be terminated by a newline [\\n]; the source for the action on line [${a.no}] is missing` };
      out.items.pop();
      return out;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(src.line);
    } catch (err) {
      doc = undefined;
      item.status = 400;
      item.error = { type: 'document_parsing_exception', reason: `[${src.no}:1] failed to parse: ${clip((err as Error).message, 200)}` };
    }
    if (item.error) {
      if (out.errors.length < MAX_ERRORS) out.errors.push(`line ${src.no}: ${item.error.reason}`);
      continue;
    }
    if (!isObject(doc)) {
      item.status = 400;
      item.error = { type: 'document_parsing_exception', reason: `[${src.no}:1] failed to parse: the document is not a JSON object` };
      if (out.errors.length < MAX_ERRORS) out.errors.push(`line ${src.no}: ${item.error.reason}`);
      continue;
    }
    if (action === 'update') {
      const body = isObject(doc.doc) ? doc.doc : isObject(doc.upsert) ? doc.upsert : null;
      if (!body) {
        item.status = 400;
        item.error = {
          type: doc.script !== undefined ? 'illegal_argument_exception' : 'action_request_validation_exception',
          reason: doc.script !== undefined ? 'scripted updates are not supported by Opsvorn' : 'Validation Failed: 1: script or doc is missing;',
        };
        if (out.errors.length < MAX_ERRORS) out.errors.push(`line ${src.no}: ${item.error.reason}`);
        continue;
      }
      doc = { ...body };
      item.status = 200;
      item.result = 'updated';
    } else item.result = 'created';
    item.log = out.logs.length;
    out.logs.push(esDocToLog(doc as Record<string, unknown>, index, now));
  }
  return out;
}

/** The `_bulk` response body for parsed items. */
export function bulkResponse(items: BulkItem[], tookMs: number): Record<string, unknown> {
  let seq = 0;
  return {
    took: Math.max(0, Math.round(tookMs)),
    errors: items.some((i) => i.error),
    items: items.map((i) => {
      const body: Record<string, unknown> = { _index: i.index, _id: i.id, status: i.status };
      if (i.error) body.error = { ...i.error, index: i.index };
      else {
        Object.assign(body, {
          _version: 1,
          result: i.result,
          _shards: { total: 1, successful: i.result === 'not_found' ? 0 : 1, failed: 0 },
          _seq_no: seq++,
          _primary_term: 1,
        });
      }
      return { [i.action]: body };
    }),
  };
}

/** The response for a single indexed document (`_doc`, `_create`). */
export function docResponse(index: string, id: string): Record<string, unknown> {
  return { _index: index, _id: id, _version: 1, result: 'created', _shards: { total: 1, successful: 1, failed: 0 }, _seq_no: 0, _primary_term: 1 };
}

export const esLicense = (): Record<string, unknown> => ({
  license: {
    status: 'active',
    uid: '00000000-0000-4000-8000-000000000000',
    type: 'basic',
    issue_date: '2025-01-01T00:00:00.000Z',
    issue_date_in_millis: 1735689600000,
    max_nodes: 1000,
    max_resource_units: null,
    issued_to: 'opsvorn',
    issuer: 'elasticsearch',
    start_date_in_millis: -1,
  },
});

export const esXpack = (version: string): Record<string, unknown> => ({
  build: { hash: '0000000000000000000000000000000000000000', date: '2025-01-01T00:00:00.000Z' },
  license: { uid: '00000000-0000-4000-8000-000000000000', type: 'basic', mode: 'basic', status: 'active' },
  features: Object.fromEntries(
    ['ilm', 'data_streams', 'data_tiers', 'enrich', 'security', 'monitoring', 'slm', 'transform'].map((f) => [f, { available: true, enabled: f !== 'security' }]),
  ),
  tagline: 'You know, for X',
  version,
});

export const esClusterHealth = (): Record<string, unknown> => ({
  cluster_name: 'opsvorn',
  status: 'green',
  timed_out: false,
  number_of_nodes: 1,
  number_of_data_nodes: 1,
  active_primary_shards: 0,
  active_shards: 0,
  relocating_shards: 0,
  initializing_shards: 0,
  unassigned_shards: 0,
  delayed_unassigned_shards: 0,
  number_of_pending_tasks: 0,
  number_of_in_flight_fetch: 0,
  task_max_waiting_in_queue_millis: 0,
  active_shards_percent_as_number: 100,
});

export const esEmptySearch = (): Record<string, unknown> => ({
  took: 0,
  timed_out: false,
  _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
  hits: { total: { value: 0, relation: 'eq' }, max_score: null, hits: [] },
});
