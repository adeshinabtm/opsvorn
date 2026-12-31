import { CHANGE_EVENT_KINDS, type ChangeEvent, type ChangeEventKind, type ChangeEventList } from '@shared/insights';
import { LOG_DEFAULT_FACETS, LOG_LIMITS, LOG_STATUSES, type LogEntry, type LogFacet, type LogField, type LogFieldType, type LogHistogramResponse, type LogSearchResponse, type LogStatus } from '@shared/logs';
import { compileSearchMatcher, getAttribute, tryParseSearch, type SearchMatchSchema, type SearchNode } from '@shared/search';
import type { AlertDetail } from '@shared/alerts';
import type { DemoSearchData } from '@shared/demo-search';
import type { AlertStats } from '../lib/types';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const LOG_STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400].map((s) => s * 1000);
const EVENT_STEPS = [1, 5, 10, 15, 30, 60, 180, 360, 720, 1440].map((m) => m * MINUTE);
const LOG_FIELDS = new Set(['status', 'service', 'host', 'source', 'env', 'message', 'trace_id', 'span_id', 'fingerprint', 'timestamp']);
const EVENT_FIELDS = new Set(['kind', 'service', 'env', 'version', 'source', 'author', 'host', 'alert_type', 'priority', 'aggregation_key', 'title', 'text', 'id', 'ts']);
const ALERT_RANK: Record<string, number> = { triggered: 0, acknowledged: 1, resolved: 2 };

type Json = Record<string, unknown>;

export class DemoSearchError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DemoSearchError';
  }
}

/** Routes that can be answered from the search corpus; everything else still uses exact replay. */
export function isDemoSearch(method: string, path: string): boolean {
  if (method === 'GET') return /^\/api\/v1\/(?:alerts(?:\/(?:stats|\d+))?|logs\/(?:fields|\d+(?:\/context)?)|events(?:\/[^/]+)?)$/.test(path);
  return method === 'POST' && /^\/api\/v1\/logs\/(?:search|histogram|facets)$/.test(path);
}

const jsonBody = (body: string | null): Json => {
  if (!body) return {};
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Json;
  } catch {
    throw new DemoSearchError(400, 'Invalid JSON body');
  }
  throw new DemoSearchError(400, 'Invalid JSON body');
};

const scalar = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return null;
};

const lower = (value: unknown): unknown => typeof value === 'string' ? value.toLowerCase() : value;
const escapeGlob = (value: string) => value.replace(/[\\*?]/g, '\\$&');

/** A bare word in a demo search is a literal substring; quoted phrases still match whole words. */
function substringTerms(node: SearchNode): SearchNode {
  if (node.type === 'and' || node.type === 'or') return { ...node, children: node.children.map(substringTerms) };
  if (node.type === 'not') return { ...node, child: substringTerms(node.child) };
  if (node.type === 'text' && !node.phrase && !node.wildcard) return { ...node, value: escapeGlob(node.value), wildcard: true };
  return node;
}

function searchNode(query: string | null | undefined): SearchNode {
  const parsed = tryParseSearch(query ?? '');
  if (parsed.error) throw new DemoSearchError(400, `Invalid query: ${parsed.error.message}`);
  return substringTerms(parsed.node);
}

const clampInt = (value: unknown, fallback: number, min: number, max: number) => {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

function rangeOf(from: unknown, to: unknown, max = LOG_LIMITS.maxQueryRangeMs): { from: number; to: number } {
  const start = Number(from);
  const end = Number(to);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new DemoSearchError(400, 'from and to must be epoch milliseconds');
  if (end <= start) throw new DemoSearchError(400, 'to must be after from');
  return { from: Math.max(Math.floor(start), Math.floor(end) - max), to: Math.floor(end) };
}

function covered(corpus: DemoSearchData, kind: 'logs' | 'events', range: { from: number; to: number }) {
  const recorded = corpus.ranges[kind];
  return corpus[kind].length > 0 && range.to > recorded.from && range.from < recorded.to;
}

function encode(value: unknown): string {
  return btoa(JSON.stringify(value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function decode(value: string): unknown {
  try {
    return JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/')));
  } catch {
    return null;
  }
}

const compareId = (a: string, b: string) => /^\d+$/.test(a) && /^\d+$/.test(b) ? (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0) : a.localeCompare(b);

function logField(log: LogEntry, field: string): unknown {
  const name = LOG_FIELDS.has(field.toLowerCase()) ? field.toLowerCase() : field;
  switch (name) {
    case 'status': return log.status;
    case 'service': return log.service;
    case 'host': return log.host;
    case 'source': return log.source;
    case 'env': return log.env;
    case 'message': return log.message;
    case 'trace_id': return log.traceId;
    case 'span_id': return log.spanId;
    case 'fingerprint': return log.fingerprint;
    case 'timestamp': return new Date(log.timestamp);
  }
  return field.startsWith('@') ? getAttribute(log.attributes, field.slice(1)) : log.tags[field];
}

const LOG_MATCH: SearchMatchSchema<LogEntry> = {
  get: logField,
  text: (r) => r.message,
  lowercaseFields: new Set(['status', 'trace_id', 'span_id', 'fingerprint']),
};

const logMatcher = (q: string | null | undefined) => compileSearchMatcher(searchNode(q), LOG_MATCH);

function logsInRange(corpus: DemoSearchData, range: { from: number; to: number }): LogEntry[] | null {
  if (!covered(corpus, 'logs', range)) return null;
  const logs = corpus.logs.filter((l) => {
    const ts = Date.parse(l.timestamp);
    return ts >= range.from && ts < range.to;
  });
  return logs.length ? logs : null;
}

function logCursor(raw: string | undefined, sort: string): { ts: number; id: string } | null {
  if (!raw) return null;
  const parts = decode(raw);
  if (!Array.isArray(parts) || parts.length !== 3 || (parts[0] !== 0 && parts[0] !== 1) || !Number.isFinite(parts[1]) || typeof parts[2] !== 'string') throw new DemoSearchError(400, 'Invalid cursor');
  if ((parts[0] === 1 ? 'asc' : 'desc') !== sort) throw new DemoSearchError(400, 'The cursor belongs to a search with another sort order');
  return { ts: parts[1] as number, id: parts[2] };
}

function searchLogs(corpus: DemoSearchData, body: Json): LogSearchResponse | null {
  const range = rangeOf(body.from, body.to);
  const sampled = logsInRange(corpus, range);
  if (!sampled) return null;
  const sort = body.sort === 'asc' ? 'asc' : 'desc';
  const limit = clampInt(body.limit, LOG_LIMITS.defaultSearchLimit, 1, LOG_LIMITS.maxSearchLimit);
  const cursor = logCursor(typeof body.cursor === 'string' ? body.cursor : undefined, sort);
  const matcher = logMatcher(typeof body.query === 'string' ? body.query : '');
  const logs = sampled.filter(matcher).sort((a, b) => {
    const d = Date.parse(a.timestamp) - Date.parse(b.timestamp);
    return (sort === 'asc' ? 1 : -1) * (d || compareId(a.id, b.id));
  }).filter((l) => {
    if (!cursor) return true;
    const ts = Date.parse(l.timestamp);
    const cmp = ts - cursor.ts || compareId(l.id, cursor.id);
    return sort === 'asc' ? cmp > 0 : cmp < 0;
  });
  const page = logs.slice(0, limit);
  const last = page.at(-1);
  return { logs: page, nextCursor: logs.length > limit && last ? encode([sort === 'asc' ? 1 : 0, Date.parse(last.timestamp), last.id]) : null, sampleSize: sampled.length };
}

function stepFor(range: { from: number; to: number }, requested: unknown, event = false): number {
  const span = range.to - range.from;
  const steps = event ? EVENT_STEPS : LOG_STEPS;
  if (!event && typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    const step = Math.max(1000, Math.ceil(requested / 1000) * 1000);
    if (step >= span / LOG_LIMITS.maxHistogramBuckets) return step;
  }
  return steps.find((s) => span / s <= (event ? 90 : 100)) ?? Math.ceil(span / (event ? 90 : 100) / DAY) * DAY;
}

function logHistogram(corpus: DemoSearchData, body: Json): LogHistogramResponse | null {
  const range = rangeOf(body.from, body.to);
  const sampled = logsInRange(corpus, range);
  if (!sampled) return null;
  const matcher = logMatcher(typeof body.query === 'string' ? body.query : '');
  const logs = sampled.filter(matcher);
  const step = stepFor(range, body.step);
  const buckets: number[] = [];
  for (let t = Math.floor(range.from / step) * step; t < range.to; t += step) buckets.push(t);
  const counts = new Map<LogStatus, number[]>();
  for (const log of logs) {
    const bucket = Math.floor(Date.parse(log.timestamp) / step) * step;
    const index = buckets.indexOf(bucket);
    if (index < 0) continue;
    const values = counts.get(log.status) ?? new Array<number>(buckets.length).fill(0);
    values[index] = (values[index] ?? 0) + 1;
    counts.set(log.status, values);
  }
  return {
    from: buckets[0] ?? range.from, to: range.to, step, total: logs.length,
    series: [...counts].sort(([a], [b]) => LOG_STATUSES.indexOf(a) - LOG_STATUSES.indexOf(b)).map(([status, points]) => ({ status, points: buckets.map((t, i) => [t, points[i] ?? 0]) })),
  };
}

const fieldValues = (value: unknown): string[] => {
  const list = Array.isArray(value) ? value : [value];
  return [...new Set(list.map(scalar).filter((v): v is string => v !== null))];
};

function logFacets(corpus: DemoSearchData, body: Json) {
  const range = rangeOf(body.from, body.to);
  const sampled = logsInRange(corpus, range);
  if (!sampled) return null;
  const logs = sampled.filter(logMatcher(typeof body.query === 'string' ? body.query : ''));
  const extras = Array.isArray(body.facets) ? body.facets.filter((f): f is string => typeof f === 'string') : [];
  const fields = [...new Set([...LOG_DEFAULT_FACETS, ...extras])];
  const limit = clampInt(body.limit, 10, 1, 50);
  const facets: LogFacet[] = fields.map((field) => {
    const counts = new Map<string, number>();
    for (const log of logs) for (const v of fieldValues(logField(log, field))) counts.set(v, (counts.get(v) ?? 0) + 1);
    const values = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, limit).map(([value, count]) => ({ value, count }));
    const numeric = [...counts].filter(([v]) => v.trim() !== '' && Number.isFinite(Number(v)));
    return {
      field, values, distinct: counts.size, present: [...counts.values()].reduce((n, v) => n + v, 0),
      numeric: counts.size && numeric.length === counts.size ? { min: Math.min(...numeric.map(([v]) => Number(v))), max: Math.max(...numeric.map(([v]) => Number(v))) } : null,
    };
  });
  return { facets, total: logs.length, sampled: false, sampleFrom: null };
}

function typeOf(value: unknown): LogFieldType {
  if (Array.isArray(value)) return 'array';
  if (value && typeof value === 'object') return 'object';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'string';
}

function logFields(corpus: DemoSearchData, params: URLSearchParams) {
  const range = rangeOf(params.get('from'), params.get('to'));
  const sampled = logsInRange(corpus, range);
  if (!sampled) return null;
  const rows = sampled.filter(logMatcher(params.get('query'))).sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).slice(0, 2000);
  const fields = new Map<string, { kind: LogField['kind']; types: Set<LogFieldType>; count: number; examples: Set<string> }>();
  const add = (field: string, kind: LogField['kind'], value: unknown) => {
    if (value === null || value === undefined) return;
    const entry = fields.get(field) ?? { kind, types: new Set<LogFieldType>(), count: 0, examples: new Set<string>() };
    entry.types.add(typeOf(value));
    entry.count++;
    const example = scalar(value);
    if (example !== null && example.length <= 200 && entry.examples.size < 3) entry.examples.add(example);
    fields.set(field, entry);
  };
  for (const log of rows) {
    for (const field of LOG_FIELDS) if (field !== 'timestamp') add(field, 'reserved', logField(log, field));
    for (const [field, value] of Object.entries(log.tags)) add(field, 'tag', value);
    const attrs = (value: unknown, prefix: string, depth: number) => {
      if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 8) return;
      for (const [key, v] of Object.entries(value)) {
        const field = prefix ? `${prefix}.${key}` : key;
        add(`@${field}`, 'attribute', v);
        attrs(v, field, depth + 1);
      }
    };
    attrs(log.attributes, '', 0);
  }
  return {
    sampleSize: rows.length,
    fields: [...fields].sort(([a, x], [b, y]) => (x.kind === 'reserved' ? 0 : 1) - (y.kind === 'reserved' ? 0 : 1) || y.count - x.count || a.localeCompare(b)).map(([field, v]) => ({ field, kind: v.kind, types: [...v.types], frequency: v.count / rows.length, examples: [...v.examples] })),
  };
}

function logContext(corpus: DemoSearchData, id: string, params: URLSearchParams) {
  const log = corpus.logs.find((l) => l.id === id);
  if (!log) return null;
  const by = log.host ? 'host' : log.service ? 'service' : 'all';
  const scope = corpus.logs.filter((l) => by === 'all' || l[by] === log[by]).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || compareId(a.id, b.id));
  const index = scope.findIndex((l) => l.id === id);
  const before = clampInt(params.get('before'), 25, 0, 200);
  const after = clampInt(params.get('after'), 25, 0, 200);
  return { log, before: scope.slice(Math.max(0, index - before), index), after: scope.slice(index + 1, index + 1 + after), by };
}

interface AlertSearchRow {
  id: number;
  summary: string;
  details?: string;
  status: string;
  severity: string;
  serviceId: string;
  serviceName?: string | null;
  monitorId: string | null;
  monitorName?: string | null;
  source?: string;
  dedupKey?: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

const serviceNames = (name?: string | null) => {
  if (!name) return [];
  const value = name.toLowerCase();
  const slug = value.replace(/\s+/g, '-');
  return [value, slug, ...(value.endsWith(' api') ? [value.slice(0, -4)] : [])];
};

const alertField = (r: AlertSearchRow, field: string): unknown => {
  const name = field.toLowerCase();
  switch (name) {
    case 'id': return r.id;
    case 'status': return r.status === 'resolved' ? [r.status, 'all'] : [r.status, 'open', 'all'];
    case 'severity': return r.severity;
    case 'service': return [r.serviceId, ...serviceNames(r.serviceName)];
    case 'service_id': return r.serviceId;
    case 'service_name': return r.serviceName?.toLowerCase();
    case 'monitor': return [r.monitorId, r.monitorName?.toLowerCase()];
    case 'monitor_id': return r.monitorId;
    case 'monitor_name': return r.monitorName?.toLowerCase();
    case 'source': return r.source?.toLowerCase();
    case 'summary': return r.summary;
    case 'details': return r.details;
    case 'dedup_key': return r.dedupKey;
    case 'created_at': return new Date(r.createdAt);
  }
  return field.startsWith('@') ? getAttribute(r.meta, field.slice(1)) : getAttribute(r.meta, field);
};

const alertText = (r: AlertSearchRow) => [r.summary, r.details, r.serviceName, r.monitorName, r.source, `#${r.id}`].filter(Boolean).join(' ');

const ALERT_MATCH: SearchMatchSchema<AlertSearchRow> = {
  get: alertField,
  text: alertText,
  lowercaseFields: new Set(['status', 'severity', 'service', 'service_name', 'monitor', 'monitor_name', 'source']),
};

function alertQuery(q: string | null | undefined): (row: AlertSearchRow) => boolean {
  const term = (q ?? '').trim();
  if (!term) return () => true;
  if (/^#\d+$/.test(term)) return (r) => r.id === Number(term.slice(1));
  if (!/(?:^|\s)[@A-Za-z_][\w.-]*:|[()"]|\b(?:AND|OR|NOT)\b/.test(term)) return (r) => alertText(r).toLowerCase().includes(term.toLowerCase());
  const parsed = tryParseSearch(term);
  if (parsed.error) return (r) => alertText(r).toLowerCase().includes(term.toLowerCase());
  return compileSearchMatcher(substringTerms(parsed.node), ALERT_MATCH);
}

export function alertMatches(row: AlertSearchRow, params: URLSearchParams): boolean {
  const status = params.get('status') ?? 'open';
  if (status === 'open' ? row.status === 'resolved' : status !== 'all' && ['triggered', 'acknowledged', 'resolved'].includes(status) && row.status !== status) return false;
  if (params.get('serviceId') && row.serviceId !== params.get('serviceId')) return false;
  if (params.get('monitorId') && row.monitorId !== params.get('monitorId')) return false;
  if (params.get('severity') && row.severity !== params.get('severity')) return false;
  return alertQuery(params.get('q'))(row);
}

function alertList(corpus: DemoSearchData, params: URLSearchParams) {
  const list = corpus.alerts.filter((r) => alertMatches(r, params)).sort((a, b) => (ALERT_RANK[a.status] ?? 3) - (ALERT_RANK[b.status] ?? 3) || Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
  const limit = clampInt(params.get('limit'), 50, 1, 200);
  const offset = clampInt(params.get('offset'), 0, 0, 1_000_000);
  return { items: list.slice(offset, offset + limit).map(({ logs, notifications, escalation, ...item }) => { void logs; void notifications; void escalation; return item; }), total: list.length };
}

function alertStats(corpus: DemoSearchData, params: URLSearchParams, at: number): AlertStats {
  const days = clampInt(params.get('days'), 30, 1, 365);
  const since = at - days * DAY;
  const window = corpus.alerts.filter((a) => Date.parse(a.createdAt) >= since);
  const elapsed = (a: AlertDetail, end: string | null) => end ? (Date.parse(end) - Date.parse(a.createdAt)) / 1000 : null;
  const avg = (values: Array<number | null>) => {
    const present = values.filter((v): v is number => v !== null);
    return present.length ? present.reduce((n, v) => n + v, 0) / present.length : null;
  };
  const perDay = new Map<string, number>();
  const services = new Map<string, { serviceId: string; name: string; count: number }>();
  const monitors = new Map<string, { monitorId: string; name: string; count: number }>();
  for (const a of window) {
    const day = new Date(a.createdAt).toISOString().slice(0, 10);
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
    const service = services.get(a.serviceId) ?? { serviceId: a.serviceId, name: a.serviceName ?? 'Unknown service', count: 0 };
    service.count++;
    services.set(a.serviceId, service);
    if (a.monitorId) {
      const monitor = monitors.get(a.monitorId) ?? { monitorId: a.monitorId, name: a.monitorName ?? 'Monitor', count: 0 };
      monitor.count++;
      monitors.set(a.monitorId, monitor);
    }
  }
  return {
    days,
    open: { triggered: corpus.alerts.filter((a) => a.status === 'triggered').length, acknowledged: corpus.alerts.filter((a) => a.status === 'acknowledged').length },
    total: window.length,
    escalated: window.filter((a) => a.escalationStep > 0 || a.escalationLoops > 0).length,
    mttaSeconds: avg(window.map((a) => elapsed(a, a.acknowledgedAt))),
    mttrSeconds: avg(window.map((a) => elapsed(a, a.resolvedAt))),
    perDay: [...perDay].sort(([a], [b]) => a.localeCompare(b)).map(([day, count]) => ({ day, count })),
    noisiestServices: [...services.values()].sort((a, b) => b.count - a.count).slice(0, 5),
    noisiestMonitors: [...monitors.values()].sort((a, b) => b.count - a.count).slice(0, 5),
  };
}

function eventField(r: ChangeEvent, field: string): unknown {
  const name = field.replace(/^tags\./, '');
  const key = EVENT_FIELDS.has(name.toLowerCase()) ? name.toLowerCase() : name;
  switch (key) {
    case 'kind': return r.kind;
    case 'service': return lower(r.service);
    case 'env': return lower(r.env);
    case 'version': return lower(r.version);
    case 'source': return lower(r.source);
    case 'author': return lower(r.author);
    case 'host': return lower(r.host);
    case 'alert_type': return lower(r.alertType);
    case 'priority': return lower(r.priority);
    case 'aggregation_key': return lower(r.aggregationKey);
    case 'title': return lower(r.title);
    case 'text': return lower(r.text);
    case 'id': return lower(r.id);
    case 'ts': return r.ts;
  }
  return lower(field.startsWith('@') ? getAttribute(r.tags, field.slice(1)) : r.tags[name]);
}

function eventNode(node: SearchNode): SearchNode {
  if (node.type === 'and' || node.type === 'or') return { ...node, children: node.children.map(eventNode) };
  if (node.type === 'not') return { ...node, child: eventNode(node.child) };
  if (node.type === 'term') return { ...node, value: node.value.toLowerCase() };
  if (node.type === 'compare') return { ...node, value: node.value.toLowerCase() };
  if (node.type === 'range') return { ...node, from: node.from?.toLowerCase() ?? null, to: node.to?.toLowerCase() ?? null };
  return node;
}

const EVENT_MATCH: SearchMatchSchema<ChangeEvent> = {
  get: eventField,
  text: (r) => `${r.title} ${r.text}`,
};

function eventCursor(raw: string | null): { ts: number; id: string } | null {
  if (!raw) return null;
  const value = decode(raw);
  if (typeof value !== 'string') {
    try {
      const [ts, id] = atob(raw.replaceAll('-', '+').replaceAll('_', '/')).split('|');
      if (ts && id && Number.isFinite(Number(ts))) return { ts: Number(ts), id };
    } catch {
      // fall through
    }
    throw new DemoSearchError(400, 'Invalid cursor');
  }
  const [ts, id] = value.split('|');
  if (!ts || !id || !Number.isFinite(Number(ts))) throw new DemoSearchError(400, 'Invalid cursor');
  return { ts: Number(ts), id };
}

function eventPageCursor(ts: number, id: string): string {
  return btoa(`${ts}|${id}`).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function eventKinds(node: SearchNode): ChangeEventKind[] | null {
  const kinds: ChangeEventKind[] = [];
  for (const term of node.type === 'or' ? node.children : [node]) {
    if (term.type !== 'term' || term.field.toLowerCase() !== 'kind' || term.wildcard || !(CHANGE_EVENT_KINDS as readonly string[]).includes(term.value.toLowerCase())) return null;
    kinds.push(term.value.toLowerCase() as ChangeEventKind);
  }
  return kinds;
}

function eventQuery(q: string | null | undefined): { matcher: (r: ChangeEvent) => boolean; kinds: ChangeEventKind[] } {
  const parsed = searchNode(q);
  const kinds: ChangeEventKind[] = [];
  const nodes = parsed.type === 'and' ? parsed.children : [parsed];
  const remaining = nodes.filter((node) => {
    const named = eventKinds(node);
    if (!named) return true;
    kinds.push(...named);
    return false;
  });
  const matcher = compileSearchMatcher(eventNode(remaining.length === 1 ? remaining[0]! : { type: 'and', children: remaining }), EVENT_MATCH);
  return { matcher, kinds };
}

function eventList(corpus: DemoSearchData, params: URLSearchParams, at: number): ChangeEventList | null {
  const range = rangeOf(params.get('from') ?? at - DAY, params.get('to') ?? at, 400 * DAY);
  if (!covered(corpus, 'events', range)) return null;
  const sampled = corpus.events.filter((e) => e.ts >= range.from && e.ts < range.to);
  if (!sampled.length) return null;
  const q = eventQuery(params.get('q'));
  const service = params.get('service');
  const env = params.get('env');
  const base = sampled.filter(q.matcher).filter((e) => (!service || e.service === service) && (!env || e.env === env));
  const selected = params.get('kind')?.split(',').filter(Boolean) ?? [];
  if (selected.some((k) => !(CHANGE_EVENT_KINDS as readonly string[]).includes(k))) throw new DemoSearchError(400, 'Invalid event kind');
  const kinds = [...new Set([...(selected as ChangeEventKind[]), ...q.kinds])];
  const counts = Object.fromEntries(CHANGE_EVENT_KINDS.map((k) => [k, 0])) as Record<ChangeEventKind, number>;
  for (const e of base) counts[e.kind]++;
  const matching = kinds.length ? base.filter((e) => kinds.includes(e.kind)) : base;
  const step = stepFor(range, null, true);
  const byBucket = new Map<number, Partial<Record<ChangeEventKind, number>>>();
  for (const e of matching) {
    const bucket = Math.floor(e.ts / step) * step;
    const counts = byBucket.get(bucket) ?? {};
    counts[e.kind] = (counts[e.kind] ?? 0) + 1;
    byBucket.set(bucket, counts);
  }
  const buckets: ChangeEventList['histogram']['buckets'] = [];
  for (let t = Math.floor(range.from / step) * step; t < range.to; t += step) buckets.push({ ts: t, counts: byBucket.get(t) ?? {} });
  const sorted = matching.sort((a, b) => b.ts - a.ts || b.id.localeCompare(a.id));
  const cursor = eventCursor(params.get('cursor'));
  const after = cursor ? sorted.filter((e) => e.ts < cursor.ts || (e.ts === cursor.ts && e.id < cursor.id)) : sorted;
  const limit = clampInt(params.get('limit'), 100, 1, 1000);
  const page = after.slice(0, limit);
  const last = page.at(-1);
  return { events: page, total: matching.length, counts, histogram: { step, buckets }, nextCursor: after.length > limit && last ? eventPageCursor(last.ts, last.id) : null, sampleSize: sampled.length };
}

/** Returns null when this recording has no data for the question; exact replay may still have an answer. */
export function demoSearch(method: string, url: string, body: string | null, corpus: DemoSearchData, at: number): unknown | null {
  const parsed = new URL(url, 'http://demo');
  const path = parsed.pathname;
  const params = parsed.searchParams;
  if (method === 'GET' && path === '/api/v1/alerts') return alertList(corpus, params);
  if (method === 'GET' && path === '/api/v1/alerts/stats') return alertStats(corpus, params, at);
  if (method === 'GET' && /^\/api\/v1\/alerts\/\d+$/.test(path)) return corpus.alerts.find((a) => a.id === Number(path.split('/').at(-1))) ?? null;
  if (method === 'GET' && path === '/api/v1/events') return eventList(corpus, params, at);
  if (method === 'GET' && /^\/api\/v1\/events\/[^/]+$/.test(path)) return corpus.events.find((e) => e.id === path.split('/').at(-1)) ?? null;
  if (method === 'GET' && path === '/api/v1/logs/fields') return logFields(corpus, params);
  if (method === 'GET' && /^\/api\/v1\/logs\/[^/]+\/context$/.test(path)) return logContext(corpus, path.split('/').at(-2)!, params);
  if (method === 'GET' && /^\/api\/v1\/logs\/[^/]+$/.test(path)) return corpus.logs.find((l) => l.id === path.split('/').at(-1)) ?? null;
  if (method === 'POST' && path === '/api/v1/logs/search') return searchLogs(corpus, jsonBody(body));
  if (method === 'POST' && path === '/api/v1/logs/histogram') return logHistogram(corpus, jsonBody(body));
  if (method === 'POST' && path === '/api/v1/logs/facets') return logFacets(corpus, jsonBody(body));
  return null;
}
